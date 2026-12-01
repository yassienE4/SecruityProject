import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { KeyEntry, Keyring } from './keyring';

/**
 * Integrity format for off-host audit batches (#28).
 *
 * A batch is the minimized `audit_event` rows, one canonical JSON object per
 * line. Every batch has a checkpoint: its sequence, row count, time range,
 * content digest and the previous checkpoint's MAC, all authenticated with the
 * `audit-checkpoint` key. Chaining is what turns "each object looks fine" into
 * "no batch was removed, reordered or replaced between the first and the last".
 *
 * What this does not give: the key lives on the application host, so root there
 * can re-seal a forged chain. The defence against that is the separately kept
 * copy (the local checkpoint table versus the off-host objects), not the MAC.
 * There is no WORM or privileged-attacker-proof claim.
 */

export type AuditExportRow = {
  id: string;
  action: string;
  actorId: string | null;
  targetId: string | null;
  correlationId: string;
  outcome: string;
  createdAt: Date;
};

export type Checkpoint = {
  format: 1;
  sequence: number;
  rowCount: number;
  firstAt: string;
  lastAt: string;
  contentSha256: string;
  previousMac: string;
  keyId: string;
  keyVersion: number;
  sealedAt: string;
  mac: string;
};

export type ExportedObject = {
  sequence: number;
  batch?: Buffer;
  checkpoint?: Buffer;
};

export type IntegrityProblem =
  | 'missing'
  | 'batch-missing'
  | 'checkpoint-missing'
  | 'checkpoint-malformed'
  | 'unknown-key'
  | 'mac-invalid'
  | 'content-mismatch'
  | 'row-count-mismatch'
  | 'chain-break'
  | 'missing-tail'
  | 'differs-from-local'
  | 'unknown-to-local';

/** One row of the separately kept local checkpoint copy. */
export type LocalCheckpoint = {
  sequence: number;
  mac: string;
  /** Confirmed off-host; it must then still be there until it expires. */
  confirmed: boolean;
};

export type IntegrityFinding = { sequence: number; problem: IntegrityProblem };

export type ChainHead = { sequence: number; mac: string };

export type VerifyResult = {
  ok: boolean;
  findings: IntegrityFinding[];
  batches: number;
  rows: number;
  head: ChainHead | null;
};

export const genesisMac = '0'.repeat(64);

const macDomain = 'aegis-audit-checkpoint:v1\n';

export function sha256(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** One canonical JSON object per line, fixed field order, UTC instants. */
export function encodeBatch(rows: readonly AuditExportRow[]): Buffer {
  return Buffer.from(
    rows
      .map(
        (row) =>
          JSON.stringify({
            id: row.id,
            action: row.action,
            actorId: row.actorId,
            targetId: row.targetId,
            correlationId: row.correlationId,
            outcome: row.outcome,
            createdAt: row.createdAt.toISOString(),
          }) + '\n',
      )
      .join(''),
    'utf8',
  );
}

function macInput(checkpoint: Omit<Checkpoint, 'mac'>) {
  // Fixed order, independent of how the object was built or parsed.
  return (
    macDomain +
    JSON.stringify([
      checkpoint.format,
      checkpoint.sequence,
      checkpoint.rowCount,
      checkpoint.firstAt,
      checkpoint.lastAt,
      checkpoint.contentSha256,
      checkpoint.previousMac,
      checkpoint.keyId,
      checkpoint.keyVersion,
      checkpoint.sealedAt,
    ])
  );
}

function computeMac(key: KeyEntry, checkpoint: Omit<Checkpoint, 'mac'>) {
  return createHmac('sha256', key.material)
    .update(macInput(checkpoint))
    .digest('hex');
}

export function sealCheckpoint(
  input: {
    sequence: number;
    rows: readonly AuditExportRow[];
    batch: Buffer;
    previousMac: string;
    sealedAt: Date;
  },
  key: KeyEntry,
): Checkpoint {
  if (input.rows.length === 0) throw new Error('An empty batch is not sealed');
  const times = input.rows.map((row) => row.createdAt.getTime());
  const unsigned: Omit<Checkpoint, 'mac'> = {
    format: 1,
    sequence: input.sequence,
    rowCount: input.rows.length,
    firstAt: new Date(Math.min(...times)).toISOString(),
    lastAt: new Date(Math.max(...times)).toISOString(),
    contentSha256: sha256(input.batch),
    previousMac: input.previousMac,
    keyId: key.id,
    keyVersion: key.version,
    sealedAt: input.sealedAt.toISOString(),
  };
  return { ...unsigned, mac: computeMac(key, unsigned) };
}

/** A checkpoint as uploaded: fixed field order, whatever order it was read in. */
export function serializeCheckpoint(checkpoint: Checkpoint): Buffer {
  const ordered: Checkpoint = {
    format: checkpoint.format,
    sequence: checkpoint.sequence,
    rowCount: checkpoint.rowCount,
    firstAt: checkpoint.firstAt,
    lastAt: checkpoint.lastAt,
    contentSha256: checkpoint.contentSha256,
    previousMac: checkpoint.previousMac,
    keyId: checkpoint.keyId,
    keyVersion: checkpoint.keyVersion,
    sealedAt: checkpoint.sealedAt,
    mac: checkpoint.mac,
  };
  return Buffer.from(JSON.stringify(ordered, null, 1) + '\n', 'utf8');
}

const hex64 = /^[0-9a-f]{64}$/;

function parseCheckpoint(bytes: Buffer): Checkpoint | null {
  try {
    const value = JSON.parse(bytes.toString('utf8')) as Partial<Checkpoint>;
    const valid =
      value.format === 1 &&
      Number.isSafeInteger(value.sequence) &&
      Number.isSafeInteger(value.rowCount) &&
      Number.isSafeInteger(value.keyVersion) &&
      typeof value.firstAt === 'string' &&
      typeof value.lastAt === 'string' &&
      typeof value.sealedAt === 'string' &&
      typeof value.keyId === 'string' &&
      hex64.test(value.contentSha256 ?? '') &&
      hex64.test(value.previousMac ?? '') &&
      hex64.test(value.mac ?? '');
    return valid ? (value as Checkpoint) : null;
  } catch {
    return null;
  }
}

function sameHex(left: string, right: string) {
  return (
    left.length === right.length &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right))
  );
}

