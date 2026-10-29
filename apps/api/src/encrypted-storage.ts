import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';

/**
 * The application-data mount is the only place PostgreSQL data and private
 * files may live. Nothing in this module creates a data directory: provisioning
 * creates and mounts the volume, and the application refuses to start, or to
 * resolve a write path, when the mount is absent, unmounted or not the intended
 * LUKS2 filesystem. A plaintext fallback directory is never created.
 */

export type StorageGuardMode = 'verify' | 'local-plaintext-exception';

export type StorageMount = {
  mountPoint: string;
  filesystem: string;
  source: string;
  device: string;
};

export type StorageObservation = {
  configuredPath: string;
  realPath: string | null;
  mount: StorageMount | null;
  mountPointMatches: boolean;
  dmUuid: string | null;
};

export type StorageRefusal =
  | 'unsupported-platform'
  | 'data-root-not-configured'
  | 'absent'
  | 'symlinked-root'
  | 'not-a-mount-point'
  | 'unexpected-filesystem'
  | 'not-device-mapper'
  | 'not-luks2'
  | 'invalid-subdirectory'
  | 'not-provisioned';

export type StorageAssessment =
  | { ok: true; device: string; filesystem: string }
  | { ok: true; exception: true }
  | { ok: false; reason: StorageRefusal };

const supportedFilesystems = new Set(['ext4', 'xfs']);
const luks2Prefix = 'CRYPT-LUKS2-';
const subdirectoryPattern = /^[a-z][a-z0-9-]{0,62}$/;

export class StorageGuardError extends Error {
  readonly reason: StorageRefusal;
  readonly status = 503;
  constructor(reason: StorageRefusal) {
    super(`Encrypted data storage refused: ${reason}`);
    this.name = 'StorageGuardError';
    this.reason = reason;
  }
}

export type GuardContext = {
  mode: StorageGuardMode;
  platform?: NodeJS.Platform;
};

/**
 * Pure decision function: given what the kernel reports, decide whether the
 * data root really is the intended encrypted mount.
 */
export function assessEncryptedDataRoot(
  observation: StorageObservation,
  { mode, platform = process.platform }: GuardContext,
): StorageAssessment {
  if (mode === 'local-plaintext-exception')
    return { ok: true, exception: true };
  if (platform !== 'linux')
    return { ok: false, reason: 'unsupported-platform' };
  if (!observation.configuredPath || !isAbsolute(observation.configuredPath))
    return { ok: false, reason: 'data-root-not-configured' };
  if (!observation.realPath) return { ok: false, reason: 'absent' };
  if (normalize(observation.realPath) !== normalize(observation.configuredPath))
    return { ok: false, reason: 'symlinked-root' };
  if (!observation.mount) return { ok: false, reason: 'absent' };
  if (!observation.mountPointMatches)
    return { ok: false, reason: 'not-a-mount-point' };
  if (!supportedFilesystems.has(observation.mount.filesystem))
    return { ok: false, reason: 'unexpected-filesystem' };
  if (!observation.dmUuid) return { ok: false, reason: 'not-device-mapper' };
  if (!observation.dmUuid.startsWith(luks2Prefix))
    return { ok: false, reason: 'not-luks2' };
  return {
    ok: true,
    device: observation.mount.device,
    filesystem: observation.mount.filesystem,
  };
}

export type ObservationOptions = {
  platform?: NodeJS.Platform;
  readMountinfo?: () => string;
  readDmUuid?: (device: string) => string | null;
  canonicalPath?: (path: string) => string;
};

function decodeMountPoint(value: string) {
  return value.replace(/\\(040|011|012|134)/g, (_match, code: string) => {
    switch (code) {
      case '040':
        return ' ';
      case '011':
        return '\t';
      case '012':
        return '\n';
      default:
        return '\\';
    }
  });
}

function parseMountinfo(text: string): StorageMount[] {
  const mounts: StorageMount[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (separator < 6 || fields.length < separator + 3) continue;
    const [device, mountPoint] = [fields[2], fields[4]];
    if (!device || !mountPoint) continue;
    const filesystem = fields[separator + 1];
    const source = fields[separator + 2];
    if (!filesystem || !source) continue;
    mounts.push({
      mountPoint: decodeMountPoint(mountPoint),
      filesystem,
      source,
      device,
    });
  }
  return mounts;
}

function covers(mountPoint: string, path: string) {
  if (mountPoint === path) return true;
  const prefix = mountPoint.endsWith(sep) ? mountPoint : `${mountPoint}${sep}`;
  return path.startsWith(prefix);
}

export function observeEncryptedDataRoot(
  configuredPath: string,
  {
    platform = process.platform,
    readMountinfo = () => readFileSync('/proc/self/mountinfo', 'utf8'),
    readDmUuid = (device: string) => {
      try {
        return readFileSync(`/sys/dev/block/${device}/dm/uuid`, 'utf8').trim();
      } catch {
        return null;
      }
    },
    canonicalPath = (path: string) => realpathSync(path),
  }: ObservationOptions = {},
): StorageObservation {
  const absent: StorageObservation = {
    configuredPath,
    realPath: null,
    mount: null,
    mountPointMatches: false,
    dmUuid: null,
  };
  if (platform !== 'linux') return absent;

  let realPath: string | null = null;
  try {
    realPath = canonicalPath(configuredPath);
  } catch {
    realPath = null;
  }
  if (!realPath) return absent;

  const covering = parseMountinfo(readMountinfo())
    .filter((mount) => covers(mount.mountPoint, realPath!))
    .sort((left, right) => right.mountPoint.length - left.mountPoint.length)[0];
  if (!covering) return { ...absent, realPath };

  const normalizedPath = configuredPath.endsWith(sep)
    ? configuredPath.slice(0, -1)
    : configuredPath;
  return {
    configuredPath,
    realPath,
    mount: covering,
    mountPointMatches: covering.mountPoint === normalizedPath,
    dmUuid: readDmUuid(covering.device),
  };
}

export type GuardOptions = GuardContext & {
  observation?: StorageObservation;
  dataRoot?: string;
  observe?: () => StorageObservation;
};

function observe(options: GuardOptions): StorageObservation {
  if (options.observation) return options.observation;
  if (options.observe) return options.observe();
  return observeEncryptedDataRoot(options.dataRoot ?? '', {
    platform: options.platform,
  });
}

/**
 * Startup assertion. Throws instead of degrading so a mis-mounted or absent
 * volume can never be papered over with an ordinary directory.
 */
export function assertEncryptedDataRoot(options: GuardOptions) {
  const assessment = assessEncryptedDataRoot(observe(options), {
    mode: options.mode,
    platform: options.platform,
  });
  if (!assessment.ok) throw new StorageGuardError(assessment.reason);
  return assessment;
}

/**
 * Resolve one approved subdirectory of the verified data root. The directory
 * must already exist (provisioning creates it) and must still sit on the
 * verified mount: a volume that goes away between writes is refused, not
 * silently re-created.
 */
export function dataDirectory(options: GuardOptions, name: string) {
  if (!subdirectoryPattern.test(name))
    throw new StorageGuardError('invalid-subdirectory');
  const assessment = assertEncryptedDataRoot(options);
  if (!('device' in assessment)) throw new StorageGuardError('not-provisioned');
  const target = join(
    options.dataRoot ?? observe(options).configuredPath,
    name,
  );
  let stats;
  try {
    stats = statSync(target);
  } catch {
    throw new StorageGuardError('not-provisioned');
  }
  if (!stats.isDirectory()) throw new StorageGuardError('not-provisioned');
  return target;
}
