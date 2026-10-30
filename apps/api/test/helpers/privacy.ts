import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

/**
 * Synthetic privacy/retention fixtures. Every exported helper refuses to run
 * outside disposable test mode so these rows can never appear in the ordinary
 * local database.
 */
function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic privacy fixtures require disposable test mode');
}

export type SeededGovernanceRole = {
  assignmentId: string;
  action: string;
};

/**
 * Give one synthetic account exactly the requested governance actions under a
 * catalog-permitted role. The action is granted on the `governance` resource
 * kind, which is what the privacy service requires; no coursework scope is
 * created by any of these grants.
 */
export async function seedPrivacyOfficer(
  database: Pool | PoolClient,
  input: {
    userId: string;
    roleCode: 'auditor' | 'designated_authority';
    actions: readonly string[];
  },
): Promise<SeededGovernanceRole[]> {
  disposable();
  const assignmentId = randomUUID();
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), input.roleCode],
  );
  await database.query(
    `INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from)
     VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),'UNIVERSITY',clock_timestamp())`,
    [assignmentId, input.userId, input.roleCode],
  );
  const grants: SeededGovernanceRole[] = [];
  for (const action of input.actions) {
    const grantId = randomUUID();
    await database.query(
      `INSERT INTO permission_grant(id,assignment_id,action,resource_kind)
       VALUES ($1,$2,$3,'governance')`,
      [grantId, assignmentId, action],
    );
    grants.push({ assignmentId: grantId, action });
  }
  return grants;
}

/**
 * Record a final assessed discussion instant for one evaluator account, creating
 * the profile row when it does not exist. `createdBy` must be a different person
 * from the subject, which the database guard enforces.
 */
export async function seedEvaluatorDiscussion(
  database: Pool | PoolClient,
  input: {
    userId: string;
    createdBy: string;
    finalDiscussionAt: Date;
  },
) {
  disposable();
  await database.query(
    `INSERT INTO evaluator_profile(user_id, final_discussion_at, created_by)
     VALUES ($1,$2,$3)`,
    [input.userId, input.finalDiscussionAt, input.createdBy],
  );
}

/** Move a row's creation instant so a retention boundary can be proved exactly. */
export async function backdate(
  database: Pool | PoolClient,
  table: 'audit_event' | 'access_log',
  id: string,
  createdAt: Date,
) {
  disposable();
  await database.query(`UPDATE ${table} SET created_at = $2 WHERE id = $1`, [
    id,
    createdAt,
  ]);
}

/**
 * Pin the instant the database guards evaluate, so a boundary case is decided by
 * the same arithmetic the sweep uses instead of by wall-clock timing.
 *
 * The setting is session-scoped (`false`), not transaction-scoped: this helper
 * takes one dedicated connection and the caller then issues several bare
 * statements on it, each of which is its own implicit transaction. A
 * transaction-local setting would be discarded after the `set_config` statement
 * itself, leaving every guard reading `clock_timestamp()` and silently testing
 * nothing. The caller owns the connection and releases it afterwards, so the
 * pin cannot leak to another test.
 */
export async function pinRetentionClock(
  database: PoolClient,
  now: Date,
): Promise<void> {
  await database.query('SELECT set_config($1, $2, false)', [
    'aegis.retention_now',
    now.toISOString(),
  ]);
}
