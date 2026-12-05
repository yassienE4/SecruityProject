import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Prisma } from './generated/prisma/client';
import { openRecord, sealRecord } from './record-crypto';
import { loadSubjectKeys, subjectKeyFor } from './subject-keys';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import { advanceEligibilityVersion, lockAssignment } from './eligibility';
import {
  academicStaffReaderPredicate,
  constraintMessage,
  currentStaffAuthority,
  type Actor,
  type GrantPair,
  type SessionActor,
} from './scoped-authority';
import {
  AMENDMENT_KIND,
  amendmentDecisionReadiness,
  amendmentIndependence,
  amendmentRequestReadiness,
  amendmentRequirement,
  presentAmendment,
  type AmendmentRecord,
  type AmendmentRequestBlocker,
  type PublishedTarget,
} from './amendment-policy';

type Transaction = Prisma.TransactionClient;

/**
 * The two narrow actions this slice adds. Both live on the reviewed `grade`
 * resource kind and both come from the catalog, so a teaching assistant — who
 * holds neither — cannot propose or approve even if a grant row is planted.
 */
const requestPairs: readonly GrantPair[] = [
  { action: 'amendment.request', kind: AMENDMENT_KIND },
];
const approvePairs: readonly GrantPair[] = [
  { action: 'amendment.approve', kind: AMENDMENT_KIND },
];
const rejectPairs: readonly GrantPair[] = [
  { action: 'amendment.reject', kind: AMENDMENT_KIND },
];

/**
 * How long a proposal stays decidable. Short enough that a reviewer acts on the
 * state that prompted the request, and well inside the database's own `7 day`
 * ceiling; the instant is written by the server, never by the caller.
 */
const decisionWindow = '72 hours';

type ContainerRow = {
  gradeId: string;
  assignmentId: string;
  enrollmentId: string;
  personId: string;
  offeringId: string;
  offeringStatus: string;
};

const amendmentColumns = Prisma.sql`amendment.id,
  amendment.grade_id AS "gradeId",
  amendment.assignment_id AS "assignmentId",
  amendment.enrollment_id AS "enrollmentId",
  amendment.person_id AS "personId",
  amendment.offering_id AS "offeringId",
  amendment.expected_revision AS "expectedRevision",
  amendment.attempt_id AS "attemptId",
  amendment.proposed_score AS "proposedScore",
  amendment.proposed_feedback_plaintext AS "proposedFeedback",
  amendment.reason, amendment.status,
  amendment.requested_by AS "requestedBy",
  amendment.requested_at AS "requestedAt",
  amendment.expires_at AS "expiresAt",
  amendment.decided_by AS "decidedBy",
  amendment.decided_at AS "decidedAt",
  amendment.resulting_revision AS "resultingRevision",
  amendment.version,
  requester.person_id AS "requesterPersonId",
  (SELECT MAX(newer.revision) FROM grade_publication newer
     WHERE newer.grade_id = amendment.grade_id) AS "latestRevision"`;

const amendmentFrom = Prisma.sql`FROM grade_amendment amendment
  JOIN user_account requester ON requester.id = amendment.requested_by`;

