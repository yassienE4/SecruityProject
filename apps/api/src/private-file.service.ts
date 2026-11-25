import { createHash, randomUUID } from 'node:crypto';
import {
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
import { attemptResourceKind } from './scoped-authority';
import {
  digestsEqual,
  privateFilesRoot,
  readStoredPrivateFile,
  removeStoredPrivateFile,
  type GuardResolver,
} from './private-file-store';
import { maxPdfBytes } from './private-file-policy';

type Transaction = Prisma.TransactionClient;
type Scope = { offering: Prisma.Sql };

/**
 * Private PDF intake for one offering.
 *
 * Two distinct authorities are involved and neither is inferred from the other:
 *
 * * `attempt.upload` lets a currently enrolled student create a receipt that is
 *   owned by their own person identity;
 * * `submission.download` lets the owning student or currently assigned
 *   teaching staff read the accepted bytes.
 *
 * Metadata (status) is visible to the owner even while the file is pending or
 * rejected, because the uploader must see that state. Bytes are a separate
 * decision and additionally require a completed clean scan of the exact stored
 * digest.
 */

const roles = [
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
  return roles.filter((role) => isRoleActionAllowed(role, action));
}

type SessionActor = {
  userId: string;
  authVersion: number;
  challengeId: string;
};

/**
 * The session/grant/relationship predicate shared by intake and download.
 *
 * Every branch is evaluated against live rows: an expired session, a suspended
 * account, a revoked grant, a withdrawn enrolment or removed teaching
 * assignment denies the *next* request without a re-login. The `clean` and
 * digest conditions are added by the caller so a status read never implies
 * access to bytes.
 */
function authority(
  actor: SessionActor,
  action: string,
  eligible: readonly string[],
) {
  return Prisma.sql`account.id = ${actor.userId}::uuid AND account.status = 'ACTIVE' AND account.disabled_at IS NULL
    AND account.auth_version = ${actor.authVersion}
    AND challenge.id = ${actor.challengeId}::uuid AND challenge.auth_version = account.auth_version
    AND challenge.revoked_at IS NULL AND factor.verified_at IS NOT NULL
    AND challenge.consumed_at > statement_timestamp() - interval '12 hours'
    AND challenge.last_activity_at > statement_timestamp() - interval '30 minutes'
    AND challenge.authenticated_until > statement_timestamp()
    AND role.code IN (${Prisma.join(eligible)})
    AND assignment.revoked_at IS NULL AND assignment.valid_from <= statement_timestamp()
    AND (assignment.valid_until IS NULL OR assignment.valid_until > statement_timestamp())
    AND permission.action = ${action} AND permission.resource_kind = ${attemptResourceKind}
    AND permission.revoked_at IS NULL AND permission.valid_from <= statement_timestamp()
    AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())`;
}

function offeringScope(scope: Scope) {
  return Prisma.sql`(assignment.scope_type = 'UNIVERSITY'
    OR (assignment.scope_type = 'OFFERING' AND assignment.offering_id = (${scope.offering}))
    OR (assignment.scope_type = 'ORG_UNIT' AND (assignment.org_unit_id = (${Prisma.sql`SELECT org_unit_id FROM permission_offering WHERE id = (${scope.offering})`})
      OR EXISTS (SELECT 1 FROM permission_organization_scope scope
        WHERE scope.grant_id = permission.id AND scope.org_unit_id =
          (SELECT org_unit_id FROM permission_offering WHERE id = (${scope.offering}))))))`;
}

/** A current, non-revoked relationship of the given kind for the acting person. */
function relationship(
  kind: 'ENROLLMENT' | 'TEACHING' | 'CONTENT',
  scope: Scope,
) {
  return Prisma.sql`EXISTS (SELECT 1 FROM permission_relationship relationship
    WHERE relationship.person_id = (SELECT person_id FROM user_account WHERE id = ${Prisma.sql`account.id`})
    AND relationship.offering_id = (${scope.offering})
    AND relationship.kind = ${kind}
    AND relationship.revoked_at IS NULL
    AND relationship.valid_from <= statement_timestamp()
    AND (relationship.valid_until IS NULL OR relationship.valid_until > statement_timestamp()))`;
}

function predicate(
  actor: SessionActor,
  action: string,
  eligible: readonly string[],
  scope: Scope,
  extra: Prisma.Sql = Prisma.empty,
) {
  if (!eligible.length) return Prisma.sql`false`;
  return Prisma.sql`EXISTS (
    SELECT 1 FROM user_account account
    JOIN mfa_challenge challenge ON challenge.user_id = account.id
    JOIN totp_factor factor ON factor.user_id = account.id
    JOIN role_assignment assignment ON assignment.user_id = account.id
    JOIN role ON role.id = assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = assignment.id
    WHERE ${authority(actor, action, eligible)}
    AND ${offeringScope(scope)}
    AND ${relationship('ENROLLMENT', scope)}
    ${extra}
  )`;
}

/**
 * Staff access to *student work* in the outer `file` row. Three facts beyond the
 * grant and the duty: the acting person is not assessed in the delivery (F7), the
 * receipt backs no course material, and its owner is or was a student there. A
 * student who also teaches there is reachable only through a real attempt, so a
 * colleague's unpublished upload is not reachable as a "submission" (F18).
 */
function staffPredicate(
  actor: SessionActor,
  action: string,
  eligible: readonly string[],
  scope: Scope,
  extra: Prisma.Sql = Prisma.empty,
) {
  if (!eligible.length) return Prisma.sql`false`;
  return Prisma.sql`(EXISTS (
    SELECT 1 FROM user_account account
    JOIN mfa_challenge challenge ON challenge.user_id = account.id
    JOIN totp_factor factor ON factor.user_id = account.id
    JOIN role_assignment assignment ON assignment.user_id = account.id
    JOIN role ON role.id = assignment.role_id
    JOIN permission_grant permission ON permission.assignment_id = assignment.id
    WHERE ${authority(actor, action, eligible)}
    AND ${offeringScope(scope)}
    AND ${relationship('TEACHING', scope)}
    AND NOT EXISTS (SELECT 1 FROM permission_relationship conflict
      WHERE conflict.person_id = account.person_id
      AND conflict.offering_id = (${scope.offering})
      AND conflict.kind = 'ENROLLMENT' AND conflict.revoked_at IS NULL
      AND conflict.valid_from <= statement_timestamp()
      AND (conflict.valid_until IS NULL OR conflict.valid_until > statement_timestamp()))
    AND NOT EXISTS (SELECT 1 FROM material WHERE material.file_id = file.id)
    AND EXISTS (SELECT 1 FROM permission_relationship submitter
      WHERE submitter.person_id = file.owner_person_id
      AND submitter.offering_id = file.offering_id
      AND submitter.kind = 'ENROLLMENT')
    AND (EXISTS (SELECT 1 FROM submission_attempt attempt
        WHERE attempt.private_file_id = file.id)
      OR NOT EXISTS (SELECT 1 FROM permission_relationship author
        WHERE author.person_id = file.owner_person_id
        AND author.offering_id = file.offering_id
        AND author.kind IN ('TEACHING', 'CONTENT') AND author.revoked_at IS NULL))
    ${extra}
  ))`;
}

export type PrivateFileSummary = {
  id: string;
  offeringId: string;
  originalFilename: string;
  byteSize: number;
  status: 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';
  receivedAt: Date;
  scannedAt: Date | null;
  failureReason: string | null;
  downloadable: boolean;
};

@Injectable()
export class PrivateFileService {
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

  private actor(session: AuthenticatedMfa): SessionActor {
    return {
      userId: session.userId,
      authVersion: session.authVersion,
      challengeId: session.challengeId,
    };
  }

  /**
   * Denials are written outside the refused transaction so the attempt
   * survives the rollback. Only a safe identifier is copied.
   */
  private async deny(action: string, actorId?: string, targetId?: string) {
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

  async list(
    session: AuthenticatedMfa,
    query: { after?: string; limit: number },
  ) {
    return this.transaction(async (transaction) => {
      const actor = this.actor(session);
      // An uploader lists their own receipts; staff read the offering's intake
      // list only through the same current relationship check used for download.
      const own = predicate(
        actor,
        'attempt.upload',
        rolesFor('attempt.upload'),
        { offering: Prisma.sql`file.offering_id` },
        Prisma.sql`AND file.owner_person_id = (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)`,
      );
      const staff = staffPredicate(
        actor,
        'submission.download',
        rolesFor('submission.download'),
        { offering: Prisma.sql`file.offering_id` },
        Prisma.sql`AND file.owner_person_id <> (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)`,
      );
      const rows = await transaction.$queryRaw<
        (PrivateFileSummary & { contentSha256: string })[]
      >(Prisma.sql`SELECT file.id, file.offering_id AS "offeringId",
          file.original_filename AS "originalFilename", file.byte_size AS "byteSize",
          file.status::text AS status, file.received_at AS "receivedAt",
          file.scanned_at AS "scannedAt", file.failure_reason AS "failureReason",
          file.content_sha256 AS "contentSha256",
          (file.status = 'CLEAN' AND file.deleted_at IS NULL) AS downloadable
        FROM private_file file
        WHERE file.deleted_at IS NULL
        AND (${own} OR ${staff})
        ${query.after ? Prisma.sql`AND file.id < ${query.after}::uuid` : Prisma.empty}
        ORDER BY file.received_at DESC, file.id DESC
        LIMIT ${query.limit}`);
      // The upload control offers only offerings the actor may actually upload
      // to, computed by the same predicate that guards receipt. A client cannot
      // widen this list by asking for another identifier.
      const offerings = await transaction.$queryRaw<
        {
          id: string;
          courseCode: string | null;
          sectionCode: string | null;
        }[]
      >(Prisma.sql`SELECT scope_offering.id, course.code AS "courseCode",
            course_offering.section_code AS "sectionCode"
          FROM permission_offering scope_offering
          LEFT JOIN offering course_offering ON course_offering.id = scope_offering.id
          LEFT JOIN course ON course.id = course_offering.course_id
          WHERE EXISTS (
            SELECT 1 FROM user_account account
            JOIN mfa_challenge challenge ON challenge.user_id = account.id
            JOIN totp_factor factor ON factor.user_id = account.id
            JOIN role_assignment assignment ON assignment.user_id = account.id
            JOIN role ON role.id = assignment.role_id
            JOIN permission_grant permission ON permission.assignment_id = assignment.id
            WHERE ${authority(actor, 'attempt.upload', rolesFor('attempt.upload'))}
            AND ${offeringScope({ offering: Prisma.sql`scope_offering.id` })}
            AND ${relationship('ENROLLMENT', { offering: Prisma.sql`scope_offering.id` })}
          )
          ORDER BY course.code NULLS LAST, course_offering.section_code NULLS LAST, scope_offering.id
          LIMIT 50`);
      return {
        syntheticOnly: true,
        scanRequirement:
          'A clean ClamAV verdict for the exact stored digest is required before bytes are downloadable.',
        items: rows.map(({ contentSha256: _digest, ...summary }) => summary),
        offerings,
      };
    });
  }

  /**
   * Persist the trusted receipt.
   *
   * Called only after the complete bounded body has been written, fsynced,
   * re-read and hashed. The database row, its mandatory audit event and the
   * scan outbox row commit together: a failure at any step removes the stored
   * artifact and leaves no receipt, so the uploader is never told the server
   * accepted a file it cannot account for.
   */
  async receive(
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
        const actor = this.actor(session);
        const allowed = await transaction.$queryRaw<{ allowed: boolean }[]>(
          Prisma.sql`SELECT (${predicate(
            actor,
            'attempt.upload',
            rolesFor('attempt.upload'),
            { offering: Prisma.sql`${input.offeringId}::uuid` },
          )}) AS allowed`,
        );
        if (allowed[0]?.allowed !== true) {
          await this.deny('private_file.received.denied', actor.userId);
        }
        // Per-account intake quota: bounded pending work per person, so a single
        // account cannot fill the private volume or the scan queue.
        const pending = await transaction.$queryRaw<{ count: number }[]>`
          SELECT count(*)::int AS count FROM private_file
          WHERE owner_person_id = (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)
            AND deleted_at IS NULL
            AND status IN ('PENDING', 'ERROR')`;
        if ((pending[0]?.count ?? 0) >= 5) throw new PayloadTooLargeException();
        // Independent daily intake quota: bounded receipts per account, so a
        // settled or rejected file still cannot be used to fill the volume.
        const received = await transaction.$queryRaw<{ count: number }[]>`
          SELECT count(*)::int AS count FROM private_file
          WHERE owner_person_id = (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)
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
            ${id}::uuid, ${input.offeringId}::uuid,
            (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid),
            ${input.storageKey}, ${input.originalFilename}, ${input.byteSize},
            ${input.contentSha256}
          )`;
        await transaction.auditEvent.create({
          data: {
            action: 'private_file.received',
            actorId: actor.userId,
            targetId: id,
            correlationId: randomUUID(),
            outcome: 'success',
          },
        });
        await transaction.outboxEvent.create({
          data: {
            topic: 'private_file.scan',
            dedupeKey: `private-file:${id}`,
            payload: { privateFileId: id },
          },
        });
        return this.summary(transaction, id);
      });
    } catch (error) {
      // No receipt means no claim on the bytes. Erase the quarantined artifact
      // so a refused upload cannot accumulate on the volume.
      removeStoredPrivateFile(root, input.storageKey);
      throw error;
    }
  }

  private async summary(transaction: Transaction, id: string) {
    const rows = await transaction.$queryRaw<PrivateFileSummary[]>`
      SELECT id, offering_id AS "offeringId", original_filename AS "originalFilename",
        byte_size AS "byteSize", status::text AS status,
        received_at AS "receivedAt", scanned_at AS "scannedAt",
        failure_reason AS "failureReason",
        (status = 'CLEAN' AND deleted_at IS NULL) AS downloadable
      FROM private_file WHERE id = ${id}::uuid`;
    return rows[0]!;
  }

  async detail(session: AuthenticatedMfa, id: string) {
    return this.transaction(async (transaction) => {
      const actor = this.actor(session);
      const own = predicate(
        actor,
        'attempt.upload',
        rolesFor('attempt.upload'),
        { offering: Prisma.sql`file.offering_id` },
        Prisma.sql`AND file.owner_person_id = (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)`,
      );
      const staff = staffPredicate(
        actor,
        'submission.download',
        rolesFor('submission.download'),
        { offering: Prisma.sql`file.offering_id` },
        Prisma.sql`AND file.owner_person_id <> (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)`,
      );
      const rows = await transaction.$queryRaw<PrivateFileSummary[]>`
        SELECT file.id, file.offering_id AS "offeringId",
          file.original_filename AS "originalFilename", file.byte_size AS "byteSize",
          file.status::text AS status, file.received_at AS "receivedAt",
          file.scanned_at AS "scannedAt", file.failure_reason AS "failureReason",
          (file.status = 'CLEAN' AND file.deleted_at IS NULL) AS downloadable
        FROM private_file file
        WHERE file.id = ${id}::uuid AND file.deleted_at IS NULL
        AND (${own} OR ${staff})`;
      if (!rows[0]) {
        await this.deny('private_file.read.denied', actor.userId, id);
      }
      return rows[0]!;
    });
  }

  /**
   * Authorized attachment read.
   *
   * The status/digest/bytes decision is re-made on every request from live rows
   * (scope, relationship, clean state), and the artifact is re-read from disk
   * and re-hashed before it is returned. A stored key or a guessed identifier
   * authorizes nothing.
   */
  async download(
    session: AuthenticatedMfa,
    id: string,
    resolver: GuardResolver,
  ): Promise<{ filename: string; bytes: Buffer }> {
    const record = await this.transaction<
      | {
          storageKey: string;
          byteSize: number;
          contentSha256: string;
          originalFilename: string;
          status: string;
        }
      | undefined
    >(async (transaction) => {
      const actor = this.actor(session);
      const student = predicate(
        actor,
        'submission.download',
        rolesFor('submission.download').filter((role) => role === 'student'),
        { offering: Prisma.sql`file.offering_id` },
        Prisma.sql`AND file.owner_person_id = (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)`,
      );
      const staff = staffPredicate(
        actor,
        'submission.download',
        rolesFor('submission.download').filter((role) => role !== 'student'),
        { offering: Prisma.sql`file.offering_id` },
      );
      const rows = await transaction.$queryRaw<
        {
          storageKey: string;
          byteSize: number;
          contentSha256: string;
          originalFilename: string;
          status: string;
        }[]
      >`SELECT file.storage_key AS "storageKey", file.byte_size AS "byteSize",
          file.content_sha256 AS "contentSha256",
          file.original_filename AS "originalFilename", file.status::text AS status
        FROM private_file file
        WHERE file.id = ${id}::uuid AND file.deleted_at IS NULL
        AND file.status = 'CLEAN'
        AND file.scanned_at IS NOT NULL AND file.scan_signature = 'OK'
        AND (${student} OR ${staff})`;
      if (rows[0]) return rows[0]!;
      // Distinguish "not yours" from "not clean" without disclosing another
      // person's record existence.
      const visible = await transaction.$queryRaw<
        { status: string }[]
      >`SELECT file.status::text AS status FROM private_file file
        WHERE file.id = ${id}::uuid AND file.deleted_at IS NULL
        AND (${predicate(
          actor,
          'attempt.upload',
          rolesFor('attempt.upload'),
          {
            offering: Prisma.sql`file.offering_id`,
          },
          Prisma.sql`AND file.owner_person_id = (SELECT person_id FROM user_account WHERE id = ${actor.userId}::uuid)`,
        )} OR ${staffPredicate(actor, 'submission.download', rolesFor('submission.download'), { offering: Prisma.sql`file.offering_id` })})`;
      if (visible[0]) {
        await transaction.auditEvent.create({
          data: {
            action: `private_file.download.${visible[0].status.toLowerCase()}.denied`,
            actorId: actor.userId,
            targetId: id,
            correlationId: randomUUID(),
            outcome: 'denied',
          },
        });
        throw new ForbiddenException();
      }
      await this.deny('private_file.download.denied', actor.userId, id);
    });
    if (!record) throw new ForbiddenException();
    const root = privateFilesRoot(resolver);
    let bytes: Buffer;
    try {
      bytes = readStoredPrivateFile(root, record);
    } catch {
      // A vanished or altered artifact is not served and not silently ignored:
      // the receipt moves to ERROR so the uploader sees a state instead of a
      // 500 with no explanation.
      await this.markError(id, 'storage-missing');
      throw new NotFoundException();
    }
    // Re-verify the exact served bytes against the recorded digest. The store
    // already refuses a mismatch; this is the belt-and-braces check at the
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
   * Marks an unreadable artifact as ERROR so no download can proceed. Written
   * outside the refused transaction so the state change survives.
   */
  async markError(id: string, reason: string) {
    await this.database.$transaction(async (transaction) => {
      await transaction.$executeRaw`
        UPDATE private_file
        SET status = 'ERROR', failure_reason = ${reason}, scanned_at = clock_timestamp()
        WHERE id = ${id}::uuid AND status IN ('PENDING','ERROR')`;
      await transaction.auditEvent.create({
        data: {
          action: 'private_file.error',
          targetId: id,
          correlationId: randomUUID(),
          outcome: 'success',
        },
      });
    });
  }
}
