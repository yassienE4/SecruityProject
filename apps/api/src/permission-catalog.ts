const accountOwnerActions = [
  'account.activate',
  'mfa.enroll',
  'mfa.verify',
  'credential.change',
  'recovery_code.consume',
  'account.security.read',
  'session.logout',
  'session.revoke_all',
] as const;

export const roleActions = {
  student: [
    ...accountOwnerActions,
    'offering.read',
    'learning.read',
    'assignment.read',
    'extension.read',
    'attempt.upload',
    'attempt.read',
    'submission.download',
    'grade.read',
  ],
  instructor: [
    ...accountOwnerActions,
    'learning.read',
    'material.create',
    'material.edit',
    'material.publish',
    'announcement.create',
    'announcement.edit',
    'announcement.publish',
    'assignment.read',
    'assignment.draft.read',
    'assignment.create',
    'assignment.edit',
    'assignment.maximum.change',
    'extension.read',
    'extension.record',
    'submission.download',
    'marking.read',
    'grade.read',
    'grade.draft',
    'grade.publish',
    'amendment.request',
    'report.identifiable',
    'report.export',
    'grant.request',
  ],
  teaching_assistant: [
    ...accountOwnerActions,
    'learning.read',
    'assignment.read',
    'assignment.draft.read',
    'extension.read',
    'extension.record',
    'submission.download',
    'marking.read',
    'grade.read',
    'grade.draft',
    'grant.request',
  ],
  course_coordinator: [
    ...accountOwnerActions,
    'grade.approve',
    'amendment.request',
    'amendment.approve',
    'amendment.reject',
    'report.identifiable',
    'report.export',
    'grant.request',
  ],
  academic_manager: [
    ...accountOwnerActions,
    'grade.approve',
    'teaching.assign',
    'teaching.revoke',
    'report.aggregate',
    'report.identifiable',
    'report.export',
    'grant.request',
    'grant.approve',
  ],
  registrar: [
    ...accountOwnerActions,
    'invitation.create',
    'invitation.resend',
    'invitation.revoke',
    'organization.read',
    'catalog.read',
    'catalog.create',
    'catalog.update',
    'organization.create',
    'organization.update',
    'term.read',
    'term.create',
    'term.update',
    'offering.read',
    'offering.create',
    'offering.update',
    'offering.lifecycle',
    'enrollment.enroll',
    'enrollment.withdraw',
    'teaching.assign',
    'teaching.revoke',
    'grant.request',
  ],
  content_officer: [
    ...accountOwnerActions,
    'learning.read',
    'material.create',
    'material.edit',
    'material.publish',
    'announcement.create',
    'announcement.edit',
    'announcement.publish',
    'grant.request',
  ],
  student_support: [
    ...accountOwnerActions,
    'account.status.read',
    'recovery.initiate',
    'recovery.record',
    'recovery.read',
    'grant.request',
  ],
  platform_administrator: [
    ...accountOwnerActions,
    'platform.configure',
    // SRS M10-02: aggregate security dashboard; no record-level event access.
    'security.events.read',
    'grant.request',
    'grant.approve',
  ],
  security_officer: [
    ...accountOwnerActions,
    'security.events.read',
    'security.contain',
    'account.suspend',
    'account.close',
    'recovery.read',
    'grant.request',
    'grant.approve',
  ],
  auditor: [
    ...accountOwnerActions,
    'audit.read',
    'audit.export',
    'privacy.record',
    'privacy.read',
    'privacy.review',
    'retention.operate',
    'recovery.read',
    'grant.request',
  ],
  designated_authority: [
    ...accountOwnerActions,
    'recovery.approve',
    'recovery.read',
    'account.suspend',
    'account.close',
    'privacy.read',
    'privacy.review',
    'grant.request',
    'grant.approve',
  ],
} as const;

export function isRoleActionAllowed(role: string, action: string): boolean {
  if (!Object.hasOwn(roleActions, role)) return false;
  const eligibleActions: readonly string[] =
    roleActions[role as keyof typeof roleActions];
  return eligibleActions.includes(action);
}

