import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectActors } from './capacity-plan.mjs';

function account(role, index) {
  return {
    userId: `u-${role}-${index}`,
    personId: `p-${role}-${index}`,
    email: `simpsons-${role}-${String(index).padStart(3, '0')}@example.invalid`,
    password: `pw-${role}-${index}`,
    totpSeed: 'GEZDGNBVGY3TQOJQ',
    role,
  };
}

function credentials({
  students = 60,
  instructors = 10,
  status = 'complete',
} = {}) {
  return {
    syntheticOnly: true,
    status,
    accounts: [
      ...Array.from({ length: instructors }, (_, i) =>
        account('instructor', i + 1),
      ),
      account('registrar', 1),
      ...Array.from({ length: students }, (_, i) =>
        account('student', students - i),
      ),
    ],
  };
}

const shape = { readers: 42, authors: 8, uploaders: 5 };

test('selects distinct readers, authors and uploaders deterministically', () => {
  const plan = selectActors(credentials(), shape);
  assert.equal(plan.readers.length, 42);
  assert.equal(plan.authors.length, 8);
  assert.equal(plan.uploaders.length, 5);
  assert.ok(plan.readers.every((actor) => actor.role === 'student'));
  assert.ok(plan.uploaders.every((actor) => actor.role === 'student'));
  assert.ok(plan.authors.every((actor) => actor.role === 'instructor'));
  const emails = [...plan.readers, ...plan.authors, ...plan.uploaders].map(
    (actor) => actor.email,
  );
  assert.equal(new Set(emails).size, 55);
  assert.equal(plan.readers[0].email, 'simpsons-student-001@example.invalid');
  assert.equal(plan.uploaders[0].email, 'simpsons-student-043@example.invalid');
  assert.deepEqual(selectActors(credentials(), shape), plan);
});

test('keeps only what a session needs, not database identifiers', () => {
  const [reader] = selectActors(credentials(), shape).readers;
  assert.deepEqual(Object.keys(reader).sort(), [
    'email',
    'password',
    'role',
    'totpSeed',
  ]);
});

test('refuses an incomplete, non-synthetic or too-small credential file', () => {
  assert.throws(
    () => selectActors(credentials({ status: 'incomplete' }), shape),
    /complete/,
  );
  assert.throws(
    () => selectActors({ ...credentials(), syntheticOnly: false }, shape),
    /synthetic/,
  );
  assert.throws(
    () => selectActors(credentials({ students: 46 }), shape),
    /student/,
  );
  assert.throws(
    () => selectActors(credentials({ instructors: 7 }), shape),
    /instructor/,
  );
  const real = credentials();
  real.accounts[0].email = 'someone@example.com';
  assert.throws(() => selectActors(real, shape), /example\.invalid/);
});
