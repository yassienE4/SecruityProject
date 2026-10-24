import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  authorityRoles,
  type PrivilegeFamily,
} from '../../src/privilege-policy';

export async function seedGovernanceDelegation(
  database: Pool | PoolClient,
  input: {
    userId: string;
    family: PrivilegeFamily;
    scopeType: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING';
    scopeId: string;
    canRequest?: boolean;
    canApprove?: boolean;
  },
) {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error(
      'Synthetic delegation fixtures require disposable test mode',
    );
  const id = randomUUID();
  const assignmentId = randomUUID();
  const roleCode = authorityRoles[input.family];
  await database.query(
    'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
    [randomUUID(), roleCode],
  );
  const organization = input.scopeType === 'ORG_UNIT' ? input.scopeId : null;
  const offering = input.scopeType === 'OFFERING' ? input.scopeId : null;
  await database.query(
    'INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp())',
    [
      assignmentId,
      input.userId,
      roleCode,
      input.scopeType,
      organization,
      offering,
    ],
  );
  for (const action of ['grant.request', 'grant.approve'])
    await database.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,'governance')",
      [randomUUID(), assignmentId, action],
    );
  await database.query(
    'INSERT INTO governance_delegation(id,user_id,authority_assignment_id,family,scope_type,org_unit_id,offering_id,can_request,can_approve) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [
      id,
      input.userId,
      assignmentId,
      input.family,
      input.scopeType,
      organization,
      offering,
      input.canRequest ?? true,
      input.canApprove ?? true,
    ],
  );
  return { id, assignmentId };
}
