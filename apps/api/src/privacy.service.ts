import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  OnModuleDestroy,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { z } from 'zod';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import { canonicalInstant } from './cursor-instant';
import { databaseTimeouts } from './database-timeouts';
import { readApiEnvironment } from './environment';
import { logger } from './logger';
import type { AuthenticatedMfa } from './mfa.service';
import { isRoleActionAllowed } from './permission-catalog';
import {
  privacyOutcomeDescription,
  privacyOutcomes,
  privacyReadAction,
  privacyRecordAction,
  privacyReviewAction,
  retentionOperateAction,
  type PrivacyDecisionInput,
  type PrivacyKind,
  type PrivacyListQuery,
  type PrivacyRecordInput,
  type RetentionExtensionInput,
  type RetentionJobInput,
  type RetentionStatusQuery,
  type EvaluatorDiscussionInput,
} from './privacy-policy';
import { sweepRetention, type RetentionSummary } from './retention';

type Transaction = Prisma.TransactionClient;
type Officer = { userId: string; personId: string; actions: Set<string> };

/**
 * Every action this slice adds, all on the reviewed `governance` resource kind.
 * Nothing here reaches coursework, grades, attempts or files, so a privacy
 * officer holds a duty and not a browsing entitlement.
 */
const governanceActions = [
  privacyRecordAction,
  privacyReviewAction,
  privacyReadAction,
  retentionOperateAction,
] as const;

/**
 * The handling window for a recorded request. Short enough that a reviewer acts
 * on the state that prompted the request; the database independently refuses a
 * window longer than 30 days.
 */
const handlingWindow = '14 days';

const requestColumns = Prisma.sql`request.id, request.kind, request.status,
  request.outcome, request.version, request.requested_at AS "requestedAt",
  request.expires_at AS "expiresAt", request.decided_at AS "decidedAt",
  request.completed_at AS "completedAt",
  request.verification_method AS "verificationMethod",
  request.channel_reference AS channel`;

type RequestRow = {
  id: string;
  kind: string;
  status: string;
  outcome: string | null;
  version: number;
  requestedAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  completedAt: Date | null;
  verificationMethod: string;
  channel: string;
};

/**
 * Privacy rights requests and retention operation.
 *
 * The two mistakes the shape of this service exists to prevent:
 *
 *   * **Account closure is not deletion.** No method here issues a `DELETE`
 *     against `person`, `user_account`, `grade_publication`, `grade_amendment`
 *     or `audit_event`. An erasure approval resolves to the closed outcome
 *     `profile-access-closed`, and completion ends *access* through the one
 *     shared SQL transition `retention_close_profile`. The retained record stays
 *     exactly where it was, which is what makes a published mark defensible.
 *   * **Retention is not continued access.** The retention job ends access to an
 *     expired evaluator profile and writes a reconciliation row; it does not
 *     extend anybody's ability to read, and it never touches academic history.
 *
 * Nothing in this module asserts legal compliance. It implements a reviewed,
 * minimised, audited process; the deployment still needs an appointed operator
 * and privacy contact, applicable legal review and reviewed real notices.
 *
 * Minimisation is visible in the response shape: a listed request carries no
 * subject email, name, display name, note or narrative. The queue answers "what
 * kind of request is open, in which state", and the operator matches it to the
 * person through the pre-established channel they already used. The server
 * derives subject/recorder/reviewer independence from `person_id` itself, so the
 * decision never depends on the console telling the reviewer who it was.
 */
@Injectable()
export class PrivacyService implements OnModuleDestroy {
  private pool: Pool | undefined;

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  /**
   * The operator-triggered sweep needs a real connection it can hold a
   * transaction on, and Prisma's adapter exposes none. This pool is created
   * lazily, bounded, and closed with the module.
   *
   * It connects as the API's own identity: this process holds no other database
   * credential (F22). Neither runtime role can delete evidence directly. Both
   * call the same owner-run `retention_expire` functions, which are bounded by
   * the configured periods and the real clock, so the operator path and the
   * worker timer remain one implementation with the same powers.
   */
  private retentionPool() {
    if (!this.pool) {
      const pool = new Pool({
        connectionString: readApiEnvironment().DATABASE_URL,
        max: 2,
        ...databaseTimeouts,
      });
      pool.on('error', () =>
        logger.error({ event: 'privacy.database.failed' }),
      );
      this.pool = pool;
    }
    return this.pool;
  }

