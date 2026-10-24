import { createHash, createPublicKey, verify } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { authorityRoles, privilegeScope } from './privilege-policy';

const delegationSchema = z
  .object({
    family: z.enum(['ACADEMIC', 'SECURITY', 'PLATFORM']),
    scopeType: privilegeScope,
    scopeId: z.union([z.uuid(), z.literal('')]),
  })
  .strict()
  .refine((value) =>
    value.scopeType === 'UNIVERSITY'
      ? value.scopeId === ''
      : value.scopeId !== '',
  );
export const bootstrapManifestSchema = z
  .object({
    ceremonyId: z.uuid(),
    operatorName: z.string().trim().min(1).max(120),
    syntheticOnly: z.literal(true),
    issuedAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
    approvers: z
      .array(
        z
          .object({
            userId: z.uuid(),
            personId: z.uuid(),
            displayName: z.string().trim().min(1).max(120),
            delegations: z.array(delegationSchema).min(1).max(20),
          })
          .strict(),
      )
      .min(2)
      .max(20),
  })
  .strict();

export async function bootstrapGovernance(
  database: PoolClient,
  manifestBytes: Buffer,
  signature: Buffer,
  trustedPublicKey: string,
) {
  if (
    process.env.APP_MODE !== 'local' ||
    !['test', 'development'].includes(process.env.NODE_ENV ?? '')
  )
    throw new Error(
      'Only local synthetic bootstrap is implemented; real independent authority remains held',
    );
  if (manifestBytes.length > 32768 || signature.length !== 64)
    throw new Error('Invalid signed manifest size');
  if (!isUtf8(manifestBytes)) throw new Error('Manifest must be valid UTF-8');
  const publicKey = createPublicKey(trustedPublicKey);
  if (
    publicKey.asymmetricKeyType !== 'ed25519' ||
    !verify(null, manifestBytes, publicKey, signature)
  )
    throw new Error('Invalid manifest signature');
  const manifest = bootstrapManifestSchema.parse(
    JSON.parse(manifestBytes.toString('utf8')),
  );
  const issued = Date.parse(manifest.issuedAt);
  const expires = Date.parse(manifest.expiresAt);
  if (
    issued > Date.now() ||
    expires <= Date.now() ||
    expires <= issued ||
    expires - issued > 3600000
  )
    throw new Error('Manifest must be current and expire within one hour');
  if (
    new Set(
      manifest.approvers.map((approver) => approver.personId.toLowerCase()),
    ).size !== manifest.approvers.length ||
    new Set(manifest.approvers.map((approver) => approver.userId.toLowerCase()))
      .size !== manifest.approvers.length
  )
    throw new Error(
      'At least two different named people are required; linked accounts do not count',
    );
  await database.query('BEGIN');
  try {
    await database.query('SELECT pg_advisory_xact_lock(90329009)');
    await database.query('SELECT governance_lock()');
    if (
      (await database.query('SELECT singleton FROM governance_bootstrap'))
        .rowCount
    )
      throw new Error('Bootstrap has already been permanently consumed');
    for (const approver of manifest.approvers) {
      const identity = await database.query(
        "SELECT account.id FROM user_account account JOIN person ON person.id=account.person_id JOIN totp_factor factor ON factor.user_id=account.id WHERE account.id=$1 AND account.person_id=$2 AND person.display_name=$3 AND account.email_canonical LIKE '%@example.invalid' AND account.status='ACTIVE' AND account.disabled_at IS NULL AND factor.verified_at IS NOT NULL",
        [approver.userId, approver.personId, approver.displayName],
      );
      if (!identity.rowCount)
        throw new Error(
          'Named approver is not an active MFA-enrolled synthetic identity',
        );
      for (const delegation of approver.delegations) {
        const assignmentId = randomUUID();
        const roleCode = authorityRoles[delegation.family];
        await database.query(
          'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
          [randomUUID(), roleCode],
        );
        const organization =
          delegation.scopeType === 'ORG_UNIT' ? delegation.scopeId : null;
        const offering =
          delegation.scopeType === 'OFFERING' ? delegation.scopeId : null;
        await database.query(
          'INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,clock_timestamp())',
          [
            assignmentId,
            approver.userId,
            roleCode,
            delegation.scopeType,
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
          'INSERT INTO governance_delegation(id,user_id,authority_assignment_id,family,scope_type,org_unit_id,offering_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [
            randomUUID(),
            approver.userId,
            assignmentId,
            delegation.family,
            delegation.scopeType,
            organization,
            offering,
          ],
        );
      }
      await database.query(
        'UPDATE user_account SET auth_version=auth_version+1 WHERE id=$1',
        [approver.userId],
      );
      await database.query(
        'UPDATE mfa_challenge SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [approver.userId],
      );
      await database.query(
        "INSERT INTO audit_event(id,action,actor_id,target_id,correlation_id,outcome) VALUES ($1,'governance.bootstrap.approver',NULL,$2,$3,'synthetic-only')",
        [randomUUID(), approver.userId, manifest.ceremonyId],
      );
    }
    const publicKeyPem = publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString();
    await database.query(
      'INSERT INTO governance_bootstrap(singleton,ceremony_id,operator_name,manifest,signature,signer_public_key,manifest_sha256,synthetic_only) VALUES (true,$1,$2,$3,$4,$5,$6,true)',
      [
        manifest.ceremonyId,
        manifest.operatorName,
        manifestBytes.toString('utf8'),
        signature.toString('base64'),
        publicKeyPem,
        createHash('sha256').update(manifestBytes).digest('hex'),
      ],
    );
    await database.query(
      "INSERT INTO audit_event(id,action,target_id,correlation_id,outcome) VALUES ($1,'governance.bootstrap.completed',$2,$2,'synthetic-only')",
      [randomUUID(), manifest.ceremonyId],
    );
    if (expires <= Date.now())
      throw new Error('Manifest expired during bootstrap');
    await database.query('COMMIT');
    return {
      ceremonyId: manifest.ceremonyId,
      approvers: manifest.approvers.length,
      syntheticOnly: true,
    };
  } catch (error) {
    await database.query('ROLLBACK');
    throw error;
  }
}
