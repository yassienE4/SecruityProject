import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import { logger } from './logger';
import type { AuthenticatedMfa } from './mfa.service';
import {
  authorityRoles,
  privilegePermissionKind,
  privilegeRoles,
  type PrivilegeFamily,
  type PrivilegePayload,
} from './privilege-policy';
import { roleActions } from './permission-catalog';

type Transaction = Prisma.TransactionClient;
type Delegation = {
  id: string;
  family: PrivilegeFamily;
  scopeType: string;
  scopeId: string;
  canRequest: boolean;
  canApprove: boolean;
};
type Actor = { userId: string; personId: string; delegations: Delegation[] };
type PrivilegeRequest = PrivilegePayload & {
  id: string;
  requesterUserId: string;
  version: number;
  status: string;
  assignmentId: string | null;
};
const requestColumns = Prisma.sql`id, requester_user_id AS "requesterUserId", target_user_id AS "targetUserId",
  role_code AS "roleCode", scope_type AS "scopeType", COALESCE(org_unit_id,offering_id)::text AS "scopeId",
  expires_at AS "expiresAt", policy_version AS "policyVersion", version, status, assignment_id AS "assignmentId"`;

/**
 * Hard ceiling for the offering scope picker. Unlike the organisation list -
 * which is gated by one boolean and therefore cheap to return whole - offerings
 * fan out per delegation, so the query keeps a bound. 5000 is far beyond a
 * realistic catalogue for one approver, and hitting it logs a warning instead
 * of silently omitting options; the write path still re-checks eligibility, so
 * the ceiling can never widen authority.
 */
const offeringScopeCeiling = 5000;

