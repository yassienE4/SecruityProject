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
import type { AuthenticatedMfa } from './mfa.service';
import { isRoleActionAllowed } from './permission-catalog';
import {
  offeringMutationAllowed,
  offeringTransitionAllowed,
  termTransitionAllowed,
} from './catalog-policy';

type Transaction = Prisma.TransactionClient;
type Actor = { userId: string; personId: string };
type OrganizationRow = {
  id: string;
  parentId: string | null;
  kind: string;
  code: string;
  name: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};
type TermRow = {
  id: string;
  code: string;
  name: string;
  startsAt: Date;
  endsAt: Date;
  timeZone: string;
  status: string;
  version: number;
};
type CourseRow = {
  id: string;
  departmentId: string;
  code: string;
  title: string;
  description: string;
  active: boolean;
  version: number;
};
type OfferingRow = {
  id: string;
  courseId: string;
  termId: string;
  orgUnitId: string;
  sectionCode: string;
  status: string;
  version: number;
  archivedAt: Date | null;
};

export type OrganizationInput = {
  parentId?: string;
  kind: 'UNIVERSITY' | 'FACULTY' | 'DEPARTMENT';
  code: string;
  name: string;
};
export type OrganizationUpdate = {
  name?: string;
  parentId?: string | null;
  expectedVersion: number;
};
export type TermInput = {
  code: string;
  name: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
};
export type TermUpdate = {
  name?: string;
  startsAt?: string;
  endsAt?: string;
  status?: 'PLANNED' | 'ACTIVE' | 'CLOSED';
  expectedVersion: number;
};
export type CourseInput = {
  departmentId: string;
  code: string;
  title: string;
  description?: string;
};
export type CourseUpdate = {
  departmentId?: string;
  title?: string;
  description?: string;
  active?: boolean;
  expectedVersion: number;
};
export type OfferingInput = {
  courseId: string;
  termId: string;
  sectionCode: string;
};
export type OfferingUpdate = { sectionCode?: string; expectedVersion: number };
export type OfferingLifecycle = {
  to: 'DRAFT' | 'OPEN' | 'CLOSED' | 'ARCHIVED';
  expectedVersion: number;
};

/**
 * Catalog administration actions use the `catalog` resource kind. Eligibility
 * comes from the reviewed role/action catalog; a persisted grant alone never
 * authorizes a request.
 */
const CATALOG_KIND = 'catalog';
const candidateRoles = [
  'registrar',
  'academic_manager',
  'instructor',
  'teaching_assistant',
  'course_coordinator',
  'content_officer',
  'student',
  'student_support',
  'platform_administrator',
  'security_officer',
  'auditor',
  'designated_authority',
] as const;

function rolesFor(action: string) {
  return candidateRoles.filter((role) => isRoleActionAllowed(role, action));
}

type SessionActor = Actor & { authVersion: number; challengeId: string };

/**
 * Which persisted scopes satisfy a request. Every branch is an explicit
 * identifier. University-wide records (the root organization, academic terms)
 * carry no owning organization, so only a UNIVERSITY-scoped assignment
 * qualifies; the movable hierarchy is never walked to infer authority.
 */
type Scope = { organization?: Prisma.Sql; offering?: Prisma.Sql };

/**
 * The session and grant conditions shared by every catalog authorization check.
 * It mirrors PermissionsService.predicate: active account, current
 * authentication version, durable verified MFA state, an exact grant for the
 * action and resource kind, and a currently valid assignment/grant window.
 */
function authority(
  actor: SessionActor,
  action: string,
  eligibleRoles: readonly string[],
) {
  return Prisma.sql`account.id = ${actor.userId}::uuid AND account.status = 'ACTIVE' AND account.disabled_at IS NULL
    AND account.auth_version = ${actor.authVersion}
    AND challenge.id = ${actor.challengeId}::uuid AND challenge.auth_version = account.auth_version
    AND challenge.revoked_at IS NULL AND factor.verified_at IS NOT NULL
    AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
    AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
    AND challenge.authenticated_until > statement_timestamp()
    AND role.code IN (${Prisma.join(eligibleRoles)})
    AND assignment.revoked_at IS NULL AND assignment.valid_from <= statement_timestamp()
    AND (assignment.valid_until IS NULL OR assignment.valid_until > statement_timestamp())
    AND permission.action = ${action} AND permission.resource_kind = ${CATALOG_KIND}
    AND permission.revoked_at IS NULL AND permission.valid_from <= statement_timestamp()
    AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())`;
}

