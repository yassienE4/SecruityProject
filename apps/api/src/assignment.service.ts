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
  assignmentMutationAllowed,
  deadlineFrozen,
  formatInstant,
  maximumFrozen,
} from './assignment-policy';
import { advanceEligibilityVersion, lockAssignment } from './eligibility';

type Transaction = Prisma.TransactionClient;
type Actor = { userId: string; personId: string };
type SessionActor = {
  userId: string;
  authVersion: number;
  challengeId: string;
};

/**
 * Assignments are their own reviewed resource kind. A grant for another academic
 * action can never be substituted for the right to set a deadline or a
 * denominator, and `privilegePermissionKind` maps the assignment/extension
 * actions here so the privilege-request workflow writes the same projection.
 */
const ASSIGNMENT_KIND = 'assignment';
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
 * The relationship kind that binds a role to an offering for *authoring*.
 * Assignment setup and extension recording are teaching work (P17), so the actor
 * needs a live TEACHING duty in the exact offering — an offering-scoped grant
 * that outlives the duty is not enough. The course coordinator's extension
 * permission is bound to the same teaching duty; no second rule is invented.
 */
const teachingKind: Record<string, string | undefined> = {
  instructor: 'TEACHING',
  teaching_assistant: 'TEACHING',
  course_coordinator: 'TEACHING',
};

/**
 * The relationship kind that binds a role to an offering for *reading* its own
 * assignments: a live ENROLLMENT row for a student and the teaching duty kinds
 * for staff who may read their own scoped configuration. Mirrors P16.
 */
const readerKind: Record<string, string | undefined> = {
  student: 'ENROLLMENT',
  instructor: 'TEACHING',
  teaching_assistant: 'TEACHING',
  course_coordinator: 'TEACHING',
};

/**
 * Session and grant conditions shared by every assignment authorization check.
 * Structurally identical to MembershipService/CatalogService: active account,
 * current authentication version, durable verified MFA, a live challenge window,
 * an unrevoked currently-valid assignment, and an exact grant for this action
 * and resource kind.
 *
 * `authorityFor` accepts several `(action, kind)` pairs so a read/author surface
 * can admit any one of them without inventing a union role rule: each arm checks
 * that the *matched* action is one the reviewer's catalog makes this role
 * eligible for, so a `content_officer` holding an `assignment.edit` grant still
 * authorizes nothing.
 */
function authorityFor(
  actor: SessionActor,
  pairs: readonly { action: string; kind: string }[],
) {
  const arms = pairs
    .filter(({ action }) => rolesFor(action).length > 0)
    .map(
      ({ action, kind }) =>
        Prisma.sql`(permission.action = ${action} AND permission.resource_kind = ${kind}
          AND role.code IN (${Prisma.join(rolesFor(action))}))`,
    );
  if (!arms.length) return Prisma.sql`false`;
  return Prisma.sql`account.id = ${actor.userId}::uuid AND account.status = 'ACTIVE' AND account.disabled_at IS NULL
    AND account.auth_version = ${actor.authVersion}
    AND challenge.id = ${actor.challengeId}::uuid AND challenge.auth_version = account.auth_version
    AND challenge.revoked_at IS NULL AND factor.verified_at IS NOT NULL
    AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
    AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
    AND challenge.authenticated_until > statement_timestamp()
    AND (${Prisma.join(arms, ' OR ')})
    AND (role_assignment.revoked_at IS NULL AND role_assignment.valid_from <= statement_timestamp())
    AND (role_assignment.valid_until IS NULL OR role_assignment.valid_until > statement_timestamp())
    AND permission.revoked_at IS NULL AND permission.valid_from <= statement_timestamp()
    AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())`;
}

function authority(actor: SessionActor, action: string, kind: string) {
  return authorityFor(actor, [{ action, kind }]);
}

/**
 * The exact grants that make an assignment's management view meaningful: setup,
 * edit and per-student extension recording. A teaching assistant holds only the
 * last one and still needs the page to do their job.
 */
