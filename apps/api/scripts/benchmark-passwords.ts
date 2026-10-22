import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { hashPassword, passwordParameters } from '../src/passwords';

async function main() {
  const durations: number[] = [];
  for (let iteration = 0; iteration < 5; iteration++) {
    const started = performance.now();
    if (!(await hashPassword(randomBytes(32).toString('hex'))))
      throw new Error('Hash admission failed');
    durations.push(Math.round(performance.now() - started));
  }
  const started = performance.now();
  const concurrent = await Promise.all(
    Array.from({ length: 3 }, () =>
      hashPassword(randomBytes(32).toString('hex')),
    ),
  );
  if (concurrent.filter(Boolean).length !== 2)
    throw new Error('Hash bound failed');
  console.log(
    JSON.stringify({
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      parameters: passwordParameters,
      singleMilliseconds: durations,
      twoConcurrentMilliseconds: Math.round(performance.now() - started),
      rejectedExcess: concurrent[2] === undefined,
      maxRssKiB: process.resourceUsage().maxRSS,
    }),
  );
}

void main().catch(() => {
  console.error('Password benchmark failed.');
  process.exitCode = 1;
});
