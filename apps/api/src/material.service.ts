import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Prisma } from './generated/prisma/client';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import { isRoleActionAllowed } from './permission-catalog';
import { roleKind } from './scoped-authority';
import {
  decodeMaterialCursor,
  downloadable,
  encodeMaterialCursor,
  materialTransitionAllowed,
  publishability,
} from './material-policy';
import { maxPdfBytes } from './private-file-policy';
import {
  digestsEqual,
  privateFilesRoot,
  readStoredPrivateFile,
  removeStoredPrivateFile,
  type GuardResolver,
} from './private-file-store';

type Transaction = Prisma.TransactionClient;
type SessionActor = {
  userId: string;
  authVersion: number;
  challengeId: string;
};
type Actor = { userId: string; personId: string };

/**
 * Material actions keep their own `material` resource kind (P15). Reading a
 * published material reuses the reviewed `learning.read` action, exactly as P16
 * covers "materials/announcements" together; no new read action is invented.
 */
const MATERIAL_KIND = 'material';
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
 * The membership kind that binds a role to an offering for *reading*. Mirrors
 * PermissionsService.predicate: membership is a live row, never inferred from a
 * role title, so a withdrawn enrollment removes access on the next request.
 */
const readingKind: Record<string, string | undefined> = {
  student: 'ENROLLMENT',
  instructor: 'TEACHING',
  teaching_assistant: 'TEACHING',
  course_coordinator: 'TEACHING',
  content_officer: 'CONTENT',
};

/**
 * The duty that binds an author to an offering. Publishing a material is
 * "current teaching or resource-publication delegation" (P15), so content
 * officers need a live CONTENT duty and teaching roles a live TEACHING duty in
 * the exact offering — an offering-scoped grant that outlives the duty is not
 * enough.
 */
const authoringKind: Record<string, string | undefined> = {
  instructor: 'TEACHING',
  teaching_assistant: 'CONTENT',
  course_coordinator: 'CONTENT',
  content_officer: 'CONTENT',
};

type MaterialRow = {
  id: string;
  offeringId: string;
  title: string;
  status: string;
  version: number;
  createdAt: Date;
  publishedAt: Date | null;
  retiredAt: Date | null;
  fileId: string;
  fileName: string;
  byteSize: number;
  fileStatus: string;
  fileScannedAt: Date | null;
  fileScanSignature: string | null;
  fileDeletedAt: Date | null;
};

/**
 * The columns every material read returns.
 *
 * A storage key is deliberately absent: it is a server-only handle with no route
 * that accepts it, and copying it into a response would hand a caller a value it
 * must never be authorized by.
 */
const columns = Prisma.sql`material.id, material.offering_id AS "offeringId",
  material.title, material.status::text AS status, material.version,
  material.created_at AS "createdAt", material.published_at AS "publishedAt",
  material.retired_at AS "retiredAt", material.file_id AS "fileId",
  file.original_filename AS "fileName", file.byte_size AS "byteSize",
  file.status::text AS "fileStatus", file.scanned_at AS "fileScannedAt",
  file.scan_signature AS "fileScanSignature", file.deleted_at AS "fileDeletedAt"`;

