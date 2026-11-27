import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  awaitFreshSignatures,
  clamdCommand,
  parseClamdVersion,
} from './clamd-probe.mjs';

test('parses the daemon build stamp as UTC and computes its age', () => {
  const now = new Date('2026-10-30T12:00:00Z');
  const parsed = parseClamdVersion(
    'ClamAV 1.5.4/28168/Thu Oct 29 06:24:16 2026\0',
    now,
  );
  assert.equal(parsed.engine, 'ClamAV 1.5.4');
  assert.equal(parsed.signatureVersion, '28168');
  // 30 Oct 12:00Z minus 29 Oct 06:24Z is 29h36m. Parsing the stamp as local
  // time would shift this by the host zone and could mask a stale database.
  assert.ok(Math.abs(parsed.ageHours - 29.6) < 0.1);
  assert.equal(parsed.loadedAt.toISOString(), '2026-10-29T06:24:16.000Z');
  assert.equal(parseClamdVersion('stream: OK', now), null);
  assert.equal(parseClamdVersion('ClamAV 1.5.4/28168\0', now), null);
  assert.equal(parseClamdVersion('ClamAV 1.5.4/28168/not-a-date\0', now), null);
});

test('refuses a stale database it cannot refresh instead of testing a stale engine', async () => {
  // A synthetic daemon: it always reports a two-year-old build, and RELOAD is
  // accepted but changes nothing. The helper must give up with a message that
  // names the real cause rather than let the suite run against stale signatures.
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const command = chunk.toString('utf8').replace(/\0+$/, '');
      socket.write(
        command === 'zRELOAD'
          ? 'RELOADING\0'
          : 'ClamAV 1.5.4/1/Mon Jan 01 00:00:00 2024\0',
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      awaitFreshSignatures({
        port,
        maxSignatureAgeHours: 48,
        attempts: 2,
        delayMs: 10,
      }),
      /older than 48h and could not be refreshed/,
    );
    const reply = await clamdCommand({ port, command: 'zVERSION' });
    assert.match(reply, /^ClamAV 1\.5\.4\/1\//);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('retries the handshake while the daemon is still starting, then accepts a fresh database', async () => {
  // A daemon that is up but not yet listening: the port refuses connections for
  // the first attempts. That is a startup delay, not a signature problem, and it
  // must not be reported as a stale database.
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const stamp = new Date(Date.now() - 60 * 60 * 1000)
    .toUTCString()
    .replace('GMT', '')
    .trim();
  const later = net.createServer((socket) => {
    socket.on('data', () => socket.write(`ClamAV 1.5.4/28194/${stamp}\0`));
  });
  const started = setTimeout(
    () => later.listen(port, '127.0.0.1'),
    150,
  );
  try {
    const version = await awaitFreshSignatures({
      port,
      maxSignatureAgeHours: 48,
      attempts: 1,
      delayMs: 20,
      readyAttempts: 20,
    });
    assert.equal(version.signatureVersion, '28194');
  } finally {
    clearTimeout(started);
    await new Promise((resolve) => later.close(resolve));
  }
});

test('names an unreachable daemon instead of blaming the signature age', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  await assert.rejects(
    awaitFreshSignatures({
      port,
      maxSignatureAgeHours: 48,
      readyAttempts: 3,
      delayMs: 5,
    }),
    /did not answer zVERSION/,
  );
});

test('reports the stale build the daemon actually loaded', async () => {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const command = chunk.toString('utf8').replace(/\0+$/, '');
      socket.write(
        command === 'zRELOAD'
          ? 'RELOADING\0'
          : 'ClamAV 1.5.4/28194/Wed Nov 25 06:26:59 2026\0',
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      awaitFreshSignatures({
        port,
        maxSignatureAgeHours: 48,
        attempts: 1,
        delayMs: 5,
        readyAttempts: 1,
      }),
      /daemon reports 28194, built 2026-11-25T06:26:59\.000Z/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('accepts a fresh database without forcing a reload', async () => {
  const stamp = new Date(Date.now() - 60 * 60 * 1000)
    .toUTCString()
    .replace('GMT', '')
    .trim();
  const commands = [];
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      commands.push(chunk.toString('utf8').replace(/\0+$/, ''));
      socket.write(`ClamAV 1.5.4/28168/${stamp}\0`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const version = await awaitFreshSignatures({
      port,
      maxSignatureAgeHours: 48,
    });
    assert.equal(version.signatureVersion, '28168');
    assert.deepEqual(commands, ['zVERSION']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
