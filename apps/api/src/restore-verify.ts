import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * Verification of a restored backup set before anything is loaded (#30).
 *
 * `aegis backup run` produces one snapshot holding `meta.json`, `manifest.tsv`,
 * `database.dump` and `files/<storage key>`. A restore extracts that directory and
 * this module decides, with no database and no network, whether it is complete,
 * uncorrupted and how old its consistency point is. It fails closed: the first
 * missing, extra, resized or altered artifact is a finding, and any finding means
 * the set is refused.
 *
 * Age is measured from the consistency point recorded inside the snapshot, never
 * from a file time or the upload time, because the RPO is about how much data is
 * lost, not about when a job finished.
 */

export type RestoreFindingCode =
  | 'meta-missing'
  | 'meta-malformed'
  | 'database-missing'
  | 'database-hash-mismatch'
  | 'manifest-missing'
  | 'manifest-hash-mismatch'
  | 'manifest-malformed'
  | 'manifest-count-mismatch'
  | 'file-missing'
  | 'file-not-regular'
  | 'file-size-mismatch'
  | 'file-hash-mismatch'
  | 'file-unexpected'
  | 'point-in-future'
  | 'key-unavailable';

export type RestoreFinding = { code: RestoreFindingCode; subject?: string };

const hex64 = /^[0-9a-f]{64}$/;
const storageKey = /^[0-9a-f]{48}$/;

const metaSchema = z
  .object({
    consistency_point: z.string().min(20).max(40),
    snapshot: z.string().max(80),
    revision: z.string().regex(/^[0-9a-f]{7,64}$/),
    database_sha256: z.string().regex(hex64),
    manifest_sha256: z.string().regex(hex64),
    accepted_files: z.string().regex(/^\d+$/),
    accepted_bytes: z.string().regex(/^\d+$/),
    excluded_files: z.string().regex(/^\d+$/),
    required_keyring_ids: z.string().max(2000),
    format: z.literal('1'),
  })
  .strict();

export type BackupMeta = z.infer<typeof metaSchema>;

export type BackupVerification = {
  ok: boolean;
  findings: RestoreFinding[];
  meta: BackupMeta | null;
  consistencyPoint: Date | null;
  /** Hours between the consistency point and `now`; null when unreadable. */
  ageHours: number | null;
  /** True when the age is within the stated RPO. Reported, not a refusal. */
  withinRpo: boolean | null;
  files: number;
  bytes: number;
};

async function sha256File(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function parseManifest(text: string) {
  const rows: { key: string; sha256: string; size: number }[] = [];
  if (text === '') return rows;
  if (!text.endsWith('\n')) return null;
  for (const line of text.slice(0, -1).split('\n')) {
    const cells = line.split('\t');
    const [key, sha, size] = cells;
    if (
      cells.length !== 3 ||
      !storageKey.test(key!) ||
      !hex64.test(sha!) ||
      !/^\d+$/.test(size!)
    )
      return null;
    rows.push({ key: key!, sha256: sha!, size: Number(size) });
  }
  return rows;
}

/**
 * @param directory   an extracted snapshot (contains `meta.json`)
 * @param options.now the instant the age is measured to
 * @param options.maxAgeHours the RPO target (24 hours by default)
 * @param options.availableKeyringIds IDs in the recovered keyring; when given,
 *        every ID the snapshot says it needs must be among them
 */
export async function verifyBackupSet(
  directory: string,
  options: {
    now?: Date;
    maxAgeHours?: number;
    availableKeyringIds?: readonly string[];
  } = {},
): Promise<BackupVerification> {
  const now = options.now ?? new Date();
  const findings: RestoreFinding[] = [];
  const result: BackupVerification = {
    ok: false,
    findings,
    meta: null,
    consistencyPoint: null,
    ageHours: null,
    withinRpo: null,
    files: 0,
    bytes: 0,
  };

  let meta: BackupMeta | null = null;
  try {
    meta = metaSchema.parse(
      JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8')),
    );
  } catch (error) {
    findings.push({
      code:
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'meta-missing'
          : 'meta-malformed',
    });
  }
  if (meta) {
    result.meta = meta;
    const point = new Date(meta.consistency_point);
    if (Number.isNaN(point.getTime()))
      findings.push({ code: 'meta-malformed' });
    else {
      result.consistencyPoint = point;
      result.ageHours = (now.getTime() - point.getTime()) / 3_600_000;
      result.withinRpo = result.ageHours <= (options.maxAgeHours ?? 24);
      // A point later than "now" means the clock or the metadata is wrong, and
      // an age computed from it would flatter the RPO.
      if (point.getTime() > now.getTime() + 60_000)
        findings.push({ code: 'point-in-future' });
    }
    if (options.availableKeyringIds) {
      const available = new Set(options.availableKeyringIds);
      for (const id of meta.required_keyring_ids.split(',').filter(Boolean))
        if (!available.has(id))
          findings.push({ code: 'key-unavailable', subject: id });
    }
  }

  const databasePath = join(directory, 'database.dump');
  let databaseOk = false;
  try {
    databaseOk = (await lstat(databasePath)).isFile();
  } catch {
    databaseOk = false;
  }
  if (!databaseOk) findings.push({ code: 'database-missing' });
  else if (meta && (await sha256File(databasePath)) !== meta.database_sha256)
    findings.push({ code: 'database-hash-mismatch' });

  let manifestText: string | null = null;
  try {
    manifestText = await readFile(join(directory, 'manifest.tsv'), 'utf8');
  } catch {
    findings.push({ code: 'manifest-missing' });
  }
  if (manifestText !== null) {
    if (
      meta &&
      createHash('sha256').update(manifestText).digest('hex') !==
        meta.manifest_sha256
    )
      findings.push({ code: 'manifest-hash-mismatch' });
    const rows = parseManifest(manifestText);
    if (!rows) findings.push({ code: 'manifest-malformed' });
    else {
      if (meta && rows.length !== Number(meta.accepted_files))
        findings.push({ code: 'manifest-count-mismatch' });
      const expected = new Set<string>();
      for (const row of rows) {
        expected.add(row.key);
        const path = join(directory, 'files', row.key);
        let stat;
        try {
          stat = await lstat(path);
        } catch {
          findings.push({ code: 'file-missing', subject: row.key });
          continue;
        }
        // A symlink or device would let the manifest vouch for bytes elsewhere.
        if (!stat.isFile()) {
          findings.push({ code: 'file-not-regular', subject: row.key });
          continue;
        }
        if (stat.size !== row.size) {
          findings.push({ code: 'file-size-mismatch', subject: row.key });
          continue;
        }
        if ((await sha256File(path)) !== row.sha256) {
          findings.push({ code: 'file-hash-mismatch', subject: row.key });
          continue;
        }
        result.files += 1;
        result.bytes += row.size;
      }
      // Bytes the manifest does not name are never accepted: an attacker who can
      // write the backup must not be able to add a file the database vouches for
      // later, and unaccepted bytes were never meant to travel.
      let present: string[] = [];
      try {
        present = await readdir(join(directory, 'files'));
      } catch {
        present = [];
      }
      for (const name of present)
        if (!expected.has(name))
          findings.push({ code: 'file-unexpected', subject: name });
    }
  }

  result.ok = findings.length === 0;
  return result;
}
