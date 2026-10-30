import { createHash, randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import {
  conflictFree,
  reportingPredicate,
  type Actor,
  type GrantPair,
  type SessionActor,
} from './scoped-authority';
import {
  REPORT_KIND,
  aggregateAction,
  coarseCell,
  coarseMean,
  coarseRemainder,
  exportAction,
  exportFilename,
  identifiableAction,
  renderRosterCsv,
  reportRequirement,
  rosterColumns,
  smallCohortThreshold,
  type ReportView,
  type RosterRow,
} from './report-policy';

type Transaction = Prisma.TransactionClient;

/**
 * The reviewed reporting actions, each read on the `report` resource kind and
 * each checked against the catalog independently.
 *
 * None is derived from another: an aggregate viewer is not thereby an identifiable
 * reader, and neither is an exporter. `cataloguePairs` is a **union of narrow
 * arms** for the one question "which assignments may I report on at all?" — each
 * arm still carries its own catalog role check inside `authorityFor`, so it is not
 * a widening of any single action, and the named rows and the export are checked
 * again on their own routes.
 */
const aggregatePairs: readonly GrantPair[] = [
  { action: aggregateAction, kind: REPORT_KIND },
];
const identifiablePairs: readonly GrantPair[] = [
  { action: identifiableAction, kind: REPORT_KIND },
];
const exportPairs: readonly GrantPair[] = [
  { action: exportAction, kind: REPORT_KIND },
];
const cataloguePairs: readonly GrantPair[] = [
  ...aggregatePairs,
  ...identifiablePairs,
  ...exportPairs,
];

/**
 * How long an artifact stays downloadable. Short enough that a link shared by
 * accident is not a standing grant; the download route re-checks authority on
 * every request anyway, so expiry is a second, independent bound.
 */
const exportWindow = '60 minutes';

/**
 * The largest artifact this slice will produce. A cohort above it is refused
 * rather than truncated: an export that silently stops is worse than one that
 * says it is too large.
 */
const maximumExportBytes = 2 * 1024 * 1024;

type AssignmentRow = {
  id: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  title: string;
  dueAt: Date;
  dueTimeZone: string;
  maxScore: number;
  resultsPublishedAt: Date | null;
  version: number;
};

type RosterDbRow = {
  personId: string;
  displayName: string;
  publishedRevision: number | null;
  score: number | null;
  maximumScore: number | null;
  publishedAt: Date | null;
  revisionCount: number;
};

type ExportRecord = {
  id: string;
  view: string;
  assignmentId: string;
  offeringId: string;
  requestedBy: string;
  rowCount: number;
  createdAt: Date;
  expiresAt: Date;
};

const assignmentColumns = Prisma.sql`course_assignment.id,
  course_assignment.offering_id AS "offeringId", course.code AS "courseCode",
  course_offering.section_code AS "sectionCode", term.code AS "termCode",
  course_assignment.title, course_assignment.due_at AS "dueAt",
  course_assignment.due_time_zone AS "dueTimeZone",
  course_assignment.max_score AS "maxScore",
  course_assignment.results_published_at AS "resultsPublishedAt",
  course_assignment.version`;

/**
 * The roster is the *published* history only: one row per enrollment of the
 * assignment's own delivery, with the latest published revision of that
 * student's container (or nothing at all when no result has been released). A
 * draft, a feedback body and an unpublished mark are structurally absent, so the
 * identifiable report cannot become a way to read work in progress.
 *
 * Ordering is by `person_id`, so the keyset cursor is a real continuation rather
 * than a position that shifts when a display name changes.
 */
const rosterSql = (assignmentId: string) =>
  Prisma.sql`SELECT enrollment.person_id AS "personId",
      person.display_name AS "displayName",
      latest.revision AS "publishedRevision",
      latest.score,
      latest.maximum_score AS "maximumScore",
      latest.published_at AS "publishedAt",
      COALESCE(editions.total, 0)::int AS "revisionCount"
    FROM assignment course_assignment
    JOIN enrollment enrollment
      ON enrollment.offering_id = course_assignment.offering_id
      AND enrollment.status = 'ENROLLED'
    JOIN person ON person.id = enrollment.person_id
    LEFT JOIN grade container ON container.assignment_id = course_assignment.id
      AND container.enrollment_id = enrollment.id
    LEFT JOIN LATERAL (
      SELECT publication.revision, publication.score,
        publication.maximum_score, publication.published_at
      FROM grade_publication publication
      WHERE publication.grade_id = container.id
      ORDER BY publication.revision DESC
      LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS total FROM grade_publication publication
      WHERE publication.grade_id = container.id
    ) editions ON true
    WHERE course_assignment.id = ${assignmentId}::uuid
    ORDER BY enrollment.person_id`;

@Injectable()
export class ReportService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private transaction<Result>(
    operation: (transaction: Transaction) => Promise<Result>,
  ) {
    return this.database.$transaction(operation, {
      isolationLevel: 'ReadCommitted',
      timeout: 15000,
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
   * The acting person, re-derived from the session on every request. A revoked
   * session, a disabled account or a rotated authentication version fails here
   * before any report row is read.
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

  /**
   * Denials are written on their own connection so the row survives the refused
   * transaction. Only the action, the account and a safe identifier are copied: no
   * name, mark, filter or filter value reaches a denial row.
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

  /** The assignments the caller may report on right now. */
  private assignments(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    query: { after?: string; limit: number },
    pairs: readonly GrantPair[],
  ) {
    return transaction.$queryRaw<AssignmentRow[]>(
      Prisma.sql`SELECT ${assignmentColumns}
        FROM ${this.reportScope(session, actor, pairs)}
        ${query.after ? Prisma.sql`AND course_assignment.id > ${query.after}::uuid` : Prisma.empty}
        ORDER BY course_assignment.id
        LIMIT ${query.limit}`,
    );
  }

  /**
   * The one FROM clause every report query joins through: the assignment, its
   * delivery, course and term, restricted to the deliveries this session may
   * report on through exactly these actions.
   *
   * Keeping it in one place is what stops a second query from filtering by a
   * near-miss rule — the whole authorization question is answered by
   * `reportingPredicate`, once.
   */
  private reportScope(
    session: AuthenticatedMfa,
    actor: Actor,
    pairs: readonly GrantPair[],
  ) {
    return Prisma.sql`assignment course_assignment
      JOIN offering course_offering ON course_offering.id = course_assignment.offering_id
      JOIN course ON course.id = course_offering.course_id
      JOIN academic_term term ON term.id = course_offering.term_id
      WHERE ${reportingPredicate(
        this.sessionActor(session),
        actor,
        pairs,
        Prisma.sql`course_assignment.offering_id`,
      )}`;
  }

  /**
   * One assignment, but only if this session may report on it through exactly
   * these actions. A missing assignment and an unauthorized one both return
   * nothing, so every caller converts them into the same denial and the route is
   * not an existence oracle. The lookup is by identifier rather than a scan of a
   * page, so an assignment beyond the first page is not spuriously denied.
   */
  private async reportable(
    transaction: Transaction,
    session: AuthenticatedMfa,
    actor: Actor,
    assignmentId: string,
    pairs: readonly GrantPair[],
  ) {
    const rows = await transaction.$queryRaw<AssignmentRow[]>(
      Prisma.sql`SELECT ${assignmentColumns}
        FROM ${this.reportScope(session, actor, pairs)}
        AND course_assignment.id = ${assignmentId}::uuid
        LIMIT 1`,
    );
    return rows[0];
  }

  /**
   * The published roster of one assignment.
   *
   * The conflict term is applied explicitly: a person enrolled in the delivery
   * they oversee cannot read its cohort through an oversight action, exactly as
   * the staff reader rule refuses self-marking and amendment review. The predicate
   * already carries this term; the explicit check makes the refusal a *denial*
   * rather than an empty roster that a caller could read as "nobody is enrolled".
   */
  private async roster(
    transaction: Transaction,
    actor: Actor,
    assignment: AssignmentRow,
  ): Promise<RosterRow[] | null> {
    const conflict = (
      await transaction.$queryRaw<{ conflicted: boolean }[]>(
        Prisma.sql`SELECT NOT (${conflictFree(
          actor,
          Prisma.sql`${assignment.offeringId}::uuid`,
        )}) AS conflicted`,
      )
    )[0];
    if (conflict?.conflicted) return null;
    const rows = await transaction.$queryRaw<RosterDbRow[]>(
      Prisma.sql`${rosterSql(assignment.id)}`,
    );
    return rows.map((row): RosterRow => ({
      personId: row.personId,
      displayName: row.displayName,
      publishedRevision: row.publishedRevision,
      score: row.score,
      maximumScore: row.maximumScore,
      publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
      amended: (row.publishedRevision ?? 0) > 1,
      revisionCount: row.revisionCount,
    }));
  }

  private presentAssignment(row: AssignmentRow) {
    return {
      id: row.id,
      offeringId: row.offeringId,
      courseCode: row.courseCode,
      sectionCode: row.sectionCode,
      termCode: row.termCode,
      title: row.title,
      dueAt: row.dueAt,
      maxScore: row.maxScore,
      resultsPublished: row.resultsPublishedAt !== null,
    };
  }

  /**
   * The report catalogue: the assignments this session may report on, and which
   * reporting actions it actually holds.
   *
   * An actor who holds **no** reporting action is refused, not given an empty
   * successful list: "there is nothing you may report on" and "you may report,
   * and there is nothing here" are different answers, and conflating them would
   * let a caller read a missing permission as an empty result. The action flags
   * are computed with the same predicate the routes use, so a surface never
   * offers a view the route would refuse.
   */
  async catalogue(
    session: AuthenticatedMfa,
    query: { after?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      // Asked of the whole scope, not only of the rows on this page: a caller may
      // hold an action over a unit that currently has no assignment, and that is
      // still authority to report.
      const holds = async (pairs: readonly GrantPair[]) => {
        const found = (
          await transaction.$queryRaw<{ allowed: boolean }[]>(
            Prisma.sql`SELECT EXISTS (
              SELECT 1 FROM offering course_offering
              WHERE ${reportingPredicate(
                this.sessionActor(session),
                actor,
                pairs,
                Prisma.sql`course_offering.id`,
              )}
            ) AS allowed`,
          )
        )[0];
        return found?.allowed === true;
      };
      const canAggregate = await holds(aggregatePairs);
      const canIdentify = await holds(identifiablePairs);
      const canExport = await holds(exportPairs);
      if (!canAggregate && !canIdentify && !canExport)
        await this.deny('report.denied', actor.userId);
      const rows = await this.assignments(
        transaction,
        session,
        actor,
        query,
        cataloguePairs,
      );
      return {
        syntheticOnly: true,
        requirement: reportRequirement,
        threshold: smallCohortThreshold,
        manageable: rows.length > 0,
        canAggregate,
        canIdentify,
        canExport,
        assignments: rows.map((row) => this.presentAssignment(row)),
        next: rows.length === query.limit ? rows.at(-1)!.id : null,
      };
    });
  }

  /**
   * Counted oversight of one assignment.
   *
   * No identity, mark or feedback is read at all. Every number returned is a
   * `coarseCell`, and the pending split is a `coarseRemainder` of two coarse cells
   * rather than a subtraction of raw counts, so the split cannot be used to
   * recover a hidden total. A withheld cell is `null`, never `0` or the threshold,
   * so a caller cannot tell whether the hidden cohort was empty or just small.
   */
  async aggregate(session: AuthenticatedMfa, assignmentId: string) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const assignment = await this.reportable(
        transaction,
        session,
        actor,
        assignmentId,
        aggregatePairs,
      );
      if (!assignment)
        await this.deny('report.denied', actor.userId, assignmentId);
      const counts = (
        await transaction.$queryRaw<
          { enrolled: number; published: number; amended: number }[]
        >(
          Prisma.sql`SELECT
              count(*)::int AS enrolled,
              count(latest.revision)::int AS published,
              count(CASE WHEN latest.revision > 1 THEN 1 END)::int AS amended
            FROM enrollment enrollment
            LEFT JOIN grade container ON container.assignment_id = ${assignmentId}::uuid
              AND container.enrollment_id = enrollment.id
            LEFT JOIN LATERAL (
              SELECT publication.revision FROM grade_publication publication
              WHERE publication.grade_id = container.id
              ORDER BY publication.revision DESC LIMIT 1
            ) latest ON true
            WHERE enrollment.offering_id = ${assignment!.offeringId}::uuid
            AND enrollment.status = 'ENROLLED'`,
        )
      )[0]!;
      const scores = (
        await transaction.$queryRaw<{ total: number; count: number }[]>(
          Prisma.sql`SELECT COALESCE(sum(latest.score), 0)::int AS total,
              count(*)::int AS count
            FROM enrollment enrollment
            JOIN grade container ON container.assignment_id = ${assignmentId}::uuid
              AND container.enrollment_id = enrollment.id
            JOIN LATERAL (
              SELECT publication.revision, publication.score
              FROM grade_publication publication
              WHERE publication.grade_id = container.id
              ORDER BY publication.revision DESC LIMIT 1
            ) latest ON true
            WHERE enrollment.offering_id = ${assignment!.offeringId}::uuid
            AND enrollment.status = 'ENROLLED'`,
        )
      )[0]!;
      const enrolled = coarseCell(counts.enrolled);
      const published = coarseCell(counts.published);
      return {
        syntheticOnly: true,
        requirement: reportRequirement,
        threshold: smallCohortThreshold,
        assignment: this.presentAssignment(assignment!),
        counts: {
          enrolled,
          published,
          pending: coarseRemainder({ total: enrolled, part: published }),
          amended: coarseCell(counts.amended),
        },
        meanScore: coarseMean(scores.total, scores.count),
        notice:
          'A withheld count is not zero: it means the cohort is smaller than the disclosure threshold. Counts here describe groups and are not claimed to be anonymous.',
      };
    });
  }

  /**
   * The identifiable assessment report for one assignment.
   *
   * `report.identifiable` is a *separate* action from `report.aggregate`: a
   * manager who holds only the aggregate action reaches this route and is
   * uniformly refused. The rows are the published revision history joined to the
   * delivery's enrollments, so an unreleased mark and a draft are absent rather
   * than filtered out of a wider read.
   *
   * The small-cohort rule is deliberately *not* applied to the named rows here.
   * An explicit identifiable-report permission is the authority for named rows;
   * withholding them would make a legitimately authorized small module
   * unreportable and would be a restriction the reviewed permission map does not
   * impose. The threshold governs the *counts-only* surface, which is what stops
   * an aggregate viewer inferring identities — see `report-policy.ts` and the
   * evidence doc, which does not claim either surface is anonymous.
   */
  async rosterReport(
    session: AuthenticatedMfa,
    query: { assignmentId: string; after?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const assignment = await this.reportable(
        transaction,
        session,
        actor,
        query.assignmentId,
        identifiablePairs,
      );
      if (!assignment)
        await this.deny('report.denied', actor.userId, query.assignmentId);
      const roster = await this.roster(transaction, actor, assignment!);
      if (!roster)
        await this.deny('report.denied', actor.userId, query.assignmentId);
      // Keyset continuation over the already-authorized rows: a cursor cannot
      // widen scope, and a page boundary cannot be differenced into a count of
      // rows the caller cannot see.
      const remaining = query.after
        ? roster!.filter((row) => row.personId > query.after!)
        : roster!;
      const page = remaining.slice(0, query.limit);
      return {
        syntheticOnly: true,
        requirement: reportRequirement,
        assignment: this.presentAssignment(assignment!),
        items: page,
        columns: rosterColumns,
        next: remaining.length > query.limit ? page.at(-1)!.personId : null,
        truncated: remaining.length > query.limit,
        notice:
          'These are named, published results within this one assignment. Individual marks require this separate identifiable-report permission; aggregate oversight does not grant it.',
      };
    });
  }

  /**
   * Generates and records one export.
   *
   * Order of operations is the contract:
   *   1. re-check `report.export` — not `report.identifiable` — against the exact
   *      assignment, before any row is read;
   *   2. render the reviewed view through the same predicate a read uses, so an
   *      export can never be wider than the report it names;
   *   3. refuse an artifact above the bound rather than writing a partial one;
   *   4. write the oversight record, the artifact and the audit row in one
   *      transaction, so a failed audit leaves no artifact to download.
   *
   * The record carries the row count and the digest rather than the body:
   * oversighting an export must not become a second copy of the report.
   */
  async requestExport(
    session: AuthenticatedMfa,
    input: { view: ReportView; assignmentId: string },
  ) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const assignment = await this.reportable(
        transaction,
        session,
        actor,
        input.assignmentId,
        exportPairs,
      );
      if (!assignment)
        await this.deny('report.denied', actor.userId, input.assignmentId);
      const roster = await this.roster(transaction, actor, assignment!);
      if (!roster)
        await this.deny('report.denied', actor.userId, input.assignmentId);
      const body = renderRosterCsv(roster!);
      if (Buffer.byteLength(body, 'utf8') > maximumExportBytes)
        throw new ConflictException();
      const id = randomUUID();
      const digest = createHash('sha256').update(body, 'utf8').digest('hex');
      await transaction.$executeRaw`
        INSERT INTO report_export(
          id, view, assignment_id, offering_id, requested_by, row_count,
          content_sha256, expires_at
        ) VALUES (
          ${id}::uuid, ${input.view}, ${assignment!.id}::uuid,
          ${assignment!.offeringId}::uuid, ${actor.userId}::uuid,
          ${roster!.length}, ${digest},
          clock_timestamp() + interval '${Prisma.raw(exportWindow)}'
        )`;
      await transaction.$executeRaw`
        INSERT INTO report_export_body(export_id, content_text)
        VALUES (${id}::uuid, ${body})`;
      // The audit names who exported, which view and how many rows. It carries no
      // name, mark or body, so the audit trail is not a second export.
      await this.success(transaction, 'report.exported', actor.userId, id);
      const record = await this.exportRecord(transaction, id);
      return {
        syntheticOnly: true,
        requirement: reportRequirement,
        export: this.presentExport(record!),
      };
    });
  }

  /** One export's oversight record, or nothing. */
  private async exportRecord(transaction: Transaction, id: string) {
    const rows = await transaction.$queryRaw<ExportRecord[]>`
      SELECT export.id, export.view, export.assignment_id AS "assignmentId",
        export.offering_id AS "offeringId", export.requested_by AS "requestedBy",
        export.row_count AS "rowCount", export.created_at AS "createdAt",
        export.expires_at AS "expiresAt"
      FROM report_export export WHERE export.id = ${id}::uuid`;
    return rows[0];
  }

  private presentExport(record: ExportRecord) {
    return {
      id: record.id,
      view: record.view,
      assignmentId: record.assignmentId,
      rowCount: record.rowCount,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      downloadPath: `/api/reports/exports/${record.id}/download`,
    };
  }

  /**
   * Downloads one artifact.
   *
   * This is a *separate* authorization from generation. The export action is
   * re-derived against the offering on this request, so revoking the grant,
   * ending the teaching duty, withdrawing the person's enrollment, disabling the
   * account or letting the artifact expire all deny the very next download even
   * though the record and its bytes still exist. Only the account that generated
   * it may retrieve it, and a foreign or unknown identifier is the same refusal as
   * an unauthorized one.
   */
  async download(session: AuthenticatedMfa, id: string) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const records = await transaction.$queryRaw<
        (ExportRecord & { body: string; expired: boolean })[]
      >(
        Prisma.sql`SELECT export.id, export.view,
            export.assignment_id AS "assignmentId",
            export.offering_id AS "offeringId",
            export.requested_by AS "requestedBy",
            export.row_count AS "rowCount",
            export.created_at AS "createdAt", export.expires_at AS "expiresAt",
            (export.expires_at <= clock_timestamp()) AS expired,
            body.content_text AS body
          FROM report_export export
          JOIN report_export_body body ON body.export_id = export.id
          WHERE export.id = ${id}::uuid
          AND export.requested_by = ${actor.userId}::uuid`,
      );
      const found = records[0];
      // A record that exists but belongs to somebody else is not "forbidden
      // differently": it is the same denial as an unknown identifier.
      if (!found || found.expired)
        await this.deny('report.denied', actor.userId, id);
      const allowed = (
        await transaction.$queryRaw<{ allowed: boolean }[]>(
          Prisma.sql`SELECT EXISTS (
            SELECT 1 FROM offering course_offering
            WHERE course_offering.id = ${found!.offeringId}::uuid
            AND ${reportingPredicate(
              this.sessionActor(session),
              actor,
              exportPairs,
              Prisma.sql`course_offering.id`,
            )}
          ) AS allowed`,
        )
      )[0];
      if (!allowed?.allowed) await this.deny('report.denied', actor.userId, id);
      // The download is its own audited event: the record tells oversight that
      // bytes were generated, this tells it that they were retrieved.
      await this.success(transaction, 'report.downloaded', actor.userId, id);
      return {
        filename: exportFilename(found!.id),
        bytes: Buffer.from(found!.body, 'utf8'),
      };
    });
  }
}