@Injectable()
export class AmendmentService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private transaction<Result>(
    operation: (transaction: Transaction) => Promise<Result>,
  ) {
    return this.database.$transaction(operation, {
      isolationLevel: 'ReadCommitted',
      timeout: 15000,
    });
  }

  private sessionActor(session: AuthenticatedMfa): SessionActor {
    return {
      userId: session.userId,
      authVersion: session.authVersion,
      challengeId: session.challengeId,
    };
  }

  /**
   * `sensitive` adds the five-minute MFA freshness that P01 requires for an
   * approval (AUTH-02). A stale reviewer's refusal is recorded against the
   * request it tried to decide.
   */
  private async actor(
    transaction: Transaction,
    session: AuthenticatedMfa,
    sensitive?: { targetId: string },
  ): Promise<Actor> {
    const rows = await transaction.$queryRaw<{ personId: string }[]>`
      SELECT account.person_id AS "personId" FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      WHERE account.id = ${session.userId}::uuid AND account.status = 'ACTIVE'
      AND account.disabled_at IS NULL AND account.auth_version = ${session.authVersion}
      AND challenge.id = ${session.challengeId}::uuid
      AND challenge.auth_version = account.auth_version AND challenge.revoked_at IS NULL
      AND factor.verified_at IS NOT NULL
      AND challenge.consumed_at > statement_timestamp() - interval '8 hours'
      AND challenge.last_activity_at > statement_timestamp() - interval '15 minutes'
      AND challenge.authenticated_until > statement_timestamp()
      AND (${!sensitive} OR challenge.consumed_at > statement_timestamp() - interval '5 minutes')`;
    if (!rows[0] && sensitive)
      await this.deny(
        'grade.amendment.denied',
        session.userId,
        sensitive.targetId,
      );
    if (!rows[0]) throw new ForbiddenException();
    return { userId: session.userId, personId: rows[0].personId };
  }

  /**
   * Denials are recorded on their own connection so the row survives the refused
   * transaction. Only safe identifiers are copied: no score, feedback, reason or
   * name reaches a denial row.
   */
  private async deny(
    action: string,
    actorId?: string,
    targetId?: string,
  ): Promise<never> {
    await this.database.auditEvent.create({
      data: {
        action,
        actorId: actorId ?? null,
        targetId: targetId ?? null,
        correlationId: randomUUID(),
        outcome: 'denied',
      },
    });
    throw new ForbiddenException();
  }

  private async success(
    transaction: Transaction,
    action: string,
    actorId: string,
    targetId: string,
  ) {
    await transaction.auditEvent.create({
      data: {
        action,
        actorId,
        targetId,
        correlationId: randomUUID(),
        outcome: 'success',
      },
    });
  }

  private async statementNow(transaction: Transaction) {
    const rows = await transaction.$queryRaw<
      { now: Date }[]
    >`SELECT statement_timestamp() AS now`;
    return rows[0]!.now;
  }

  /**
   * The staff predicate: a live narrow grant in a covering scope, a live teaching
   * duty in the exact delivery **and** no enrollment of the acting person there.
   * The conflict term is what stops a person who is also taking the module from
   * proposing or approving a correction in it, and it is applied per person, so a
   * second account for the same person is refused on the same ground.
   */
  private staffPredicate(
    session: AuthenticatedMfa,
    actor: Actor,
    offeringExpression: Prisma.Sql,
    pairs: readonly GrantPair[],
  ) {
    return academicStaffReaderPredicate(
      this.sessionActor(session),
      actor,
      pairs,
      offeringExpression,
    );
  }

  private async holdsIn(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
    pairs: readonly GrantPair[],
  ) {
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT EXISTS (
        SELECT 1 FROM offering course_offering
        WHERE course_offering.id = ${offeringId}::uuid
        AND ${this.staffPredicate(session, actor, Prisma.sql`course_offering.id`, pairs)}
      ) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  private async offeringsHolding(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringIds: readonly string[],
    pairs: readonly GrantPair[],
  ) {
    if (!offeringIds.length) return new Set<string>();
    const rows = await transaction.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT course_offering.id FROM offering course_offering
        WHERE course_offering.id IN (${Prisma.join(
          offeringIds.map((id) => Prisma.sql`${id}::uuid`),
        )})
        AND ${this.staffPredicate(session, actor, Prisma.sql`course_offering.id`, pairs)}`,
    );
    return new Set(rows.map((row) => row.id));
  }

  /** The container an amendment binds, located by its stable `grade` identity. */
  private async container(
    transaction: Transaction,
    gradeId: string,
  ): Promise<ContainerRow | undefined> {
    const rows = await transaction.$queryRaw<ContainerRow[]>`
      SELECT container.id AS "gradeId",
        container.assignment_id AS "assignmentId",
        container.enrollment_id AS "enrollmentId",
        container.person_id AS "personId",
        container.offering_id AS "offeringId",
        course_offering.status::text AS "offeringStatus"
      FROM grade container
      JOIN offering course_offering ON course_offering.id = container.offering_id
      WHERE container.id = ${gradeId}::uuid`;
    return rows[0];
  }

  /**
   * The latest published revision of one container, read under the shared
   * assignment lock. `null` means nothing has been published, which is the only
   * state in which a correction has no subject.
   */
  private async latestPublished(
    transaction: Transaction,
    gradeId: string,
  ): Promise<PublishedTarget | null> {
    const rows = await transaction.$queryRaw<PublishedTarget[]>`
      SELECT publication.revision, publication.attempt_id AS "attemptId",
        publication.score, publication.feedback_plaintext AS feedback,
        publication.maximum_score AS "maximumScore"
      FROM grade_publication publication
      WHERE publication.grade_id = ${gradeId}::uuid
      ORDER BY publication.revision DESC
      LIMIT 1`;
    const latest = rows[0];
    // The readiness rule compares plain text ("a proposal that changes
    // nothing"), so the sealed feedback is opened for that comparison only.
    if (!latest) return null;
    const keys = await loadSubjectKeys(transaction, [latest.feedback]);
    return {
      ...latest,
      feedback: openRecord('grade-feedback', gradeId, latest.feedback, keys),
    };
  }

  /**
   * The named attempt as the database knows it. A row is returned only when the
   * attempt belongs to *this* container's student, assignment and enrollment, so
   * naming somebody else's attempt is not a "bad" attempt but a different
   * question, answered with a uniform denial by the caller.
   */
  private async namedAttempt(
    transaction: Transaction,
    container: ContainerRow,
    attemptId: string,
  ) {
    const rows = await transaction.$queryRaw<
      {
        id: string;
        live: boolean;
        scanState: string;
        attemptNumber: number;
      }[]
    >`
      SELECT attempt.id,
        (file.deleted_at IS NULL) AS live,
        CASE WHEN file.deleted_at IS NULL THEN file.status::text ELSE 'ERROR' END AS "scanState",
        attempt.attempt_number AS "attemptNumber"
      FROM submission_attempt attempt
      JOIN private_file file ON file.id = attempt.private_file_id
      WHERE attempt.id = ${attemptId}::uuid
      AND attempt.assignment_id = ${container.assignmentId}::uuid
      AND attempt.enrollment_id = ${container.enrollmentId}::uuid
      AND attempt.person_id = ${container.personId}::uuid`;
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      live: row.live,
      scanState: row.scanState as 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR',
      attemptNumber: row.attemptNumber,
    };
  }

  private async readOne(transaction: Transaction, id: string) {
    const rows = await transaction.$queryRaw<
      (AmendmentRecord & { attemptNumber: number | null })[]
    >(
      Prisma.sql`SELECT ${amendmentColumns},
          attempt.attempt_number AS "attemptNumber"
        ${amendmentFrom}
        LEFT JOIN submission_attempt attempt ON attempt.id = amendment.attempt_id
        WHERE amendment.id = ${id}::uuid`,
    );
    return rows[0];
  }

  /**
   * Whether the *requesting account* still holds the authority it proposed
   * under, evaluated now and inside the committing transaction. A revoked
   * delegation, an ended teaching duty or a disabled account makes the request
   * undecidable rather than silently approved against stale authority.
   */
  private async requesterStillEligible(
    transaction: Transaction,
    row: AmendmentRecord,
  ) {
    const rows = await transaction.$queryRaw<{ eligible: boolean }[]>(
      Prisma.sql`SELECT ${currentStaffAuthority(
        row.requestedBy,
        row.requesterPersonId,
        requestPairs,
        Prisma.sql`course_offering.id`,
      )} AS eligible
      FROM offering course_offering
      WHERE course_offering.id = ${row.offeringId}::uuid`,
    );
    return rows[0]?.eligible === true;
  }

  /**
   * Every request the caller may read, newest first.
   *
   * A request is readable by the person who made it, while they still hold the
   * authority they filed it under, and by anybody who currently
   * holds the approval action in a covering scope with a live duty and no conflict
   * — the same two audiences the workflow has. Both are re-checked here rather
   * than stored, so losing the duty removes the read on the very next request.
   */
  async list(
    session: AuthenticatedMfa,
    query: { gradeId?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const now = await this.statementNow(transaction);
      const rows = await transaction.$queryRaw<
        (AmendmentRecord & { attemptNumber: number | null })[]
      >(
        Prisma.sql`SELECT ${amendmentColumns},
            attempt.attempt_number AS "attemptNumber"
          ${amendmentFrom}
          LEFT JOIN submission_attempt attempt ON attempt.id = amendment.attempt_id
          WHERE (
            (amendment.requested_by = ${actor.userId}::uuid
              AND EXISTS (
                SELECT 1 FROM offering course_offering
                WHERE course_offering.id = amendment.offering_id
                AND ${this.staffPredicate(
                  session,
                  actor,
                  Prisma.sql`course_offering.id`,
                  requestPairs,
                )}
              ))
            OR EXISTS (
              SELECT 1 FROM offering course_offering
              WHERE course_offering.id = amendment.offering_id
              AND ${this.staffPredicate(
                session,
                actor,
                Prisma.sql`course_offering.id`,
                approvePairs,
              )}
            )
          )
          ${query.gradeId ? Prisma.sql`AND amendment.grade_id = ${query.gradeId}::uuid` : Prisma.empty}
          ORDER BY amendment.requested_at DESC, amendment.id
          LIMIT ${query.limit}`,
      );
      const offeringIds = [...new Set(rows.map((row) => row.offeringId))];
      const approvable = await this.offeringsHolding(
        transaction,
        session,
        actor,
        offeringIds,
        approvePairs,
      );
      const rejectable = await this.offeringsHolding(
        transaction,
        session,
        actor,
        offeringIds,
        rejectPairs,
      );
      const available = await this.offeringsHolding(
        transaction,
        session,
        actor,
        offeringIds,
        requestPairs,
      );
      const items = [];
      for (const row of rows) {
        const requesterEligible = await this.requesterStillEligible(
          transaction,
          row,
        );
        const context = {
          keys: await loadSubjectKeys(transaction, [
            row.proposedFeedback,
            row.reason,
          ]),
          viewerUserId: actor.userId,
          viewerPersonId: actor.personId,
          now,
          canApprove: approvable.has(row.offeringId),
          canReject: rejectable.has(row.offeringId),
          requesterEligible,
        };
        items.push({
          ...presentAmendment(row, context),
          assignmentId: row.assignmentId,
          enrollmentId: row.enrollmentId,
          personId: row.personId,
          offeringId: row.offeringId,
          canRequestInOffering: available.has(row.offeringId),
        });
      }
      return {
        syntheticOnly: true,
        requirement: amendmentRequirement,
        pendingReview: items.some(
          (item) => item.status === 'PENDING' && item.canApprove,
        ),
        items,
        truncated: rows.length === query.limit,
      };
    });
  }

  /** One request; a foreign or unknown identifier is the same denial. */
  async read(session: AuthenticatedMfa, id: string) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const row = await this.readOne(transaction, id);
      if (!row) await this.deny('grade.amendment.denied', actor.userId);
      const mayRead =
        (row!.requestedBy === actor.userId &&
          (await this.holdsIn(
            transaction,
            session,
            actor,
            row!.offeringId,
            requestPairs,
          ))) ||
        (await this.holdsIn(
          transaction,
          session,
          actor,
          row!.offeringId,
          approvePairs,
        ));
      if (!mayRead) await this.deny('grade.amendment.denied', actor.userId, id);
      const now = await this.statementNow(transaction);
      return {
        syntheticOnly: true,
        requirement: amendmentRequirement,
        item: {
          ...presentAmendment(row!, {
            keys: await loadSubjectKeys(transaction, [
              row!.proposedFeedback,
              row!.reason,
            ]),
            viewerUserId: actor.userId,
            viewerPersonId: actor.personId,
            now,
            canApprove: await this.holdsIn(
              transaction,
              session,
              actor,
              row!.offeringId,
              approvePairs,
            ),
            canReject: await this.holdsIn(
              transaction,
              session,
              actor,
              row!.offeringId,
              rejectPairs,
            ),
            requesterEligible: await this.requesterStillEligible(
              transaction,
              row!,
            ),
          }),
          assignmentId: row!.assignmentId,
          enrollmentId: row!.enrollmentId,
          personId: row!.personId,
          offeringId: row!.offeringId,
        },
      };
    });
  }

  /**
   * Proposes one exact correction to one published revision.
   *
   * Order of operations is the contract:
   *   1. locate the container and check `amendment.request` with a live teaching
   *      duty and no conflict of interest, before any payload state is read;
   *   2. take the shared assignment row lock;
   *   3. read the latest published revision, the named attempt and the open-request
   *      fact *under* that lock, and refuse a stale expected revision, a foreign or
   *      unusable attempt, an out-of-range score and a proposal that changes
   *      nothing;
   *   4. write the immutable proposal and its audit row in the same transaction.
   *
   * Archived offerings are deliberately *not* refused here: a completed teaching
   * period keeps this one controlled correction path, and every other mutation
   * stays refused by the assignment and offering guards.
   */
  async request(
    session: AuthenticatedMfa,
    input: {
      gradeId: string;
      expectedRevision: number;
      attemptId: string;
      proposedScore: number;
      proposedFeedback: string;
      reason: string;
    },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const container = await this.container(transaction, input.gradeId);
      if (!container) await this.deny('grade.amendment.denied', actor.userId);
      if (
        !(await this.holdsIn(
          transaction,
          session,
          actor,
          container!.offeringId,
          requestPairs,
        ))
      )
        await this.deny('grade.amendment.denied', actor.userId, input.gradeId);

      const state = await lockAssignment(transaction, container!.assignmentId);
      if (!state)
        await this.deny('grade.amendment.denied', actor.userId, input.gradeId);

      // A person cannot propose a correction to their own student record.
      if (actor.personId === container!.personId)
        await this.deny('grade.amendment.denied', actor.userId, input.gradeId);

      const latest = await this.latestPublished(transaction, input.gradeId);
      const attempt = await this.namedAttempt(
        transaction,
        container!,
        input.attemptId,
      );
      // Naming an attempt that is not this student's, this assignment's or this
      // enrollment's is not a "bad payload"; it is not this caller's record.
      if (!attempt) await this.deny('grade.amendment.denied', actor.userId);
      const open = (
        await transaction.$queryRaw<{ open: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM grade_amendment amendment
            WHERE amendment.grade_id = ${input.gradeId}::uuid
            AND amendment.expected_revision = ${input.expectedRevision}
            AND amendment.status <> 'REJECTED'
          ) AS open`
      )[0];

      const readiness = amendmentRequestReadiness({
        expectedRevision: input.expectedRevision,
        latest,
        proposed: {
          attemptId: input.attemptId,
          score: input.proposedScore,
          feedback: input.proposedFeedback,
        },
        attempt,
        openRequestExists: open?.open === true,
      });
      if (!readiness.ready) {
        const blockers: AmendmentRequestBlocker[] = readiness.blockers;
        throw new ConflictException({
          status: 'request-rejected',
          blockers,
          description: readiness.description,
        });
      }

      const id = randomUUID();
      // SRS M07-05: both free-text fields are sealed under the student's key.
      const subject = await subjectKeyFor(transaction, container!.personId);
      try {
        await transaction.$executeRaw`
          INSERT INTO grade_amendment(
            id, grade_id, assignment_id, enrollment_id, person_id, offering_id,
            expected_revision, attempt_id, proposed_score,
            proposed_feedback_plaintext, reason, requested_by, expires_at
          ) VALUES (
            ${id}::uuid, ${container!.gradeId}::uuid,
            ${container!.assignmentId}::uuid, ${container!.enrollmentId}::uuid,
            ${container!.personId}::uuid, ${container!.offeringId}::uuid,
            ${input.expectedRevision}, ${input.attemptId}::uuid,
            ${input.proposedScore},
            ${sealRecord('grade-feedback', container!.gradeId, input.proposedFeedback, subject)},
            ${sealRecord('amendment-reason', container!.gradeId, input.reason, subject)},
            ${actor.userId}::uuid, clock_timestamp() + interval '${Prisma.raw(decisionWindow)}'
          )`;
      } catch (error) {
        this.mapConstraint(error);
      }
      await this.success(
        transaction,
        'grade.amendment.requested',
        actor.userId,
        id,
      );
      const created = await this.readOne(transaction, id);
      const now = await this.statementNow(transaction);
      return {
        syntheticOnly: true,
        requirement: amendmentRequirement,
        item: presentAmendment(created!, {
          keys: await loadSubjectKeys(transaction, [
            created!.proposedFeedback,
            created!.reason,
          ]),
          viewerUserId: actor.userId,
          viewerPersonId: actor.personId,
          now,
          canApprove: false,
          canReject: false,
          requesterEligible: true,
        }),
      };
    });
  }

  /**
   * Records the one decision on a pending request.
   *
   * The whole point of the slice is that this happens in the *committing*
   * transaction: both actors' current academic authority, the person-level
   * independence and the expected revision are re-derived here, not trusted from
   * request time. Approval then appends exactly the approved payload as the next
   * immutable revision, carrying the frozen denominator forward, and the decision
   * plus the audit row commit together.
   *
   * Two simultaneous decisions of the same request produce exactly one winner: the
   * assignment row lock serializes them and the version-conditional update makes
   * the loser a `409` with no second revision.
   */
  async decide(
    session: AuthenticatedMfa,
    id: string,
    input: { decision: 'APPROVE' | 'REJECT'; expectedVersion: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session, { targetId: id });
      // Locate the container first: the offering is immutable identity, so reading
      // it to point the authority check at the right scope is not reading
      // eligibility-dependent state.
      const located = (
        await transaction.$queryRaw<
          { assignmentId: string; offeringId: string }[]
        >`SELECT amendment.assignment_id AS "assignmentId",
            amendment.offering_id AS "offeringId"
          FROM grade_amendment amendment WHERE amendment.id = ${id}::uuid`
      )[0];
      if (!located) await this.deny('grade.amendment.denied', actor.userId);
      if (
        !(await this.holdsIn(
          transaction,
          session,
          actor,
          located!.offeringId,
          input.decision === 'APPROVE' ? approvePairs : rejectPairs,
        ))
      )
        await this.deny('grade.amendment.denied', actor.userId, id);

      // The one serialization point, taken before any eligibility-dependent read.
      const state = await lockAssignment(transaction, located!.assignmentId);
      if (!state) await this.deny('grade.amendment.denied', actor.userId, id);

      const row = await this.readOne(transaction, id);
      if (!row) await this.deny('grade.amendment.denied', actor.userId);
      const now = await this.statementNow(transaction);

      // Independence is a property of people, not accounts. An alternate account
      // of the requester or of the student is refused here, and again by the row
      // guard inside the database.
      const independence = amendmentIndependence({
        requesterPersonId: row!.requesterPersonId,
        studentPersonId: row!.personId,
        approverPersonId: actor.personId,
      });
      if (independence.length)
        await this.deny('grade.amendment.denied', actor.userId, id);

      const requesterEligible = await this.requesterStillEligible(
        transaction,
        row!,
      );
      const readiness = amendmentDecisionReadiness({
        status: row!.status,
        version: row!.version,
        expectedVersion: input.expectedVersion,
        expiresAt: row!.expiresAt,
        now,
        latestRevision: row!.latestRevision,
        expectedRevision: row!.expectedRevision,
        requesterEligible,
      });
      if (!readiness.ready) throw new ConflictException();

      if (input.decision === 'REJECT') {
        const updated = await transaction.$executeRaw`
          UPDATE grade_amendment SET status = 'REJECTED',
            version = version + 1, decided_by = ${actor.userId}::uuid,
            decided_at = clock_timestamp()
          WHERE id = ${id}::uuid AND version = ${input.expectedVersion}
            AND status = 'PENDING'`;
        if (!updated) throw new ConflictException();
        await this.success(
          transaction,
          'grade.amendment.rejected',
          actor.userId,
          id,
        );
        return {
          syntheticOnly: true,
          publication: null,
          item: await this.presentAfterDecision(
            transaction,
            session,
            actor,
            id,
          ),
        };
      }

      const resultingRevision = row!.expectedRevision + 1;
      // The amendment is marked approved first: `grade_publication_guard` reads
      // the approved payload, and a revision that cites a pending request must be
      // refused. Both writes are in this one transaction, so a failed publication
      // leaves the request pending rather than approved-but-unpublished.
      const updated = await transaction.$executeRaw`
        UPDATE grade_amendment SET status = 'APPROVED',
          version = version + 1, decided_by = ${actor.userId}::uuid,
          decided_at = clock_timestamp(),
          resulting_revision = ${resultingRevision}
        WHERE id = ${id}::uuid AND version = ${input.expectedVersion}
          AND status = 'PENDING'`;
      if (!updated) throw new ConflictException();

      const publicationId = randomUUID();
      try {
        // The payload is the approved one, byte for byte; the denominator is the
        // predecessor's frozen maximum, not a re-derived one; the eligibility
        // version is the one read under the lock. The database re-derives all of
        // this under its own share-lock, so a service bug cannot append a
        // reinterpretation.
        await transaction.$executeRaw`
          INSERT INTO grade_publication(
            id, grade_id, assignment_id, enrollment_id, person_id, offering_id,
            attempt_id, revision, score, feedback_plaintext, maximum_score,
            eligibility_version, published_by, amendment_id
          ) SELECT
            ${publicationId}::uuid, amendment.grade_id, amendment.assignment_id,
            amendment.enrollment_id, amendment.person_id, amendment.offering_id,
            amendment.attempt_id, ${resultingRevision}, amendment.proposed_score,
            amendment.proposed_feedback_plaintext, predecessor.maximum_score,
            ${state!.eligibilityVersion}, ${actor.userId}::uuid, amendment.id
          FROM grade_amendment amendment
          JOIN grade_publication predecessor
            ON predecessor.grade_id = amendment.grade_id
            AND predecessor.revision = amendment.expected_revision
          WHERE amendment.id = ${id}::uuid`;
      } catch (error) {
        this.mapConstraint(error);
      }

      // One revision move for the whole correction event, relative to the value
      // read under the lock.
      await advanceEligibilityVersion(
        transaction,
        located!.assignmentId,
        state!.eligibilityVersion,
        row!.enrollmentId,
      );
      await this.success(
        transaction,
        'grade.amendment.approved',
        actor.userId,
        id,
      );
      return {
        syntheticOnly: true,
        publicationId,
        item: await this.presentAfterDecision(transaction, session, actor, id),
      };
    });
  }

  private async presentAfterDecision(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    id: string,
  ) {
    const row = await this.readOne(transaction, id);
    const now = await this.statementNow(transaction);
    return presentAmendment(row!, {
      keys: await loadSubjectKeys(transaction, [
        row!.proposedFeedback,
        row!.reason,
      ]),
      viewerUserId: actor.userId,
      viewerPersonId: actor.personId,
      now,
      canApprove: await this.holdsIn(
        transaction,
        session,
        actor,
        row!.offeringId,
        approvePairs,
      ),
      canReject: await this.holdsIn(
        transaction,
        session,
        actor,
        row!.offeringId,
        rejectPairs,
      ),
      requesterEligible: await this.requesterStillEligible(transaction, row!),
    });
  }

  /**
   * Maps the SQL-boundary refusals onto the same HTTP answers the service gives,
   * so a direct writer and the API cannot disagree about what a conflict is.
   */
  private mapConstraint(error: unknown): never {
    const message = constraintMessage(error);
    if (
      /invalid input|reason|outside the frozen maximum score|changes nothing/i.test(
        message,
      )
    )
      throw new BadRequestException();
    if (
      /grade amendment|published revision|amendment payload|approved amendment|frozen maximum score|duplicate key|unique constraint|open_target/i.test(
        message,
      )
    )
      throw new ConflictException();
    throw error;
  }
}
