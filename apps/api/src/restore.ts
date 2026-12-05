import {
  createHash,
  createPublicKey,
  randomUUID,
  verify as verifySignature,
} from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { auditExportPrefix } from './audit-export';
import { verifyExport, type ExportedObject } from './audit-export-integrity';
import type { Keyring } from './keyring';
import type { ObjectStore } from './s3-object-store';
import { syntheticCommandAllowed } from './environment';

/**
 * Restore, hold and reconcile (#30).
 *
 * A restored database is evidence of the past. Nothing in it, not a password
 * hash, a TOTP factor, a role assignment or a queued job, shows what is true now.
 * The procedure therefore has four steps, each exported here and each idempotent:
 *
 *   1. `recordRestore` opens an immutable `restore_run` for the restored snapshot.
 *   2. `holdRestoredSystem` runs the one SQL transition that ends every restored
 *      credential, token, factor, session, queued secret and queued delivery, and
 *      puts every account under a `restore_hold`.
 *   3. `reconcileRevocations` replays, from the *off-host* audit export, the
 *      suspensions, closures, withdrawals and teaching revocations that happened
 *      after the backup. The off-host chain is a different custody from the
 *      restored database, which is why it can be trusted to disagree with it.
 *   4. `confirmRestore` records an independent confirmation of the sealed
 *      reconciliation report. Until it exists no account can leave its hold, and
 *      afterwards each account still has to pass the ordinary recovery path:
 *      known-person verification, independent approval for a privileged account,
 *      and a fresh password and second factor.
 *
 * What this does not do: it cannot prove the confirmer is a different human being,
 * and it cannot re-derive a revocation that left no off-host audit record. Both are
 * reported rather than hidden.
 */

type Queryable = Pick<Pool | PoolClient, 'query'>;

// ---------------------------------------------------------------------------
// 1 and 2: the ledger and the hold
// ---------------------------------------------------------------------------

export type RestoreInput = {
  restoreId?: string;
  snapshotId: string;
  consistencyPoint: Date;
  operatorName: string;
  syntheticOnly: boolean;
};

