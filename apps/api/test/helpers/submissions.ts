import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error(
      'Synthetic submission fixtures require disposable test mode',
    );
}

/**
 * Reset the disposable attempt state between tests.
 *
 * Like the private-file receipts they reference, attempts are deliberately
 * undeletable *as rows*: `submission_attempt_guard` raises on `DELETE` so no
 * runtime role can erase the history of what was submitted or when. `TRUNCATE`
 * is a statement-level operation that fires no row trigger, and only the
 * migration identity may issue it.
 */
export async function resetSubmissions(database: Database) {
  disposable();
  // `material` and `submission_attempt` each hold a composite foreign key onto
  // `private_file`, so every dependent history table is truncated in the same
  // statement. Truncating `private_file` alone is refused by those keys. Only
  // the migration identity may issue this, never a runtime role.
  //
  // `grade_draft` also references `submission_attempt` (a draft names the exact
  // attempt it grades), `grade_publication` references both the attempt and the
  // container, and `grade` in turn, so the whole dependent chain is cleared
  // together; a subset is refused by PostgreSQL.
  await database.query(
    'TRUNCATE grade_publication, grade_amendment, grade_draft, grade, private_file, submission_attempt, material',
  );
}

/**
 * Seeds an attempt directly at the database seam.
 *
 * Used only for states a request cannot produce deterministically: an attempt
 * whose scan has not run yet (`PENDING`), one the scanner rejected, and one whose
 * receipt time is far enough in the past to be unambiguously late. The guard
 * still enforces every relational rule, so a fixture cannot create a binding the
 * API could not create. The receipt instant is always copied by the database
 * from `private_file`, never supplied here.
 */
export async function seedAttempt(
  database: Database,
  input: {
    assignmentId: string;
    enrollmentId: string;
    offeringId: string;
    personId: string;
    privateFileId: string;
    createdBy: string;
  },
) {
  disposable();
  const id = randomUUID();
  await database.query(
    `INSERT INTO submission_attempt(
       id, assignment_id, enrollment_id, offering_id, person_id,
       private_file_id, attempt_number, received_at, created_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       (SELECT COALESCE(MAX(attempt_number), 0) + 1 FROM submission_attempt
         WHERE assignment_id = $2),
       (SELECT received_at FROM private_file WHERE id = $6), $7
     )`,
    [
      id,
      input.assignmentId,
      input.enrollmentId,
      input.offeringId,
      input.personId,
      input.privateFileId,
      input.createdBy,
    ],
  );
  return id;
}

/**
 * A receipt with a chosen state, written directly, so a test can express
 * "this attempt is late" or "this attempt is rejected" without waiting for a
 * real scan of bytes it does not care about.
 *
 * A `CLEAN` receipt still has to satisfy the schema's own check: `scanned_at`,
 * `scan_signature = 'OK'` and a `scan_engine` are all required, and the trigger
 * refuses anything weaker. A `REJECTED` receipt requires a recorded detection.
 */
export async function seedReceipt(
  database: Database,
  input: {
    offeringId: string;
    ownerPersonId: string;
    state?: 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';
    /** Only honoured for an already-inserted PENDING row. */
    receivedAt?: Date;
    marker?: string;
    storageKey?: string;
    contentSha256?: string;
  },
) {
  disposable();
  const id = randomUUID();
  const state = input.state ?? 'PENDING';
  // Each synthetic row needs its own opaque key: the migration declares a unique
  // index on `storage_key`, so a shared filler would collide on the second seed.
  const storageKey =
    input.storageKey ??
    randomUUID().replaceAll('-', '').padEnd(48, '0').slice(0, 48);
  // The state is written explicitly. Leaving it to the column default would make
  // a "CLEAN" fixture a PENDING row carrying scan columns, which the schema's own
  // status checks refuse — correctly, because that shape is unreachable.
  await database.query(
    `INSERT INTO private_file(
       id, offering_id, owner_person_id, status, storage_key, original_filename,
       byte_size, content_sha256, received_at, scanned_at, scan_signature,
       scan_engine, scan_signature_version, failure_reason
     ) VALUES ($1,$2,$3,$4::"PrivateFileStatus",$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      id,
      input.offeringId,
      input.ownerPersonId,
      state,
      storageKey,
      `${input.marker ?? 'synthetic'}-${id.slice(0, 8)}.pdf`,
      128,
      input.contentSha256 ?? randomUUID().replaceAll('-', '').padEnd(64, 'a'),
      input.receivedAt ?? new Date(),
      state === 'PENDING' ? null : new Date(),
      state === 'CLEAN' ? 'OK' : state === 'PENDING' ? null : 'Test.Synthetic',
      state === 'PENDING' || state === 'ERROR' ? null : 'ClamAV 1.5.4',
      state === 'PENDING' || state === 'ERROR' ? null : '1',
      state === 'ERROR' ? 'storage-unreadable' : null,
    ],
  );
  return id;
}

/**
 * Moves a receipt's *own* recorded instant. The guard pins the attempt's copy to
 * this value, so backdating a receipt is the only way a fixture can express a
 * late arrival; nothing in the API accepts a client-chosen receipt time.
 */
export async function backdateReceipt(
  database: Database,
  privateFileId: string,
  receivedAt: Date,
) {
  disposable();
  // `received_at` is immutable by design, so this is done as the migration
  // identity with the guard temporarily bypassed only for this synthetic row.
  // The attempt's own copy is written from this value by `seedAttempt`.
  await database.query(
    'ALTER TABLE private_file DISABLE TRIGGER private_file_guard',
  );
  try {
    await database.query('UPDATE private_file SET received_at=$2 WHERE id=$1', [
      privateFileId,
      receivedAt,
    ]);
  } finally {
    await database.query(
      'ALTER TABLE private_file ENABLE TRIGGER private_file_guard',
    );
  }
}

/** The single row the selection rule and the UI both read. */ export async function attemptRows(
  database: Database,
  assignmentId: string,
): Promise<
  {
    id: string;
    attemptNumber: number;
    personId: string;
    receivedAt: Date;
    status: string;
  }[]
> {
  disposable();
  return (
    await database.query(
      `SELECT attempt.id, attempt.attempt_number AS "attemptNumber",
         attempt.person_id AS "personId", attempt.received_at AS "receivedAt",
         file.status::text AS status
       FROM submission_attempt attempt
       JOIN private_file file ON file.id = attempt.private_file_id
       WHERE attempt.assignment_id = $1
       ORDER BY attempt.attempt_number`,
      [assignmentId],
    )
  ).rows;
}
