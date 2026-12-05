import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import { formatInstant } from './assignment-policy';
import {
  advanceEligibilityVersion,
  eligibilityFloor,
  lockAssignment,
  type AssignmentEligibilityState,
} from './eligibility';
import {
  academicPredicate,
  academicStaffReaderPredicate,
  constraintMessage,
  reportingPredicate,
  type Actor,
  type GrantPair,
  type SessionActor,
} from './scoped-authority';
import { assessAttempts, type ScanState } from './submission-policy';
import { openRecord, sealRecord, type SubjectKeys } from './record-crypto';
import { loadSubjectKeys, subjectKeyFor } from './subject-keys';
import { readApiEnvironment } from './environment';
import { renderTranscriptCsv, renderTranscriptPdf } from './transcript';
import { signTranscript } from './transcript-signature';
import {
  GRADE_KIND,
  draftScoreInRange,
  draftStaleness,
  staleDraftDescription,
  type DraftStaleness,
} from './grade-policy';
import {
  publicationReadiness,
  publishedResultDescription,
  type PublicationBlocker,
} from './publication-policy';
import {
  AMENDMENT_KIND,
  amendmentDecisionReadiness,
  amendmentIndependence,
  presentAmendment,
  type AmendmentRecord,
} from './amendment-policy';

type Transaction = Prisma.TransactionClient;

/**
 * The grants that make the marking surface meaningful. A TA holds `grade.draft`
 * and not `grade.publish`, so both arms are admitted here while sign-off is a
 * separate, narrower check. Each arm still carries its own reviewed catalog role
 * check inside `authorityFor`, so this is a union of narrow grants rather than a
 * widening of any one of them.
 */
const gradeReaderPairs: readonly GrantPair[] = [
  { action: 'grade.draft', kind: GRADE_KIND },
  { action: 'grade.read', kind: GRADE_KIND },
];

/** Writing a draft needs the drafting grant itself; reading one is not enough. */
const draftPairs: readonly GrantPair[] = [
  { action: 'grade.draft', kind: GRADE_KIND },
];

const publishPairs: readonly GrantPair[] = [
  { action: 'grade.publish', kind: GRADE_KIND },
];

/**
 * The three narrow amendment actions. They live on the reviewed `grade` resource
 * kind and come from the catalog, so a teaching assistant holds none of them and a
 * planted grant on an ineligible role authorizes nothing. The marking surface only
 * *reports* them; the amendment routes re-check them in the committing
 * transaction.
 */
const amendmentRequestPairs: readonly GrantPair[] = [
  { action: 'amendment.request', kind: AMENDMENT_KIND },
];
const amendmentApprovePairs: readonly GrantPair[] = [
  { action: 'amendment.approve', kind: AMENDMENT_KIND },
];
const amendmentRejectPairs: readonly GrantPair[] = [
  { action: 'amendment.reject', kind: AMENDMENT_KIND },
];

/**
 * The relationship kind a student needs to read their *own* released result: a
 * live enrollment in that delivery. A staff reader is deliberately not admitted
 * here, so no teaching duty can be substituted for being the student whose result
 * it is.
 */
const enrollmentKind: Record<string, string | undefined> = {
  student: 'ENROLLMENT',
};

/**
 * Grades reuse the submission-attempt slice's scan vocabulary. Only a `CLEAN`
 * receipt is gradable, and an erased receipt is no longer a usable scan state
 * even though the attempt row is retained as immutable history.
 */
type AttemptRow = {
  id: string;
  assignmentId: string;
  personId: string;
  enrollmentId: string;
  attemptNumber: number;
  receivedAt: Date;
  scanState: ScanState;
  available: boolean;
  displayName: string;
};

type AssignmentRow = {
  id: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  title: string;
  instructions: string;
  dueAt: Date;
  dueTimeZone: string;
  maxScore: number;
  eligibilityVersion: number;
  resultsPublishedAt: Date | null;
};

type DraftRow = {
  id: string;
  gradeId: string;
  assignmentId: string;
  enrollmentId: string;
  offeringId: string;
  personId: string;
  attemptId: string;
  attemptNumber: number | null;
  score: number;
  feedback: string;
  eligibilityVersion: number;
  /** The revision this draft must be bound at or above to be current. */
  eligibilityFloor: number;
  maximumScore: number;
  version: number;
  createdBy: string;
  confirmedBy: string | null;
  confirmedAt: Date | null;
  approvedBy: string | null;
  approvedAt: Date | null;
};

/** One immutable published revision, as returned to staff and to its owner. */
type PublicationRow = {
  id: string;
  gradeId: string;
  assignmentId: string;
  enrollmentId: string;
  personId: string;
  offeringId: string;
  attemptId: string;
  attemptNumber: number | null;
  revision: number;
  score: number;
  feedback: string;
  maximumScore: number;
  eligibilityVersion: number;
  publishedBy: string;
  publishedAt: Date;
  amendmentId: string | null;
};

/** One recorded amendment, as the marking surface projects it for a reader. */
type AmendmentRow = AmendmentRecord & { attemptNumber: number | null };

/** The values a draft is bound to, as read under the assignment row lock. */
type CurrentBinding = {
  maximumScore: number;
  resultsPublished: boolean;
};

const assignmentColumns = Prisma.sql`course_assignment.id,
  course_assignment.offering_id AS "offeringId", course.code AS "courseCode",
  course_offering.section_code AS "sectionCode", term.code AS "termCode",
  course_assignment.title,
  course_assignment.instructions_plaintext AS instructions,
  course_assignment.due_at AS "dueAt",
  course_assignment.due_time_zone AS "dueTimeZone",
  course_assignment.max_score AS "maxScore",
  course_assignment.eligibility_version AS "eligibilityVersion",
  course_assignment.results_published_at AS "resultsPublishedAt"`;

const draftColumns = Prisma.sql`draft.id, draft.grade_id AS "gradeId",
  draft.assignment_id AS "assignmentId", draft.enrollment_id AS "enrollmentId",
  draft.offering_id AS "offeringId", draft.person_id AS "personId",
  draft.attempt_id AS "attemptId", draft.score,
  draft.feedback_plaintext AS feedback,
  draft.eligibility_version AS "eligibilityVersion",
  eligibility_floor(draft.assignment_id, draft.enrollment_id) AS "eligibilityFloor",
  draft.maximum_score AS "maximumScore", draft.version,
  draft.created_by AS "createdBy", draft.confirmed_by AS "confirmedBy",
  draft.confirmed_at AS "confirmedAt", draft.approved_by AS "approvedBy",
  draft.approved_at AS "approvedAt"`;

/**
 * The stable container behind a student row. A correction names this identifier,
 * and it exists exactly when the container does — created with the first draft
 * and kept by every revision. A row that has neither has nothing to correct, so
 * `null` is the honest answer rather than an invented identifier.
 */
function gradeIdFor(
  _row: AssignmentRow,
  draft: DraftRow | undefined,
  published: readonly PublicationRow[],
): string | null {
  return published[0]?.gradeId ?? draft?.gradeId ?? null;
}

const publicationColumns = Prisma.sql`publication.id,
  publication.grade_id AS "gradeId",
  publication.assignment_id AS "assignmentId",
  publication.enrollment_id AS "enrollmentId",
  publication.person_id AS "personId",
  publication.offering_id AS "offeringId",
  publication.attempt_id AS "attemptId",
  publication.revision, publication.score,
  publication.feedback_plaintext AS feedback,
  publication.maximum_score AS "maximumScore",
  publication.eligibility_version AS "eligibilityVersion",
  publication.published_by AS "publishedBy",
  publication.published_at AS "publishedAt",
  publication.amendment_id AS "amendmentId"`;

@Injectable()
export class GradeService {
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

