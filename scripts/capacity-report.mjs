// Summarizes one #32 capacity run (docs/security/capacity-evidence.md).
//
//   node scripts/capacity-report.mjs <run-directory>
//
// The run directory holds k6's `--out json` stream (k6.ndjson), the host samples
// (host.ndjson) and the scan timings (scans.json). Every ordinary request in the
// steady phase counts, including failed and slow ones: nothing is excluded to
// manufacture a pass.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const frozenMix = [
  { class: 'materials-assignments', target: 0.6 },
  { class: 'own-grades-announcements', target: 0.25 },
  { class: 'write', target: 0.15 },
];
const ordinaryClasses = new Set(frozenMix.map((entry) => entry.class));
export const p95TargetMs = 1000;

/** Nearest-rank percentile of an ascending array. */
function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

const round = (value) =>
  value === null ? null : Math.round(value * 1000) / 1000;

function stats(samples, seconds) {
  const sorted = samples.map((sample) => sample.value).sort((a, b) => a - b);
  const failures = samples.filter((sample) => !sample.ok).length;
  return {
    count: sorted.length,
    failures,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted.at(-1) ?? null),
    ...(seconds ? { perSecond: round(sorted.length / seconds) } : {}),
  };
}

function group(samples, key) {
  const groups = new Map();
  for (const sample of samples) {
    const name = sample[key];
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(sample);
  }
  return groups;
}

export function summarizeRequests(points, { steadySeconds }) {
  const samples = points
    .filter(
      (point) => point.type === 'Point' && point.metric === 'http_req_duration',
    )
    .map(({ data: { value, tags } }) => ({
      value,
      name: tags.name,
      class: tags.class ?? 'unclassified',
      phase: tags.phase ?? 'unphased',
      status: Number(tags.status),
      ok: tags.expected_response === 'true',
    }));
  const ordinary = samples.filter(
    (sample) => sample.phase === 'steady' && ordinaryClasses.has(sample.class),
  );
  const endpoints = [...group(ordinary, 'name')]
    .map(([name, rows]) => ({
      name,
      class: rows[0].class,
      ...stats(rows, steadySeconds),
      statuses: Object.fromEntries(
        [...group(rows, 'status')].map(([status, list]) => [
          status,
          list.length,
        ]),
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const overall = stats(ordinary, steadySeconds);
  const byClass = Object.fromEntries(
    [...group(samples, 'class')].map(([name, rows]) => [name, stats(rows)]),
  );
  const mix = frozenMix.map((entry) => ({
    ...entry,
    actual: round(
      ordinary.length === 0
        ? 0
        : ordinary.filter((sample) => sample.class === entry.class).length /
            ordinary.length,
    ),
  }));

  const reasons = [];
  if (overall.count === 0)
    reasons.push('no steady-phase ordinary requests were recorded');
  if (overall.p95 !== null && overall.p95 > p95TargetMs)
    reasons.push(
      `ordinary mix p95 ${overall.p95} ms exceeds ${p95TargetMs} ms`,
    );
  for (const endpoint of endpoints)
    if (endpoint.p95 > p95TargetMs)
      reasons.push(
        `${endpoint.name} p95 ${endpoint.p95} ms exceeds ${p95TargetMs} ms`,
      );
  if (overall.failures > 0)
    reasons.push(
      `${overall.failures} failed of ${overall.count} ordinary requests`,
    );

  return {
    steadySeconds,
    ordinary: overall,
    endpoints,
    byClass,
    warmup: stats(samples.filter((sample) => sample.phase === 'warmup')),
    mix,
    verdict: { status: reasons.length === 0 ? 'met' : 'not met', reasons },
  };
}

const seconds = (from, to) =>
  from && to ? round((Date.parse(to) - Date.parse(from)) / 1000) : null;

/** Upload receipt, scan queue wait and scan duration, kept separate per upload. */
export function summarizeScans(rows) {
  const uploads = rows.map((row) => ({
    status: row.status,
    byteSize: row.byteSize,
    dispatchSeconds: seconds(row.receivedAt, row.jobCreatedAt),
    queueWaitSeconds: seconds(row.jobCreatedAt, row.startedAt),
    scanSeconds: seconds(row.startedAt, row.completedAt),
    totalSeconds: seconds(row.receivedAt, row.scannedAt),
  }));
  // Observed overlap of scan executions, not the configured worker setting.
  const edges = rows
    .filter((row) => row.startedAt && row.completedAt)
    .flatMap((row) => [
      [Date.parse(row.startedAt), 1],
      [Date.parse(row.completedAt), -1],
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let running = 0;
  let maxConcurrentScans = 0;
  for (const [, delta] of edges) {
    running += delta;
    maxConcurrentScans = Math.max(maxConcurrentScans, running);
  }
  return {
    uploads,
    unfinished: uploads.filter((upload) => upload.totalSeconds === null).length,
    maxConcurrentScans,
  };
}

const mean = (values) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** Host and per-container CPU/RAM/disk peaks from the read-only sampler. */
export function summarizeHost(samples) {
  const containers = {};
  for (const sample of samples)
    for (const container of sample.containers) {
      containers[container.name] ??= {
        cpu: [],
        mem: [],
        limit: container.memLimitMiB,
      };
      containers[container.name].cpu.push(container.cpuPct);
      containers[container.name].mem.push(container.memMiB);
    }
  const diskUsedPctPeak = {};
  for (const sample of samples)
    for (const disk of sample.disk)
      diskUsedPctPeak[disk.mount] = Math.max(
        diskUsedPctPeak[disk.mount] ?? 0,
        disk.usedPct,
      );
  const saturation = [];
  const summary = Object.fromEntries(
    Object.entries(containers).map(([name, { cpu, mem, limit }]) => {
      const memMiBPeak = Math.max(...mem);
      if (limit && memMiBPeak >= 0.9 * limit)
        saturation.push(
          `${name} memory reached ${Math.round((memMiBPeak / limit) * 100)}% of its ${limit} MiB limit`,
        );
      return [
        name,
        {
          cpuPctMean: round(mean(cpu)),
          cpuPctPeak: Math.max(...cpu),
          memMiBPeak,
          memLimitMiB: limit,
        },
      ];
    }),
  );
  return {
    samples: samples.length,
    load1Peak: Math.max(...samples.map((sample) => sample.load1)),
    memUsedMiBPeak: Math.max(...samples.map((sample) => sample.memUsedMiB)),
    memTotalMiB: samples[0]?.memTotalMiB ?? null,
    diskUsedPctPeak,
    containers: summary,
    saturation,
  };
}

const lines = (path) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

/** A failed timing query is reported as missing, never as zero scans. */
function scanTimings(path) {
  try {
    return summarizeScans(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return { missing: 'scan timings could not be read; see the run log' };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2];
  if (!directory) {
    console.error('usage: capacity-report.mjs <run-directory>');
    process.exit(2);
  }
  const meta = JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8'));
  const summary = {
    meta,
    requests: summarizeRequests(lines(join(directory, 'k6.ndjson')), {
      steadySeconds: meta.steadySeconds,
    }),
    scans: scanTimings(join(directory, 'scans.json')),
    host: summarizeHost(lines(join(directory, 'host.ndjson'))),
  };
  writeFileSync(
    join(directory, 'summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  console.log(JSON.stringify(summary, null, 2));
}
