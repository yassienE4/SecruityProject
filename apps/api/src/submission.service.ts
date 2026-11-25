import { randomUUID } from 'node:crypto';
import {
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
  lockAssignment,
  type AssignmentEligibilityState,
} from './eligibility';
import {
  academicPredicate,
  academicStaffReaderPredicate,
  attemptResourceKind,
  type Actor,
  type SessionActor,
} from './scoped-authority';
import {
  assessAttempts,
  scanStateDescription,
  type ScanState,
} from './submission-policy';
import { recordPrivateFileReceipt } from './private-file-receipt';
import {
  privateFilesRoot,
  removeStoredPrivateFile,
  type GuardResolver,
} from './private-file-store';

type Transaction = Prisma.TransactionClient;

/**
 * Submission attempts are their own reviewed resource kind. `attempt.upload`,
 * `attempt.read`, `marking.read` and `submission.download` all project to
 * `resource_kind = 'attempt'`, which is the same projection
 * `privilegePermissionKind()` writes for the privilege-request workflow. A grant
 * for another academic kind therefore authorizes no submission action, and a
 * submission grant authorizes nothing else.
 */
export const SUBMISSION_KIND = attemptResourceKind;

/** The relationship kind a student needs: a live enrollment in that delivery. */
const enrollmentKind: Record<string, string | undefined> = {
  student: 'ENROLLMENT',
};

type AttemptRow = {
  id: string;
  assignmentId: string;
  personId: string;
  enrollmentId: string;
  attemptNumber: number;
  receivedAt: Date;
  privateFileId: string;
  scanState: ScanState;
  available: boolean;
  scannedAt: Date | null;
  failureReason: string | null;
  originalFilename: string;
  displayName?: string;
};

type AssignmentRow = {
  id: string;
  offeringId: string;
  title: string;
  instructions: string;
  dueAt: Date;
  dueTimeZone: string;
  maxScore: number;
  eligibilityVersion: number;
  resultsPublishedAt: Date | null;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  enrollmentId: string | null;
  extendedDueAt: Date | null;
};

