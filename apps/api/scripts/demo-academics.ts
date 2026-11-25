import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { generateSync } from 'otplib';
import type { PoolClient } from 'pg';
import type { INestApplication } from '@nestjs/common';
import type { DemoAccount } from './demo-seed';
import { bootstrapGovernance } from '../src/governance-bootstrap';
import { CatalogService } from '../src/catalog.service';
import { MembershipService } from '../src/membership.service';
import { PrivilegesService } from '../src/privileges.service';
import { MfaService, type AuthenticatedMfa } from '../src/mfa.service';
import { DatabaseService } from '../src/database.service';
import { persistRoleGrant } from '../src/role-grant';
import { privilegeRoles } from '../src/privilege-policy';
import { roleActions } from '../src/permission-catalog';

export async function seedDemoAcademics(
  application: INestApplication,
  client: PoolClient,
  accounts: DemoAccount[],
) {
  const database = application.get(DatabaseService);
  // Catalog setup belongs to the operator seed, never an API approval.
  await database.$transaction(async (transaction) => {
    for (const roleCode of Object.keys(roleActions))
      await transaction.$executeRaw`INSERT INTO role(id,code) VALUES (${randomUUID()}::uuid,${roleCode}) ON CONFLICT(code) DO NOTHING`;
  });
  const mfa = application.get(MfaService);
  const catalog = application.get(CatalogService);
  const membership = application.get(MembershipService);
  const privileges = application.get(PrivilegesService);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  // One clock read: two would let the expiry land a millisecond past the
  // one-hour ceiling the bootstrap check enforces.
  const issuedAt = Date.now();
  const manifest = Buffer.from(
    JSON.stringify({
      ceremonyId: randomUUID(),
      operatorName:
        'Synthetic Simpsons University demo bootstrap (not human approval)',
      syntheticOnly: true,
      issuedAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + 3600000).toISOString(),
      approvers: accounts.slice(0, 2).map((account, index) => ({
        userId: account.userId,
        personId: account.personId,
        displayName: `Simpsons Synthetic ${account.role.replaceAll('_', ' ')} ${index + 1}`,
        delegations: ['ACADEMIC', 'SECURITY', 'PLATFORM'].map((family) => ({
          family,
          scopeType: 'UNIVERSITY',
          scopeId: '',
        })),
      })),
    }),
  );
  await bootstrapGovernance(
    client,
    manifest,
    sign(null, manifest, privateKey),
    publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  );
  const sessions = new Map<string, AuthenticatedMfa>();
  async function login(account: DemoAccount) {
    const current = sessions.get(account.userId);
    if (current) return current;
    const address = `synthetic-demo:${account.userId}`;
    const pending = await mfa.password(
      account.email,
      account.password,
      address,
    );
    // Use the previous accepted step so a human can immediately use the current
    // code from the credential file. Replay protection stays enabled.
    const result = await mfa.factor(
      pending,
      generateSync({
        secret: account.totpSeed,
        epoch: (Math.floor(Date.now() / 30000) - 1) * 30,
      }),
      'totp',
      address,
    );
    sessions.set(account.userId, result.authenticated);
    return result.authenticated;
  }
  const requester = await login(accounts[0]!);
  const approver = await login(accounts[1]!);
  const policyVersion = (await privileges.context(requester)).policyVersion;
  const granted = new Set<string>();
  async function grant(
    account: DemoAccount,
    scopeType: 'UNIVERSITY' | 'ORG_UNIT' | 'OFFERING',
    scopeId = '',
  ) {
    const key = `${account.userId}:${scopeType}:${scopeId}`;
    if (granted.has(key)) return;
    if (account.role === 'student')
      throw new Error('Student grants do not use privileged approvals.');
    const request = await privileges.request(requester, {
      targetUserId: account.userId,
      roleCode: account.role as keyof typeof privilegeRoles,
      scopeType,
      scopeId,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      policyVersion,
    });
    await privileges.decide(approver, request!.id, {
      decision: 'APPROVE',
      expectedVersion: request!.version,
      policyVersion,
    });
    sessions.delete(account.userId);
    account.scopeId = scopeId;
    granted.add(key);
  }
  const registryDirector = accounts[3]!;
  await grant(registryDirector, 'UNIVERSITY');
  const registry = await login(registryDirector);
  const university = (await catalog.createOrganization(registry, {
    kind: 'UNIVERSITY',
    code: 'SIMPSONS',
    name: 'Simpsons University',
  }))!;
  const faculties = [];
  const departments = [];
  for (const [index, name] of [
    'Science and Technology',
    'Arts and Social Sciences',
  ].entries()) {
    const faculty = (await catalog.createOrganization(registry, {
      kind: 'FACULTY',
      parentId: university.id,
      code: `SU-F${index + 1}`,
      name: `Faculty of ${name}`,
    }))!;
    faculties.push(faculty);
    for (const [departmentIndex, departmentName] of (index === 0
      ? ['Computing', 'Engineering']
      : ['Humanities', 'Social Sciences']
    ).entries()) {
      departments.push(
        (await catalog.createOrganization(registry, {
          kind: 'DEPARTMENT',
          parentId: faculty.id,
          code: `SU-D${index * 2 + departmentIndex + 1}`,
          name: `Department of ${departmentName}`,
        }))!,
      );
    }
  }
  const now = Date.now();
  const term = (await catalog.createTerm(registry, {
    code: 'SU-DEMO-CURRENT',
    name: 'Simpsons University current synthetic teaching term',
    startsAt: new Date(now - 30 * 86400000).toISOString(),
    endsAt: new Date(now + 90 * 86400000).toISOString(),
    timeZone: 'UTC',
  }))!;
  await catalog.updateTerm(registry, term.id, {
    status: 'ACTIVE',
    expectedVersion: term.version,
  });
  await catalog.createTerm(registry, {
    code: 'SU-DEMO-NEXT',
    name: 'Simpsons University next synthetic teaching term',
    startsAt: new Date(now + 100 * 86400000).toISOString(),
    endsAt: new Date(now + 200 * 86400000).toISOString(),
    timeZone: 'UTC',
  });
  const offerings = [];
  const courseTitles = [
    'Secure Software Design',
    'Networks and Privacy',
    'Sustainable Engineering',
    'Engineering Ethics',
    'Digital Humanities',
    'Academic Writing',
    'Public Policy',
    'Research Methods',
  ];
  for (const [index, title] of courseTitles.entries()) {
    const department = departments[Math.floor(index / 2)]!;
    const course = (await catalog.createCourse(registry, {
      departmentId: department.id,
      code: `SU-${100 + index}`,
      title,
      description:
        'Synthetic Simpsons University demonstration course; no real academic records.',
    }))!;
    const offering = (await catalog.createOffering(registry, {
      courseId: course.id,
      termId: term.id,
      sectionCode: 'A',
    }))!;
    await catalog.lifecycle(registry, offering.id, {
      to: 'OPEN',
      expectedVersion: offering.version,
    });
    offerings.push({ id: offering.id, departmentId: department.id, title });
  }
  // The two signed synthetic bootstrap actors already have their authority
  // roles. Every other staff grant uses normal request + independent decision.
  for (const [index, account] of accounts.slice(2, 60).entries()) {
    if (account === registryDirector) continue;
    const offering = offerings[index % offerings.length]!;
    if (
      ['instructor', 'teaching_assistant', 'course_coordinator'].includes(
        account.role,
      )
    )
      continue;
    if (account.role === 'content_officer')
      await grant(account, 'OFFERING', offering.id);
    else await grant(account, 'ORG_UNIT', offering.departmentId);
  }
  const students = accounts.filter((account) => account.role === 'student');
  const registrars = accounts.filter(
    (account) => account.role === 'registrar' && account !== registryDirector,
  );
  const instructors = accounts.filter(
    (account) => account.role === 'instructor',
  );
  const assistants = accounts.filter(
    (account) => account.role === 'teaching_assistant',
  );
  const coordinators = accounts.filter(
    (account) => account.role === 'course_coordinator',
  );
  // Give each offering an instructor, TA and independent coordinator. Some staff
  // teach more than one course, always with a separate exact offering grant.
  const duties = [];
  for (const [index, offering] of offerings.entries()) {
    const instructor = instructors[index % instructors.length]!;
    const assistant = assistants[index % assistants.length]!;
    const coordinator = coordinators[index % coordinators.length]!;
    for (const [account, duty] of [
      [instructor, 'INSTRUCTOR'],
      [assistant, 'TEACHING_ASSISTANT'],
      [coordinator, 'COORDINATOR'],
    ] as const) {
      if (account.scopeId !== offering.id)
        await grant(account, 'OFFERING', offering.id);
      await membership.assignTeaching(
        registry,
        offering.id,
        account.email,
        duty,
      );
    }
    // At least one ordinary registrar is delegated each department, with no
    // university-wide catalog or term authority.
    const registrar = registrars.find(
      (account) => account.scopeId === offering.departmentId,
    )!;
    if (!registrar) throw new Error('Missing department registrar.');
    duties.push({ offering, instructor, assistant, coordinator, registrar });
  }
  const enrollments = [];
  for (const [index, student] of students.entries()) {
    const duty = duties[index % duties.length]!;
    const enrollment = (await membership.enroll(
      await login(duty.registrar),
      duty.offering.id,
      student.email,
    ))!;
    await database.$transaction((transaction) =>
      persistRoleGrant(transaction, {
        id: randomUUID(),
        userId: student.userId,
        roleCode: 'student',
        scopeType: 'SELF',
        scopeId: '',
        actorId: null,
        bootstrap: 'synthetic-demo',
      }),
    );
    student.scopeId = duty.offering.id;
    enrollments.push({
      student,
      enrollmentId: enrollment.id,
      offeringId: duty.offering.id,
    });
  }
  return {
    universityId: university.id,
    faculties: faculties.map((value) => value.id),
    departments: departments.map((value) => value.id),
    offerings,
    duties,
    enrollments,
    login,
  };
}