export async function recordRestore(
  database: Queryable,
  input: RestoreInput,
): Promise<string> {
  const id = input.restoreId ?? randomUUID();
  await database.query(
    `INSERT INTO restore_run(id, snapshot_id, consistency_point, operator_name, synthetic_only)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      id,
      input.snapshotId,
      input.consistencyPoint,
      input.operatorName,
      input.syntheticOnly,
    ],
  );
  return id;
}

export type HoldSummary = {
  heldAccounts: number;
  accountsEnded: number;
  sessions: number;
  mfaChallenges: number;
  recoveryCodes: number;
  totpFactors: number;
  queuedNotifications: number;
  deliverySecretsErased: number;
  actionTokens: number;
  outboxCancelled: number;
  queueJobsRemoved: number;
  pendingPrivilegeRequests: number;
  openRecoveryRequests: number;
  pendingAmendments: number;
  openPrivacyRequests: number;
};

export async function holdRestoredSystem(
  database: Pool,
  restoreId: string,
): Promise<HoldSummary> {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{ summary: HoldSummary }>(
      'SELECT restore_hold_system($1::uuid) AS summary',
      [restoreId],
    );
    await client.query('COMMIT');
    return result.rows[0]!.summary;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// 3: the off-host record of what happened after the backup
// ---------------------------------------------------------------------------

export type OffHostEvent = {
  id: string;
  action: string;
  actorId: string | null;
  targetId: string | null;
  outcome: string;
  createdAt: Date;
};

export class RestoreError extends Error {
  constructor(
    readonly code:
      | 'off-host-chain-invalid'
      | 'off-host-empty'
      | 'off-host-behind-restore'
      | 'not-sealed'
      | 'confirmation-invalid'
      | 'real-authority-held'
      | 'unresolved-obligations'
      | 'not-found',
    readonly detail: string[] = [],
  ) {
    super(`Restore refused: ${code}`);
    this.name = 'RestoreError';
  }
}

export type OffHostRead = {
  events: OffHostEvent[];
  batches: number;
  rows: number;
  head: number | null;
};

/**
 * Download the off-host audit chain, verify every checkpoint's MAC and linkage
 * with the recovered `audit-checkpoint` key, and return its events.
 *
 * The restored database holds a local copy of each checkpoint as of the backup.
 * Every one of those the off-host copy must still carry with the same MAC, so a
 * truncated, replaced or re-sealed chain is refused instead of replayed. Checkpoints
 * newer than the backup are, by definition, unknown locally and are accepted once
 * they chain correctly.
 */
export async function readOffHostEvents(
  database: Queryable,
  store: ObjectStore,
  keyring: Keyring,
  prefix = auditExportPrefix,
  options: { consistencyPoint?: Date; lookbackMinutes?: number } = {},
): Promise<OffHostRead> {
  const bySequence = new Map<number, ExportedObject>();
  for (const key of await store.list(prefix)) {
    const match = /\/(batches|checkpoints)\/(\d{10})\.(jsonl|json)$/.exec(key);
    if (!match) continue;
    const sequence = Number(match[2]);
    const entry = bySequence.get(sequence) ?? { sequence };
    const body = await store.get(key);
    if (body) {
      if (match[1] === 'batches') entry.batch = body;
      else entry.checkpoint = body;
    }
    bySequence.set(sequence, entry);
  }
  // No off-host record at all is not "nothing happened": it is no independent
  // authority, so the restore is refused rather than reconciled against nothing.
  if (bySequence.size === 0) throw new RestoreError('off-host-empty');
  const verification = verifyExport([...bySequence.values()], keyring);
  if (!verification.ok)
    throw new RestoreError(
      'off-host-chain-invalid',
      verification.findings.map(
        (finding) => `${finding.sequence}:${finding.problem}`,
      ),
    );

  const local = await database.query<{ sequence: number; mac: string }>(
    `SELECT sequence, mac FROM audit_export_batch
     WHERE exported_at IS NOT NULL AND remote_expired_at IS NULL ORDER BY sequence`,
  );
  const problems: string[] = [];
  for (const row of local.rows) {
    const remote = bySequence.get(row.sequence)?.checkpoint;
    let mac: unknown;
    try {
      mac = (JSON.parse(remote?.toString('utf8') ?? 'null') as { mac?: string })
        ?.mac;
    } catch {
      mac = undefined;
    }
    if (mac !== row.mac) problems.push(`${row.sequence}:differs-from-restored`);
  }
  if (problems.length > 0)
    throw new RestoreError('off-host-chain-invalid', problems);

  const events: OffHostEvent[] = [];
  for (const sequence of [...bySequence.keys()].sort((a, b) => a - b)) {
    const batch = bySequence.get(sequence)!.batch;
    if (!batch) continue;
    for (const line of batch.toString('utf8').split('\n').filter(Boolean)) {
      const row = JSON.parse(line) as Omit<OffHostEvent, 'createdAt'> & {
        createdAt: string;
      };
      events.push({
        id: row.id,
        action: row.action,
        actorId: row.actorId,
        targetId: row.targetId,
        outcome: row.outcome,
        createdAt: new Date(row.createdAt),
      });
    }
  }
  // An export that stops before the backup cannot speak about what came after it.
  // This does not detect a tail removed beyond what the restored copy knew; the
  // report's limitations say so.
  if (options.consistencyPoint) {
    const newest = events.reduce(
      (latest, event) => Math.max(latest, event.createdAt.getTime()),
      0,
    );
    const earliest =
      options.consistencyPoint.getTime() -
      (options.lookbackMinutes ?? 60) * 60_000;
    if (newest < earliest) throw new RestoreError('off-host-behind-restore');
  }
  return {
    events,
    batches: verification.batches,
    rows: verification.rows,
    head: verification.head?.sequence ?? null,
  };
}

// ---------------------------------------------------------------------------
// 3b: replaying post-backup revocations
// ---------------------------------------------------------------------------

/** What each audited action means for a restored database. */
export const replayedActions = {
  'account.suspended': 'suspend',
  'account.closed': 'close',
  'privacy.profile.closed': 'close',
  'enrollment.withdrawn': 'withdraw',
  'teaching.revoked': 'revoke-teaching',
  // SRS M07-05: an erasure's crypto-shredding must not come back with a restore.
  'privacy.subject-key.destroyed': 'shred',
} as const;
type Replay = (typeof replayedActions)[keyof typeof replayedActions];

/**
 * Actions that end or narrow someone's access or data but cannot be replayed from
 * an audit row alone. They are counted in the report so a confirmer sees them; an
 * erasure completion is the one that can sometimes be resolved through its request.
 */
const revocationLike = /revok|suspend|clos|withdraw|erase|expire|delet|retire/i;
/** Revocation-like actions that are routine housekeeping, not access decisions. */
const housekeeping = new Set([
  'session.revoked-all',
  'session.logout',
  'privacy.token.expired',
  'privacy.session.expired',
  'privacy.secret.erased',
  'privacy.access-log.expired',
  'privacy.audit.expired',
  'privacy.private-file.erased',
  'material.retired',
  'announcement.retired',
  'notification.sweep.completed',
  'retention.sweep',
  'restore.held',
  'restore.reconciled',
]);

export type ReplayOutcome = 'applied' | 'already' | 'not-present';

export type ReconciliationReport = {
  restoreId: string;
  snapshotId: string;
  consistencyPoint: string;
  offHost: { batches: number; rows: number; head: number | null };
  eventsReplayed: number;
  postBackupEvents: number;
  applied: Record<Replay, number>;
  alreadyApplied: number;
  notPresent: number;
  erasuresResolvedThroughRequest: number;
  /** Erasure completions whose subject cannot be found: an open obligation. */
  unresolved: number;
  /** Revocation-like events that cannot be replayed; counts by action. */
  unmapped: Record<string, number>;
  retention: {
    privateFileErasures: number;
    auditExpiries: number;
    accessLogExpiries: number;
  };
  limitations: string[];
};

const limitations = [
  'Only revocations recorded in the verified off-host audit chain are replayed; a revocation that left no off-host record cannot be re-derived.',
  'Accepted-file erasures are exported as counts without identifiers and cannot be replayed individually.',
  'Replayed events include only those whose id is absent from the restored audit table.',
  'A tail of the off-host chain removed beyond what the restored database already knew is not detectable by comparison; the chain checks cover the restored prefix and internal linkage.',
  'The confirmer’s independence is asserted by a separately held signing key; it is not proven by this software.',
];

type Row<T> = { rows: T[]; rowCount: number | null };

async function one<T>(
  client: Queryable,
  text: string,
  values: unknown[],
): Promise<T | undefined> {
  const result = (await client.query(text, values)) as unknown as Row<T>;
  return result.rows[0];
}

async function replayOne(
  client: Queryable,
  kind: Replay,
  targetId: string,
): Promise<ReplayOutcome> {
  if (kind === 'shred') {
    const account = await one<{ id: string }>(
      client,
      'SELECT id FROM user_account WHERE id = $1::uuid',
      [targetId],
    );
    if (!account) return 'not-present';
    const shredded = await one<{ shredded: boolean }>(
      client,
      'SELECT subject_key_shred($1::uuid) AS shredded',
      [targetId],
    );
    return shredded?.shredded ? 'applied' : 'already';
  }
  if (kind === 'suspend') {
    const account = await one<{ status: string }>(
      client,
      'SELECT status::text AS status FROM user_account WHERE id = $1::uuid FOR UPDATE',
      [targetId],
    );
    if (!account) return 'not-present';
    if (account.status === 'CLOSED' || account.status === 'SUSPENDED')
      return 'already';
    await client.query(
      `UPDATE user_account SET status = 'SUSPENDED', auth_version = auth_version + 1
       WHERE id = $1::uuid`,
      [targetId],
    );
    return 'applied';
  }
  if (kind === 'close') {
    const account = await one<{ status: string }>(
      client,
      'SELECT status::text AS status FROM user_account WHERE id = $1::uuid',
      [targetId],
    );
    if (!account) return 'not-present';
    const closed = await one<{ closed: boolean }>(
      client,
      'SELECT retention_close_profile($1::uuid) AS closed',
      [targetId],
    );
    return closed?.closed ? 'applied' : 'already';
  }
  if (kind === 'withdraw') {
    const enrollment = await one<{ status: string }>(
      client,
      'SELECT status FROM enrollment WHERE id = $1::uuid FOR UPDATE',
      [targetId],
    );
    if (!enrollment) return 'not-present';
    if (enrollment.status === 'WITHDRAWN') return 'already';
    await client.query(
      "UPDATE enrollment SET status = 'WITHDRAWN' WHERE id = $1::uuid",
      [targetId],
    );
    return 'applied';
  }
  const assignment = await one<{ revoked: boolean }>(
    client,
    'SELECT revoked_at IS NOT NULL AS revoked FROM teaching_assignment WHERE id = $1::uuid FOR UPDATE',
    [targetId],
  );
  if (!assignment) return 'not-present';
  if (assignment.revoked) return 'already';
  await client.query(
    'UPDATE teaching_assignment SET revoked_at = clock_timestamp() WHERE id = $1::uuid',
    [targetId],
  );
  return 'applied';
}

export async function reconcileRevocations(
  database: Pool,
  input: {
    restoreId: string;
    snapshotId: string;
    consistencyPoint: Date;
    offHost: OffHostRead;
    /** Events older than this before the point are ignored (retention-expired rows). */
    lookbackMinutes?: number;
  },
): Promise<ReconciliationReport> {
  const earliest =
    input.consistencyPoint.getTime() - (input.lookbackMinutes ?? 60) * 60_000;
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    // A sealed report is what a confirmer signs; replaying again after the seal
    // would change state the digest does not cover.
    const sealed = await one<{ report_sha256: string | null }>(
      client,
      'SELECT report_sha256 FROM restore_run WHERE id = $1::uuid FOR UPDATE',
      [input.restoreId],
    );
    if (!sealed) throw new RestoreError('not-found');
    if (sealed.report_sha256)
      throw new RestoreError('confirmation-invalid', ['already-sealed']);
    const local = await client.query<{ id: string }>(
      'SELECT id FROM audit_event WHERE created_at >= $1',
      [new Date(earliest)],
    );
    const known = new Set(local.rows.map((row) => row.id));
    const fresh = input.offHost.events
      .filter(
        (event) =>
          !known.has(event.id) && event.createdAt.getTime() >= earliest,
      )
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      );

    const report: ReconciliationReport = {
      restoreId: input.restoreId,
      snapshotId: input.snapshotId,
      consistencyPoint: input.consistencyPoint.toISOString(),
      offHost: {
        batches: input.offHost.batches,
        rows: input.offHost.rows,
        head: input.offHost.head,
      },
      eventsReplayed: 0,
      postBackupEvents: fresh.length,
      applied: {
        suspend: 0,
        close: 0,
        withdraw: 0,
        'revoke-teaching': 0,
        shred: 0,
      },
      alreadyApplied: 0,
      notPresent: 0,
      erasuresResolvedThroughRequest: 0,
      unresolved: 0,
      unmapped: {},
      retention: {
        privateFileErasures: 0,
        auditExpiries: 0,
        accessLogExpiries: 0,
      },
      limitations,
    };

    for (const event of fresh) {
      if (event.action === 'privacy.private-file.erased')
        report.retention.privateFileErasures += 1;
      else if (event.action === 'privacy.audit.expired')
        report.retention.auditExpiries += 1;
      else if (event.action === 'privacy.access-log.expired')
        report.retention.accessLogExpiries += 1;

      // Only an event that succeeded changed anything; a denial is not a revocation.
      if (event.outcome !== 'success' && event.action !== 'privacy.completed')
        continue;
      const kind = (replayedActions as Record<string, Replay>)[event.action];
      if (kind && event.targetId) {
        const outcome = await replayOne(client, kind, event.targetId);
        report.eventsReplayed += 1;
        if (outcome === 'applied') report.applied[kind] += 1;
        else if (outcome === 'already') report.alreadyApplied += 1;
        else report.notPresent += 1;
        continue;
      }
      if (event.action === 'privacy.completed' && event.outcome === 'ERASURE') {
        // The audit row names the request, not the person. When the request was
        // in the backup its subject is known; when it was created after, it is not.
        const request = event.targetId
          ? await one<{ subject: string }>(
              client,
              'SELECT subject_user_id AS subject FROM privacy_request WHERE id = $1::uuid',
              [event.targetId],
            )
          : undefined;
        if (request) {
          await replayOne(client, 'close', request.subject);
          await replayOne(client, 'shred', request.subject);
          report.erasuresResolvedThroughRequest += 1;
          report.eventsReplayed += 1;
        } else report.unresolved += 1;
        continue;
      }
      if (
        revocationLike.test(event.action) &&
        !housekeeping.has(event.action) &&
        !event.action.endsWith('.denied')
      )
        report.unmapped[event.action] =
          (report.unmapped[event.action] ?? 0) + 1;
    }
    await client.query(
      `INSERT INTO audit_event(id, action, target_id, correlation_id, outcome)
       VALUES (gen_random_uuid(), 'restore.reconciled-replay', $1::uuid, gen_random_uuid(), 'success')`,
      [input.restoreId],
    );
    await client.query('COMMIT');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// 3c: the report is sealed by digest before anyone confirms it
// ---------------------------------------------------------------------------

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export const reportDigest = (report: ReconciliationReport) =>
  createHash('sha256').update(canonical(report)).digest('hex');

/** Obligations a report could not resolve; any makes the restore unconfirmable. */
export function openObligations(report: ReconciliationReport) {
  return (
    report.unresolved +
    Object.values(report.unmapped).reduce((a, b) => a + b, 0)
  );
}

export async function sealReport(
  database: Queryable,
  report: ReconciliationReport,
): Promise<string> {
  const digest = reportDigest(report);
  await database.query('SELECT restore_seal_report($1::uuid, $2, $3::int)', [
    report.restoreId,
    digest,
    openObligations(report),
  ]);
  return digest;
}

// ---------------------------------------------------------------------------
// 4: independent confirmation
// ---------------------------------------------------------------------------

export const confirmationSchema = z
  .object({
    restoreId: z.uuid(),
    reportSha256: z.string().regex(/^[0-9a-f]{64}$/),
    confirmerName: z.string().trim().min(1).max(120),
    attestation: z.literal('current-access-reconciled'),
    syntheticOnly: z.boolean(),
    issuedAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .strict();

/**
 * Record the confirmation of a sealed report.
 *
 * The confirmation is a manifest signed with a key the *confirmer* holds; the
 * matching public key is supplied out of band, never read from the restored
 * database, which an attacker who tampered with the backup could have rewritten.
 * Like the governance bootstrap, a real (non-synthetic) restore is refused: this
 * software cannot establish that a real second person exists, so real accounts
 * stay held and the shortfall is reported rather than papered over.
 */
export async function confirmRestore(
  database: Pool,
  input: {
    restoreId: string;
    manifest: Buffer;
    signature: Buffer;
    trustedPublicKey: string;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const run = await one<{
      synthetic_only: boolean;
      operator_name: string;
      report_sha256: string | null;
      open_obligations: number | null;
      reconciled_at: Date | null;
    }>(
      client,
      `SELECT synthetic_only, operator_name, report_sha256, open_obligations, reconciled_at
       FROM restore_run WHERE id = $1::uuid FOR UPDATE`,
      [input.restoreId],
    );
    if (!run) throw new RestoreError('not-found');
    if (!run.report_sha256) throw new RestoreError('not-sealed');
    // Checked here for a clear refusal; `restore_confirm` enforces it again, so
    // no caller can confirm a report that still has open obligations.
    if ((run.open_obligations ?? 1) > 0)
      throw new RestoreError('unresolved-obligations', [
        `open-obligations:${run.open_obligations}`,
      ]);
    if (run.reconciled_at)
      throw new RestoreError('confirmation-invalid', ['already-confirmed']);
    if (!run.synthetic_only)
      throw new RestoreError('real-authority-held', [
        'no real independent authority is established; the real accounts stay held',
      ]);
    if (!syntheticCommandAllowed())
      throw new RestoreError('real-authority-held', [
        'synthetic confirmation is not permitted in this mode',
      ]);
    if (
      input.manifest.length > 8192 ||
      input.signature.length !== 64 ||
      !isUtf8(input.manifest)
    )
      throw new RestoreError('confirmation-invalid', ['shape']);
    const publicKey = createPublicKey(input.trustedPublicKey);
    if (
      publicKey.asymmetricKeyType !== 'ed25519' ||
      !verifySignature(null, input.manifest, publicKey, input.signature)
    )
      throw new RestoreError('confirmation-invalid', ['signature']);
    const parsed = confirmationSchema.safeParse(
      JSON.parse(input.manifest.toString('utf8')),
    );
    if (!parsed.success)
      throw new RestoreError('confirmation-invalid', ['schema']);
    const confirmation = parsed.data;
    const issued = Date.parse(confirmation.issuedAt);
    const expires = Date.parse(confirmation.expiresAt);
    const problems: string[] = [];
    if (confirmation.restoreId !== input.restoreId) problems.push('restore');
    if (confirmation.reportSha256 !== run.report_sha256)
      problems.push('report');
    if (!confirmation.syntheticOnly) problems.push('synthetic-flag');
    if (
      issued > now.getTime() + 60_000 ||
      expires <= now.getTime() ||
      expires <= issued ||
      expires - issued > 3_600_000
    )
      problems.push('window');
    if (
      confirmation.confirmerName.trim().toLowerCase() ===
      run.operator_name.trim().toLowerCase()
    )
      problems.push('same-person-as-operator');
    if (problems.length)
      throw new RestoreError('confirmation-invalid', problems);
    const digest = createHash('sha256').update(input.manifest).digest('hex');
    await client.query('SELECT restore_confirm($1::uuid, $2, $3, $4)', [
      input.restoreId,
      confirmation.confirmerName,
      run.report_sha256,
      digest,
    ]);
    await client.query('COMMIT');
    return { restoreId: input.restoreId, confirmationSha256: digest };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** A sealed report with open obligations may not be confirmed by anyone. */
export function assertConfirmable(report: ReconciliationReport) {
  const open = [
    ...(report.unresolved > 0
      ? [`unresolved-erasures:${report.unresolved}`]
      : []),
    ...Object.entries(report.unmapped).map(
      ([action, count]) => `unmapped:${action}:${count}`,
    ),
  ];
  if (open.length) throw new RestoreError('unresolved-obligations', open);
}

// ---------------------------------------------------------------------------
// Academic consistency after the restore
// ---------------------------------------------------------------------------

export type ConsistencyReport = {
  ok: boolean;
  acceptedRows: number;
  filesOnDisk: number;
  missing: string[];
  unexpected: string[];
  hashMismatches: string[];
  /** Submission attempts whose receipt is not an accepted, undeleted file. */
  attemptsWithoutAcceptedFile: number;
  /** Grades whose published revisions are not the contiguous run 1..n. */
  revisionGaps: number;
  orphanedMemberships: number;
};

/**
 * The restored database and the restored files must describe the same state: each
 * accepted receipt has its bytes at the recorded hash, no other bytes are present,
 * and the academic tables did not drift apart: every submission attempt still has
 * an accepted file, published grade revisions are contiguous, and no enrollment
 * membership lacks its enrollment row.
 */
export async function checkRestoredConsistency(
  database: Queryable,
  filesDirectory: string,
): Promise<ConsistencyReport> {
  const accepted = await database.query<{
    storage_key: string;
    content_sha256: string;
  }>(
    `SELECT storage_key, content_sha256 FROM private_file
     WHERE status = 'CLEAN' AND deleted_at IS NULL`,
  );
  const names = new Set(await readdir(filesDirectory));
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const row of accepted.rows) {
    if (!names.has(row.storage_key)) {
      missing.push(row.storage_key);
      continue;
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(
      `${filesDirectory}/${row.storage_key}`,
    ))
      hash.update(chunk);
    if (hash.digest('hex') !== row.content_sha256)
      mismatched.push(row.storage_key);
  }
  const expected = new Set(accepted.rows.map((row) => row.storage_key));
  const unexpected = [...names].filter((name) => !expected.has(name));
  const attempts = await database.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM submission_attempt attempt
     WHERE NOT EXISTS (SELECT 1 FROM private_file file
       WHERE file.id = attempt.private_file_id AND file.status = 'CLEAN'
         AND file.deleted_at IS NULL)`,
  );
  const revisions = await database.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM (
       SELECT grade_id FROM grade_publication GROUP BY grade_id
       HAVING max(revision) <> count(*) OR min(revision) <> 1) gaps`,
  );
  const memberships = await database.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM permission_relationship relationship
     WHERE relationship.kind = 'ENROLLMENT' AND NOT EXISTS
       (SELECT 1 FROM enrollment WHERE enrollment.relationship_id = relationship.id)`,
  );
  const attemptsWithoutAcceptedFile = attempts.rows[0]?.total ?? 0;
  const revisionGaps = revisions.rows[0]?.total ?? 0;
  const orphanedMemberships = memberships.rows[0]?.total ?? 0;
  return {
    ok:
      missing.length === 0 &&
      mismatched.length === 0 &&
      unexpected.length === 0 &&
      attemptsWithoutAcceptedFile === 0 &&
      revisionGaps === 0 &&
      orphanedMemberships === 0,
    acceptedRows: accepted.rows.length,
    filesOnDisk: names.size,
    missing,
    unexpected,
    hashMismatches: mismatched,
    attemptsWithoutAcceptedFile,
    revisionGaps,
    orphanedMemberships,
  };
}