const managedGrantPairs = [
  { action: 'assignment.create', kind: ASSIGNMENT_KIND },
  { action: 'assignment.edit', kind: ASSIGNMENT_KIND },
  { action: 'extension.record', kind: ASSIGNMENT_KIND },
] as const;

/**
 * Scope branches for an offering: university-wide covers every delivery, an
 * offering assignment covers exactly that projection, and an organization
 * assignment covers the offering's owning unit directly or through an explicit
 * `permission_organization_scope` row. The movable hierarchy is never walked.
 */
/**
 * Scope branches for an offering: university-wide covers every delivery, an
 * offering assignment covers exactly that projection, and an organization
 * assignment covers the offering's owning unit directly or through an explicit
 * `permission_organization_scope` row. The movable hierarchy is never walked.
 *
 * Both arguments are SQL expressions supplied by the caller, so the first
 * branch (an offering-scoped role assignment) and the organization branch (the
 * offering's owning unit) can be pointed at the same outer row under whatever
 * alias that query uses.
 */
function scopeBranches(
  offeringIdExpression = Prisma.sql`offering.id`,
  orgUnitIdExpression = Prisma.sql`offering.org_unit_id`,
) {
  return Prisma.sql`(role_assignment.scope_type = 'UNIVERSITY'
    OR (role_assignment.scope_type = 'OFFERING' AND role_assignment.offering_id = ${offeringIdExpression})
    OR (role_assignment.scope_type = 'ORG_UNIT' AND (role_assignment.org_unit_id = ${orgUnitIdExpression}
      OR EXISTS (SELECT 1 FROM permission_organization_scope organization_scope
        WHERE organization_scope.grant_id = permission.id
        AND organization_scope.org_unit_id = ${orgUnitIdExpression}))))`;
}

/**
 * One live membership row of the kind a role requires, in this exact offering.
 * A withdrawn student or an ended teaching duty removes it, and the very next
 * request fails without any session change.
 */