function lineCount(batch: Buffer) {
  const text = batch.toString('utf8');
  return text === '' ? 0 : text.split('\n').length - 1;
}

/**
 * Verify a set of exported objects. Without `local`, expired (removed) oldest
 * batches are accepted: the first surviving checkpoint anchors the chain, and
 * everything after it must be present, contiguous, correctly linked and
 * authentic. With `local` (every unexpired row of the local checkpoint copy),
 * each confirmed local checkpoint must also exist off-host with the same MAC,
 * and the off-host copy may hold nothing the local copy does not know. That
 * comparison is what catches a deleted prefix or a re-sealed chain.
 */
export function verifyExport(
  objects: readonly ExportedObject[],
  keyring: Keyring,
  options: { local?: readonly LocalCheckpoint[] } = {},
): VerifyResult {
  const findings: IntegrityFinding[] = [];
  const bySequence = new Map(objects.map((item) => [item.sequence, item]));
  const sequences = [...bySequence.keys()].sort((a, b) => a - b);
  let rows = 0;
  let batches = 0;
  let head: ChainHead | null = null;
  // The stated MAC of the previous checkpoint; null when it could not be read.
  let previous: string | null | undefined;
  // MACs as stated by readable remote checkpoints, for the local comparison.
  const stated = new Map<number, string>();

  const first = sequences[0];
  const last = sequences.at(-1);
  for (
    let sequence = first ?? 1;
    first !== undefined && sequence <= last!;
    sequence += 1
  ) {
    const item = bySequence.get(sequence);
    if (!item || (!item.batch && !item.checkpoint)) {
      findings.push({ sequence, problem: 'missing' });
      continue;
    }
    if (!item.checkpoint) {
      findings.push({ sequence, problem: 'checkpoint-missing' });
      previous = null;
      continue;
    }
    const checkpoint = parseCheckpoint(item.checkpoint);
    if (!checkpoint || checkpoint.sequence !== sequence) {
      findings.push({ sequence, problem: 'checkpoint-malformed' });
      previous = null;
      continue;
    }

    let key: KeyEntry | undefined;
    try {
      key = keyring.byVersion('audit-checkpoint', checkpoint.keyVersion);
    } catch {
      key = undefined;
    }
    if (!key || key.id !== checkpoint.keyId)
      findings.push({ sequence, problem: 'unknown-key' });
    else if (!sameHex(computeMac(key, checkpoint), checkpoint.mac))
      findings.push({ sequence, problem: 'mac-invalid' });

    stated.set(sequence, checkpoint.mac);
    const expectedPrevious = sequence === 1 ? genesisMac : previous;
    if (
      expectedPrevious !== undefined &&
      (expectedPrevious === null ||
        !sameHex(expectedPrevious, checkpoint.previousMac))
    )
      findings.push({ sequence, problem: 'chain-break' });

    if (!item.batch) findings.push({ sequence, problem: 'batch-missing' });
    else if (!sameHex(sha256(item.batch), checkpoint.contentSha256))
      findings.push({ sequence, problem: 'content-mismatch' });
    else if (lineCount(item.batch) !== checkpoint.rowCount)
      findings.push({ sequence, problem: 'row-count-mismatch' });
    else {
      rows += checkpoint.rowCount;
      batches += 1;
    }
    previous = checkpoint.mac;
    head = { sequence, mac: checkpoint.mac };
  }

  if (options.local) {
    const reported = new Set(
      findings.map((finding) => `${finding.sequence}:${finding.problem}`),
    );
    const add = (sequence: number, problem: IntegrityProblem) => {
      if (reported.has(`${sequence}:missing`)) return;
      reported.add(`${sequence}:${problem}`);
      findings.push({ sequence, problem });
    };
    const known = new Map(
      options.local.map((entry) => [entry.sequence, entry]),
    );
    for (const entry of [...options.local].sort(
      (a, b) => a.sequence - b.sequence,
    )) {
      const remote = stated.get(entry.sequence);
      if (remote === undefined) {
        if (entry.confirmed && !bySequence.has(entry.sequence))
          add(
            entry.sequence,
            last === undefined || entry.sequence > last
              ? 'missing-tail'
              : 'missing',
          );
      } else if (!sameHex(remote, entry.mac))
        add(entry.sequence, 'differs-from-local');
    }
    for (const sequence of sequences)
      if (!known.has(sequence)) add(sequence, 'unknown-to-local');
    findings.sort((a, b) => a.sequence - b.sequence);
  }
  return { ok: findings.length === 0, findings, batches, rows, head };
}
