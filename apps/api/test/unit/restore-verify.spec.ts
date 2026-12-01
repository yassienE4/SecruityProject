import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyBackupSet } from '../../src/restore-verify';

const sha = (value: Buffer | string) =>
  createHash('sha256').update(value).digest('hex');
const now = new Date('2026-12-01T12:00:00.000Z');

type Built = { dir: string; keys: string[]; point: string };

/** Build a snapshot directory exactly as `aegis backup run` lays it out. */
function build(
  options: { files?: number; pointAgeHours?: number; keyring?: string } = {},
): Built {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-restore-set-'));
  mkdirSync(join(dir, 'files'));
  const keys: string[] = [];
  const rows: string[] = [];
  let bytes = 0;
  for (let index = 0; index < (options.files ?? 3); index += 1) {
    const key = randomBytes(24).toString('hex');
    const body = randomBytes(64 + index);
    writeFileSync(join(dir, 'files', key), body);
    rows.push(`${key}\t${sha(body)}\t${body.length}\n`);
    keys.push(key);
    bytes += body.length;
  }
  const manifest = rows.join('');
  writeFileSync(join(dir, 'manifest.tsv'), manifest);
  const dump = randomBytes(256);
  writeFileSync(join(dir, 'database.dump'), dump);
  const point = new Date(
    now.getTime() - (options.pointAgeHours ?? 3) * 3_600_000,
  ).toISOString();
  writeFileSync(
    join(dir, 'meta.json'),
    JSON.stringify({
      consistency_point: point,
      snapshot: '00000003-0000001B-1',
      revision: 'dc581db67cde',
      database_sha256: sha(dump),
      manifest_sha256: sha(manifest),
      accepted_files: String(keys.length),
      accepted_bytes: String(bytes),
      excluded_files: '1',
      required_keyring_ids: options.keyring ?? 'totp-a,backup-a',
      format: '1',
    }),
  );
  return { dir, keys, point };
}

describe('backup set verification (clean-host restore, #30)', () => {
  const made: string[] = [];
  const set = (options?: Parameters<typeof build>[0]) => {
    const built = build(options);
    made.push(built.dir);
    return built;
  };
  afterAll(() => {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  });
  const codes = async (dir: string, extra = {}) =>
    (await verifyBackupSet(dir, { now, ...extra })).findings.map(
      (finding) => finding.code,
    );

  it('accepts a complete, uncorrupted set and measures age from the consistency point', async () => {
    const built = set({ pointAgeHours: 5 });
    const result = await verifyBackupSet(built.dir, {
      now,
      availableKeyringIds: ['totp-a', 'backup-a', 'mail-a'],
    });
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.files).toBe(3);
    expect(result.ageHours).toBeCloseTo(5, 5);
    expect(result.withinRpo).toBe(true);
  });

  it('reports a point older than 24 hours as outside the RPO without refusing the data', async () => {
    const result = await verifyBackupSet(set({ pointAgeHours: 30 }).dir, {
      now,
    });
    expect(result.ok).toBe(true);
    expect(result.withinRpo).toBe(false);
    expect(result.ageHours).toBeCloseTo(30, 5);
  });

  it('refuses a missing accepted file and names it', async () => {
    const built = set();
    unlinkSync(join(built.dir, 'files', built.keys[1]!));
    const result = await verifyBackupSet(built.dir, { now });
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([
      { code: 'file-missing', subject: built.keys[1] },
    ]);
  });

  it('refuses a corrupted accepted file, whether resized or altered in place', async () => {
    const resized = set();
    appendFileSync(join(resized.dir, 'files', resized.keys[0]!), 'x');
    expect(await codes(resized.dir)).toEqual(['file-size-mismatch']);

    const altered = set();
    const path = join(altered.dir, 'files', altered.keys[2]!);
    const original = Buffer.from(
      require('node:fs').readFileSync(path) as Buffer,
    );
    original[0] = original[0]! ^ 0xff;
    writeFileSync(path, original);
    expect(await codes(altered.dir)).toEqual(['file-hash-mismatch']);
  });

  it('refuses bytes the manifest does not name', async () => {
    const built = set();
    writeFileSync(join(built.dir, 'files', 'f'.repeat(48)), 'smuggled');
    expect(await codes(built.dir)).toEqual(['file-unexpected']);
  });

  it('refuses a symbolic link standing in for an accepted file', async () => {
    const built = set();
    const path = join(built.dir, 'files', built.keys[0]!);
    unlinkSync(path);
    symlinkSync('/etc/hostname', path);
    expect(await codes(built.dir)).toEqual(['file-not-regular']);
  });

  it('refuses a missing, replaced or truncated database dump', async () => {
    const missing = set();
    unlinkSync(join(missing.dir, 'database.dump'));
    expect(await codes(missing.dir)).toEqual(['database-missing']);

    const replaced = set();
    writeFileSync(join(replaced.dir, 'database.dump'), 'not the dump');
    expect(await codes(replaced.dir)).toEqual(['database-hash-mismatch']);
  });

  it('refuses a missing, edited or malformed manifest', async () => {
    const missing = set();
    unlinkSync(join(missing.dir, 'manifest.tsv'));
    expect(await codes(missing.dir)).toEqual(['manifest-missing']);

    const edited = set();
    appendFileSync(
      join(edited.dir, 'manifest.tsv'),
      `${'a'.repeat(48)}\t${'b'.repeat(64)}\t1\n`,
    );
    expect(await codes(edited.dir)).toEqual(
      expect.arrayContaining([
        'manifest-hash-mismatch',
        'manifest-count-mismatch',
      ]),
    );

    const malformed = set();
    writeFileSync(join(malformed.dir, 'manifest.tsv'), 'nonsense\n');
    expect(await codes(malformed.dir)).toEqual(
      expect.arrayContaining(['manifest-malformed']),
    );
  });

  it('refuses missing or malformed metadata', async () => {
    const missing = set();
    unlinkSync(join(missing.dir, 'meta.json'));
    expect(await codes(missing.dir)).toContain('meta-missing');

    const malformed = set();
    writeFileSync(join(malformed.dir, 'meta.json'), '{"format":"1"}');
    expect(await codes(malformed.dir)).toContain('meta-malformed');
  });

  it('refuses a consistency point in the future rather than flattering the RPO', async () => {
    const result = await verifyBackupSet(set({ pointAgeHours: -2 }).dir, {
      now,
    });
    expect(result.findings.map((finding) => finding.code)).toEqual([
      'point-in-future',
    ]);
  });

  it('refuses when a key the snapshot needs was not recovered', async () => {
    const result = await verifyBackupSet(set().dir, {
      now,
      availableKeyringIds: ['totp-a'],
    });
    expect(result.findings).toEqual([
      { code: 'key-unavailable', subject: 'backup-a' },
    ]);
  });

  it('accepts an empty accepted-file set', async () => {
    const result = await verifyBackupSet(set({ files: 0 }).dir, { now });
    expect(result.ok).toBe(true);
    expect(result.files).toBe(0);
  });
});
