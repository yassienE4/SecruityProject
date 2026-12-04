import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeRequests } from './capacity-report.mjs';

function point(name, cls, value, { phase = 'steady', status = 200 } = {}) {
  return {
    type: 'Point',
    metric: 'http_req_duration',
    data: {
      time: '2026-12-04T10:00:00Z',
      value,
      tags: {
        name,
        class: cls,
        phase,
        status: String(status),
        expected_response: String(status > 0 && status < 400),
      },
    },
  };
}

// 100 fast material reads (1..100 ms): nearest-rank p50 50, p95 95, p99 99.
const reads = Array.from({ length: 100 }, (_, i) =>
  point('GET /api/materials', 'materials-assignments', i + 1),
);

test('reports nearest-rank percentiles per endpoint for the steady phase only', () => {
  const summary = summarizeRequests(
    [
      ...reads,
      point('GET /api/materials', 'materials-assignments', 9000, {
        phase: 'warmup',
      }),
    ],
    { steadySeconds: 50 },
  );
  const materials = summary.endpoints.find(
    (e) => e.name === 'GET /api/materials',
  );
  assert.deepEqual(
    {
      count: materials.count,
      p50: materials.p50,
      p95: materials.p95,
      p99: materials.p99,
    },
    { count: 100, p50: 50, p95: 95, p99: 99 },
  );
  assert.equal(materials.perSecond, 2);
  assert.equal(summary.warmup.count, 1);
  assert.equal(summary.verdict.status, 'met');
});

test('a slow or failing ordinary endpoint is kept and fails the target', () => {
  const slow = Array.from({ length: 10 }, () =>
    point('POST /api/announcements/:id/update', 'write', 2500),
  );
  const failed = [
    point('GET /api/grades/results', 'own-grades-announcements', 30, {
      status: 503,
    }),
  ];
  const summary = summarizeRequests([...reads, ...slow, ...failed], {
    steadySeconds: 60,
  });
  const names = summary.endpoints.map((e) => e.name).sort();
  assert.deepEqual(names, [
    'GET /api/grades/results',
    'GET /api/materials',
    'POST /api/announcements/:id/update',
  ]);
  assert.equal(summary.ordinary.count, 111);
  assert.equal(summary.ordinary.failures, 1);
  assert.equal(summary.verdict.status, 'not met');
  assert.match(
    summary.verdict.reasons.join('\n'),
    /POST \/api\/announcements\/:id\/update p95 2500 ms/,
  );
  assert.match(summary.verdict.reasons.join('\n'), /1 failed/);
});

test('reports the realized mix against the frozen 60/25/15 mix', () => {
  const summary = summarizeRequests(
    [
      ...Array.from({ length: 6 }, () =>
        point('GET /api/materials', 'materials-assignments', 5),
      ),
      ...Array.from({ length: 3 }, () =>
        point('GET /api/announcements', 'own-grades-announcements', 5),
      ),
      point('POST /api/announcements/:id/update', 'write', 5),
    ],
    { steadySeconds: 10 },
  );
  assert.deepEqual(summary.mix, [
    { class: 'materials-assignments', target: 0.6, actual: 0.6 },
    { class: 'own-grades-announcements', target: 0.25, actual: 0.3 },
    { class: 'write', target: 0.15, actual: 0.1 },
  ]);
});

test('uploads and logins are reported apart from the ordinary target', () => {
  const summary = summarizeRequests(
    [
      ...reads,
      point('POST /api/submissions', 'upload', 40000, { phase: 'upload' }),
      point('POST /api/auth/password', 'login', 1500, { phase: 'warmup' }),
    ],
    { steadySeconds: 50 },
  );
  assert.equal(summary.ordinary.count, 100);
  assert.equal(summary.verdict.status, 'met');
  assert.equal(summary.byClass.upload.count, 1);
  assert.equal(summary.byClass.upload.p95, 40000);
  assert.equal(summary.byClass.login.count, 1);
});

test('splits each upload into receipt-to-queue, queue wait and scan duration', async () => {
  const { summarizeScans } = await import('./capacity-report.mjs');
  const at = (seconds) =>
    new Date(Date.UTC(2026, 11, 4, 10, 0, seconds)).toISOString();
  const summary = summarizeScans([
    {
      status: 'CLEAN',
      byteSize: 20971520,
      receivedAt: at(0),
      jobCreatedAt: at(1),
      startedAt: at(2),
      completedAt: at(12),
      scannedAt: at(12),
    },
    {
      status: 'CLEAN',
      byteSize: 20971520,
      receivedAt: at(0),
      jobCreatedAt: at(1),
      startedAt: at(12),
      completedAt: at(22),
      scannedAt: at(22),
    },
    {
      status: 'PENDING',
      byteSize: 20971520,
      receivedAt: at(0),
      jobCreatedAt: at(1),
      startedAt: null,
      completedAt: null,
      scannedAt: null,
    },
  ]);
  assert.deepEqual(summary.uploads[1], {
    status: 'CLEAN',
    byteSize: 20971520,
    dispatchSeconds: 1,
    queueWaitSeconds: 11,
    scanSeconds: 10,
    totalSeconds: 22,
  });
  assert.equal(summary.uploads[2].scanSeconds, null);
  assert.equal(summary.unfinished, 1);
  assert.equal(summary.maxConcurrentScans, 1);
});

test('reports host and container peaks and flags memory near a limit', async () => {
  const { summarizeHost } = await import('./capacity-report.mjs');
  const sample = (cpu, mem) => ({
    time: '2026-12-04T10:00:00Z',
    load1: cpu / 50,
    memUsedMiB: 4000 + mem,
    memTotalMiB: 7900,
    disk: [{ mount: '/srv/aegis-data', usedPct: 41 }],
    containers: [
      { name: 'aegis-api-1', cpuPct: cpu, memMiB: mem, memLimitMiB: 1024 },
    ],
  });
  const summary = summarizeHost([sample(50, 300), sample(150, 950)]);
  assert.deepEqual(summary.containers['aegis-api-1'], {
    cpuPctMean: 100,
    cpuPctPeak: 150,
    memMiBPeak: 950,
    memLimitMiB: 1024,
  });
  assert.equal(summary.load1Peak, 3);
  assert.equal(summary.memUsedMiBPeak, 4950);
  assert.equal(summary.diskUsedPctPeak['/srv/aegis-data'], 41);
  assert.deepEqual(summary.saturation, [
    'aegis-api-1 memory reached 93% of its 1024 MiB limit',
  ]);
});
