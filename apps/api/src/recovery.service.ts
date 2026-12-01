import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import { createMfaChallenge, type AuthenticatedMfa } from './mfa.service';
import { encryptMail, tokenDigest } from './mail-crypto';
import { scheduleNotification, type NotificationKind } from './notification';
import { isRoleActionAllowed } from './permission-catalog';
import { rolesFor } from './scoped-authority';
import { hashPassword, passwordAllowed } from './passwords';
import type {
  LifecycleInput,
  RecoveryDecisionInput,
  RecoveryRecordInput,
} from './recovery-policy';

type Transaction = Prisma.TransactionClient;
type Target = {
  id: string;
  personId: string;
  email: string;
  status: string;
  authVersion: number;
};
type Officer = { userId: string; personId: string; actions: Set<string> };
type RecoveryRow = {
  id: string;
  status: string;
  privileged: boolean;
  version: number;
  requestedAt: Date;
  expiresAt: Date;
  verificationMethod: string;
  channel: string;
};

export type RecoveryView = {
  id: string;
  status: string;
  privileged: boolean;
  version: number;
  requestedAt: string;
  expiresAt: string;
  verificationMethod: string;
  channel: string;
};

const privilegedRoles = Prisma.sql`('designated_authority','security_officer','platform_administrator','academic_manager','registrar')`;
const recoveryColumns = Prisma.sql`request.id, request.status, request.privileged, request.version,
  request.requested_at AS "requestedAt", request.expires_at AS "expiresAt",
  request.verification_method AS "verificationMethod", request.channel_reference AS channel`;
/** The single live-session predicate every officer read must satisfy. */
const liveSession = (session: AuthenticatedMfa, sensitive = true) =>
  Prisma.sql`account.id = ${session.userId}::uuid AND account.status = 'ACTIVE'
    AND account.disabled_at IS NULL AND account.auth_version = ${session.authVersion}
    AND challenge.id = ${session.challengeId}::uuid
    AND challenge.auth_version = account.auth_version AND challenge.revoked_at IS NULL
    AND factor.verified_at IS NOT NULL
    AND challenge.authenticated_until > clock_timestamp()
    AND challenge.consumed_at > clock_timestamp() - interval '12 hours'
    AND challenge.last_activity_at > clock_timestamp() - interval '30 minutes'
    AND (NOT ${sensitive} OR challenge.consumed_at > clock_timestamp() - interval '5 minutes')`;

/**
 * `session.revoke_all` is every account owner's own action, so holding it says
 * nothing about anybody else's sessions. Only these roles may use it on another
 * account (F1).
 */
const sessionOfficerRoles = [
  'student_support',
  'security_officer',
  'designated_authority',
];

/**
 * The roles that may exercise `action` on somebody else's account.
 */
function officerRoles(action: string) {
  return rolesFor(action).filter(
    (role) =>
      action !== 'session.revoke_all' || sessionOfficerRoles.includes(role),
  );
}

/**
 * "This session may perform `action` on this account." The exact grant must sit
 * on a catalogued officer role whose scope reaches the subject: university-wide,
 * or an offering/organization in which the subject has a live relationship (F2).
 * A privileged subject is never inside a narrower scope: their authority is wider
 * than it.
 */
