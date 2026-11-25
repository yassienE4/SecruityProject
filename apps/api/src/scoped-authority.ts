import { Prisma } from './generated/prisma/client';
import { isRoleActionAllowed } from './permission-catalog';

/**
 * The one implementation of "may this session do this to this offering?".
 *
 * Every scoped academic surface (assignments, extensions, private-file intake,
 * submission attempts and marking inspection) needs the same three facts and
 * must not re-derive them differently:
 *
 * 1. a live session with durable verified MFA inside a current challenge window;
 * 2. an unrevoked, currently-valid grant for the *exact* action and resource
 *    kind, on a role the reviewed catalog makes eligible for that action;
 * 3. a live membership row (`permission_relationship`) of the kind the role
 *    requires in that exact offering.
 *
 * Scope is explicit and never inherited: `UNIVERSITY` covers every delivery,
 * `OFFERING` covers exactly that projection, and `ORG_UNIT` covers the
 * offering's owning unit or an explicit `permission_organization_scope` row.
 * The movable hierarchy is never walked.
 *
 * This module is deliberately free of controller/service state: it returns SQL
 * fragments so each caller can point them at its own outer aliases while the
 * *rule* stays written once.
 */

export type SessionActor = {
  userId: string;
  authVersion: number;
  challengeId: string;
};

export type Actor = { userId: string; personId: string };

export type GrantPair = { action: string; kind: string };

/**
 * The one resource kind every submission-attempt surface reads and writes.
 *
 * `permission_resource.kind` is constrained to `learning | grade | attempt`, so
 * `attempt` is the only kind that can back a real record; naming it once keeps
 * the intake predicate, the attempt predicates and
 * `privilegePermissionKind()` from drifting into kinds that no grant can carry.
 */
export const attemptResourceKind = 'attempt';

