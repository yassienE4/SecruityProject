import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isRoleActionAllowed,
  positionMappings,
  roleActions,
} from '../../src/permission-catalog';

const roles = [
  'student',
  'instructor',
  'teaching_assistant',
  'course_coordinator',
  'academic_manager',
  'registrar',
  'content_officer',
  'student_support',
  'platform_administrator',
  'security_officer',
  'auditor',
  'designated_authority',
];

const actionEligibility: readonly [string, readonly string[]][] = [
  ['account.activate', roles],
  ['mfa.enroll', roles],
  ['mfa.verify', roles],
  ['credential.change', roles],
  ['recovery_code.consume', roles],
  ['account.security.read', roles],
  ['session.logout', roles],
  ['session.revoke_all', roles],
  ['invitation.create', ['registrar']],
  ['invitation.resend', ['registrar']],
  ['invitation.revoke', ['registrar']],
  ['account.status.read', ['student_support']],
  ['recovery.initiate', ['student_support']],
  ['recovery.record', ['student_support']],
  [
    'recovery.read',
    ['student_support', 'security_officer', 'auditor', 'designated_authority'],
  ],
  ['recovery.approve', ['designated_authority']],
  ['account.suspend', ['security_officer', 'designated_authority']],
  ['account.close', ['security_officer', 'designated_authority']],
  ['catalog.read', ['registrar']],
  ['catalog.create', ['registrar']],
  ['catalog.update', ['registrar']],
  ['organization.read', ['registrar']],
  ['organization.create', ['registrar']],
  ['organization.update', ['registrar']],
  ['term.read', ['registrar']],
  ['term.create', ['registrar']],
  ['term.update', ['registrar']],
  ['offering.create', ['registrar']],
  ['offering.update', ['registrar']],
  ['offering.lifecycle', ['registrar']],
  ['enrollment.enroll', ['registrar']],
  ['enrollment.withdraw', ['registrar']],
  ['teaching.assign', ['academic_manager', 'registrar']],
  ['teaching.revoke', ['academic_manager', 'registrar']],
  ['offering.read', ['student', 'registrar']],
  [
    'learning.read',
    ['student', 'instructor', 'teaching_assistant', 'content_officer'],
  ],
  ['material.create', ['instructor', 'content_officer']],
  ['material.edit', ['instructor', 'content_officer']],
  ['material.publish', ['instructor', 'content_officer']],
  ['announcement.create', ['instructor', 'content_officer']],
  ['announcement.edit', ['instructor', 'content_officer']],
  ['announcement.publish', ['instructor', 'content_officer']],
  ['assignment.read', ['student', 'instructor', 'teaching_assistant']],
  ['assignment.draft.read', ['instructor', 'teaching_assistant']],
  ['assignment.create', ['instructor']],
  ['assignment.edit', ['instructor']],
  ['assignment.maximum.change', ['instructor']],
  ['extension.read', ['student', 'instructor', 'teaching_assistant']],
  ['extension.record', ['instructor', 'teaching_assistant']],
  ['attempt.upload', ['student']],
  ['attempt.read', ['student']],
  ['submission.download', ['student', 'instructor', 'teaching_assistant']],
  ['marking.read', ['instructor', 'teaching_assistant']],
  ['grade.read', ['student', 'instructor', 'teaching_assistant']],
  ['grade.draft', ['instructor', 'teaching_assistant']],
  ['grade.publish', ['instructor']],
  ['grade.approve', ['course_coordinator', 'academic_manager']],
  ['amendment.request', ['instructor', 'course_coordinator']],
  ['amendment.approve', ['course_coordinator']],
  ['amendment.reject', ['course_coordinator']],
  ['report.aggregate', ['academic_manager']],
  [
    'report.identifiable',
    ['instructor', 'course_coordinator', 'academic_manager'],
  ],
  ['report.export', ['instructor', 'course_coordinator', 'academic_manager']],
  ['grant.request', roles.filter((role) => role !== 'student')],
  [
    'grant.approve',
    [
      'academic_manager',
      'platform_administrator',
      'security_officer',
      'designated_authority',
    ],
  ],
  ['security.events.read', ['platform_administrator', 'security_officer']],
  ['security.contain', ['security_officer']],
  ['audit.read', ['auditor']],
  ['audit.export', ['auditor']],
  ['platform.configure', ['platform_administrator']],
  ['privacy.record', ['auditor']],
  ['privacy.read', ['auditor', 'designated_authority']],
  ['privacy.review', ['auditor', 'designated_authority']],
  ['retention.operate', ['auditor']],
];