function reaches(
  session: AuthenticatedMfa,
  action: string,
  subject: Prisma.Sql,
) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM user_account account
    JOIN mfa_challenge challenge ON challenge.user_id = account.id
    JOIN totp_factor factor ON factor.user_id = account.id
    JOIN role_assignment assignment ON assignment.user_id = account.id
    JOIN role ON role.id = assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = assignment.id
    JOIN user_account subject ON subject.id = ${subject}
    WHERE ${liveSession(session)}
    AND role.code IN (${Prisma.join(officerRoles(action))})
    AND permission.action = ${action} AND permission.resource_kind = 'governance'
    AND assignment.revoked_at IS NULL AND assignment.valid_from <= clock_timestamp()
    AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp())
    AND permission.revoked_at IS NULL AND permission.valid_from <= clock_timestamp()
    AND (permission.valid_until IS NULL OR permission.valid_until > clock_timestamp())
    AND (assignment.scope_type = 'UNIVERSITY' OR (
      assignment.scope_type IN ('OFFERING', 'ORG_UNIT')
      AND NOT EXISTS (
        SELECT 1 FROM role_assignment held JOIN role held_role ON held_role.id = held.role_id
        WHERE held.user_id = subject.id AND held.revoked_at IS NULL
        AND held_role.code IN ${privilegedRoles} AND held.valid_from <= clock_timestamp()
        AND (held.valid_until IS NULL OR held.valid_until > clock_timestamp()))
      AND EXISTS (
        SELECT 1 FROM permission_relationship relationship
        JOIN permission_offering offering ON offering.id = relationship.offering_id
        WHERE relationship.person_id = subject.person_id
        AND relationship.revoked_at IS NULL AND relationship.valid_from <= clock_timestamp()
        AND (relationship.valid_until IS NULL OR relationship.valid_until > clock_timestamp())
        AND ((assignment.scope_type = 'OFFERING' AND assignment.offering_id = offering.id)
          OR (assignment.scope_type = 'ORG_UNIT' AND (assignment.org_unit_id = offering.org_unit_id
            OR EXISTS (SELECT 1 FROM permission_organization_scope scope
              WHERE scope.grant_id = permission.id
              AND scope.org_unit_id = offering.org_unit_id)))))))
  )`;
}

@Injectable()
export class RecoveryService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  /**
   * Recovery and lifecycle mutations run under the shared governance table
   * lock. Two concurrent completions of the same token therefore serialise,
   * and a suspension cannot interleave with an in-flight recovery commit.
   */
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

  private async audit(
    transaction: Transaction,
    action: string,
    outcome: string,
    actorId?: string,
    targetId?: string,
  ) {
    // Audit rows carry identifiers and outcomes only. There is deliberately no
    // payload column, so no token, password or body content can be recorded.
    await transaction.auditEvent.create({
      data: { action, outcome, actorId, targetId, correlationId: randomUUID() },
    });
  }

  /** Validate the caller's own live, MFA-fresh session without requiring a role grant. */
  private async selfActor(
    transaction: Transaction,
    session: AuthenticatedMfa,
  ): Promise<Officer> {
    const rows = await transaction.$queryRaw<{ personId: string }[]>`
      SELECT account.person_id AS "personId" FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      WHERE ${liveSession(session)}`;
    if (!rows[0]) throw new ForbiddenException();
    return {
      userId: session.userId,
      personId: rows[0].personId,
      actions: new Set(),
    };
  }

  private view(row: RecoveryRow): RecoveryView {
    return {
      id: row.id,
      status: row.status,
      privileged: row.privileged,
      version: row.version,
      requestedAt: row.requestedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      verificationMethod: row.verificationMethod,
      channel: row.channel,
    };
  }

  /**
   * Resolve the acting officer from their own live, MFA-fresh session and the
   * exact grant for the requested action. A held title, another person's grant
   * or a persisted grant the permission catalog does not allow for the role is
   * never sufficient.
   */
  private async officer(
    transaction: Transaction,
    session: AuthenticatedMfa,
    action: string,
  ): Promise<Officer> {
    const rows = await transaction.$queryRaw<
      { personId: string; action: string; role: string }[]
    >`SELECT account.person_id AS "personId", permission.action, role.code AS role
      FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      WHERE ${liveSession(session)}
      AND assignment.revoked_at IS NULL AND assignment.valid_from <= clock_timestamp()
      AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp())
      AND permission.revoked_at IS NULL AND permission.valid_from <= clock_timestamp()
      AND (permission.valid_until IS NULL OR permission.valid_until > clock_timestamp())
      AND assignment.scope_type <> 'SELF'
      AND permission.resource_kind = 'governance'
      AND permission.action IN ('recovery.record','recovery.approve','recovery.read',
        'account.status.read','account.suspend','account.close','session.revoke_all')`;
    const held = new Set(
      rows
        .filter((row) =>
          officerRoles(row.action).some((code) => code === row.role),
        )
        .map((row) => row.action),
    );
    if (!rows[0] || !held.has(action)) throw new ForbiddenException();
    return {
      userId: session.userId,
      personId: rows[0].personId,
      actions: held,
    };
  }

  /** The exact grant, re-read against the one account it is about to affect. */
  private async assertReaches(
    transaction: Transaction,
    session: AuthenticatedMfa,
    action: string,
    targetId: string,
  ) {
    const rows = await transaction.$queryRaw<{ reached: boolean }[]>(
      Prisma.sql`SELECT ${reaches(session, action, Prisma.sql`${targetId}::uuid`)} AS reached`,
    );
    if (rows[0]?.reached !== true) throw new ForbiddenException();
  }

  /**
   * Look up the account named by the officer's known-person verification.
   * Unknown, closed and self-targeted accounts produce the same denial so the
   * workflow cannot enumerate accounts.
   */
  private async target(
    transaction: Transaction,
    email: string,
    lock: boolean,
  ): Promise<Target> {
    const rows = await transaction.$queryRaw<Target[]>(
      Prisma.sql`SELECT account.id, account.person_id AS "personId",
        account.email_canonical AS email, account.status,
        account.auth_version AS "authVersion"
        FROM user_account account WHERE account.email_canonical = ${email}
        ${lock ? Prisma.sql`FOR UPDATE OF account` : Prisma.empty}`,
    );
    if (!rows[0] || rows[0].status === 'CLOSED') throw new ForbiddenException();
    return rows[0];
  }

  private async targetById(
    transaction: Transaction,
    userId: string,
  ): Promise<Target> {
    const rows = await transaction.$queryRaw<Target[]>`
      SELECT account.id, account.person_id AS "personId", account.email_canonical AS email,
        account.status, account.auth_version AS "authVersion"
      FROM user_account account WHERE account.id = ${userId}::uuid FOR UPDATE OF account`;
    if (!rows[0]) throw new ForbiddenException();
    return rows[0];
  }

  /**
   * Whether the account currently holds a privileged role. This is derived on
   * the server from live assignments; an officer cannot choose it.
   */
  private async privilegedAccount(
    transaction: Transaction,
    userId: string,
  ): Promise<boolean> {
    const rows = await transaction.$queryRaw<{ privileged: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM role_assignment assignment JOIN role ON role.id = assignment.role_id
        WHERE assignment.user_id = ${userId}::uuid AND assignment.revoked_at IS NULL
        AND role.code IN ${privilegedRoles} AND assignment.valid_from <= clock_timestamp()
        AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp()))
        AS privileged`;
    return Boolean(rows[0]?.privileged);
  }

  /**
   * Whether any other live person could currently approve a privileged
   * recovery. A candidate needs an unrevoked grant for `recovery.approve` under
   * a role the permission catalog allows it for, and a person different from
   * both the target and the recording officer.
   */
  private async independentApprover(
    transaction: Transaction,
    targetPerson: string,
    recorderPerson: string,
  ) {
    const rows = await transaction.$queryRaw<
      { id: string; role: string; action: string }[]
    >`
      SELECT account.id, role.code AS role, permission.action FROM user_account account
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      WHERE account.status = 'ACTIVE' AND account.disabled_at IS NULL
      AND account.person_id NOT IN (${targetPerson}::uuid, ${recorderPerson}::uuid)
      AND assignment.revoked_at IS NULL AND assignment.valid_from <= clock_timestamp()
      AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp())
      AND permission.revoked_at IS NULL AND permission.valid_from <= clock_timestamp()
      AND (permission.valid_until IS NULL OR permission.valid_until > clock_timestamp())
      AND assignment.scope_type = 'UNIVERSITY'
      AND permission.action = 'recovery.approve' AND permission.resource_kind = 'governance'`;
    return rows.some((row) => isRoleActionAllowed(row.role, row.action));
  }

  /**
   * Ending access always: bump auth_version, revoke every live session and
   * expire unfinished purpose tokens. Optional switches add factor/code,
   * granted-assignment and pending-request handling for stronger transitions.
   */
  private async revokeAccess(
    transaction: Transaction,
    target: Target,
    options: {
      factors: boolean;
      tokens: boolean;
      assignments: boolean;
      deniedBy?: Officer;
    },
  ) {
    await transaction.$executeRaw`UPDATE user_account SET auth_version = auth_version + 1
      WHERE id = ${target.id}::uuid`;
    await transaction.$executeRaw`UPDATE mfa_challenge SET revoked_at = clock_timestamp()
      WHERE user_id = ${target.id}::uuid AND revoked_at IS NULL`;
    if (options.factors) {
      // Recovery codes reference the factor row, so they go first.
      await transaction.$executeRaw`DELETE FROM recovery_code WHERE user_id = ${target.id}::uuid`;
      await transaction.$executeRaw`DELETE FROM totp_factor WHERE user_id = ${target.id}::uuid`;
    }
    if (options.tokens) {
      // Revocation erases the ciphertext and closes the row in one statement:
      // a delayed job then finds a terminal row and cannot resurrect the link.
      await transaction.$executeRaw`UPDATE notification SET encrypted_secret = NULL,
        status = 'revoked', reason = COALESCE(reason, 'action-revoked'),
        finished_at = COALESCE(finished_at, clock_timestamp())
        WHERE status = 'queued' AND token_id IN
          (SELECT id FROM action_token WHERE user_id = ${target.id}::uuid AND consumed_at IS NULL)`;
      await transaction.$executeRaw`UPDATE action_token SET consumed_at = clock_timestamp()
        WHERE user_id = ${target.id}::uuid AND consumed_at IS NULL`;
    }
    if (options.assignments) {
      await transaction.$executeRaw`UPDATE permission_grant SET revoked_at = clock_timestamp()
        WHERE revoked_at IS NULL AND assignment_id IN
          (SELECT id FROM role_assignment WHERE user_id = ${target.id}::uuid)`;
      await transaction.$executeRaw`UPDATE role_assignment SET revoked_at = clock_timestamp()
        WHERE user_id = ${target.id}::uuid AND revoked_at IS NULL`;
    }
    if (options.deniedBy)
      await this.denyPendingPrivileges(transaction, target, options.deniedBy);
  }

  /**
   * A pending privilege request must not survive the target losing access.
   * The denying officer is recorded when they are an independent person; when
   * they are the requester or the target the request is left pending, because
   * inventing a decider would fake independence. It stays inert either way:
   * approval requires a live ACTIVE target and an independent approver.
   */
  private async denyPendingPrivileges(
    transaction: Transaction,
    target: Target,
    officer: Officer,
  ) {
    const pending = await transaction.$queryRaw<
      { id: string; requesterPerson: string }[]
    >`SELECT request.id, requester.person_id AS "requesterPerson"
      FROM privilege_request request
      JOIN user_account requester ON requester.id = request.requester_user_id
      WHERE request.target_user_id = ${target.id}::uuid AND request.status = 'PENDING'`;
    for (const request of pending) {
      if (
        request.requesterPerson === officer.personId ||
        target.personId === officer.personId
      ) {
        await this.audit(
          transaction,
          'privilege.pending.inert',
          'independent-decider-unavailable',
          officer.userId,
          request.id,
        );
        continue;
      }
      await transaction.$executeRaw`UPDATE privilege_request SET status = 'DENIED',
        version = 1, decided_by = ${officer.userId}::uuid,
        decided_at = clock_timestamp() WHERE id = ${request.id}::uuid AND status = 'PENDING'`;
      await this.audit(
        transaction,
        'privilege.denied-on-access-end',
        'success',
        officer.userId,
        request.id,
      );
    }
  }

  private async notify(
    transaction: Transaction,
    userId: string,
    template: Exclude<
      NotificationKind,
      'invitation-activation' | 'recovery-link'
    >,
  ) {
    await scheduleNotification(transaction, { userId, kind: template });
  }

  private async load(
    transaction: Transaction,
    id: string,
  ): Promise<RecoveryView> {
    const rows = await transaction.$queryRaw<RecoveryRow[]>`
      SELECT ${recoveryColumns} FROM recovery_request request WHERE request.id = ${id}::uuid`;
    if (!rows[0]) throw new ConflictException();
    return this.view(rows[0]);
  }

  /**
   * Record known-person verification through a pre-established channel. The
   * privileged flag is derived from the target's current roles, never from the
   * officer's request, so a support officer cannot downgrade a privileged
   * recovery. Without an eligible independent approver the request stays HELD
   * and nothing about the target changes.
   */
  async record(session: AuthenticatedMfa, input: RecoveryRecordInput) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        'recovery.record',
      );
      const target = await this.target(transaction, input.accountEmail, true);
      if (target.personId === officer.personId) throw new ForbiddenException();
      await this.assertReaches(
        transaction,
        session,
        'recovery.record',
        target.id,
      );
      // A lapsed request must not block a fresh one: the held account has no
      // usable password, so a new recorded recovery is its only way back.
      await this.expire(transaction);
      // A suspended account is not recovered by a password reset: suspension is
      // an administrative decision that only an explicit authorised action ends.
      if (!['ACTIVE', 'INVITED', 'RECOVERY_HOLD'].includes(target.status))
        throw new ConflictException();
      const privileged = await this.privilegedAccount(transaction, target.id);
      if (privileged && !['ACTIVE', 'RECOVERY_HOLD'].includes(target.status))
        throw new ConflictException();
      // A restored account (#30) stays held until its restore has been
      // independently confirmed; recording a recovery cannot bypass that.
      const restoreHeld = await transaction.$queryRaw<{ blocked: boolean }[]>`
        SELECT restore_hold_blocks(${target.id}::uuid) AS blocked`;
      if (restoreHeld[0]?.blocked) throw new ConflictException();
      // A request that predates a restore is inert and never blocks a new one.
      const open = await transaction.$queryRaw<{ id: string }[]>`
        SELECT id FROM recovery_request WHERE user_id = ${target.id}::uuid
        AND status IN ('HELD','PENDING_APPROVAL','APPROVED')
        AND NOT restore_stale(requested_at) FOR UPDATE`;
      if (open.length) throw new ConflictException();

      const independent = privileged
        ? await this.independentApprover(
            transaction,
            target.personId,
            officer.personId,
          )
        : true;
      const id = randomUUID();
      const status = !privileged
        ? 'APPROVED'
        : independent
          ? 'PENDING_APPROVAL'
          : 'HELD';
      await transaction.$executeRaw`INSERT INTO recovery_request(id, user_id,
        verification_method, channel_reference, recorded_by, privileged, status,
        expires_at, decided_at, version)
        VALUES (${id}::uuid, ${target.id}::uuid, ${input.verificationMethod},
        ${input.channel}, ${officer.userId}::uuid, ${privileged}, ${status},
        clock_timestamp() + interval '60 minutes',
        ${status === 'APPROVED' ? new Date() : null}, ${status === 'APPROVED' ? 1 : 0})`;
      await this.audit(
        transaction,
        'recovery.recorded',
        status === 'HELD' ? 'held' : 'recorded',
        officer.userId,
        id,
      );
      if (status === 'HELD') return this.load(transaction, id);
      if (status === 'APPROVED') await this.release(transaction, target, id);
      return this.load(transaction, id);
    });
  }

  /**
   * Enter the restricted, expiring recovery state and issue the single
   * purpose-bound completion token through local mail capture.
   *
   * Order matters: every pre-existing token and session is ended *first*, so
   * the revocation sweep cannot consume the token issued by this same
   * transition. The old password is ended with them: during the hold only the
   * mailed completion token may set a credential, so knowing the pre-recovery
   * password can never enroll a new factor (F8).
   */
  private async release(
    transaction: Transaction,
    target: Target,
    requestId: string,
  ) {
    // Known-person verification (and independent approval where required) has
    // happened by now; the restore hold, if any, ends here and only here. The
    // database refuses while the restore is unconfirmed.
    await transaction.$queryRaw`SELECT restore_release_hold(${target.id}::uuid)`;
    await transaction.$executeRaw`UPDATE user_account SET status = 'RECOVERY_HOLD',
      password_hash = NULL WHERE id = ${target.id}::uuid`;
    await this.revokeAccess(transaction, target, {
      factors: true,
      tokens: true,
      assignments: false,
    });
    const token = randomBytes(32).toString('base64url');
    const tokenId = randomUUID();
    await transaction.$executeRaw`INSERT INTO action_token(id, user_id, purpose, token_hash,
      expires_at, recovery_request_id)
      VALUES (${tokenId}::uuid, ${target.id}::uuid, 'ASSISTED_RECOVERY',
      ${tokenDigest(token)}, clock_timestamp() + interval '60 minutes', ${requestId}::uuid)`;
    await scheduleNotification(transaction, {
      userId: target.id,
      kind: 'recovery-link',
      tokenId,
      secretPurpose: 'recovery',
      encryptedSecret: encryptMail('recovery', tokenId, token),
    });
  }

  /** Mark lapsed requests so the queue never advertises a dead approval. */
  private async expire(transaction: Transaction) {
    await transaction.$executeRaw`UPDATE recovery_request SET status = 'EXPIRED',
      decided_at = clock_timestamp(), version = GREATEST(version, 1)
      WHERE status IN ('HELD', 'PENDING_APPROVAL', 'APPROVED')
      AND expires_at <= clock_timestamp()`;
  }

  async list(session: AuthenticatedMfa) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(transaction, session, 'recovery.read');
      await this.expire(transaction);
      const rows = await transaction.$queryRaw<RecoveryRow[]>`
        SELECT ${recoveryColumns} FROM recovery_request request
        WHERE ${reaches(session, 'recovery.read', Prisma.sql`request.user_id`)}
        ORDER BY request.requested_at DESC LIMIT 50`;
      return {
        items: rows.map((row) => this.view(row)),
        canApprove: officer.actions.has('recovery.approve'),
        canSuspend: officer.actions.has('account.suspend'),
        canClose: officer.actions.has('account.close'),
      };
    });
  }

  /**
   * Independent decision on a privileged recovery. Holds of the same person as
   * the target or the recorder are rejected, and the approver's exact grant is
   * re-read inside the committing transaction. A HELD request is never released
   * by a decision: missing authority needs a new request and real authority.
   */
  async decide(
    session: AuthenticatedMfa,
    id: string,
    input: RecoveryDecisionInput,
  ) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        'recovery.approve',
      );
      const rows = await transaction.$queryRaw<
        {
          userId: string;
          status: string;
          version: number;
          privileged: boolean;
          recordedBy: string;
          expiresAt: Date;
          targetPerson: string;
          recorderPerson: string;
        }[]
      >`SELECT request.user_id AS "userId", request.status, request.version, request.privileged,
          request.recorded_by AS "recordedBy", request.expires_at AS "expiresAt",
          target.person_id AS "targetPerson", recorder.person_id AS "recorderPerson"
        FROM recovery_request request
        JOIN user_account target ON target.id = request.user_id
        JOIN user_account recorder ON recorder.id = request.recorded_by
        WHERE request.id = ${id}::uuid FOR UPDATE OF request`;
      const request = rows[0];
      if (!request) throw new ForbiddenException();
      if (
        officer.personId === request.targetPerson ||
        officer.personId === request.recorderPerson
      )
        throw new ForbiddenException();
      await this.assertReaches(
        transaction,
        session,
        'recovery.approve',
        request.userId,
      );
      if (
        !request.privileged ||
        request.status === 'HELD' ||
        request.status !== input.expectedStatus ||
        request.version !== input.expectedVersion ||
        request.expiresAt.getTime() <= Date.now()
      )
        throw new ConflictException();
      if (input.decision === 'APPROVE') {
        // Read under the row lock: a suspension or closure recorded since the
        // request outranks it and is never lifted by approving it (F9).
        const target = await this.targetById(transaction, request.userId);
        if (!['ACTIVE', 'RECOVERY_HOLD'].includes(target.status))
          throw new ConflictException();
        await transaction.$executeRaw`UPDATE recovery_request SET status = 'APPROVED',
          approved_by = ${officer.userId}::uuid, decided_at = clock_timestamp(), version = 1
          WHERE id = ${id}::uuid`;
        await this.release(transaction, target, id);
        await this.audit(
          transaction,
          'recovery.approved',
          'success',
          officer.userId,
          id,
        );
      } else {
        await transaction.$executeRaw`UPDATE recovery_request SET status = 'REJECTED',
          approved_by = ${officer.userId}::uuid, decided_at = clock_timestamp(), version = 1
          WHERE id = ${id}::uuid`;
        await this.audit(
          transaction,
          'recovery.rejected',
          'success',
          officer.userId,
          id,
        );
      }
      return this.load(transaction, id);
    });
  }

  /**
   * Complete a token-bearing recovery with a fresh password. The token is
   * consumed atomically and the account moves to RECOVERY_HOLD with a fresh
   * MFA enrollment challenge: no ordinary access until enrollment verifies.
   */
  async complete(token: string, password: string) {
    return this.transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        {
          id: string;
          userId: string;
          requestId: string;
          status: string;
          expiresAt: Date;
        }[]
      >`SELECT token.id, token.user_id AS "userId",
          token.recovery_request_id AS "requestId", request.status,
          token.expires_at AS "expiresAt"
        FROM action_token token JOIN recovery_request request ON request.id = token.recovery_request_id
        WHERE token.token_hash = ${tokenDigest(token)} AND token.purpose = 'ASSISTED_RECOVERY'
        AND token.consumed_at IS NULL FOR UPDATE OF token`;
      const candidate = rows[0];
      if (
        !candidate ||
        candidate.status !== 'APPROVED' ||
        candidate.expiresAt.getTime() <= Date.now() ||
        !passwordAllowed(password)
      ) {
        await this.audit(transaction, 'recovery.completed', 'denied');
        throw new BadRequestException();
      }
      const passwordHash = await hashPassword(password, { wait: false });
      if (!passwordHash) throw new BadRequestException();
      // Consuming is a guarded single update: replay and concurrent consumption
      // both see zero rows and receive the same generic rejection.
      const consumed = await transaction.$queryRaw<{ userId: string }[]>`
        UPDATE action_token SET consumed_at = clock_timestamp()
        WHERE id = ${candidate.id}::uuid AND purpose = 'ASSISTED_RECOVERY'
        AND consumed_at IS NULL RETURNING user_id AS "userId"`;
      if (consumed.length !== 1) throw new BadRequestException();
      const target = await this.targetById(transaction, consumed[0]!.userId);
      if (target.status !== 'RECOVERY_HOLD') throw new ConflictException();
      await transaction.$executeRaw`UPDATE user_account SET password_hash = ${passwordHash},
        auth_version = auth_version + 1 WHERE id = ${target.id}::uuid`;
      await transaction.$executeRaw`UPDATE recovery_request SET status = 'COMPLETED',
        completed_at = clock_timestamp(), version = 2 WHERE id = ${candidate.requestId}::uuid`;
      await transaction.$executeRaw`UPDATE notification SET status = 'sent',
        finished_at = clock_timestamp(), encrypted_secret = NULL
        WHERE token_id = ${candidate.id}::uuid AND status = 'queued'`;
      await this.notify(transaction, target.id, 'recovery-completed');
      await this.audit(
        transaction,
        'recovery.completed',
        'mfa-required',
        target.id,
        candidate.requestId,
      );
      const account = (
        await transaction.$queryRaw<{ id: string; authVersion: number }[]>`
          SELECT id, auth_version AS "authVersion" FROM user_account WHERE id = ${target.id}::uuid`
      )[0]!;
      return createMfaChallenge(
        transaction,
        account.id,
        account.authVersion,
        'MFA_ENROLLMENT',
      );
    });
  }

  /**
   * A password reset is a credential change only. It revokes factors, codes
   * and sessions and ends in the same restricted MFA-enrollment state, so it
   * can never produce an authenticated session by itself.
   */
  async resetPassword(token: string, password: string) {
    return this.transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        { id: string; userId: string; usable: boolean }[]
      >`SELECT token.id, token.user_id AS "userId",
          (token.expires_at > clock_timestamp() AND token.consumed_at IS NULL
            AND account.status IN ('ACTIVE','RECOVERY_HOLD')
            AND account.disabled_at IS NULL) AS usable
        FROM action_token token JOIN user_account account ON account.id = token.user_id
        WHERE token.token_hash = ${tokenDigest(token)} AND token.purpose = 'PASSWORD_RESET'
        FOR UPDATE OF token`;
      const candidate = rows[0];
      if (!candidate?.usable || !passwordAllowed(password)) {
        await this.audit(transaction, 'credential.reset', 'denied');
        throw new BadRequestException();
      }
      const passwordHash = await hashPassword(password, { wait: false });
      if (!passwordHash) throw new BadRequestException();
      const consumed = await transaction.$queryRaw<{ userId: string }[]>`
        UPDATE action_token SET consumed_at = clock_timestamp()
        WHERE id = ${candidate.id}::uuid AND consumed_at IS NULL
        RETURNING user_id AS "userId"`;
      if (consumed.length !== 1) throw new BadRequestException();
      const target = await this.targetById(transaction, consumed[0]!.userId);
      // A reset never leaves a usable account behind: with the factor gone the
      // account would have no second factor, so it moves to the same restricted
      // state as assisted recovery and must enroll a fresh factor.
      await transaction.$executeRaw`UPDATE user_account SET password_hash = ${passwordHash},
        status = 'RECOVERY_HOLD', auth_version = auth_version + 1
        WHERE id = ${target.id}::uuid`;
      await this.revokeAccess(transaction, target, {
        factors: true,
        tokens: false,
        assignments: false,
      });
      await this.audit(
        transaction,
        'credential.reset',
        'mfa-required',
        target.id,
      );
      const account = (
        await transaction.$queryRaw<{ id: string; authVersion: number }[]>`
          SELECT id, auth_version AS "authVersion" FROM user_account WHERE id = ${target.id}::uuid`
      )[0]!;
      return createMfaChallenge(
        transaction,
        account.id,
        account.authVersion,
        'MFA_ENROLLMENT',
      );
    });
  }

  async suspend(session: AuthenticatedMfa, input: LifecycleInput) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        'account.suspend',
      );
      const target = await this.target(transaction, input.accountEmail, true);
      if (target.personId === officer.personId) throw new ForbiddenException();
      await this.assertReaches(
        transaction,
        session,
        'account.suspend',
        target.id,
      );
      if (target.status !== input.expectedStatus) throw new ConflictException();
      await transaction.$executeRaw`UPDATE user_account SET status = 'SUSPENDED',
        auth_version = auth_version + 1 WHERE id = ${target.id}::uuid`;
      await this.revokeAccess(transaction, target, {
        factors: true,
        tokens: true,
        assignments: false,
        deniedBy: officer,
      });
      await this.notify(transaction, target.id, 'account-suspended');
      await this.audit(
        transaction,
        'account.suspended',
        'success',
        officer.userId,
        target.id,
      );
      return { status: 'SUSPENDED' as const };
    });
  }

  /**
   * Closure removes access only. The account row, its person and every retained
   * academic reference stay in place; no cascade delete is issued and the
   * account is never deletable through this path.
   */
  async close(session: AuthenticatedMfa, input: LifecycleInput) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(transaction, session, 'account.close');
      const target = await this.target(transaction, input.accountEmail, true);
      if (target.personId === officer.personId) throw new ForbiddenException();
      await this.assertReaches(
        transaction,
        session,
        'account.close',
        target.id,
      );
      if (target.status !== input.expectedStatus) throw new ConflictException();
      await transaction.$executeRaw`UPDATE user_account SET status = 'CLOSED',
        disabled_at = clock_timestamp(), password_hash = NULL,
        auth_version = auth_version + 1 WHERE id = ${target.id}::uuid`;
      await this.revokeAccess(transaction, target, {
        factors: true,
        tokens: true,
        assignments: true,
        deniedBy: officer,
      });
      await this.notify(transaction, target.id, 'account-closed');
      await this.audit(
        transaction,
        'account.closed',
        'success',
        officer.userId,
        target.id,
      );
      return { status: 'CLOSED' as const };
    });
  }

  /**
   * Sign out everywhere. Without an explicit target this ends the caller's own
   * sessions; an officer may end another account's sessions only with the
   * exact delegated action.
   */
  async signOutEverywhere(session: AuthenticatedMfa, accountEmail?: string) {
    return this.transaction(async (transaction) => {
      const self = accountEmail === undefined;
      const officer = self
        ? await this.selfActor(transaction, session)
        : await this.officer(transaction, session, 'session.revoke_all');
      const target = self
        ? await this.targetById(transaction, session.userId)
        : await this.target(transaction, accountEmail!, true);
      if (!self) {
        if (target.personId === officer.personId)
          throw new ForbiddenException();
        await this.assertReaches(
          transaction,
          session,
          'session.revoke_all',
          target.id,
        );
      }
      await this.revokeAccess(transaction, target, {
        factors: false,
        tokens: false,
        assignments: false,
      });
      await this.notify(transaction, target.id, 'sessions-revoked');
      await this.audit(
        transaction,
        'session.revoked-all',
        'success',
        officer.userId,
        target.id,
      );
      return { status: 'signed-out-everywhere' as const };
    });
  }
}