export const candidateRoles = [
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

export function rolesFor(action: string) {
  return candidateRoles.filter((role) => isRoleActionAllowed(role, action));
}

/**
 * The relationship kind that binds a role to an offering for *authoring*
 * academic configuration. Assignment setup and extension recording are teaching
 * work, so the actor needs a live TEACHING duty in the exact offering — an
 * offering-scoped grant that outlives the duty is not enough.
 */
export const teachingKind: Record<string, string | undefined> = {
  instructor: 'TEACHING',
  teaching_assistant: 'TEACHING',
  course_coordinator: 'TEACHING',
};

/**
 * The relationship kind that binds a role to an offering for *reading* its own
 * records: a live ENROLLMENT row for a student and the teaching duty kinds for
 * staff who may read their own scoped configuration.
 */
export const readerKind: Record<string, string | undefined> = {
  student: 'ENROLLMENT',
  instructor: 'TEACHING',
  teaching_assistant: 'TEACHING',
  course_coordinator: 'TEACHING',
};

/**
 * Session and grant conditions shared by every scoped academic check.
 *
 * `authorityFor` accepts several `(action, kind)` pairs so a read/author surface
 * can admit any one of them without inventing a union role rule: each arm checks
 * that the *matched* action is one the reviewer's catalog makes this role
 * eligible for, so a role holding an unrelated grant authorizes nothing.
 */
export function authorityFor(actor: SessionActor, pairs: readonly GrantPair[]) {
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

export function authority(actor: SessionActor, action: string, kind: string) {
  return authorityFor(actor, [{ action, kind }]);
}

/**
 * Scope branches for an offering: university-wide covers every delivery, an
 * offering assignment covers exactly that projection, and an organization
 * assignment covers the offering's owning unit directly or through an explicit
 * `permission_organization_scope` row.
 *
 * Both arguments are SQL expressions supplied by the caller, so the first
 * branch (an offering-scoped role assignment) and the organization branch (the
 * offering's owning unit) can be pointed at the same outer row under whatever
 * alias that query uses. Inside a predicate the local aliases are `role_assignment`
 * and `offering`, matching `authorityFor` and the membership join below.
 */
export function scopeBranches(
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
export function membership(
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

/**
 * A linked-person conflict check: the acting person must hold no live
 * `ENROLLMENT` of their own in this offering.
 *
 * A teaching duty and a student enrollment can legitimately coexist (a TA who
 * is also taking the module), but the combination must not become a path to
 * inspecting or reading *any* attempt in that delivery — otherwise the actor
 * could read their own attempt as staff, and their marking would not be
 * independent. The private-file download rule already applies exactly this
 * exclusion; naming it once keeps the two surfaces from drifting.
 */
export function conflictFree(actor: Actor, offeringExpression: Prisma.Sql) {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM permission_relationship conflict
    WHERE conflict.person_id = ${actor.personId}::uuid
    AND conflict.offering_id = ${offeringExpression}
    AND conflict.kind = 'ENROLLMENT'
    AND conflict.revoked_at IS NULL
    AND conflict.valid_from <= statement_timestamp()
    AND (conflict.valid_until IS NULL OR conflict.valid_until > statement_timestamp())
  )`;
}

/**
 * The duties that let a role act in one delivery. A role may be held far more
 * widely than its duty: a department-wide instructor who is only a teaching
 * assistant *here* acts here as a teaching assistant (F10). The instructor duty
 * covers assistant work; nothing covers upwards.
 */
const roleDuties: Record<string, readonly string[] | undefined> = {
  instructor: ['INSTRUCTOR'],
  teaching_assistant: ['TEACHING_ASSISTANT', 'INSTRUCTOR'],
  course_coordinator: ['COORDINATOR'],
};

/**
 * A live TEACHING relationship is written by `teaching_assignment_guard` together
 * with the row that names its duty. A relationship with no such row has no duty
 * to contradict the role.
 */
function dutyMatches(role: string) {
  const duties = roleDuties[role];
  if (!duties) return Prisma.sql`true`;
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM teaching_assignment duty
    WHERE duty.relationship_id = relationship.id
    AND duty.duty NOT IN (${Prisma.join([...duties])}))`;
}

export function roleKind(mapping: Record<string, string | undefined>) {
  const arms = Object.entries(mapping)
    .filter(([, kind]) => kind)
    .map(
      ([role, kind]) =>
        Prisma.sql`(role.code = ${role} AND relationship.kind = ${kind as string}
          AND ${kind === 'TEACHING' ? dutyMatches(role) : Prisma.sql`true`})`,
    );
  return arms.length ? Prisma.join(arms, ' OR ') : Prisma.sql`false`;
}

/**
 * The predicate for "this session may read this offering's own records through
 * exactly this action". The caller supplies the SQL expression naming the
 * offering, so the same rule serves an assignment join, a receipt row and a
 * marking listing without a second copy drifting from it.
 *
 * `kinds` defaults to the reader mapping; a student-only action passes an
 * explicit mapping so the membership kind cannot be widened by another role.
 */
export function academicPredicate(
  session: SessionActor,
  actor: Actor,
  pairs: readonly GrantPair[],
  offeringExpression: Prisma.Sql,
  kinds: Record<string, string | undefined> = readerKind,
) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM user_account account
    JOIN mfa_challenge challenge ON challenge.user_id = account.id
    JOIN totp_factor factor ON factor.user_id = account.id
    JOIN role_assignment role_assignment ON role_assignment.user_id = account.id
    JOIN role ON role.id = role_assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = role_assignment.id
    JOIN permission_offering offering ON offering.id = ${offeringExpression}
    WHERE ${authorityFor(session, pairs)}
    AND (role_assignment.scope_type IN ('UNIVERSITY', 'SELF') OR ${scopeBranches()})
    AND ${membership(actor, roleKind(kinds))}
  )`;
}

export function academicReaderPredicate(
  session: SessionActor,
  actor: Actor,
  action: string,
  kind: string,
  offeringExpression: Prisma.Sql,
) {
  return academicPredicate(
    session,
    actor,
    [{ action, kind }],
    offeringExpression,
  );
}

/**
 * The predicate for "this session may act on this offering's records as staff:
 * any one of these narrow grants in a covering scope **and** a live teaching
 * duty in the same delivery". Each arm still carries its own catalog role check,
 * so this is a union of narrow grants, not a widening.
 */
export function academicStaffPredicate(
  session: SessionActor,
  actor: Actor,
  pairs: readonly GrantPair[],
  offeringExpression: Prisma.Sql,
) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM user_account account
    JOIN mfa_challenge challenge ON challenge.user_id = account.id
    JOIN totp_factor factor ON factor.user_id = account.id
    JOIN role_assignment role_assignment ON role_assignment.user_id = account.id
    JOIN role ON role.id = role_assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = role_assignment.id
    JOIN permission_offering offering ON offering.id = ${offeringExpression}
    WHERE ${authorityFor(session, pairs)}
    AND ${scopeBranches()}
    AND ${membership(actor, roleKind(teachingKind))}
  )`;
}

/**
 * Staff *reading* of student records in an offering: a live teaching duty and a
 * covering narrow grant, **and** no enrollment of the acting person in that same
 * delivery.
 *
 * The extra term is what stops a person who holds both a duty and an enrollment
 * (a TA taking the module) from using their staff grant to read their own
 * attempt, or any attempt in a delivery they are assessed in. Authoring
 * assignments and extensions carries the same term (see `AssignmentService`).
 */
export function academicStaffReaderPredicate(
  session: SessionActor,
  actor: Actor,
  pairs: readonly GrantPair[],
  offeringExpression: Prisma.Sql,
) {
  return Prisma.sql`(${academicStaffPredicate(session, actor, pairs, offeringExpression)}
    AND ${conflictFree(actor, Prisma.sql`${offeringExpression}`)})`;
}

/**
 * The predicate for "this session may report on this offering through exactly
 * this action".
 *
 * Reporting is not teaching. An academic manager with a delegated organization or
 * university scope holds oversight *because of the delegation*, and requiring a
 * teaching duty in every delivery would make the action unusable for the role the
 * catalog grants it to. A teacher, by contrast, only reports on a delivery they
 * actually teach. Both arms therefore check the same grant/scope/catalog rule and
 * differ only in the relationship they require:
 *
 *   * the acting person has a live teaching duty in the exact delivery, **or**
 *   * the matched grant sits on an `academic_manager` assignment, where the
 *     delegated scope itself is the authority.
 *
 * The conflict term applies to both: a person assessed in a delivery must not use
 * an oversight grant to read their own cohort, exactly as the staff reader rule
 * already says for marking and amendment review.
 */
export function reportingPredicate(
  session: SessionActor,
  actor: Actor,
  pairs: readonly GrantPair[],
  offeringExpression: Prisma.Sql,
) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM user_account account
    JOIN mfa_challenge challenge ON challenge.user_id = account.id
    JOIN totp_factor factor ON factor.user_id = account.id
    JOIN role_assignment role_assignment ON role_assignment.user_id = account.id
    JOIN role ON role.id = role_assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = role_assignment.id
    JOIN permission_offering offering ON offering.id = ${offeringExpression}
    WHERE ${authorityFor(session, pairs)}
    AND ${scopeBranches()}
    AND (${membership(actor, roleKind(teachingKind))} OR role.code = 'academic_manager')
    AND ${conflictFree(actor, Prisma.sql`offering.id`)}
  )`;
}

/** A safe, bounded extraction of a database constraint message. */
export function constraintMessage(error: unknown) {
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

/**
 * "Does this *account* currently hold this staff authority in this offering?"
 *
 * This is the same grant/duty/conflict rule as `academicStaffReaderPredicate`,
 * but it deliberately does **not** read a session: it answers the question asked
 * about *another* person at commit time — "does the person who requested this
 * amendment still hold the authority they requested it under?" — where requiring
 * that person's live MFA challenge would be wrong, because they are not making
 * this request now. It still requires an active account and a live, unrevoked
 * grant on a catalog-eligible role plus a live teaching duty and no enrollment in
 * the delivery, so a revoked delegation, an ended duty, a disabled account or a
 * role the reviewed catalog does not make eligible all answer `false`.
 */
export function currentStaffAuthority(
  userId: string,
  personId: string,
  pairs: readonly GrantPair[],
  offeringExpression: Prisma.Sql,
) {
  const arms = pairs
    .filter(({ action }) => rolesFor(action).length > 0)
    .map(
      ({ action, kind }) =>
        Prisma.sql`(permission.action = ${action} AND permission.resource_kind = ${kind}
          AND role.code IN (${Prisma.join(rolesFor(action))}))`,
    );
  if (!arms.length) return Prisma.sql`false`;
  return Prisma.sql`EXISTS (
    SELECT 1 FROM user_account authority_account
    JOIN role_assignment authority_assignment ON authority_assignment.user_id = authority_account.id
    JOIN role ON role.id = authority_assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = authority_assignment.id
    JOIN permission_offering offering ON offering.id = ${offeringExpression}
    WHERE authority_account.id = ${userId}::uuid
    AND authority_account.person_id = ${personId}::uuid
    AND authority_account.status = 'ACTIVE'
    AND authority_account.disabled_at IS NULL
    AND (${Prisma.join(arms, ' OR ')})
    AND (authority_assignment.revoked_at IS NULL AND authority_assignment.valid_from <= statement_timestamp())
    AND (authority_assignment.valid_until IS NULL OR authority_assignment.valid_until > statement_timestamp())
    AND permission.revoked_at IS NULL AND permission.valid_from <= statement_timestamp()
    AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())
    AND (authority_assignment.scope_type = 'UNIVERSITY'
      OR (authority_assignment.scope_type = 'OFFERING' AND authority_assignment.offering_id = ${offeringExpression})
      OR (authority_assignment.scope_type = 'ORG_UNIT' AND (authority_assignment.org_unit_id = offering.org_unit_id
        OR EXISTS (SELECT 1 FROM permission_organization_scope organization_scope
          WHERE organization_scope.grant_id = permission.id
          AND organization_scope.org_unit_id = offering.org_unit_id))))
    AND EXISTS (
      SELECT 1 FROM permission_relationship relationship
      WHERE relationship.person_id = ${personId}::uuid
      AND relationship.offering_id = offering.id
      AND (${roleKind(teachingKind)})
      AND relationship.revoked_at IS NULL
      AND relationship.valid_from <= statement_timestamp()
      AND (relationship.valid_until IS NULL OR relationship.valid_until > statement_timestamp())
    )
    AND NOT EXISTS (
      SELECT 1 FROM permission_relationship conflict
      WHERE conflict.person_id = ${personId}::uuid
      AND conflict.offering_id = offering.id
      AND conflict.kind = 'ENROLLMENT'
      AND conflict.revoked_at IS NULL
      AND conflict.valid_from <= statement_timestamp()
      AND (conflict.valid_until IS NULL OR conflict.valid_until > statement_timestamp())
    )
  )`;
}
