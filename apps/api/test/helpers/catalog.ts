import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic catalog fixtures require disposable test mode');
}

/**
 * Creates one academic organization node plus its matching authorization
 * organization row. Both share the identifier; the database refuses a node that
 * lacks its authorization projection.
 */
export async function seedOrgUnit(
  database: Database,
  input: {
    id?: string;
    parentId?: string | null;
    kind: 'UNIVERSITY' | 'FACULTY' | 'DEPARTMENT';
    code: string;
    name: string;
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  await database.query(
    'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
    [id, input.name],
  );
  await database.query(
    'INSERT INTO org_unit(id,permission_organization_id,parent_id,kind,code,name) VALUES ($1,$1,$2,$3,$4,$5)',
    [id, input.parentId ?? null, input.kind, input.code, input.name],
  );
  return id;
}

export async function seedAcademicTerm(
  database: Database,
  input: {
    id?: string;
    code: string;
    startsAt: Date;
    endsAt: Date;
    timeZone?: string;
    status?: 'PLANNED' | 'ACTIVE' | 'CLOSED';
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  await database.query(
    'INSERT INTO academic_term(id,code,name,starts_at,ends_at,time_zone) VALUES ($1,$2,$3,$4,$5,$6)',
    [
      id,
      input.code,
      `Synthetic term ${input.code}`,
      input.startsAt,
      input.endsAt,
      input.timeZone ?? 'Europe/Berlin',
    ],
  );
  // A term always starts planned and only advances through the reviewed
  // lifecycle, so a requested status is applied as the real transitions.
  for (const status of ['ACTIVE', 'CLOSED'] as const) {
    if (input.status !== status && input.status !== 'CLOSED') break;
    await database.query('UPDATE academic_term SET status=$1 WHERE id=$2', [
      status,
      id,
    ]);
  }
  return id;
}

export async function seedCourse(
  database: Database,
  input: {
    id?: string;
    departmentId: string;
    code: string;
    title?: string;
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  await database.query(
    'INSERT INTO course(id,department_id,code,title) VALUES ($1,$2,$3,$4)',
    [
      id,
      input.departmentId,
      input.code,
      input.title ?? `Synthetic ${input.code}`,
    ],
  );
  return id;
}

export async function seedOffering(
  database: Database,
  input: {
    id?: string;
    courseId: string;
    termId: string;
    orgUnitId: string;
    sectionCode?: string;
    status?: 'DRAFT' | 'OPEN' | 'CLOSED' | 'ARCHIVED';
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  await database.query(
    'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
    [id, input.orgUnitId],
  );
  await database.query(
    'INSERT INTO offering(id,permission_offering_id,course_id,term_id,org_unit_id,section_code) VALUES ($1,$1,$2,$3,$4,$5)',
    [
      id,
      input.courseId,
      input.termId,
      input.orgUnitId,
      input.sectionCode ?? 'A',
    ],
  );
  // A new offering always starts as a draft, so a seeded status is applied by
  // walking the reviewed lifecycle rather than by an out-of-band UPDATE.
  const path = {
    DRAFT: [],
    OPEN: ['OPEN'],
    CLOSED: ['OPEN', 'CLOSED'],
    ARCHIVED: ['OPEN', 'CLOSED', 'ARCHIVED'],
  } as const;
  for (const status of path[input.status ?? 'DRAFT'])
    await database.query('UPDATE offering SET status=$1 WHERE id=$2', [
      status,
      id,
    ]);
  return id;
}

/**
 * Grants a synthetic registrar-style authority bundle for the exact actions the
 * caller needs. Action eligibility still comes from the application catalog; a
 * grant alone is not authority.
 */
export async function seedCatalogAuthority(
  database: Database,
  input: {
    userId: string;
    role?: 'registrar' | 'academic_manager';
    scopeType: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING';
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
    'organization.create',
    'organization.update',
    'organization.read',
    'catalog.create',
    'catalog.update',
    'catalog.read',
    'term.create',
    'term.update',
    'term.read',
    'offering.create',
    'offering.update',
    'offering.lifecycle',
    'offering.read',
  ])
    await database.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,'catalog')",
      [randomUUID(), assignmentId, action],
    );
  return { assignmentId };
}