describe('role/action eligibility, not a persisted access grant', () => {
  it('contains exactly the approved roles and finite semantic actions', () => {
    expect(Object.keys(roleActions)).toEqual(roles);
    expect([...new Set(Object.values(roleActions).flat())].sort()).toEqual(
      actionEligibility.map(([action]) => action).sort(),
    );
    for (const actions of Object.values(roleActions)) {
      expect(new Set(actions).size).toBe(actions.length);
      for (const action of actions) {
        expect(action).toMatch(/^[a-z_]+(?:\.[a-z_]+)+$/);
      }
    }
  });

  it.each(actionEligibility)(
    'checks every approved role for %s',
    (action, eligibleRoles) => {
      for (const role of roles) {
        expect({
          role,
          action,
          allowed: isRoleActionAllowed(role, action),
        }).toEqual({
          role,
          action,
          allowed: eligibleRoles.includes(role),
        });
      }
    },
  );

  it.each([
    '',
    'unknown',
    '*',
    'Student',
    ' student',
    'student ',
    '__proto__',
    'constructor',
    'toString',
    'hasOwnProperty',
  ])('denies unknown or non-exact role %j', (role) => {
    for (const [action] of actionEligibility) {
      expect(isRoleActionAllowed(role, action)).toBe(false);
    }
  });

  it.each([
    '',
    'unknown',
    '*',
    'grade.*',
    'Grade.read',
    ' grade.read',
    'grade.read ',
    '__proto__',
    'constructor',
    'toString',
    'host.restore',
    'bootstrap.execute',
    'worker.scan',
  ])('denies unknown, wildcard and non-application action %j', (action) => {
    for (const role of roles) {
      expect(isRoleActionAllowed(role, action)).toBe(false);
    }
  });

  it.each(['student_support', 'platform_administrator'])(
    'denies every academic action for %s',
    (role) => {
      const academicActions = actionEligibility
        .map(([action]) => action)
        .filter((action) =>
          /^(catalog|organization|term|offering|enrollment|teaching|learning|material|announcement|assignment|extension|attempt|submission|marking|grade|amendment|report)\./.test(
            action,
          ),
        );
      expect(academicActions.length).toBeGreaterThan(30);
      for (const action of academicActions) {
        expect(isRoleActionAllowed(role, action)).toBe(false);
      }
    },
  );

  it('allows TA drafting and explicitly delegated extensions but never publication or approval', () => {
    expect(isRoleActionAllowed('teaching_assistant', 'grade.draft')).toBe(true);
    expect(isRoleActionAllowed('teaching_assistant', 'extension.record')).toBe(
      true,
    );
    for (const [action] of actionEligibility) {
      if (/\.(publish|approve|reject)$/.test(action)) {
        expect(isRoleActionAllowed('teaching_assistant', action)).toBe(false);
      }
    }
  });

  it('does not turn oversight, resource publication or approval roles into marking authority', () => {
    for (const role of [
      'course_coordinator',
      'academic_manager',
      'registrar',
      'content_officer',
      'student_support',
      'platform_administrator',
      'security_officer',
      'auditor',
      'designated_authority',
    ]) {
      expect(isRoleActionAllowed(role, 'grade.draft')).toBe(false);
      expect(isRoleActionAllowed(role, 'grade.publish')).toBe(false);
      expect(isRoleActionAllowed(role, 'submission.download')).toBe(false);
    }
    expect(isRoleActionAllowed('academic_manager', 'grade.read')).toBe(false);
    expect(isRoleActionAllowed('content_officer', 'assignment.read')).toBe(
      false,
    );
  });
});

