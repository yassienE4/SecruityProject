import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { readEnvironment } from '../../src/environment';
import { seedPrivateFileGrant } from '../helpers/private-files';

/**
 * The SRS v3 catalog backfill migration, replayed against real rows: a live
 * coordinator assignment gains exactly `grade.approve` with the validity of a
 * grant it already holds, a revoked assignment gains nothing, and a second run
 * changes nothing.
 */
describe('SRS v3 catalog backfill (202612050004)', () => {
  let admin: Pool;
  const sql = readFileSync(
    join(
      __dirname,
      '../../prisma/migrations/202612050004_catalog_backfill/migration.sql',
    ),
    'utf8',
  );

  beforeAll(() => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
  });
  afterAll(async () => {
    await admin?.end();
  });

  async function person() {
    const personId = randomUUID();
    const userId = randomUUID();
    await admin.query('INSERT INTO person (id, display_name) VALUES ($1,$2)', [
      personId,
      'Synthetic backfill subject',
    ]);
    await admin.query(
      'INSERT INTO user_account (id, person_id, email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, `backfill-${userId}@example.invalid`],
    );
    return userId;
  }

  async function grants(assignmentId: string) {
    return (
      await admin.query(
        'SELECT action, resource_kind AS kind, valid_until AS "validUntil" FROM permission_grant WHERE assignment_id=$1 AND revoked_at IS NULL ORDER BY action',
        [assignmentId],
      )
    ).rows as { action: string; kind: string; validUntil: Date | null }[];
  }

  it('adds exactly the new action to live assignments, copying validity, and is idempotent', async () => {
    const university = (
      await admin.query(
        "SELECT id FROM org_unit WHERE kind='UNIVERSITY' LIMIT 1",
      )
    ).rows[0]?.id as string | undefined;
    const organizationId = university ?? randomUUID();
    const live = await seedPrivateFileGrant(admin, {
      userId: await person(),
      role: 'course_coordinator',
      action: 'amendment.approve',
      resourceKind: 'grade',
      scope: 'UNIVERSITY',
      offeringId: randomUUID(),
      organizationId,
    });
    const until = new Date(Date.now() + 86_400_000);
    await admin.query(
      'UPDATE permission_grant SET valid_until=$2 WHERE id=$1',
      [live.grantId, until],
    );
    const revoked = await seedPrivateFileGrant(admin, {
      userId: await person(),
      role: 'academic_manager',
      action: 'report.aggregate',
      resourceKind: 'report',
      scope: 'UNIVERSITY',
      offeringId: randomUUID(),
      organizationId,
    });
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE id=$1',
      [revoked.assignmentId],
    );

    await admin.query(sql);
    const added = await grants(live.assignmentId);
    expect(added.map(({ action, kind }) => `${action}/${kind}`)).toEqual([
      'amendment.approve/grade',
      'grade.approve/grade',
    ]);
    expect(
      added.find((grant) => grant.action === 'grade.approve')!.validUntil,
    ).toEqual(until);
    expect(
      (await grants(revoked.assignmentId)).map((grant) => grant.action),
    ).toEqual(['report.aggregate']);
    const audited = await admin.query(
      "SELECT count(*)::int AS total FROM audit_event WHERE action='catalog.amendment.backfilled'",
    );
    expect(audited.rows[0].total).toBeGreaterThanOrEqual(1);

    await admin.query(sql);
    expect(await grants(live.assignmentId)).toHaveLength(2);
  });
});