@Injectable()
export class PrivilegesService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private transaction<Result>(
    operation: (transaction: Transaction) => Promise<Result>,
  ) {
    return this.database.$transaction(
      async (transaction) => {
        await transaction.$queryRaw`SELECT governance_lock()::text`;
        return operation(transaction);
      },
      { timeout: 10000 },
    );
  }

  private async actor(
    transaction: Transaction,
    session: AuthenticatedMfa,
    sensitive: boolean,
  ): Promise<Actor> {
    const accounts = await transaction.$queryRaw<{ personId: string }[]>`
      SELECT account.person_id AS "personId" FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id=account.id JOIN totp_factor factor ON factor.user_id=account.id
      WHERE account.id=${session.userId}::uuid AND account.status='ACTIVE' AND account.disabled_at IS NULL
      AND account.auth_version=${session.authVersion} AND challenge.id=${session.challengeId}::uuid
      AND challenge.auth_version=account.auth_version AND challenge.revoked_at IS NULL AND factor.verified_at IS NOT NULL
      AND challenge.authenticated_until > clock_timestamp()
      AND challenge.consumed_at > clock_timestamp()-interval '12 hours'
      AND challenge.last_activity_at > clock_timestamp()-interval '30 minutes'
      AND (NOT ${sensitive} OR challenge.consumed_at > clock_timestamp()-interval '5 minutes')`;
    if (!accounts[0]) throw new ForbiddenException();
    const delegations = await transaction.$queryRaw<Delegation[]>`
      SELECT delegation.id, delegation.family, delegation.scope_type AS "scopeType",
        COALESCE(delegation.org_unit_id,delegation.offering_id)::text AS "scopeId",
        (delegation.can_request AND EXISTS (SELECT 1 FROM permission_grant permission WHERE permission.assignment_id=assignment.id
          AND permission.action='grant.request' AND permission.resource_kind='governance' AND permission.revoked_at IS NULL
          AND permission.valid_from<=clock_timestamp() AND (permission.valid_until IS NULL OR permission.valid_until>clock_timestamp()))) AS "canRequest",
        (delegation.can_approve AND EXISTS (SELECT 1 FROM permission_grant permission WHERE permission.assignment_id=assignment.id
          AND permission.action='grant.approve' AND permission.resource_kind='governance' AND permission.revoked_at IS NULL
          AND permission.valid_from<=clock_timestamp() AND (permission.valid_until IS NULL OR permission.valid_until>clock_timestamp()))) AS "canApprove"
      FROM governance_delegation delegation JOIN role_assignment assignment ON assignment.id=delegation.authority_assignment_id
      JOIN role ON role.id=assignment.role_id
      WHERE delegation.user_id=${session.userId}::uuid AND assignment.user_id=delegation.user_id
      AND role.code=CASE delegation.family WHEN 'ACADEMIC' THEN ${authorityRoles.ACADEMIC}
        WHEN 'SECURITY' THEN ${authorityRoles.SECURITY} ELSE ${authorityRoles.PLATFORM} END
      AND delegation.revoked_at IS NULL AND delegation.valid_from <= clock_timestamp()
      AND (delegation.valid_until IS NULL OR delegation.valid_until > clock_timestamp())
      AND assignment.revoked_at IS NULL AND assignment.valid_from <= clock_timestamp()
      AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp())
      AND (assignment.scope_type='UNIVERSITY' OR (assignment.scope_type=delegation.scope_type
        AND assignment.org_unit_id IS NOT DISTINCT FROM delegation.org_unit_id
        AND assignment.offering_id IS NOT DISTINCT FROM delegation.offering_id)
        OR (assignment.scope_type='ORG_UNIT' AND delegation.scope_type='OFFERING' AND EXISTS
          (SELECT 1 FROM permission_offering WHERE id=delegation.offering_id AND org_unit_id=assignment.org_unit_id)))`;
    const effective = delegations.filter(
      (delegation) => delegation.canRequest || delegation.canApprove,
    );
    if (!effective.length) throw new ForbiddenException();
    return {
      userId: session.userId,
      personId: accounts[0].personId,
      delegations: effective,
    };
  }

  private async eligible(
    transaction: Transaction,
    actor: Actor,
    payload: PrivilegePayload,
    approve: boolean,
  ) {
    const offering =
      payload.scopeType === 'OFFERING'
        ? await transaction.$queryRaw<{ org_unit_id: string }[]>`
      SELECT org_unit_id FROM permission_offering WHERE id=${payload.scopeId}::uuid`
        : [];
    const scopeExists =
      payload.scopeType === 'UNIVERSITY' ||
      (payload.scopeType === 'OFFERING'
        ? offering.length > 0
        : (
            (await transaction.$queryRaw`SELECT id FROM permission_organization WHERE id=${payload.scopeId}::uuid`) as unknown[]
          ).length > 0);
    if (!scopeExists) throw new ForbiddenException();
    const allowed = actor.delegations.some(
      (delegation) =>
        delegation.family === privilegeRoles[payload.roleCode] &&
        (approve ? delegation.canApprove : delegation.canRequest) &&
        (delegation.scopeType === 'UNIVERSITY' ||
          (delegation.scopeType === payload.scopeType &&
            delegation.scopeId === payload.scopeId) ||
          (delegation.scopeType === 'ORG_UNIT' &&
            offering[0]?.org_unit_id === delegation.scopeId)),
    );
    if (!allowed) throw new ForbiddenException();
    const conflicts = await transaction.$queryRaw<{ id: string }[]>`
      SELECT relationship.id FROM permission_relationship relationship JOIN permission_offering offering ON offering.id=relationship.offering_id
      WHERE relationship.person_id=${actor.personId}::uuid AND relationship.kind='ENROLLMENT'
      AND relationship.revoked_at IS NULL AND relationship.valid_from <= clock_timestamp()
      AND (relationship.valid_until IS NULL OR relationship.valid_until > clock_timestamp())
      AND (${payload.scopeType === 'UNIVERSITY'}
        OR (${payload.scopeType === 'ORG_UNIT'} AND offering.org_unit_id=${payload.scopeId || null}::uuid)
        OR (${payload.scopeType === 'OFFERING'} AND offering.id=${payload.scopeId || null}::uuid))`;
    if (conflicts.length) throw new ForbiddenException();
  }

  private async policy(transaction: Transaction, expected?: number) {
    const rows = await transaction.$queryRaw<
      { version: number }[]
    >`SELECT version FROM governance_policy WHERE singleton`;
    if (!rows[0] || (expected !== undefined && rows[0].version !== expected))
      throw new ConflictException();
    return rows[0].version;
  }

  private async audit(
    transaction: Transaction,
    action: string,
    actorId: string,
    targetId: string,
  ) {
    await transaction.auditEvent.create({
      data: {
        action,
        actorId,
        targetId,
        correlationId: randomUUID(),
        outcome: 'success',
      },
    });
  }

  async context(session: AuthenticatedMfa) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session, false);
      const scopes = actor.delegations.map((delegation) => ({
        scopeType: delegation.scopeType,
        scopeId: delegation.scopeId ?? '',
        label: `${delegation.scopeType} ${delegation.scopeId ?? ''}`,
      }));
      // These two queries build the scope PICKER, not the authority check: the
      // write path re-validates the chosen scope in `eligible()`, so truncation
      // can never grant anything. It can, however, silently hide a legitimate
      // scope, which is what the old `ORDER BY id LIMIT 100` did to a
      // university-scoped approver once the institution passed a hundred
      // organisation units. Order deterministically and do not cut the
      // organisation list at all - it is already gated by the boolean below,
      // which is true only when the acting user holds a UNIVERSITY delegation.
      const organizations = await transaction.$queryRaw<
        { scopeType: string; scopeId: string; label: string }[]
      >`SELECT 'ORG_UNIT' AS "scopeType", id::text AS "scopeId", label FROM permission_organization
        WHERE ${actor.delegations.some((delegation) => delegation.scopeType === 'UNIVERSITY')}
        ORDER BY label, id`;
      // Offerings stay bounded, but the bound is explicit, deterministic, and
      // reported when reached rather than silently dropping rows. 5000 distinct
      // offerings reachable from one person's delegations is far beyond a
      // realistic catalogue; the extra row is fetched only to detect the
      // overflow, and a warning is logged so an operator sees the ceiling
      // instead of a picker that quietly lost options.
      const offerings = await transaction.$queryRaw<
        { scopeType: string; scopeId: string; label: string }[]
      >`
        SELECT 'OFFERING' AS "scopeType", offering.id::text AS "scopeId", 'Offering '||offering.id::text AS label FROM permission_offering offering
        WHERE EXISTS (SELECT 1 FROM governance_delegation delegation WHERE delegation.user_id=${actor.userId}::uuid
          AND delegation.id IN (${Prisma.join(actor.delegations.map((delegation) => delegation.id))})
          AND (delegation.scope_type='UNIVERSITY' OR delegation.org_unit_id=offering.org_unit_id))
        ORDER BY offering.id LIMIT ${offeringScopeCeiling + 1}`;
      if (offerings.length > offeringScopeCeiling) {
        logger.warn({
          event: 'privileges.scope-picker.truncated',
          scopeType: 'OFFERING',
          ceiling: offeringScopeCeiling,
        });
        offerings.length = offeringScopeCeiling;
      }
      return {
        policyVersion: await this.policy(transaction),
        syntheticOnly: true,
        roles: Object.entries(privilegeRoles)
          .filter(([, family]) =>
            actor.delegations.some(
              (delegation) => delegation.family === family,
            ),
          )
          .map(([code, family]) => ({ code, family })),
        scopes: [
          ...new Map(
            [...scopes, ...organizations, ...offerings].map((scope) => [
              `${scope.scopeType}:${scope.scopeId}`,
              scope,
            ]),
          ).values(),
        ],
        accounts: [],
      };
    });
  }

  async list(session: AuthenticatedMfa) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session, false);
      const scopes = actor.delegations.map((delegation) => {
        const roles = Object.entries(privilegeRoles)
          .filter(([, family]) => family === delegation.family)
          .map(([code]) => code);
        return Prisma.sql`(role_code IN (${Prisma.join(roles)}) AND (${delegation.scopeType === 'UNIVERSITY'}
          OR (scope_type=${delegation.scopeType}::"ScopeType" AND COALESCE(org_unit_id,offering_id)=${delegation.scopeId || null}::uuid)
          OR (${delegation.scopeType === 'ORG_UNIT'} AND scope_type='OFFERING' AND EXISTS
            (SELECT 1 FROM permission_offering WHERE id=offering_id AND org_unit_id=${delegation.scopeId || null}::uuid))))`;
      });
      const items = await transaction.$queryRaw<
        PrivilegeRequest[]
      >`SELECT ${requestColumns} FROM privilege_request request
        WHERE (${Prisma.join(scopes, ' OR ')}) AND NOT EXISTS (
          SELECT 1 FROM permission_relationship relationship JOIN permission_offering offering ON offering.id=relationship.offering_id
          WHERE relationship.person_id=${actor.personId}::uuid AND relationship.kind='ENROLLMENT'
          AND relationship.revoked_at IS NULL AND relationship.valid_from<=clock_timestamp()
          AND (relationship.valid_until IS NULL OR relationship.valid_until>clock_timestamp())
          AND (request.scope_type='UNIVERSITY' OR request.org_unit_id=offering.org_unit_id OR request.offering_id=offering.id))
        ORDER BY created_at DESC LIMIT 200`;
      return {
        items: items.map((item) => ({ ...item, scopeId: item.scopeId ?? '' })),
      };
    });
  }

  async request(session: AuthenticatedMfa, payload: PrivilegePayload) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session, true);
      await this.policy(transaction, payload.policyVersion);
      await this.eligible(transaction, actor, payload, false);
      const targets = await transaction.$queryRaw<
        { personId: string }[]
      >`SELECT person_id AS "personId" FROM user_account
        WHERE id=${payload.targetUserId}::uuid AND status='ACTIVE' AND disabled_at IS NULL`;
      if (!targets[0] || targets[0].personId === actor.personId)
        throw new ForbiddenException();
      const expiry = await transaction.$queryRaw<
        { valid: boolean }[]
      >`SELECT ${payload.expiresAt}::timestamptz > clock_timestamp()
        AND ${payload.expiresAt}::timestamptz <= clock_timestamp()+interval '24 hours' AS valid`;
      if (!expiry[0]?.valid) throw new BadRequestException();
      await transaction.$executeRaw`INSERT INTO role(id,code) VALUES (${randomUUID()}::uuid,${payload.roleCode}) ON CONFLICT(code) DO NOTHING`;
      const id = randomUUID();
      await transaction.$executeRaw`INSERT INTO privilege_request(id,requester_user_id,target_user_id,role_code,scope_type,org_unit_id,offering_id,expires_at,policy_version)
        VALUES (${id}::uuid,${actor.userId}::uuid,${payload.targetUserId}::uuid,${payload.roleCode},${payload.scopeType}::"ScopeType",
        ${payload.scopeType === 'ORG_UNIT' ? payload.scopeId : null}::uuid,${payload.scopeType === 'OFFERING' ? payload.scopeId : null}::uuid,${payload.expiresAt}::timestamptz,${payload.policyVersion})`;
      await this.audit(transaction, 'privilege.requested', actor.userId, id);
      await this.eligible(
        transaction,
        await this.actor(transaction, session, true),
        payload,
        false,
      );
      const remaining = await transaction.$queryRaw<
        { valid: boolean }[]
      >`SELECT expires_at>clock_timestamp() AS valid FROM privilege_request WHERE id=${id}::uuid`;
      if (!remaining[0]?.valid) throw new ConflictException();
      return (
        await transaction.$queryRaw<
          PrivilegeRequest[]
        >`SELECT ${requestColumns} FROM privilege_request WHERE id=${id}::uuid`
      )[0];
    });
  }

  async decide(
    session: AuthenticatedMfa,
    id: string,
    input: {
      decision: 'APPROVE' | 'DENY';
      expectedVersion: number;
      policyVersion: number;
    },
  ) {
    return this.transaction(async (transaction) => {
      const approver = await this.actor(transaction, session, true);
      const requests = await transaction.$queryRaw<
        PrivilegeRequest[]
      >`SELECT ${requestColumns} FROM privilege_request WHERE id=${id}::uuid`;
      const request = requests[0];
      if (!request) throw new ForbiddenException();
      const payload = { ...request, scopeId: request.scopeId ?? '' };
      await this.eligible(transaction, approver, payload, true);
      if (
        request.status !== 'PENDING' ||
        request.version !== input.expectedVersion ||
        request.policyVersion !== input.policyVersion
      )
        throw new ConflictException();
      await this.policy(transaction, input.policyVersion);
      const accounts = await transaction.$queryRaw<
        { id: string; person_id: string }[]
      >`SELECT id,person_id FROM user_account
        WHERE id IN (${request.requesterUserId}::uuid,${request.targetUserId}::uuid) AND status='ACTIVE' AND disabled_at IS NULL`;
      const requesterAccount = accounts.find(
        (account) => account.id === request.requesterUserId,
      );
      const targetAccount = accounts.find(
        (account) => account.id === request.targetUserId,
      );
      if (
        !requesterAccount ||
        !targetAccount ||
        requesterAccount.person_id === targetAccount.person_id ||
        approver.personId === requesterAccount.person_id ||
        approver.personId === targetAccount.person_id
      )
        throw new ForbiddenException();
      const requesterDelegation = await transaction.$queryRaw<
        { challengeId: string; authVersion: number }[]
      >`
        SELECT challenge.id AS "challengeId", account.auth_version AS "authVersion" FROM user_account account
        JOIN mfa_challenge challenge ON challenge.user_id=account.id
        WHERE account.id=${request.requesterUserId}::uuid AND challenge.auth_version=account.auth_version AND challenge.revoked_at IS NULL
        AND challenge.authenticated_until>clock_timestamp() AND challenge.last_activity_at>clock_timestamp()-interval '30 minutes'
        ORDER BY challenge.consumed_at DESC LIMIT 1`;
      if (!requesterDelegation[0]) throw new ForbiddenException();
      const requester = await this.actor(
        transaction,
        {
          userId: request.requesterUserId,
          ...requesterDelegation[0],
          until: 0,
        },
        true,
      );
      await this.eligible(transaction, requester, payload, false);
      const assignmentId = input.decision === 'APPROVE' ? randomUUID() : null;
      if (assignmentId) {
        const existing = await transaction.$queryRaw<
          { id: string; expired: boolean }[]
        >`SELECT id, valid_until<=clock_timestamp() AS expired FROM role_assignment WHERE user_id=${request.targetUserId}::uuid
          AND role_id=(SELECT id FROM role WHERE code=${request.roleCode}) AND scope_type=${request.scopeType}::"ScopeType"
          AND org_unit_id IS NOT DISTINCT FROM ${request.scopeType === 'ORG_UNIT' ? request.scopeId : null}::uuid
          AND offering_id IS NOT DISTINCT FROM ${request.scopeType === 'OFFERING' ? request.scopeId : null}::uuid AND revoked_at IS NULL`;
        for (const previous of existing) {
          const permissions = await transaction.$queryRaw<
            { action: string; resourceKind: string }[]
          >`SELECT action,resource_kind AS "resourceKind" FROM permission_grant
            WHERE assignment_id=${previous.id}::uuid AND revoked_at IS NULL AND valid_from<=clock_timestamp()
            AND (valid_until IS NULL OR valid_until>clock_timestamp())`;
          if (
            !previous.expired &&
            roleActions[request.roleCode].every((action) =>
              permissions.some(
                (permission) =>
                  permission.action === action &&
                  permission.resourceKind === privilegePermissionKind(action),
              ),
            )
          )
            throw new ConflictException();
          await transaction.$executeRaw`UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE id=${previous.id}::uuid`;
          await transaction.$executeRaw`UPDATE permission_grant SET revoked_at=clock_timestamp() WHERE assignment_id=${previous.id}::uuid AND revoked_at IS NULL`;
          await this.audit(
            transaction,
            'privilege.superseded',
            approver.userId,
            previous.id,
          );
        }
        await transaction.$executeRaw`INSERT INTO role_assignment(id,user_id,role_id,scope_type,org_unit_id,offering_id,valid_from)
          VALUES (${assignmentId}::uuid,${request.targetUserId}::uuid,(SELECT id FROM role WHERE code=${request.roleCode}),${request.scopeType}::"ScopeType",
          ${request.scopeType === 'ORG_UNIT' ? request.scopeId : null}::uuid,${request.scopeType === 'OFFERING' ? request.scopeId : null}::uuid,clock_timestamp())`;
        for (const action of roleActions[request.roleCode]) {
          await transaction.$executeRaw`INSERT INTO permission_grant(id,assignment_id,action,resource_kind)
            VALUES (${randomUUID()}::uuid,${assignmentId}::uuid,${action},${privilegePermissionKind(action)})`;
        }
        await transaction.$executeRaw`UPDATE user_account SET auth_version=auth_version+1 WHERE id=${request.targetUserId}::uuid`;
        await transaction.$executeRaw`UPDATE mfa_challenge SET revoked_at=clock_timestamp() WHERE user_id=${request.targetUserId}::uuid AND revoked_at IS NULL`;
        await this.audit(
          transaction,
          'privilege.granted',
          approver.userId,
          assignmentId,
        );
      }
      await transaction.$executeRaw`UPDATE privilege_request SET status=${input.decision === 'APPROVE' ? 'APPROVED' : 'DENIED'},version=version+1,
        decided_by=${approver.userId}::uuid,decided_at=clock_timestamp(),assignment_id=${assignmentId}::uuid WHERE id=${id}::uuid`;
      await this.audit(
        transaction,
        input.decision === 'APPROVE'
          ? 'privilege.approved'
          : 'privilege.denied',
        approver.userId,
        id,
      );
      const validity = await transaction.$queryRaw<
        { valid: boolean }[]
      >`SELECT expires_at>clock_timestamp() AS valid FROM privilege_request WHERE id=${id}::uuid`;
      if (!validity[0]?.valid) throw new ConflictException();
      await this.eligible(
        transaction,
        await this.actor(
          transaction,
          {
            userId: request.requesterUserId,
            ...requesterDelegation[0],
            until: 0,
          },
          true,
        ),
        payload,
        false,
      );
      await this.eligible(
        transaction,
        await this.actor(transaction, session, true),
        payload,
        true,
      );
      return (
        await transaction.$queryRaw<
          PrivilegeRequest[]
        >`SELECT ${requestColumns} FROM privilege_request WHERE id=${id}::uuid`
      )[0];
    });
  }
}
