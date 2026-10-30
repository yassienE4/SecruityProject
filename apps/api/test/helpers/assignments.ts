import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error(
      'Synthetic assignment fixtures require disposable test mode',
    );
}

/**
 * Explicit scoped authority for the assignment mutations. Assignments are their
 * own resource kind, so a `catalog`, `membership` or `learning` grant for the
 * same action authorizes nothing. Action eligibility still comes from the
 * reviewed role/action catalog, so a planted grant on an ineligible role is
 * equally inert.
 *
 * The role is always given a real offering-scoped assignment; the caller must
 * additionally seed a live teaching duty (or enrollment) for the membership half
 * of the predicate. `seedTeachingDuty` and `seedEnrollment` below do that.
 */
export async function seedAssignmentAuthority(
  database: Database,
  input: {
    userId: string;
    role?:
      | 'student'
      | 'instructor'
      | 'teaching_assistant'
      | 'course_coordinator'
      | 'registrar'
      | 'auditor';
    scopeType?: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING';
    scopeId?: string;
    actions?: readonly string[];
    kind?: string;
  },
) {
  disposable();
  const assignmentId = randomUUID();
  const scopeType = input.scopeType ?? 'OFFERING';
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), input.role ?? 'instructor'],
  );
  await database.query(
    'INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp()) ON CONFLICT DO NOTHING',
    [
      assignmentId,
      input.userId,
      input.role ?? 'instructor',
      scopeType,
      scopeType === 'ORG_UNIT' ? input.scopeId : null,
      scopeType === 'OFFERING' ? input.scopeId : null,
    ],
  );
  const existing = (
    await database.query(
      'SELECT id FROM role_assignment WHERE user_id=$1 AND role_id=(SELECT id FROM role WHERE code=$2) AND scope_type=$3 AND org_unit_id IS NOT DISTINCT FROM $4 AND offering_id IS NOT DISTINCT FROM $5 AND revoked_at IS NULL',
      [
        input.userId,
        input.role ?? 'instructor',
        scopeType,
        scopeType === 'ORG_UNIT' ? (input.scopeId ?? null) : null,
        scopeType === 'OFFERING' ? (input.scopeId ?? null) : null,
      ],
    )
  ).rows[0].id as string;
  for (const action of input.actions ?? [
    'assignment.create',
    'assignment.edit',
    'assignment.maximum.change',
    'assignment.read',
    'extension.record',
    'extension.read',
  ])
    await database.query(
      'INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,$4)',
      [randomUUID(), existing, action, input.kind ?? 'assignment'],
    );
  return { assignmentId: existing };
}

/**
 * A live teaching duty in one exact offering. The duty is what the assignment
 * mutation predicate requires in addition to the grant; ending it denies the
 * very next request without any session change.
 */
export async function seedTeachingDuty(
  database: Database,
  input: {
    userId: string;
    personId: string;
    offeringId: string;
    duty?: 'INSTRUCTOR' | 'TEACHING_ASSISTANT' | 'COORDINATOR';
    changedBy: string;
    revokedAt?: Date;
  },
) {
  disposable();
  const id = randomUUID();
  // The row always starts live: `teaching_assignment_guard` refuses an INSERT
  // that already carries a revocation, because a duty is revoked by the
  // transition, not by being born ended. An already-ended duty is therefore
  // written the way the guard itself writes it — insert live, then revoke in a
  // second statement so the membership projection is revoked too.
  await database.query(
    'INSERT INTO teaching_assignment(id,relationship_id,offering_id,user_id,person_id,duty,changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [
      id,
      randomUUID(),
      input.offeringId,
      input.userId,
      input.personId,
      input.duty ?? 'INSTRUCTOR',
      input.changedBy,
    ],
  );
  if (input.revokedAt)
    await database.query(
      'UPDATE teaching_assignment SET revoked_at=$1 WHERE id=$2',
      [input.revokedAt, id],
    );
  return id;
}

/** A live enrollment row plus its membership projection, in one offering. */
export async function seedEnrollment(
  database: Database,
  input: {
    userId: string;
    personId: string;
    offeringId: string;
    changedBy: string;
    status?: 'ENROLLED' | 'WITHDRAWN';
  },
) {
  disposable();
  const id = randomUUID();
  await database.query(
    'INSERT INTO enrollment(id,relationship_id,offering_id,user_id,person_id,changed_by) VALUES ($1,$2,$3,$4,$5,$6)',
    [
      id,
      randomUUID(),
      input.offeringId,
      input.userId,
      input.personId,
      input.changedBy,
    ],
  );
  if (input.status === 'WITHDRAWN')
    await database.query(
      "UPDATE enrollment SET status='WITHDRAWN' WHERE id=$1",
      [id],
    );
  return id;
}

/**
 * Seeds an assignment directly at the database seam. Used for cross-scope
 * fixtures a caller must never reach, and for the publication marker a later
 * slice will own: setting `resultsPublishedAt` here is exactly how #19 will
 * activate the frozen rules, so the guard is tested against real state.
 */
export async function seedAssignment(
  database: Database,
  input: {
    id?: string;
    offeringId: string;
    createdBy: string;
    title?: string;
    dueAt?: Date;
    dueTimeZone?: string;
    maxScore?: number;
    resultsPublishedAt?: Date;
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  await database.query(
    'INSERT INTO assignment(id,offering_id,title,instructions_plaintext,due_at,due_time_zone,max_score,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)',
    [
      id,
      input.offeringId,
      input.title ?? 'Synthetic assignment',
      'Synthetic instructions.',
      input.dueAt ?? new Date(Date.UTC(2027, 0, 15, 23, 59, 0)),
      input.dueTimeZone ?? 'Europe/Berlin',
      input.maxScore ?? 100,
      input.createdBy,
    ],
  );
  if (input.resultsPublishedAt)
    await markPublished(database, id, input.resultsPublishedAt);
  return id;
}

/**
 * Sets the first-publication marker as #19 will: under the assignment row lock,
 * in a transaction, with the denominator left untouched. Tests use this both to
 * seed the frozen state and to prove the marker write path itself works.
 */
export async function markPublished(
  database: Database,
  assignmentId: string,
  at = new Date(),
) {
  disposable();
  // A pooled `BEGIN` would land on an arbitrary connection, so the fixture takes
  // a dedicated client when it is handed a pool.
  const client = 'connect' in database ? await database.connect() : database;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM assignment WHERE id=$1 FOR UPDATE', [
      assignmentId,
    ]);
    await client.query(
      'UPDATE assignment SET results_published_at=$1 WHERE id=$2',
      [at, assignmentId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    if ('release' in client && typeof client.release === 'function')
      client.release();
  }
}

/** Reads the shared eligibility revision straight from persistence. */
export async function eligibilityVersion(
  database: Database,
  assignmentId: string,
) {
  return (
    await database.query(
      'SELECT eligibility_version AS "eligibilityVersion" FROM assignment WHERE id=$1',
      [assignmentId],
    )
  ).rows[0]?.eligibilityVersion as number;
}