function predicate(
  actor: SessionActor,
  action: string,
  eligibleRoles: readonly string[],
  scope: Scope,
) {
  if (!eligibleRoles.length) return Prisma.sql`false`;
  const branches: Prisma.Sql[] = [
    Prisma.sql`assignment.scope_type = 'UNIVERSITY'`,
  ];
  if (scope.organization)
    branches.push(
      Prisma.sql`(assignment.scope_type = 'ORG_UNIT' AND (
        assignment.org_unit_id = (${scope.organization})
        OR EXISTS (SELECT 1 FROM permission_organization_scope organization_scope
          WHERE organization_scope.grant_id = permission.id
          AND organization_scope.org_unit_id = (${scope.organization}))))`,
    );
  if (scope.offering)
    branches.push(
      Prisma.sql`(assignment.scope_type = 'OFFERING' AND assignment.offering_id = (${scope.offering}))`,
    );
  return Prisma.sql`EXISTS (
    SELECT 1 FROM user_account account
    JOIN mfa_challenge challenge ON challenge.user_id = account.id
    JOIN totp_factor factor ON factor.user_id = account.id
    JOIN role_assignment assignment ON assignment.user_id = account.id
    JOIN role ON role.id = assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = assignment.id
    WHERE ${authority(actor, action, eligibleRoles)}
    AND (${Prisma.join(branches, ' OR ')})
  )`;
}

function constraintMessage(error: unknown) {
  if (typeof error !== 'object' || error === null) return '';
  if (
    'meta' in error &&
    typeof error.meta === 'object' &&
    error.meta !== null
  ) {
    const meta = error.meta as { message?: unknown; code?: unknown };
    if (typeof meta.message === 'string') return meta.message;
  }
  return 'message' in error && typeof error.message === 'string'
    ? error.message
    : '';
}

