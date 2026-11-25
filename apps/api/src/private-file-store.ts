import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
  fstatSync,
  fsyncSync,
  readSync,
  unlinkSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  dataDirectory,
  StorageGuardError,
  type GuardOptions,
} from './encrypted-storage';
import {
  effectiveStorageGuardMode,
  readApiEnvironment,
  type ApiEnvironment,
} from './environment';
import { maxPdfBytes } from './private-file-policy';

/**
 * Private file bytes live behind the same fail-closed data root as PostgreSQL.
 *
 * In `verify` mode the root is resolved through `dataDirectory`, which requires
 * the approved subdirectory to already exist on the proven LUKS2 mount and
 * never creates a fallback directory. In the explicitly labelled
 * `local-plaintext-exception` mode an operator-supplied absolute directory is
 * required; when it is absent the store refuses rather than silently writing
 * into the repository. Nothing here is reachable over HTTP: the storage key is
 * a server-only random handle and there is no static route for the root.
 */

export const privateFilesSubdirectory = 'private-files';
// 24 random bytes -> 48 lowercase hex characters, matching the schema check.
const storageKeyPattern = /^[a-f0-9]{48}$/;
export const storageKeyLength = 48;

export class PrivateFileStoreError extends Error {
  readonly status: number;
  constructor(
    readonly reason:
      | 'root-unavailable'
      | 'key-invalid'
      | 'key-exists'
      | 'not-regular-file'
      | 'missing'
      | 'size-mismatch'
      | 'digest-mismatch'
      | 'write-failed',
  ) {
    super(`Private file storage refused: ${reason}`);
    this.name = 'PrivateFileStoreError';
    this.status = reason === 'root-unavailable' ? 503 : 500;
  }
}

export type GuardResolver = {
  environment: ApiEnvironment;
  guard: GuardOptions;
};

export function privateFilesGuard(
  environment = readApiEnvironment(),
): GuardResolver {
  return {
    environment,
    guard: {
      mode: effectiveStorageGuardMode(environment),
      dataRoot: environment.AEGIS_DATA_ROOT,
    },
  };
}

/**
 * Resolve (and, only in the labelled local exception, create) the private file
 * root. In verify mode an absent or unprovisioned directory is a refusal.
 */
export function privateFilesRoot(resolver = privateFilesGuard()) {
  const { environment, guard } = resolver;
  if (guard.mode === 'verify') {
    try {
      return dataDirectory(guard, privateFilesSubdirectory);
    } catch (error) {
      if (error instanceof StorageGuardError)
        throw new PrivateFileStoreError('root-unavailable');
      throw error;
    }
  }
  const configured = environment.AEGIS_PRIVATE_FILES_DIR;
  if (!configured) throw new PrivateFileStoreError('root-unavailable');
  try {
    mkdirSync(configured, { recursive: true, mode: 0o700 });
    const stats = lstatSync(configured);
    // A symlinked root would let an operator redirect private bytes outside the
    // reviewed location, so it is refused rather than followed.
    if (!stats.isDirectory() || stats.isSymbolicLink())
      throw new PrivateFileStoreError('root-unavailable');
    return configured;
  } catch (error) {
    if (error instanceof PrivateFileStoreError) throw error;
    throw new PrivateFileStoreError('root-unavailable');
  }
}

export function newStorageKey() {
  return randomBytes(24).toString('hex');
}

export function isValidStorageKey(key: string) {
  return storageKeyPattern.test(key);
}

