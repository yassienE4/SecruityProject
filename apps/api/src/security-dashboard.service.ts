import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import { rolesFor } from './scoped-authority';
import { ruleDescription } from './anomaly-detection';

type Transaction = Prisma.TransactionClient;

const ACTION = 'security.events.read';
const KIND = 'governance';

/**
 * SRS M10-02: the CISO security and health dashboard.
 *
 * Aggregates only. Every figure is a count over the audit trail, sessions or
 * workflow tables; no row identifies a person, an address or a record, so the
 * dashboard cannot be used to browse academic data or to target an account.
 * Access needs a university-scope grant of `security.events.read`, which the
 * reviewed catalog gives the security officer and the platform administrator,
 * and every view is itself audited.
 */
@Injectable()
export class SecurityDashboardService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private async authorized(
    transaction: Transaction,
    session: AuthenticatedMfa,
  ) {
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
        AND challenge.consumed_at > statement_timestamp() - interval '8 hours'
        AND challenge.last_activity_at > statement_timestamp() - interval '15 minutes'
        AND challenge.authenticated_until > statement_timestamp()
        AND role.code IN (${Prisma.join(rolesFor(ACTION))})
        AND assignment.scope_type = 'UNIVERSITY'
        AND assignment.revoked_at IS NULL
        AND assignment.valid_from <= statement_timestamp()
        AND (assignment.valid_until IS NULL OR assignment.valid_until > statement_timestamp())
        AND permission.action = ${ACTION}
        AND permission.resource_kind = ${KIND}
        AND permission.revoked_at IS NULL
        AND permission.valid_from <= statement_timestamp()
        AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())
      ) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  async dashboard(session: AuthenticatedMfa) {
    const result = await this.database.$transaction(async (transaction) => {
      if (!(await this.authorized(transaction, session))) return null;
      const count = async (sql: Prisma.Sql) =>
        Number(
          (await transaction.$queryRaw<{ total: bigint }[]>(sql))[0]?.total ??
            0,
        );
      const window = Prisma.sql`created_at > statement_timestamp() - interval '24 hours'`;
      const failedSignInsByHour = await transaction.$queryRaw<
        { hour: Date; total: bigint }[]
      >`SELECT date_trunc('hour', created_at) AS hour, count(*) AS total
        FROM audit_event
        WHERE action IN ('auth.password', 'auth.factor', 'auth.step-up', 'auth.passkey')
        AND outcome = 'denied'
        AND created_at > statement_timestamp() - interval '24 hours'
        GROUP BY 1 ORDER BY 1`;
      const deniedByAction = await transaction.$queryRaw<
        { action: string; total: bigint }[]
      >`SELECT action, count(*) AS total FROM audit_event
        WHERE outcome = 'denied' AND action NOT LIKE 'auth.%'
        AND created_at > statement_timestamp() - interval '24 hours'
        GROUP BY action ORDER BY total DESC, action LIMIT 8`;
      const binding = await transaction.$queryRaw<
        { outcome: string; total: bigint }[]
      >`SELECT outcome, count(*) AS total FROM audit_event
        WHERE action = 'auth.session.binding'
        AND created_at > statement_timestamp() - interval '24 hours'
        GROUP BY outcome ORDER BY outcome`;
      const accounts = await transaction.$queryRaw<
        { status: string; total: bigint }[]
      >`SELECT status, count(*) AS total FROM user_account GROUP BY status ORDER BY status`;
      const backup = await transaction.$queryRaw<
        { action: string; at: Date }[]
      >`SELECT DISTINCT ON (action) action, created_at AS at FROM audit_event
        WHERE action IN ('backup.verified', 'backup.failed')
        ORDER BY action, created_at DESC`;
      const auditExport = (
        await transaction.$queryRaw<{ at: Date | null; batches: bigint }[]>`
          SELECT max(sealed_at) AS at, count(sealed_at) AS batches FROM audit_export_batch`
      )[0];
      // SRS M10-03: detections raised by the worker's rules. The one place the
      // dashboard names something specific: an account or audit event id (never
      // a name or email), because a security officer must be able to act on it.
      const openAlerts = await transaction.$queryRaw<
        { severity: string; total: bigint }[]
      >`SELECT severity, count(*) AS total FROM security_alert
        WHERE status = 'OPEN' GROUP BY severity`;
      const recentAlerts = await transaction.$queryRaw<
        {
          id: string;
          rule: string;
          severity: string;
          subjectKind: string;
          subjectId: string;
          windowStart: Date;
          eventCount: number;
          status: string;
          lastSeenAt: Date;
          acknowledgedAt: Date | null;
        }[]
      >`SELECT id, rule, severity, subject_kind AS "subjectKind",
          subject_id AS "subjectId", window_start AS "windowStart",
          event_count AS "eventCount", status, last_seen_at AS "lastSeenAt",
          acknowledged_at AS "acknowledgedAt"
        FROM security_alert
        ORDER BY (status = 'OPEN') DESC, last_seen_at DESC LIMIT 25`;
      const data = {
        syntheticOnly: true,
        generatedAt: new Date().toISOString(),
        windowHours: 24,
        authentication: {
          failedSignIns: await count(
            Prisma.sql`SELECT count(*) AS total FROM audit_event WHERE action IN ('auth.password', 'auth.factor', 'auth.step-up', 'auth.passkey') AND outcome = 'denied' AND ${window}`,
          ),
          successfulSignIns: await count(
            Prisma.sql`SELECT count(*) AS total FROM audit_event WHERE action IN ('auth.totp', 'auth.recovery-code', 'auth.passkey') AND outcome = 'authenticated' AND ${window}`,
          ),
          failedSignInsByHour: failedSignInsByHour.map((row) => ({
            hour: row.hour,
            count: Number(row.total),
          })),
          throttledSignIns: await count(
            Prisma.sql`SELECT count(*) AS total FROM audit_event WHERE action LIKE 'auth.%throttled%' AND ${window}`,
          ),
        },
        sessions: {
          active: await count(
            Prisma.sql`SELECT count(*) AS total FROM mfa_challenge
              WHERE consumed_at IS NOT NULL AND revoked_at IS NULL
              AND consumed_at > statement_timestamp() - interval '8 hours'
              AND last_activity_at > statement_timestamp() - interval '15 minutes'
              AND authenticated_until > statement_timestamp()`,
          ),
          suspendedForStepUp: await count(
            Prisma.sql`SELECT count(*) AS total FROM mfa_challenge
              WHERE step_up_required_at IS NOT NULL AND revoked_at IS NULL
              AND authenticated_until > statement_timestamp()`,
          ),
          bindingEvents: binding.map((row) => ({
            outcome: row.outcome,
            count: Number(row.total),
          })),
        },
        authorization: {
          denials: await count(
            Prisma.sql`SELECT count(*) AS total FROM audit_event WHERE outcome = 'denied' AND action NOT LIKE 'auth.%' AND ${window}`,
          ),
          topDeniedActions: deniedByAction.map((row) => ({
            action: row.action,
            count: Number(row.total),
          })),
        },
        accounts: accounts.map((row) => ({
          status: row.status,
          count: Number(row.total),
        })),
        workflow: {
          gradesAwaitingApproval: await count(
            Prisma.sql`SELECT count(*) AS total FROM grade_draft draft
              WHERE draft.confirmed_at IS NOT NULL AND draft.approved_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM grade_publication publication
                WHERE publication.grade_id = draft.grade_id)`,
          ),
          amendmentsPending: await count(
            Prisma.sql`SELECT count(*) AS total FROM grade_amendment
              WHERE status = 'PENDING' AND expires_at > statement_timestamp()`,
          ),
          uploadsQuarantined: await count(
            Prisma.sql`SELECT count(*) AS total FROM private_file
              WHERE status = 'REJECTED'
              AND received_at > statement_timestamp() - interval '24 hours'`,
          ),
        },
        detections: {
          open: Object.fromEntries(
            ['high', 'medium', 'info'].map((severity) => [
              severity,
              Number(
                openAlerts.find((row) => row.severity === severity)?.total ?? 0,
              ),
            ]),
          ),
          recent: recentAlerts.map((row) => ({
            ...row,
            description: ruleDescription(row.rule) ?? row.rule,
            subjectId: row.subjectKind === 'system' ? null : row.subjectId,
          })),
        },
        resilience: {
          lastVerifiedBackupAt:
            backup.find((row) => row.action === 'backup.verified')?.at ?? null,
          lastFailedBackupAt:
            backup.find((row) => row.action === 'backup.failed')?.at ?? null,
          lastAuditExportAt: auditExport?.at ?? null,
          auditExportBatches: Number(auditExport?.batches ?? 0),
        },
      };
      await transaction.auditEvent.create({
        data: {
          action: 'security.dashboard.viewed',
          actorId: session.userId,
          correlationId: randomUUID(),
          outcome: 'success',
        },
      });
      return data;
    });
    if (!result) {
      await this.database.auditEvent.create({
        data: {
          action: 'security.dashboard.denied',
          actorId: session.userId,
          correlationId: randomUUID(),
          outcome: 'denied',
        },
      });
      throw new ForbiddenException();
    }
    return result;
  }

  /** SRS M10-03: a security officer acknowledges one detection, once. */
  async acknowledge(session: AuthenticatedMfa, id: string) {
    const outcome = await this.database.$transaction(async (transaction) => {
      if (!(await this.authorized(transaction, session))) return 'denied';
      const updated = await transaction.$executeRaw`
        UPDATE security_alert SET status = 'ACKNOWLEDGED',
          acknowledged_by = ${session.userId}::uuid,
          acknowledged_at = clock_timestamp()
        WHERE id = ${id}::uuid AND status = 'OPEN'`;
      if (!updated) return 'conflict';
      await transaction.auditEvent.create({
        data: {
          action: 'security.alert.acknowledged',
          actorId: session.userId,
          targetId: id,
          correlationId: randomUUID(),
          outcome: 'success',
        },
      });
      return 'acknowledged';
    });
    if (outcome === 'denied') {
      await this.database.auditEvent.create({
        data: {
          action: 'security.alert.denied',
          actorId: session.userId,
          targetId: id,
          correlationId: randomUUID(),
          outcome: 'denied',
        },
      });
      throw new ForbiddenException();
    }
    if (outcome === 'conflict') throw new ConflictException();
    return { status: 'acknowledged' as const, id };
  }
}