export const positionMappings = [
  {
    titles: ['Chancellor', 'university president', 'rector', 'vice-chancellor'],
    eligibleRoles: ['academic_manager'],
    duty: 'Academic manager, oversight permission subset',
    restrictions:
      'University aggregate reporting only by default; named-record access separately justified',
  },
  {
    titles: ['Vice-president for education', 'pro-vice-chancellor academic'],
    eligibleRoles: ['academic_manager'],
    duty: 'Academic manager',
    restrictions:
      'Delegated academic organization scope; no automatic grade editing',
  },
  {
    titles: ['Vice-president for research', 'research director'],
    eligibleRoles: ['academic_manager'],
    duty: 'Academic manager only for documented teaching oversight; otherwise no additional access',
    restrictions: 'Research administration and research records excluded',
  },
  {
    titles: ['Vice-president for finance/administration'],
    eligibleRoles: [],
    duty: 'No additional LMS privilege',
    restrictions: 'Finance/payroll/business administration excluded',
  },
  {
    titles: ['Dean', 'vice-dean for education'],
    eligibleRoles: ['academic_manager'],
    duty: 'Academic manager',
    restrictions: 'Assigned faculty; explicit oversight/export permissions',
  },
  {
    titles: ['Head of department', 'deputy head'],
    eligibleRoles: ['academic_manager'],
    duty: 'Academic manager',
    restrictions: 'Assigned department only',
  },
  {
    titles: ['Program director', 'year lead', 'academic quality coordinator'],
    eligibleRoles: ['academic_manager', 'course_coordinator'],
    duty: 'Academic manager or course coordinator for the actual assigned duty',
    restrictions:
      'Program/offering scope; no automatic unrelated student-record access',
  },
  {
    titles: ['Module leader', 'course coordinator'],
    eligibleRoles: ['course_coordinator'],
    duty: 'Course coordinator',
    restrictions: 'Assigned offering; independent review restrictions',
  },
  {
    titles: [
      'Professor',
      'associate professor',
      'assistant professor',
      'lecturer',
    ],
    eligibleRoles: ['instructor'],
    duty: 'Instructor when assigned to teach',
    restrictions: 'Assigned offerings only; no automatic faculty-wide access',
  },
  {
    titles: ['Visiting lecturer', 'adjunct', 'teaching fellow'],
    eligibleRoles: ['instructor'],
    duty: 'Instructor with time-bounded assignment',
    restrictions: 'Same restrictions as permanent instructor',
  },
  {
    titles: [
      'Demonstrator',
      'teaching assistant',
      'tutor',
      'lab teaching assistant',
    ],
    eligibleRoles: ['teaching_assistant'],
    duty: 'Teaching assistant',
    restrictions: 'Assigned offerings; grade drafts, not publication',
  },
  {
    titles: ['Internal examiner', 'external examiner', 'second marker'],
    eligibleRoles: ['instructor', 'course_coordinator'],
    duty: 'Instructor or course coordinator according to approved assessment duty',
    restrictions:
      'Time-limited offering scope; no blanket guest access or self-approval',
  },
  {
    titles: ['Academic advisor', 'personal tutor'],
    eligibleRoles: ['academic_manager'],
    duty: 'Academic manager permission subset if explicitly needed; otherwise no additional privilege',
    restrictions:
      'Aggregate/basic approved advisory view only; individual grades require explicit authorization',
  },
  {
    titles: [
      'Undergraduate',
      'taught postgraduate',
      'research student taking modules',
    ],
    eligibleRoles: ['student'],
    duty: 'Student',
    restrictions: 'Self and active enrolled offerings',
  },
  {
    titles: ['Student representative', 'student-union officer'],
    eligibleRoles: ['student'],
    duty: 'Student only',
    restrictions: "Representative title grants no other students' records",
  },
  {
    titles: ['Registry director', 'registrar'],
    eligibleRoles: ['registrar'],
    duty: 'Registrar',
    restrictions:
      'Delegated registry scope; no grade-change authority by default',
  },
  {
    titles: ['Enrollment officer', 'academic affairs officer'],
    eligibleRoles: ['registrar'],
    duty: 'Registrar permission subset',
    restrictions: 'Enrollment/teaching administration within delegation',
  },
  {
    titles: ['Admissions officer'],
    eligibleRoles: ['registrar'],
    duty: 'Registrar provisioning subset where required',
    restrictions: 'Admission decisions/documents remain outside LMS scope',
  },
  {
    titles: ['Timetabling officer', 'examinations administrator'],
    eligibleRoles: ['registrar'],
    duty: 'Registrar scheduling/catalog subset where required',
    restrictions: 'No online exam/proctoring system or mark editing',
  },
  {
    titles: ['Student-services officer', 'account helpdesk agent'],
    eligibleRoles: ['student_support'],
    duty: 'Student support',
    restrictions:
      'Account status/recovery metadata; no submissions/grades/feedback',
  },
  {
    titles: ['Helpdesk supervisor'],
    eligibleRoles: ['student_support'],
    duty: 'Student support with approved recovery-review duty',
    restrictions:
      'Privileged recovery still requires independently eligible approver',
  },
  {
    titles: ['Disability-support officer', 'counselor', 'medical officer'],
    eligibleRoles: ['student_support'],
    duty: 'No extra academic-data access; student-support subset only for an explicit account-support duty',
    restrictions: 'No disability, health or counseling data module',
  },
  {
    titles: ['Librarian', 'learning-resource officer'],
    eligibleRoles: ['content_officer'],
    duty: 'Content officer',
    restrictions: 'Approved materials in assigned offerings; no student work',
  },
  {
    titles: ['Instructional designer', 'e-learning content editor'],
    eligibleRoles: ['content_officer'],
    duty: 'Content officer',
    restrictions:
      'Assigned learning resources; no assessment authority unless separately granted',
  },
  {
    titles: ['LMS application administrator'],
    eligibleRoles: ['platform_administrator'],
    duty: 'Platform administrator',
    restrictions:
      'Operational configuration; no application grade-editing/student-record role',
  },
  {
    titles: [
      'Systems administrator',
      'database administrator',
      'network engineer',
    ],
    eligibleRoles: ['platform_administrator'],
    duty: 'Named infrastructure operator; platform role only if separately required',
    restrictions:
      'Host/database capability separately governed; it is not constrained by pretending application RBAC stops root',
  },
  {
    titles: ['Information-security officer', 'incident responder'],
    eligibleRoles: ['security_officer'],
    duty: 'Security officer',
    restrictions:
      'Relevant events/containment/delegated access governance; no default coursework browsing',
  },
  {
    titles: ['Internal auditor', 'quality auditor'],
    eligibleRoles: ['auditor'],
    duty: 'Auditor',
    restrictions: 'Read-only scoped/minimized evidence; no mutations',
  },
  {
    titles: ['Data-protection/privacy officer'],
    eligibleRoles: ['auditor'],
    duty: 'Auditor/privacy duty subset plus documented real contact responsibility if formally appointed',
    restrictions:
      'Appointment/legal status not invented by LMS role; no automatic unrestricted records',
  },
  {
    titles: ['HR officer', 'recruitment officer', 'payroll officer'],
    eligibleRoles: [],
    duty: 'No additional LMS privilege',
    restrictions: 'Staff/HR/payroll records excluded',
  },
  {
    titles: [
      'Accountant',
      'bursar',
      'procurement officer',
      'scholarship finance officer',
    ],
    eligibleRoles: [],
    duty: 'No additional LMS privilege',
    restrictions: 'Payments/finance records excluded',
  },
  {
    titles: ['Legal officer', 'disciplinary officer', 'complaints officer'],
    eligibleRoles: [],
    duty: 'No additional privilege absent a specific authorized duty',
    restrictions:
      'Case-management records excluded; no general browsing entitlement',
  },
  {
    titles: [
      'Careers officer',
      'alumni officer',
      'marketing officer',
      'public-relations officer',
    ],
    eligibleRoles: [],
    duty: 'No additional LMS privilege',
    restrictions: 'CRM/alumni/employment data excluded',
  },
  {
    titles: [
      'Research administrator',
      'laboratory technician',
      'research assistant not teaching',
    ],
    eligibleRoles: [],
    duty: 'No additional privilege',
    restrictions:
      'Research/lab job does not imply teaching/student-record authority',
  },
  {
    titles: [
      'Facilities manager',
      'maintenance worker',
      'cleaner',
      'catering staff',
      'transport staff',
    ],
    eligibleRoles: [],
    duty: 'No additional LMS privilege',
    restrictions: 'No LMS operational/academic duty',
  },
  {
    titles: ['Campus security officer', 'receptionist', 'contractor', 'vendor'],
    eligibleRoles: [],
    duty: 'No additional LMS privilege',
    restrictions:
      'No public guest account; any exceptional support is separately approved and time-bounded',
  },
  {
    titles: ['Coursework assessor / project reviewer'],
    eligibleRoles: ['auditor'],
    duty: 'Auditor or synthetic test role appropriate to the agreed assessment',
    restrictions: 'Invited adult, scoped/time-limited; no real student records',
  },
] as const satisfies readonly {
  titles: readonly string[];
  eligibleRoles: readonly (keyof typeof roleActions)[];
  duty: string;
  restrictions: string;
}[];
