import { signalTree, startProcess, webEnvironment } from './local-process.mjs';

const children = [
  startProcess('pnpm', ['--filter', '@aegis/api', 'dev']),
  startProcess('pnpm', ['--filter', '@aegis/api', 'dev:worker']),
  startProcess('pnpm', ['--filter', '@aegis/web', 'dev'], webEnvironment()),
];
let stopping = false;
let forceTimer;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const child of children) signalTree(child, 'SIGTERM');
  forceTimer = setTimeout(() => {
    for (const child of children) signalTree(child, 'SIGKILL');
  }, 12000);
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
await Promise.all(
  children.map(
    (child) =>
      new Promise((resolve) => {
        child.once('error', () => {
          process.exitCode = 1;
          stop();
          resolve();
        });
        child.once('exit', (code) => {
          if (!stopping) {
            process.exitCode = code || 1;
            stop();
          }
          resolve();
        });
      }),
  ),
);
clearTimeout(forceTimer);
for (const child of children) signalTree(child, 'SIGKILL');
