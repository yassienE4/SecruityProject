import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic amendment fixtures require disposable mode');
}

/**
 * Reset the disposable amendment state between tests.
 *
 * A decided amendment and every published revision are undeletable *as rows*
 * (`grade_amendment_guard` and `grade_publication_guard` both raise on `DELETE`),
 * so no runtime role can erase the record of a correction a student was shown.
 * `TRUNCATE` is a statement-level operation that fires no row trigger and only the
 * migration identity may issue it.
 *
 * The whole publication chain is cleared in one statement because the tables
 * reference each other in both directions: a revision names the amendment that
 * produced it (`grade_publication.amendment_id`), an amendment names the revision
 * it corrects, and both name the grade container. Truncating any subset is
 * refused by PostgreSQL, so the complete dependent-first set is listed.
 */
export async function resetAmendments(database: Database) {
  disposable();
  await database.query(
    'TRUNCATE grade_publication, grade_amendment, grade_draft, grade',
  );
}

export type AmendmentRow = {
  id: string;
  gradeId: string;
  assignmentId: string;
  enrollmentId: string;
  personId: string;
  offeringId: string;
  expectedRevision: number;
  attemptId: string;
  proposedScore: number;
  proposedFeedback: string;
  reason: string;
  status: string;
  requestedBy: string;
  requestedAt: Date;
  expiresAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  resultingRevision: number | null;
  version: number;
};

/**
 * Every amendment of one assignment, newest first, as the database holds it.
 * Tests compare this against the committed revision rather than against a
 * service-computed view, so a service that reported a decision it had not
 * committed would be visible.
 */
export async function amendmentRows(database: Database, assignmentId: string) {
  disposable();
  return (
    await database.query(
      `SELECT amendment.id, amendment.grade_id AS "gradeId",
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
         amendment.version
       FROM grade_amendment amendment
       WHERE amendment.assignment_id=$1
       ORDER BY amendment.requested_at DESC, amendment.id`,
      [assignmentId],
    )
  ).rows as AmendmentRow[];
}

/**
 * Writes an amendment directly, as the *migration* identity, so a test can
 * attempt a shape the API would refuse. `grade_amendment_guard` still enforces
 * every rule, so an invalid write raises and a valid one is a genuine row.
 */
export async function seedAmendment(
  database: Database,
  input: {
    gradeId: string;
    assignmentId: string;
    enrollmentId: string;
    personId: string;
    offeringId: string;
    expectedRevision?: number;
    attemptId: string;
    proposedScore: number;
    proposedFeedback?: string;
    reason?: string;
    requestedBy: string;
    expiresAt?: Date;
    status?: 'PENDING' | 'APPROVED' | 'REJECTED';
    decidedBy?: string;
    decidedAt?: Date;
    resultingRevision?: number;
    version?: number;
  },
) {
  disposable();
  const id = randomUUID();
  const expiresAt = input.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000);
  await database.query(
    `INSERT INTO grade_amendment(
       id, grade_id, assignment_id, enrollment_id, person_id, offering_id,
       expected_revision, attempt_id, proposed_score,
       proposed_feedback_plaintext, reason, status, requested_by, expires_at,
       decided_by, decided_at, resulting_revision, version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      id,
      input.gradeId,
      input.assignmentId,
      input.enrollmentId,
      input.personId,
      input.offeringId,
      input.expectedRevision ?? 1,
      input.attemptId,
      input.proposedScore,
      input.proposedFeedback ?? 'Corrected feedback.',
      input.reason ??
        'The rubric was applied inconsistently by the first marker.',
      input.status ?? 'PENDING',
      input.requestedBy,
      expiresAt,
      input.decidedBy ?? null,
      input.decidedAt ?? null,
      input.resultingRevision ?? null,
      input.version ?? 0,
    ],
  );
  return id;
}
