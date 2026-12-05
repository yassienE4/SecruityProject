import { randomUUID } from 'node:crypto';
import { openRecord } from '../../src/record-crypto';
import { subjectKeysFor } from './subject-keys';
import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic grade fixtures require disposable test mode');
}

/**
 * Reset the disposable grade state between tests.
 *
 * `grade` and `grade_draft` are undeletable *as rows* (`grade_guard` and
 * `grade_draft_guard` raise on `DELETE`), so no runtime role can erase the
 * record of an authored draft. `TRUNCATE` is a statement-level operation that
 * fires no row trigger and only the migration identity may issue it.
 *
 * All three tables are cleared in one statement: a draft and a publication each
 * hold a composite foreign key onto the container, so truncating either alone is
 * refused by PostgreSQL. `grade_publication` is listed before `grade_draft` to
 * keep the dependent-first order obvious even though a single statement resolves
 * the whole set.
 */
export async function resetGrades(database: Database) {
  disposable();
  await database.query(
    'TRUNCATE grade_publication, grade_amendment, grade_draft, grade',
  );
}

/**
 * Seeds a draft directly at the database seam.
 *
 * Used only for states a request cannot produce deterministically — chiefly a
 * draft that is stale because a later flow moved the revision or the maximum —
 * and for the direct-invalid-write tests that prove the database, not only the
 * service, refuses a wrong binding. The guards still enforce every rule, so a
 * fixture cannot create a draft the API could not create.
 */
export async function seedGradeDraft(
  database: Database,
  input: {
    assignmentId: string;
    enrollmentId: string;
    offeringId: string;
    personId: string;
    attemptId: string;
    createdBy: string;
    score?: number;
    feedback?: string;
    /** Defaults to the assignment's current revision and maximum. */
    eligibilityVersion?: number;
    maximumScore?: number;
    gradeId?: string;
  },
) {
  disposable();
  const current = (
    await database.query(
      'SELECT eligibility_version AS "eligibilityVersion", max_score AS "maximumScore" FROM assignment WHERE id=$1',
      [input.assignmentId],
    )
  ).rows[0] as { eligibilityVersion: number; maximumScore: number };
  const gradeId = input.gradeId ?? (await ensureGrade(database, input));
  const draftId = randomUUID();
  await database.query(
    `INSERT INTO grade_draft(
       id, grade_id, assignment_id, enrollment_id, offering_id, person_id,
       attempt_id, score, feedback_plaintext, eligibility_version, maximum_score,
       created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      draftId,
      gradeId,
      input.assignmentId,
      input.enrollmentId,
      input.offeringId,
      input.personId,
      input.attemptId,
      input.score ?? 0,
      input.feedback ?? '',
      input.eligibilityVersion ?? current.eligibilityVersion,
      input.maximumScore ?? current.maximumScore,
      input.createdBy,
    ],
  );
  return { draftId, gradeId };
}

/** The stable container for one exact student and assignment. */
export async function ensureGrade(
  database: Database,
  input: {
    assignmentId: string;
    enrollmentId: string;
    offeringId: string;
    personId: string;
  },
) {
  disposable();
  const existing = (
    await database.query(
      'SELECT id FROM grade WHERE assignment_id=$1 AND enrollment_id=$2',
      [input.assignmentId, input.enrollmentId],
    )
  ).rows[0]?.id as string | undefined;
  if (existing) return existing;
  const id = randomUUID();
  await database.query(
    `INSERT INTO grade(id, assignment_id, enrollment_id, offering_id, person_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [
      id,
      input.assignmentId,
      input.enrollmentId,
      input.offeringId,
      input.personId,
    ],
  );
  return id;
}

/**
 * The stored drafts for one assignment, with the two bound revisions as they were
 * written. Tests compare these against the assignment's *current* values to prove
 * staleness is derived rather than flagged.
 */
export async function gradeDraftRows(database: Database, assignmentId: string) {
  disposable();
  // SRS M07-02: feedback is stored as an AES-GCM envelope; the helper opens
  // it so tests keep comparing what a reader actually sees.
  const rows = (
    await database.query(
      `SELECT draft.id, draft.grade_id AS "gradeId",
         draft.person_id AS "personId", draft.enrollment_id AS "enrollmentId",
         draft.attempt_id AS "attemptId", draft.score,
         draft.feedback_plaintext AS "feedback",
         draft.eligibility_version AS "eligibilityVersion",
         draft.maximum_score AS "maximumScore", draft.version,
         draft.created_by AS "createdBy", draft.confirmed_by AS "confirmedBy",
         draft.confirmed_at AS "confirmedAt"
       FROM grade_draft draft
       WHERE draft.assignment_id=$1
       ORDER BY draft.person_id`,
      [assignmentId],
    )
  ).rows as {
    id: string;
    gradeId: string;
    personId: string;
    enrollmentId: string;
    attemptId: string;
    score: number;
    feedback: string;
    eligibilityVersion: number;
    maximumScore: number;
    version: number;
    createdBy: string;
    confirmedBy: string | null;
    confirmedAt: Date | null;
  }[];
  const keys = await subjectKeysFor(
    database,
    rows.map((row) => row.feedback),
  );
  return rows.map((row) => ({
    ...row,
    feedback: openRecord('grade-feedback', row.gradeId, row.feedback, keys),
  }));
}

/**
 * A pre-publication maximum-score change, written the way #16's edit route does:
 * through the assignment guard, which advances the shared eligibility revision by
 * itself. This is the eligibility event a stale draft must notice.
 */
export async function setMaximumScore(
  database: Database,
  assignmentId: string,
  maxScore: number,
) {
  disposable();
  await database.query('UPDATE assignment SET max_score=$2 WHERE id=$1', [
    assignmentId,
    maxScore,
  ]);
}
