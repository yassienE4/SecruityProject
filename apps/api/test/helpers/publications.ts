import type { Pool, PoolClient } from 'pg';
import { openRecord } from '../../src/record-crypto';
import { subjectKeysFor } from './subject-keys';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic publication fixtures require disposable mode');
}

/**
 * Reset the disposable published-result state between tests.
 *
 * A published revision is undeletable *as a row* (`grade_publication_guard`
 * raises on `DELETE`), so no runtime role can erase what a student was shown.
 * `TRUNCATE` is a statement-level operation that fires no row trigger and only
 * the migration identity may issue it. The publication table references both the
 * grade container and the attempt, so it is truncated with the whole chain.
 */
export async function resetPublications(database: Database) {
  disposable();
  await database.query(
    'TRUNCATE grade_publication, grade_amendment, grade_draft, grade',
  );
}

/**
 * Every published revision of one assignment, oldest first. Tests compare this
 * against the assignment's marker and frozen denominator rather than against a
 * service-computed view.
 */
export async function publicationRows(
  database: Database,
  assignmentId: string,
) {
  disposable();
  // SRS M07-02: feedback is stored as an AES-GCM envelope; the helper opens
  // it so tests keep comparing what a reader actually sees.
  const rows = (
    await database.query(
      `SELECT publication.id, publication.grade_id AS "gradeId",
         publication.assignment_id AS "assignmentId",
         publication.enrollment_id AS "enrollmentId",
         publication.person_id AS "personId",
         publication.attempt_id AS "attemptId", publication.revision,
         publication.score, publication.feedback_plaintext AS feedback,
         publication.maximum_score AS "maximumScore",
         publication.eligibility_version AS "eligibilityVersion",
         publication.published_by AS "publishedBy",
         publication.published_at AS "publishedAt",
         publication.amendment_id AS "amendmentId"
       FROM grade_publication publication
       WHERE publication.assignment_id=$1
       ORDER BY publication.person_id, publication.revision`,
      [assignmentId],
    )
  ).rows as {
    id: string;
    gradeId: string;
    assignmentId: string;
    enrollmentId: string;
    personId: string;
    attemptId: string;
    revision: number;
    score: number;
    feedback: string;
    maximumScore: number;
    eligibilityVersion: number;
    publishedBy: string;
    publishedAt: Date;
    amendmentId: string | null;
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
 * The assignment's first-publication marker, the frozen denominator and the
 * shared revision as the database holds them. A test reads these to prove the
 * freeze activated at publication rather than being simulated in the service.
 */
export async function assignmentPublicationState(
  database: Database,
  assignmentId: string,
) {
  disposable();
  return (
    await database.query(
      `SELECT results_published_at AS "resultsPublishedAt",
         max_score AS "maxScore", due_at AS "dueAt",
         eligibility_version AS "eligibilityVersion", version
       FROM assignment WHERE id=$1`,
      [assignmentId],
    )
  ).rows[0] as {
    resultsPublishedAt: Date | null;
    maxScore: number;
    dueAt: Date;
    eligibilityVersion: number;
    version: number;
  };
}

/**
 * A synthetic independent approver (SRS M03-03): a separate person and account
 * that never marks, confirms or is enrolled, so the draft guard's person-level
 * independence check accepts it. Created on first use in each disposable database.
 */
export async function syntheticApprover(database: Database) {
  disposable();
  const email = 'synthetic-grade-approver@example.invalid';
  const existing = await database.query(
    'SELECT id FROM user_account WHERE email_canonical = $1',
    [email],
  );
  if (existing.rows[0]) return existing.rows[0].id as string;
  const { randomUUID } = await import('node:crypto');
  const personId = randomUUID();
  const userId = randomUUID();
  await database.query(
    'INSERT INTO person (id, display_name) VALUES ($1, $2)',
    [personId, 'Synthetic independent grade approver'],
  );
  await database.query(
    'INSERT INTO user_account (id, person_id, email_canonical) VALUES ($1, $2, $3)',
    [userId, personId, email],
  );
  return userId;
}

/**
 * Record the independent approval of a confirmed draft as its own write, exactly
 * as the approval route does. A draft that is unconfirmed or already approved is
 * left alone, so a test of those refusals still sees them.
 */
export async function approveConfirmedDraft(
  database: Database,
  where: { draftId?: string; gradeId?: string; assignmentId?: string },
) {
  disposable();
  const approver = await syntheticApprover(database);
  const [column, value] = where.draftId
    ? ['id', where.draftId]
    : where.gradeId
      ? ['grade_id', where.gradeId]
      : ['assignment_id', where.assignmentId];
  if (!value) throw new Error('approveConfirmedDraft needs a target');
  await database.query(
    `UPDATE grade_draft SET approved_by = $1, approved_at = clock_timestamp()
     WHERE ${column} = $2
     AND confirmed_at IS NOT NULL AND approved_at IS NULL`,
    [approver, value],
  );
}

/**
 * Writes a published revision directly, as the *migration* identity, so a test
 * can attempt a shape the API would refuse. The guard still enforces every rule,
 * so an invalid write raises and a valid one is a genuine row.
 */
export async function seedPublication(
  database: Database,
  input: {
    gradeId: string;
    assignmentId: string;
    enrollmentId: string;
    personId: string;
    offeringId: string;
    attemptId: string;
    publishedBy: string;
    revision?: number;
    score: number;
    feedback?: string;
    maximumScore: number;
    eligibilityVersion?: number;
    /**
     * The approved amendment that produced this revision. A later revision must
     * name one; revision 1 must not.
     */
    amendmentId?: string;
  },
) {
  disposable();
  if ((input.revision ?? 1) === 1)
    await approveConfirmedDraft(database, { gradeId: input.gradeId });
  const id = (await import('node:crypto')).randomUUID();
  await database.query(
    `INSERT INTO grade_publication(
       id, grade_id, assignment_id, enrollment_id, person_id, offering_id,
       attempt_id, revision, score, feedback_plaintext, maximum_score,
       eligibility_version, published_by, amendment_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      id,
      input.gradeId,
      input.assignmentId,
      input.enrollmentId,
      input.personId,
      input.offeringId,
      input.attemptId,
      input.revision ?? 1,
      input.score,
      input.feedback ?? '',
      input.maximumScore,
      input.eligibilityVersion ?? 0,
      input.publishedBy,
      input.amendmentId ?? null,
    ],
  );
  return id;
}

/**
 * Sign off and publish one stored draft as the migration identity, marker first,
 * exactly as the service orders it. Every guard still applies.
 */
export async function publishDraft(
  database: Database,
  draftId: string,
  publishedBy: string,
) {
  disposable();
  await database.query(
    'UPDATE grade_draft SET confirmed_by=$2, confirmed_at=clock_timestamp() WHERE id=$1',
    [draftId, publishedBy],
  );
  await approveConfirmedDraft(database, { draftId });
  await database.query(
    `UPDATE assignment SET results_published_at=clock_timestamp()
     WHERE results_published_at IS NULL
     AND id=(SELECT assignment_id FROM grade_draft WHERE id=$1)`,
    [draftId],
  );
  await database.query(
    `INSERT INTO grade_publication(
       id, grade_id, assignment_id, enrollment_id, person_id, offering_id,
       attempt_id, revision, score, feedback_plaintext, maximum_score,
       eligibility_version, published_by
     ) SELECT gen_random_uuid(), grade_id, assignment_id, enrollment_id,
         person_id, offering_id, attempt_id, 1, score, feedback_plaintext,
         maximum_score, eligibility_version, $2
       FROM grade_draft WHERE id=$1`,
    [draftId, publishedBy],
  );
}
