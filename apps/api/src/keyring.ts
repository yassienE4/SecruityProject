import { createHash, hkdfSync } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';

/**
 * Runtime key registry.
 *
 * TOTP, session-signing, mail, backup and audit-checkpoint material is loaded
 * from outside PostgreSQL and outside the repository, carries an explicit key
 * ID and version, and can be rotated without a schema change. Nothing here
 * reads a database table, and nothing logs key material or a recovery copy.
 *
 * The owner-readable JSON file is the only supported production-shaped source.
 * `readKeyring()` still falls back to the existing local environment secrets so
 * the synthetic local workflow keeps working; that fallback is labelled
 * `environment`, cannot provide backup/audit material, and is never described
 * as custody. See docs/security/encrypted-runtime-evidence.md.
 */

export const keyPurposes = [
  'totp',
  'session',
  'mail',
  'backup',
  'audit-checkpoint',
  // SRS M07-02: column-level encryption of grade feedback and correction reasons.
  'record',
  // SRS M04-02: Ed25519 seed that signs issued transcripts.
  'signing',
] as const;

export type KeyPurpose = (typeof keyPurposes)[number];

const materialPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const entrySchema = z
  .object({
    purpose: z.enum(keyPurposes),
    version: z.number().int().min(1).max(1000),
    id: z.string().regex(idPattern),
    material: z.string().regex(materialPattern),
  })
  .strict();

const inputSchema = z
  .object({
    formatVersion: z.literal(1),
    keys: z.array(entrySchema).min(1).max(50),
  })
  .strict();

export type KeyringInput = z.infer<typeof inputSchema>;

export type KeyEntry = {
  readonly purpose: KeyPurpose;
  readonly version: number;
  readonly id: string;
  readonly fingerprint: string;
  /** Non-enumerable: excluded from JSON, logging and spread copies. */
  readonly material: Buffer;
  toJSON(): KeyDescription;
};

export type KeyDescription = {
  purpose: KeyPurpose;
  version: number;
  id: string;
  fingerprint: string;
};

export type KeyringSource = 'file' | 'environment';

export class KeyRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyRegistryError';
  }
}

function describeMaterial(
  purpose: KeyPurpose,
  version: number,
  material: Buffer,
): string {
  // Domain-separated digest used only for operator correlation. It is never
  // written to disk, never logged next to material and is not a key derivation.
  return createHash('sha256')
    .update(`aegis-key-fingerprint:${purpose}:${version}:`)
    .update(material)
    .digest('hex')
    .slice(0, 16);
}

function entry(
  purpose: KeyPurpose,
  version: number,
  id: string,
  material: Buffer,
): KeyEntry {
  const fingerprint = describeMaterial(purpose, version, material);
  const description: KeyDescription = { purpose, version, id, fingerprint };
  const created: KeyEntry = {
    purpose,
    version,
    id,
    fingerprint,
    toJSON: () => description,
  } as KeyEntry;
  Object.defineProperty(created, 'material', {
    value: material,
    enumerable: false,
    writable: false,
  });
  return Object.freeze(created);
}

export type Keyring = {
  readonly source: KeyringSource;
  active(purpose: KeyPurpose): KeyEntry;
  byVersion(purpose: KeyPurpose, version: number): KeyEntry;
  /** All versions for a purpose, newest first. */
  versions(purpose: KeyPurpose): KeyEntry[];
  describe(): KeyDescription[];
  toJSON(): { source: KeyringSource; keys: KeyDescription[] };
};

function build(source: KeyringSource, entries: KeyEntry[]): Keyring {
  const ids = new Set<string>();
  const versions = new Map<string, KeyEntry>();
  const materials = new Set<string>();
  for (const key of entries) {
    if (ids.has(key.id))
      throw new KeyRegistryError(`Duplicate key ID: ${key.id}`);
    ids.add(key.id);
    const slot = `${key.purpose}:${key.version}`;
    if (versions.has(slot))
      throw new KeyRegistryError(
        `Duplicate key purpose and version: ${key.purpose} v${key.version}`,
      );
    versions.set(slot, key);
    const hex = key.material.toString('hex');
    if (materials.has(hex))
      throw new KeyRegistryError(
        'Each key purpose must use distinct material; a shared secret is refused',
      );
    materials.add(hex);
  }
  const ordered = [...entries].sort(
    (left, right) =>
      keyPurposes.indexOf(left.purpose) - keyPurposes.indexOf(right.purpose) ||
      left.version - right.version,
  );
  const lookup = (purpose: KeyPurpose, version?: number) => {
    const candidates = ordered.filter(
      (key) =>
        key.purpose === purpose &&
        (version === undefined || key.version === version),
    );
    const key = version === undefined ? candidates.at(-1) : candidates[0];
    if (!key)
      throw new KeyRegistryError(
        version === undefined
          ? `No key is configured for purpose ${purpose}`
          : `No ${purpose} key is configured for version ${version}`,
      );
    return key;
  };
  const registry: Keyring = {
    source,
    active: (purpose) => lookup(purpose),
    byVersion: (purpose, version) => lookup(purpose, version),
    versions: (purpose) =>
      ordered.filter((key) => key.purpose === purpose).reverse(),
    describe: () => ordered.map((key) => key.toJSON()),
    toJSON: () => ({ source, keys: registry.describe() }),
  };
  return Object.freeze(registry);
}

