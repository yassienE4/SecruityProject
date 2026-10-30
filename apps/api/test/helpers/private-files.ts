import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error(
      'Synthetic private-file fixtures require disposable test mode',
    );
}

/**
 * Reset the disposable private-file state between tests.
 *
 * Receipts are deliberately undeletable *as rows*: `private_file_guard` raises
 * on `DELETE` so no runtime role can erase the record of an accepted or
 * rejected submission. `TRUNCATE` is a statement-level operation that fires no
 * row trigger, and only the migration identity (which the application roles are
 * not granted) may issue it. This helper therefore resets a synthetic database
 * without relaxing the production control.
 *
 * `CASCADE` is required, not incidental: a receipt is referenced by the
 * `material` composite foreign key, so PostgreSQL refuses to truncate the
 * receipts while a material row survives from an earlier suite in the same
 * disposable database. Cascading keeps the undeletable-row guards intact —
 * `TRUNCATE` bypasses row triggers entirely — and the only dependants are other
 * synthetic history tables.
 */
export async function resetPrivateFiles(database: Database, root?: string) {
  disposable();
  // Every dependent history table is truncated in the same statement:
  // `material` references `private_file(id, offering_id)`,
  // `submission_attempt` references `private_file(id, offering_id,
  // owner_person_id)`, and `grade_draft` in turn references
  // `submission_attempt(id, assignment_id, enrollment_id, person_id)`, so
  // truncating `private_file` alone is refused by PostgreSQL. Cold start still
  // needs a defensive `CASCADE` for any foreign key a future slice adds, but the
  // explicit list is what this slice guarantees.
  await database.query(
    'TRUNCATE grade_publication, grade_amendment, grade_draft, grade, private_file, submission_attempt, material CASCADE',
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
 * The authorization scope a private file lives in.
 *
 * `private_file.offering_id`, `role_assignment.offering_id` and
 * `permission_relationship.offering_id` all reference `permission_offering`, so
 * these two rows are the whole fixture surface for the intake predicates. The
 * academic catalog rows are deliberately not created: the private-file slice
 * must not depend on catalog state to decide its own authorization.
 */
export async function seedPrivateFileScope(database: Database) {
  disposable();
  const organization = randomUUID();
  const offering = randomUUID();
  await database.query(
    'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
    [organization, 'Synthetic private-file organization'],
  );
  await database.query(
    'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
    [offering, organization],
  );
  return { organization, offering };
}

export async function seedRelationship(
  database: Database,
  input: {
    personId: string;
    offeringId: string;
    kind: 'ENROLLMENT' | 'TEACHING' | 'CONTENT';
  },
) {
  disposable();
  const id = randomUUID();
  await database.query(
    `INSERT INTO permission_relationship(id,person_id,offering_id,kind,valid_from)
     VALUES ($1,$2,$3,$4,clock_timestamp()-interval '1 minute')`,
    [id, input.personId, input.offeringId, input.kind],
  );
  return { id };
}

export async function seedPrivateFileGrant(
  database: Database,
  input: {
    userId: string;
    role: string;
    action: string;
    offeringId: string;
    organizationId: string;
    scope?: 'OFFERING' | 'ORG_UNIT' | 'UNIVERSITY';
    resourceKind?: string;
  },
) {
  disposable();
  // One active assignment per (person, role, scope, offering) is a database
  // invariant, so an existing assignment is reused and only a new grant is
  // added. That lets a fixture express "the same role holds two actions"
  // without inventing a second overlapping assignment.
  const scope = input.scope ?? 'OFFERING';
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
      scope === 'OFFERING' ? input.offeringId : null,
      scope === 'ORG_UNIT' ? input.organizationId : null,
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
        scope === 'OFFERING' ? input.offeringId : null,
        scope === 'ORG_UNIT' ? input.organizationId : null,
      ],
    );
  }
  const grantId = randomUUID();
  // Submission-attempt actions all live on the `attempt` resource kind, which is
  // also what `privilegePermissionKind()` mints, so a fixture cannot create a
  // grant shape the runtime rule would never read.
  await database.query(
    'INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,$4)',
    [grantId, assignmentId, input.action, input.resourceKind ?? 'attempt'],
  );
  return { assignmentId, grantId };
}

/** A minimal, structurally valid one-page PDF. */ export function syntheticPdf(
  marker = 'synthetic private file',
): Buffer {
  return Buffer.from(
    [
      '%PDF-1.7',
      '1 0 obj',
      '<< /Type /Catalog /Pages 2 0 R >>',
      'endobj',
      '2 0 obj',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      'endobj',
      '3 0 obj',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R >>',
      'endobj',
      '4 0 obj',
      `<< /Length ${marker.length} >>`,
      'stream',
      marker,
      'endstream',
      'endobj',
      'trailer',
      '<< /Root 1 0 R /Size 5 >>',
      'startxref',
      '0',
      '%%EOF',
      '',
    ].join('\n'),
    'latin1',
  );
}

/** The standard EICAR test string. */
export const eicarString =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/**
 * EICAR wrapped in a real PDF content stream.
 *
 * A bare EICAR file is not a PDF, so it would be refused by the format check
 * before the scanner was ever consulted. Embedding it inside valid PDF framing
 * keeps the test honest: only the scanner can produce the rejection.
 */
export function eicarPdf(): Buffer {
  return syntheticPdf(eicarString);
}

/** A `.pdf` that is actually a ZIP container. */
export function zipDisguisedAsPdf() {
  return Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.alloc(512, 0x41),
  ]);
}

/** A `.pdf` that is actually a PNG. */
export function pngDisguisedAsPdf() {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(512, 0x42),
  ]);
}

/** A PDF-shaped body padded to an exact byte length, for size boundaries. */
export function paddedPdf(bytes: number) {
  const header = Buffer.from('%PDF-1.7\n%');
  const footer = Buffer.from(
    '\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n',
  );
  if (bytes < header.byteLength + footer.byteLength)
    throw new Error('paddedPdf target too small');
  return Buffer.concat([
    header,
    Buffer.alloc(bytes - header.byteLength - footer.byteLength, 0x20),
    footer,
  ]);
}