@Injectable()
export class CatalogService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private transaction<Result>(
    operation: (transaction: Transaction) => Promise<Result>,
  ) {
    return this.database.$transaction(operation, {
      isolationLevel: 'ReadCommitted',
      timeout: 10000,
    });
  }

  /**
   * Resolves the acting session once. Missing, expired, revoked or non-MFA
   * sessions deny before any resource is touched.
   */
  private async actor(
    transaction: Transaction,
    session: AuthenticatedMfa,
  ): Promise<Actor> {
    const rows = await transaction.$queryRaw<{ personId: string }[]>`
      SELECT account.person_id AS "personId" FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      WHERE account.id = ${session.userId}::uuid AND account.status = 'ACTIVE'
      AND account.disabled_at IS NULL AND account.auth_version = ${session.authVersion}
      AND challenge.id = ${session.challengeId}::uuid
      AND challenge.auth_version = account.auth_version AND challenge.revoked_at IS NULL
      AND factor.verified_at IS NOT NULL
      AND challenge.consumed_at > clock_timestamp() - interval '12 hours'
      AND challenge.last_activity_at > clock_timestamp() - interval '30 minutes'
      AND challenge.authenticated_until > clock_timestamp()`;
    if (!rows[0]) throw new ForbiddenException();
    return { userId: session.userId, personId: rows[0].personId };
  }

  private sessionActor(session: AuthenticatedMfa): SessionActor {
    return {
      userId: session.userId,
      personId: session.userId,
      authVersion: session.authVersion,
      challengeId: session.challengeId,
    };
  }

  /**
   * Evaluates one reviewed action against one explicit scope. Callers pass the
   * exact resource identifier; nothing here walks the movable hierarchy.
   */
  private async allowed(
    transaction: Transaction,
    session: AuthenticatedMfa,
    action: string,
    scope: Scope = {},
  ) {
    const eligible = rolesFor(action);
    if (!eligible.length) return false;
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT (${predicate(this.sessionActor(session), action, eligible, scope)}) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  /**
   * True when the actor holds one of the reviewed read actions with any scope
   * that could apply to catalog records. Used only to decide whether an
   * (possibly empty) listing is an allowed result or a denial; each visible row
   * is still authorized individually.
   */
  private async anyGrant(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actions: readonly string[],
  ) {
    const arms = actions
      .filter((action) => rolesFor(action).length)
      .map(
        (action) => Prisma.sql`EXISTS (
          SELECT 1 FROM user_account account
          JOIN mfa_challenge challenge ON challenge.user_id = account.id
          JOIN totp_factor factor ON factor.user_id = account.id
          JOIN role_assignment assignment ON assignment.user_id = account.id
          JOIN role ON role.id = assignment.role_id
          JOIN permission_grant permission ON permission.assignment_id = assignment.id
          WHERE ${authority(this.sessionActor(session), action, rolesFor(action))}
          AND assignment.scope_type IN ('UNIVERSITY', 'ORG_UNIT', 'OFFERING'))`,
      );
    if (!arms.length) return false;
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT (${Prisma.join(arms, ' OR ')}) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  /**
   * The organization identifiers an actor may *read*: the explicitly granted
   * units plus their stored descendants. Descendant resolution is a server-side
   * interpretation of approved scope for visibility only — every mutation is
   * still checked against the exact identifier.
   */
  private async readableOrganizations(
    transaction: Transaction,
    session: AuthenticatedMfa,
  ) {
    const actor = this.sessionActor(session);
    const arms = ['organization.read', 'catalog.read']
      .filter((action) => rolesFor(action).length)
      .map(
        (action) => Prisma.sql`SELECT unit.id FROM org_unit unit
          WHERE ${predicate(actor, action, rolesFor(action), {
            organization: Prisma.sql`unit.id`,
          })}`,
      );
    if (!arms.length) return [];
    const rows = await transaction.$queryRaw<{ id: string }[]>(Prisma.sql`
      WITH RECURSIVE readable(id) AS (
        ${Prisma.join(arms, ' UNION ')}
        UNION
        SELECT child.id FROM org_unit child JOIN readable parent ON child.parent_id = parent.id
      )
      SELECT id FROM readable`);
    return rows.map((row) => row.id);
  }

  /**
   * Denials are recorded outside the refused transaction so the attempt survives
   * the rollback. Safe identifiers only; no input payload is copied.
   */
  private async deny(
    action: string,
    actorId?: string,
    targetId?: string,
  ): Promise<never> {
    await this.database.auditEvent.create({
      data: {
        action,
        actorId: actorId ?? null,
        targetId: targetId ?? null,
        correlationId: randomUUID(),
        outcome: 'denied',
      },
    });
    throw new ForbiddenException();
  }

  private async success(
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

  async list(session: AuthenticatedMfa) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const termRead = rolesFor('term.read');
      const offeringRead = rolesFor('offering.read');
      if (
        !(await this.anyGrant(transaction, session, [
          'organization.read',
          'catalog.read',
        ]))
      )
        await this.deny('catalog.read.denied', actor.userId);
      const readable = await this.readableOrganizations(transaction, session);
      const organizations = readable.length
        ? await transaction.$queryRaw<
            OrganizationRow[]
          >(Prisma.sql`SELECT resource.id, resource.parent_id AS "parentId", resource.kind,
              resource.code, resource.name, resource.version,
              resource.created_at AS "createdAt", resource.updated_at AS "updatedAt"
            FROM org_unit resource
            WHERE resource.id = ANY (ARRAY[${Prisma.join(readable)}]::uuid[])
            ORDER BY resource.code LIMIT 200`)
        : [];
      const offeringPredicate = predicate(
        this.sessionActor(session),
        'offering.read',
        offeringRead,
        {
          organization: Prisma.sql`offering.org_unit_id`,
          offering: Prisma.sql`offering.permission_offering_id`,
        },
      );
      const offerings = await transaction.$queryRaw<
        (OfferingRow & {
          courseCode: string;
          courseTitle: string;
          termCode: string;
          termName: string;
          timeZone: string;
          startsAt: Date;
          endsAt: Date;
        })[]
      >(Prisma.sql`SELECT offering.id, offering.course_id AS "courseId",
          offering.term_id AS "termId", offering.org_unit_id AS "orgUnitId",
          offering.section_code AS "sectionCode", offering.status, offering.version,
          offering.archived_at AS "archivedAt", course.code AS "courseCode",
          course.title AS "courseTitle", term.code AS "termCode", term.name AS "termName",
          term.time_zone AS "timeZone", term.starts_at AS "startsAt", term.ends_at AS "endsAt"
        FROM offering JOIN course ON course.id = offering.course_id
        JOIN academic_term term ON term.id = offering.term_id
        WHERE ${offeringPredicate}
        ORDER BY term.starts_at DESC, course.code, offering.section_code LIMIT 200`);
      const termPredicate = predicate(
        this.sessionActor(session),
        'term.read',
        termRead,
        {},
      );
      const terms = await transaction.$queryRaw<
        TermRow[]
      >(Prisma.sql`SELECT id, code, name, starts_at AS "startsAt", ends_at AS "endsAt",
          time_zone AS "timeZone", status, version FROM academic_term
        WHERE ${termPredicate}
        ORDER BY starts_at DESC LIMIT 200`);
      const departmentIds = organizations
        .filter((organization) => organization.kind === 'DEPARTMENT')
        .map((organization) => organization.id);
      const courses = departmentIds.length
        ? await transaction.$queryRaw<
            CourseRow[]
          >(Prisma.sql`SELECT id, department_id AS "departmentId", code, title, description,
              active, version FROM course
            WHERE department_id = ANY (ARRAY[${Prisma.join(departmentIds)}]::uuid[])
            ORDER BY code LIMIT 200`)
        : [];
      return {
        syntheticOnly: true,
        organizations,
        terms,
        courses,
        offerings,
      };
    });
  }

  private async organization(transaction: Transaction, id: string) {
    return (
      await transaction.$queryRaw<OrganizationRow[]>`
        SELECT id, parent_id AS "parentId", kind, code, name, version,
          created_at AS "createdAt", updated_at AS "updatedAt"
        FROM org_unit WHERE id = ${id}::uuid`
    )[0];
  }

  async createOrganization(
    session: AuthenticatedMfa,
    input: OrganizationInput,
  ) {
    const root = await this.database.$queryRaw<{ id: string }[]>`
      SELECT id FROM org_unit WHERE kind = 'UNIVERSITY'`;
    if (input.kind === 'UNIVERSITY' && root[0])
      throw new BadRequestException(
        'The single university root already exists',
      );
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      if (!input.parentId) {
        // The root is the only node without a parent; it is a reviewed bootstrap
        // action rather than something inferred from a movable scope.
        if (!(await this.allowed(transaction, session, 'organization.create')))
          await this.deny('organization.created.denied', actor.userId);
      } else {
        const parent = await transaction.$queryRaw<
          { id: string; kind: string }[]
        >`SELECT id, kind FROM org_unit WHERE id = ${input.parentId}::uuid FOR SHARE`;
        if (!parent[0])
          throw new BadRequestException('Unknown parent organization');
        // A new node inherits nothing, so authority is checked against the exact
        // parent it is attached to — never the whole subtree of a scope.
        if (
          !(await this.allowed(transaction, session, 'organization.create', {
            organization: Prisma.sql`${parent[0].id}::uuid`,
          }))
        )
          await this.deny('organization.created.denied', actor.userId);
      }
      const id = randomUUID();
      await transaction.$executeRaw`
        INSERT INTO permission_organization(id,label) VALUES (${id}::uuid,${input.name})`;
      try {
        await transaction.$executeRaw`
          INSERT INTO org_unit(id,permission_organization_id,parent_id,kind,code,name)
          VALUES (${id}::uuid,${id}::uuid,${input.parentId ?? null}::uuid,
            ${input.kind}::"OrgUnitKind",${input.code},${input.name})`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key/i.test(message)) throw new ConflictException();
        if (/must belong|cycle|cannot have a parent/i.test(message))
          throw new BadRequestException();
        throw error;
      }
      await this.success(transaction, 'organization.created', actor.userId, id);
      return this.organization(transaction, id);
    });
  }

  async updateOrganization(
    session: AuthenticatedMfa,
    id: string,
    input: OrganizationUpdate,
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      if (
        !(await this.allowed(transaction, session, 'organization.update', {
          organization: Prisma.sql`${id}::uuid`,
        }))
      )
        await this.deny('organization.updated.denied', actor.userId, id);
      const current = await transaction.$queryRaw<
        { version: number; parentId: string | null }[]
      >`SELECT version, parent_id AS "parentId" FROM org_unit
        WHERE id = ${id}::uuid FOR UPDATE`;
      if (!current[0]) throw new ForbiddenException();
      if (current[0].version !== input.expectedVersion)
        throw new ConflictException();
      if (input.parentId === null)
        throw new BadRequestException('Organization parent is required');
      if (
        input.parentId !== undefined &&
        input.parentId !== current[0].parentId
      ) {
        // Attaching a node to another parent changes who that parent's delegation
        // appears to cover, so the destination must also be inside the actor's
        // delegation. Neither side is inferred from the other.
        if (
          !(await this.allowed(transaction, session, 'organization.update', {
            organization: Prisma.sql`${input.parentId}::uuid`,
          }))
        )
          await this.deny('organization.updated.denied', actor.userId, id);
      }
      try {
        await transaction.$executeRaw`
          UPDATE org_unit
          SET name = COALESCE(${input.name ?? null}, name),
              parent_id = COALESCE(${input.parentId ?? null}::uuid, parent_id)
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /cycle|reconciliation|must belong|exceeds the reviewed depth/i.test(
            message,
          )
        )
          throw new ConflictException();
        throw error;
      }
      await this.success(transaction, 'organization.updated', actor.userId, id);
      return this.organization(transaction, id);
    });
  }

  private async term(transaction: Transaction, id: string) {
    return (
      await transaction.$queryRaw<TermRow[]>`
        SELECT id, code, name, starts_at AS "startsAt", ends_at AS "endsAt",
          time_zone AS "timeZone", status, version
        FROM academic_term WHERE id = ${id}::uuid`
    )[0];
  }

  async createTerm(session: AuthenticatedMfa, input: TermInput) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      if (!(await this.allowed(transaction, session, 'term.create', {})))
        await this.deny('term.created.denied', actor.userId);
      if (new Date(input.endsAt) <= new Date(input.startsAt))
        throw new BadRequestException();
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO academic_term(id,code,name,starts_at,ends_at,time_zone)
          VALUES (${id}::uuid,${input.code},${input.name},
            ${input.startsAt}::timestamptz,${input.endsAt}::timestamptz,${input.timeZone})`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key/i.test(message)) throw new ConflictException();
        if (/time zone|ends_at|check constraint/i.test(message))
          throw new BadRequestException();
        throw error;
      }
      await this.success(transaction, 'term.created', actor.userId, id);
      return this.term(transaction, id);
    });
  }

  async updateTerm(session: AuthenticatedMfa, id: string, input: TermUpdate) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      if (!(await this.allowed(transaction, session, 'term.update', {})))
        await this.deny('term.updated.denied', actor.userId, id);
      const current = await transaction.$queryRaw<
        { status: string; version: number; startsAt: Date; endsAt: Date }[]
      >`SELECT status, version, starts_at AS "startsAt", ends_at AS "endsAt"
        FROM academic_term WHERE id = ${id}::uuid FOR UPDATE`;
      if (!current[0]) throw new ForbiddenException();
      if (current[0].version !== input.expectedVersion)
        throw new ConflictException();
      if (
        input.status &&
        !termTransitionAllowed(current[0].status, input.status)
      )
        throw new ConflictException();
      const startsAt = input.startsAt
        ? new Date(input.startsAt)
        : current[0].startsAt;
      const endsAt = input.endsAt ? new Date(input.endsAt) : current[0].endsAt;
      if (
        endsAt <= startsAt ||
        endsAt.getTime() - startsAt.getTime() > 400 * 86400000
      )
        throw new BadRequestException();
      try {
        await transaction.$executeRaw`
          UPDATE academic_term
          SET name = COALESCE(${input.name ?? null}, name),
              starts_at = ${startsAt.toISOString()}::timestamptz,
              ends_at = ${endsAt.toISOString()}::timestamptz,
              status = COALESCE(${input.status ?? null}::"TermStatus", status)
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/lifecycle|immutable|check constraint/i.test(message))
          throw new ConflictException();
        throw error;
      }
      await this.success(transaction, 'term.updated', actor.userId, id);
      return this.term(transaction, id);
    });
  }

  private async course(transaction: Transaction, id: string) {
    return (
      await transaction.$queryRaw<CourseRow[]>`
        SELECT id, department_id AS "departmentId", code, title, description, active, version
        FROM course WHERE id = ${id}::uuid`
    )[0];
  }

  async createCourse(session: AuthenticatedMfa, input: CourseInput) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const department = await transaction.$queryRaw<{ kind: string }[]>`
        SELECT kind FROM org_unit WHERE id = ${input.departmentId}::uuid`;
      if (
        !department[0] ||
        department[0].kind !== 'DEPARTMENT' ||
        !(await this.allowed(transaction, session, 'catalog.create', {
          organization: Prisma.sql`${input.departmentId}::uuid`,
        }))
      )
        await this.deny('catalog.course.created.denied', actor.userId);
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO course(id,department_id,code,title,description)
          VALUES (${id}::uuid,${input.departmentId}::uuid,${input.code},
            ${input.title},${input.description ?? ''})`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key/i.test(message)) throw new ConflictException();
        if (/must belong to a department/i.test(message))
          throw new BadRequestException();
        throw error;
      }
      await this.success(
        transaction,
        'catalog.course.created',
        actor.userId,
        id,
      );
      return this.course(transaction, id);
    });
  }

  async updateCourse(
    session: AuthenticatedMfa,
    id: string,
    input: CourseUpdate,
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const current = await transaction.$queryRaw<
        { departmentId: string; version: number }[]
      >`SELECT department_id AS "departmentId", version FROM course
        WHERE id = ${id}::uuid FOR UPDATE`;
      if (!current[0]) throw new ForbiddenException();
      if (
        !(await this.allowed(transaction, session, 'catalog.update', {
          organization: Prisma.sql`${current[0].departmentId}::uuid`,
        }))
      )
        await this.deny('catalog.course.updated.denied', actor.userId, id);
      if (current[0].version !== input.expectedVersion)
        throw new ConflictException();
      if (
        input.departmentId !== undefined &&
        input.departmentId !== current[0].departmentId
      ) {
        const target = await transaction.$queryRaw<{ kind: string }[]>`
          SELECT kind FROM org_unit WHERE id = ${input.departmentId}::uuid`;
        if (!target[0] || target[0].kind !== 'DEPARTMENT')
          throw new BadRequestException();
        // A move changes which delegation the course appears under, so it needs
        // authority over the destination as well as the source. Authority is
        // never carried across by the move itself.
        if (
          !(await this.allowed(transaction, session, 'catalog.update', {
            organization: Prisma.sql`${input.departmentId}::uuid`,
          }))
        )
          await this.deny('catalog.course.updated.denied', actor.userId, id);
        const offerings = await transaction.$queryRaw<{ count: number }[]>`
          SELECT count(*)::int AS count FROM offering WHERE course_id = ${id}::uuid`;
        if ((offerings[0]?.count ?? 0) > 0)
          throw new ConflictException(
            'Course with offerings cannot change department without explicit scope reconciliation',
          );
      }
      try {
        await transaction.$executeRaw`
          UPDATE course
          SET department_id = COALESCE(${input.departmentId ?? null}::uuid, department_id),
              title = COALESCE(${input.title ?? null}, title),
              description = COALESCE(${input.description ?? null}, description),
              active = COALESCE(${input.active ?? null}, active)
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /cannot change department|immutable|check constraint/i.test(message)
        )
          throw new ConflictException();
        throw error;
      }
      await this.success(
        transaction,
        'catalog.course.updated',
        actor.userId,
        id,
      );
      return this.course(transaction, id);
    });
  }

  private async offering(transaction: Transaction, id: string) {
    return (
      await transaction.$queryRaw<OfferingRow[]>`
        SELECT id, course_id AS "courseId", term_id AS "termId",
          org_unit_id AS "orgUnitId", section_code AS "sectionCode",
          status, version, archived_at AS "archivedAt"
        FROM offering WHERE id = ${id}::uuid`
    )[0];
  }

  async createOffering(session: AuthenticatedMfa, input: OfferingInput) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const course = await transaction.$queryRaw<
        { departmentId: string; active: boolean }[]
      >`SELECT department_id AS "departmentId", active FROM course
        WHERE id = ${input.courseId}::uuid`;
      const term = await transaction.$queryRaw<{ status: string }[]>`
        SELECT status FROM academic_term WHERE id = ${input.termId}::uuid`;
      // Missing rows deny without confirming existence; an existing but
      // ineligible pair is a state conflict, not a permission failure.
      if (!course[0] || !term[0]) throw new ForbiddenException();
      if (!course[0].active)
        throw new ConflictException(
          'Inactive catalog courses cannot be offered',
        );
      if (term[0].status === 'CLOSED')
        throw new ConflictException(
          'A closed term cannot accept new offerings',
        );
      const departmentId = course[0].departmentId;
      if (
        !(await this.allowed(transaction, session, 'offering.create', {
          organization: Prisma.sql`${departmentId}::uuid`,
        }))
      )
        await this.deny('offering.created.denied', actor.userId);
      const id = randomUUID();
      await transaction.$executeRaw`
        INSERT INTO permission_offering(id,org_unit_id)
        VALUES (${id}::uuid,${departmentId}::uuid)`;
      try {
        await transaction.$executeRaw`
          INSERT INTO offering(id,permission_offering_id,course_id,term_id,org_unit_id,section_code)
          VALUES (${id}::uuid,${id}::uuid,${input.courseId}::uuid,
            ${input.termId}::uuid,${departmentId}::uuid,${input.sectionCode})`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key/i.test(message)) throw new ConflictException();
        if (
          /department of its catalog course|must match|starts as a draft|check constraint/i.test(
            message,
          )
        )
          throw new BadRequestException();
        throw error;
      }
      await this.success(transaction, 'offering.created', actor.userId, id);
      return this.offering(transaction, id);
    });
  }

  private async offeringForMutation(
    transaction: Transaction,
    session: AuthenticatedMfa,
    id: string,
    action: string,
  ) {
    const actor = await this.actor(transaction, session);
    const current = await transaction.$queryRaw<
      {
        status: string;
        version: number;
        orgUnitId: string;
        offeringId: string;
      }[]
    >`SELECT status, version, org_unit_id AS "orgUnitId",
        permission_offering_id AS "offeringId" FROM offering
      WHERE id = ${id}::uuid FOR UPDATE`;
    if (!current[0]) throw new ForbiddenException();
    if (
      !(await this.allowed(transaction, session, action, {
        organization: Prisma.sql`${current[0].orgUnitId}::uuid`,
        offering: Prisma.sql`${current[0].offeringId}::uuid`,
      }))
    )
      await this.deny(`${action.split('.')[0]}.denied`, actor.userId, id);
    return { actor, current: current[0] };
  }

  async updateOffering(
    session: AuthenticatedMfa,
    id: string,
    input: OfferingUpdate,
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.offeringForMutation(
        transaction,
        session,
        id,
        'offering.update',
      );
      if (
        !offeringMutationAllowed(current.status, 'update') ||
        current.status !== 'DRAFT'
      )
        throw new ConflictException();
      if (current.version !== input.expectedVersion)
        throw new ConflictException();
      try {
        await transaction.$executeRaw`
          UPDATE offering
          SET section_code = COALESCE(${input.sectionCode ?? null}, section_code)
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key|read-only|fixed once|immutable/i.test(message))
          throw new ConflictException();
        throw error;
      }
      await this.success(transaction, 'offering.updated', actor.userId, id);
      return this.offering(transaction, id);
    });
  }

  async lifecycle(
    session: AuthenticatedMfa,
    id: string,
    input: OfferingLifecycle,
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.offeringForMutation(
        transaction,
        session,
        id,
        'offering.lifecycle',
      );
      if (current.version !== input.expectedVersion)
        throw new ConflictException();
      if (!offeringTransitionAllowed(current.status, input.to))
        throw new ConflictException();
      try {
        await transaction.$executeRaw`
          UPDATE offering SET status = ${input.to}::"OfferingStatus"
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/lifecycle|read-only/i.test(message)) throw new ConflictException();
        throw error;
      }
      await this.success(
        transaction,
        input.to === 'ARCHIVED' ? 'offering.archived' : 'offering.lifecycle',
        actor.userId,
        id,
      );
      return this.offering(transaction, id);
    });
  }
}