@Injectable()
export class SubmissionService {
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
      AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
      AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
      AND challenge.authenticated_until > statement_timestamp()`;
    if (!rows[0]) throw new ForbiddenException();
    return { userId: session.userId, personId: rows[0].personId };
  }

  /**
   * Denials are recorded outside the refused transaction so the attempt survives
   * the rollback. Only safe identifiers are copied: no filename, no title and no
   * deadline is ever written to a denial row.
   */
  private async deny(action: string, actorId?: string, targetId?: string) {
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
   * Binds one freshly received private-file receipt to an assignment as the next
   * immutable attempt.
   *
   * Called from inside the receipt transaction that `PrivateFileService.receive`
   * already opened: the receipt, the attempt, the audit rows and the scan outbox
   * entry commit together, so an attempt can never reference a receipt the server
   * failed to store, and a stored receipt can never be silently detached.
   *
   * The shared assignment lock is taken by the caller **before** the receipt row
   * is written, so the attempt number, the eligibility revision and any racing
   * deadline/extension change serialize on the one authority.
   */
  async bindAttempt(
    transaction: Transaction,
    input: {
      actorId: string;
      personId: string;
      assignmentId: string;
      state: AssignmentEligibilityState;
      offeringId: string;
      privateFileId: string;
    },
  ) {
    const enrollment = await transaction.$queryRaw<{ id: string }[]>`
      SELECT id FROM enrollment
      WHERE offering_id = ${input.offeringId}::uuid
      AND person_id = ${input.personId}::uuid AND status = 'ENROLLED'`;
    if (!enrollment[0]) throw new ForbiddenException();
    const id = randomUUID();
    // The receipt instant is copied by the database from the receipt itself, so
    // the guard's equality check cannot be satisfied by a client-supplied time.
    try {
      await transaction.$executeRaw`
        INSERT INTO submission_attempt(
          id, assignment_id, enrollment_id, offering_id, person_id,
          private_file_id, attempt_number, received_at, created_by
        ) VALUES (
          ${id}::uuid, ${input.assignmentId}::uuid, ${enrollment[0].id}::uuid,
          ${input.offeringId}::uuid, ${input.personId}::uuid,
          ${input.privateFileId}::uuid,
          (SELECT COALESCE(MAX(attempt_number), 0) + 1 FROM submission_attempt
            WHERE assignment_id = ${input.assignmentId}::uuid),
          (SELECT received_at FROM private_file WHERE id = ${input.privateFileId}::uuid),
          ${input.actorId}::uuid
        )`;
    } catch (error) {
      const message =
        typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message: unknown }).message)
          : '';
      if (/archived offerings accept no submissions/i.test(message))
        throw new ConflictException(
          'This offering is archived and accepts no submissions',
        );
      if (/first publication/i.test(message))
        throw new ConflictException(
          'Submissions are closed because your result has been published',
        );
      throw error;
    }
    // A new attempt is an eligibility event: the revision advances so any draft
    // bound to the previous one is visibly stale, and #19's publication check
    // re-evaluates the hold under this same lock.
    await advanceEligibilityVersion(
      transaction,
      input.assignmentId,
      input.state.eligibilityVersion,
      enrollment[0].id,
    );
    await this.success(
      transaction,
      'submission.attempt.created',
      input.actorId,
      id,
    );
    return { id, attemptNumber: await this.attemptNumber(transaction, id) };
  }

  private async attemptNumber(transaction: Transaction, id: string) {
    const rows = await transaction.$queryRaw<{ attemptNumber: number }[]>`
      SELECT attempt_number AS "attemptNumber" FROM submission_attempt
      WHERE id = ${id}::uuid`;
    return rows[0]?.attemptNumber ?? 0;
  }

  /** The one read used by both the student history and the staff inspection. */
  private async attemptsFor(
    transaction: Transaction,
    assignmentIds: readonly string[],
    personId?: string,
  ) {
    if (!assignmentIds.length) return [];
    return transaction.$queryRaw<AttemptRow[]>(
      Prisma.sql`SELECT attempt.id, attempt.assignment_id AS "assignmentId",
          attempt.person_id AS "personId", attempt.enrollment_id AS "enrollmentId",
          attempt.attempt_number AS "attemptNumber",
          attempt.received_at AS "receivedAt",
          attempt.private_file_id AS "privateFileId",
          -- An erased receipt is no longer a usable scan state, even though the
          -- attempt row is retained as immutable history.
          CASE WHEN file.deleted_at IS NULL THEN file.status::text ELSE 'ERROR' END AS "scanState",
          (file.deleted_at IS NULL) AS available,
          file.scanned_at AS "scannedAt", file.failure_reason AS "failureReason",
          file.original_filename AS "originalFilename",
          person.display_name AS "displayName"
        FROM submission_attempt attempt
        JOIN private_file file ON file.id = attempt.private_file_id
        JOIN person ON person.id = attempt.person_id
        WHERE attempt.assignment_id IN (${Prisma.join(
          assignmentIds.map((id) => Prisma.sql`${id}::uuid`),
        )})
        ${personId ? Prisma.sql`AND attempt.person_id = ${personId}::uuid` : Prisma.empty}
        ORDER BY attempt.assignment_id, person.display_name, attempt.person_id,
          attempt.attempt_number`,
    );
  }

  /**
   * A student's own attempt history, one entry per readable assignment, with the
   * per-attempt scan state, the derived timeliness and the deterministic
   * selection. The offering's enrollment row is the only one joined, so another
   * student's attempts or extension cannot appear here.
   */
  async mine(
    session: AuthenticatedMfa,
    query: { assignmentId?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const readable = academicPredicate(
        this.sessionActor(session),
        actor,
        [{ action: 'attempt.read', kind: SUBMISSION_KIND }],
        Prisma.sql`course_assignment.offering_id`,
        enrollmentKind,
      );
      const assignments = await transaction.$queryRaw<AssignmentRow[]>(
        Prisma.sql`SELECT course_assignment.id,
            course_assignment.offering_id AS "offeringId",
            course_assignment.title,
            course_assignment.instructions_plaintext AS instructions,
            course_assignment.due_at AS "dueAt",
            course_assignment.due_time_zone AS "dueTimeZone",
            course_assignment.max_score AS "maxScore",
            course_assignment.eligibility_version AS "eligibilityVersion",
            course_assignment.results_published_at AS "resultsPublishedAt",
            course.code AS "courseCode", course_offering.section_code AS "sectionCode",
            term.code AS "termCode", own.id AS "enrollmentId",
            own_extension.new_due_at AS "extendedDueAt"
          FROM assignment course_assignment
          JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          JOIN enrollment own ON own.offering_id = course_assignment.offering_id
            AND own.person_id = ${actor.personId}::uuid AND own.status = 'ENROLLED'
          LEFT JOIN extension own_extension
            ON own_extension.assignment_id = course_assignment.id
            AND own_extension.enrollment_id = own.id
          WHERE course_offering.status <> 'ARCHIVED'
          AND ${readable}
          ${query.assignmentId ? Prisma.sql`AND course_assignment.id = ${query.assignmentId}::uuid` : Prisma.empty}
          ORDER BY course_assignment.due_at, course_assignment.id
          LIMIT ${query.limit}`,
      );
      const attempts = await this.attemptsFor(
        transaction,
        assignments.map((row) => row.id),
        actor.personId,
      );
      return {
        syntheticOnly: true,
        scanRequirement:
          'An attempt is usable for assessment only after a clean ClamAV verdict for the exact stored digest, and only when the server received the complete upload on or before the effective deadline.',
        items: assignments.map((row) =>
          this.presentAssignment(
            row,
            attempts.filter((attempt) => attempt.assignmentId === row.id),
          ),
        ),
        truncated: assignments.length === query.limit,
      };
    });
  }

  /**
   * One assignment's attempt history for the student who owns it. A guessed
   * identifier outside the caller's enrollment is the same uniform denial as a
   * missing row, never a disclosure.
   */
  async detail(session: AuthenticatedMfa, assignmentId: string) {
    const result = await this.mine(session, { assignmentId, limit: 1 });
    const item = result.items[0];
    if (!item) {
      const actorRows = await this.transaction((transaction) =>
        this.actor(transaction, session),
      );
      await this.deny('submission.read.denied', actorRows.userId, assignmentId);
    }
    return item;
  }

  /**
   * Authorized staff inspection of one offering's attempts.
   *
   * Two independent facts are required in the same exact offering: an unrevoked
   * `marking.read` grant whose role the reviewed catalog allows, in a covering
   * scope, and a live `TEACHING` relationship for the acting person. An
   * offering-scoped grant that outlives the duty authorizes nothing, and a
   * teaching duty without the grant authorizes nothing either — so a TA who is
   * also enrolled as a student in that offering has no self-inspection path.
   */
  async marking(
    session: AuthenticatedMfa,
    query: { assignmentId?: string; offeringId?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const predicate = (offeringExpression: Prisma.Sql) =>
        academicStaffReaderPredicate(
          this.sessionActor(session),
          actor,
          [{ action: 'marking.read', kind: SUBMISSION_KIND }],
          offeringExpression,
        );
      const assignments = await transaction.$queryRaw<AssignmentRow[]>(
        Prisma.sql`SELECT course_assignment.id,
            course_assignment.offering_id AS "offeringId",
            course_assignment.title,
            course_assignment.instructions_plaintext AS instructions,
            course_assignment.due_at AS "dueAt",
            course_assignment.due_time_zone AS "dueTimeZone",
            course_assignment.max_score AS "maxScore",
            course_assignment.eligibility_version AS "eligibilityVersion",
            course_assignment.results_published_at AS "resultsPublishedAt",
            course.code AS "courseCode", course_offering.section_code AS "sectionCode",
            term.code AS "termCode",
            NULL::uuid AS "enrollmentId", NULL::timestamptz AS "extendedDueAt"
          FROM assignment course_assignment
          JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          WHERE course_offering.status <> 'ARCHIVED'
          AND ${predicate(Prisma.sql`course_assignment.offering_id`)}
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
          AND ${predicate(Prisma.sql`course_offering.id`)}
          ORDER BY course.code, course_offering.section_code LIMIT 50`,
      );
      const attempts = await this.attemptsFor(
        transaction,
        assignments.map((row) => row.id),
      );
      // Each student's own extension, joined on the exact enrollment, so the
      // derived timeliness uses the correct effective deadline per person.
      const extensions = assignments.length
        ? await transaction.$queryRaw<
            { assignmentId: string; personId: string; newDueAt: Date }[]
          >(
            Prisma.sql`SELECT extension.assignment_id AS "assignmentId",
                extension.person_id AS "personId",
                extension.new_due_at AS "newDueAt"
              FROM extension
              WHERE extension.assignment_id IN (${Prisma.join(
                assignments.map((row) => Prisma.sql`${row.id}::uuid`),
              )})`,
          )
        : [];
      return {
        syntheticOnly: true,
        inspectionRequirement:
          'Inspection requires a live marking.read grant and a live teaching duty in the same offering. Bytes stay behind the separate clean-file download check.',
        manageable: offerings.length > 0,
        items: assignments.map((row) => {
          const rows = attempts.filter(
            (attempt) => attempt.assignmentId === row.id,
          );
          const persons = [...new Set(rows.map((attempt) => attempt.personId))];
          const students = persons.map((personId) => {
            const own = rows.filter((attempt) => attempt.personId === personId);
            const extended =
              extensions.find(
                (extension) =>
                  extension.assignmentId === row.id &&
                  extension.personId === personId,
              )?.newDueAt ?? null;
            return this.presentStudent(row, personId, own, extended);
          });
          return {
            ...this.assignmentBase(row),
            students,
            // The assignment-wide hold: any timely attempt whose scan is still
            // unresolved keeps publication of a result for this assignment held.
            publicationHeld: students.some(
              (student) => student.publicationHeld,
            ),
            heldBy: students.flatMap((student) =>
              student.heldBy.map((held) => ({
                ...held,
                personId: student.personId,
              })),
            ),
          };
        }),
        offerings,
        truncated: assignments.length === query.limit,
      };
    });
  }

  private assignmentBase(row: AssignmentRow) {
    return {
      id: row.id,
      offeringId: row.offeringId,
      courseCode: row.courseCode,
      sectionCode: row.sectionCode,
      termCode: row.termCode,
      title: row.title,
      instructions: row.instructions,
      dueAt: row.dueAt,
      dueDisplay: formatInstant(row.dueAt, row.dueTimeZone),
      dueTimeZone: row.dueTimeZone,
      maxScore: row.maxScore,
      // The expected eligibility revision grading must bind to.
      eligibilityVersion: row.eligibilityVersion,
      resultsPublished: row.resultsPublishedAt !== null,
      resultsPublishedAt: row.resultsPublishedAt,
    };
  }

  /** The effective deadline: the student's own extension else the assignment's. */
  private effectiveDue(row: AssignmentRow, extended: Date | null) {
    return extended ?? row.dueAt;
  }

  private attemptView(
    row: AssignmentRow,
    attempt: AttemptRow,
    extended: Date | null,
  ) {
    const due = this.effectiveDue(row, extended);
    const timely = attempt.receivedAt.getTime() <= due.getTime();
    return {
      id: attempt.id,
      attemptNumber: attempt.attemptNumber,
      personId: attempt.personId,
      displayName: attempt.displayName,
      enrollmentId: attempt.enrollmentId,
      // The receipt the attempt points at. Bytes are still read only through the
      // authorized private-file route, which re-checks a clean verdict for this
      // exact digest on every request.
      privateFileId: attempt.privateFileId,
      receivedAt: attempt.receivedAt,
      receivedDisplay: formatInstant(attempt.receivedAt, row.dueTimeZone),
      effectiveDueDisplay: formatInstant(due, row.dueTimeZone),
      scanState: attempt.scanState,
      available: attempt.available,
      scannedAt: attempt.scannedAt,
      failureReason: attempt.failureReason,
      originalFilename: attempt.originalFilename,
      timely,
      description: scanStateDescription(attempt.scanState, timely),
    };
  }

  private assessment(
    row: AssignmentRow,
    extended: Date | null,
    attempts: readonly AttemptRow[],
  ) {
    return assessAttempts(
      attempts.map((attempt) => ({
        id: attempt.id,
        attemptNumber: attempt.attemptNumber,
        personId: attempt.personId,
        receivedAt: attempt.receivedAt,
        // An erased or otherwise unavailable receipt can never be selected.
        scanState: attempt.available ? attempt.scanState : ('ERROR' as const),
      })),
      this.effectiveDue(row, extended),
    );
  }

  private presentStudent(
    row: AssignmentRow,
    personId: string,
    attempts: readonly AttemptRow[],
    extended: Date | null,
  ) {
    const assessment = this.assessment(row, extended, attempts);
    return {
      personId,
      displayName: attempts[0]?.displayName ?? 'Enrolled student',
      enrollmentId: attempts[0]?.enrollmentId ?? null,
      effectiveDueAt: this.effectiveDue(row, extended),
      effectiveDueDisplay: formatInstant(
        this.effectiveDue(row, extended),
        row.dueTimeZone,
      ),
      deadlineSource: extended ? 'EXTENSION' : 'ASSIGNMENT',
      eligibleAttemptId: assessment.eligibleAttemptId,
      eligibleAttemptNumber: assessment.eligibleAttemptNumber,
      publicationHeld: assessment.publicationHeld,
      heldBy: assessment.heldBy,
      lateAttempts: assessment.lateAttempts,
      aLaterAttemptIsNotEligible: assessment.aLaterAttemptIsNotEligible,
      attempts: attempts.map((attempt) =>
        this.attemptView(row, attempt, extended),
      ),
    };
  }

  private presentAssignment(
    row: AssignmentRow,
    attempts: readonly AttemptRow[],
  ) {
    const assessment = this.assessment(row, row.extendedDueAt, attempts);
    const due = this.effectiveDue(row, row.extendedDueAt);
    return {
      ...this.assignmentBase(row),
      enrollmentId: row.enrollmentId,
      effectiveDueAt: due,
      effectiveDueDisplay: formatInstant(due, row.dueTimeZone),
      deadlineSource: row.extendedDueAt ? 'EXTENSION' : 'ASSIGNMENT',
      eligibleAttemptId: assessment.eligibleAttemptId,
      eligibleAttemptNumber: assessment.eligibleAttemptNumber,
      publicationHeld: assessment.publicationHeld,
      heldBy: assessment.heldBy,
      lateAttempts: assessment.lateAttempts,
      aLaterAttemptIsNotEligible: assessment.aLaterAttemptIsNotEligible,
      attempts: attempts.map((attempt) =>
        this.attemptView(row, attempt, row.extendedDueAt),
      ),
    };
  }

  /**
   * The assignment lock is taken here, inside the caller's receipt transaction,
   * before any receipt or attempt state is read. Exposed so
   * `PrivateFileService.receive` keeps one lock call and one order of operations.
   */
  async lockForSubmission(transaction: Transaction, assignmentId: string) {
    const state = await lockAssignment(transaction, assignmentId);
    if (!state) throw new ForbiddenException();
    return state;
  }

  /**
   * Whether the caller may create an attempt for this assignment at all: the
   * reviewed `attempt.upload` action with the submission resource kind, in a
   * covering scope, **and** a live enrollment of that person in the same
   * offering. Neither fact is inferred from the other.
   */
  private async allowedToSubmit(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
  ) {
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT (${academicPredicate(
        this.sessionActor(session),
        actor,
        [{ action: 'attempt.upload', kind: SUBMISSION_KIND }],
        Prisma.sql`${offeringId}::uuid`,
        enrollmentKind,
      )}) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  /**
   * A student upload for one exact assignment.
   *
   * Order of operations is the contract:
   *   1. resolve the assignment's owning offering (a plain read of an immutable
   *      binding) so authority can be checked against the real delivery;
   *   2. check `attempt.upload` and the live enrollment, refusing before any
   *      byte is recorded;
   *   3. take the shared assignment row lock;
   *   4. record the receipt (server instant), bind the attempt, advance the
   *      eligibility revision and write the audit rows, all in one transaction.
   *
   * On any failure the quarantined artifact is erased, so a refused or failed
   * submission leaves no receipt and no bytes the server cannot account for.
   */
  async receive(
    session: AuthenticatedMfa,
    input: {
      assignmentId: string;
      originalFilename: string;
      storageKey: string;
      byteSize: number;
      contentSha256: string;
    },
    resolver: GuardResolver,
  ) {
    const root = privateFilesRoot(resolver);
    try {
      return await this.transaction(async (transaction) => {
        const actor = await this.actor(transaction, session);
        const target = (
          await transaction.$queryRaw<{ offeringId: string; status: string }[]>`
            SELECT course_assignment.offering_id AS "offeringId",
              course_offering.status::text AS status
            FROM assignment course_assignment
            JOIN offering course_offering
              ON course_offering.id = course_assignment.offering_id
            WHERE course_assignment.id = ${input.assignmentId}::uuid`
        )[0];
        // A missing assignment and an unauthorized one are the same denial, so
        // the route is not an existence oracle.
        if (!target) await this.deny('submission.attempt.denied', actor.userId);
        if (
          !(await this.allowedToSubmit(
            transaction,
            session,
            actor,
            target!.offeringId,
          ))
        )
          await this.deny('submission.attempt.denied', actor.userId);
        // Only a delivery still being taught accepts a submission. The database
        // refuses an archived offering independently, in the attempt guard.
        if (target!.status === 'ARCHIVED')
          throw new ConflictException(
            'This offering is archived and accepts no submissions',
          );
        const state = await this.lockForSubmission(
          transaction,
          input.assignmentId,
        );
        // This student's own published result closes their submissions; a
        // classmate's does not (F11). Publication takes this same lock, so the
        // read is authoritative.
        const published = await transaction.$queryRaw<{ total: number }[]>`
          SELECT count(*)::int AS total FROM grade_publication
          WHERE assignment_id = ${input.assignmentId}::uuid
          AND person_id = ${actor.personId}::uuid`;
        if ((published[0]?.total ?? 0) > 0)
          throw new ConflictException(
            'Submissions are closed because your result has been published',
          );
        const privateFileId = await recordPrivateFileReceipt(transaction, {
          offeringId: target!.offeringId,
          ownerPersonId: actor.personId,
          originalFilename: input.originalFilename,
          storageKey: input.storageKey,
          byteSize: input.byteSize,
          contentSha256: input.contentSha256,
          actorId: actor.userId,
        });
        const attempt = await this.bindAttempt(transaction, {
          actorId: actor.userId,
          personId: actor.personId,
          assignmentId: input.assignmentId,
          state,
          offeringId: target!.offeringId,
          privateFileId,
        });
        return {
          syntheticOnly: true,
          attemptId: attempt.id,
          attemptNumber: attempt.attemptNumber,
          privateFileId,
          // The receipt is recorded; the verdict is explicitly not yet known.
          scanState: 'PENDING' as const,
          statusNote:
            'The complete upload was received and quarantined. It is not usable for assessment until a clean scan of the exact stored digest completes, and it is not downloadable before then.',
        };
      });
    } catch (error) {
      // No receipt means no claim on the bytes.
      removeStoredPrivateFile(root, input.storageKey);
      throw error;
    }
  }
}