  async onModuleDestroy() {
    await this.pool?.end();
    this.pool = undefined;
  }

  /**
   * Governance mutation. The shared table lock serialises a rights decision
   * against privilege, recovery and lifecycle changes, so an erasure cannot
   * interleave with a grant that would restore access.
   */
  private transaction<Result>(
    operation: (transaction: Transaction) => Promise<Result>,
  ) {
    return this.database.$transaction(
      async (transaction) => {
        await transaction.$queryRaw`SELECT governance_lock()::text`;
        return operation(transaction);
      },
      { timeout: 15000 },
    );
  }

  private async audit(
    transaction: Transaction,
    action: string,
    outcome: string,
    actorId?: string,
    targetId?: string,
  ) {
    // Identifiers and a closed outcome only: `audit_event` has no payload column,
    // so no channel reference, no outcome narrative and no personal data can be
    // recorded next to the request.
    await transaction.auditEvent.create({
      data: { action, outcome, actorId, targetId, correlationId: randomUUID() },
    });
  }

  /**
   * Resolve the acting officer from their own live, MFA-fresh session and the
   * exact grant for the requested action. A held title, another person's grant,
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
    >`
      SELECT account.person_id AS "personId", permission.action, role.code AS role
      FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      WHERE account.id = ${session.userId}::uuid AND account.status = 'ACTIVE'
      AND account.disabled_at IS NULL AND account.auth_version = ${session.authVersion}
      AND challenge.id = ${session.challengeId}::uuid
      AND challenge.auth_version = account.auth_version AND challenge.revoked_at IS NULL
      AND factor.verified_at IS NOT NULL
      AND challenge.authenticated_until > clock_timestamp()
      AND challenge.consumed_at > clock_timestamp() - interval '8 hours'
      AND challenge.last_activity_at > clock_timestamp() - interval '15 minutes'
      AND challenge.consumed_at > clock_timestamp() - interval '5 minutes'
      AND assignment.revoked_at IS NULL AND assignment.valid_from <= clock_timestamp()
      AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp())
      AND permission.revoked_at IS NULL AND permission.valid_from <= clock_timestamp()
      AND (permission.valid_until IS NULL OR permission.valid_until > clock_timestamp())
      AND permission.resource_kind = 'governance'
      AND permission.action IN (${Prisma.join([...governanceActions])})`;
    const held = new Set(
      rows
        .filter((row) => isRoleActionAllowed(row.role, row.action))
        .map((row) => row.action),
    );
    if (!rows[0] || !held.has(action)) throw new ForbiddenException();
    return {
      userId: session.userId,
      personId: rows[0].personId,
      actions: held,
    };
  }

  /**
   * The account named by the officer's verification. Unknown and duplicate
   * lookups answer the same denial so the workflow cannot enumerate accounts,
   * and a closed account is a legitimate subject: a person may ask what is
   * retained after closure.
   */
  private async subject(transaction: Transaction, email: string) {
    const rows = await transaction.$queryRaw<
      { id: string; personId: string; status: string }[]
    >`SELECT account.id, account.person_id AS "personId",
        account.status::text AS status
      FROM user_account account WHERE account.email_canonical = ${email}`;
    if (!rows[0]) throw new ForbiddenException();
    return rows[0];
  }

