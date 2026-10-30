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
  announcementTransitionAllowed,
  decodeAnnouncementCursor,
  encodeAnnouncementCursor,
} from './announcement-policy';

type Transaction = Prisma.TransactionClient;
type SessionActor = {
  userId: string;
  authVersion: number;
  challengeId: string;
};
type Actor = { userId: string; personId: string };

/**
 * Announcement actions use their own `announcement` resource kind. Reading an
 * announcement reuses the reviewed `learning.read` action, exactly as P16 covers
 * "materials/announcements" together; no separate read action is invented.
 */
const ANNOUNCEMENT_KIND = 'announcement';
const LEARNING_KIND = 'learning';
const candidateRoles = [
  'student',
  'instructor',
  'teaching_assistant',
  'course_coordinator',
  'academic_manager',
  'registrar',
  'content_officer',
  'student_support',
  'platform_administrator',
  'security_officer',
  'auditor',
  'designated_authority',
] as const;

function rolesFor(action: string) {
  return candidateRoles.filter((role) => isRoleActionAllowed(role, action));
}

/**
 * The relationship kind that binds a role to an offering for *reading*. Mirrors
 * PermissionsService.predicate: membership is a live row, never inferred from a
 * role title.
 */
const membershipKind: Record<string, string | undefined> = {
  student: 'ENROLLMENT',
  instructor: 'TEACHING',
  teaching_assistant: 'TEACHING',
  course_coordinator: 'TEACHING',
  content_officer: 'CONTENT',
};

/**
 * The relationship kind that binds an author to an offering. Publishing is
 * "current teaching or resource-publication delegation" (P15), so content
 * officers need a live CONTENT duty and teaching roles a live TEACHING duty in
 * the exact offering — an offering-scoped grant alone outliving that duty is not
 * enough.
 */
const authoringKind: Record<string, string | undefined> = {
  instructor: 'TEACHING',
  teaching_assistant: 'CONTENT',
  course_coordinator: 'CONTENT',
  content_officer: 'CONTENT',
};

type AnnouncementRow = {
  id: string;
  offeringId: string;
  title: string;
  body: string;
  status: string;
  version: number;
  createdAt: Date;
  publishedAt: Date | null;
  retiredAt: Date | null;
};

const columns = Prisma.sql`announcement.id, announcement.offering_id AS "offeringId",
  announcement.title, announcement.body_plaintext AS body, announcement.status,
  announcement.version, announcement.created_at AS "createdAt",
  announcement.published_at AS "publishedAt", announcement.retired_at AS "retiredAt"`;

/**
 * The session and grant conditions shared by every announcement authorization
 * check. Identical in structure to CatalogService.authority: active account,
 * current authentication version, durable verified MFA, a live challenge window,
 * an unrevoked currently-valid assignment, and an exact grant for the action.
 */
function authority(actor: SessionActor, action: string, kind: string) {
  return Prisma.sql`account.id = ${actor.userId}::uuid AND account.status = 'ACTIVE' AND account.disabled_at IS NULL
    AND account.auth_version = ${actor.authVersion}
    AND challenge.id = ${actor.challengeId}::uuid AND challenge.auth_version = account.auth_version
    AND challenge.revoked_at IS NULL AND factor.verified_at IS NOT NULL
    AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
    AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
    AND challenge.authenticated_until > statement_timestamp()
    AND role.code IN (${Prisma.join(rolesFor(action))})
    AND assignment.revoked_at IS NULL AND assignment.valid_from <= statement_timestamp()
    AND (assignment.valid_until IS NULL OR assignment.valid_until > statement_timestamp())
    AND permission.action = ${action} AND permission.resource_kind = ${kind}
    AND permission.revoked_at IS NULL AND permission.valid_from <= statement_timestamp()
    AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())`;
}

/**
 * Scope branch shared by every check: a university-wide assignment covers every
 * offering, an offering assignment covers exactly that projection, and an
 * organization assignment covers the offering's owning unit — either directly or
 * through an explicit `permission_organization_scope` row. The movable academic
 * hierarchy is never walked to infer authority.
 */