export function sha256Hex(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Read the OS errno from a thrown value without `instanceof Error`: the fs
 * module and the test runner can hold different `Error` constructors, and a
 * realm mismatch must not turn a clean `ENOENT` into an opaque failure.
 */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function digestsEqual(left: string, right: string) {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export type StoredUpload = {
  storageKey: string;
  byteSize: number;
  contentSha256: string;
};

/**
 * One exclusive, bounded write of exactly the bytes that were received.
 *
 * The file is created with `O_CREAT | O_EXCL | O_NOFOLLOW`, a 0600 mode and a
 * crypto-random key, so an existing file or symlink is never overwritten,
 * followed or truncated. Bytes are fsynced before `finalize` re-reads the file
 * from disk and hashes it again, which is what makes the recorded digest a
 * statement about durable storage rather than about a memory buffer.
 */
export class UploadSink {
  private readonly digest = createHash('sha256');
  private written = 0;
  private handle: number | undefined;
  private closed = false;
  readonly storageKey: string;

  constructor(
    private readonly root: string,
    storageKey = newStorageKey(),
    private readonly limit = maxPdfBytes,
  ) {
    if (!isValidStorageKey(storageKey))
      throw new PrivateFileStoreError('key-invalid');
    this.storageKey = storageKey;
    try {
      this.handle = openSync(
        join(root, storageKey),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      throw new PrivateFileStoreError(
        errorCode(error) === 'EEXIST' ? 'key-exists' : 'write-failed',
      );
    }
  }

  get byteSize() {
    return this.written;
  }

  write(chunk: Uint8Array) {
    if (this.closed || this.handle === undefined)
      throw new PrivateFileStoreError('write-failed');
    if (this.written + chunk.byteLength > this.limit)
      throw new PrivateFileStoreError('write-failed');
    this.digest.update(chunk);
    let offset = 0;
    while (offset < chunk.byteLength) {
      offset += writeSync(
        this.handle,
        chunk,
        offset,
        chunk.byteLength - offset,
      );
    }
    this.written += chunk.byteLength;
  }

  /** Durable, verified completion. Returns the digest of the bytes on disk. */
  finalize(): StoredUpload {
    if (this.closed || this.handle === undefined)
      throw new PrivateFileStoreError('write-failed');
    const streamed = this.digest.digest('hex');
    try {
      fsyncSync(this.handle);
      const stats = fstatSync(this.handle);
      if (!stats.isFile()) throw new PrivateFileStoreError('not-regular-file');
      if (stats.size !== this.written)
        throw new PrivateFileStoreError('size-mismatch');
      closeSync(this.handle);
      this.closed = true;
      this.handle = undefined;
    } catch (error) {
      this.discard();
      if (error instanceof PrivateFileStoreError) throw error;
      throw new PrivateFileStoreError('write-failed');
    }
    // Re-hash the stored artifact, not the received buffer. A short write, a
    // concurrent replacement or a symlink swap surfaces here as a refusal.
    const stored = this.readStored(this.storageKey);
    if (!digestsEqual(streamed, stored.contentSha256))
      throw new PrivateFileStoreError('digest-mismatch');
    return {
      storageKey: this.storageKey,
      byteSize: stored.byteSize,
      contentSha256: stored.contentSha256,
    };
  }

  /** Abandon a partial upload: close and unlink the partial artifact. */
  discard() {
    if (this.handle !== undefined) {
      try {
        closeSync(this.handle);
      } catch {
        // A failed close only matters if the unlink below also fails.
      }
      this.handle = undefined;
    }
    this.closed = true;
    try {
      unlinkSync(join(this.root, this.storageKey));
    } catch {
      // The artifact may never have been created; nothing else to clean.
    }
  }

  private readStored(key: string): { byteSize: number; contentSha256: string } {
    const descriptor = safeReadDescriptor(this.root, key);
    try {
      const stats = fstatSync(descriptor);
      if (!stats.isFile()) throw new PrivateFileStoreError('not-regular-file');
      if (stats.size > this.limit)
        throw new PrivateFileStoreError('size-mismatch');
      const digest = createHash('sha256');
      const buffer = Buffer.alloc(65536);
      let total = 0;
      for (;;) {
        const bytes = readSyncInto(descriptor, buffer);
        if (bytes <= 0) break;
        total += bytes;
        digest.update(buffer.subarray(0, bytes));
      }
      return { byteSize: total, contentSha256: digest.digest('hex') };
    } finally {
      closeSync(descriptor);
    }
  }
}

function safeReadDescriptor(root: string, key: string) {
  if (!isValidStorageKey(key)) throw new PrivateFileStoreError('key-invalid');
  let descriptor: number;
  try {
    descriptor = openSync(
      join(root, key),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ELOOP')
      throw new PrivateFileStoreError(
        code === 'ELOOP' ? 'not-regular-file' : 'missing',
      );
    throw new PrivateFileStoreError('missing');
  }
  return descriptor;
}

function readSyncInto(descriptor: number, buffer: Buffer) {
  return readSync(descriptor, buffer, 0, buffer.byteLength, null);
}

/**
 * The read path used by the scanner and by authorized downloads. It returns
 * bytes only when the artifact is still a regular (non-symlink) file of the
 * expected size and digest; any mismatch is a refusal, never a partial read.
 */
export function readStoredPrivateFile(
  root: string,
  input: {
    storageKey: string;
    byteSize: number;
    contentSha256: string;
  },
): Buffer {
  if (!isValidStorageKey(input.storageKey))
    throw new PrivateFileStoreError('key-invalid');
  const path = join(root, input.storageKey);
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    throw new PrivateFileStoreError('missing');
  }
  if (!stats.isFile() || stats.isSymbolicLink())
    throw new PrivateFileStoreError('not-regular-file');
  if (stats.size !== input.byteSize)
    throw new PrivateFileStoreError('size-mismatch');
  if (stats.size > maxPdfBytes)
    throw new PrivateFileStoreError('size-mismatch');
  const descriptor = safeReadDescriptor(root, input.storageKey);
  try {
    const buffer = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const bytes = readSyncInto(descriptor, buffer.subarray(offset));
      if (bytes <= 0) throw new PrivateFileStoreError('size-mismatch');
      offset += bytes;
    }
    const digest = sha256Hex(buffer);
    if (!digestsEqual(digest, input.contentSha256))
      throw new PrivateFileStoreError('digest-mismatch');
    return buffer;
  } finally {
    closeSync(descriptor);
  }
}

export function removeStoredPrivateFile(root: string, storageKey: string) {
  if (!isValidStorageKey(storageKey))
    throw new PrivateFileStoreError('key-invalid');
  try {
    const stats = lstatSync(join(root, storageKey));
    if (!stats.isFile() || stats.isSymbolicLink())
      throw new PrivateFileStoreError('not-regular-file');
    unlinkSync(join(root, storageKey));
  } catch (error) {
    if (error instanceof PrivateFileStoreError) throw error;
    // Erasing an already-absent artifact is the desired end state; a cleanup
    // sweep must be idempotent rather than fail on the second pass.
    if (errorCode(error) === 'ENOENT') return;
    throw new PrivateFileStoreError('missing');
  }
}

/** Bounded enumeration used only by the orphan sweep. Never exposed over HTTP. */
export function listStoredKeys(root: string, limit = 200) {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
    .slice(0, limit)
    .map((entry) => entry.name)
    .filter((name) => isValidStorageKey(name));
}

/**
 * Bounded enumeration of artifacts that are old enough to be judged orphans.
 *
 * The age filter is the whole point: an upload exists on disk *before* its
 * receipt commits, so a sweep that trusted "no receipt" alone could erase a
 * legitimate in-flight upload. Anything younger than the grace window is
 * reported as in-flight and left alone.
 */
export function staleStoredKeys(
  root: string,
  olderThanMs: number,
  limit = 200,
  now = Date.now(),
) {
  const stale: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (stale.length >= limit) break;
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!isValidStorageKey(entry.name)) continue;
    let modified: number;
    try {
      modified = lstatSync(join(root, entry.name)).mtimeMs;
    } catch {
      continue;
    }
    if (now - modified < olderThanMs) continue;
    stale.push(entry.name);
  }
  return stale;
}