  private view(row: RequestRow) {
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      outcome: row.outcome,
      version: row.version,
      requestedAt: row.requestedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      verificationMethod: row.verificationMethod,
      channel: row.channel,
      // What an approval of this kind actually performs, in the words the person
      // and the reviewer both read.
      effect: privacyOutcomeDescription(row.kind as PrivacyKind),
    };
  }

  private async load(transaction: Transaction, id: string) {
    const rows = await transaction.$queryRaw<RequestRow[]>(
      Prisma.sql`SELECT ${requestColumns} FROM privacy_request request
        WHERE request.id = ${id}::uuid`,
    );
    if (!rows[0]) throw new ConflictException();
    return rows[0];
  }

  /** Mark lapsed requests so the queue never advertises a dead approval. */
  private async expire(transaction: Transaction) {
    await transaction.$executeRaw`UPDATE privacy_request SET status = 'EXPIRED',
      decided_at = clock_timestamp(), version = GREATEST(version, 1)
      WHERE status = 'PENDING_REVIEW' AND expires_at <= clock_timestamp()`;
  }

  /**
   * Record that a verified person made a request.
   *
   * The caller supplies exactly four bounded fields and the server derives
   * everything else: the subject, the recorder, the state, the window and the
   * version. The recorder may not be the subject, which the database enforces at
   * person granularity as well.
   */
  async record(session: AuthenticatedMfa, input: PrivacyRecordInput) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        privacyRecordAction,
      );
      const subject = await this.subject(transaction, input.accountEmail);
      if (subject.personId === officer.personId) throw new ForbiddenException();
      const open = await transaction.$queryRaw<{ id: string }[]>`
        SELECT request.id FROM privacy_request request
        WHERE request.subject_user_id = ${subject.id}::uuid
        AND request.kind = ${input.kind}
        AND request.status IN ('PENDING_REVIEW', 'APPROVED')`;
      if (open.length) throw new ConflictException();

      const id = randomUUID();
      await transaction.$executeRaw`
        INSERT INTO privacy_request(id, subject_user_id, kind, verification_method,
          channel_reference, recorded_by, status, expires_at)
        VALUES (${id}::uuid, ${subject.id}::uuid, ${input.kind},
          ${input.verificationMethod}, ${input.channel}, ${officer.userId}::uuid,
          'PENDING_REVIEW', clock_timestamp() + interval '${Prisma.raw(handlingWindow)}')`;
      await this.audit(
        transaction,
        'privacy.requested',
        'success',
        officer.userId,
        id,
      );
      return this.view(await this.load(transaction, id));
    });
  }

  /**
   * The reviewer's queue.
   *
   * Bounded and filtered, newest first. Only requests the reviewer is allowed to
   * see are returned, and a reviewer who cannot decide still sees them: the
   * console is not the authority. No subject identity is included.
   */
  async list(session: AuthenticatedMfa, query: PrivacyListQuery) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        privacyReadAction,
      );
      await this.expire(transaction);
      const rows = await transaction.$queryRaw<RequestRow[]>(
        Prisma.sql`SELECT ${requestColumns} FROM privacy_request request
          ${query.status ? Prisma.sql`WHERE request.status = ${query.status}` : Prisma.empty}
          ORDER BY request.requested_at DESC, request.id
          LIMIT ${query.limit}`,
      );
      return {
        items: rows.map((row) => this.view(row)),
        truncated: rows.length === query.limit,
        canRecord: officer.actions.has(privacyRecordAction),
        canReview: officer.actions.has(privacyReviewAction),
        canOperateRetention: officer.actions.has(retentionOperateAction),
      };
    });
  }

  /**
   * Record the one review decision.
   *
   * The outcome is derived from the kind, never chosen by the caller, so an
   * approval cannot claim an effect the workflow does not perform. Identity and
   * authority are re-read inside the committing transaction, and the
   * independence rule is applied by person: the subject never reviews their own
   * request, and a decision that ends access needs a reviewer who is neither the
   * subject nor the person who recorded it.
   */
  async decide(
    session: AuthenticatedMfa,
    id: string,
    input: PrivacyDecisionInput,
  ) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        privacyReviewAction,
      );
      const rows = await transaction.$queryRaw<
        {
          id: string;
          kind: string;
          status: string;
          version: number;
          expiresAt: Date;
          subjectPerson: string;
          recorderPerson: string;
        }[]
      >`SELECT request.id, request.kind, request.status, request.version,
          request.expires_at AS "expiresAt",
          subject.person_id AS "subjectPerson", recorder.person_id AS "recorderPerson"
        FROM privacy_request request
        JOIN user_account subject ON subject.id = request.subject_user_id
        JOIN user_account recorder ON recorder.id = request.recorded_by
        WHERE request.id = ${id}::uuid FOR UPDATE OF request`;
      const row = rows[0];
      if (!row) throw new ForbiddenException();
      // A disclosure-only request destroys nothing, so the recorder may decide
      // it. Every kind that ends access needs a genuinely different reviewer.
      if (officer.personId === row.subjectPerson)
        throw new ForbiddenException();
      if (row.kind !== 'ACCESS' && officer.personId === row.recorderPerson)
        throw new ForbiddenException();
      if (
        row.status !== input.expectedStatus ||
        row.version !== input.expectedVersion ||
        row.expiresAt.getTime() <= Date.now()
      )
        throw new ConflictException();

      if (input.decision === 'APPROVE') {
        await transaction.$executeRaw`
          UPDATE privacy_request SET status = 'APPROVED',
            reviewed_by = ${officer.userId}::uuid, decided_at = clock_timestamp(),
            outcome = ${privacyOutcomes[row.kind as PrivacyKind]}, version = 1
          WHERE id = ${id}::uuid`;
        await this.audit(
          transaction,
          'privacy.approved',
          row.kind,
          officer.userId,
          id,
        );
      } else {
        await transaction.$executeRaw`
          UPDATE privacy_request SET status = 'REJECTED',
            reviewed_by = ${officer.userId}::uuid, decided_at = clock_timestamp(),
            version = 1
          WHERE id = ${id}::uuid`;
        await this.audit(
          transaction,
          'privacy.rejected',
          row.kind,
          officer.userId,
          id,
        );
      }
      return this.view(await this.load(transaction, id));
    });
  }

  /**
   * Apply the decision already recorded.
   *
   * This is the only method that changes anything about the subject, and for an
   * erasure it changes *access only*: the shared `retention_close_profile`
   * transition revokes sessions, factors, codes, outstanding links and grants and
   * deletes no person, account, publication, amendment or audit row. The
   * database refuses the completion unless the account really is closed, so a
   * service bug cannot record "erased" over a live account.
   */
  async complete(
    session: AuthenticatedMfa,
    id: string,
    input: { expectedVersion: number },
  ) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        privacyReviewAction,
      );
      const rows = await transaction.$queryRaw<
        {
          id: string;
          kind: string;
          status: string;
          version: number;
          subjectUserId: string;
        }[]
      >`SELECT request.id, request.kind, request.status, request.version,
          request.subject_user_id AS "subjectUserId"
        FROM privacy_request request
        WHERE request.id = ${id}::uuid FOR UPDATE OF request`;
      const row = rows[0];
      if (!row) throw new ForbiddenException();
      if (row.status !== 'APPROVED' || row.version !== input.expectedVersion)
        throw new ConflictException();

      let accessChanged = false;
      if (row.kind === 'ERASURE') {
        const closed = await transaction.$queryRaw<{ closed: boolean }[]>`
          SELECT retention_close_profile(${row.subjectUserId}::uuid) AS closed`;
        accessChanged = closed[0]?.closed === true;
        // The completion audit names the request, which a later restore may not
        // hold; this row names the closed account so that a restore from an
        // older backup can replay the closure from the off-host audit chain (#30).
        if (accessChanged)
          await this.audit(
            transaction,
            'privacy.profile.closed',
            'success',
            officer.userId,
            row.subjectUserId,
          );
        // SRS M07-05: crypto-shred the student's sealed free text. Destroying
        // the wrapped data key makes every v2 envelope about them unreadable;
        // the rows, the scores and the audit trail stay. The audit row names
        // the account so a restore replays the destruction (restore.ts).
        const shredded = await transaction.$queryRaw<{ shredded: boolean }[]>`
          SELECT subject_key_shred(${row.subjectUserId}::uuid) AS shredded`;
        if (shredded[0]?.shredded === true)
          await this.audit(
            transaction,
            'privacy.subject-key.destroyed',
            'success',
            officer.userId,
            row.subjectUserId,
          );
        const state = await transaction.$queryRaw<
          { status: string; disabledAt: Date | null }[]
        >`SELECT account.status::text AS status, account.disabled_at AS "disabledAt"
          FROM user_account account WHERE account.id = ${row.subjectUserId}::uuid`;
        if (state[0]?.status !== 'CLOSED' || !state[0].disabledAt)
          throw new ConflictException();
      }

      await transaction.$executeRaw`
        UPDATE privacy_request SET status = 'COMPLETED',
          completed_at = clock_timestamp(), version = 2
        WHERE id = ${id}::uuid`;
      await this.audit(
        transaction,
        'privacy.completed',
        row.kind,
        officer.userId,
        id,
      );
      return {
        ...this.view(await this.load(transaction, id)),
        accessChanged,
      };
    });
  }

  /**
   * Mark the instant that starts one evaluator profile's 30-day clock.
   *
   * The instant is required and must not be in the future: the clock starts from
   * a recorded discussion, never from "whenever the row was looked at". It is
   * immutable once set, because re-dating would silently restart the period.
   */
  async recordDiscussion(
    session: AuthenticatedMfa,
    input: EvaluatorDiscussionInput,
  ) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        privacyRecordAction,
      );
      const subject = await this.subject(transaction, input.accountEmail);
      if (subject.personId === officer.personId) throw new ForbiddenException();
      const existing = await transaction.$queryRaw<
        {
          finalDiscussionAt: Date | null;
          createdAt: Date;
          registrarPerson: string;
        }[]
      >`SELECT profile.final_discussion_at AS "finalDiscussionAt",
          profile.created_at AS "createdAt",
          registrar.person_id AS "registrarPerson"
        FROM evaluator_profile profile
        JOIN user_account registrar ON registrar.id = profile.created_by
        WHERE profile.user_id = ${subject.id}::uuid`;
      // The clock ends somebody's access, so one officer never owns both ends of
      // it: the profile must already have been registered by a different person,
      // and a discussion cannot predate that registration (F19).
      if (!existing[0] || existing[0].registrarPerson === officer.personId)
        throw new ForbiddenException();
      if (existing[0].finalDiscussionAt) {
        if (
          existing[0].finalDiscussionAt.getTime() !==
          new Date(input.finalDiscussionAt).getTime()
        )
          throw new ConflictException();
        return { status: 'recorded' as const };
      }
      const discussed = new Date(input.finalDiscussionAt).getTime();
      if (discussed < existing[0].createdAt.getTime() || discussed > Date.now())
        throw new ConflictException();
      await transaction.$executeRaw`
        UPDATE evaluator_profile SET final_discussion_at = ${input.finalDiscussionAt}::timestamptz
        WHERE user_id = ${subject.id}::uuid`;
      await this.audit(
        transaction,
        'privacy.profile.discussion',
        'success',
        officer.userId,
        subject.id,
      );
      return { status: 'recorded' as const };
    });
  }

  /**
   * One explicit, individually bounded extension of one profile's removal
   * instant. It never edits the global period, so the reviewed 30-day target
   * remains the default and an extension is a decision that has to be justified
   * by a closed reason code.
   */
  async extend(session: AuthenticatedMfa, input: RetentionExtensionInput) {
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        retentionOperateAction,
      );
      const subject = await this.subject(transaction, input.accountEmail);
      if (subject.personId === officer.personId) throw new ForbiddenException();
      const id = randomUUID();
      await transaction.$executeRaw`
        INSERT INTO retention_extension(id, user_id, extended_until, reason, decided_by)
        VALUES (${id}::uuid, ${subject.id}::uuid, ${input.extendedUntil}::timestamptz,
          ${input.reason}, ${officer.userId}::uuid)`;
      await this.audit(
        transaction,
        'retention.extended',
        input.reason,
        officer.userId,
        id,
      );
      const row = await transaction.$queryRaw<
        { extendedUntil: Date; createdAt: Date }[]
      >`SELECT extension.extended_until AS "extendedUntil",
          extension.created_at AS "createdAt"
        FROM retention_extension extension WHERE extension.id = ${id}::uuid`;
      return {
        id,
        extendedUntil: row[0]!.extendedUntil.toISOString(),
        recordedAt: row[0]!.createdAt.toISOString(),
        reason: input.reason,
      };
    });
  }

  /**
   * Operator read of the retention configuration and its recent evidence.
   *
   * The periods are returned as configured, the reconciliation rows are
   * minimised (kind, count, period and instant — never the subject of a profile
   * closure), and the counts are bounded aggregates. It is a governance read: it
   * says what happened, not who was affected.
   */
  async retentionStatus(
    session: AuthenticatedMfa,
    query: RetentionStatusQuery,
  ) {
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) throw new ForbiddenException();
    return this.transaction(async (transaction) => {
      const officer = await this.officer(
        transaction,
        session,
        privacyReadAction,
      );
      const periods = await transaction.$queryRaw<
        { name: string; days: number }[]
      >`SELECT setting.name, setting.days FROM retention_setting setting
        ORDER BY setting.name`;
      const evidence = await transaction.$queryRaw<
        {
          id: string;
          kind: string;
          periodName: string | null;
          affected: number;
          occurredAt: Date;
        }[]
      >(
        Prisma.sql`SELECT reconciliation.id, reconciliation.kind,
            reconciliation.period_name AS "periodName",
            reconciliation.affected, reconciliation.occurred_at AS "occurredAt"
          FROM retention_reconciliation reconciliation
          ${cursor ? Prisma.sql`WHERE (reconciliation.occurred_at, reconciliation.id) < (${cursor.occurredAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
          ORDER BY reconciliation.occurred_at DESC, reconciliation.id DESC
          LIMIT ${query.limit}`,
      );
      const pending = await transaction.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS total FROM evaluator_profile profile
        JOIN user_account account ON account.id = profile.user_id
        WHERE profile.final_discussion_at IS NOT NULL
        AND profile.removed_at IS NULL AND account.status <> 'CLOSED'`;
      const closed = await transaction.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS total FROM evaluator_profile profile
        WHERE profile.removed_at IS NOT NULL`;
      const last = evidence.at(-1);
      return {
        syntheticOnly: true,
        periods: Object.fromEntries(
          periods.map((period) => [period.name, period.days]),
        ),
        profilesAwaitingRemoval: pending[0]?.total ?? 0,
        profilesRemoved: closed[0]?.total ?? 0,
        evidence: evidence.map((row) => ({
          id: row.id,
          kind: row.kind,
          period: row.periodName,
          affected: row.affected,
          occurredAt: row.occurredAt.toISOString(),
        })),
        nextCursor:
          evidence.length === query.limit && last
            ? encodeCursor({
                occurredAt: last.occurredAt.toISOString(),
                id: last.id,
              })
            : null,
        canOperate: officer.actions.has(retentionOperateAction),
      };
    });
  }

  /**
   * Operator-triggered bounded sweep, with the same code path the worker timer
   * uses. The batch is caller-bounded, the instant is server-side unless a test
   * supplies one, and the summary reports only counts plus the `noop` flag that
   * makes a second simultaneous run observably harmless.
   */
  async runRetention(session: AuthenticatedMfa, input: RetentionJobInput) {
    // Authorise and commit first. The sweep then runs in its own transaction so
    // an operator-triggered run and the worker timer share one implementation
    // rather than one calling the other's connection.
    const officer = await this.transaction((transaction) =>
      this.officer(transaction, session, retentionOperateAction),
    );
    const summary: RetentionSummary = await sweepRetention(
      this.retentionPool(),
      { batch: input.batch },
    );
    await this.auditOperatorRun(officer.userId, summary);
    return summary;
  }

  /**
   * The operator-triggered run is recorded on its own connection: `sweepRetention`
   * commits before it returns, so the operator row is a separate, later fact and
   * never part of the batch it describes.
   */
  private async auditOperatorRun(actorId: string, summary: RetentionSummary) {
    await this.database.auditEvent.create({
      data: {
        action: 'retention.operated',
        outcome: summary.noop ? 'noop' : 'success',
        actorId,
        targetId: summary.batchId,
        correlationId: randomUUID(),
      },
    });
  }
}

function encodeCursor(row: { occurredAt: string; id: string }) {
  return Buffer.from(`${row.occurredAt}|${row.id}`, 'utf8')
    .toString('base64url')
    .replace(/=+$/, '');
}

function decodeCursor(value: string) {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) return null;
  let text: string;
  try {
    text = Buffer.from(value, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const separator = text.indexOf('|');
  if (separator < 0) return null;
  const occurredAt = text.slice(0, separator);
  const id = text.slice(separator + 1);
  if (encodeCursor({ occurredAt, id }) !== value) return null;
  // Canonical on both halves: anything JavaScript tolerates but PostgreSQL does
  // not would otherwise become a server fault.
  if (!canonicalInstant(occurredAt)) return null;
  if (!z.uuid().safeParse(id).success) return null;
  return { occurredAt, id };
}
