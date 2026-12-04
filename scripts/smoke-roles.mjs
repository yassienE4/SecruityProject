#!/usr/bin/env node
// Role walkthrough against a deployed Aegis (synthetic accounts only).
//
//   ssh contabo 'sudo cat /srv/aegis-data/demo/demo-credentials.json' |
//     node scripts/smoke-roles.mjs https://aegis.194-163-179-150.sslip.io
//
// Reads the demo credential file from stdin (never from disk, never printed),
// signs in one account per role with password + TOTP through the real edge, and
// checks what that role can and cannot reach. Prints a Markdown table of
// expected versus actual HTTP statuses; exits 1 on any mismatch. Account e-mails
// and identifiers are never printed: rows are labelled by role only.
import { createHmac } from 'node:crypto';
import { totp } from '../infra/capacity/totp.mjs';

const origin = process.argv[2];
if (!origin?.startsWith('https://')) {
  console.error(
    'usage: node scripts/smoke-roles.mjs https://<host> < credentials.json',
  );
  process.exit(2);
}
const userAgent =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { accounts } = JSON.parse(Buffer.concat(chunks).toString('utf8'));

const hmac = (key, message) =>
  new Uint8Array(
    createHmac('sha1', Buffer.from(key)).update(Buffer.from(message)).digest(),
  );

class Client {
  cookie = '';
  async request(path, { method = 'GET', body } = {}) {
    const headers = { 'user-agent': userAgent, origin };
    if (this.cookie) headers.cookie = this.cookie;
    if (method !== 'GET') {
      const csrf = await this.request('/api/auth/csrf');
      headers['x-csrf-token'] = (await csrf.json()).csrfToken;
      headers['content-type'] = 'application/json';
    }
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    for (const value of response.headers.getSetCookie()) {
      const [pair] = value.split(';');
      if (pair.startsWith('__Host-aegis-session=')) this.cookie = pair;
    }
    return response;
  }
}

async function signIn(account) {
  const client = new Client();
  const password = await client.request('/api/auth/password', {
    method: 'POST',
    body: { email: account.email, password: account.password },
  });
  if (password.status !== 201)
    throw new Error(`password step ${password.status}`);
  // Never reuse a step: wait for a fresh one if this account signed in recently.
  const factor = await client.request('/api/auth/factor', {
    method: 'POST',
    body: { code: totp(account.totpSeed, Date.now(), hmac), method: 'totp' },
  });
  if (factor.status !== 201) throw new Error(`factor step ${factor.status}`);
  return client;
}

// [path, expected status] per role. 200 means the role can use the surface;
// 403 means the server refuses it. Listing endpoints that filter by authority
// answer 200 with an empty list rather than 403; those are checked by content.
const allow = (path, check) => ({ path, expected: 200, check });
const deny = (path) => ({ path, expected: 403 });
const nonEmpty = (key) => (body) =>
  Array.isArray(body[key]) && body[key].length > 0;

const plan = {
  student: [
    allow('/api/learning'),
    allow('/api/grades/results'),
    allow('/api/grades/transcript?format=csv'),
    allow('/api/account/data-export'),
    allow('/api/memberships', nonEmpty('enrollments')),
    deny('/api/security/dashboard'),
    deny('/api/catalog'),
  ],
  instructor: [
    allow('/api/grades/assignments', (body) => body.manageable === true),
    allow('/api/assignments/managed'),
    allow('/api/materials'),
    deny('/api/security/dashboard'),
    deny('/api/catalog'),
  ],
  teaching_assistant: [
    allow('/api/grades/assignments', (body) => body.manageable === true),
    deny('/api/security/dashboard'),
    deny('/api/catalog'),
  ],
  course_coordinator: [
    allow('/api/grades/approvals'),
    allow('/api/amendments'),
    deny('/api/security/dashboard'),
  ],
  academic_manager: [
    allow('/api/grades/approvals'),
    allow('/api/privileges'),
    deny('/api/security/dashboard'),
  ],
  registrar: [
    allow('/api/catalog'),
    allow('/api/memberships'),
    deny('/api/security/dashboard'),
  ],
  content_officer: [allow('/api/materials'), deny('/api/security/dashboard')],
  security_officer: [
    allow('/api/security/notifications'),
    deny('/api/catalog'),
  ],
  platform_administrator: [deny('/api/catalog')],
  auditor: [allow('/api/privacy/requests'), deny('/api/security/dashboard')],
};

const rows = [];
let failures = 0;
for (const [role, checks] of Object.entries(plan)) {
  const account = accounts.find((candidate) => candidate.role === role);
  if (!account) {
    rows.push(`| ${role} | (no account) | | | missing |`);
    failures += 1;
    continue;
  }
  let client;
  try {
    client = await signIn(account);
    rows.push(`| ${role} | sign-in (password + TOTP) | 201 | 201 | ok |`);
  } catch (error) {
    rows.push(`| ${role} | sign-in | 201 | ${error.message} | FAIL |`);
    failures += 1;
    continue;
  }
  for (const { path, expected, check } of checks) {
    const response = await client.request(path);
    let note = '';
    if (response.status === 200 && check) {
      const type = response.headers.get('content-type') ?? '';
      const body = type.includes('json') ? await response.json() : {};
      if (!check(body)) note = ' (content check failed)';
    } else await response.body?.cancel();
    const ok = response.status === expected && !note;
    if (!ok) failures += 1;
    rows.push(
      `| ${role} | \`GET ${path}\` | ${expected} | ${response.status}${note} | ${ok ? 'ok' : 'FAIL'} |`,
    );
  }
  await client.request('/api/auth/logout', { method: 'POST' });
}

console.log(
  `Role walkthrough against ${origin} at ${new Date().toISOString()}\n`,
);
console.log('| Role | Check | Expected | Actual | Result |');
console.log('| --- | --- | --- | --- | --- |');
for (const row of rows) console.log(row);
console.log(
  `\n${failures ? `${failures} mismatch(es)` : 'All checks matched.'}`,
);
process.exit(failures ? 1 : 0);