function membership(
  actor: Actor,
  kindExpression: Prisma.Sql,
  offeringAlias = Prisma.sql`offering.id`,
) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM permission_relationship relationship
    WHERE relationship.person_id = ${actor.personId}::uuid
    AND relationship.offering_id = ${offeringAlias}
    AND (${kindExpression})
    AND relationship.revoked_at IS NULL
    AND relationship.valid_from <= statement_timestamp()
    AND (relationship.valid_until IS NULL OR relationship.valid_until > statement_timestamp())
  )`;
}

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

type AssignmentRow = {
  id: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  dueTimeZone: string;
  title: string;
  instructions: string;
  dueAt: Date;
  maxScore: number;
  eligibilityVersion: number;
  resultsPublishedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

const assignmentColumns = Prisma.sql`course_assignment.id,
  course_assignment.offering_id AS "offeringId", course.code AS "courseCode",
  course_offering.section_code AS "sectionCode", term.code AS "termCode",
  course_assignment.due_time_zone AS "dueTimeZone", course_assignment.title,
  course_assignment.instructions_plaintext AS instructions,
  course_assignment.due_at AS "dueAt",
  course_assignment.max_score AS "maxScore",
  course_assignment.eligibility_version AS "eligibilityVersion",
  course_assignment.results_published_at AS "resultsPublishedAt",
  course_assignment.version,
  course_assignment.created_at AS "createdAt",
  course_assignment.updated_at AS "updatedAt"`;

const assignmentJoins = Prisma.sql`JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
  JOIN course ON course.id = course_offering.course_id
  JOIN academic_term term ON term.id = course_offering.term_id`;

/**
 * A stored row plus its explicit-zone rendering. The instant is always the UTC
 * value; the rendered form is what a reader is shown, and it always names the
 * zone so it cannot be mistaken for server-local time.
 */
function present(row: AssignmentRow) {
  return {
    ...row,
    dueDisplay: formatInstant(row.dueAt, row.dueTimeZone),
    resultsPublished: row.resultsPublishedAt !== null,
    resultsPublishedAt: row.resultsPublishedAt,
  };
}

/**
 * The reader-facing row. Assembled explicitly so a later change to an internal
 * column cannot silently become part of the student's payload.
 */
function readerPresent(
  row: AssignmentRow & {
    enrollmentId: string | null;
    extensionId: string | null;
    extendedDueAt: Date | null;
  },
) {
  const effectiveDueAt = row.extendedDueAt ?? row.dueAt;
  return {
    id: row.id,
    offeringId: row.offeringId,
    courseCode: row.courseCode,
    sectionCode: row.sectionCode,
    termCode: row.termCode,
    title: row.title,
    instructions: row.instructions,
    dueAt: row.dueAt,
    dueDisplay: formatInstant(row.dueAt, row.dueTimeZone),
    dueTimeZone: row.dueTimeZone,
    maxScore: row.maxScore,
    eligibilityVersion: row.eligibilityVersion,
    resultsPublished: row.resultsPublishedAt !== null,
    resultsPublishedAt: row.resultsPublishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    // The concurrency token for authored content. A student never writes, but
    // the same payload serves the author's detail view, so it is returned rather
    // than duplicated into a second reader shape.
    version: row.version,
    enrollmentId: row.enrollmentId,
    effectiveDueAt,
    effectiveDueDisplay: formatInstant(effectiveDueAt, row.dueTimeZone),
    deadlineSource: row.extensionId ? 'EXTENSION' : 'ASSIGNMENT',
  };
}

type ExtensionRow = {
  id: string;
  assignmentId: string;
  enrollmentId: string;
  personId: string;
  newDueAt: Date;
  reason: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

const extensionColumns = Prisma.sql`extension.id,
  extension.assignment_id AS "assignmentId",
  extension.enrollment_id AS "enrollmentId", extension.person_id AS "personId",
  extension.new_due_at AS "newDueAt", extension.reason, extension.version,
  extension.created_at AS "createdAt", extension.updated_at AS "updatedAt"`;

/**
 * Placeholder replaced at call time: the offering identifier is injected through
 * this helper so the predicate body stays a single written rule.
 */
function PersonIdScope(_actor: SessionActor) {
  return Prisma.sql`offering.id`;
}

@Injectable()
export class AssignmentService {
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

  /**
   * True when this session holds `action` on this exact offering **and** a live
   * membership row of the kind its role requires. Both are re-read on every
   * request, so a withdrawn student or an ended duty is denied immediately.
   */
  private async allowedOnOffering(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
    pairs: readonly { action: string; kind: string }[],
    kinds: Record<string, string | undefined>,
  ) {
    if (!pairs.some(({ action }) => rolesFor(action).length > 0)) return false;
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT EXISTS (
        SELECT 1 FROM user_account account
        JOIN mfa_challenge challenge ON challenge.user_id = account.id
        JOIN totp_factor factor ON factor.user_id = account.id
        JOIN role_assignment role_assignment ON role_assignment.user_id = account.id
        JOIN role ON role.id = role_assignment.role_id
        JOIN permission_grant permission ON permission.assignment_id = role_assignment.id
        JOIN permission_offering offering ON offering.id = ${offeringId}::uuid
        WHERE ${authorityFor(this.sessionActor(session), pairs)}
        AND ${scopeBranches()}
        AND ${membership(actor, roleKind(kinds))}
      ) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  private authoringAllowed(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
    action: string,
  ) {
    return this.allowedOnOffering(
      transaction,
      session,
      actor,
      offeringId,
      [{ action, kind: ASSIGNMENT_KIND }],
      teachingKind,
    );
  }

  /**
   * The management surface (`GET /assignments/managed`) admits any one of the
   * authoring actions, because a teaching assistant may record extensions
   * without being allowed to create assignments. Each arm still carries its own
   * catalog role check, so this is a union of narrow grants, not a widening.
   */
  private managementAllowed(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    offeringId: string,
  ) {
    return this.allowedOnOffering(
      transaction,
      session,
      actor,
      offeringId,
      managedGrantPairs,
      teachingKind,
    );
  }

  /**
   * Denials are recorded outside the refused transaction so the attempt survives
   * the rollback. Only safe identifiers are copied; no title, reason or address
   * is ever written to the audit row.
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

  private async find(transaction: Transaction, id: string) {
    const rows = await transaction.$queryRaw<AssignmentRow[]>(
      Prisma.sql`SELECT ${assignmentColumns} FROM assignment course_assignment
        ${assignmentJoins} WHERE course_assignment.id = ${id}::uuid`,
    );
    return rows[0] ? present(rows[0]) : undefined;
  }

  /**
   * The reader's row predicate: currently authorized offering (grant plus live
   * membership, both re-evaluated inside this query), with the offering not
   * archived. Every listing and detail lookup uses this same predicate, so a
   * filter or identifier can only narrow an already-authorized set.
   */
  private readerPredicate(session: AuthenticatedMfa, actor: Actor) {
    return Prisma.sql`EXISTS (
      SELECT 1 FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment role_assignment ON role_assignment.user_id = account.id
      JOIN role ON role.id = role_assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = role_assignment.id
      JOIN permission_offering offering ON offering.id = course_assignment.offering_id
      WHERE ${authority(this.sessionActor(session), 'assignment.read', ASSIGNMENT_KIND)}
      AND (role_assignment.scope_type IN ('UNIVERSITY', 'SELF') OR ${scopeBranches()})
      AND ${membership(actor, roleKind(readerKind))}
    )`;
  }

  /**
   * The caller's own assignments, each with their own effective deadline and the
   * maximum score. A student sees exactly the assignments of offerings they are
   * currently enrolled in; there is no path to another student's row or to
   * another offering's assignment.
   */
  async mine(
    session: AuthenticatedMfa,
    query: { offeringId?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const rows = await transaction.$queryRaw<
        (AssignmentRow & {
          enrollmentId: string | null;
          extensionId: string | null;
          extendedDueAt: Date | null;
        })[]
      >(
        Prisma.sql`SELECT ${assignmentColumns},
            own.id AS "enrollmentId", own_extension.id AS "extensionId",
            own_extension.new_due_at AS "extendedDueAt"
          FROM assignment course_assignment
          ${assignmentJoins}
          LEFT JOIN enrollment own ON own.offering_id = course_assignment.offering_id
            AND own.person_id = ${actor.personId}::uuid AND own.status = 'ENROLLED'
          LEFT JOIN extension own_extension
            ON own_extension.assignment_id = course_assignment.id
            AND own_extension.enrollment_id = own.id
          WHERE course_offering.status <> 'ARCHIVED'
          AND ${this.readerPredicate(session, actor)}
          ${query.offeringId ? Prisma.sql`AND course_assignment.offering_id = ${query.offeringId}::uuid` : Prisma.empty}
          ORDER BY course_assignment.due_at, course_assignment.id
          LIMIT ${query.limit}`,
      );
      return {
        syntheticOnly: true,
        items: rows.map(readerPresent),
        truncated: rows.length === query.limit,
      };
    });
  }

  /**
   * A single assignment the caller may read, with their own effective deadline.
   * A guessed identifier outside the caller's scope is a denial, not a
   * disclosure, and a missing row produces the same denial.
   */
  async detail(session: AuthenticatedMfa, id: string) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const rows = await transaction.$queryRaw<
        (AssignmentRow & {
          enrollmentId: string | null;
          extensionId: string | null;
          extendedDueAt: Date | null;
        })[]
      >(
        Prisma.sql`SELECT ${assignmentColumns},
            own.id AS "enrollmentId", own_extension.id AS "extensionId",
            own_extension.new_due_at AS "extendedDueAt"
          FROM assignment course_assignment
          ${assignmentJoins}
          LEFT JOIN enrollment own ON own.offering_id = course_assignment.offering_id
            AND own.person_id = ${actor.personId}::uuid AND own.status = 'ENROLLED'
          LEFT JOIN extension own_extension
            ON own_extension.assignment_id = course_assignment.id
            AND own_extension.enrollment_id = own.id
          WHERE course_assignment.id = ${id}::uuid
          AND course_offering.status <> 'ARCHIVED'
          AND ${this.readerPredicate(session, actor)}`,
      );
      // Only the caller's own enrollment joins here. A teaching reader has none,
      // so they see the base deadline and never a student's extension.
      const row = rows[0];
      if (!row) {
        await this.deny('assignment.read.denied', actor.userId, id);
        throw new ForbiddenException();
      }
      return readerPresent(row);
    });
  }

  /**
   * Author listing: the assignments of offerings the caller currently teaches,
   * including their extensions, plus the live roster of each listed offering so
   * the extension form can only ever name a student of that very delivery. The
   * roster carries the account id already bound to the offering; it is not an
   * account directory and cannot be queried for an arbitrary address.
   */
  async managed(
    session: AuthenticatedMfa,
    query: { offeringId?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      // The management predicate is written against an inner alias distinct from
      // every outer alias, so it can be applied to the assignment join and to the
      // offering list without either query shadowing the other.
      const predicate = (
        offeringIdExpression: Prisma.Sql,
        orgUnitIdExpression: Prisma.Sql,
      ) => Prisma.sql`EXISTS (
        SELECT 1 FROM user_account account
        JOIN mfa_challenge challenge ON challenge.user_id = account.id
        JOIN totp_factor factor ON factor.user_id = account.id
        JOIN role_assignment role_assignment ON role_assignment.user_id = account.id
        JOIN role ON role.id = role_assignment.role_id
        JOIN permission_grant permission ON permission.assignment_id = role_assignment.id
        JOIN permission_offering scoped_offering
          ON scoped_offering.id = ${offeringIdExpression}
          AND scoped_offering.org_unit_id = ${orgUnitIdExpression}
        WHERE ${authorityFor(this.sessionActor(session), managedGrantPairs)}
        AND ${scopeBranches(offeringIdExpression, orgUnitIdExpression)}
        AND ${membership(actor, roleKind(teachingKind), offeringIdExpression)}
      )`;
      const rows = await transaction.$queryRaw<AssignmentRow[]>(
        Prisma.sql`SELECT ${assignmentColumns} FROM assignment course_assignment
          ${assignmentJoins}
          WHERE ${predicate(
            Prisma.sql`course_assignment.offering_id`,
            Prisma.sql`course_offering.org_unit_id`,
          )}
          AND course_offering.status <> 'ARCHIVED'
          ${query.offeringId ? Prisma.sql`AND course_assignment.offering_id = ${query.offeringId}::uuid` : Prisma.empty}
          ORDER BY course_assignment.due_at, course_assignment.id
          LIMIT ${query.limit}`,
      );
      const offerings = await transaction.$queryRaw<
        {
          id: string;
          courseCode: string;
          sectionCode: string;
          termCode: string;
          status: string;
        }[]
      >(
        Prisma.sql`SELECT course_offering.id, course.code AS "courseCode",
            course_offering.section_code AS "sectionCode", term.code AS "termCode",
            course_offering.status::text AS status
          FROM offering course_offering
          JOIN course ON course.id = course_offering.course_id
          JOIN academic_term term ON term.id = course_offering.term_id
          WHERE course_offering.status <> 'ARCHIVED'
          AND ${predicate(
            Prisma.sql`course_offering.id`,
            Prisma.sql`course_offering.org_unit_id`,
          )}
          ORDER BY course.code, course_offering.section_code LIMIT 50`,
      );
      const extensions = rows.length
        ? await transaction.$queryRaw<
            (ExtensionRow & { displayName: string })[]
          >(
            Prisma.sql`SELECT ${extensionColumns},
                person.display_name AS "displayName"
              FROM extension
              JOIN person ON person.id = extension.person_id
              WHERE extension.assignment_id IN (${Prisma.join(
                rows.map((row) => Prisma.sql`${row.id}::uuid`),
              )})
              ORDER BY extension.new_due_at, extension.id LIMIT 500`,
          )
        : [];
      // Only people currently enrolled in a listed offering appear, so an
      // extension form can never name a student outside the delivery.
      const offeringIds = offerings.map((offering) => offering.id);
      const roster = offeringIds.length
        ? await transaction.$queryRaw<
            {
              offeringId: string;
              enrollmentId: string;
              userId: string;
              displayName: string;
            }[]
          >(
            Prisma.sql`SELECT enrollment.offering_id AS "offeringId",
                enrollment.id AS "enrollmentId", enrollment.user_id AS "userId",
                person.display_name AS "displayName"
              FROM enrollment
              JOIN person ON person.id = enrollment.person_id
              WHERE enrollment.offering_id IN (${Prisma.join(
                offeringIds.map((id) => Prisma.sql`${id}::uuid`),
              )})
              AND enrollment.status = 'ENROLLED'
              ORDER BY person.display_name, enrollment.id LIMIT 500`,
          )
        : [];
      return {
        syntheticOnly: true,
        // Explicit capability rather than a UI inference from an empty list: a
        // reader who holds no assignment/extension authority at all is not shown
        // a management surface, while a teacher who simply has no delivery yet
        // still sees the explanation instead of a silently missing page.
        manageable: offerings.length > 0,
        items: rows.map((row) => ({
          ...present(row),
          extensions: extensions
            .filter((extension) => extension.assignmentId === row.id)
            .map((extension) => ({
              ...extension,
              newDueDisplay: formatInstant(extension.newDueAt, row.dueTimeZone),
            })),
        })),
        offerings,
        roster,
        truncated: rows.length === query.limit,
      };
    });
  }

  /**
   * Assignment creation. Authority is checked twice over: the reviewed action
   * grant in an exact scope, and a live teaching duty in the same offering. The
   * offering is share-locked so a concurrent archival cannot interleave.
   */
  async create(
    session: AuthenticatedMfa,
    input: {
      offeringId: string;
      title: string;
      instructions?: string;
      dueAt: string;
      dueTimeZone: string;
      maxScore: number;
    },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const offering = (
        await transaction.$queryRaw<{ id: string; status: string }[]>`
          SELECT id, status FROM offering
          WHERE id = ${input.offeringId}::uuid FOR SHARE`
      )[0];
      if (!offering) throw new ForbiddenException();
      if (
        !(await this.authoringAllowed(
          transaction,
          session,
          actor,
          offering.id,
          'assignment.create',
        ))
      )
        await this.deny('assignment.created.denied', actor.userId);
      if (!assignmentMutationAllowed(offering.status, 'create'))
        throw new ConflictException(
          'This offering does not accept new assignments',
        );
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO assignment(id,offering_id,title,instructions_plaintext,
            due_at,due_time_zone,max_score,created_by,updated_by)
          VALUES (${id}::uuid,${input.offeringId}::uuid,${input.title},
            ${input.instructions ?? ''},${input.dueAt}::timestamptz,
            ${input.dueTimeZone},${input.maxScore},${actor.userId}::uuid,
            ${actor.userId}::uuid)`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /archived offerings are read-only|valid IANA|check constraint/i.test(
            message,
          )
        )
          throw new BadRequestException();
        throw error;
      }
      await this.success(transaction, 'assignment.created', actor.userId, id);
      return this.find(transaction, id);
    });
  }

  /**
   * Resolves the assignment an edit would touch, locks its offering, and checks
   * authority against the owning offering. A missing row denies without
   * confirming existence.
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
        { id: string; offeringId: string; status: string }[]
      >`SELECT course_assignment.id,
          course_assignment.offering_id AS "offeringId", offering.status
        FROM assignment course_assignment
        JOIN offering ON offering.id = course_assignment.offering_id
        WHERE course_assignment.id = ${id}::uuid`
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

  /**
   * Assignment edit. Takes the shared assignment lock first, so a maximum-score
   * change strictly serializes with this slice's extension writes and with the
   * later drafting/publication flows. Version, offering state and the first
   * publication marker are all re-checked under that lock.
   */
  async update(
    session: AuthenticatedMfa,
    id: string,
    input: {
      title?: string;
      instructions?: string;
      dueAt?: string;
      dueTimeZone?: string;
      maxScore?: number;
      expectedVersion: number;
    },
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.editable(
        transaction,
        session,
        id,
        'assignment.edit',
      );
      // The one shared serialization point. Everything below is read under it.
      const state = await lockAssignment(transaction, id);
      if (!state) throw new ForbiddenException();
      if (state.version !== input.expectedVersion)
        throw new ConflictException();
      if (!assignmentMutationAllowed(current.status, 'edit'))
        throw new ConflictException(
          'This offering does not accept assignment edits',
        );
      if (
        input.maxScore !== undefined &&
        maximumFrozen(state.resultsPublishedAt)
      )
        throw new ConflictException(
          'The maximum score is frozen after the first publication',
        );
      if (input.dueAt !== undefined && deadlineFrozen(state.resultsPublishedAt))
        throw new ConflictException(
          'The deadline cannot be reinterpreted after the first publication',
        );
      if (input.maxScore !== undefined) {
        // A maximum-score change requires its own reviewed action, so winning the
        // race is not the same thing as holding the authority to change the
        // denominator.
        if (
          !(await this.authoringAllowed(
            transaction,
            session,
            actor,
            current.offeringId,
            'assignment.maximum.change',
          ))
        )
          await this.deny('assignment.maximum.denied', actor.userId, id);
      }
      try {
        await transaction.$executeRaw`
          UPDATE assignment SET
            title = COALESCE(${input.title ?? null}, title),
            instructions_plaintext = COALESCE(${input.instructions ?? null}, instructions_plaintext),
            due_at = COALESCE(${input.dueAt ?? null}::timestamptz, due_at),
            due_time_zone = COALESCE(${input.dueTimeZone ?? null}, due_time_zone),
            max_score = COALESCE(${input.maxScore ?? null}, max_score),
            updated_by = ${actor.userId}::uuid
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /frozen after the first publication|cannot be reinterpreted|valid IANA|check constraint/i.test(
            message,
          )
        )
          throw new ConflictException();
        throw error;
      }
      // Assessment-affecting edits are themselves eligibility-affecting: they
      // advance the shared revision so any draft bound to the old one is stale.
      // The row guard already advanced it for a due/max change, so this call is
      // conditional and never double-bumps.
      if (input.maxScore !== undefined || input.dueAt !== undefined)
        await advanceEligibilityVersion(
          transaction,
          id,
          state.eligibilityVersion,
        );
      await this.success(transaction, 'assignment.updated', actor.userId, id);
      return this.find(transaction, id);
    });
  }

  /**
   * Records one student's extension. The enrollment is resolved from the exact
   * assignment's offering, so a caller cannot name an enrollment in another
   * delivery even if they control that delivery too; the database refuses the
   * cross-offering and wrong-student pairs independently.
   */
  async recordExtension(
    session: AuthenticatedMfa,
    assignmentId: string,
    input: { enrollmentId: string; newDueAt: string; reason: string },
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.editable(
        transaction,
        session,
        assignmentId,
        'extension.record',
      );
      const state = await lockAssignment(transaction, assignmentId);
      if (!state) throw new ForbiddenException();
      if (!assignmentMutationAllowed(current.status, 'extend'))
        throw new ConflictException(
          'This offering does not accept extension changes',
        );
      if (deadlineFrozen(state.resultsPublishedAt))
        throw new ConflictException(
          'Extensions cannot be recorded after the first publication',
        );
      // The exact enrollment of this exact offering, restricted to a live
      // enrollment whose person is not the acting person (no self-extension).
      const target = (
        await transaction.$queryRaw<
          { id: string; personId: string }[]
        >`SELECT id, person_id AS "personId" FROM enrollment
          WHERE id = ${input.enrollmentId}::uuid
          AND offering_id = ${current.offeringId}::uuid
          AND status = 'ENROLLED' FOR UPDATE`
      )[0];
      if (!target || target.personId === actor.personId) {
        await this.deny(
          'extension.recorded.denied',
          actor.userId,
          assignmentId,
        );
        throw new ForbiddenException();
      }
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO extension(id,assignment_id,enrollment_id,offering_id,person_id,
            new_due_at,reason,created_by,changed_by)
          VALUES (${id}::uuid,${assignmentId}::uuid,${target.id}::uuid,
            ${current.offeringId}::uuid,${target.personId}::uuid,
            ${input.newDueAt}::timestamptz,${input.reason},
            ${actor.userId}::uuid,${actor.userId}::uuid)`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key/i.test(message))
          throw new ConflictException(
            'This student already has an extension for this assignment',
          );
        if (
          /after the assignment deadline|one-year bound|live enrollment|read-only for extensions|after the first publication/i.test(
            message,
          )
        )
          throw new BadRequestException();
        throw error;
      }
      await advanceEligibilityVersion(
        transaction,
        assignmentId,
        state.eligibilityVersion,
      );
      await this.success(transaction, 'extension.recorded', actor.userId, id);
      const rows = await transaction.$queryRaw<ExtensionRow[]>(
        Prisma.sql`SELECT ${extensionColumns} FROM extension
          WHERE extension.id = ${id}::uuid`,
      );
      return {
        ...rows[0],
        newDueDisplay: formatInstant(rows[0]!.newDueAt, state.dueTimeZone),
        assignment: await this.find(transaction, assignmentId),
      };
    });
  }

  /**
   * Edits an existing extension's deadline or reason. The composite identity is
   * immutable; only the values and the version move. Two concurrent edits of the
   * same extension serialize on the assignment lock and the row update, so
   * exactly one wins and the loser sees `409` rather than a silent overwrite.
   */
  async updateExtension(
    session: AuthenticatedMfa,
    assignmentId: string,
    extensionId: string,
    input: { newDueAt: string; reason: string; expectedVersion: number },
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.editable(
        transaction,
        session,
        assignmentId,
        'extension.record',
      );
      const state = await lockAssignment(transaction, assignmentId);
      if (!state) throw new ForbiddenException();
      const existing = (
        await transaction.$queryRaw<{ version: number }[]>`
          SELECT version FROM extension
          WHERE id = ${extensionId}::uuid
          AND assignment_id = ${assignmentId}::uuid FOR UPDATE`
      )[0];
      if (!existing) throw new ForbiddenException();
      if (!assignmentMutationAllowed(current.status, 'extend'))
        throw new ConflictException(
          'This offering does not accept extension changes',
        );
      if (deadlineFrozen(state.resultsPublishedAt))
        throw new ConflictException(
          'Extensions cannot be recorded after the first publication',
        );
      if (existing.version !== input.expectedVersion)
        throw new ConflictException();
      try {
        await transaction.$executeRaw`
          UPDATE extension SET new_due_at = ${input.newDueAt}::timestamptz,
            reason = ${input.reason}, changed_by = ${actor.userId}::uuid
          WHERE id = ${extensionId}::uuid
          AND assignment_id = ${assignmentId}::uuid
          AND version = ${input.expectedVersion}`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /after the assignment deadline|one-year bound|read-only for extensions|after the first publication/i.test(
            message,
          )
        )
          throw new BadRequestException();
        throw error;
      }
      await advanceEligibilityVersion(
        transaction,
        assignmentId,
        state.eligibilityVersion,
      );
      await this.success(
        transaction,
        'extension.updated',
        actor.userId,
        extensionId,
      );
      const rows = await transaction.$queryRaw<ExtensionRow[]>(
        Prisma.sql`SELECT ${extensionColumns} FROM extension
          WHERE extension.id = ${extensionId}::uuid`,
      );
      return {
        ...rows[0],
        newDueDisplay: formatInstant(rows[0]!.newDueAt, state.dueTimeZone),
      };
    });
  }
}
