import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import { isRoleActionAllowed } from './permission-catalog';
import { conflictFree } from './scoped-authority';
import {
  dutyRoles,
  lookupBudget,
  membershipMutationAllowed,
  type MembershipMutation,
  type TeachingDuty,
} from './membership-policy';

type Transaction = Prisma.TransactionClient;
type Actor = { userId: string; personId: string };
type SessionActor = Actor & { authVersion: number; challengeId: string };
type Scope = { organization?: Prisma.Sql; offering?: Prisma.Sql };

/**
 * Membership administration is its own reviewed resource kind. Enrollment and
 * teaching grants are scoped like catalog authority, but keeping the kind
 * distinct means an ordinary catalog grant can never be substituted for the
 * right to change who is a member of a delivery.
 */
const MEMBERSHIP_KIND = 'membership';
const ADMIN_ACTIONS = [
  'enrollment.enroll',
  'enrollment.withdraw',
  'teaching.assign',
  'teaching.revoke',
] as const;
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

/**
 * Mirrors PermissionsService.predicate and CatalogService.authority: active
 * account, current authentication version, durable verified MFA, one verified
 * factor, a live challenge window, an unrevoked currently valid assignment, and
 * an exact grant for this action and resource kind.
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
    AND permission.action = ${action} AND permission.resource_kind = ${MEMBERSHIP_KIND}
    AND permission.revoked_at IS NULL AND permission.valid_from <= statement_timestamp()
    AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())`;
}

/**
 * Which persisted scopes satisfy a membership request. Every branch is an
 * explicit identifier: a UNIVERSITY assignment, the exact owning organization
 * (or an explicit organization-scope snapshot), or the exact offering. The
 * movable hierarchy is never walked to infer authority.
 */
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
    const meta = error.meta as { message?: unknown };
    if (typeof meta.message === 'string') return meta.message;
  }
  return 'message' in error && typeof error.message === 'string'
    ? error.message
    : '';
}

type OfferingContext = {
  id: string;
  permissionOfferingId: string;
  orgUnitId: string;
  status: string;
};

type RosterRow = {
  id: string;
  userId: string;
  personId: string;
  displayName: string;
  email: string;
  state: string;
  duty: string | null;
  startedAt: Date;
  endedAt: Date | null;
  version: number;
};

