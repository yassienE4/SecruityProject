import {
  ClamAvScanner,
  parseScanReply,
  parseVersionReply,
  scannerFromEnvironment,
  withDeadline,
  type ScannerConfiguration,
} from '../../src/private-file-scanner';

const configuration: ScannerConfiguration = {
  host: '127.0.0.1',
  port: 3310,
  maxSignatureAgeHours: 48,
  timeoutMs: 1000,
};

describe('ClamAV reply parsing and fail-closed decisions', () => {
  const now = new Date('2026-10-30T12:00:00Z');

  beforeEach(() => {
    // Pin signature age, but exercise deadlines with real timers and elapsed time.
    jest.useFakeTimers({
      now,
      doNotFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
  });
  afterEach(() => jest.useRealTimers());

  it('parses the version/signature reply and its build age', () => {
    const parsed = parseVersionReply(
      'ClamAV 1.5.4/28168/Thu Oct 29 06:24:12 2026\0',
      now,
    );
    expect(parsed?.engine).toBe('ClamAV 1.5.4');
    expect(parsed?.signatureVersion).toBe('28168');
    // The daemon stamp is UTC: 30 Oct 12:00Z minus 29 Oct 06:24Z = 29h36m.
    // Parsing it as host-local time would shift this by the host's zone.
    expect(parsed?.ageHours).toBeCloseTo(29.6, 1);
    expect(parseVersionReply('garbage', now)).toBeNull();
    expect(parseVersionReply('ClamAV 1.5.4/28168\0', now)).toBeNull();
    expect(
      parseVersionReply('ClamAV 1.5.4/28168/not-a-date\0', now),
    ).toBeNull();
  });

  it('accepts only the two documented INSTREAM replies', () => {
    expect(parseScanReply('stream: OK\0')).toEqual({ kind: 'clean' });
    expect(parseScanReply('stream: Eicar-Signature FOUND\0')).toEqual({
      kind: 'infected',
      signature: 'Eicar-Signature',
    });
    expect(parseScanReply('stream: OK FOUND\0')).toEqual({
      kind: 'infected',
      signature: 'OK',
    });
    for (const reply of [
      'ERROR',
      'stream: size limit exceeded',
      '',
      'stream:INSTREAM size limit exceeded. ERROR',
    ])
      expect(parseScanReply(reply)).toEqual({ kind: 'unrecognised' });
  });

  function scannerWith(
    version: () => Promise<string>,
    scan: () => Promise<string>,
  ) {
    return new ClamAvScanner(configuration, {
      version,
      createScanner: () => ({ scanBuffer: scan }),
    });
  }

  const fresh = 'ClamAV 1.5.4/28168/Thu Oct 29 06:24:12 2026\0';

  it('reports an unreachable daemon as unavailable, never clean', async () => {
    const scanner = scannerWith(
      () => Promise.reject(new Error('ECONNREFUSED')),
      () => Promise.reject(new Error('ECONNREFUSED')),
    );
    expect(await scanner.scan(Buffer.from('%PDF-1.7\n%%EOF\n'))).toEqual({
      kind: 'unavailable',
      reason: 'scanner-unavailable',
    });
  });

  it('fails closed on a stale signature database before any scan', async () => {
    let scanned = false;
    const scanner = scannerWith(
      () => Promise.resolve('ClamAV 1.5.4/1/Mon Jan 1 00:00:00 2024\0'),
      () => {
        scanned = true;
        return Promise.resolve('stream: OK\0');
      },
    );
    expect(await scanner.scan(Buffer.from('x'))).toEqual({
      kind: 'unavailable',
      reason: 'stale-signatures',
    });
    expect(scanned).toBe(false);
  });

  it('fails closed on a future-dated database instead of trusting it', async () => {
    const scanner = scannerWith(
      () => Promise.resolve('ClamAV 1.5.4/999/Fri Jan 1 00:00:00 2100\0'),
      () => Promise.resolve('stream: OK\0'),
    );
    expect(await scanner.scan(Buffer.from('x'))).toEqual({
      kind: 'unavailable',
      reason: 'scan-error',
    });
  });

  it('fails closed on an unrecognised scan reply', async () => {
    const scanner = scannerWith(
      () => Promise.resolve(fresh),
      () => Promise.resolve('stream: something odd\0'),
    );
    expect(await scanner.scan(Buffer.from('x'))).toEqual({
      kind: 'unavailable',
      reason: 'scan-error',
    });
  });

  it('times out a hung daemon within the configured deadline', async () => {
    const scanner = scannerWith(
      () => Promise.resolve(fresh),
      () => new Promise<string>(() => undefined),
    );
    const started = performance.now();
    expect(await scanner.scan(Buffer.from('x'))).toEqual({
      kind: 'unavailable',
      reason: 'scan-timeout',
    });
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('reports clean and infected verdicts with the engine identity', async () => {
    const clean = scannerWith(
      () => Promise.resolve(fresh),
      () => Promise.resolve('stream: OK\0'),
    );
    expect(await clean.scan(Buffer.from('x'))).toEqual({
      kind: 'clean',
      engine: 'ClamAV 1.5.4',
      signatureVersion: '28168',
    });
    const infected = scannerWith(
      () => Promise.resolve(fresh),
      () => Promise.resolve('stream: Eicar-Test-Signature FOUND\0'),
    );
    expect(await infected.scan(Buffer.from('x'))).toMatchObject({
      kind: 'infected',
      signature: 'Eicar-Test-Signature',
      engine: 'ClamAV 1.5.4',
    });
  });

  it('is unconfigured without an explicit loopback host and port', () => {
    expect(scannerFromEnvironment({})).toBeNull();
    expect(
      scannerFromEnvironment({ AEGIS_CLAMD_HOST: '127.0.0.1' }),
    ).toBeNull();
    expect(scannerFromEnvironment({ AEGIS_CLAMD_PORT: 3310 })).toBeNull();
    expect(
      scannerFromEnvironment({
        AEGIS_CLAMD_HOST: '127.0.0.1',
        AEGIS_CLAMD_PORT: 3310,
      }),
    ).toBeInstanceOf(ClamAvScanner);
  });

  it('bounds a promise that ignores its own timeout', async () => {
    await expect(
      withDeadline(
        new Promise(() => undefined),
        50,
        () => new Error('deadline'),
      ),
    ).rejects.toThrow('deadline');
  });
});
