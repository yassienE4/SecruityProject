import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  seedAcademicTerm,
  seedCourse,
  seedOffering,
  seedOrgUnit,
} from './catalog';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error(
      'Synthetic teaching-material fixtures require disposable test mode',
    );
}

/**
 * Reset the disposable material state between tests.
 *
 * Both tables are cleared in one statement because `material` holds a composite
 * foreign key onto `private_file(id, offering_id)`: truncating the receipt table
 * alone would be refused by PostgreSQL. Row triggers are not fired by
 * `TRUNCATE`, so the undeletable-receipt and undeletable-history guards stay
 * exactly as strong as they are in production; only the migration identity may
 * reset a synthetic database.
 */
export async function resetMaterials(database: Database, root?: string) {
  disposable();
  // `material` references `private_file(id, offering_id)`,
  // `submission_attempt` references `private_file(id, offering_id,
  // owner_person_id)`, and `grade_draft` references `submission_attempt`, so all
  // dependent tables are cleared in one statement: any subset is refused by one
  // of those composite foreign keys.
  await database.query(
    'TRUNCATE material, private_file, submission_attempt, grade_publication, grade_amendment, grade_draft, grade',
  );
  if (!root) return;
  const { readdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  for (const entry of readdirSync(root)) {
    if (/^[a-f0-9]{48}$/.test(entry))
      rmSync(join(root, entry), { force: true });
  }
}

/**
 * The authorization scope a material lives in.
 *
 * Material authorization never walks the academic hierarchy: `material`,
 * `private_file`, `role_assignment` and `permission_relationship` all reference
 * the `permission_offering` projection. The owning catalog `offering` row is
 * still required, because both the `material_guard()` trigger and the reader
 * predicate read its live lifecycle state (a `DRAFT`/`ARCHIVED` offering is not a
 * place readers can see materials). The fixture therefore creates the small real
 * catalog chain — department, term, course, offering — rather than a projection
 * with nothing behind it.
 */
export async function seedMaterialScope(
  database: Database,
  label = 'Synthetic teaching-material organization',
) {
  disposable();
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const existing = await database.query<{ id: string }>(
    "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
  );
  const university =
    existing.rows[0]?.id ??
    (await seedOrgUnit(database, {
      kind: 'UNIVERSITY',
      code: 'SYNTH-MAT-UNI',
      name: 'Synthetic Materials University',
    }));
  const faculty = await seedOrgUnit(database, {
    kind: 'FACULTY',
    parentId: university,
    code: `MAT-FAC-${suffix}`,
    name: 'Synthetic Materials Faculty',
  });
  const organization = await seedOrgUnit(database, {
    kind: 'DEPARTMENT',
    parentId: faculty,
    code: `MAT-DEP-${suffix}`,
    name: label,
  });
  const term = await seedAcademicTerm(database, {
    code: `MAT-T-${suffix}`,
    startsAt: new Date(Date.UTC(2027, 0, 4)),
    endsAt: new Date(Date.UTC(2027, 3, 30)),
    status: 'ACTIVE',
  });
  const course = await seedCourse(database, {
    departmentId: organization,
    code: `MAT-CRS-${suffix}`,
  });
  const offering = await seedOffering(database, {
    courseId: course,
    termId: term,
    orgUnitId: organization,
    sectionCode: 'A',
    status: 'OPEN',
  });
  return { organization, offering };
}

/**
 * One live membership row. Withdrawing a student or ending a teaching duty is
 * modelled by `revokedAt`, which is what the reader and author predicates
 * re-read on every request.
 */
export async function seedMaterialMembership(
  database: Database,
  input: {
    personId: string;
    offeringId: string;
    kind: 'ENROLLMENT' | 'TEACHING' | 'CONTENT';
    revokedAt?: Date;
  },
) {
  disposable();
  const id = randomUUID();
  await database.query(
    `INSERT INTO permission_relationship(id,person_id,offering_id,kind,revoked_at,valid_from)
     VALUES ($1,$2,$3,$4,$5,clock_timestamp()-interval '1 minute')`,
    [id, input.personId, input.offeringId, input.kind, input.revokedAt ?? null],
  );
  return { id };
}

/**
 * One explicit scoped grant. Action eligibility still comes from the reviewed
 * role/action catalog, so a planted grant on an ineligible role authorizes
 * nothing — the fixture only ever writes the projection the service reads.
 */
export async function seedMaterialGrant(
  database: Database,
  input: {
    userId: string;
    role: string;
    action: string;
    resourceKind?: string;
    scopeType?: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING';
    scopeId?: string;
  },
) {
  disposable();
  const scope = input.scopeType ?? 'OFFERING';
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING',
    [randomUUID(), input.role],
  );
  const existing = await database.query<{ id: string }>(
    `SELECT assignment.id FROM role_assignment assignment
     JOIN role ON role.id = assignment.role_id
     WHERE assignment.user_id = $1 AND role.code = $2
       AND assignment.scope_type = $3 AND assignment.revoked_at IS NULL
       AND assignment.offering_id IS NOT DISTINCT FROM $4
       AND assignment.org_unit_id IS NOT DISTINCT FROM $5`,
    [
      input.userId,
      input.role,
      scope,
      scope === 'OFFERING' ? (input.scopeId ?? null) : null,
      scope === 'ORG_UNIT' ? (input.scopeId ?? null) : null,
    ],
  );
  let assignmentId = existing.rows[0]?.id;
  if (!assignmentId) {
    assignmentId = randomUUID();
    await database.query(
      `INSERT INTO role_assignment(id,user_id,role_id,scope_type,offering_id,org_unit_id,valid_from)
       VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp()-interval '1 minute')`,
      [
        assignmentId,
        input.userId,
        input.role,
        scope,
        scope === 'OFFERING' ? (input.scopeId ?? null) : null,
        scope === 'ORG_UNIT' ? (input.scopeId ?? null) : null,
      ],
    );
  }
  const grantId = randomUUID();
  await database.query(
    'INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,$4)',
    [grantId, assignmentId, input.action, input.resourceKind ?? 'material'],
  );
  return { assignmentId, grantId };
}

