import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PrivateFileStoreError,
  UploadSink,
  digestsEqual,
  isValidStorageKey,
  listStoredKeys,
  newStorageKey,
  readStoredPrivateFile,
  removeStoredPrivateFile,
  sha256Hex,
} from '../../src/private-file-store';

describe('private file storage primitives', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aegis-private-store-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('creates an exclusive randomized artifact and verifies it after fsync', () => {
    const bytes = Buffer.from('%PDF-1.7\n%%EOF\n');
    const sink = new UploadSink(root);
    expect(sink.storageKey).toHaveLength(48);
    expect(sink.storageKey).toMatch(/^[a-f0-9]{48}$/);
    sink.write(bytes);
    const stored = sink.finalize();
    expect(stored).toEqual({
      storageKey: sink.storageKey,
      byteSize: bytes.byteLength,
      contentSha256: sha256Hex(bytes),
    });
    expect(listStoredKeys(root)).toEqual([sink.storageKey]);
  });

  it('never reuses a key and refuses to overwrite an existing artifact', () => {
    const keys = new Set(Array.from({ length: 200 }, () => newStorageKey()));
    expect(keys.size).toBe(200);
    const first = new UploadSink(root, 'a'.repeat(48));
    first.write(Buffer.from('first'));
    first.finalize();
    expect(() => new UploadSink(root, 'a'.repeat(48))).toThrow(
      PrivateFileStoreError,
    );
  });

  it('refuses a symlink where the artifact should be, even for a valid key', () => {
    const key = newStorageKey();
    const target = join(root, 'outside');
    writeFileSync(target, '%PDF-1.7\n%%EOF\n');
    symlinkSync(target, join(root, key));
    expect(() =>
      readStoredPrivateFile(root, {
        storageKey: key,
        byteSize: 14,
        contentSha256: sha256Hex(Buffer.from('%PDF-1.7\n%%EOF\n')),
      }),
    ).toThrow(PrivateFileStoreError);
    // An exclusive create on the symlinked name also refuses.
    expect(() => new UploadSink(root, key)).toThrow(PrivateFileStoreError);
  });

  it('enforces the byte limit inside the sink and discards partial bytes', () => {
    const sink = new UploadSink(root, newStorageKey(), 8);
    sink.write(Buffer.from('1234'));
    expect(() => sink.write(Buffer.from('56789'))).toThrow(
      PrivateFileStoreError,
    );
    sink.discard();
    expect(listStoredKeys(root)).toEqual([]);
  });

  it('detects an artifact altered after receipt', () => {
    const sink = new UploadSink(root);
    sink.write(Buffer.from('%PDF-1.7\noriginal\n%%EOF\n'));
    const stored = sink.finalize();
    writeFileSync(join(root, stored.storageKey), '%PDF-1.7\naltered!\n%%EOF\n');
    expect(() => readStoredPrivateFile(root, stored)).toThrow(
      PrivateFileStoreError,
    );
  });

  it('rejects malformed storage keys in every entry point', () => {
    expect(isValidStorageKey('../../etc/passwd')).toBe(false);
    expect(isValidStorageKey('A'.repeat(48))).toBe(false);
    expect(isValidStorageKey('a'.repeat(47))).toBe(false);
    for (const action of [
      () =>
        readStoredPrivateFile(root, {
          storageKey: '../escape',
          byteSize: 1,
          contentSha256: 'a'.repeat(64),
        }),
      () => removeStoredPrivateFile(root, '../escape'),
      () => new UploadSink(root, '../escape'),
    ]) {
      expect(action).toThrow(PrivateFileStoreError);
    }
  });

  it('removes an artifact idempotently and compares digests in constant time', () => {
    const sink = new UploadSink(root);
    sink.write(Buffer.from('x'));
    const stored = sink.finalize();
    removeStoredPrivateFile(root, stored.storageKey);
    removeStoredPrivateFile(root, stored.storageKey);
    expect(existsSync(join(root, stored.storageKey))).toBe(false);
    expect(digestsEqual('ab', 'ab')).toBe(true);
    expect(digestsEqual('ab', 'ac')).toBe(false);
    expect(digestsEqual('ab', 'abc')).toBe(false);
  });

  it('provisions nothing implicitly: a missing root is never created by the sink', () => {
    const missing = join(root, 'nested', 'private-files');
    expect(() => new UploadSink(missing)).toThrow(PrivateFileStoreError);
    expect(existsSync(missing)).toBe(false);
    mkdirSync(missing, { recursive: true });
    expect(readdirSync(missing)).toEqual([]);
  });
});