export function parseKeyring(input: unknown): Keyring {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    const issues = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join('.'))),
    ];
    throw new KeyRegistryError(
      `Invalid keyring structure (${issues.join(', ')}); unexpected or missing fields are refused`,
    );
  }
  return build(
    'file',
    parsed.data.keys.map((key) =>
      entry(key.purpose, key.version, key.id, Buffer.from(key.material, 'hex')),
    ),
  );
}

type CachedKeyring = { digest: string; keyring: Keyring };
const fileCache = new Map<string, CachedKeyring>();

/**
 * Resolve the keyring file, reusing the parsed registry only when the file's
 * bytes are byte-for-byte what they were last time.
 *
 * The cache key is a SHA-256 of the file content, deliberately **not**
 * `mtimeMs`+`size`. An earlier version cached on those two fields, so a
 * same-size rewrite inside one mtime tick returned the previous `Keyring`
 * including its `material`: a retired key kept signing and decrypting after an
 * operator removed it, with no error and no log. The documented append-only
 * rotation makes that look safe, but its cleanup step deletes retired versions,
 * and deleting an entry is exactly a shrinking in-place edit. Reading the file
 * is required for correctness anyway; this cache saves the parse, not the read.
 */
export function loadKeyring(
  path: string,
  { requireOwnerOnly = true } = {},
): Keyring {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new KeyRegistryError(`Keyring file is not readable: ${path}`);
  }
  if (!stats.isFile())
    throw new KeyRegistryError(`Keyring path is not a regular file: ${path}`);
  if (requireOwnerOnly && (stats.mode & 0o077) !== 0)
    throw new KeyRegistryError(
      `Keyring ${path} is readable by other users; restrict it to the runtime identity (0600)`,
    );
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new KeyRegistryError(`Keyring file is not readable: ${path}`);
  }
  const digest = createHash('sha256').update(bytes).digest('hex');
  const cached = fileCache.get(path);
  // Identical bytes to a file that already parsed: reuse the registry and skip
  // the parse. Anything else - including invalid JSON - goes through the same
  // refusal path as before, so a corrupt rewrite still fails closed.
  if (cached && cached.digest === digest) return cached.keyring;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new KeyRegistryError(
      `Keyring ${path} is not valid JSON; refusing to start with partial key material`,
    );
  }
  const keyring = parseKeyring(raw);
  fileCache.set(path, { digest, keyring });
  return keyring;
}

/**
 * Local synthetic fallback. It is not custody: the values live in the ignored
 * `.env` file, there is no independent copy, and backup/audit material is
 * deliberately unavailable so a rehearsal cannot mistake it for the real thing.
 */
function environmentKeyring(
  environment: Record<string, string | undefined>,
): Keyring {
  const entries: KeyEntry[] = [];
  const add = (purpose: KeyPurpose, value: string | undefined) => {
    if (!value) return;
    const material = Buffer.from(value, 'hex');
    entries.push(entry(purpose, 1, `${purpose}-env-v1`, material));
  };
  add('totp', environment.TOTP_KEY);
  add('session', environment.SESSION_SECRET);
  add('mail', environment.MAIL_KEY);
  add('record', environment.RECORD_KEY);
  add('signing', environment.SIGNING_KEY);
  if (!entries.some((key) => key.purpose === 'totp'))
    throw new KeyRegistryError('No TOTP key material is configured');
  // A local .env created before RECORD_KEY or SIGNING_KEY existed still works:
  // the missing key is derived from the TOTP key with HKDF and labelled as
  // derived. This is a synthetic-workflow convenience only; the release keyring
  // file must carry its own independent entry for each purpose.
  const totp = entries.find((key) => key.purpose === 'totp')!.material;
  for (const purpose of ['record', 'signing'] as const)
    if (!entries.some((key) => key.purpose === purpose))
      entries.push(
        entry(
          purpose,
          1,
          `${purpose}-env-derived-v1`,
          Buffer.from(
            hkdfSync(
              'sha256',
              totp,
              Buffer.alloc(0),
              `aegis-${purpose}-local-fallback`,
              32,
            ),
          ),
        ),
      );
  return build('environment', entries);
}

let environmentCache: { signature: string; keyring: Keyring } | undefined;

type KeyringSourceEnvironment = {
  AEGIS_KEYRING_FILE?: string;
  TOTP_KEY?: string;
  MAIL_KEY?: string;
  SESSION_SECRET?: string;
  RECORD_KEY?: string;
  SIGNING_KEY?: string;
};

export function readKeyring(
  environment: KeyringSourceEnvironment = process.env,
): Keyring {
  const configured = environment.AEGIS_KEYRING_FILE;
  if (configured) return loadKeyring(configured);
  const signature = [
    environment.TOTP_KEY ?? '',
    environment.MAIL_KEY ?? '',
    environment.SESSION_SECRET ?? '',
    environment.RECORD_KEY ?? '',
    environment.SIGNING_KEY ?? '',
  ].join('|');
  if (environmentCache?.signature === signature)
    return environmentCache.keyring;
  const keyring = environmentKeyring(environment);
  environmentCache = { signature, keyring };
  return keyring;
}

/** Test helper: forget cached file and environment registries. */
export function resetKeyringCache() {
  fileCache.clear();
  environmentCache = undefined;
}

export function fingerprint(
  key: Pick<KeyEntry, 'purpose' | 'version' | 'material'>,
) {
  return describeMaterial(key.purpose, key.version, key.material);
}

/**
 * Session-signing secrets newest-first, so express-session can verify cookies
 * signed by the previous version during a rotation window.
 */
export function sessionSecrets(registry: Keyring): string[] {
  return registry
    .versions('session')
    .map((key) => key.material.toString('hex'));
}
