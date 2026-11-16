import { randomUUID } from 'node:crypto';
import type { Prisma } from './generated/prisma/client';
import { roleActions } from './permission-catalog';
import { privilegePermissionKind } from './privilege-policy';

/** Persistence half of an authorized grant. Callers establish authority first;
 * the assignment, action projection, revocation and mandatory audit commit in
 * their existing transaction. The local demo uses this same transaction for
 * baseline student roles, with explicit synthetic bootstrap provenance and no
 * human actor. These are not privileged approval requests.
 */
export async function persistRoleGrant(
  transaction: Prisma.TransactionClient,
  input: {
    id: string;
    userId: string;
    roleCode: keyof typeof roleActions;
    scopeType: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING' | 'SELF';
    scopeId: string;
  } & (
    | { actorId: string; bootstrap?: never }
    | { actorId: null; roleCode: 'student'; bootstrap: 'synthetic-demo' }
  ),
) {
  await transaction.$executeRaw`INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from)
    VALUES (${input.id}::uuid,${input.userId}::uuid,(SELECT id FROM role WHERE code=${input.roleCode}),${input.scopeType}::"ScopeType",
      ${input.scopeType === 'ORG_UNIT' ? input.scopeId : null}::uuid,${input.scopeType === 'OFFERING' ? input.scopeId : null}::uuid,clock_timestamp())`;
  for (const action of roleActions[input.roleCode])
    await transaction.$executeRaw`INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES (${randomUUID()}::uuid,${input.id}::uuid,${action},${privilegePermissionKind(action)})`;
  await transaction.$executeRaw`UPDATE user_account SET auth_version=auth_version+1 WHERE id=${input.userId}::uuid`;
  await transaction.$executeRaw`UPDATE mfa_challenge SET revoked_at=clock_timestamp() WHERE user_id=${input.userId}::uuid AND revoked_at IS NULL`;
  await transaction.auditEvent.create({
    data: {
      action:
        input.bootstrap === 'synthetic-demo'
          ? 'demo.student-role.bootstrapped'
          : 'privilege.granted',
      actorId: input.actorId,
      targetId: input.id,
      correlationId: randomUUID(),
      outcome:
        input.bootstrap === 'synthetic-demo' ? 'synthetic-only' : 'success',
    },
  });
}
