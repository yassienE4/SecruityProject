import { spawn, spawnSync } from 'node:child_process';

export function signalTree(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

export function startProcess(command, args, env = process.env) {
  return spawn(command, args, { stdio: 'inherit', env, detached: true });
}

export async function runCommand(
  command,
  args,
  { env = process.env, timeout = 90000, grace = 15000, signal } = {},
) {
  if (signal?.aborted) throw new Error('Local check interrupted.');
  const child = startProcess(command, args, env);
  let failed = false;
  let killTimer;
  const terminate = () => {
    failed = true;
    signalTree(child, 'SIGTERM');
    killTimer ??= setTimeout(() => signalTree(child, 'SIGKILL'), grace);
  };
  const timer = setTimeout(terminate, timeout);
  signal?.addEventListener('abort', terminate, { once: true });
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code === 0 && !failed) resolve();
        else
          reject(
            new Error(
              `Local check failed or exceeded its deadline: ${command}`,
            ),
          );
      });
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    signal?.removeEventListener('abort', terminate);
    signalTree(child, 'SIGKILL');
  }
}

export function localDockerEnvironment(environment = process.env) {
  if (
    environment.DOCKER_HOST &&
    !environment.DOCKER_HOST.startsWith('unix:///')
  ) {
    throw new Error('Only a local Unix-socket Docker daemon is allowed.');
  }
  const result = spawnSync(
    'docker',
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
    {
      env: environment,
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  const host = environment.DOCKER_HOST || result.stdout?.trim();
  if (result.status !== 0 || !host?.startsWith('unix:///')) {
    throw new Error('Only a local Unix-socket Docker daemon is allowed.');
  }
  const scoped = { ...environment, DOCKER_HOST: host };
  delete scoped.DOCKER_CONTEXT;
  return scoped;
}

export function webEnvironment(environment = process.env) {
  const allowed = [
    'PATH',
    'HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TERM',
    'CI',
    // The edge attestation secret. Next uses it only to verify that an incoming
    // request really came through the configured edge before relaying the client
    // address to Nest; it is never sent to a browser and never used to
    // authorize anything.
    'AEGIS_EDGE_TOKEN',
  ];
  return {
    ...Object.fromEntries(
      allowed
        .filter((key) => environment[key] !== undefined)
        .map((key) => [key, environment[key]]),
    ),
    NODE_ENV: 'development',
    NEXT_TELEMETRY_DISABLED: '1',
  };
}