@Injectable()
export class MembershipService {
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
   * True when the actor holds at least one membership action with any scope
   * that could apply. Used only to decide whether an empty management listing is
   * an allowed result or a denial; every listed offering is still authorized
   * individually and, more importantly, no account list is ever returned here.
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
   * Denials are recorded outside the refused transaction so the attempt survives
   * the rollback. Only safe identifiers are copied; no submitted address or body
   * is written to the audit row.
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
   * Bounds how many exact-address lookups one account may make in a window. It is
   * not the correctness control — the lookup is already exact and returns
   * nothing that distinguishes an absent account from a refused request — but it
   * makes bulk probing of the account namespace expensive and audible.
   *
   * The counter is advanced by its own statement before the caller's transaction
   * opens, on purpose: it must survive the refusal it triggers, and it must never
   * need a second pooled connection while a transaction already holds one.
   */
  private async reserveLookup(actorId: string) {
    const bucket = createHash('sha256')
      .update(`membership.lookup:${actorId}`)
      .digest('hex');
    const rows = await this.database.$queryRaw<{ attempts: number }[]>`
      INSERT INTO identity_attempt (bucket, attempts, expires_at)
      VALUES (${bucket}, 1, now() + ${lookupBudget.window}::interval)
      ON CONFLICT (bucket) DO UPDATE SET
        attempts = CASE WHEN identity_attempt.expires_at <= now() THEN 1
          ELSE LEAST(identity_attempt.attempts + 1, 1000000) END,
        expires_at = CASE WHEN identity_attempt.expires_at <= now()
          THEN now() + ${lookupBudget.window}::interval ELSE identity_attempt.expires_at END
      RETURNING attempts`;
    if (!rows[0] || rows[0].attempts > lookupBudget.attempts) {
      await this.database.auditEvent.create({
        data: {
          action: 'membership.lookup.throttled',
          actorId,
          correlationId: randomUUID(),
          outcome: 'denied',
        },
      });
      throw new HttpException(
        'Too many membership lookups',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Resolves one exact canonical address to one active account. There is no
   * listing, prefix or wildcard path: the caller must supply the whole address,
   * and an absent account produces the same generic denial as a refused one.
   */
  private async namedAccount(transaction: Transaction, email: string) {
    return (
      await transaction.$queryRaw<
        { id: string; personId: string }[]
      >`SELECT id, person_id AS "personId" FROM user_account
        WHERE email_canonical = ${email} AND status = 'ACTIVE' AND disabled_at IS NULL`
    )[0];
  }

  private async offeringContext(
    transaction: Transaction,
    session: AuthenticatedMfa,
    offeringId: string,
    action: string,
  ): Promise<{ actor: Actor; offering: OfferingContext }> {
    const actor = await this.actor(transaction, session);
    const offering = (
      await transaction.$queryRaw<OfferingContext[]>`
        SELECT id, permission_offering_id AS "permissionOfferingId",
          org_unit_id AS "orgUnitId", status FROM offering
        WHERE id = ${offeringId}::uuid FOR UPDATE`
    )[0];
    if (!offering) return this.deny('membership.denied', actor.userId);
    if (
      !(await this.allowed(transaction, session, action, {
        organization: Prisma.sql`${offering.orgUnitId}::uuid`,
        offering: Prisma.sql`${offering.permissionOfferingId}::uuid`,
      }))
    )
      return this.deny('membership.denied', actor.userId, offeringId);
    // A person assessed in a delivery does not administer who teaches or studies
    // in it, whatever scope they hold (F16).
    const independent = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT ${conflictFree(actor, Prisma.sql`${offering.permissionOfferingId}::uuid`)} AS allowed`,
    );
    if (independent[0]?.allowed !== true)
      return this.deny('membership.denied', actor.userId, offeringId);
    const mutation = action.split('.')[1] as MembershipMutation;
    if (!membershipMutationAllowed(offering.status, mutation))
      throw new ConflictException();
    return { actor, offering };
  }

  /**
   * Self view plus the offerings this actor may administer. Deliberately no
   * account collection: the only people named here are the actor's own
   * memberships, and the offerings are reference data, never other accounts.
   */
  async view(session: AuthenticatedMfa) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const enrollments = await transaction.$queryRaw<
        {
          id: string;
          offeringId: string;
          courseCode: string;
          sectionCode: string;
          termCode: string;
          status: string;
          enrolledAt: Date;
          withdrawnAt: Date | null;
          version: number;
        }[]
      >`SELECT enrollment.id, enrollment.offering_id AS "offeringId",
          course.code AS "courseCode", offering.section_code AS "sectionCode",
          term.code AS "termCode", enrollment.status,
          enrollment.enrolled_at AS "enrolledAt",
          enrollment.withdrawn_at AS "withdrawnAt", enrollment.version
        FROM enrollment
        JOIN offering ON offering.id = enrollment.offering_id
        JOIN course ON course.id = offering.course_id
        JOIN academic_term term ON term.id = offering.term_id
        WHERE enrollment.person_id = ${actor.personId}::uuid
        ORDER BY enrollment.enrolled_at DESC LIMIT 100`;
      const teaching = await transaction.$queryRaw<
        {
          id: string;
          offeringId: string;
          courseCode: string;
          sectionCode: string;
          duty: string;
          assignedAt: Date;
          revokedAt: Date | null;
          version: number;
        }[]
      >`SELECT assignment.id, assignment.offering_id AS "offeringId",
          course.code AS "courseCode", offering.section_code AS "sectionCode",
          assignment.duty, assignment.assigned_at AS "assignedAt",
          assignment.revoked_at AS "revokedAt", assignment.version
        FROM teaching_assignment assignment
        JOIN offering ON offering.id = assignment.offering_id
        JOIN course ON course.id = offering.course_id
        WHERE assignment.person_id = ${actor.personId}::uuid
        ORDER BY assignment.assigned_at DESC LIMIT 100`;
      const manageable = (await this.anyGrant(
        transaction,
        session,
        ADMIN_ACTIONS,
      ))
        ? await transaction.$queryRaw<
            {
              id: string;
              courseCode: string;
              sectionCode: string;
              termCode: string;
              status: string;
            }[]
          >(Prisma.sql`SELECT offering.id, course.code AS "courseCode",
              offering.section_code AS "sectionCode", term.code AS "termCode",
              offering.status
            FROM offering JOIN course ON course.id = offering.course_id
            JOIN academic_term term ON term.id = offering.term_id
            WHERE ${predicate(
              this.sessionActor(session),
              'enrollment.enroll',
              rolesFor('enrollment.enroll'),
              {
                organization: Prisma.sql`offering.org_unit_id`,
                offering: Prisma.sql`offering.permission_offering_id`,
              },
            )}
            OR ${predicate(
              this.sessionActor(session),
              'teaching.assign',
              rolesFor('teaching.assign'),
              {
                organization: Prisma.sql`offering.org_unit_id`,
                offering: Prisma.sql`offering.permission_offering_id`,
              },
            )}
            ORDER BY term.starts_at DESC, course.code LIMIT 100`)
        : [];
      return { syntheticOnly: true, enrollments, teaching, manageable };
    });
  }

  /**
   * The roster of one offering, for actors who hold a membership action on that
   * exact offering. Rows come from `enrollment`/`teaching_assignment`, so only
   * people already bound to the offering can appear; there is no account table
   * scan here and no way to ask whether an arbitrary address has an account.
   */
  async roster(
    session: AuthenticatedMfa,
    offeringId: string,
    filter: { status?: 'ENROLLED' | 'WITHDRAWN'; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const offering = (
        await transaction.$queryRaw<OfferingContext[]>`
          SELECT id, permission_offering_id AS "permissionOfferingId",
            org_unit_id AS "orgUnitId", status FROM offering
          WHERE id = ${offeringId}::uuid`
      )[0];
      if (!offering) return this.deny('membership.roster.denied', actor.userId);
      const scope = {
        organization: Prisma.sql`${offering.orgUnitId}::uuid`,
        offering: Prisma.sql`${offering.permissionOfferingId}::uuid`,
      };
      const arms: Prisma.Sql[] = [];
      for (const action of ADMIN_ACTIONS)
        if (rolesFor(action).length)
          arms.push(
            predicate(
              this.sessionActor(session),
              action,
              rolesFor(action),
              scope,
            ),
          );
      const permitted =
        arms.length > 0 &&
        (
          await transaction.$queryRaw<{ allowed: boolean }[]>(
            Prisma.sql`SELECT (${Prisma.join(arms, ' OR ')}) AS allowed`,
          )
        )[0]?.allowed === true;
      if (!permitted)
        return this.deny('membership.roster.denied', actor.userId, offeringId);
      const students = await transaction.$queryRaw<RosterRow[]>(
        Prisma.sql`SELECT enrollment.id, enrollment.user_id AS "userId",
            enrollment.person_id AS "personId", person.display_name AS "displayName",
            account.email_canonical AS email, enrollment.status AS state,
            NULL::varchar AS duty, enrollment.enrolled_at AS "startedAt",
            enrollment.withdrawn_at AS "endedAt", enrollment.version
          FROM enrollment
          JOIN person ON person.id = enrollment.person_id
          JOIN user_account account ON account.id = enrollment.user_id
          WHERE enrollment.offering_id = ${offeringId}::uuid
          ${filter.status ? Prisma.sql`AND enrollment.status = ${filter.status}` : Prisma.empty}
          ORDER BY enrollment.enrolled_at DESC LIMIT ${filter.limit}`,
      );
      const staff = await transaction.$queryRaw<RosterRow[]>(
        Prisma.sql`SELECT assignment.id, assignment.user_id AS "userId",
            assignment.person_id AS "personId", person.display_name AS "displayName",
            account.email_canonical AS email,
            CASE WHEN assignment.revoked_at IS NULL THEN 'ASSIGNED' ELSE 'REVOKED' END AS state,
            assignment.duty, assignment.assigned_at AS "startedAt",
            assignment.revoked_at AS "endedAt", assignment.version
          FROM teaching_assignment assignment
          JOIN person ON person.id = assignment.person_id
          JOIN user_account account ON account.id = assignment.user_id
          WHERE assignment.offering_id = ${offeringId}::uuid
          ORDER BY assignment.assigned_at DESC LIMIT ${filter.limit}`,
      );
      return {
        syntheticOnly: true,
        offering: {
          id: offering.id,
          status: offering.status,
          withdrawable: membershipMutationAllowed(offering.status, 'withdraw'),
        },
        enrollments: students,
        teaching: staff,
        truncated:
          students.length === filter.limit || staff.length === filter.limit,
      };
    });
  }

  async enroll(session: AuthenticatedMfa, offeringId: string, email: string) {
    // Charged before the transaction opens: the counter must outlive a refused
    // request, and an open transaction must not need a second pooled connection.
    await this.reserveLookup(session.userId);
    return this.transaction(async (transaction) => {
      const { actor } = await this.offeringContext(
        transaction,
        session,
        offeringId,
        'enrollment.enroll',
      );
      const account = await this.namedAccount(transaction, email);
      if (!account || account.personId === actor.personId)
        return this.deny('enrollment.denied', actor.userId, offeringId);
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO enrollment(id,relationship_id,offering_id,user_id,person_id,changed_by)
          VALUES (${id}::uuid,${randomUUID()}::uuid,${offeringId}::uuid,
            ${account.id}::uuid,${account.personId}::uuid,${actor.userId}::uuid)`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key/i.test(message)) throw new ConflictException();
        if (/immutable|starts enrolled|requires an existing/i.test(message))
          throw new BadRequestException();
        throw error;
      }
      await this.success(transaction, 'enrollment.enrolled', actor.userId, id);
      return (
        await transaction.$queryRaw<
          {
            id: string;
            offeringId: string;
            userId: string;
            status: string;
            enrolledAt: Date;
            version: number;
          }[]
        >`SELECT id, offering_id AS "offeringId", user_id AS "userId", status,
            enrolled_at AS "enrolledAt", version FROM enrollment WHERE id = ${id}::uuid`
      )[0];
    });
  }

  async withdraw(
    session: AuthenticatedMfa,
    offeringId: string,
    enrollmentId: string,
    expectedVersion: number,
  ) {
    return this.transaction(async (transaction) => {
      const { actor } = await this.offeringContext(
        transaction,
        session,
        offeringId,
        'enrollment.withdraw',
      );
      const row = (
        await transaction.$queryRaw<
          { status: string; version: number; personId: string }[]
        >`SELECT status, version, person_id AS "personId" FROM enrollment
          WHERE id = ${enrollmentId}::uuid AND offering_id = ${offeringId}::uuid
          FOR UPDATE`
      )[0];
      if (!row || row.personId === actor.personId)
        return this.deny(
          'enrollment.withdrawal.denied',
          actor.userId,
          enrollmentId,
        );
      if (row.status !== 'ENROLLED')
        throw new ConflictException('Enrollment is already withdrawn');
      if (row.version !== expectedVersion) throw new ConflictException();
      await transaction.$executeRaw`
        UPDATE enrollment SET status = 'WITHDRAWN', changed_by = ${actor.userId}::uuid
        WHERE id = ${enrollmentId}::uuid AND status = 'ENROLLED' AND version = ${expectedVersion}`;
      await this.success(
        transaction,
        'enrollment.withdrawn',
        actor.userId,
        enrollmentId,
      );
      return (
        await transaction.$queryRaw<
          {
            id: string;
            offeringId: string;
            userId: string;
            status: string;
            enrolledAt: Date;
            withdrawnAt: Date | null;
            version: number;
          }[]
        >`SELECT id, offering_id AS "offeringId", user_id AS "userId", status,
            enrolled_at AS "enrolledAt", withdrawn_at AS "withdrawnAt", version
          FROM enrollment WHERE id = ${enrollmentId}::uuid`
      )[0];
    });
  }

  /**
   * A teaching duty is a statement about work, not a grant of authority. The
   * target must already hold the reviewed role for that duty on a scope that
   * covers this offering; otherwise staffing a delivery would be a silent way to
   * acquire instructor access, which the permission map forbids.
   *
   * A missing role and a missing account deliberately produce the same refusal
   * as an unauthorized actor. Distinguishing them would turn this endpoint into
   * an exact-address existence oracle for whoever holds staffing authority, and
   * the ordinary answer — "this address cannot be staffed here" — is the honest
   * one, because the server refuses to create the reviewed role itself.
   */
  private async roleCoversOffering(
    transaction: Transaction,
    accountId: string,
    roleCode: string,
    offering: OfferingContext,
  ) {
    const rows = await transaction.$queryRaw<{ covered: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM role_assignment assignment JOIN role ON role.id = assignment.role_id
        WHERE assignment.user_id = ${accountId}::uuid AND role.code = ${roleCode}
        AND assignment.revoked_at IS NULL AND assignment.valid_from <= clock_timestamp()
        AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp())
        AND (assignment.scope_type = 'UNIVERSITY'
          OR (assignment.scope_type = 'ORG_UNIT' AND (assignment.org_unit_id = ${offering.orgUnitId}::uuid
            OR EXISTS (SELECT 1 FROM permission_organization_scope scope
              WHERE scope.grant_id IN (SELECT id FROM permission_grant WHERE assignment_id = assignment.id)
              AND scope.org_unit_id = ${offering.orgUnitId}::uuid)))
          OR (assignment.scope_type = 'OFFERING'
            AND assignment.offering_id = ${offering.permissionOfferingId}::uuid))
      ) AS covered`;
    return rows[0]?.covered === true;
  }

  async assignTeaching(
    session: AuthenticatedMfa,
    offeringId: string,
    email: string,
    duty: TeachingDuty,
  ) {
    // Charged before the transaction opens, so the counter survives refusal and
    // never competes for a second pooled connection.
    await this.reserveLookup(session.userId);
    return this.transaction(async (transaction) => {
      const { actor, offering } = await this.offeringContext(
        transaction,
        session,
        offeringId,
        'teaching.assign',
      );
      const account = await this.namedAccount(transaction, email);
      // One refusal for an absent account, a self-assignment and a person who
      // holds no reviewed role for this duty. Three different answers would make
      // this an exact-address oracle, and the reviewed role itself is created by
      // the privilege-request workflow, never here.
      if (
        !account ||
        account.personId === actor.personId ||
        !(await this.roleCoversOffering(
          transaction,
          account.id,
          dutyRoles[duty],
          offering,
        ))
      )
        return this.deny(
          'teaching.assignment.denied',
          actor.userId,
          offeringId,
        );
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO teaching_assignment(id,relationship_id,offering_id,user_id,person_id,duty,changed_by)
          VALUES (${id}::uuid,${randomUUID()}::uuid,${offeringId}::uuid,
            ${account.id}::uuid,${account.personId}::uuid,${duty},${actor.userId}::uuid)`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/duplicate key/i.test(message)) throw new ConflictException();
        if (/starts live|immutable|requires an existing/i.test(message))
          throw new BadRequestException();
        throw error;
      }
      await this.success(transaction, 'teaching.assigned', actor.userId, id);
      return (
        await transaction.$queryRaw<
          {
            id: string;
            offeringId: string;
            userId: string;
            duty: string;
            assignedAt: Date;
            version: number;
          }[]
        >`SELECT id, offering_id AS "offeringId", user_id AS "userId", duty,
            assigned_at AS "assignedAt", version FROM teaching_assignment
          WHERE id = ${id}::uuid`
      )[0];
    });
  }

  async revokeTeaching(
    session: AuthenticatedMfa,
    offeringId: string,
    assignmentId: string,
    expectedVersion: number,
  ) {
    return this.transaction(async (transaction) => {
      const { actor } = await this.offeringContext(
        transaction,
        session,
        offeringId,
        'teaching.revoke',
      );
      const row = (
        await transaction.$queryRaw<
          { revokedAt: Date | null; version: number; personId: string }[]
        >`SELECT revoked_at AS "revokedAt", version, person_id AS "personId"
          FROM teaching_assignment
          WHERE id = ${assignmentId}::uuid AND offering_id = ${offeringId}::uuid
          FOR UPDATE`
      )[0];
      if (!row || row.personId === actor.personId)
        return this.deny(
          'teaching.revocation.denied',
          actor.userId,
          assignmentId,
        );
      if (row.revokedAt) throw new ConflictException();
      if (row.version !== expectedVersion) throw new ConflictException();
      await transaction.$executeRaw`
        UPDATE teaching_assignment SET revoked_at = clock_timestamp(),
          changed_by = ${actor.userId}::uuid
        WHERE id = ${assignmentId}::uuid AND revoked_at IS NULL AND version = ${expectedVersion}`;
      await this.success(
        transaction,
        'teaching.revoked',
        actor.userId,
        assignmentId,
      );
      return (
        await transaction.$queryRaw<
          {
            id: string;
            offeringId: string;
            userId: string;
            duty: string;
            assignedAt: Date;
            revokedAt: Date | null;
            version: number;
          }[]
        >`SELECT id, offering_id AS "offeringId", user_id AS "userId", duty,
            assigned_at AS "assignedAt", revoked_at AS "revokedAt", version
          FROM teaching_assignment WHERE id = ${assignmentId}::uuid`
      )[0];
    });
  }
}