/**
 * The session and grant conditions shared by every material authorization check.
 * Identical in structure to AnnouncementService.authority: active account,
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

type DownloadRecord = {
  storageKey: string;
  byteSize: number;
  contentSha256: string;
  originalFilename: string;
  status: string;
};

@Injectable()
export class MaterialService {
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
        WHERE ${authority(this.sessionActor(session), action, MATERIAL_KIND)}
        AND ${scopeBranches()}
        AND ${membership(actor, roleKind(authoringKind))}
      ) AS allowed`,
    );
    return rows[0]?.allowed === true;
  }

  /**
   * Denials are recorded outside the refused transaction so the attempt survives
   * the rollback. Safe identifiers only; no title, filename or bytes are copied.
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
   * membership, both re-evaluated inside this query), published and not retired,
   * a non-archived offering, and a receipt that is clean *now*. Every listing,
   * count, cursor step and detail lookup uses this same predicate, so a filter or
   * cursor can only narrow an already-authorized set.
   */
  private readerPredicate(session: AuthenticatedMfa, actor: Actor) {
    const action = 'learning.read';
    const kind = roleKind(readingKind);
    return Prisma.sql`EXISTS (
      SELECT 1 FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      JOIN permission_offering offering ON offering.id = material.offering_id
      WHERE ${authority(this.sessionActor(session), action, LEARNING_KIND)}
      AND (assignment.scope_type IN ('UNIVERSITY', 'SELF') OR ${scopeBranches()})
      AND ${membership(actor, kind)}
    )`;
  }

  /** The same predicate, with the publication and cleanliness conditions added. */
  private readerVisible(session: AuthenticatedMfa, actor: Actor) {
    return Prisma.sql`material.status = 'PUBLISHED'
      AND NOT EXISTS (SELECT 1 FROM submission_attempt attempt
        WHERE attempt.private_file_id = material.file_id)
      AND file.status = 'CLEAN' AND file.scanned_at IS NOT NULL
      AND file.scan_signature = 'OK' AND file.deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM offering readable_offering
        WHERE readable_offering.id = material.offering_id
        AND readable_offering.status <> 'ARCHIVED')
      AND ${this.readerPredicate(session, actor)}`;
  }

  private authorPredicate(session: AuthenticatedMfa, actor: Actor) {
    const action = 'material.edit';
    return Prisma.sql`EXISTS (
      SELECT 1 FROM user_account account
      JOIN mfa_challenge challenge ON challenge.user_id = account.id
      JOIN totp_factor factor ON factor.user_id = account.id
      JOIN role_assignment assignment ON assignment.user_id = account.id
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      JOIN permission_offering offering ON offering.id = material.offering_id
      WHERE ${authority(this.sessionActor(session), action, MATERIAL_KIND)}
      AND ${scopeBranches()}
      AND ${membership(actor, roleKind(authoringKind))}
    )`;
  }

  private find(transaction: Transaction, id: string) {
    return transaction.$queryRaw<MaterialRow[]>(
      Prisma.sql`SELECT ${columns} FROM material
        JOIN private_file file ON file.id = material.file_id
        WHERE material.id = ${id}::uuid`,
    );
  }

  private shape(row: MaterialRow) {
    return {
      id: row.id,
      offeringId: row.offeringId,
      title: row.title,
      status: row.status,
      version: row.version,
      createdAt: row.createdAt,
      publishedAt: row.publishedAt,
      retiredAt: row.retiredAt,
      fileName: row.fileName,
      byteSize: row.byteSize,
      // One expression of the read gate, shared with the publication gate's
      // policy module rather than restated here.
      downloadable: downloadable({
        status: row.status,
        file: {
          status: row.fileStatus,
          scannedAt: row.fileScannedAt,
          scanSignature: row.fileScanSignature,
          deletedAt: row.fileDeletedAt,
        },
      }),
    };
  }

  /**
   * Eligible-reader listing: published, currently clean materials of offerings
   * the caller is currently a member of, newest first, with a bounded page and an
   * opaque cursor that carries no scope.
   */
  async list(
    session: AuthenticatedMfa,
    query: { offeringId?: string; after?: string; limit: number },
  ) {
    const cursor = query.after ? decodeMaterialCursor(query.after) : undefined;
    if (query.after && !cursor) throw new BadRequestException();
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const filter = Prisma.sql`${this.readerVisible(session, actor)}
        ${query.offeringId ? Prisma.sql`AND material.offering_id = ${query.offeringId}::uuid` : Prisma.empty}
        ${cursor ? Prisma.sql`AND (material.published_at, material.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}`;
      const rows = await transaction.$queryRaw<MaterialRow[]>(
        Prisma.sql`SELECT ${columns} FROM material
          JOIN private_file file ON file.id = material.file_id
          WHERE ${filter}
          ORDER BY material.published_at DESC, material.id DESC
          LIMIT ${query.limit + 1}`,
      );
      const page = rows.slice(0, query.limit).map((row) => this.shape(row));
      const last = rows[query.limit - 1];
      return {
        syntheticOnly: true,
        scanRequirement:
          'Only a material whose receipt is clean right now is publishable and downloadable.',
        items: page,
        next:
          rows.length > query.limit && last?.publishedAt
            ? encodeMaterialCursor({
                publishedAt: last.publishedAt.toISOString(),
                id: last.id,
              })
            : null,
      };
    });
  }

  /**
   * Author listing: the caller's own scoped offerings, drafts included, so an
   * instructor can find the material they have not published yet. The offering
   * choices are computed by the same server-side author predicate, so the control
   * cannot offer an offering the actor may not use.
   */
  async managed(
    session: AuthenticatedMfa,
    query: { offeringId?: string; after?: string; limit: number },
  ) {
    const cursor = query.after ? decodeMaterialCursor(query.after) : null;
    if (query.after && !cursor) throw new BadRequestException();
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const filter = Prisma.sql`${this.authorPredicate(session, actor)}
        ${query.offeringId ? Prisma.sql`AND material.offering_id = ${query.offeringId}::uuid` : Prisma.empty}
        ${cursor ? Prisma.sql`AND (material.created_at, material.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}`;
      const rows = await transaction.$queryRaw<MaterialRow[]>(
        Prisma.sql`SELECT ${columns} FROM material
          JOIN private_file file ON file.id = material.file_id
          WHERE ${filter}
          ORDER BY material.created_at DESC, material.id DESC
          LIMIT ${query.limit + 1}`,
      );
      const offerings = await transaction.$queryRaw<
        { id: string; courseCode: string | null; sectionCode: string | null }[]
      >(
        Prisma.sql`SELECT scope_offering.id, course.code AS "courseCode",
            course_offering.section_code AS "sectionCode"
          FROM permission_offering scope_offering
          LEFT JOIN offering course_offering ON course_offering.id = scope_offering.id
          LEFT JOIN course ON course.id = course_offering.course_id
          WHERE (course_offering.id IS NULL OR course_offering.status <> 'ARCHIVED')
          AND EXISTS (
            SELECT 1 FROM user_account account
            JOIN mfa_challenge challenge ON challenge.user_id = account.id
            JOIN totp_factor factor ON factor.user_id = account.id
            JOIN role_assignment assignment ON assignment.user_id = account.id
            JOIN role ON role.id = assignment.role_id
            JOIN permission_grant permission ON permission.assignment_id = assignment.id
            JOIN permission_offering offering ON offering.id = scope_offering.id
            WHERE ${authority(this.sessionActor(session), 'material.create', MATERIAL_KIND)}
            AND ${scopeBranches()}
            AND ${membership(actor, roleKind(authoringKind))}
          )
          ORDER BY course.code NULLS LAST, course_offering.section_code NULLS LAST, scope_offering.id
          LIMIT 50`,
      );
      return {
        syntheticOnly: true,
        items: rows.slice(0, query.limit).map((row) => this.shape(row)),
        offerings,
      };
    });
  }

  /**
   * The author's own upload receipts, owner-scoped.
   *
   * This exists so the publishing control can show "pending" and "rejected"
   * states without inventing a second scan record: it reads the ordinary
   * `private_file` receipts the author created through the upload route. It is
   * narrowed to the caller's own person identity and the offerings where they
   * still hold authoring authority, so it can never disclose another person's
   * intake.
   */
  async uploads(session: AuthenticatedMfa, query: { limit: number }) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const rows = await transaction.$queryRaw<
        {
          id: string;
          offeringId: string;
          originalFilename: string;
          byteSize: number;
          status: string;
          receivedAt: Date;
          scannedAt: Date | null;
          failureReason: string | null;
          materialId: string | null;
        }[]
      >`SELECT file.id, file.offering_id AS "offeringId",
          file.original_filename AS "originalFilename", file.byte_size AS "byteSize",
          file.status::text AS status, file.received_at AS "receivedAt",
          file.scanned_at AS "scannedAt", file.failure_reason AS "failureReason",
          material.id AS "materialId"
        FROM private_file file
        LEFT JOIN material ON material.file_id = file.id
        WHERE file.deleted_at IS NULL
        AND file.owner_person_id = ${actor.personId}::uuid
        AND NOT EXISTS (SELECT 1 FROM submission_attempt attempt
          WHERE attempt.private_file_id = file.id)
        AND EXISTS (
          SELECT 1 FROM user_account account
          JOIN mfa_challenge challenge ON challenge.user_id = account.id
          JOIN totp_factor factor ON factor.user_id = account.id
          JOIN role_assignment assignment ON assignment.user_id = account.id
          JOIN role ON role.id = assignment.role_id
          JOIN permission_grant permission ON permission.assignment_id = assignment.id
          JOIN permission_offering offering ON offering.id = file.offering_id
          WHERE ${authority(this.sessionActor(session), 'material.create', MATERIAL_KIND)}
          AND ${scopeBranches()}
          AND ${membership(actor, roleKind(authoringKind))}
        )
        ORDER BY file.received_at DESC, file.id DESC
        LIMIT ${query.limit}`;
      return {
        syntheticOnly: true,
        items: rows.map((row) => ({
          ...row,
          publishable:
            row.status === 'CLEAN' &&
            row.scannedAt !== null &&
            row.materialId === null,
          downloadable: row.status === 'CLEAN' && row.scannedAt !== null,
        })),
      };
    });
  }

  /**
   * Reader detail. The row is looked up under the same reader predicate, so a
   * guessed identifier in another offering, a draft, or a retired material is a
   * denial, not a disclosure.
   */
  async detail(session: AuthenticatedMfa, id: string) {
    return this.transaction(async (transaction) => {
      const actor = await this.actor(transaction, session);
      const rows = await transaction.$queryRaw<MaterialRow[]>(
        Prisma.sql`SELECT ${columns} FROM material
          JOIN private_file file ON file.id = material.file_id
          WHERE material.id = ${id}::uuid AND ${this.readerVisible(session, actor)}`,
      );
      if (!rows[0]) await this.deny('material.read.denied', actor.userId, id);
      return this.shape(rows[0]!);
    });
  }

  /**
   * Reader download.
   *
   * The status, scan, scope and membership decision is re-made on every request
   * from live rows, and the artifact is re-read from disk and re-hashed before it
   * is returned. A stored key or a guessed identifier authorizes nothing, and a
   * material that stopped being clean stops being downloadable immediately.
   */
  async download(
    session: AuthenticatedMfa,
    id: string,
    resolver: GuardResolver,
  ): Promise<{ filename: string; bytes: Buffer }> {
    const record = await this.transaction<DownloadRecord | undefined>(
      async (transaction) => {
        const actor = await this.actor(transaction, session);
        const rows = await transaction.$queryRaw<DownloadRecord[]>(
          Prisma.sql`SELECT file.storage_key AS "storageKey",
              file.byte_size AS "byteSize", file.content_sha256 AS "contentSha256",
              file.original_filename AS "originalFilename", file.status::text AS status
            FROM material
            JOIN private_file file ON file.id = material.file_id
            WHERE material.id = ${id}::uuid
            AND ${this.readerVisible(session, actor)}`,
        );
        if (rows[0]) return rows[0];
        // Distinguish "not yours" from "no longer clean" without disclosing
        // another person's record existence.
        const visible = await transaction.$queryRaw<{ status: string }[]>(
          Prisma.sql`SELECT material.status::text AS status FROM material
            WHERE material.id = ${id}::uuid
            AND ${this.readerPredicate(session, actor)}`,
        );
        if (visible[0]) {
          const reason =
            visible[0].status === 'PUBLISHED'
              ? 'unavailable'
              : visible[0].status.toLowerCase();
          await transaction.auditEvent.create({
            data: {
              action: `material.download.${reason}.denied`,
              actorId: actor.userId,
              targetId: id,
              correlationId: randomUUID(),
              outcome: 'denied',
            },
          });
          throw new ForbiddenException();
        }
        await this.deny('material.download.denied', actor.userId, id);
      },
    );
    if (!record) throw new ForbiddenException();
    const root = privateFilesRoot(resolver);
    let bytes: Buffer;
    try {
      bytes = readStoredPrivateFile(root, record);
    } catch {
      // A vanished or altered artifact is not served and not silently ignored:
      // the receipt moves to ERROR so the material stops claiming a downloadable
      // state instead of returning a 500 with no explanation.
      await this.markFileError(id, 'storage-missing');
      throw new NotFoundException();
    }
    // Re-verify the exact served bytes against the recorded digest, at the
    // authorization boundary itself.
    if (
      !digestsEqual(
        createHash('sha256').update(bytes).digest('hex'),
        record.contentSha256,
      )
    )
      throw new ForbiddenException();
    return { filename: record.originalFilename, bytes };
  }

  /**
   * Demote the backing receipt after an unreadable artifact, written outside the
   * refused transaction so the state change survives. `private_file_guard`
   * permits exactly this CLEAN -> ERROR demotion for a storage fault, and the
   * material's own download gate stops serving on the next request.
   */
  private async markFileError(materialId: string, reason: string) {
    await this.database.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<{ fileId: string }[]>`
        SELECT file_id AS "fileId" FROM material WHERE id = ${materialId}::uuid`;
      const fileId = rows[0]?.fileId;
      if (!fileId) return;
      await transaction.$executeRaw`
        UPDATE private_file
        SET status = 'ERROR', failure_reason = ${reason}, scanned_at = clock_timestamp()
        WHERE id = ${fileId}::uuid AND status = 'CLEAN'`;
      await transaction.auditEvent.create({
        data: {
          action: 'private_file.error',
          targetId: fileId,
          correlationId: randomUUID(),
          outcome: 'success',
        },
      });
    });
  }

  /**
   * Staff intake for one teaching material PDF.
   *
   * This is deliberately the ordinary private-file receipt, not a parallel
   * upload table: the same bounded quarantine write, the same `private_file`
   * row, the same `private_file.scan` outbox job and therefore the same
   * `private_file_guard()` lifecycle the #13 slice established. The only thing
   * that differs is the authority predicate — a current `material.create` grant
   * in an exact scope plus a live teaching/content duty in that offering — so an
   * enrolled student cannot create staff intake, while everything downstream is
   * unchanged.
   *
   * The row, its audit event and the scan job commit together. Any failure
   * removes the quarantined artifact, so the uploader is never told the server
   * accepted a file it cannot account for.
   */
  async upload(
    session: AuthenticatedMfa,
    input: {
      offeringId: string;
      originalFilename: string;
      storageKey: string;
      byteSize: number;
      contentSha256: string;
    },
    resolver: GuardResolver,
  ) {
    const root = privateFilesRoot(resolver);
    try {
      return await this.transaction(async (transaction) => {
        const actor = await this.actor(transaction, session);
        // The offering must exist before it can be authorized: an unknown id is
        // an ordinary denial, never a hint that the id was otherwise valid.
        const offering = await transaction.$queryRaw<{ id: string }[]>`
          SELECT id FROM permission_offering WHERE id = ${input.offeringId}::uuid`;
        if (!offering[0]) {
          await this.deny('material.uploaded.denied', actor.userId);
        }
        if (
          !(await this.authoringAllowed(
            transaction,
            session,
            actor,
            input.offeringId,
            'material.create',
          ))
        )
          await this.deny('material.uploaded.denied', actor.userId);
        // The same per-account intake bounds as the private-file route, so a
        // staff account cannot use material intake to fill the volume or queue.
        const pending = await transaction.$queryRaw<{ count: number }[]>`
          SELECT count(*)::int AS count FROM private_file
          WHERE owner_person_id = ${actor.personId}::uuid
            AND deleted_at IS NULL AND status IN ('PENDING', 'ERROR')`;
        if ((pending[0]?.count ?? 0) >= 5) throw new PayloadTooLargeException();
        const received = await transaction.$queryRaw<{ count: number }[]>`
          SELECT count(*)::int AS count FROM private_file
          WHERE owner_person_id = ${actor.personId}::uuid
            AND deleted_at IS NULL
            AND received_at > statement_timestamp() - interval '24 hours'`;
        if ((received[0]?.count ?? 0) >= 20)
          throw new PayloadTooLargeException();
        if (input.byteSize <= 0 || input.byteSize > maxPdfBytes)
          throw new PayloadTooLargeException();
        const id = randomUUID();
        await transaction.$executeRaw`
          INSERT INTO private_file(
            id, offering_id, owner_person_id, storage_key, original_filename,
            byte_size, content_sha256
          ) VALUES (
            ${id}::uuid, ${input.offeringId}::uuid, ${actor.personId}::uuid,
            ${input.storageKey}, ${input.originalFilename}, ${input.byteSize},
            ${input.contentSha256}
          )`;
        await this.success(transaction, 'material.uploaded', actor.userId, id);
        await transaction.outboxEvent.create({
          data: {
            topic: 'private_file.scan',
            dedupeKey: `private-file:${id}`,
            payload: { privateFileId: id },
          },
        });
        return {
          id,
          offeringId: input.offeringId,
          originalFilename: input.originalFilename,
          byteSize: input.byteSize,
          status: 'PENDING',
        };
      });
    } catch (error) {
      // No receipt means no claim on the bytes: erase the quarantined artifact
      // so a refused upload cannot accumulate on the volume.
      removeStoredPrivateFile(root, input.storageKey);
      throw error;
    }
  }

  /**
   * Creating a material from an already scanned receipt.
   *
   * Authority is checked twice over: the reviewed action grant in an exact scope,
   * and a live teaching/content duty in the same offering. The receipt must
   * belong to that same offering and must not already back another material; both
   * are also database constraints, so a service bug cannot widen them.
   */
  async create(
    session: AuthenticatedMfa,
    input: { offeringId: string; fileId: string; title: string },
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
          'material.create',
        ))
      )
        await this.deny('material.created.denied', actor.userId);
      if (offering[0].status === 'ARCHIVED')
        throw new ConflictException(
          'Archived offerings are read-only for new materials',
        );
      // The receipt is read under the same transaction: a receipt of another
      // offering is a denial, not a conflict, so it discloses nothing.
      const file = await transaction.$queryRaw<
        {
          id: string;
          offeringId: string;
          ownerPersonId: string;
          submitted: boolean;
          status: string;
          scannedAt: Date | null;
          scanSignature: string | null;
          deletedAt: Date | null;
        }[]
      >`SELECT file.id, file.offering_id AS "offeringId",
          file.owner_person_id AS "ownerPersonId",
          EXISTS (SELECT 1 FROM submission_attempt attempt
            WHERE attempt.private_file_id = file.id) AS submitted,
          file.status::text AS status,
          file.scanned_at AS "scannedAt", file.scan_signature AS "scanSignature",
          file.deleted_at AS "deletedAt"
        FROM private_file file WHERE file.id = ${input.fileId}::uuid`;
      if (!file[0]) throw new ForbiddenException();
      // An author publishes their own intake. A receipt that is a student's
      // submission, or anybody else's upload, is not theirs to republish (F3).
      if (
        file[0].offeringId !== input.offeringId ||
        file[0].ownerPersonId !== actor.personId ||
        file[0].submitted
      )
        await this.deny('material.created.denied', actor.userId, input.fileId);
      const id = randomUUID();
      try {
        await transaction.$executeRaw`
          INSERT INTO material(id,offering_id,file_id,title,created_by)
          VALUES (${id}::uuid,${input.offeringId}::uuid,${input.fileId}::uuid,
            ${input.title},${actor.userId}::uuid)`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /archived offerings are read-only|submission cannot back/i.test(
            message,
          )
        )
          throw new ConflictException();
        if (/material_file_id_key|duplicate key/i.test(message))
          throw new ConflictException('That receipt already backs a material');
        throw error;
      }
      await this.success(transaction, 'material.created', actor.userId, id);
      return this.shape((await this.find(transaction, id))[0]!);
    });
  }

  /**
   * Resolves the material a mutation would touch and checks authority against its
   * owning offering. A missing row denies without confirming existence.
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
        { id: string; offeringId: string; status: string; version: number }[]
      >`SELECT material.id, material.offering_id AS "offeringId",
          material.status::text AS status, material.version
        FROM material WHERE material.id = ${id}::uuid FOR UPDATE`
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
    input: { title: string; expectedVersion: number },
  ) {
    return this.transaction(async (transaction) => {
      const { actor, current } = await this.editable(
        transaction,
        session,
        id,
        'material.edit',
      );
      if (current.version !== input.expectedVersion)
        throw new ConflictException();
      if (current.status !== 'DRAFT')
        throw new ConflictException(
          'Published material titles are immutable; publish a new material instead',
        );
      try {
        await transaction.$executeRaw`
          UPDATE material SET title = ${input.title} WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (/immutable|check constraint/i.test(message))
          throw new ConflictException();
        throw error;
      }
      await this.success(transaction, 'material.updated', actor.userId, id);
      return this.shape((await this.find(transaction, id))[0]!);
    });
  }

  /**
   * Draft → published. The service checks the receipt first so the caller gets a
   * clear `409`, and the `material_guard` trigger checks it again inside the same
   * transaction, so a concurrent scan verdict or a service bug cannot publish
   * anything unclean. Publishing into an archived offering is refused by both.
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
      'material.publish',
      'material.published',
    );
  }

  /**
   * Published → retired. Always available, including for an archived offering:
   * withdrawal never removes the row, the file link or its audit history, so the
   * material readers were shown stays reviewable.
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
      'material.publish',
      'material.retired',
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
      if (!materialTransitionAllowed(current.status, to))
        throw new ConflictException();
      if (to === 'PUBLISHED') {
        // Read the live verdict here as well as in the guard. This is what turns
        // "pending/rejected/errored" into an ordinary, informative `409`.
        const file = await transaction.$queryRaw<
          {
            status: string;
            scannedAt: Date | null;
            scanSignature: string | null;
            deletedAt: Date | null;
          }[]
        >`SELECT file.status::text AS status, file.scanned_at AS "scannedAt",
            file.scan_signature AS "scanSignature", file.deleted_at AS "deletedAt"
          FROM material JOIN private_file file ON file.id = material.file_id
          WHERE material.id = ${id}::uuid`;
        if (!file[0] || !publishability(file[0]).ok)
          throw new ConflictException(
            'Only a clean scanned PDF can be published',
          );
      }
      try {
        await transaction.$executeRaw`
          UPDATE material
          SET status = ${to}::"MaterialStatus",
              published_by = CASE WHEN ${to} = 'PUBLISHED' THEN ${actor.userId}::uuid ELSE published_by END,
              retired_by = CASE WHEN ${to} = 'RETIRED' THEN ${actor.userId}::uuid ELSE retired_by END
          WHERE id = ${id}::uuid`;
      } catch (error) {
        const message = constraintMessage(error);
        if (
          /archived offerings are read-only|invalid material lifecycle|submission cannot back|clean scanned file|requires a clean/i.test(
            message,
          )
        )
          throw new ConflictException(
            /clean/i.test(message)
              ? 'Only a clean scanned PDF can be published'
              : 'That lifecycle change is not permitted',
          );
        throw error;
      }
      await this.success(transaction, auditAction, actor.userId, id);
      return this.shape((await this.find(transaction, id))[0]!);
    });
  }
}
