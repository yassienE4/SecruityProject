import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error(
      'Synthetic announcement fixtures require disposable test mode',
    );
}

/**
 * Current membership of one person in one offering. Reader eligibility for
 * announcements is resolved from these rows on every request, so retiring one
 * (`revokedAt`) is how the tests model a withdrawn student or an ended teaching
 * duty: the next request must fail.
 */
export async function seedOfferingMembership(
  database: Database,
  input: {
    personId: string;
    offeringId: string;
    kind?: 'ENROLLMENT' | 'TEACHING' | 'CONTENT';
    revokedAt?: Date;
  },
) {
  disposable();
  const id = randomUUID();
  await database.query(
    'INSERT INTO permission_relationship(id,person_id,offering_id,kind,revoked_at) VALUES ($1,$2,$3,$4,$5)',
    [
      id,
      input.personId,
      input.offeringId,
      input.kind ?? 'ENROLLMENT',
      input.revokedAt ?? null,
    ],
  );
  return id;
}

/**
 * Explicit scoped authority for the announcement mutations. Action eligibility
 * still comes from the reviewed role/action catalog, so a planted grant on a
 * role that may not publish announuments authorizes nothing.
 */
export async function seedAnnouncementAuthority(
  database: Database,
  input: {
    userId: string;
    role?: 'instructor' | 'content_officer' | 'teaching_assistant';
    scopeType: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING';
    scopeId?: string;
    actions?: readonly string[];
  },
) {
  disposable();
  const assignmentId = randomUUID();
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), input.role ?? 'instructor'],
  );
  await database.query(
    'INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp())',
    [
      assignmentId,
      input.userId,
      input.role ?? 'instructor',
      input.scopeType,
      input.scopeType === 'ORG_UNIT' ? input.scopeId : null,
      input.scopeType === 'OFFERING' ? input.scopeId : null,
    ],
  );
  for (const action of input.actions ?? [
    'announcement.create',
    'announcement.edit',
    'announcement.publish',
  ])
    await database.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,'announcement')",
      [randomUUID(), assignmentId, action],
    );
  return { assignmentId };
}

/**
 * The read entitlement an eligible reader needs in addition to live membership.
 * This is the same reviewed `learning.read` action that governs published
 * learning resources (P16 covers materials *and* announcements), so no new
 * action is invented for reading.
 */
export async function seedReaderAuthority(
  database: Database,
  input: {
    userId: string;
    role?: 'student' | 'instructor' | 'content_officer' | 'teaching_assistant';
    scopeType: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING';
    scopeId?: string;
  },
) {
  disposable();
  const assignmentId = randomUUID();
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), input.role ?? 'student'],
  );
  await database.query(
    'INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp())',
    [
      assignmentId,
      input.userId,
      input.role ?? 'student',
      input.scopeType,
      input.scopeType === 'ORG_UNIT' ? input.scopeId : null,
      input.scopeType === 'OFFERING' ? input.scopeId : null,
    ],
  );
  await database.query(
    "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,'learning.read','learning')",
    [randomUUID(), assignmentId],
  );
  return { assignmentId };
}

/**
 * Seeds a row directly at the database seam, bypassing the service. Used for the
 * cross-scope fixtures a caller must never be able to reach, and for the hostile
 * payload that has to exist in storage before it is rendered.
 */
export async function seedAnnouncement(
  database: Database,
  input: {
    id?: string;
    offeringId: string;
    createdBy: string;
    title?: string;
    body?: string;
    status?: 'DRAFT' | 'PUBLISHED' | 'RETIRED';
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  await database.query(
    'INSERT INTO announcement(id,offering_id,title,body_plaintext,created_by) VALUES ($1,$2,$3,$4,$5)',
    [
      id,
      input.offeringId,
      input.title ?? 'Synthetic announcement',
      input.body ?? 'Synthetic plain-text announcement.',
      input.createdBy,
    ],
  );
  const status = input.status ?? 'PUBLISHED';
  if (status === 'PUBLISHED')
    await database.query(
      "UPDATE announcement SET status='PUBLISHED',published_by=created_by WHERE id=$1",
      [id],
    );
  if (status === 'RETIRED') {
    await database.query(
      "UPDATE announcement SET status='PUBLISHED',published_by=created_by WHERE id=$1",
      [id],
    );
    await database.query(
      "UPDATE announcement SET status='RETIRED',retired_by=created_by WHERE id=$1",
      [id],
    );
  }
  return id;
}
