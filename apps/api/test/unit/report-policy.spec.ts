import {
  REPORT_KIND,
  coarseCell,
  coarseRemainder,
  renderRosterCsv,
  reportAssignmentQuerySchema,
  reportExportCreateSchema,
  reportRosterQuerySchema,
  reportRequirement,
  smallCohortThreshold,
  type RosterRow,
} from '../../src/report-policy';
import { privilegePermissionKind } from '../../src/privilege-policy';
import { isRoleActionAllowed } from '../../src/permission-catalog';

function rosterRow(overrides: Partial<RosterRow> = {}): RosterRow {
  return {
    personId: '10000000-0000-4000-8000-000000000001',
    displayName: 'Synthetic Student',
    publishedRevision: 2,
    score: 85,
    maximumScore: 100,
    publishedAt: '2026-10-20T10:00:00.000Z',
    amended: true,
    revisionCount: 2,
    ...overrides,
  };
}

describe('report policy: the reviewed vocabulary', () => {
  test('reporting is its own resource kind, so no other grant shape can be substituted', () => {
    // `privilegePermissionKind()` is the one place a grant is minted. If
    // reporting projected to `governance` (the fall-through), a governance grant
    // would be silently accepted by a report predicate and vice versa. Neither
    // is intended.
    expect(privilegePermissionKind('report.aggregate')).toBe(REPORT_KIND);
    expect(privilegePermissionKind('report.identifiable')).toBe(REPORT_KIND);
    expect(privilegePermissionKind('report.export')).toBe(REPORT_KIND);
    expect(REPORT_KIND).toBe('report');
  });

  test('support, platform, auditor and content roles hold no reporting action', () => {
    for (const action of [
      'report.aggregate',
      'report.identifiable',
      'report.export',
    ]) {
      for (const role of [
        'student_support',
        'platform_administrator',
        'auditor',
        'content_officer',
        'security_officer',
        'registrar',
        'designated_authority',
        'student',
      ])
        expect(isRoleActionAllowed(role, action)).toBe(false);
    }
    // Aggregate oversight is a manager action; identifiable rows and export are
    // the academic report audience.
    expect(isRoleActionAllowed('academic_manager', 'report.aggregate')).toBe(
      true,
    );
    for (const role of ['instructor', 'course_coordinator', 'academic_manager'])
      expect(isRoleActionAllowed(role, 'report.identifiable')).toBe(true);
  });

  test('the requirement text states the limit rather than promising anonymity', () => {
    expect(reportRequirement).toMatch(/small cohort/i);
    expect(reportRequirement).toMatch(/not anonymous/i);
  });
});

describe('report policy: small-cohort coarsening', () => {
  test('a count strictly below the threshold is suppressed, never shown', () => {
    for (const value of [0, 1, 4])
      expect(coarseCell(value)).toEqual({ suppressed: true, value: null });
    expect(smallCohortThreshold).toBe(5);
  });

  test('a count at the threshold is shown, so the boundary is inclusive upward', () => {
    expect(coarseCell(5)).toEqual({ suppressed: false, value: 5 });
    expect(coarseCell(40)).toEqual({ suppressed: false, value: 40 });
  });

  test('a derived cell is suppressed when either input is, rather than differenced', () => {
    // 10 - 3 would recover the hidden 3, so a derived cell is published only when
    // every input is publishable. This is the rule that stops the suppression
    // being undone by arithmetic inside one response.
    expect(
      coarseRemainder({ total: coarseCell(10), part: coarseCell(3) }),
    ).toEqual({ suppressed: true, value: null });
    expect(
      coarseRemainder({ total: coarseCell(10), part: coarseCell(6) }),
    ).toEqual({ suppressed: false, value: 4 });
  });

  test('a nonsense count is refused rather than coarsened into a plausible number', () => {
    expect(() => coarseCell(-1)).toThrow(/count/);
    expect(() => coarseCell(2.5)).toThrow(/count/);
    expect(() => coarseCell(Number.NaN)).toThrow(/count/);
  });
});

