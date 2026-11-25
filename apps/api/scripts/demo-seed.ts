import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  ftruncateSync,
  lstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Pool } from 'pg';
import { createApplication } from '../src/create-app';
import { DatabaseService } from '../src/database.service';
import { readEnvironment, syntheticCommandAllowed } from '../src/environment';
import { encryptSeed, generateSecret } from '../src/mfa-crypto';
import { createMfaChallenge } from '../src/mfa.service';
import { hashPassword } from '../src/passwords';
import type { roleActions } from '../src/permission-catalog';
import { seedDemoAcademics } from './demo-academics';
import { seedDemoLearning } from './demo-learning';
import { databaseTimeouts } from '../src/database-timeouts';
import { scannerFromEnvironment } from '../src/private-file-scanner';
import { privateFilesGuard, privateFilesRoot } from '../src/private-file-store';

export type DemoAccount = {
  userId: string;
  personId: string;
  email: string;
  password: string;
  totpSeed: string;
  role: keyof typeof roleActions;
  scopeId?: string;
};

export async function seedDemo({
  credentialsFile = 'demo-credentials.json',
} = {}) {
  // Deliberately separate from the bootstrap command. The demo opt-in cannot
  // bypass readEnvironment, in local mode or in the synthetic release.
  if (process.env.AEGIS_SYNTHETIC_DEMO !== '1' || !syntheticCommandAllowed())
    throw new Error('Demo seed requires explicit local synthetic mode.');
  if (!/^demo-credentials[\w-]*\.json$/.test(credentialsFile))
    throw new Error('Invalid local credential filename.');
  const environment = readEnvironment();
  const pool = new Pool({
    connectionString: environment.MIGRATION_DATABASE_URL,
    max: 1,
    ...databaseTimeouts,
  });
  const client = await pool.connect().catch(async () => {
    await pool.end();
    throw new Error('Demo database unavailable.');
  });
  let runtime: Awaited<ReturnType<typeof createApplication>> | undefined;
  let descriptor: number | undefined;
  try {
    const lock = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(370037) AS locked',
    );
    if (!lock.rows[0]?.locked) throw new Error('Another demo seed is running.');
    // An empty database or the two exact bootstrap identities are accepted.
    // Any previous partial demo is refused. Nothing is deleted or overwritten.
    const occupied = await client.query<{ occupied: boolean }>(`SELECT
      EXISTS(SELECT 1 FROM person WHERE id NOT IN ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002'))
      OR EXISTS(SELECT 1 FROM user_account WHERE email_canonical NOT IN ('student@example.invalid','invitation-operator@example.invalid') OR password_hash IS NOT NULL)
      OR EXISTS(SELECT 1 FROM org_unit) OR EXISTS(SELECT 1 FROM role_assignment)
      OR EXISTS(SELECT 1 FROM governance_bootstrap) OR EXISTS(SELECT 1 FROM private_file)
      OR EXISTS(SELECT 1 FROM permission_organization)
      OR EXISTS(SELECT 1 FROM permission_offering)
      OR EXISTS(SELECT 1 FROM permission_relationship)
      OR EXISTS(SELECT 1 FROM action_token) OR EXISTS(SELECT 1 FROM totp_factor)
      OR EXISTS(SELECT 1 FROM mfa_challenge) OR EXISTS(SELECT 1 FROM session)
      OR EXISTS(SELECT 1 FROM outbox_event) AS occupied`);
    if (occupied.rows[0]?.occupied)
      throw new Error(
        'Demo seed requires an empty demo database (bootstrap identities only).',
      );
    const scanner = scannerFromEnvironment(environment);
    if (!scanner || !(await scanner.inspect()).ok)
      throw new Error('Demo seed needs a fresh real ClamAV scanner.');
    privateFilesRoot(privateFilesGuard());
    const directory = resolve(__dirname, '../../../.local');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (lstatSync(directory).isSymbolicLink())
      throw new Error('Local credential directory must not be a symlink.');
    // A release image has no repository; .local is a bind from the encrypted
    // volume there, so nothing can be committed by accident.
    if (environment.APP_MODE === 'local')
      execFileSync(
        'git',
        ['check-ignore', '--quiet', resolve(directory, credentialsFile)],
        { stdio: 'ignore' },
      );
    descriptor = openSync(
      resolve(directory, credentialsFile),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    fchmodSync(descriptor, 0o600);
    const checkpoint = (value: object) => {
      const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
      let written = 0;
      while (written < bytes.length) {
        const count = writeSync(
          descriptor!,
          bytes,
          written,
          bytes.length - written,
          written,
        );
        if (count <= 0) throw new Error('Credential checkpoint write failed.');
        written += count;
      }
      ftruncateSync(descriptor!, bytes.length);
      fsyncSync(descriptor!);
    };
    const roles: (keyof typeof roleActions)[] = [
      'academic_manager',
      'security_officer',
      'platform_administrator',
      'registrar',
      'instructor',
      'teaching_assistant',
      'course_coordinator',
      'content_officer',
      'student_support',
      'auditor',
      'designated_authority',
    ];
    const accounts: DemoAccount[] = Array.from({ length: 500 }, (_, index) => {
      const role = index < 60 ? roles[index % roles.length]! : 'student';
      return {
        userId: randomUUID(),
        personId: randomUUID(),
        email: `simpsons-${role.replaceAll('_', '-')}-${String(index + 1).padStart(3, '0')}@example.invalid`,
        password: randomBytes(32).toString('hex'),
        totpSeed: generateSecret(),
        role,
      };
    });
    // Persist generated credentials before any identity can commit. A fault
    // leaves an explicit incomplete checkpoint rather than inaccessible accounts.
    checkpoint({ syntheticOnly: true, status: 'incomplete', accounts });
    runtime = await createApplication();
    const database = runtime.application.get(DatabaseService);
    for (const [index, account] of accounts.entries()) {
      const { userId, personId, email, password, totpSeed, role } = account;
      const sealed = encryptSeed(userId, totpSeed);
      const passwordHash = await hashPassword(password);
      if (!passwordHash)
        throw new Error('Password hashing capacity exhausted.');
      // Synthetic identity bootstrap only. Academic state is populated through
      // domain services below; bootstrap is never an API or a real approval.
      await database.$transaction(async (transaction) => {
        await transaction.person.create({
          data: {
            id: personId,
            displayName: `Simpsons Synthetic ${role.replaceAll('_', ' ')} ${index + 1}`,
            account: {
              create: {
                id: userId,
                emailCanonical: email,
                status: 'ACTIVE',
                passwordHash,
              },
            },
          },
        });
        const pending = await createMfaChallenge(
          transaction,
          userId,
          0,
          'MFA_ENROLLMENT',
        );
        await transaction.$executeRaw`INSERT INTO totp_factor(user_id,encrypted_seed,key_version,key_id,enrollment_challenge_id,verified_at) VALUES (${userId}::uuid,${sealed.encrypted},${sealed.keyVersion},${sealed.keyId},${pending.challengeId}::uuid,clock_timestamp())`;
        await transaction.auditEvent.create({
          data: {
            action: 'demo.synthetic-identity.bootstrapped',
            targetId: userId,
            correlationId: randomUUID(),
            outcome: 'synthetic-only',
          },
        });
      });
    }
    const academic = await seedDemoAcademics(
      runtime.application,
      client,
      accounts,
    );
    const learning = await seedDemoLearning(runtime.application, academic);
    checkpoint({
      syntheticOnly: true,
      status: 'complete',
      accounts,
      learning,
      catalog: {
        universityId: academic.universityId,
        faculties: academic.faculties,
        departments: academic.departments,
        offerings: academic.offerings,
      },
    });
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      await runtime?.close();
    } finally {
      client.release();
      await pool.end();
    }
  }
}
