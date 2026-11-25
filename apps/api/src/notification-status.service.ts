import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { z } from 'zod';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import { canonicalInstant } from './cursor-instant';
import { isRoleActionAllowed } from './permission-catalog';
import {
  notificationStatuses,
  toStatusView,
  type NotificationList,
  type NotificationStatus,
  type NotificationStatusQuery,
} from './notification-policy';

type Transaction = Prisma.TransactionClient;

/**
 * Operator-facing read of the notification lifecycle.
 *
 * This is a *read* surface with a single narrow action (`security.events.read`,
 * P29). It deliberately cannot mutate, retry, resend or reveal a recipient,
 * token or body: an operator can see that a notification is owed, was sent, or
 * stopped and why, and nothing that would let them deliver or redeem it. It is
 * a governance read, so it never confers coursework access.
 */
const NOTIFICATION_ACTION = 'security.events.read';
const NOTIFICATION_KIND = 'governance';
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

type Row = {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  reason: string | null;
  created_at: Date;
  finished_at: Date | null;
  secret_retained: boolean;
};

@Injectable()
export class NotificationStatusService {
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
   * The acting session must be live and MFA-current, and must hold exactly one
   * current grant of `security.events.read` under a role the catalog allows it
   * for. A held title, an expired grant or a grant on another resource kind is
   * not authority.
   */
  private async authorized(
    transaction: Transaction,
    session: AuthenticatedMfa,
  ): Promise<{ canRead: true }> {
    const roles = rolesFor(NOTIFICATION_ACTION);
    const rows = await transaction.$queryRaw<{ allowed: boolean }[]>(
      Prisma.sql`SELECT EXISTS (
        SELECT 1 FROM user_account account
        JOIN mfa_challenge challenge ON challenge.user_id = account.id
        JOIN totp_factor factor ON factor.user_id = account.id
        JOIN role_assignment assignment ON assignment.user_id = account.id
        JOIN role ON role.id = assignment.role_id
        JOIN permission_grant permission ON permission.assignment_id = assignment.id
        WHERE account.id = ${session.userId}::uuid AND account.status = 'ACTIVE'
        AND account.disabled_at IS NULL
        AND account.auth_version = ${session.authVersion}
        AND challenge.id = ${session.challengeId}::uuid
        AND challenge.auth_version = account.auth_version
        AND challenge.revoked_at IS NULL AND factor.verified_at IS NOT NULL
        AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
        AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
        AND challenge.authenticated_until > statement_timestamp()
        AND role.code IN (${Prisma.join(roles)})
        AND assignment.revoked_at IS NULL
        AND assignment.valid_from <= statement_timestamp()
        AND (assignment.valid_until IS NULL OR assignment.valid_until > statement_timestamp())
        AND permission.action = ${NOTIFICATION_ACTION}
        AND permission.resource_kind = ${NOTIFICATION_KIND}
        AND permission.revoked_at IS NULL
        AND permission.valid_from <= statement_timestamp()
        AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())
      ) AS allowed`,
    );
    if (!rows[0]?.allowed) throw new ForbiddenException();
    return { canRead: true };
  }

  /**
   * Bounded keyset listing. The cursor is the opaque `createdAt|id` pair of the
   * last delivered row; a malformed or non-canonical cursor is rejected rather
   * than repaired, so it cannot be used to skip or widen the window.
   */
  async list(
    session: AuthenticatedMfa,
    query: NotificationStatusQuery,
  ): Promise<NotificationList> {
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) throw new BadRequestException();
    return this.transaction(async (transaction) => {
      await this.authorized(transaction, session);
      const rows = await transaction.$queryRaw<Row[]>(
        Prisma.sql`SELECT notification.id, notification.kind, notification.status,
            notification.attempts, notification.reason,
            notification.created_at, notification.finished_at,
            (notification.encrypted_secret IS NOT NULL) AS secret_retained
          FROM notification
          ${cursor ? Prisma.sql`WHERE (notification.created_at, notification.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
          ORDER BY notification.created_at DESC, notification.id DESC
          LIMIT ${query.limit + 1}`,
      );
      const page = rows.slice(0, query.limit);
      const counts = await transaction.$queryRaw<
        { status: NotificationStatus; count: number }[]
      >`SELECT status::text AS status, count(*)::int AS count FROM notification GROUP BY status`;
      const totals = Object.fromEntries(
        notificationStatuses.map((status) => [status, 0]),
      ) as Record<NotificationStatus, number>;
      for (const row of counts) {
        if (Object.hasOwn(totals, row.status))
          totals[row.status] = Number(row.count);
      }
      const last = page.at(-1);
      return {
        items: page.map(toStatusView),
        // Retry is intentionally not offered: a terminal row stays terminal and
        // a fresh action needs a fresh business decision, not an operator nudge.
        nextCursor:
          rows.length > query.limit && last ? encodeCursor(last) : null,
        counts: totals,
        canRetry: false,
      };
    });
  }
}

function encodeCursor(row: { created_at: Date; id: string }) {
  return Buffer.from(`${row.created_at.toISOString()}|${row.id}`, 'utf8')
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
  const createdAt = text.slice(0, separator);
  const id = text.slice(separator + 1);
  // Non-canonical decoding is refused instead of normalised. Validity comes first:
  // re-encoding an invalid date throws.
  if (!canonicalInstant(createdAt)) return null;
  if (encodeCursor({ created_at: new Date(createdAt), id }) !== value)
    return null;
  if (!z.uuid().safeParse(id).success) return null;
  return { createdAt, id };
}
