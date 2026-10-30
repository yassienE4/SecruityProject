import {
  signalTree,
  startProcess,
  webEnvironment,
} from './local-process.mjs';
import {
  edgeContainer,
  edgeExists,
  edgeOrigin,
  startEdge,
  stopEdge,
  waitFor,
} from './edge-lifecycle.mjs';

/**
 * Local development stack.
 *
 * The browser-facing origin is the **edge**, not Next.js: `http://127.0.0.1:3000`
 * is published by the pinned Caddy/Coraza container, which proxies to Next.js on
 * :3100, which forwards a controlled session to NestJS on :3001. That ordering is
 * what makes the local run representative of the intended topology instead of a
 * Next-only shortcut around the WAF.
 *
 * Set `AEGIS_SKIP_EDGE=1` to run only the application trio; that mode is for
 * debugging and is never what the evidence run uses.
 */
const edgeToken = process.env.AEGIS_EDGE_TOKEN;
const skipEdge = process.env.AEGIS_SKIP_EDGE === '1';
let edgeStarted = false;

function stop() {
  if (edgeStarted) stopEdge();
}

if (!skipEdge) {
  if (!edgeToken)
    throw new Error(
      'AEGIS_EDGE_TOKEN is required: the API refuses every forwarded address without it. Run local:setup.',
    );
  if (edgeExists()) {
    // A stale container would hold :3000 and could serve stale configuration.
    throw new Error(
      `The edge container ${edgeContainer} already exists. Another run may be active; remove it deliberately rather than reusing it.`,
    );
  }
  await startEdge({ upstream: 'host.docker.internal:3100', token: edgeToken });
  edgeStarted = true;
}

const children = [
  startProcess('pnpm', ['--filter', '@aegis/api', 'dev']),
  startProcess('pnpm', ['--filter', '@aegis/api', 'dev:worker']),
  startProcess('pnpm', ['--filter', '@aegis/web', 'dev'], webEnvironment()),
];
let stopping = false;
let forceTimer;
const stopAll = () => {
  if (stopping) return;
  stopping = true;
  for (const child of children) signalTree(child, 'SIGTERM');
  stop();
  forceTimer = setTimeout(() => {
    for (const child of children) signalTree(child, 'SIGKILL');
  }, 12000);
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stopAll);
process.on('exit', stop);

if (!skipEdge) {
  try {
    // The edge answers before the applications do, so this only proves the
    // container is listening. `checkEdgeChecks()` proves the chain behind it.
    await waitFor(edgeOrigin, 'The edge did not start answering');
  } catch (error) {
    stopAll();
    throw error;
  }
  console.log(
    `Local edge ready on ${edgeOrigin} (Caddy → Next.js :3100 → NestJS :3001).`,
  );
}

await Promise.all(
  children.map(
    (child) =>
      new Promise((resolve) => {
        child.once('error', () => {
          process.exitCode = 1;
          stopAll();
          resolve();
        });
        child.once('exit', (code) => {
          if (!stopping) {
            process.exitCode = code || 1;
            stopAll();
          }
          resolve();
        });
      }),
  ),
);
clearTimeout(forceTimer);
for (const child of children) signalTree(child, 'SIGKILL');
stop();