const positionRoleEligibility: readonly (readonly string[])[] = [
  ['academic_manager'],
  ['academic_manager'],
  ['academic_manager'],
  [],
  ['academic_manager'],
  ['academic_manager'],
  ['academic_manager', 'course_coordinator'],
  ['course_coordinator'],
  ['instructor'],
  ['instructor'],
  ['teaching_assistant'],
  ['instructor', 'course_coordinator'],
  ['academic_manager'],
  ['student'],
  ['student'],
  ['registrar'],
  ['registrar'],
  ['registrar'],
  ['registrar'],
  ['student_support'],
  ['student_support'],
  ['student_support'],
  ['content_officer'],
  ['content_officer'],
  ['platform_administrator'],
  ['platform_administrator'],
  ['security_officer'],
  ['auditor'],
  ['auditor'],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  ['auditor'],
];

describe('finite position-to-duty catalog', () => {
  it('preserves every original position row, title, duty and restriction exactly', () => {
    const document = readFileSync(
      resolve(__dirname, '../../../../docs/position-map.md'),
      'utf8',
    );
    const rows = document
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('| ') &&
          !line.startsWith('| Position') &&
          !line.startsWith('| ---'),
      )
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    expect(rows).toHaveLength(37);
    expect(positionMappings).toHaveLength(rows.length);
    expect(positionRoleEligibility).toHaveLength(rows.length);
    rows.forEach(([titles, duty, restrictions], index) => {
      expect(positionMappings[index]).toEqual({
        titles: titles!.split('; '),
        eligibleRoles: positionRoleEligibility[index],
        duty,
        restrictions,
      });
    });
  });

  it('uses only approved roles and rejects titles that are not canonical role names', () => {
    const titles = positionMappings.flatMap((mapping) => [...mapping.titles]);
    expect(new Set(titles).size).toBe(titles.length);
    for (const mapping of positionMappings) {
      for (const role of mapping.eligibleRoles) expect(roles).toContain(role);
      for (const title of mapping.titles) {
        if (roles.includes(title)) continue;
        for (const [action] of actionEligibility) {
          expect(isRoleActionAllowed(title, action)).toBe(false);
        }
      }
    }
  });

  it.each(
    positionMappings.filter((mapping) => mapping.eligibleRoles.length === 0),
  )(
    'keeps no-extra-access positions in $titles without an eligible role',
    (mapping) => {
      expect(mapping.eligibleRoles).toEqual([]);
      expect(mapping.duty).toMatch(/^No additional/);
    },
  );

  it('retains conditional appointments instead of granting authority by seniority or title', () => {
    expect(positionMappings[0]).toMatchObject({
      eligibleRoles: ['academic_manager'],
      restrictions:
        'University aggregate reporting only by default; named-record access separately justified',
    });
    expect(positionMappings[21]).toMatchObject({
      eligibleRoles: ['student_support'],
      duty: 'No extra academic-data access; student-support subset only for an explicit account-support duty',
    });
    expect(positionMappings[25]).toMatchObject({
      eligibleRoles: ['platform_administrator'],
      duty: 'Named infrastructure operator; platform role only if separately required',
    });
    expect(positionMappings[28]).toMatchObject({
      eligibleRoles: ['auditor'],
      restrictions:
        'Appointment/legal status not invented by LMS role; no automatic unrestricted records',
    });
    expect(
      positionMappings.some((mapping) =>
        (mapping.eligibleRoles as readonly string[]).includes(
          'designated_authority',
        ),
      ),
    ).toBe(false);
  });
});
