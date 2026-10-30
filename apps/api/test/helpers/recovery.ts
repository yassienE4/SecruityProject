import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { tokenDigest } from '../../src/invitation-crypto';

/**
 * Synthetic account/recovery fixtures. Every exported helper refuses to run
 * outside disposable test mode so these rows can never appear in the ordinary
 * local database.
 */
function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic recovery fixtures require disposable test mode');
}

export type SeededAccount = {
  userId: string;
  personId: string;
  email: string;
  token: string;
};
export type SeededOfficer = {
  actions: readonly string[];
  assignmentIds: string[];
  userId: string;
};
export type SeededAuthority = { delegationId: string; assignmentId: string };

export async function seedAccount(
  database: Pool | PoolClient,
  input: { personId?: string; displayName?: string; email?: string } = {},
): Promise<SeededAccount> {
  disposable();
  const userId = randomUUID();
  const personId = input.personId ?? randomUUID();
  const email = input.email ?? `recovery-${randomUUID()}@example.invalid`;
  const token = randomBytes(32).toString('base64url');
  await database.query(
    'INSERT INTO person(id,display_name) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [personId, input.displayName ?? `Synthetic recovery person ${personId}`],
  );
  await database.query(
    'INSERT INTO user_account(id,person_id,email_canonical) VALUES ($1,$2,$3)',
    [userId, personId, email],
  );
  await database.query(
    "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,clock_timestamp()+interval '10 minutes')",
    [randomUUID(), userId, tokenDigest(token)],
  );
  return { userId, personId, email, token };
}

async function assign(
  database: Pool | PoolClient,
  userId: string,
  roleCode: string,
  actions: readonly string[],
) {
  const assignmentId = randomUUID();
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), roleCode],
  );
  await database.query(
    "INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),'UNIVERSITY',clock_timestamp())",
    [assignmentId, userId, roleCode],
  );
  for (const action of actions)
    await database.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,'governance')",
      [randomUUID(), assignmentId, action],
    );
  return assignmentId;
}

/**
 * Give one synthetic account an explicit support/lifecycle duty. Only the
 * requested actions are granted; the officer gets no coursework access.
 */
export async function seedSupportOfficer(
  database: Pool | PoolClient,
  input: { userId: string; actions: readonly string[] },
): Promise<SeededOfficer> {
  disposable();
  const assignmentIds: string[] = [];
  const supportActions = input.actions.filter((action) =>
    [
      'recovery.record',
      'recovery.read',
      'account.status.read',
      'session.revoke_all',
    ].includes(action),
  );
  if (supportActions.length)
    assignmentIds.push(
      await assign(database, input.userId, 'student_support', supportActions),
    );
  const lifecycleActions = input.actions.filter((action) =>
    ['account.suspend', 'account.close'].includes(action),
  );
  if (lifecycleActions.length)
    assignmentIds.push(
      await assign(
        database,
        input.userId,
        'security_officer',
        lifecycleActions,
      ),
    );
  return { actions: input.actions, assignmentIds, userId: input.userId };
}

/**
 * Mark an account as holding a privileged role, so assisted recovery for it
 * requires an independent approver as well as the support officer.
 */
export async function seedPrivilegedRole(
  database: Pool | PoolClient,
  input: { userId: string; roleCode?: string },
) {
  disposable();
  return assign(database, input.userId, input.roleCode ?? 'security_officer', [
    'security.events.read',
  ]);
}

/**
 * Give one synthetic account the independent recovery approval authority.
 * `designated_authority` is the only catalogued role that holds
 * `recovery.approve`; no governance delegation is created because recovery
 * approval is a bounded account-lifecycle decision, not a privilege grant.
 * The recovered target must be a different person for this to be accepted.
 */
export async function seedRecoveryAuthority(
  database: Pool | PoolClient,
  input: { userId: string },
): Promise<SeededAuthority> {
  disposable();
  const assignmentId = await assign(
    database,
    input.userId,
    'designated_authority',
    ['recovery.approve', 'recovery.read'],
  );
  return { assignmentId, delegationId: assignmentId };
}