// ---------------------------------------------------------------------------
// The held state, asserted rather than assumed
// ---------------------------------------------------------------------------

export type HeldStateReport = {
  ok: boolean;
  /** Names of checks that failed; empty when the system is properly held. */
  findings: string[];
  counts: Record<string, number>;
};

/**
 * What must be true of a restored system between the hold and the first release:
 * nobody can authenticate, nothing can be replayed, and every account still sits
 * under a hold or is closed. The drill runs this against the live restored service,
 * so a hold that silently did not apply is a finding rather than a surprise.
 *
 * `released` accounts are allowed to be ACTIVE (they passed the ordinary recovery
 * path); everyone else is not.
 */
export async function heldStateFindings(
  database: Queryable,
): Promise<HeldStateReport> {
  const result = await database.query<Record<string, number>>(`SELECT
    (SELECT count(*)::int FROM user_account account
       WHERE account.status = 'ACTIVE'
         AND account.created_at < (SELECT max(restored_at) FROM restore_run) AND NOT EXISTS (
         SELECT 1 FROM restore_hold hold
         WHERE hold.user_id = account.id AND hold.released_at IS NOT NULL)) AS "activeWithoutRelease",
    (SELECT count(*)::int FROM user_account account
       WHERE account.status <> 'CLOSED' AND account.password_hash IS NOT NULL
         AND account.created_at < (SELECT max(restored_at) FROM restore_run) AND NOT EXISTS (
         SELECT 1 FROM restore_hold hold
         WHERE hold.user_id = account.id AND hold.released_at IS NOT NULL)) AS "restoredPasswords",
    (SELECT count(*)::int FROM session
       WHERE (sess::jsonb ? 'authenticatedMfa') OR (sess::jsonb ? 'mfaPending')) AS "authenticatedSessions",
    (SELECT count(*)::int FROM totp_factor factor
       JOIN user_account owner ON owner.id = factor.user_id
       WHERE owner.created_at < (SELECT max(restored_at) FROM restore_run) AND NOT EXISTS (
         SELECT 1 FROM restore_hold hold
         WHERE hold.user_id = factor.user_id AND hold.released_at IS NOT NULL)) AS "restoredFactors",
    (SELECT count(*)::int FROM action_token token
       WHERE token.consumed_at IS NULL AND token.created_at < (SELECT max(restored_at) FROM restore_run)) AS "restoredOpenTokens",
    (SELECT count(*)::int FROM notification
       WHERE encrypted_secret IS NOT NULL AND created_at < (SELECT max(restored_at) FROM restore_run)) AS "restoredDeliverySecrets",
    (SELECT count(*)::int FROM restore_run) AS "restores",
    (SELECT count(*)::int FROM restore_run WHERE reconciled_at IS NULL) AS "unconfirmedRestores",
    (SELECT count(*)::int FROM user_account account
       WHERE account.status <> 'CLOSED' AND NOT EXISTS (
         SELECT 1 FROM restore_hold hold WHERE hold.user_id = account.id)
         AND account.created_at < (SELECT max(restored_at) FROM restore_run)) AS "restoredWithoutHold"`);
  const counts = result.rows[0] ?? {};
  const findings: string[] = [];
  if ((counts.restores ?? 0) === 0) findings.push('no-restore-recorded');
  for (const name of [
    'activeWithoutRelease',
    'restoredPasswords',
    'authenticatedSessions',
    'restoredFactors',
    'restoredOpenTokens',
    'restoredDeliverySecrets',
    'restoredWithoutHold',
  ])
    if ((counts[name] ?? 0) > 0) findings.push(name);
  return { ok: findings.length === 0, findings, counts };
}
