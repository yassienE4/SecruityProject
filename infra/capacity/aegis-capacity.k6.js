// #32 capacity workload (docs/security/capacity-evidence.md). Run through
// infra/capacity/run-capacity.sh, which supplies the environment below.
//
//   BASE_URL      https origin of the release, e.g. https://aegis.example
//   ACTORS        path to the .local actor file from scripts/capacity-plan.mjs
//   RUN_ID        short label written into the capacity draft announcements
//   WARMUP_S      warmup seconds (default 120): logins and discovery happen here
//   STEADY_S      steady-phase seconds (default 900)
//   UPLOAD_GAP_S  seconds between the end of the steady phase and the uploads
//   UPLOADS       '0' skips the five uploads (smoke runs only)
//
// 44 student sessions read and 6 instructor sessions write (the demo has six
// instructors, the only role allowed to author announcements). Think time is
// uniform 3-7 s for students and 1.9-5.9 s for instructors, which makes the
// aggregate request mix 60% materials/assignments, 25% own grades/announcements
// and 15% writes (6/3.9 = 0.15/0.85 x 44/5, within 0.1%). The realized mix is
// measured, not assumed. Five further students upload one bounded 20 MiB PDF
// each at the same instant once the steady phase is over, so uploads never mix
// with the ordinary p95.
import { check, fail, sleep } from 'k6';
import crypto from 'k6/crypto';
import exec from 'k6/execution';
import http from 'k6/http';
import { totp } from './totp.mjs';

const BASE = __ENV.BASE_URL;
const RUN_ID = __ENV.RUN_ID || 'rehearsal';
const WARMUP_S = Number(__ENV.WARMUP_S || 120);
const STEADY_S = Number(__ENV.STEADY_S || 900);
const UPLOAD_GAP_S = Number(__ENV.UPLOAD_GAP_S || 30);
const actors = JSON.parse(open(__ENV.ACTORS));
if (
  !BASE ||
  (!BASE.startsWith('https://') && !BASE.startsWith('http://localhost'))
)
  throw new Error('BASE_URL must be an https origin');

const uploadStart = WARMUP_S + STEADY_S + UPLOAD_GAP_S;
export const options = {
  discardResponseBodies: false,
  // Each VU is one long-lived browser session. k6 otherwise empties the cookie
  // jar at every iteration, which silently signs every session out.
  noCookiesReset: true,
  // k6 tags every point with the URL; templated `name` tags keep endpoints
  // grouped without recording identifiers in the evidence.
  systemTags: [
    'status',
    'method',
    'name',
    'scenario',
    'expected_response',
    'error_code',
  ],
  scenarios: {},
};
// STEADY_S=0 with uploads on is the uploads-only retest: no ordinary sessions.
if (STEADY_S > 0) {
  options.scenarios.readers = {
    executor: 'constant-vus',
    exec: 'reader',
    vus: actors.readers.length,
    duration: `${WARMUP_S + STEADY_S}s`,
    gracefulStop: '30s',
  };
  options.scenarios.authors = {
    executor: 'constant-vus',
    exec: 'author',
    vus: actors.authors.length,
    duration: `${WARMUP_S + STEADY_S}s`,
    gracefulStop: '30s',
  };
}
if (__ENV.UPLOADS !== '0')
  // shared-iterations numbers iterations 0..4 across the five VUs, which is
  // what claim() needs; per-vu-iterations does not (full1 lost three uploads).
  options.scenarios.uploads = {
    executor: 'shared-iterations',
    exec: 'uploader',
    vus: actors.uploaders.length,
    iterations: actors.uploaders.length,
    startTime: `${uploadStart}s`,
    maxDuration: '15m',
  };

const hmacSha1 = (key, message) =>
  new Uint8Array(crypto.hmac('sha1', key.buffer, message.buffer, 'binary'));

function phase() {
  const elapsed = exec.instance.currentTestRunDuration / 1000;
  if (elapsed < WARMUP_S) return 'warmup';
  if (elapsed < WARMUP_S + STEADY_S) return 'steady';
  return 'upload';
}

function params(name, cls, extra = {}) {
  return {
    ...extra,
    headers: { origin: BASE, ...(extra.headers || {}) },
    tags: { name, class: cls, phase: phase() },
    // A 20 MiB upload over a home uplink takes minutes, not seconds.
    timeout: cls === 'upload' ? '600s' : '60s',
  };
}

