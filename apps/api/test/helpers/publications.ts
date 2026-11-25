import type { Pool, PoolClient } from 'pg';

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
  return (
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