/**
 * A receipt written straight at the database seam.
 *
 * Used for the cross-scope and unavailable-file fixtures that a caller must
 * never be able to reach. `CLEAN` rows carry a complete scan verdict because the
 * table's own `CHECK`s refuse a clean receipt without one. No bytes are written:
 * the fixtures that need real bytes upload through HTTP instead.
 */
export async function seedStoredPrivateFile(
  database: Database,
  input: {
    id?: string;
    offeringId: string;
    ownerPersonId: string;
    status?: 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';
    originalFilename?: string;
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  const status = input.status ?? 'CLEAN';
  const scanned = status !== 'PENDING';
  await database.query(
    `INSERT INTO private_file(
       id, offering_id, owner_person_id, status, storage_key, original_filename,
       byte_size, content_sha256, scanned_at, scan_signature, scan_engine,
       scan_signature_version, failure_reason
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      input.offeringId,
      input.ownerPersonId,
      status,
      randomBytes(24).toString('hex'),
      input.originalFilename ?? 'synthetic-material.pdf',
      1024,
      randomBytes(32).toString('hex'),
      scanned ? new Date() : null,
      status === 'CLEAN' ? 'OK' : status === 'REJECTED' ? 'Eicar-Test' : null,
      status === 'CLEAN' || status === 'REJECTED' ? 'ClamAV 1.5.4' : null,
      status === 'CLEAN' || status === 'REJECTED' ? '27000' : null,
      status === 'ERROR' ? 'scanner-unavailable' : null,
    ],
  );
  return id;
}

/**
 * A material written through its reviewed lifecycle rather than by an
 * out-of-band status update, so the guard trigger applies to the fixture exactly
 * as it applies to the service.
 */
export async function seedMaterial(
  database: Database,
  input: {
    id?: string;
    offeringId: string;
    fileId: string;
    createdBy: string;
    title?: string;
    status?: 'DRAFT' | 'PUBLISHED' | 'RETIRED';
  },
) {
  disposable();
  const id = input.id ?? randomUUID();
  await database.query(
    'INSERT INTO material(id,offering_id,file_id,title,created_by) VALUES ($1,$2,$3,$4,$5)',
    [
      id,
      input.offeringId,
      input.fileId,
      input.title ?? 'Synthetic teaching material',
      input.createdBy,
    ],
  );
  const status = input.status ?? 'PUBLISHED';
  if (status === 'PUBLISHED' || status === 'RETIRED') {
    await database.query(
      'UPDATE material SET status=$2,published_by=$3 WHERE id=$1',
      [id, 'PUBLISHED', input.createdBy],
    );
  }
  if (status === 'RETIRED') {
    await database.query(
      'UPDATE material SET status=$2,retired_by=$3 WHERE id=$1',
      [id, 'RETIRED', input.createdBy],
    );
  }
  return id;
}