function json(response) {
  try {
    return response.json();
  } catch {
    return null;
  }
}

function csrf(cls) {
  const response = http.get(
    `${BASE}/api/auth/csrf`,
    params('GET /api/auth/csrf', cls),
  );
  return json(response)?.csrfToken;
}

function post(path, name, cls, body, token) {
  return http.post(
    `${BASE}${path}`,
    JSON.stringify(body),
    params(name, cls, {
      headers: { 'content-type': 'application/json', 'x-csrf-token': token },
    }),
  );
}

let lastLoginStep = -1;

/** Password then TOTP, through the edge, exactly as a browser session does. */
function login(actor) {
  // A retry inside the same 30 s step would reuse a spent TOTP code, which the
  // server correctly refuses as a replay; wait for the next step instead.
  const step = Math.floor(Date.now() / 30000);
  if (step === lastLoginStep)
    sleep(((step + 1) * 30000 - Date.now()) / 1000 + 1);
  lastLoginStep = Math.floor(Date.now() / 30000);
  const password = post(
    '/api/auth/password',
    'POST /api/auth/password',
    'login',
    { email: actor.email, password: actor.password },
    csrf('login'),
  );
  const factor = post(
    '/api/auth/factor',
    'POST /api/auth/factor',
    'login',
    { code: totp(actor.totpSeed, Date.now(), hmacSha1), method: 'totp' },
    csrf('login'),
  );
  if (
    !check(password, { 'password accepted': (r) => r.status === 201 }) ||
    !check(factor, { 'factor accepted': (r) => r.status === 201 })
  )
    fail(`login refused (${password.status}/${factor.status})`);
  return csrf('login');
}

const items = (response) => {
  const body = json(response);
  return Array.isArray(body) ? body : body?.items || [];
};
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const between = (low, high) => low + Math.random() * (high - low);

let session = null;
// VU ids are global across scenarios, so each VU takes its actor from the
// scenario's own iteration counter on its first iteration (all VUs of a
// scenario start together, before any finishes) and keeps it for retries.
let actorIndex = null;
function claim() {
  if (actorIndex === null) actorIndex = exec.scenario.iterationInTest;
  return actorIndex;
}

function readerSession(actor) {
  // Spread logins over the first 90 s so the warmup is not one burst.
  sleep(Math.random() * Math.min(90, WARMUP_S * 0.75));
  login(actor);
  const get = (path, name) => http.get(`${BASE}${path}`, params(name, 'setup'));
  const materials = items(get('/api/materials', 'GET /api/materials')).map(
    (m) => m.id,
  );
  const assignments = items(
    get('/api/assignments', 'GET /api/assignments'),
  ).map((a) => a.id);
  const announcements = items(
    get('/api/announcements', 'GET /api/announcements'),
  ).map((a) => a.id);
  // Some demo students legitimately see no material or announcement (their
  // offering or enrollment state differs); their identifier reads fall back
  // to the list endpoints rather than failing the session.
  return { materials, assignments, announcements };
}

// [tag name, the identifier list it needs (or null), path builder]
const readerOperations = {
  'materials-assignments': [
    ['GET /api/materials', null, () => '/api/materials'],
    [
      'GET /api/materials/:id',
      'materials',
      (s) => `/api/materials/${pick(s.materials)}`,
    ],
    [
      'GET /api/materials/:id/download',
      'materials',
      (s) => `/api/materials/${pick(s.materials)}/download`,
    ],
    ['GET /api/assignments', null, () => '/api/assignments'],
    [
      'GET /api/assignments/:id',
      'assignments',
      (s) => `/api/assignments/${pick(s.assignments)}`,
    ],
    [
      'GET /api/submissions/:assignmentId',
      'assignments',
      (s) => `/api/submissions/${pick(s.assignments)}`,
    ],
  ],
  'own-grades-announcements': [
    ['GET /api/grades/results', null, () => '/api/grades/results'],
    ['GET /api/announcements', null, () => '/api/announcements'],
    [
      'GET /api/announcements/:id',
      'announcements',
      (s) => `/api/announcements/${pick(s.announcements)}`,
    ],
    ['GET /api/submissions', null, () => '/api/submissions'],
  ],
};

