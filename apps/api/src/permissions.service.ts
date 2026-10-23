import { randomUUID } from 'node:crypto';
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import { type AuthenticatedMfa } from './mfa.service';
import { isRoleActionAllowed } from './permission-catalog';

type Resource = { id: string; label: string; kind: string; version: number };
export type ResourceQuery = {
  kind: 'learning' | 'grade' | 'attempt';
  offeringId?: string;
  after?: string;
  limit: number;
};

@Injectable()
export class PermissionsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private async predicate(
    transaction: Prisma.TransactionClient,
    actor: AuthenticatedMfa,
    action: string,
    kind: string,
  ) {
    const roles = await transaction.$queryRaw<
      { code: string }[]
    >`SELECT code FROM role`;
    const eligible = roles
      .filter(({ code }) => isRoleActionAllowed(code, action))
      .map(({ code }) => code);
    if (!eligible.length) return Prisma.sql`false`;
    const marking = [
      'grade.draft',
      'grade.publish',
      'amendment.approve',
    ].includes(action);
    return Prisma.sql`EXISTS (
      SELECT 1 FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      JOIN permission_offering offering ON offering.id = resource.offering_id
      WHERE account.id = ${actor.userId}::uuid AND account.status = 'ACTIVE' AND account.disabled_at IS NULL
      AND account.auth_version = ${actor.authVersion}
      AND challenge.id = ${actor.challengeId}::uuid AND challenge.auth_version = account.auth_version
      AND challenge.revoked_at IS NULL AND factor.verified_at IS NOT NULL
      AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
      AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
      AND challenge.authenticated_until > statement_timestamp()
      AND role.code IN (${Prisma.join(eligible)})
      AND assignment.revoked_at IS NULL AND assignment.valid_from <= statement_timestamp()
      AND (assignment.valid_until IS NULL OR assignment.valid_until > statement_timestamp())
      AND permission.action = ${action} AND permission.resource_kind = ${kind}
      AND permission.revoked_at IS NULL AND permission.valid_from <= statement_timestamp()
      AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())
      AND (assignment.scope_type = 'UNIVERSITY'
        OR (assignment.scope_type = 'SELF' AND (resource.owner_person_id = account.person_id
          OR (role.code = 'student' AND resource.kind = 'learning')))
        OR (assignment.scope_type = 'OFFERING' AND assignment.offering_id = resource.offering_id)
        OR (assignment.scope_type = 'ORG_UNIT' AND (assignment.org_unit_id = offering.org_unit_id
          OR EXISTS (SELECT 1 FROM permission_organization_scope scope WHERE scope.grant_id = permission.id AND scope.org_unit_id = offering.org_unit_id))))
      AND (role.code <> 'student' OR ((resource.kind = 'attempt' OR resource.published) AND
        (resource.kind = 'learning' OR resource.owner_person_id = account.person_id)))
      AND (NOT (${marking}
        OR (${action === 'submission.download'} AND role.code <> 'student')
        OR (resource.kind = 'grade' AND NOT resource.published AND role.code <> 'student'))
        OR (resource.owner_person_id <> account.person_id AND NOT EXISTS (
        SELECT 1 FROM permission_relationship conflict WHERE conflict.person_id = account.person_id
        AND conflict.offering_id = resource.offering_id AND conflict.kind = 'ENROLLMENT'
        AND conflict.revoked_at IS NULL AND conflict.valid_from <= statement_timestamp()
        AND (conflict.valid_until IS NULL OR conflict.valid_until > statement_timestamp()))))
      AND EXISTS (SELECT 1 FROM permission_relationship relationship
        WHERE relationship.person_id = account.person_id AND relationship.offering_id = resource.offering_id
        AND relationship.revoked_at IS NULL AND relationship.valid_from <= statement_timestamp()
        AND (relationship.valid_until IS NULL OR relationship.valid_until > statement_timestamp())
        AND ((role.code = 'student' AND relationship.kind = 'ENROLLMENT')
          OR (role.code IN ('instructor', 'teaching_assistant', 'course_coordinator') AND relationship.kind = 'TEACHING')
          OR (role.code = 'content_officer' AND relationship.kind = 'CONTENT' AND resource.kind = 'learning')))
    )`;
  }

  async list(actor: AuthenticatedMfa, query: ResourceQuery) {
    return this.database.$transaction(
      async (transaction) => {
        const predicate = await this.predicate(
          transaction,
          actor,
          `${query.kind}.read`,
          query.kind,
        );
        const filter = Prisma.sql`resource.kind = ${query.kind} AND ${predicate}
        ${query.offeringId ? Prisma.sql`AND resource.offering_id = ${query.offeringId}::uuid` : Prisma.empty}`;
        const counts = await transaction.$queryRaw<{ total: number }[]>(
          Prisma.sql`SELECT count(*)::int AS total FROM permission_resource resource WHERE ${filter}`,
        );
        const items = await transaction.$queryRaw<
          Resource[]
        >(Prisma.sql`SELECT resource.id, resource.label, resource.kind, resource.version FROM permission_resource resource
        WHERE ${filter} ${query.after ? Prisma.sql`AND resource.id > ${query.after}::uuid` : Prisma.empty}
        ORDER BY resource.id LIMIT ${query.limit}`);
        return { items, total: counts[0]!.total };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async resource(actor: AuthenticatedMfa, id: string, download = false) {
    return this.database.$transaction(async (transaction) => {
      for (const kind of ['learning', 'grade', 'attempt']) {
        const predicate = await this.predicate(
          transaction,
          actor,
          download && kind === 'attempt'
            ? 'submission.download'
            : `${kind}.read`,
          kind,
        );
        const rows = await transaction.$queryRaw<
          Resource[]
        >(Prisma.sql`SELECT resource.id, resource.label, resource.kind, resource.version FROM permission_resource resource
          WHERE resource.id = ${id}::uuid AND resource.kind = ${kind} AND ${predicate}
          ${download ? Prisma.sql`AND resource.clean` : Prisma.empty}`);
        if (rows[0]) return rows[0];
      }
      return null;
    });
  }

  async draft(
    actor: AuthenticatedMfa,
    id: string,
    version: number,
    label: string,
  ) {
    const result = await this.database.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM user_account WHERE id = ${actor.userId}::uuid FOR SHARE`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(person_id::text, 0))::text FROM user_account WHERE id = ${actor.userId}::uuid`;
      await transaction.$queryRaw`SELECT id FROM permission_resource WHERE id = ${id}::uuid FOR UPDATE`;
      await transaction.$queryRaw`SELECT id FROM mfa_challenge WHERE id = ${actor.challengeId}::uuid FOR SHARE`;
      await transaction.$queryRaw`SELECT user_id FROM totp_factor WHERE user_id = ${actor.userId}::uuid FOR SHARE`;
      await transaction.$queryRaw`SELECT id FROM role_assignment WHERE user_id = ${actor.userId}::uuid FOR SHARE`;
      await transaction.$queryRaw`SELECT permission.id FROM permission_grant permission JOIN role_assignment assignment ON assignment.id = permission.assignment_id WHERE assignment.user_id = ${actor.userId}::uuid FOR SHARE OF permission`;
      const predicate = await this.predicate(
        transaction,
        actor,
        'grade.draft',
        'grade',
      );
      const rows = await transaction.$queryRaw<
        Resource[]
      >(Prisma.sql`UPDATE permission_resource resource SET label = ${label}, version = version + 1
        WHERE resource.id = ${id}::uuid AND resource.kind = 'grade' AND NOT resource.published
        AND resource.version = ${version} AND ${predicate} RETURNING id, label, kind, version`);
      await transaction.auditEvent.create({
        data: {
          action: 'permission.probe.draft',
          actorId: actor.userId,
          targetId: id,
          correlationId: randomUUID(),
          outcome: rows.length ? 'success' : 'denied',
        },
      });
      if (rows[0])
        await transaction.outboxEvent.create({
          data: {
            topic: 'permission.probe',
            dedupeKey: `permission:${id}:${rows[0].version}`,
            payload: { resourceId: id },
          },
        });
      return rows[0];
    });
    if (!result) throw new ForbiddenException();
    return result;
  }
}
