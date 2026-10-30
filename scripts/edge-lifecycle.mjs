import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

/**
 * Lifecycle for the local Caddy + Coraza + OWASP CRS edge.
 *
 * The edge is a real container built from `infra/edge/Dockerfile`; it is never
 * emulated in-process. Every function uses a fixed, ticket-unique container name
 * (`aegis-issue24-edge`) so that a crashed run is unambiguously identifiable and
 * the shared loopback ports (3000/3443/3081) cannot be silently inherited by the
 * next run. Callers must treat "container already exists" as an error and clean
 * up through `withEdge`, which removes the container on every path.
 */
export const edgeImage = 'aegis-edge-integrated:local';
export const edgeContainer = 'aegis-issue24-edge';

export const edgePorts = {
  /** The single intended browser origin. */
  origin: 3000,
  /** TLS listener (Caddy local CA, HSTS readiness only). */
  tls: 3443,
  /** Cleartext listener that only redirects. */
  redirect: 3081,
};

/** Next.js listens here, behind the edge. It is never the browser origin. */
export const webPort = 3100;
/** NestJS listens here, behind Next. It is never reachable from a browser. */
export const apiPort = 3001;

export const edgeOrigin = `http://127.0.0.1:${edgePorts.origin}`;
export const edgeTlsOrigin = `https://localhost:${edgePorts.tls}`;
export const webOrigin = `http://127.0.0.1:${webPort}`;
export const apiOrigin = `http://127.0.0.1:${apiPort}`;

function docker(args, options = {}) {
  return spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 180000,
    ...options,
  });
}

export function edgeImageId() {
  const inspected = docker(['image', 'inspect', edgeImage]);
  if (inspected.status !== 0)
    throw new Error(
      `The edge image ${edgeImage} is missing. Build it first: pnpm edge:build`,
    );
  return docker([
    'image',
    'inspect',
    edgeImage,
    '--format',
    '{{.Id}}',
  ]).stdout.trim();
}

export function edgeExists(name = edgeContainer) {
  const listed = docker([
    'ps',
    '--all',
    '--quiet',
    '--filter',
    `name=^${name}$`,
  ]);
  if (listed.status !== 0)
    throw new Error(`Could not list Docker containers: ${listed.stderr}`);
  return listed.stdout.trim() !== '';
}

export function stopEdge(name = edgeContainer) {
  docker(['rm', '--force', name]);
}

/**
 * Start the edge and wait until it answers.
 *
 * Hardening mirrors what the fixture can genuinely exercise from the runtime
 * posture the specification requires: read-only root, all capabilities dropped,
 * no new privileges, unprivileged user, bounded memory/pids/CPU, and a tmpfs for
 * the files Coraza's request-body buffering needs.
 */
export async function startEdge({
  upstream = `host.docker.internal:${webPort}`,
  token,
  name = edgeContainer,
} = {}) {
  if (!token)
    throw new Error(
      'AEGIS_EDGE_TOKEN is required: the API refuses every forwarded address without it.',
    );
  if (edgeExists(name))
    throw new Error(
      `The edge container ${name} already exists. Treat it as stale and remove it deliberately; reusing it could serve a different configuration.`,
    );
  // Validate the Caddyfile before starting the long-lived container. A malformed
  // config (a stray backtick inside a `directives` block, for instance) makes
  // Caddy exit immediately, and the only symptom from the caller is "the edge
  // did not start answering" plus a truncated log. Adapting here reports the
  // real parse error at the offending line instead.
  const validated = docker([
    'run',
    '--rm',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,noexec,size=16m',
    '--user',
    '65534:65534',
    '--add-host',
    'host.docker.internal:host-gateway',
    '-e',
    'XDG_DATA_HOME=/tmp/data',
    '-e',
    'XDG_CONFIG_HOME=/tmp/config',
    '-e',
    `AEGIS_EDGE_TOKEN=${token}`,
    '-e',
    `AEGIS_UPSTREAM=${upstream}`,
    '--mount',
    `type=bind,src=${resolve('infra/edge/Caddyfile')},dst=/etc/caddy/Caddyfile,readonly`,
    edgeImage,
    'caddy',
    'validate',
    '--config',
    '/etc/caddy/Caddyfile',
    '--adapter',
    'caddyfile',
  ]);
  if (validated.status !== 0)
    throw new Error(
      `The edge Caddyfile does not validate; refusing to start:\n${validated.stderr || validated.stdout}`,
    );
  const started = docker([
    'run',
    '-d',
    '--name',
    name,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    '65534:65534',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,noexec,size=160m',
    '--memory',
    '512m',
    '--pids-limit',
    '64',
    '--cpus',
    '1',
    '--add-host',
    'host.docker.internal:host-gateway',
    '-e',
    'XDG_DATA_HOME=/tmp/data',
    '-e',
    'XDG_CONFIG_HOME=/tmp/config',
    '-e',
    `AEGIS_EDGE_TOKEN=${token}`,
    '-e',
    `AEGIS_UPSTREAM=${upstream}`,
    '--mount',
    `type=bind,src=${resolve('infra/edge/Caddyfile')},dst=/etc/caddy/Caddyfile,readonly`,
    '-p',
    `127.0.0.1:${edgePorts.origin}:8080`,
    '-p',
    `127.0.0.1:${edgePorts.tls}:8443`,
    '-p',
    `127.0.0.1:${edgePorts.redirect}:8081`,
    edgeImage,
    'caddy',
    'run',
    '--config',
    '/etc/caddy/Caddyfile',
    '--adapter',
    'caddyfile',
  ]);
  if (started.status !== 0)
    throw new Error(`Could not start the edge container: ${started.stderr}`);
  try {
    await waitFor(edgeOrigin, 'The edge did not start answering');
  } catch (error) {
    const logs = docker(['logs', '--tail', '40', name]).stderr;
    stopEdge(name);
    throw new Error(`${error.message}\n${logs}`);
  }
  return name;
}

export async function waitFor(url, message, { attempts = 120 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(2000),
        redirect: 'manual',
      });
      if (response.status > 0) return response;
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${message}: ${String(lastError)}`);
}

/**
 * Run a body with the edge up, guaranteeing removal on every exit path.
 *
 * The cleanup is deliberately an unconditional `docker rm --force`: a container
 * that failed to stop would hold the shared origin port and block every other
 * agent's run.
 */
export async function withEdge(options, body) {
  const name = await startEdge(options);
  try {
    return await body(name);
  } finally {
    stopEdge(name);
  }
}

/** Coraza spill files that a completed request must not leave behind. */
export function edgeSpillFiles(name = edgeContainer) {
  const found = docker([
    'exec',
    name,
    'sh',
    '-c',
    'find /tmp -name "crz*" -print',
  ]);
  if (found.status !== 0)
    throw new Error(`Could not inspect the edge tmpfs: ${found.stderr}`);
  return found.stdout.trim();
}

export function edgeLogs(name = edgeContainer) {
  return docker(['logs', name]).stdout;
}
