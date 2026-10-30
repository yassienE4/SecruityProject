import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { seedCatalogAuthority, seedOffering } from './catalog';

type Database = Pool | PoolClient;
type Role = 'registrar' | 'academic_manager';
type ScopeType = 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING';

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error(
      'Synthetic membership fixtures require disposable test mode',
    );
}

/**
 * Membership administration needs the `membership` resource kind specifically.
 * A catalog-kind grant is deliberately not substituted here: the service must
 * not widen one administration action into another.
 */
export async function seedMembershipAuthority(
  database: Database,
  input: {
    userId: string;
    role?: Role;
    scopeType: ScopeType;
    scopeId?: string;
    actions?: readonly string[];
  },
) {
  disposable();
  const assignmentId = randomUUID();
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), input.role ?? 'registrar'],
  );
  await database.query(
    'INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp())',
    [
      assignmentId,
      input.userId,
      input.role ?? 'registrar',
      input.scopeType,
      input.scopeType === 'ORG_UNIT' ? input.scopeId : null,
      input.scopeType === 'OFFERING' ? input.scopeId : null,
    ],
  );
  for (const action of input.actions ?? [
    'enrollment.enroll',
    'enrollment.withdraw',
    'teaching.assign',
    'teaching.revoke',
  ])
    await database.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,'membership')",
      [randomUUID(), assignmentId, action],
    );
  return { assignmentId };
}

/**
 * A reviewed staff role on an explicit scope, without any membership grant. Used
 * to prove that holding the role is a precondition for a teaching duty and never
 * a substitute for membership administration authority.
 *
 * Two calls for the same person and scope would collide with the live-assignment
 * dedup index, which is the behaviour the permission model wants; the fixture
 * therefore reuses an existing live assignment instead of racing it.
 */
export async function seedTeachingRole(
  database: Database,
  input: {
    userId: string;
    role: 'instructor' | 'teaching_assistant' | 'course_coordinator';
    scopeType: ScopeType;
    scopeId?: string;
    actions?: readonly string[];
  },
) {
  disposable();
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), input.role],
  );
  await database.query(
    'INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp()) ON CONFLICT DO NOTHING',
    [
      randomUUID(),
      input.userId,
      input.role,
      input.scopeType,
      input.scopeType === 'ORG_UNIT' ? input.scopeId : null,
      input.scopeType === 'OFFERING' ? input.scopeId : null,
    ],
  );
  const assignmentId = (
    await database.query(
      'SELECT assignment.id FROM role_assignment assignment JOIN role ON role.id=assignment.role_id WHERE assignment.user_id=$1 AND role.code=$2 AND assignment.scope_type=$3 AND assignment.org_unit_id IS NOT DISTINCT FROM $4 AND assignment.offering_id IS NOT DISTINCT FROM $5 AND assignment.revoked_at IS NULL',
      [
        input.userId,
        input.role,
        input.scopeType,
        input.scopeType === 'ORG_UNIT' ? (input.scopeId ?? null) : null,
        input.scopeType === 'OFFERING' ? (input.scopeId ?? null) : null,
      ],
    )
  ).rows[0]?.id as string;
  for (const action of input.actions ?? [])
    await database.query(
      'INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [randomUUID(), assignmentId, action, action.split('.')[0]],
    );
  return { assignmentId };
}

/**
 * A ready-to-use offering with an open lifecycle. Membership reads and writes
 * are bounded by offering state, so a seeded open delivery is the normal case;
 * pass a status to exercise the archived/closed rules directly.
 */
export async function seedMembershipOffering(
  database: Database,
  input: {
    departmentId: string;
    termId: string;
    courseCode: string;
    sectionCode?: string;
    status?: 'DRAFT' | 'OPEN' | 'CLOSED' | 'ARCHIVED';
  },
) {
  disposable();
  const courseId = randomUUID();
  await database.query(
    'INSERT INTO course(id,department_id,code,title) VALUES ($1,$2,$3,$4)',
    [
      courseId,
      input.departmentId,
      input.courseCode,
      `Synthetic ${input.courseCode}`,
    ],
  );
  const offeringId = await seedOffering(database, {
    courseId,
    termId: input.termId,
    orgUnitId: input.departmentId,
    sectionCode: input.sectionCode ?? 'A',
    status: input.status ?? 'OPEN',
  });
  return { courseId, offeringId };
}

/**
 * Re-exports the catalog helpers this suite composes, so a membership fixture
 * file never duplicates hierarchy or term seeding rules.
 */
export { seedCatalogAuthority, seedOffering };