function scopeBranches() {
  return Prisma.sql`(assignment.scope_type = 'UNIVERSITY'
    OR (assignment.scope_type = 'OFFERING' AND assignment.offering_id = offering.id)
    OR (assignment.scope_type = 'ORG_UNIT' AND (assignment.org_unit_id = offering.org_unit_id
      OR EXISTS (SELECT 1 FROM permission_organization_scope organization_scope
        WHERE organization_scope.grant_id = permission.id
        AND organization_scope.org_unit_id = offering.org_unit_id))))`;
}

/**
 * One live membership row of the kind the role requires, in this exact offering.
 * A withdrawn student or an ended teaching duty removes it, and the very next
 * request fails without any session change.
 */
function membership(actor: Actor, kindExpression: Prisma.Sql) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM permission_relationship relationship
    WHERE relationship.person_id = ${actor.personId}::uuid
    AND relationship.offering_id = offering.id
    AND (${kindExpression})
    AND relationship.revoked_at IS NULL
    AND relationship.valid_from <= statement_timestamp()
    AND (relationship.valid_until IS NULL OR relationship.valid_until > statement_timestamp())
  )`;
}

/**
 * "This role needs a live relationship of exactly this kind." Written as an
 * explicit OR-of-identifiers rather than a CASE so an unknown role contributes
 * nothing and can never match a default branch.
 */
function roleKind(mapping: Record<string, string | undefined>) {
  const arms = Object.entries(mapping)
    .filter(([, kind]) => kind)
    .map(
      ([role, kind]) =>
        Prisma.sql`(role.code = ${role} AND relationship.kind = ${kind as string})`,
    );
  return arms.length ? Prisma.join(arms, ' OR ') : Prisma.sql`false`;
}

function constraintMessage(error: unknown) {
  if (typeof error !== 'object' || error === null) return '';
  if (
    'meta' in error &&
    typeof error.meta === 'object' &&
    error.meta !== null
  ) {
    const meta = error.meta as { message?: unknown };
    if (typeof meta.message === 'string') return meta.message;
  }
  return 'message' in error && typeof error.message === 'string'
    ? error.message
    : '';
}

@Injectable()
export class AnnouncementService {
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

  private sessionActor(session: AuthenticatedMfa): SessionActor {
    return {
      userId: session.userId,
      authVersion: session.authVersion,
      challengeId: session.challengeId,
    };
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
      AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
      AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
      AND challenge.authenticated_until > statement_timestamp()`;
    if (!rows[0]) throw new ForbiddenException();
    return { userId: session.userId, personId: rows[0].personId };
  }

  /** True when the session may perform `action` on this exact offering. */
  private async authoringAllowed(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
    action: string,
  ) {
    const eligible = rolesFor(action);
    if (!eligible.length) return false;
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT EXISTS (
        SELECT 1 FROM user_account account
        JOIN mfa_challenge challenge ON challenge.user_id = account.id
        JOIN totp_factor factor ON factor.user_id = account.id
        JOIN role_assignment assignment ON assignment.user_id = account.id
        JOIN role ON role.id = assignment.role_id
        JOIN permission_grant permission ON permission.assignment_id = assignment.id
        JOIN permission_offering offering ON offering.id = ${offeringId}::uuid
        WHERE ${authority(this.sessionActor(session), action, ANNOUNCEMENT_KIND)}
        AND ${scopeBranches()}
        AND ${membership(actor, roleKind(authoringKind))}
      ) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  /**
   * True when this session may read published announcements of this exact
   * offering: the reviewed `learning.read` grant plus a live membership row of
   * the kind its role requires. Both are re-read on every request.
   */
  private async readingAllowed(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
  ) {
    const action = 'learning.read';
    if (!rolesFor(action).length) return false;
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT EXISTS (
        SELECT 1 FROM user_account account
        JOIN mfa_challenge challenge ON challenge.user_id = account.id
        JOIN totp_factor factor ON factor.user_id = account.id
        JOIN role_assignment assignment ON assignment.user_id = account.id
        JOIN role ON role.id = assignment.role_id
        JOIN permission_grant permission ON permission.assignment_id = assignment.id
        JOIN permission_offering offering ON offering.id = ${offeringId}::uuid
        WHERE ${authority(this.sessionActor(session), action, LEARNING_KIND)}
        AND (assignment.scope_type IN ('UNIVERSITY', 'SELF') OR ${scopeBranches()})
        AND ${membership(actor, roleKind(membershipKind))}
      ) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  /**
   * Denials are recorded outside the refused transaction so the attempt survives
   * the rollback. Safe identifiers only; no announcement text is copied.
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

  /**
   * The reader's row filter: currently authorized offering (grant and live
   * membership, both re-evaluated inside this query), published state, and an
   * offering that has not been archived. Every listing, count, cursor step and
   * detail lookup uses this same predicate, so a filter or cursor can only narrow
   * an already-authorized set.
   */
  private readerPredicate(session: AuthenticatedMfa, actor: Actor) {
    const action = 'learning.read';
    const kind = roleKind(membershipKind);
    return Prisma.sql`EXISTS (
      SELECT 1 FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      JOIN permission_offering offering ON offering.id = announcement.offering_id
      WHERE ${authority(this.sessionActor(session), action, LEARNING_KIND)}
      AND (assignment.scope_type IN ('UNIVERSITY', 'SELF') OR ${scopeBranches()})
      AND ${membership(actor, kind)}
    )`;
  }

  private authorPredicate(session: AuthenticatedMfa, actor: Actor) {
    const action = 'announcement.edit';
    return Prisma.sql`EXISTS (
      SELECT 1 FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      JOIN permission_offering offering ON offering.id = announcement.offering_id
      WHERE ${authority(this.sessionActor(session), action, ANNOUNCEMENT_KIND)}
      AND ${scopeBranches()}
      AND ${membership(actor, roleKind(authoringKind))}
    )`;
  }

  private async find(transaction: Transaction, id: string) {
    return (
      await transaction.$queryRaw<AnnouncementRow[]>(
        Prisma.sql`SELECT ${columns} FROM announcement WHERE announcement.id = ${id}::uuid`,
      )
    )[0];
  }

  /**
   * Eligible-reader listing. Published, non-archived announcements of offerings
   * the caller is currently a member of, newest first, with a bounded page and an
   * opaque cursor that carries no scope.
   */
  async list(
    session: AuthenticatedMfa,
    query: { offeringId?: string; after?: string; limit: number },
  ) {
    const cursor = query.after
      ? decodeAnnouncementCursor(query.after)
      : undefined;
    if (query.after && !cursor) throw new BadRequestException();
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const predicate = this.readerPredicate(session, actor);
      const filter = Prisma.sql`announcement.status = 'PUBLISHED' AND ${predicate}
        AND EXISTS (SELECT 1 FROM offering readable_offering
          WHERE readable_offering.id = announcement.offering_id
          AND readable_offering.status <> 'ARCHIVED')
        ${query.offeringId ? Prisma.sql`AND announcement.offering_id = ${query.offeringId}::uuid` : Prisma.empty}
        ${cursor ? Prisma.sql`AND (announcement.published_at, announcement.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}`;
      const items = await transaction.$queryRaw<AnnouncementRow[]>(
        Prisma.sql`SELECT ${columns} FROM announcement
          WHERE ${filter}
          ORDER BY announcement.published_at DESC, announcement.id DESC
          LIMIT ${query.limit + 1}`,
      );
      const page = items.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        syntheticOnly: true,
        items: page,
        next:
          items.length > query.limit && last?.publishedAt
            ? encodeAnnouncementCursor({
                publishedAt: last.publishedAt.toISOString(),
                id: last.id,
              })
            : null,
      };
    });
  }

  /**
   * Author listing: the caller's own scoped offerings, drafts included, so an
   * instructor can find the announcement they have not published yet. The
   * offering choices are computed by the same server-side author predicate, so
   * the control cannot offer an offering the actor may not use.
   */
  async managed(
    session: AuthenticatedMfa,
    query: { offeringId?: string; after?: string; limit: number },
  ) {
    const cursor = query.after ? decodeAnnouncementCursor(query.after) : null;
    if (query.after && !cursor) throw new BadRequestException();
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const predicate = this.authorPredicate(session, actor);
      const filter = Prisma.sql`${predicate}
        ${query.offeringId ? Prisma.sql`AND announcement.offering_id = ${query.offeringId}::uuid` : Prisma.empty}
        ${cursor ? Prisma.sql`AND (announcement.created_at, announcement.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}`;
      const items = await transaction.$queryRaw<AnnouncementRow[]>(
        Prisma.sql`SELECT ${columns} FROM announcement
          WHERE ${filter}
          ORDER BY announcement.created_at DESC, announcement.id DESC
          LIMIT ${query.limit + 1}`,
      );
      const offerings = await transaction.$queryRaw<
        { id: string; courseCode: string; sectionCode: string }[]
      >(
        Prisma.sql`SELECT offering.id, course.code AS "courseCode",
            course_offering.section_code AS "sectionCode"
          FROM permission_offering offering
          JOIN offering course_offering ON course_offering.id = offering.id
          JOIN course ON course.id = course_offering.course_id
          WHERE course_offering.status <> 'ARCHIVED' AND EXISTS (
            SELECT 1 FROM user_account account
            JOIN mfa_challenge challenge ON challenge.user_id = account.id
            JOIN totp_factor factor ON factor.user_id = account.id
            JOIN role_assignment assignment ON assignment.user_id = account.id
            JOIN role ON role.id = assignment.role_id
            JOIN permission_grant permission ON permission.assignment_id = assignment.id
            WHERE ${authority(this.sessionActor(session), 'announcement.create', ANNOUNCEMENT_KIND)}
            AND ${scopeBranches()}
            AND ${membership(actor, roleKind(authoringKind))}
          )
          ORDER BY course.code, course_offering.section_code
          LIMIT 50`,
      );
      return {
        syntheticOnly: true,
        items: items.slice(0, query.limit),
        offerings,
      };
    });
  }

  /**
   * Reader detail. The row is looked up under the same reader predicate, so a
   * guessed identifier in another offering is a denial, not a disclosure.
   */
  async detail(session: AuthenticatedMfa, id: string) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const rows = await transaction.$queryRaw<AnnouncementRow[]>(
        Prisma.sql`SELECT ${columns} FROM announcement
          WHERE announcement.id = ${id}::uuid AND announcement.status = 'PUBLISHED'
          AND ${this.readerPredicate(session, actor)}
          AND EXISTS (SELECT 1 FROM offering readable_offering
            WHERE readable_offering.id = announcement.offering_id
            AND readable_offering.status <> 'ARCHIVED')`,
      );
      if (!rows[0])
        await this.deny('announcement.read.denied', actor.userId, id);
      return rows[0];
    });
  }

  /**
   * Authoring a new announcement. Authority is checked twice over: the reviewed
   * action grant in an exact scope, and a live teaching/content duty in the same
   * offering. An archived offering is refused here and again by the guard.
   */
  async create(
    session: AuthenticatedMfa,
    input: { offeringId: string; title: string; body: string },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const offering = await transaction.$queryRaw<
        { id: string; status: string }[]
      >`SELECT id, status FROM offering WHERE id = ${input.offeringId}::uuid FOR SHARE`;
      if (!offering[0]) throw new ForbiddenException();
      if (
        !(await this.authoringAllowed(
          transaction,
          session,
          actor,
          offering[0].id,
          'announcement.create',
        ))
      )
        await this.deny('announcement.created.denied', actor.userId);
      if (offering[0].status === 'ARCHIVED')
        throw new ConflictException(
          'Archived offerings are read-only for new announcements',
        );
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO announcement(id,offering_id,title,body_plaintext,created_by)
          VALUES (${id}::uuid,${input.offeringId}::uuid,${input.title},
            ${input.body},${actor.userId}::uuid)`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/archived offerings are read-only/i.test(message))
          throw new ConflictException();
        throw error;
      }
      await this.success(transaction, 'announcement.created', actor.userId, id);
      return this.find(transaction, id);
    });
  }

  /**
   * Resolves the announcement an edit would touch and checks authority against
   * its owning offering. A missing row denies without confirming existence.
   */
  private async editable(
    transaction: Transaction,
    session: AuthenticatedMfa,
    id: string,
    action: string,
  ) {
    const actor = await this.actor(transaction, session);
    const current = (
      await transaction.$queryRaw<
        {
          id: string;
          offeringId: string;
          status: string;
          version: number;
          title: string;
          body: string;
        }[]
      >`SELECT announcement.id, announcement.offering_id AS "offeringId",
          announcement.status, announcement.version, announcement.title,
          announcement.body_plaintext AS body
        FROM announcement WHERE announcement.id = ${id}::uuid FOR UPDATE`
    )[0];
    if (!current) throw new ForbiddenException();
    if (
      !(await this.authoringAllowed(
        transaction,
        session,
        actor,
        current.offeringId,
        action,
      ))
    )
      await this.deny(`${action.split('.')[0]}.denied`, actor.userId, id);
    return { actor, current };
  }

  async update(
    session: AuthenticatedMfa,
    id: string,
    input: { title?: string; body?: string; expectedVersion: number },
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.editable(
        transaction,
        session,
        id,
        'announcement.edit',
      );
      if (current.version !== input.expectedVersion)
        throw new ConflictException();
      if (current.status !== 'DRAFT')
        throw new ConflictException(
          'Published announcement text is immutable; publish a correction instead',
        );
      try {
        await transaction.$executeRaw`
          UPDATE announcement
          SET title = COALESCE(${input.title ?? null}, title),
              body_plaintext = COALESCE(${input.body ?? null}, body_plaintext)
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/immutable|check constraint/i.test(message))
          throw new ConflictException();
        throw error;
      }
      await this.success(transaction, 'announcement.updated', actor.userId, id);
      return this.find(transaction, id);
    });
  }

  /**
   * Draft → published. Publishing into an archived offering is refused by the
   * database guard as well as here, so a concurrent archival cannot be raced.
   */
  async publish(
    session: AuthenticatedMfa,
    id: string,
    input: { expectedVersion: number },
  ) {
    return this.transition(
      session,
      id,
      input.expectedVersion,
      'PUBLISHED',
      'announcement.publish',
      'announcement.published',
    );
  }

  /**
   * Published → retired. Always available, including for an archived offering:
   * withdrawal never removes the row or its audit history, so the published text
   * that readers were shown stays reviewable.
   */
  async retire(
    session: AuthenticatedMfa,
    id: string,
    input: { expectedVersion: number },
  ) {
    return this.transition(
      session,
      id,
      input.expectedVersion,
      'RETIRED',
      'announcement.publish',
      'announcement.retired',
    );
  }

  private async transition(
    session: AuthenticatedMfa,
    id: string,
    expectedVersion: number,
    to: 'PUBLISHED' | 'RETIRED',
    action: string,
    auditAction: string,
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.editable(
        transaction,
        session,
        id,
        action,
      );
      if (current.version !== expectedVersion) throw new ConflictException();
      if (!announcementTransitionAllowed(current.status, to))
        throw new ConflictException();
      try {
        await transaction.$executeRaw`
          UPDATE announcement
          SET status = ${to}::"AnnouncementStatus",
              published_by = CASE WHEN ${to} = 'PUBLISHED' THEN ${actor.userId}::uuid ELSE published_by END,
              retired_by = CASE WHEN ${to} = 'RETIRED' THEN ${actor.userId}::uuid ELSE retired_by END
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /archived offerings are read-only|invalid announcement lifecycle/i.test(
            message,
          )
        )
          throw new ConflictException();
        throw error;
      }
      await this.success(transaction, auditAction, actor.userId, id);
      return this.find(transaction, id);
    });
  }
}