describe('report policy: supported export encoding', () => {
  test('every cell is quoted and an embedded quote is doubled', () => {
    const csv = renderRosterCsv([
      rosterRow({ displayName: 'A "quoted" name' }),
    ]);
    expect(csv).toContain('"A ""quoted"" name"');
  });

  test('a formula-shaped value cannot become a spreadsheet formula', () => {
    for (const hostile of [
      '=HYPERLINK("http://example.invalid")',
      '+1+1',
      '-1+1',
      '@SUM(A1)',
      '\tcmd',
      '\rcmd',
    ]) {
      const csv = renderRosterCsv([rosterRow({ displayName: hostile })]);
      // The value is neutralised by a leading apostrophe and never emitted as a
      // first character a spreadsheet would evaluate.
      expect(csv).toContain(`"'${hostile.replace(/"/g, '""')}"`);
      expect(csv).not.toMatch(/[,\r\n]"[=+\-@\t]/);
    }
  });

  test('the header is fixed, the line ending is CRLF and an empty roster is a header only', () => {
    expect(renderRosterCsv([])).toBe(
      [
        'personId',
        'displayName',
        'publishedRevision',
        'score',
        'maximumScore',
        'publishedAt',
        'amended',
        'revisionCount',
      ].join(',') + '\r\n',
    );
    const csv = renderRosterCsv([rosterRow()]);
    expect(csv.split('\r\n')).toHaveLength(3);
    expect(csv).toContain(
      '"2","85","100","2026-10-20T10:00:00.000Z","true","2"',
    );
  });

  test('an unpublished student is rendered as empty cells, not as a zero mark', () => {
    const csv = renderRosterCsv([
      rosterRow({
        publishedRevision: null,
        score: null,
        maximumScore: null,
        publishedAt: null,
        amended: false,
        revisionCount: 0,
      }),
    ]);
    // A zero would be a real mark; unreleased work is absent.
    expect(csv).toContain('"","","","","false","0"');
    expect(csv).not.toContain('"0","0"');
  });
});

describe('report policy: strict bounded input', () => {
  test('the assignment report query accepts only a bounded cursor and limit', () => {
    expect(reportAssignmentQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(reportAssignmentQuerySchema.parse({ limit: '50' })).toEqual({
      limit: 50,
    });
    for (const body of [
      { limit: 0 },
      { limit: 51 },
      { limit: '2.5' },
      { after: 'not-a-uuid' },
      { offeringId: '10000000-0000-4000-8000-000000000001' },
    ])
      expect(reportAssignmentQuerySchema.safeParse(body).success).toBe(false);
  });

  test('the roster query names exactly one assignment and nothing else', () => {
    const assignmentId = '10000000-0000-4000-8000-000000000001';
    expect(reportRosterQuerySchema.parse({ assignmentId, limit: '5' })).toEqual(
      { assignmentId, limit: 5 },
    );
    for (const body of [
      {},
      { assignmentId: 'nope' },
      { assignmentId, personId: assignmentId },
      { assignmentId, offeringId: assignmentId },
    ])
      expect(reportRosterQuerySchema.safeParse(body).success).toBe(false);
  });

  test('an export names one supported view and one assignment, never a format or scope', () => {
    const assignmentId = '10000000-0000-4000-8000-000000000001';
    expect(
      reportExportCreateSchema.parse({
        view: 'ASSESSMENT_ROSTER',
        assignmentId,
      }),
    ).toEqual({ view: 'ASSESSMENT_ROSTER', assignmentId });
    for (const body of [
      {},
      { view: 'ANYTHING_GOES', assignmentId },
      { view: 'ASSESSMENT_ROSTER', assignmentId, format: 'xlsx' },
      { view: 'ASSESSMENT_ROSTER', assignmentId, offeringId: assignmentId },
      { view: 'ASSESSMENT_ROSTER', assignmentId, personIds: [assignmentId] },
      { view: 'ASSESSMENT_ROSTER', assignmentId, limit: '1' },
    ])
      expect(reportExportCreateSchema.safeParse(body).success).toBe(false);
  });
});
