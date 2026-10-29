// Runs the *shipped* storage guard from the compiled API build inside the
// disposable container. Prints `verdict:<ok/fstype|refused/reason>` on stdout;
// never prints mount internals or key material.
'use strict';
const { existsSync } = require('node:fs');
const {
  assertEncryptedDataRoot,
  assessEncryptedDataRoot,
  dataDirectory,
  StorageGuardError,
  observeEncryptedDataRoot,
} = require('/work/dist/encrypted-storage.js');

const dataRoot = process.argv[2];
const observation = observeEncryptedDataRoot(dataRoot);
const assessment = assessEncryptedDataRoot(observation, {
  mode: 'verify',
  platform: 'linux',
});

if (!assessment.ok) {
  process.stdout.write(`verdict:refused/${assessment.reason}\n`);
  process.exit(0);
}

// A verified mount must also satisfy the write-path resolver used by file
// storage, and that resolver must not invent directories.
try {
  const directory = dataDirectory(
    { mode: 'verify', platform: 'linux', dataRoot, observation },
    'private-files',
  );
  if (!existsSync(directory)) throw new StorageGuardError('not-provisioned');
} catch (error) {
  const reason =
    error instanceof StorageGuardError ? error.reason : 'probe-failed';
  process.stdout.write(`verdict:refused/write-path-${reason}\n`);
  process.exit(0);
}

try {
  assertEncryptedDataRoot({
    mode: 'verify',
    platform: 'linux',
    dataRoot,
    observation,
  });
} catch (error) {
  const reason =
    error instanceof StorageGuardError ? error.reason : 'probe-failed';
  process.stdout.write(`verdict:refused/${reason}\n`);
  process.exit(0);
}

process.stdout.write(`verdict:ok/${assessment.filesystem}\n`);