  private async actor(
    transaction: Transaction,
    session: AuthenticatedMfa,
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
      AND challenge.authenticated_until > statement_timestamp()`;
    if (!rows[0]) throw new ForbiddenException();
    return { userId: session.userId, personId: rows[0].personId };
  }

  /**
   * Denials are recorded outside the refused transaction so the row survives the
   * rollback. Only safe identifiers are copied: no score, feedback, name or title
   * is ever written to a denial row.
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

  /**
   * The marking/authoring predicate: a live narrow grade grant in a covering
   * scope, a live teaching duty in the exact delivery, **and** no enrollment of
   * the acting person there. The conflict term is what stops a TA who is also
   * taking the module from marking their own work, and it is applied per person,
   * so a second account for the same person is refused on the same ground.
   */
  private staffPredicate(
    session: AuthenticatedMfa,
    actor: Actor,
    offeringExpression: Prisma.Sql,
    pairs: readonly GrantPair[] = gradeReaderPairs,
  ) {
    return academicStaffReaderPredicate(
      this.sessionActor(session),
      actor,
      pairs,
      offeringExpression,
    );
  }

  /** Whether the caller may sign a draft off in this exact offering. */
  private async canPublish(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
  ) {
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT EXISTS (
        SELECT 1 FROM offering course_offering
        WHERE course_offering.id = ${offeringId}::uuid
        AND ${this.staffPredicate(session, actor, Prisma.sql`course_offering.id`, publishPairs)}
      ) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  /** The offerings among `offeringIds` in which the caller may sign off. */
  private async publishableOfferings(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringIds: readonly string[],
  ) {
    if (!offeringIds.length) return new Set<string>();
    const rows = await transaction.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT course_offering.id FROM offering course_offering
        WHERE course_offering.id IN (${Prisma.join(
          offeringIds.map((id) => Prisma.sql`${id}::uuid`),
        )})
        AND ${this.staffPredicate(session, actor, Prisma.sql`course_offering.id`, publishPairs)}`,
    );
    return new Set(rows.map((row) => row.id));
  }

  /** The offerings among `offeringIds` in which the caller holds one action. */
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

  /**
   * Every attempt of the listed assignments, restricted to a live enrollment so a
   * withdrawn student's attempts are not treated as gradable work.
   */
  private async attemptsFor(
    transaction: Transaction,
    assignmentIds: readonly string[],
    personId?: string,
  ) {
    if (!assignmentIds.length) return [];
    return transaction.$queryRaw<AttemptRow[]>(
      Prisma.sql`SELECT attempt.id, attempt.assignment_id AS "assignmentId",
          attempt.person_id AS "personId",
          attempt.enrollment_id AS "enrollmentId",
          attempt.attempt_number AS "attemptNumber",
          attempt.received_at AS "receivedAt",
          CASE WHEN file.deleted_at IS NULL THEN file.status::text ELSE 'ERROR' END AS "scanState",
          (file.deleted_at IS NULL) AS available,
          person.display_name AS "displayName"
        FROM submission_attempt attempt
        JOIN private_file file ON file.id = attempt.private_file_id
        JOIN person ON person.id = attempt.person_id
        JOIN enrollment enrollment ON enrollment.id = attempt.enrollment_id
          AND enrollment.status = 'ENROLLED'
        WHERE attempt.assignment_id IN (${Prisma.join(
          assignmentIds.map((id) => Prisma.sql`${id}::uuid`),
        )})
        ${personId ? Prisma.sql`AND attempt.person_id = ${personId}::uuid` : Prisma.empty}
        ORDER BY attempt.assignment_id, person.display_name, attempt.person_id,
          attempt.attempt_number`,
    );
  }

  private async draftsFor(
    transaction: Transaction,
    assignmentIds: readonly string[],
  ) {
    if (!assignmentIds.length) return [];
    return transaction.$queryRaw<DraftRow[]>(
      Prisma.sql`SELECT ${draftColumns},
          attempt.attempt_number AS "attemptNumber"
        FROM grade_draft draft
        LEFT JOIN submission_attempt attempt ON attempt.id = draft.attempt_id
        WHERE draft.assignment_id IN (${Prisma.join(
          assignmentIds.map((id) => Prisma.sql`${id}::uuid`),
        )})
        ORDER BY draft.assignment_id, draft.person_id`,
    );
  }

  private async draftById(transaction: Transaction, draftId: string) {
    const rows = await transaction.$queryRaw<DraftRow[]>(
      Prisma.sql`SELECT ${draftColumns},
          attempt.attempt_number AS "attemptNumber"
        FROM grade_draft draft
        LEFT JOIN submission_attempt attempt ON attempt.id = draft.attempt_id
        WHERE draft.id = ${draftId}::uuid`,
    );
    return rows[0];
  }

  /** The immutable published revisions of the listed assignments. */
  private async publicationsFor(
    transaction: Transaction,
    assignmentIds: readonly string[],
    personId?: string,
  ) {
    if (!assignmentIds.length) return [];
    return transaction.$queryRaw<PublicationRow[]>(
      Prisma.sql`SELECT ${publicationColumns},
          attempt.attempt_number AS "attemptNumber"
        FROM grade_publication publication
        LEFT JOIN submission_attempt attempt ON attempt.id = publication.attempt_id
        WHERE publication.assignment_id IN (${Prisma.join(
          assignmentIds.map((id) => Prisma.sql`${id}::uuid`),
        )})
        ${personId ? Prisma.sql`AND publication.person_id = ${personId}::uuid` : Prisma.empty}
        ORDER BY publication.assignment_id, publication.person_id,
          publication.revision`,
    );
  }

  /** Whether this exact grade container already has a published revision. */
  private async publishedFor(transaction: Transaction, gradeId: string) {
    const rows = await transaction.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM grade_publication
      WHERE grade_publication.grade_id = ${gradeId}::uuid`;
    return (rows[0]?.total ?? 0) > 0;
  }

  /**
   * Every recorded amendment of the listed assignments, newest first, with the
   * latest published revision of its container. The marking surface projects them
   * so a requester and a reviewer act on the same history the decision route
   * enforces, rather than on a separately fetched copy that could disagree.
   */
  private async amendmentsFor(
    transaction: Transaction,
    assignmentIds: readonly string[],
    personId?: string,
  ) {
    if (!assignmentIds.length) return [];
    return transaction.$queryRaw<AmendmentRow[]>(
      Prisma.sql`SELECT amendment.id, amendment.grade_id AS "gradeId",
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
          attempt.attempt_number AS "attemptNumber",
          (SELECT MAX(newer.revision) FROM grade_publication newer
             WHERE newer.grade_id = amendment.grade_id) AS "latestRevision"
        FROM grade_amendment amendment
        JOIN user_account requester ON requester.id = amendment.requested_by
        LEFT JOIN submission_attempt attempt ON attempt.id = amendment.attempt_id
        WHERE amendment.assignment_id IN (${Prisma.join(
          assignmentIds.map((id) => Prisma.sql`${id}::uuid`),
        )})
        ${personId ? Prisma.sql`AND amendment.person_id = ${personId}::uuid` : Prisma.empty}
        ORDER BY amendment.requested_at DESC, amendment.id`,
    );
  }

  /**
   * The derived view of one draft. Staleness is computed here from the stored
   * binding against the assignment's *current* values, never read from a flag, so
   * a write that bypassed the protocol cannot make a stale draft look fresh.
   */
  private presentDraft(
    row: DraftRow,
    current: CurrentBinding,
    actor: Actor,
    mayPublish: boolean,
    keys: SubjectKeys,
  ) {
    const staleness: DraftStaleness = draftStaleness(
      {
        eligibilityVersion: row.eligibilityVersion,
        maximumScore: row.maximumScore,
      },
      {
        eligibilityVersion: row.eligibilityFloor,
        maximumScore: current.maximumScore,
      },
    );
    const scoreWithinCurrentMaximum = draftScoreInRange(
      row.score,
      current.maximumScore,
    );
    return {
      id: row.id,
      gradeId: row.gradeId,
      personId: row.personId,
      enrollmentId: row.enrollmentId,
      attemptId: row.attemptId,
      attemptNumber: row.attemptNumber,
      score: row.score,
      // Feedback is returned verbatim as text. It is never escaped into markup
      // and never interpreted, so what a marker typed is exactly what a reader
      // receives. Stored sealed (SRS M07-02); opened only here, for a reader
      // the query already authorized.
      feedback: openRecord('grade-feedback', row.gradeId, row.feedback, keys),
      maximumScore: row.maximumScore,
      eligibilityVersion: row.eligibilityVersion,
      version: row.version,
      confirmedAt: row.confirmedAt,
      confirmedByMe: row.confirmedBy === actor.userId,
      approvedAt: row.approvedAt,
      authoredByMe: row.createdBy === actor.userId,
      stale: staleness !== null,
      staleReason: staleness,
      scoreWithinCurrentMaximum,
      // Only an actor who actually holds the reviewed sign-off action, on a draft
      // that is still true, may confirm. A drafting TA therefore sees `false`
      // here even before the route refuses them.
      canConfirm:
        mayPublish &&
        staleness === null &&
        scoreWithinCurrentMaximum &&
        !current.resultsPublished,
      description: staleDraftDescription(staleness),
    };
  }

  private effectiveDue(row: AssignmentRow, extended: Date | null) {
    return extended ?? row.dueAt;
  }

  private presentStudent(
    keys: SubjectKeys,
    row: AssignmentRow,
    personId: string,
    attempts: readonly AttemptRow[],
    extended: Date | null,
    draft: DraftRow | undefined,
    actor: Actor,
    mayPublish: boolean,
    now: Date,
    published: readonly PublicationRow[] = [],
    amendments: readonly AmendmentRow[] = [],
    mayRequestAmendment = false,
    mayApproveAmendment = false,
    mayRejectAmendment = false,
  ) {
    const due = this.effectiveDue(row, extended);
    const assessment = assessAttempts(
      attempts.map((attempt) => ({
        id: attempt.id,
        attemptNumber: attempt.attemptNumber,
        personId: attempt.personId,
        receivedAt: attempt.receivedAt,
        scanState: attempt.available ? attempt.scanState : ('ERROR' as const),
      })),
      due,
    );
    const current: CurrentBinding = {
      maximumScore: row.maxScore,
      // This student's container, never the assignment-wide marker.
      resultsPublished: published.length > 0,
    };
    const readiness = publicationReadiness({
      now,
      effectiveDeadline: due,
      // "Already published" is a fact about *this student's* container, not about
      // the assignment: publishing one result does not publish anybody else's, and
      // a marker on the assignment must not make a second student look released.
      alreadyPublished: published.length > 0,
      draft: draft
        ? {
            binding: {
              eligibilityVersion: draft.eligibilityVersion,
              maximumScore: draft.maximumScore,
            },
            attemptId: draft.attemptId,
            score: draft.score,
            confirmedAt: draft.confirmedAt,
            approvedAt: draft.approvedAt,
          }
        : null,
      current: {
        eligibilityVersion: draft?.eligibilityFloor ?? row.eligibilityVersion,
        maximumScore: row.maxScore,
      },
      eligibleAttemptId: assessment.eligibleAttemptId,
      publicationHeld: assessment.publicationHeld,
    });
    return {
      personId,
      displayName: attempts[0]?.displayName ?? 'Enrolled student',
      enrollmentId: attempts[0]?.enrollmentId ?? null,
      effectiveDueAt: due,
      effectiveDueDisplay: formatInstant(due, row.dueTimeZone),
      deadlineSource: extended ? 'EXTENSION' : 'ASSIGNMENT',
      eligibleAttemptId: assessment.eligibleAttemptId,
      eligibleAttemptNumber: assessment.eligibleAttemptNumber,
      publicationHeld: assessment.publicationHeld,
      heldBy: assessment.heldBy,
      lateAttempts: assessment.lateAttempts,
      aLaterAttemptIsNotEligible: assessment.aLaterAttemptIsNotEligible,
      draft: draft
        ? this.presentDraft(draft, current, actor, mayPublish, keys)
        : null,
      // The publication decision belongs to the server, and a marker sees both
      // halves: whether releasing is legitimate, and what (if anything) has
      // already been released. A published revision is never offered for edit.
      publication: {
        ready: readiness.ready,
        blockers: readiness.blockers,
        description: readiness.description,
        // Only a holder of the reviewed sign-off action is ever told `true`, so a
        // drafting TA's row says `false` before the route refuses them.
        canPublish: mayPublish && readiness.ready,
        // *This student's* release instant, not the assignment's marker: one
        // student's publication must never make a classmate's row read as
        // released.
        publishedAt: published[published.length - 1]?.publishedAt ?? null,
      },
      results: published.map((entry) => this.presentPublished(entry, keys)),
      // The correction workflow, projected from the same rows the decision route
      // enforces. `gradeId` is the container a proposal names; `latest` is the
      // revision a proposal must cite; and each recorded request carries its own
      // fixed blockers, so a reviewer reads the reason rather than guessing one.
      amendments: {
        gradeId: gradeIdFor(row, draft, published),
        latestRevision:
          published.length > 0
            ? published[published.length - 1]!.revision
            : null,
        canRequest: mayRequestAmendment,
        canApprove: mayApproveAmendment,
        canReject: mayRejectAmendment,
        items: amendments.map((entry) =>
          presentAmendment(entry, {
            keys,
            viewerUserId: actor.userId,
            viewerPersonId: actor.personId,
            now,
            canApprove: mayApproveAmendment,
            canReject: mayRejectAmendment,
            // Whether the *requester* still holds the authority they proposed
            // under is decided in the committing transaction and re-read on the
            // decision route; the listing reports the weaker, honest state rather
            // than claiming a decision would succeed.
            requesterEligible: true,
          }),
        ),
      },
      attempts: attempts.map((attempt) => {
        const timely = attempt.receivedAt.getTime() <= due.getTime();
        return {
          id: attempt.id,
          attemptNumber: attempt.attemptNumber,
          receivedAt: attempt.receivedAt,
          receivedDisplay: formatInstant(attempt.receivedAt, row.dueTimeZone),
          scanState: attempt.scanState,
          available: attempt.available,
          timely,
        };
      }),
    };
  }

  /**
   * One published revision for a reader. The value is the committed one; nothing
   * here is derived from the mutable draft, so a later draft write cannot change
   * what appears to have been released.
   *
   * `amended` says whether this revision was produced by an approved amendment.
   * It is a fact about the row (`amendment_id`), not a client-side inference from
   * the revision number, so a reader can never be told a correction happened when
   * none did.
   */
  private presentPublished(row: PublicationRow, keys: SubjectKeys) {
    return {
      id: row.id,
      attemptId: row.attemptId,
      attemptNumber: row.attemptNumber,
      revision: row.revision,
      score: row.score,
      feedback: openRecord('grade-feedback', row.gradeId, row.feedback, keys),
      maximumScore: row.maximumScore,
      publishedAt: row.publishedAt,
      amended: row.amendmentId !== null,
      description: publishedResultDescription({
        revision: row.revision,
        maximumScore: row.maximumScore,
      }),
    };
  }

  /**
   * The marking surface: assignments the caller may grade in, with each enrolled
   * student's eligible attempt and — for staff only — the draft in progress.
   *
   * A student holds `grade.read` but no teaching duty, so the same predicate
   * yields an empty, un-manageable view for them: there is no path by which a
   * student could see a draft before #19 publishes a result.
   */
  async marking(
    session: AuthenticatedMfa,
    query: { assignmentId?: string; offeringId?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const assignments = await transaction.$queryRaw<AssignmentRow[]>(
        Prisma.sql`SELECT ${assignmentColumns}
          FROM assignment course_assignment
          JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          WHERE course_offering.status <> 'ARCHIVED'
          AND ${this.staffPredicate(session, actor, Prisma.sql`course_assignment.offering_id`)}
          ${query.assignmentId ? Prisma.sql`AND course_assignment.id = ${query.assignmentId}::uuid` : Prisma.empty}
          ${query.offeringId ? Prisma.sql`AND course_assignment.offering_id = ${query.offeringId}::uuid` : Prisma.empty}
          ORDER BY course_offering.id, course_assignment.due_at, course_assignment.id
          LIMIT ${query.limit}`,
      );
      const offerings = await transaction.$queryRaw<
        {
          id: string;
          courseCode: string;
          sectionCode: string;
          termCode: string;
          status: string;
        }[]
      >(
        Prisma.sql`SELECT course_offering.id, course.code AS "courseCode",
            course_offering.section_code AS "sectionCode", term.code AS "termCode",
            course_offering.status::text AS status
          FROM offering course_offering
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          WHERE course_offering.status <> 'ARCHIVED'
          AND ${this.staffPredicate(session, actor, Prisma.sql`course_offering.id`)}
          ORDER BY course.code, course_offering.section_code LIMIT 50`,
      );
      const assignmentIds = assignments.map((row) => row.id);
      // Sequential on purpose: an interactive transaction owns one connection, so
      // parallel statements would only queue behind each other while obscuring
      // the order the predicate reads them in.
      const attempts = await this.attemptsFor(transaction, assignmentIds);
      const drafts = await this.draftsFor(transaction, assignmentIds);
      const publications = await this.publicationsFor(
        transaction,
        assignmentIds,
      );
      // The deadline rule is decided against one instant for the whole listing, so
      // two rows in the same response cannot disagree about "now".
      const now = await this.statementNow(transaction);
      const publishable = await this.publishableOfferings(
        transaction,
        session,
        actor,
        [...new Set(assignments.map((row) => row.offeringId))],
      );
      const amendmentRows = await this.amendmentsFor(
        transaction,
        assignmentIds,
      );
      const offeringIds = [
        ...new Set(assignments.map((row) => row.offeringId)),
      ];
      const requestableOfferings = await this.offeringsHolding(
        transaction,
        session,
        actor,
        offeringIds,
        amendmentRequestPairs,
      );
      const approvableOfferings = await this.offeringsHolding(
        transaction,
        session,
        actor,
        offeringIds,
        amendmentApprovePairs,
      );
      const rejectableOfferings = await this.offeringsHolding(
        transaction,
        session,
        actor,
        offeringIds,
        amendmentRejectPairs,
      );
      // Each student's own extension, joined on the exact enrollment, so the
      // derived timeliness uses the correct effective deadline per person.
      const extensions = assignmentIds.length
        ? await transaction.$queryRaw<
            { assignmentId: string; personId: string; newDueAt: Date }[]
          >(
            Prisma.sql`SELECT extension.assignment_id AS "assignmentId",
                extension.person_id AS "personId",
                extension.new_due_at AS "newDueAt"
              FROM extension
              WHERE extension.assignment_id IN (${Prisma.join(
                assignmentIds.map((id) => Prisma.sql`${id}::uuid`),
              )})`,
          )
        : [];
      const keys = await loadSubjectKeys(transaction, [
        ...drafts.map((draft) => draft.feedback),
        ...publications.map((entry) => entry.feedback),
        ...amendmentRows.flatMap((entry) => [
          entry.proposedFeedback,
          entry.reason,
        ]),
      ]);
      return {
        syntheticOnly: true,
        draftingRequirement:
          'Drafting requires a live grade.draft grant, a live teaching duty in the same offering and no enrollment of the acting person in it. A draft binds the exact attempt and the eligibility revision and maximum score read under the shared assignment lock; it is not a published result.',
        manageable: offerings.length > 0,
        items: assignments.map((row) => {
          const rows = attempts.filter(
            (attempt) => attempt.assignmentId === row.id,
          );
          const persons = [...new Set(rows.map((attempt) => attempt.personId))];
          const mayPublish = publishable.has(row.offeringId);
          const mayRequestAmendment = requestableOfferings.has(row.offeringId);
          const mayApproveAmendment = approvableOfferings.has(row.offeringId);
          const mayRejectAmendment = rejectableOfferings.has(row.offeringId);
          return {
            ...row,
            dueDisplay: formatInstant(row.dueAt, row.dueTimeZone),
            resultsPublished: row.resultsPublishedAt !== null,
            students: persons.map((personId) =>
              this.presentStudent(
                keys,
                row,
                personId,
                rows.filter((attempt) => attempt.personId === personId),
                extensions.find(
                  (extension) =>
                    extension.assignmentId === row.id &&
                    extension.personId === personId,
                )?.newDueAt ?? null,
                drafts.find(
                  (draft) =>
                    draft.assignmentId === row.id &&
                    draft.personId === personId,
                ),
                actor,
                mayPublish,
                now,
                publications.filter(
                  (entry) =>
                    entry.assignmentId === row.id &&
                    entry.personId === personId,
                ),
                amendmentRows.filter(
                  (entry) =>
                    entry.assignmentId === row.id &&
                    entry.personId === personId,
                ),
                mayRequestAmendment,
                mayApproveAmendment,
                mayRejectAmendment,
              ),
            ),
          };
        }),
        offerings,
        truncated: assignments.length === query.limit,
      };
    });
  }

  /** The database's own instant, read once per transaction. */
  private async statementNow(transaction: Transaction) {
    const rows = await transaction.$queryRaw<
      { now: Date }[]
    >`SELECT statement_timestamp() AS now`;
    return rows[0]!.now;
  }

  /** One assignment's marking detail; a guessed or foreign identifier denies. */
  async detail(session: AuthenticatedMfa, assignmentId: string) {
    const result = await this.marking(session, {
      assignmentId,
      limit: 1,
    });
    const item = result.items[0];
    if (!item) {
      const actor = await this.transaction((transaction) =>
        this.actor(transaction, session),
      );
      await this.deny('grade.read.denied', actor.userId, assignmentId);
    }
    return item;
  }

  /**
   * Resolves the assignment's offering and refuses a caller who may not draft in
   * it. A missing assignment and an unauthorized one are the same denial, so the
   * route is not an existence oracle.
   */
  private async draftable(
    transaction: Transaction,
    session: AuthenticatedMfa,
    assignmentId: string,
    action = 'grade.draft',
  ) {
    const actor = await this.actor(transaction, session);
    const target = (
      await transaction.$queryRaw<{ offeringId: string; status: string }[]>`
        SELECT course_assignment.offering_id AS "offeringId",
          course_offering.status::text AS status
        FROM assignment course_assignment
        JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
        WHERE course_assignment.id = ${assignmentId}::uuid`
    )[0];
    if (!target) await this.deny('grade.draft.denied', actor.userId);
    if (target!.status === 'ARCHIVED')
      throw new ConflictException(
        'This offering is archived and does not accept grade drafts',
      );
    const allowed = (
      await transaction.$queryRaw<{ allowed: boolean }[]>(
        Prisma.sql`SELECT EXISTS (
          SELECT 1 FROM offering course_offering
          WHERE course_offering.id = ${target!.offeringId}::uuid
          AND ${this.staffPredicate(
            session,
            actor,
            Prisma.sql`course_offering.id`,
            [{ action, kind: GRADE_KIND }],
          )}
        ) AS allowed`,
      )
    )[0];
    if (!allowed?.allowed)
      await this.deny(`${action}.denied`, actor.userId, assignmentId);
    return { actor, offeringId: target!.offeringId };
  }

  /**
   * The attempt a draft may bind. The identifier must name an attempt of this
   * exact assignment, enrollment and person, and that attempt must be the one the
   * selection rule currently chooses — the latest timely clean one. A wrong
   * student or a wrong assignment is a uniform denial; an attempt that is merely
   * not eligible (pending, rejected, late, or superseded) is a conflict, because
   * the caller is authorized but the binding is no longer true.
   */
  private async bindableAttempt(
    transaction: Transaction,
    assignment:
      AssignmentRow | { id: string; dueTimeZone: string; dueAt: Date },
    enrollment: { id: string; personId: string },
    attemptId: string,
    extendedDueAt: Date | null,
    actorId: string,
  ) {
    const attempts = await transaction.$queryRaw<AttemptRow[]>(
      Prisma.sql`SELECT attempt.id, attempt.assignment_id AS "assignmentId",
          attempt.person_id AS "personId",
          attempt.enrollment_id AS "enrollmentId",
          attempt.attempt_number AS "attemptNumber",
          attempt.received_at AS "receivedAt",
          CASE WHEN file.deleted_at IS NULL THEN file.status::text ELSE 'ERROR' END AS "scanState",
          (file.deleted_at IS NULL) AS available,
          person.display_name AS "displayName"
        FROM submission_attempt attempt
        JOIN private_file file ON file.id = attempt.private_file_id
        JOIN person ON person.id = attempt.person_id
        WHERE attempt.assignment_id = ${assignment.id}::uuid
        AND attempt.person_id = ${enrollment.personId}::uuid
        AND attempt.enrollment_id = ${enrollment.id}::uuid
        ORDER BY attempt.attempt_number`,
    );
    const found = attempts.find((attempt) => attempt.id === attemptId);
    // A name that is not an attempt of this student, this enrollment and this
    // assignment is not a "not yet" answer; it is not this caller's record at all.
    if (!found) await this.deny('grade.draft.denied', actorId, attemptId);
    const named = found!;
    const assessment = assessAttempts(
      attempts.map((attempt) => ({
        id: attempt.id,
        attemptNumber: attempt.attemptNumber,
        personId: attempt.personId,
        receivedAt: attempt.receivedAt,
        scanState: attempt.available ? attempt.scanState : ('ERROR' as const),
      })),
      extendedDueAt ?? assignment.dueAt,
    );
    if (assessment.eligibleAttemptId !== attemptId) {
      const state = named.scanState;
      throw new ConflictException(
        state !== 'CLEAN'
          ? 'A grade draft requires a clean submission attempt; this one is not usable for assessment'
          : 'That attempt is no longer the selected attempt for this student; recheck the eligibility revision before grading',
      );
    }
    return { attempts, named };
  }

  /** The exact enrollment named by the caller, in this delivery and still live. */
  private async liveEnrollment(
    transaction: Transaction,
    offeringId: string,
    enrollmentId: string,
    actorId: string,
  ) {
    const rows = await transaction.$queryRaw<
      { id: string; personId: string }[]
    >`SELECT enrollment.id, enrollment.person_id AS "personId"
      FROM enrollment
      WHERE enrollment.id = ${enrollmentId}::uuid
      AND enrollment.offering_id = ${offeringId}::uuid
      AND enrollment.status = 'ENROLLED'`;
    if (!rows[0]) await this.deny('grade.draft.denied', actorId, enrollmentId);
    return rows[0]!;
  }

  private async extensionFor(
    transaction: Transaction,
    assignmentId: string,
    personId: string,
  ) {
    const rows = await transaction.$queryRaw<{ newDueAt: Date }[]>`
      SELECT new_due_at AS "newDueAt" FROM extension
      WHERE assignment_id = ${assignmentId}::uuid
      AND person_id = ${personId}::uuid`;
    return rows[0]?.newDueAt ?? null;
  }

  /**
   * Saves a draft for the exact attempt, score and plain-text feedback.
   *
   * Order of operations is the contract:
   *   1. resolve the owning offering and check `grade.draft` with a live teaching
   *      duty and no conflict of interest, before any state is read;
   *   2. take the shared assignment row lock;
   *   3. read the revision, maximum and publication marker under it, and refuse a
   *      caller that is not binding to the current ones (`409`, never a silent
   *      reinterpretation);
   *   4. validate the named attempt against the selection rule and the score
   *      against the current maximum;
   *   5. write the container, the draft and the audit row in one transaction.
   */
  async createDraft(
    session: AuthenticatedMfa,
    input: {
      assignmentId: string;
      enrollmentId: string;
      attemptId: string;
      score: number;
      feedback: string;
      expectedEligibilityVersion: number;
      expectedMaximumScore: number;
    },
  ) {
    return this.transaction(async (transaction) => {
      const { actor, offeringId } = await this.draftable(
        transaction,
        session,
        input.assignmentId,
      );
      const state = await lockAssignment(transaction, input.assignmentId);
      if (!state) await this.deny('grade.draft.denied', actor.userId);
      const enrollment = await this.liveEnrollment(
        transaction,
        offeringId,
        input.enrollmentId,
        actor.userId,
      );
      await this.assertGradingOpen(
        transaction,
        state!,
        enrollment.id,
        input,
        'recheck the attempt selection before saving a draft',
      );
      const extended = await this.extensionFor(
        transaction,
        input.assignmentId,
        enrollment.personId,
      );
      const { named } = await this.bindableAttempt(
        transaction,
        state!,
        enrollment,
        input.attemptId,
        extended,
        actor.userId,
      );
      // Range checks are against the maximum read under the lock, so a score can
      // never be authored against a denominator that is not current.
      if (!draftScoreInRange(input.score, state!.maxScore))
        throw new BadRequestException(
          `The score must be an integer between 0 and ${state!.maxScore}`,
        );
      const existing = (
        await transaction.$queryRaw<{ id: string }[]>`
          SELECT draft.id FROM grade_draft draft
          WHERE draft.assignment_id = ${input.assignmentId}::uuid
          AND draft.enrollment_id = ${input.enrollmentId}::uuid`
      )[0];
      if (existing)
        throw new ConflictException(
          'A draft already exists for this student on this assignment; edit that draft instead',
        );
      // The container is stable per (assignment, enrollment): a pre-existing row
      // (for example one created by an earlier failed attempt in the same
      // transaction history) is reused rather than duplicated.
      await transaction.$executeRaw`
        INSERT INTO grade(id, assignment_id, enrollment_id, offering_id, person_id)
        VALUES (${randomUUID()}::uuid, ${input.assignmentId}::uuid,
          ${enrollment.id}::uuid, ${offeringId}::uuid,
          ${enrollment.personId}::uuid)
        ON CONFLICT (assignment_id, enrollment_id) DO NOTHING`;
      const grade = (
        await transaction.$queryRaw<{ id: string }[]>`
          SELECT grade.id FROM grade
          WHERE grade.assignment_id = ${input.assignmentId}::uuid
          AND grade.enrollment_id = ${enrollment.id}::uuid`
      )[0]!;
      const draftId = randomUUID();
      // SRS M07-05: sealed under the student's own data key.
      const subject = input.feedback
        ? await subjectKeyFor(transaction, enrollment.personId)
        : null;
      try {
        await transaction.$executeRaw`
          INSERT INTO grade_draft(
            id, grade_id, assignment_id, enrollment_id, offering_id, person_id,
            attempt_id, score, feedback_plaintext, eligibility_version,
            maximum_score, created_by
          ) VALUES (
            ${draftId}::uuid, ${grade.id}::uuid, ${input.assignmentId}::uuid,
            ${enrollment.id}::uuid, ${offeringId}::uuid,
            ${enrollment.personId}::uuid, ${input.attemptId}::uuid,
            ${input.score},
            ${sealRecord('grade-feedback', grade.id, input.feedback, subject)},
            ${state!.eligibilityVersion},
            ${state!.maxScore}, ${actor.userId}::uuid
          )`;
      } catch (error) {
        this.mapConstraint(error);
      }
      await this.success(
        transaction,
        'grade.draft.created',
        actor.userId,
        draftId,
      );
      const row = await this.draftById(transaction, draftId);
      const keys = await loadSubjectKeys(transaction, [row!.feedback]);
      return this.presentDraft(
        row!,
        {
          maximumScore: state!.maxScore,
          resultsPublished: false,
        },
        actor,
        await this.canPublish(transaction, session, actor, offeringId),
        keys,
      );
    });
  }

  /**
   * Whether ordinary grading of this one student is open and the caller has seen
   * everything that concerns them. Read under the assignment lock.
   *
   * The expected revision may lag the counter — a classmate's upload between the
   * read and this write is not this student's business (F13) — but never the
   * student's own floor, and it can never claim a revision that does not exist.
   */
  private async assertGradingOpen(
    transaction: Transaction,
    state: AssignmentEligibilityState,
    enrollmentId: string,
    expected: {
      expectedEligibilityVersion: number;
      expectedMaximumScore: number;
    },
    advice: string,
  ) {
    const published = await transaction.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM grade_publication
      WHERE assignment_id = ${state.id}::uuid
      AND enrollment_id = ${enrollmentId}::uuid`;
    if ((published[0]?.total ?? 0) > 0)
      throw new ConflictException(
        'A result has been published for this student; ordinary grading is closed',
      );
    const floor = await eligibilityFloor(transaction, state.id, enrollmentId);
    this.assertSeen(state, floor, expected, advice);
    return floor;
  }

  private assertSeen(
    state: AssignmentEligibilityState,
    floor: number,
    expected: {
      expectedEligibilityVersion: number;
      expectedMaximumScore: number;
    },
    advice: string,
  ) {
    if (
      expected.expectedEligibilityVersion < floor ||
      expected.expectedEligibilityVersion > state.eligibilityVersion
    )
      throw new ConflictException(`Stale eligibility revision: ${advice}`);
    if (state.maxScore !== expected.expectedMaximumScore)
      throw new ConflictException(`Stale maximum score: ${advice}`);
  }

  /**
   * Maps the SQL-boundary refusals onto the same HTTP answers the service would
   * give, so a direct writer and the API cannot disagree about what a conflict is.
   */
  private mapConstraint(error: unknown): never {
    const message = constraintMessage(error);
    if (/outside the maximum score|integer between/i.test(message))
      throw new BadRequestException();
    if (/already exists|duplicate key/i.test(message))
      throw new ConflictException(
        'A draft already exists for this student on this assignment',
      );
    if (
      /eligibility revision|maximum score|published|clean submission attempt|live submission attempt|own assignment attempt|version 0|invalid input/i.test(
        message,
      )
    )
      throw new ConflictException();
    throw error;
  }

  /**
   * Rewrites a draft. The caller must send the revision, maximum and draft version
   * it saw; any mismatch is `409`. Withdrawal of a reviewer sign-off is not the
   * service's choice to make — the row guard clears it whenever the content or the
   * binding actually changes, so this route cannot preserve a stale confirmation.
   */
  async updateDraft(
    session: AuthenticatedMfa,
    draftId: string,
    input: {
      attemptId?: string;
      score?: number;
      feedback?: string;
      expectedEligibilityVersion: number;
      expectedMaximumScore: number;
      expectedVersion: number;
    },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const existing = await this.draftById(transaction, draftId);
      if (!existing) throw new ForbiddenException();
      const allowed = (
        await transaction.$queryRaw<{ allowed: boolean }[]>(
          Prisma.sql`SELECT EXISTS (
            SELECT 1 FROM offering course_offering
            WHERE course_offering.id = ${existing.offeringId}::uuid
            AND ${this.staffPredicate(session, actor, Prisma.sql`course_offering.id`, draftPairs)}
          ) AS allowed`,
        )
      )[0];
      if (!allowed?.allowed)
        await this.deny('grade.draft.denied', actor.userId, draftId);
      const state = await lockAssignment(transaction, existing.assignmentId);
      if (!state) throw new ForbiddenException();
      await this.assertGradingOpen(
        transaction,
        state,
        existing.enrollmentId,
        input,
        'recheck the attempt selection before saving this draft',
      );
      if (existing.version !== input.expectedVersion)
        throw new ConflictException();
      const enrollment = {
        id: existing.enrollmentId,
        personId: existing.personId,
      };
      const extended = await this.extensionFor(
        transaction,
        existing.assignmentId,
        existing.personId,
      );
      // The attempt that will be stored must be the one the selection rule
      // currently chooses. Naming the superseded attempt is a conflict, not a
      // silent rebind.
      const attemptId = input.attemptId ?? existing.attemptId;
      await this.bindableAttempt(
        transaction,
        state,
        enrollment,
        attemptId,
        extended,
        actor.userId,
      );
      const score = input.score ?? existing.score;
      if (!draftScoreInRange(score, state.maxScore))
        throw new BadRequestException(
          `The score must be an integer between 0 and ${state.maxScore}`,
        );
      const subject = input.feedback
        ? await subjectKeyFor(transaction, existing.personId)
        : null;
      try {
        const updated = await transaction.$executeRaw`
          UPDATE grade_draft SET
            attempt_id = ${attemptId}::uuid,
            score = ${score},
            feedback_plaintext = ${
              input.feedback === undefined
                ? existing.feedback
                : sealRecord(
                    'grade-feedback',
                    existing.gradeId,
                    input.feedback,
                    subject,
                  )
            },
            eligibility_version = ${state.eligibilityVersion},
            maximum_score = ${state.maxScore}
          WHERE id = ${draftId}::uuid AND version = ${input.expectedVersion}`;
        if (!updated) throw new ConflictException();
      } catch (error) {
        if (error instanceof ConflictException) throw error;
        this.mapConstraint(error);
      }
      await this.success(
        transaction,
        'grade.draft.updated',
        actor.userId,
        draftId,
      );
      const row = await this.draftById(transaction, draftId);
      const keys = await loadSubjectKeys(transaction, [row!.feedback]);
      return this.presentDraft(
        row!,
        {
          maximumScore: state.maxScore,
          resultsPublished: false,
        },
        actor,
        await this.canPublish(transaction, session, actor, existing.offeringId),
        keys,
      );
    });
  }

  /**
   * Reviewer sign-off over the exact stored draft.
   *
   * The action is `grade.publish`, which the reviewed catalog grants to an
   * instructor and not to a teaching assistant. Planting a `grade.publish` grant
   * on a TA role therefore authorizes nothing: the catalog, not the grant row,
   * decides which roles may hold it. This is not publication — #19 publishes an
   * immutable revision — but it is the reviewed distinction between drafting and
   * signing off.
   */
  async confirmDraft(
    session: AuthenticatedMfa,
    draftId: string,
    input: {
      expectedEligibilityVersion: number;
      expectedMaximumScore: number;
      expectedVersion: number;
    },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const existing = await this.draftById(transaction, draftId);
      if (!existing) throw new ForbiddenException();
      const allowed = (
        await transaction.$queryRaw<{ allowed: boolean }[]>(
          Prisma.sql`SELECT EXISTS (
            SELECT 1 FROM offering course_offering
            WHERE course_offering.id = ${existing.offeringId}::uuid
            AND ${this.staffPredicate(session, actor, Prisma.sql`course_offering.id`, publishPairs)}
          ) AS allowed`,
        )
      )[0];
      if (!allowed?.allowed)
        await this.deny('grade.publish.denied', actor.userId, draftId);
      const state = await lockAssignment(transaction, existing.assignmentId);
      if (!state) throw new ForbiddenException();
      const floor = await this.assertGradingOpen(
        transaction,
        state,
        existing.enrollmentId,
        input,
        'the draft must be rechecked before it can be signed off',
      );
      if (existing.version !== input.expectedVersion)
        throw new ConflictException();
      // The *stored* binding must also still be the current one: passing the
      // current values is not the same as having revalidated the draft against
      // them.
      if (
        draftStaleness(
          {
            eligibilityVersion: existing.eligibilityVersion,
            maximumScore: existing.maximumScore,
          },
          { eligibilityVersion: floor, maximumScore: state.maxScore },
        ) !== null
      )
        throw new ConflictException(
          'This draft is stale; recheck the attempt selection and the score range first',
        );
      if (!draftScoreInRange(existing.score, state.maxScore))
        throw new ConflictException(
          'This draft score is outside the current maximum; recheck it first',
        );
      try {
        const updated = await transaction.$executeRaw`
          UPDATE grade_draft SET confirmed_by = ${actor.userId}::uuid,
            confirmed_at = clock_timestamp()
          WHERE id = ${draftId}::uuid AND version = ${input.expectedVersion}`;
        if (!updated) throw new ConflictException();
      } catch (error) {
        if (error instanceof ConflictException) throw error;
        this.mapConstraint(error);
      }
      await this.success(
        transaction,
        'grade.draft.confirmed',
        actor.userId,
        draftId,
      );
      const row = await this.draftById(transaction, draftId);
      const keys = await loadSubjectKeys(transaction, [row!.feedback]);
      return this.presentDraft(
        row!,
        {
          maximumScore: state.maxScore,
          resultsPublished: false,
        },
        actor,
        true,
        keys,
      );
    });
  }

  /**
   * SRS M03-03: who may approve a confirmed draft in an offering.
   *
   * Approval is oversight, not teaching, so it follows the reporting rule: an
   * academic manager's delegated organization or university scope is itself the
   * authority, while a course coordinator also needs a live coordinator duty in
   * the exact delivery. A person enrolled in the delivery is refused either way.
   */
  private approverPredicate(
    session: AuthenticatedMfa,
    actor: Actor,
    offeringExpression: Prisma.Sql,
  ) {
    return reportingPredicate(
      this.sessionActor(session),
      actor,
      [{ action: 'grade.approve', kind: GRADE_KIND }],
      offeringExpression,
    );
  }

  /** People who already acted on this draft, or whom it is about. */
  private async draftParticipants(
    transaction: Transaction,
    draft: Pick<DraftRow, 'personId' | 'createdBy' | 'confirmedBy'>,
  ) {
    const rows = await transaction.$queryRaw<{ personId: string }[]>`
      SELECT person_id AS "personId" FROM user_account
      WHERE id IN (${draft.createdBy}::uuid, ${draft.confirmedBy ?? draft.createdBy}::uuid)`;
    return new Set([draft.personId, ...rows.map((row) => row.personId)]);
  }

  /**
   * The approval queue: confirmed, unapproved, unpublished drafts in offerings
   * this session may approve. Each row says whether *this* person may approve it,
   * because the marker, the confirmer and the student never may.
   */
  async approvals(session: AuthenticatedMfa) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const rows = await transaction.$queryRaw<
        (DraftRow & {
          courseCode: string;
          sectionCode: string;
          termCode: string;
          assignmentTitle: string;
          studentName: string;
          markerName: string;
          confirmerName: string | null;
          participantPersons: string[];
        })[]
      >(
        Prisma.sql`SELECT ${draftColumns},
            course.code AS "courseCode",
            course_offering.section_code AS "sectionCode",
            term.code AS "termCode",
            course_assignment.title AS "assignmentTitle",
            student.display_name AS "studentName",
            marker_person.display_name AS "markerName",
            confirmer_person.display_name AS "confirmerName",
            ARRAY[draft.person_id, marker.person_id, confirmer.person_id]::text[]
              AS "participantPersons"
          FROM grade_draft draft
          JOIN assignment course_assignment ON course_assignment.id = draft.assignment_id
          JOIN offering course_offering ON course_offering.id = draft.offering_id
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          JOIN person student ON student.id = draft.person_id
          JOIN user_account marker ON marker.id = draft.created_by
          JOIN person marker_person ON marker_person.id = marker.person_id
          LEFT JOIN user_account confirmer ON confirmer.id = draft.confirmed_by
          LEFT JOIN person confirmer_person ON confirmer_person.id = confirmer.person_id
          WHERE draft.confirmed_at IS NOT NULL AND draft.approved_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM grade_publication publication
            WHERE publication.grade_id = draft.grade_id)
          AND ${this.approverPredicate(session, actor, Prisma.sql`draft.offering_id`)}
          ORDER BY draft.confirmed_at, draft.id
          LIMIT 100`,
      );
      const keys = await loadSubjectKeys(
        transaction,
        rows.map((row) => row.feedback),
      );
      return {
        syntheticOnly: true,
        requirement:
          'Draft -> Confirmed -> Approved -> Published. An academic manager or course coordinator who is not the student, the marker or the confirmer approves the exact confirmed mark; any later change withdraws the approval.',
        items: rows.map((row) => {
          const stale =
            draftStaleness(
              {
                eligibilityVersion: row.eligibilityVersion,
                maximumScore: row.maximumScore,
              },
              {
                eligibilityVersion: row.eligibilityFloor,
                maximumScore: row.maximumScore,
              },
            ) !== null;
          const conflicted = row.participantPersons.includes(actor.personId);
          return {
            draftId: row.id,
            version: row.version,
            courseCode: row.courseCode,
            sectionCode: row.sectionCode,
            termCode: row.termCode,
            assignmentTitle: row.assignmentTitle,
            studentName: row.studentName,
            score: row.score,
            maximumScore: row.maximumScore,
            feedback: openRecord(
              'grade-feedback',
              row.gradeId,
              row.feedback,
              keys,
            ),
            markerName: row.markerName,
            confirmerName: row.confirmerName,
            confirmedAt: row.confirmedAt,
            stale,
            canApprove: !stale && !conflicted,
            blocker: conflicted
              ? 'You marked, confirmed or are the subject of this result, so someone else must approve it.'
              : stale
                ? 'The draft is stale; the instructor must recheck and confirm it again.'
                : null,
          };
        }),
      };
    });
  }

  /**
   * Approve one exact confirmed draft version (SRS M03-03). The database guard
   * re-checks confirmation and person-level independence and refuses an approval
   * that rides along with any content change.
   */
  async approveDraft(
    session: AuthenticatedMfa,
    draftId: string,
    input: { expectedVersion: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const located = (
        await transaction.$queryRaw<
          { assignmentId: string; offeringId: string }[]
        >`SELECT assignment_id AS "assignmentId", offering_id AS "offeringId"
          FROM grade_draft WHERE id = ${draftId}::uuid`
      )[0];
      if (!located) await this.deny('grade.approve.denied', actor.userId);
      const allowed = (
        await transaction.$queryRaw<{ allowed: boolean }[]>(
          Prisma.sql`SELECT ${this.approverPredicate(session, actor, Prisma.sql`${located!.offeringId}::uuid`)} AS allowed`,
        )
      )[0];
      if (!allowed?.allowed)
        await this.deny('grade.approve.denied', actor.userId, draftId);
      const state = await lockAssignment(transaction, located!.assignmentId);
      if (!state)
        await this.deny('grade.approve.denied', actor.userId, draftId);
      const existing = (await this.draftById(transaction, draftId))!;
      if (
        (await this.draftParticipants(transaction, existing)).has(
          actor.personId,
        )
      )
        await this.deny('grade.approve.conflict', actor.userId, draftId);
      if (await this.publishedFor(transaction, existing.gradeId))
        throw new ConflictException('This result is already published');
      if (existing.confirmedAt === null)
        throw new ConflictException(
          'The draft must be confirmed by an instructor before approval',
        );
      if (existing.version !== input.expectedVersion)
        throw new ConflictException(
          'Stale draft version: reload the approval queue',
        );
      if (
        draftStaleness(
          {
            eligibilityVersion: existing.eligibilityVersion,
            maximumScore: existing.maximumScore,
          },
          {
            eligibilityVersion: existing.eligibilityFloor,
            maximumScore: state!.maxScore,
          },
        ) !== null
      )
        throw new ConflictException(
          'This draft is stale; the instructor must recheck and confirm it again',
        );
      try {
        const updated = await transaction.$executeRaw`
          UPDATE grade_draft SET approved_by = ${actor.userId}::uuid,
            approved_at = clock_timestamp()
          WHERE id = ${draftId}::uuid AND version = ${input.expectedVersion}
          AND approved_at IS NULL`;
        if (!updated) throw new ConflictException();
      } catch (error) {
        if (error instanceof ConflictException) throw error;
        if (
          /independent|confirmed before it is approved|cannot change/i.test(
            constraintMessage(error),
          )
        )
          throw new ConflictException();
        throw error;
      }
      await this.success(
        transaction,
        'grade.draft.approved',
        actor.userId,
        draftId,
      );
      const row = (await this.draftById(transaction, draftId))!;
      return {
        syntheticOnly: true,
        draftId,
        version: row.version,
        approvedAt: row.approvedAt,
      };
    });
  }

  /**
   * Publishes one student's confirmed draft as their immutable result.
   *
   * Order of operations is the contract, and it is the same one every other
   * eligibility-affecting flow uses:
   *
   *   1. resolve the draft's owning offering and check `grade.publish` with a live
   *      teaching duty and no person-level conflict, *before* any state is read;
   *   2. take the shared assignment row lock — before reading the revision, the
   *      maximum, the attempts, the scan states, the extension or the marker, so
   *      this flow strictly serializes against receipt, extension, deadline,
   *      scan and maximum-score changes;
   *   3. read the assignment's authoritative state and the exact draft *under* the
   *      lock, and refuse a caller whose expected revision, maximum or draft
   *      version is not the current one (`409`, never a release of something
   *      else);
   *   4. decide readiness with every condition: the effective deadline has
   *      passed, no relevant timely scan is unresolved, the named attempt is still
   *      the selected one, and the score is inside the frozen maximum;
   *   5. write the immutable revision, set the first-publication marker if this is
   *      the first, advance the shared revision once, and write the audit row —
   *      all in the same transaction, so a failed audit leaves the student with
   *      exactly what they saw before.
   *
   * The marker write is what activates the freeze #16's guard already enforces:
   * from the commit of this transaction the denominator and the ordinary deadline
   * cannot move, so a published result cannot be reinterpreted afterwards.
   */
  async publish(
    session: AuthenticatedMfa,
    draftId: string,
    input: {
      expectedEligibilityVersion: number;
      expectedMaximumScore: number;
      expectedVersion: number;
    },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      // The draft's offering is immutable identity, so reading it to locate the
      // authority check is not reading eligibility-dependent state.
      const located = (
        await transaction.$queryRaw<
          { assignmentId: string; offeringId: string }[]
        >`SELECT grade_draft.assignment_id AS "assignmentId",
            grade_draft.offering_id AS "offeringId"
          FROM grade_draft WHERE grade_draft.id = ${draftId}::uuid`
      )[0];
      if (!located) await this.deny('grade.publish.denied', actor.userId);
      if (
        !(await this.canPublish(
          transaction,
          session,
          actor,
          located!.offeringId,
        ))
      )
        await this.deny('grade.publish.denied', actor.userId, draftId);

      // The one serialization point, taken before any eligibility-dependent read.
      const state = await lockAssignment(transaction, located!.assignmentId);
      if (!state)
        await this.deny('grade.publish.denied', actor.userId, draftId);

      const existing = await this.draftById(transaction, draftId);
      if (!existing) await this.deny('grade.publish.denied', actor.userId);

      // The caller must be releasing exactly the state it read. Each mismatch is
      // its own conflict so the UI can name the reason rather than guess.
      this.assertSeen(
        state!,
        existing!.eligibilityFloor,
        input,
        'recheck the draft before publishing',
      );
      if (existing!.version !== input.expectedVersion)
        throw new ConflictException(
          'Stale draft version: recheck the draft before publishing',
        );

      const extended = await this.extensionFor(
        transaction,
        existing!.assignmentId,
        existing!.personId,
      );
      const attempts = await transaction.$queryRaw<AttemptRow[]>(
        Prisma.sql`SELECT attempt.id, attempt.assignment_id AS "assignmentId",
            attempt.person_id AS "personId",
            attempt.enrollment_id AS "enrollmentId",
            attempt.attempt_number AS "attemptNumber",
            attempt.received_at AS "receivedAt",
            CASE WHEN file.deleted_at IS NULL THEN file.status::text ELSE 'ERROR' END AS "scanState",
            (file.deleted_at IS NULL) AS available,
            person.display_name AS "displayName"
          FROM submission_attempt attempt
          JOIN private_file file ON file.id = attempt.private_file_id
          JOIN person ON person.id = attempt.person_id
          WHERE attempt.assignment_id = ${existing!.assignmentId}::uuid
          AND attempt.person_id = ${existing!.personId}::uuid
          AND attempt.enrollment_id = ${existing!.enrollmentId}::uuid
          ORDER BY attempt.attempt_number`,
      );
      const due = extended ?? state!.dueAt;
      const assessment = assessAttempts(
        attempts.map((attempt) => ({
          id: attempt.id,
          attemptNumber: attempt.attemptNumber,
          personId: attempt.personId,
          receivedAt: attempt.receivedAt,
          scanState: attempt.available ? attempt.scanState : ('ERROR' as const),
        })),
        due,
      );
      const readiness = publicationReadiness({
        now: await this.statementNow(transaction),
        effectiveDeadline: due,
        // Publishing one student's result does not release anybody else's, so the
        // question is whether *this container* already has a revision — not
        // whether the assignment has a marker.
        alreadyPublished: await this.publishedFor(
          transaction,
          existing!.gradeId,
        ),
        draft: {
          binding: {
            eligibilityVersion: existing!.eligibilityVersion,
            maximumScore: existing!.maximumScore,
          },
          attemptId: existing!.attemptId,
          score: existing!.score,
          confirmedAt: existing!.confirmedAt,
          approvedAt: existing!.approvedAt,
        },
        current: {
          eligibilityVersion: existing!.eligibilityFloor,
          maximumScore: state!.maxScore,
        },
        eligibleAttemptId: assessment.eligibleAttemptId,
        publicationHeld: assessment.publicationHeld,
      });
      if (!readiness.ready) {
        const blockers: PublicationBlocker[] = readiness.blockers;
        // A publication that is already done is a conflict about *this* result,
        // not a denial: the caller is authorized and the answer is "not again".
        throw new ConflictException({
          status: 'request-rejected',
          blockers,
          description: readiness.description,
        });
      }

      // The first-publication marker is written *before* the revision row,
      // because `grade_publication_guard` refuses a result on an assignment that
      // has not been marked yet: the freeze has to exist before the value it
      // freezes. `assignment_guard` answers the same write by permanently
      // refusing any later `max_score` or `due_at` change and by advancing the
      // shared revision once, and the returned instant is the one this
      // publication records. A later student's result on the same assignment
      // reuses the existing marker, which is immutable from then on.
      let publishedAt: Date;
      if (state!.resultsPublishedAt === null) {
        let marked: { publishedAt: Date }[];
        try {
          marked = await transaction.$queryRaw<{ publishedAt: Date }[]>`
            UPDATE assignment SET results_published_at = clock_timestamp(),
              updated_by = ${actor.userId}::uuid
            WHERE id = ${existing!.assignmentId}::uuid
            RETURNING results_published_at AS "publishedAt"`;
        } catch (error) {
          this.mapPublicationConstraint(error);
        }
        publishedAt = marked![0]!.publishedAt;
      } else {
        publishedAt = await this.statementNow(transaction);
      }

      const publicationId = randomUUID();
      try {
        // The database re-derives every one of these conditions under its own
        // share-lock, so a service bug cannot release a wrong row. The published
        // value is the stored draft's, never a caller-supplied one.
        await transaction.$executeRaw`
          INSERT INTO grade_publication(
            id, grade_id, assignment_id, enrollment_id, person_id, offering_id,
            attempt_id, revision, score, feedback_plaintext, maximum_score,
            eligibility_version, published_by, published_at
          ) VALUES (
            ${publicationId}::uuid, ${existing!.gradeId}::uuid,
            ${existing!.assignmentId}::uuid, ${existing!.enrollmentId}::uuid,
            ${existing!.personId}::uuid, ${existing!.offeringId}::uuid,
            ${existing!.attemptId}::uuid, 1, ${existing!.score},
            ${existing!.feedback}, ${state!.maxScore},
            ${existing!.eligibilityVersion}, ${actor.userId}::uuid,
            ${publishedAt}::timestamptz
          )`;
      } catch (error) {
        this.mapPublicationConstraint(error);
      }

      // Exactly one revision move for the whole publication event. The marker
      // write above already advanced it through the row guard, so this call is
      // conditional and never double-bumps.
      await advanceEligibilityVersion(
        transaction,
        existing!.assignmentId,
        state!.eligibilityVersion,
        existing!.enrollmentId,
      );

      await this.success(
        transaction,
        'grade.published',
        actor.userId,
        publicationId,
      );

      const published = (
        await transaction.$queryRaw<PublicationRow[]>(
          Prisma.sql`SELECT ${publicationColumns},
              attempt.attempt_number AS "attemptNumber"
            FROM grade_publication publication
            LEFT JOIN submission_attempt attempt
              ON attempt.id = publication.attempt_id
            WHERE publication.id = ${publicationId}::uuid`,
        )
      )[0]!;
      const keys = await loadSubjectKeys(transaction, [published.feedback]);
      return {
        syntheticOnly: true,
        publication: this.presentPublished(published, keys),
        // Read back under the same lock rather than assumed: the caller learns
        // the frozen denominator and the revision the publication committed.
        maximumScoreFrozenAt: state!.maxScore,
        resultsPublishedAt: state!.resultsPublishedAt ?? published.publishedAt,
        eligibilityVersion: await this.eligibilityVersionAfter(
          transaction,
          existing!.assignmentId,
        ),
      };
    });
  }

  /** Maps the SQL-boundary publication refusals onto the same HTTP answers. */
  private mapPublicationConstraint(error: unknown): never {
    const message = constraintMessage(error);
    if (
      /immutable|cannot be published|stale eligibility|published result|frozen maximum score|outside the maximum score|reviewer-confirmed|independently approved|exactly its confirmed grade draft|numbered in order|approved amendment/i.test(
        message,
      )
    )
      throw new ConflictException();
    throw error;
  }

  private async eligibilityVersionAfter(
    transaction: Transaction,
    assignmentId: string,
  ) {
    const rows = await transaction.$queryRaw<{ eligibilityVersion: number }[]>`
      SELECT eligibility_version AS "eligibilityVersion" FROM assignment
      WHERE id = ${assignmentId}::uuid`;
    return rows[0]?.eligibilityVersion ?? 0;
  }

  /**
   * SRS M04-01: the caller's own transcript, the latest published revision of
   * every result they can currently read. Same authority as `myResults`: the
   * reviewed self-read `grade.read` action and a live enrollment, and only
   * `grade_publication` rows of this person, so a draft or another student's
   * mark cannot appear. The export is audited.
   */
  async transcript(session: AuthenticatedMfa, format: 'pdf' | 'csv') {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const readable = academicPredicate(
        this.sessionActor(session),
        actor,
        [{ action: 'grade.read', kind: GRADE_KIND }],
        Prisma.sql`course_assignment.offering_id`,
        enrollmentKind,
      );
      const rows = await transaction.$queryRaw<
        {
          termCode: string;
          courseCode: string;
          courseTitle: string;
          sectionCode: string;
          assignmentTitle: string;
          revision: number;
          score: number;
          maximumScore: number;
          publishedAt: Date;
        }[]
      >(
        Prisma.sql`SELECT term.code AS "termCode", course.code AS "courseCode",
            course.title AS "courseTitle",
            course_offering.section_code AS "sectionCode",
            course_assignment.title AS "assignmentTitle",
            publication.revision, publication.score,
            publication.maximum_score AS "maximumScore",
            publication.published_at AS "publishedAt"
          FROM grade_publication publication
          JOIN assignment course_assignment ON course_assignment.id = publication.assignment_id
          JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          JOIN enrollment own ON own.id = publication.enrollment_id
            AND own.person_id = ${actor.personId}::uuid AND own.status = 'ENROLLED'
          WHERE publication.person_id = ${actor.personId}::uuid
          AND publication.revision = (SELECT MAX(latest.revision)
            FROM grade_publication latest WHERE latest.grade_id = publication.grade_id)
          AND ${readable}
          ORDER BY term.code, course.code, course_assignment.due_at, course_assignment.id
          LIMIT 500`,
      );
      const person = (
        await transaction.$queryRaw<{ displayName: string }[]>`
          SELECT display_name AS "displayName" FROM person
          WHERE id = ${actor.personId}::uuid`
      )[0];
      await this.success(
        transaction,
        'grade.transcript.exported',
        actor.userId,
        actor.personId,
      );
      const transcript = {
        studentName: person?.displayName ?? 'Student',
        generatedAt: await this.statementNow(transaction),
        rows,
      };
      if (format === 'csv') return renderTranscriptCsv(transcript);
      // SRS M04-02: the PDF names its own issue id and where to check it, then
      // its exact bytes are signed and the signature recorded in the same
      // transaction as the audit row, so an issued file always has a record.
      const issueId = randomUUID();
      const bytes = renderTranscriptPdf({
        ...transcript,
        issueId,
        verifyAt: `${readApiEnvironment().APP_ORIGIN}/verify`,
      });
      const signed = signTranscript(issueId, bytes);
      await transaction.$executeRaw`
        INSERT INTO transcript_issue(id, person_id, document_sha256,
          signing_key_version, signature, result_count)
        VALUES (${issueId}::uuid, ${actor.personId}::uuid, ${signed.digest},
          ${signed.keyVersion}, ${signed.signature}, ${rows.length})`;
      await this.success(
        transaction,
        'grade.transcript.signed',
        actor.userId,
        issueId,
      );
      return bytes;
    });
  }

  /**
   * The caller's own released results, newest first.
   *
   * This is the only read a student has of a mark. It requires the reviewed
   * self-read action together with a live enrollment in the same offering, and it
   * reads `grade_publication` alone: a draft, another student's result and a
   * not-yet-published mark are structurally absent rather than filtered out.
   *
   * A withdrawn enrollment is refused by the same live membership check, so
   * `results` is empty and `manageable` false rather than stale-but-readable: the
   * history retention does not itself authorize continued access.
   */
  async myResults(
    session: AuthenticatedMfa,
    query: { assignmentId?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const readable = academicPredicate(
        this.sessionActor(session),
        actor,
        [{ action: 'grade.read', kind: GRADE_KIND }],
        Prisma.sql`course_assignment.offering_id`,
        enrollmentKind,
      );
      const assignments = await transaction.$queryRaw<
        (AssignmentRow & { enrollmentId: string })[]
      >(
        Prisma.sql`SELECT course_assignment.id,
            course_assignment.offering_id AS "offeringId",
            course.code AS "courseCode",
            course_offering.section_code AS "sectionCode",
            term.code AS "termCode", course_assignment.title,
            course_assignment.instructions_plaintext AS instructions,
            course_assignment.due_at AS "dueAt",
            course_assignment.due_time_zone AS "dueTimeZone",
            course_assignment.max_score AS "maxScore",
            course_assignment.eligibility_version AS "eligibilityVersion",
            course_assignment.results_published_at AS "resultsPublishedAt",
            own.id AS "enrollmentId"
          FROM assignment course_assignment
          JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          JOIN enrollment own ON own.offering_id = course_assignment.offering_id
            AND own.person_id = ${actor.personId}::uuid AND own.status = 'ENROLLED'
          WHERE ${readable}
          ${query.assignmentId ? Prisma.sql`AND course_assignment.id = ${query.assignmentId}::uuid` : Prisma.empty}
          ORDER BY course_assignment.due_at, course_assignment.id
          LIMIT ${query.limit}`,
      );
      const publications = await this.publicationsFor(
        transaction,
        assignments.map((row) => row.id),
        actor.personId,
      );
      const corrections = await this.amendmentsFor(
        transaction,
        assignments.map((row) => row.id),
        actor.personId,
      );
      const keys = await loadSubjectKeys(transaction, [
        ...publications.map((entry) => entry.feedback),
        ...corrections.map((entry) => entry.reason),
      ]);
      return {
        syntheticOnly: true,
        requirement:
          'A released result is visible only to the enrolled student it belongs to, only after publication, and only as the immutable published value. Drafts and other students’ results are not readable here.',
        manageable: assignments.length > 0,
        items: assignments.map((row) => {
          const mine = publications.filter(
            (entry) => entry.assignmentId === row.id,
          );
          const latest = mine[mine.length - 1];
          return {
            assignmentId: row.id,
            offeringId: row.offeringId,
            courseCode: row.courseCode,
            sectionCode: row.sectionCode,
            termCode: row.termCode,
            title: row.title,
            dueAt: row.dueAt,
            dueDisplay: formatInstant(row.dueAt, row.dueTimeZone),
            resultsPublished: row.resultsPublishedAt !== null,
            resultsPublishedAt: row.resultsPublishedAt,
            // `null` is the honest answer for "not released yet". It is never a
            // draft, an empty mark or another student's value.
            result: latest
              ? {
                  ...this.presentPublished(latest, keys),
                  // A corrected revision names the reason an independent person
                  // approved. Earlier revisions stay readable, so the student sees
                  // the sequence rather than only its last value.
                  correctionReason: (() => {
                    const approved = corrections.find(
                      (entry) =>
                        entry.resultingRevision === latest.revision &&
                        entry.status === 'APPROVED',
                    );
                    return approved
                      ? openRecord(
                          'amendment-reason',
                          approved.gradeId,
                          approved.reason,
                          keys,
                        )
                      : null;
                  })(),
                  history: mine.map((entry) =>
                    this.presentPublished(entry, keys),
                  ),
                }
              : null,
          };
        }),
        truncated: assignments.length === query.limit,
      };
    });
  }
}