export function reader() {
  if (!session) session = readerSession(actors.readers[claim()]);
  const cls =
    Math.random() < 60 / 85
      ? 'materials-assignments'
      : 'own-grades-announcements';
  const [name, , path] = pick(
    readerOperations[cls].filter(
      ([, needs]) => !needs || session[needs].length > 0,
    ),
  );
  const response = http.get(`${BASE}${path(session)}`, params(name, cls));
  check(response, { 'read ok': (r) => r.status === 200 });
  sleep(between(3, 7));
}

function authorSession(actor) {
  sleep(Math.random() * Math.min(90, WARMUP_S * 0.75));
  const token = login(actor);
  const managed = items(
    http.get(
      `${BASE}/api/announcements/managed`,
      params('GET /api/announcements/managed', 'setup'),
    ),
  );
  const offeringId = managed[0]?.offeringId;
  if (!offeringId) fail('author manages no offering');
  // Reuse this author's draft from an earlier run (smoke or retest), so repeated
  // runs never add more than one draft per author.
  const earlier = managed.find(
    (item) =>
      item.status === 'DRAFT' && /^Capacity run /.test(item.title || ''),
  );
  if (earlier)
    return { token, id: earlier.id, version: earlier.version, edits: 0 };
  // One unpublished draft per author: the writes then edit it, so the run adds
  // six drafts rather than one announcement per request.
  const draft = json(
    post(
      '/api/announcements',
      'POST /api/announcements',
      'setup',
      {
        offeringId,
        title: `Capacity run ${RUN_ID} synthetic draft (not for publication)`,
        body: 'Synthetic #32 capacity-test draft. It is never published.',
      },
      token,
    ),
  );
  if (!draft?.id) fail('draft creation refused');
  return { token, id: draft.id, version: draft.version, edits: 0 };
}

export function author() {
  if (!session) session = authorSession(actors.authors[claim()]);
  session.edits += 1;
  const response = post(
    `/api/announcements/${session.id}/update`,
    'POST /api/announcements/:id/update',
    'write',
    {
      body: `Synthetic #32 capacity-test draft, edit ${session.edits}. It is never published.`,
      expectedVersion: session.version,
    },
    session.token,
  );
  const updated = json(response);
  if (
    check(response, { 'write ok': (r) => r.status === 201 || r.status === 200 })
  )
    session.version = updated.version;
  sleep(between(1.9, 5.9));
}

const encoder = (text) => {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1)
    bytes[index] = text.charCodeAt(index);
  return bytes;
};

/** A structurally plausible, plain-text 20 MiB PDF; unique per uploader. */
function pdf(marker) {
  const size = 20 * 1024 * 1024;
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(encoder(`%PDF-1.7\n% Synthetic #32 capacity upload ${marker}\n`));
  const trailer = encoder(
    '\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n',
  );
  bytes.set(trailer, size - trailer.length);
  return bytes;
}

function multipart(fields, file) {
  const boundary = `----aegis-capacity-${Math.random().toString(16).slice(2)}`;
  let head = '';
  for (const [name, value] of Object.entries(fields))
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fields.filename}"\r\nContent-Type: application/pdf\r\n\r\n`;
  const start = encoder(head);
  const end = encoder(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(start.length + file.length + end.length);
  body.set(start);
  body.set(file, start.length);
  body.set(end, start.length + file.length);
  return {
    body: body.buffer,
    type: `multipart/form-data; boundary=${boundary}`,
  };
}

export function uploader() {
  const index = claim();
  const actor = actors.uploaders[index];
  const token = login(actor);
  const current = items(
    http.get(
      `${BASE}/api/assignments`,
      params('GET /api/assignments', 'setup'),
    ),
  )
    .filter((assignment) => /current/i.test(assignment.title || ''))
    .sort((a, b) =>
      String(b.effectiveDueAt).localeCompare(String(a.effectiveDueAt)),
    )[0];
  if (!current) fail('uploader has no current assignment');
  const filename = `capacity-${RUN_ID}-${index + 1}.pdf`;
  const { body, type } = multipart(
    { assignmentId: current.id, filename },
    pdf(`${RUN_ID}-${index + 1}`),
  );
  // All five wait for the same wall-clock instant so the uploads overlap.
  const release = uploadStart + 60;
  sleep(Math.max(0, release - exec.instance.currentTestRunDuration / 1000));
  const response = http.post(
    `${BASE}/api/submissions`,
    body,
    params('POST /api/submissions', 'upload', {
      headers: { 'content-type': type, 'x-csrf-token': token },
    }),
  );
  check(response, {
    'upload received': (r) => r.status === 201 || r.status === 200,
  });
}
