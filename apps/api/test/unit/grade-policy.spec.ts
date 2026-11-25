import {
  draftFeedbackSchema,
  draftScoreInRange,
  draftScoreSchema,
  draftStaleness,
  gradeAssignmentQuerySchema,
  gradeDraftConfirmSchema,
  gradeDraftCreateSchema,
  gradeDraftUpdateSchema,
  staleDraftDescription,
} from '../../src/grade-policy';

const assignmentId = '10000000-0000-4000-8000-000000000001';
const enrollmentId = '10000000-0000-4000-8000-000000000002';
const attemptId = '10000000-0000-4000-8000-000000000003';
const offeringId = '10000000-0000-4000-8000-000000000004';

function draft(overrides: Record<string, unknown> = {}) {
  return {
    assignmentId,
    enrollmentId,
    attemptId,
    score: 72,
    feedback: 'Sound analysis; cite the primary source next time.',
    expectedEligibilityVersion: 3,
    expectedMaximumScore: 100,
    ...overrides,
  };
}

describe('grade draft policy', () => {
  it('accepts the exact strict create shape and nothing wider', () => {
    expect(gradeDraftCreateSchema.safeParse(draft()).success).toBe(true);
    // An omitted feedback is an empty draft note, not a validation error.
    const noFeedback = gradeDraftCreateSchema.parse(
      draft({ feedback: undefined }),
    );
    expect(noFeedback.feedback).toBe('');

    // Every field the API does not own is refused rather than ignored: an author
    // cannot name the grade container, the person, the eligibility version to
    // store, or a publication/sign-off state.
    for (const extra of [
      { gradeId: assignmentId },
      { personId: assignmentId },
      { eligibilityVersion: 2 },
      { maximumScore: 100 },
      { version: 4 },
      { createdBy: assignmentId },
      { confirmedBy: assignmentId },
      { confirmedAt: new Date().toISOString() },
      { publishedAt: new Date().toISOString() },
      { status: 'PUBLISHED' },
    ]) {
      expect(gradeDraftCreateSchema.safeParse(draft(extra)).success).toBe(
        false,
      );
    }
    // The binding statements are mandatory: a draft may not be written without
    // naming the revision and denominator it was authored against.
    for (const missing of [
      'assignmentId',
      'enrollmentId',
      'attemptId',
      'score',
      'expectedEligibilityVersion',
      'expectedMaximumScore',
    ]) {
      const body = draft();
      delete (body as Record<string, unknown>)[missing];
      expect(gradeDraftCreateSchema.safeParse(body).success).toBe(false);
    }
  });

  it('bounds drafts in integer score units and rejects a non-integer or out-of-range mark', () => {
    expect(draftScoreSchema.safeParse(0).success).toBe(true);
    expect(draftScoreSchema.safeParse(10_000).success).toBe(true);
    // A string score is refused rather than coerced: coercion would turn a
    // malformed body into a plausible mark.
    for (const bad of [-1, 10_001, 7.5, Number.NaN, '85', 'eighty', null])
      expect(draftScoreSchema.safeParse(bad).success).toBe(false);

    // The effective bound is the assignment's own maximum, re-checked per write.
    expect(draftScoreInRange(100, 100)).toBe(true);
    expect(draftScoreInRange(0, 100)).toBe(true);
    expect(draftScoreInRange(101, 100)).toBe(false);
    expect(draftScoreInRange(40, 30)).toBe(false);
    expect(draftScoreInRange(5.5, 100)).toBe(false);
    expect(draftScoreInRange(-1, 100)).toBe(false);
  });

  it('keeps feedback plain text and bounded without stripping hostile characters', () => {
    expect(draftFeedbackSchema.safeParse('').success).toBe(true);
    expect(draftFeedbackSchema.safeParse('x'.repeat(4000)).success).toBe(true);
    expect(draftFeedbackSchema.safeParse('x'.repeat(4001)).success).toBe(false);
    // Markup is preserved as literal text: the API never sanitises it into HTML,
    // and no renderer is allowed to promote it. Rejecting it would silently edit
    // an author's words, so it is accepted and stored verbatim.
    expect(
      draftFeedbackSchema.parse('<script>alert(1)</script> & "quotes"'),
    ).toBe('<script>alert(1)</script> & "quotes"');
    // C0 controls (other than tab/newline/CR) and DEL are refused, not stripped.
    for (const bad of ['ring\u0007', 'nul\u0000', 'del\u007f', 'vt\u000b'])
      expect(draftFeedbackSchema.safeParse(bad).success).toBe(false);
    expect(draftFeedbackSchema.safeParse('line\nnext\tcolumn').success).toBe(
      true,
    );
  });

  it('requires a versioned, bounded update that actually changes something', () => {
    expect(
      gradeDraftUpdateSchema.safeParse({
        score: 81,
        expectedEligibilityVersion: 3,
        expectedMaximumScore: 100,
        expectedVersion: 1,
      }).success,
    ).toBe(true);
    // An update with no changed field is refused rather than treated as a no-op
    // version bump.
    expect(
      gradeDraftUpdateSchema.safeParse({
        expectedEligibilityVersion: 3,
        expectedMaximumScore: 100,
        expectedVersion: 1,
      }).success,
    ).toBe(false);
    // The concurrency token and the bound revisions are mandatory.
    expect(gradeDraftUpdateSchema.safeParse({ score: 81 }).success).toBe(false);
    // A confirmed state is not writable through the edit body.
    expect(
      gradeDraftUpdateSchema.safeParse({
        score: 81,
        expectedEligibilityVersion: 3,
        expectedMaximumScore: 100,
        expectedVersion: 1,
        confirmedBy: assignmentId,
      }).success,
    ).toBe(false);
  });

  it('derives staleness from the two stored revisions and never from a flag', () => {
    const current = { eligibilityVersion: 4, maximumScore: 100 };
    expect(
      draftStaleness({ eligibilityVersion: 4, maximumScore: 100 }, current),
    ).toBeNull();
    // A newly eligible attempt (or a scan verdict, or an extension change) moves
    // the shared revision: the draft is stale and needs explicit revalidation.
    expect(
      draftStaleness({ eligibilityVersion: 3, maximumScore: 100 }, current),
    ).toBe('REVISION_CHANGED');
    // A pre-publication denominator change invalidates range checks.
    expect(
      draftStaleness({ eligibilityVersion: 4, maximumScore: 20 }, current),
    ).toBe('MAXIMUM_CHANGED');
    expect(
      draftStaleness({ eligibilityVersion: 3, maximumScore: 20 }, current),
    ).toBe('REVISION_AND_MAXIMUM_CHANGED');
    // `current` carries this student's floor. A draft bound above it has only been
    // passed by classmates' events, which do not make it stale (#44, F13).
    expect(
      draftStaleness({ eligibilityVersion: 5, maximumScore: 100 }, current),
    ).toBeNull();

    expect(staleDraftDescription(null)).toMatch(/Bound to the current/);
    expect(staleDraftDescription('REVISION_CHANGED')).toMatch(/^Stale:/);
    expect(staleDraftDescription('MAXIMUM_CHANGED')).toMatch(/new maximum/);
    expect(staleDraftDescription('REVISION_AND_MAXIMUM_CHANGED')).toMatch(
      /^Stale:/,
    );
  });

  it('accepts only the strict sign-off and listing shapes', () => {
    expect(
      gradeDraftConfirmSchema.safeParse({
        expectedEligibilityVersion: 3,
        expectedMaximumScore: 100,
        expectedVersion: 2,
      }).success,
    ).toBe(true);
    expect(
      gradeDraftConfirmSchema.safeParse({ expectedVersion: 2 }).success,
    ).toBe(false);
    expect(
      gradeDraftConfirmSchema.safeParse({
        expectedEligibilityVersion: 3,
        expectedMaximumScore: 100,
        expectedVersion: 2,
        publish: true,
      }).success,
    ).toBe(false);

    expect(gradeAssignmentQuerySchema.safeParse({}).success).toBe(true);
    expect(
      gradeAssignmentQuerySchema.safeParse({
        offeringId,
        limit: '10',
      }).success,
    ).toBe(true);
    for (const bad of ['limit=0', 'limit=51', 'assignmentId=nope'])
      expect(
        gradeAssignmentQuerySchema.safeParse(
          Object.fromEntries(new URLSearchParams(bad)),
        ).success,
      ).toBe(false);
    expect(
      gradeAssignmentQuerySchema.safeParse({ order: 'score' }).success,
    ).toBe(false);
  });
});
