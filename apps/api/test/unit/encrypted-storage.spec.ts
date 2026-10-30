import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertEncryptedDataRoot,
  assessEncryptedDataRoot,
  dataDirectory,
  observeEncryptedDataRoot,
  StorageGuardError,
  type StorageObservation,
} from '../../src/encrypted-storage';
import {
  environmentSchema,
  storageGuardOptions,
  effectiveStorageGuardMode,
} from '../../src/environment';

const luks2Uuid = 'CRYPT-LUKS2-0123456789abcdef0123456789abcdef-aegis_data';

const mountedAt = (path: string, filesystem = 'ext4') => ({
  mountPoint: path,
  filesystem,
  source: '/dev/mapper/aegis_data',
  device: '253:0',
});

function observation(
  overrides: Partial<StorageObservation> = {},
): StorageObservation {
  return {
    configuredPath: '/srv/aegis-data',
    realPath: '/srv/aegis-data',
    mount: mountedAt('/srv/aegis-data'),
    mountPointMatches: true,
    dmUuid: luks2Uuid,
    ...overrides,
  };
}

const linux = { mode: 'verify' as const, platform: 'linux' as const };

describe('fail-closed encrypted data root', () => {
  it('accepts a LUKS2 dm-crypt mount at exactly the configured path', () => {
    expect(assessEncryptedDataRoot(observation(), linux)).toEqual({
      ok: true,
      device: '253:0',
      filesystem: 'ext4',
    });
  });

  it.each(['ext4', 'xfs'])(
    'accepts the supported %s filesystem',
    (filesystem) => {
      expect(
        assessEncryptedDataRoot(
          observation({ mount: mountedAt('/srv/aegis-data', filesystem) }),
          linux,
        ).ok,
      ).toBe(true);
    },
  );

  const refusals: Array<[string, Partial<StorageObservation>, string]> = [
    [
      'an absent data root',
      { realPath: null, mount: null, mountPointMatches: false },
      'absent',
    ],
    [
      'a directory that is not itself a mount point',
      { mountPointMatches: false },
      'not-a-mount-point',
    ],
    [
      'a mount below the configured path instead of on it',
      {
        mount: mountedAt('/srv/aegis-data/postgres'),
        mountPointMatches: false,
      },
      'not-a-mount-point',
    ],
    [
      'a tmpfs holding data in plaintext memory',
      { mount: mountedAt('/srv/aegis-data', 'tmpfs'), dmUuid: null },
      'unexpected-filesystem',
    ],
    [
      'a loop-backed ext4 filesystem with no device-mapper layer',
      {
        mount: {
          mountPoint: '/srv/aegis-data',
          filesystem: 'ext4',
          source: '/dev/loop4',
          device: '7:4',
        },
        dmUuid: null,
      },
      'not-device-mapper',
    ],
    [
      'a dm-crypt plain mapping rather than LUKS2',
      { dmUuid: 'CRYPT-PLAIN-aegis_data' },
      'not-luks2',
    ],
    [
      'a dm-crypt LUKS1 volume',
      { dmUuid: 'CRYPT-LUKS1-0123456789abcdef0123456789abcdef-aegis_data' },
      'not-luks2',
    ],
    [
      'a configured path that resolves somewhere else',
      { realPath: '/mnt/elsewhere' },
      'symlinked-root',
    ],
  ];

  it.each(refusals)('refuses %s', (_label, overrides, reason) => {
    const assessment = assessEncryptedDataRoot(observation(overrides), linux);
    expect(assessment).toMatchObject({ ok: false, reason });
  });

  it('refuses to verify where Linux mount metadata is unavailable', () => {
    expect(
      assessEncryptedDataRoot(observation(), {
        mode: 'verify',
        platform: 'darwin',
      }),
    ).toMatchObject({ ok: false, reason: 'unsupported-platform' });
  });

  it('refuses a verify request with no configured data root', () => {
    expect(
      assessEncryptedDataRoot(observation({ configuredPath: '' }), linux),
    ).toMatchObject({ ok: false, reason: 'data-root-not-configured' });
  });

  it('marks the explicit synthetic-local exception as unverified', () => {
    expect(
      assessEncryptedDataRoot(
        observation({ realPath: null, mount: null, mountPointMatches: false }),
        { mode: 'local-plaintext-exception', platform: 'linux' },
      ),
    ).toEqual({ ok: true, exception: true });
  });

  it('throws a coded refusal that does not echo mount internals', () => {
    let failure: unknown;
    try {
      assertEncryptedDataRoot({
        ...linux,
        observation: observation({ dmUuid: null }),
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(StorageGuardError);
    expect((failure as StorageGuardError).reason).toBe('not-device-mapper');
    expect((failure as StorageGuardError).status).toBe(503);
    expect(Object.keys(failure as object)).toEqual(
      expect.arrayContaining(['reason', 'status']),
    );
    expect((failure as Error).message).not.toContain('/dev/mapper');
  });

  it('never creates a fallback directory when the mount is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'aegis-storage-absent-'));
    const dataRoot = join(root, 'aegis-data');
    try {
      mkdirSync(dataRoot);
      const options = {
        ...linux,
        dataRoot,
        observe: () =>
          observation({
            configuredPath: dataRoot,
            realPath: dataRoot,
            mount: null,
            mountPointMatches: false,
            dmUuid: null,
          }),
      };
      expect(() => dataDirectory(options, 'private-files')).toThrow(
        StorageGuardError,
      );
      expect(existsSync(join(dataRoot, 'private-files'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never creates an approved subdirectory that provisioning has not made', () => {
    const root = mkdtempSync(join(tmpdir(), 'aegis-storage-provision-'));
    try {
      const options = {
        ...linux,
        dataRoot: root,
        observe: () =>
          observation({
            configuredPath: root,
            realPath: root,
            mount: mountedAt(root),
          }),
      };
      expect(() => dataDirectory(options, 'postgres')).toThrow(
        StorageGuardError,
      );
      expect(existsSync(join(root, 'postgres'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves only existing, strictly named subdirectories of a verified root', () => {
    const root = mkdtempSync(join(tmpdir(), 'aegis-storage-approved-'));
    try {
      mkdirSync(join(root, 'private-files'));
      const options = {
        ...linux,
        dataRoot: root,
        observe: () =>
          observation({
            configuredPath: root,
            realPath: root,
            mount: mountedAt(root),
          }),
      };
      expect(dataDirectory(options, 'private-files')).toBe(
        join(root, 'private-files'),
      );
      for (const name of ['../escape', 'Private', '/abs', '', 'a/b']) {
        expect(() => dataDirectory(options, name)).toThrow(StorageGuardError);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses again when a verified mount disappears between writes', () => {
    const root = mkdtempSync(join(tmpdir(), 'aegis-storage-lost-'));
    try {
      mkdirSync(join(root, 'private-files'));
      let mounted = true;
      const options = {
        ...linux,
        dataRoot: root,
        observe: () =>
          observation(
            mounted
              ? { configuredPath: root, realPath: root, mount: mountedAt(root) }
              : {
                  configuredPath: root,
                  realPath: root,
                  mount: null,
                  mountPointMatches: false,
                  dmUuid: null,
                },
          ),
      };
      expect(dataDirectory(options, 'private-files')).toBe(
        join(root, 'private-files'),
      );
      mounted = false;
      expect(() => dataDirectory(options, 'private-files')).toThrow(
        StorageGuardError,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('mount table observation', () => {
  it('refuses when the configured path does not exist', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-storage-observe-'));
    try {
      const observed = observeEncryptedDataRoot(join(directory, 'missing'), {
        platform: 'linux',
        readMountinfo: () => '',
        readDmUuid: () => null,
      });
      expect(observed.realPath).toBeNull();
      expect(observed.mount).toBeNull();
      expect(assessEncryptedDataRoot(observed, linux)).toMatchObject({
        ok: false,
        reason: 'absent',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('selects the deepest covering mount and reports a partial match', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-storage-table-'));
    const mounted = join(directory, 'aegis-data');
    const nested = join(mounted, 'postgres');
    try {
      mkdirSync(nested, { recursive: true });
      const mountinfo = [
        '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
        `33 22 253:0 / ${mounted} rw,relatime shared:2 - ext4 /dev/mapper/aegis_data rw`,
      ].join('\n');
      const options = {
        platform: 'linux' as const,
        readMountinfo: () => mountinfo,
        readDmUuid: (device: string) => (device === '253:0' ? luks2Uuid : null),
        canonicalPath: (path: string) => path,
      };
      expect(observeEncryptedDataRoot(mounted, options)).toMatchObject({
        mount: { device: '253:0', source: '/dev/mapper/aegis_data' },
        mountPointMatches: true,
        dmUuid: luks2Uuid,
      });
      expect(
        assessEncryptedDataRoot(
          observeEncryptedDataRoot(mounted, options),
          linux,
        ).ok,
      ).toBe(true);
      const partial = observeEncryptedDataRoot(nested, options);
      expect(partial.mountPointMatches).toBe(false);
      expect(assessEncryptedDataRoot(partial, linux)).toMatchObject({
        ok: false,
        reason: 'not-a-mount-point',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('decodes escaped mount points and ignores unrelated entries', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-storage-escape-'));
    try {
      const mountinfo = [
        `40 1 253:1 / ${directory.replaceAll(' ', '\\040')} rw - ext4 /dev/mapper/other rw`,
      ].join('\n');
      const observed = observeEncryptedDataRoot(directory, {
        platform: 'linux',
        readMountinfo: () => mountinfo,
        readDmUuid: () => 'CRYPT-LUKS2-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-other',
        canonicalPath: (path) => path,
      });
      expect(observed.mountPointMatches).toBe(true);
      expect(observed.mount?.device).toBe('253:1');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a configured root that is a symbolic link', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-storage-link-'));
    const target = join(directory, 'target');
    const link = join(directory, 'link');
    try {
      mkdirSync(target);
      symlinkSync(target, link);
      const observed = observeEncryptedDataRoot(link, {
        platform: 'linux',
        readMountinfo: () => '',
        readDmUuid: () => null,
      });
      expect(assessEncryptedDataRoot(observed, linux)).toMatchObject({
        ok: false,
        reason: 'symlinked-root',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns an absent observation where Linux metadata is unavailable', () => {
    expect(
      observeEncryptedDataRoot('/srv/aegis-data', { platform: 'darwin' }),
    ).toMatchObject({ realPath: null, mount: null });
  });
});

describe('storage guard configuration', () => {
  const valid = {
    APP_MODE: 'local',
    NODE_ENV: 'development',
    API_PORT: '3001',
    APP_ORIGIN: 'http://127.0.0.1:3000',
    DATABASE_URL:
      'postgresql://synthetic:synthetic@127.0.0.1:55432/aegis_local',
    WORKER_DATABASE_URL:
      'postgresql://synthetic:synthetic@127.0.0.1:55432/aegis_local',
    MIGRATION_DATABASE_URL:
      'postgresql://synthetic:synthetic@127.0.0.1:55432/aegis_local',
    SESSION_SECRET: 'a'.repeat(96),
    TOTP_KEY: 'b'.repeat(64),
    MAIL_KEY: 'c'.repeat(64),
  };
  const disposable = {
    ...valid,
    NODE_ENV: 'test',
    AEGIS_DISPOSABLE_TEST_DATABASE: '1',
    AEGIS_PRIVATE_FILES_DIR: '/private/tmp/aegis-unit-private-files',
    DATABASE_URL: valid.DATABASE_URL.replace(':55432/', ':55433/'),
    WORKER_DATABASE_URL: valid.WORKER_DATABASE_URL.replace(
      ':55432/',
      ':55433/',
    ),
    MIGRATION_DATABASE_URL: valid.MIGRATION_DATABASE_URL.replace(
      ':55432/',
      ':55433/',
    ),
  };

  it('defaults to verify when nothing is configured', () => {
    expect(effectiveStorageGuardMode({})).toBe('verify');
  });

  it('requires an absolute data root when verifying', () => {
    expect(
      environmentSchema.safeParse({ ...valid, AEGIS_STORAGE_GUARD: 'verify' })
        .success,
    ).toBe(false);
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'verify',
        AEGIS_DATA_ROOT: 'relative/data',
      }).success,
    ).toBe(false);
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'verify',
        AEGIS_DATA_ROOT: '/srv/aegis-data',
      }).success,
    ).toBe(true);
  });

  it('rejects an unknown guard mode and treats local-only values strictly', () => {
    for (const AEGIS_STORAGE_GUARD of ['off', 'allow', 'legacy']) {
      expect(
        environmentSchema.safeParse({ ...valid, AEGIS_STORAGE_GUARD }).success,
      ).toBe(false);
    }
  });

  it('accepts the explicit exception only in local application mode', () => {
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
        AEGIS_PRIVATE_FILES_DIR: '/private/tmp/aegis-unit-private-files',
      }).success,
    ).toBe(true);
    // The labelled exception is never allowed to name its own directory
    // implicitly, so an absolute data root alone is not enough.
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
      }).success,
    ).toBe(false);
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
        AEGIS_PRIVATE_FILES_DIR: 'relative/private-files',
      }).success,
    ).toBe(false);
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
        AEGIS_PRIVATE_FILES_DIR: '/Users/synthetic/repo/private-files',
      }).success,
    ).toBe(false);
    for (const forbidden of [
      { APP_MODE: 'production' },
      { APP_MODE: 'staging' },
      { NODE_ENV: 'production' },
    ]) {
      expect(
        environmentSchema.safeParse({
          ...valid,
          ...forbidden,
          AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
          AEGIS_PRIVATE_FILES_DIR: '/private/tmp/aegis-unit-private-files',
        }).success,
      ).toBe(false);
    }
  });

  it('treats the disposable test marker as the documented synthetic exception', () => {
    expect(
      effectiveStorageGuardMode({
        NODE_ENV: 'test',
        AEGIS_DISPOSABLE_TEST_DATABASE: '1',
      }),
    ).toBe('local-plaintext-exception');
    const parsed = environmentSchema.safeParse(disposable);
    expect(parsed.success).toBe(true);
    expect(parsed.success && storageGuardOptions(parsed.data)).toMatchObject({
      mode: 'local-plaintext-exception',
    });
  });

  it('never lets either exception arm stand alone outside its own gate', () => {
    // The predicate is deliberately an OR: `.env` (local dev) sets only the
    // explicit guard flag and `.env.test` sets only the disposable marker, so
    // requiring both would break `pnpm dev` and force a throwaway-database
    // marker into a long-lived file. What must be pinned is that neither arm
    // escalates by itself when its own gate is absent.
    //
    // Arm 1: the disposable marker means "throwaway database" and is only
    // allowed in test mode. `NODE_ENV=development` is covered by the case
    // above; these are the remaining non-test modes, where the answer must be
    // the fail-closed `verify`.
    for (const NODE_ENV of ['production', 'staging', undefined]) {
      expect(
        effectiveStorageGuardMode({
          NODE_ENV,
          AEGIS_DISPOSABLE_TEST_DATABASE: '1',
        }),
      ).toBe('verify');
    }
    // Arm 2: with the marker absent, test mode alone must not grant the
    // exception - otherwise every test run would silently skip the guard.
    expect(effectiveStorageGuardMode({ NODE_ENV: 'test' })).toBe('verify');
    expect(
      effectiveStorageGuardMode({
        NODE_ENV: 'test',
        AEGIS_STORAGE_GUARD: 'verify',
      }),
    ).toBe('verify');
    // A marker value other than the literal 1 is not the marker, and no
    // unrecognised guard value is ever promoted to the exception.
    for (const marker of ['0', 'true', '', 'yes']) {
      expect(
        effectiveStorageGuardMode({
          NODE_ENV: 'test',
          AEGIS_DISPOSABLE_TEST_DATABASE: marker,
        }),
      ).toBe('verify');
    }
    // No unrecognised guard value is ever promoted to the exception on its own.
    for (const guard of ['', '1', 'true', 'allow', 'off'])
      expect(
        effectiveStorageGuardMode({
          AEGIS_STORAGE_GUARD: guard,
          NODE_ENV: 'test',
        }),
      ).toBe('verify');

    // Both legitimate arms still return the exception on their own, which is
    // the behaviour the OR exists for.
    expect(
      effectiveStorageGuardMode({
        AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
        NODE_ENV: 'development',
      }),
    ).toBe('local-plaintext-exception');
    expect(
      effectiveStorageGuardMode({
        NODE_ENV: 'test',
        AEGIS_DISPOSABLE_TEST_DATABASE: '1',
      }),
    ).toBe('local-plaintext-exception');
  });

  it('does not let a stray marker downgrade the guard outside test mode', () => {
    expect(
      effectiveStorageGuardMode({
        NODE_ENV: 'development',
        AEGIS_DISPOSABLE_TEST_DATABASE: '1',
      }),
    ).toBe('verify');
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_DISPOSABLE_TEST_DATABASE: '1',
      }).success,
    ).toBe(false);
  });

  it('requires an absolute keyring path outside the repository', () => {
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'verify',
        AEGIS_DATA_ROOT: '/srv/aegis-data',
        AEGIS_KEYRING_FILE: 'keys.json',
      }).success,
    ).toBe(false);
    expect(
      environmentSchema.safeParse({
        ...valid,
        AEGIS_STORAGE_GUARD: 'verify',
        AEGIS_DATA_ROOT: '/srv/aegis-data',
        AEGIS_KEYRING_FILE: '/run/aegis/keys/keyring.json',
      }).success,
    ).toBe(true);
  });

  it('never accepts the keyring inside a checkout-style relative path', () => {
    for (const AEGIS_KEYRING_FILE of [
      './keys.json',
      '../keys.json',
      '~/.keys',
    ]) {
      expect(
        environmentSchema.safeParse({
          ...valid,
          AEGIS_KEYRING_FILE,
        }).success,
      ).toBe(false);
    }
  });
});
