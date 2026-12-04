import {
  gradePublishSchema,
  gradeResultQuerySchema,
  publicationReadiness,
  publishedResultDescription,
} from '../../src/publication-policy';

const assignmentId = '10000000-0000-4000-8000-000000000001';
const attemptId = '10000000-0000-4000-8000-000000000003';
const otherAttemptId = '10000000-0000-4000-8000-000000000005';

const deadline = new Date('2027-01-15T23:59:00.000Z');
const afterDeadline = new Date('2027-01-16T00:00:01.000Z');

function readiness(overrides: Record<string, unknown> = {}) {
  return publicationReadiness({
    now: afterDeadline,
    effectiveDeadline: deadline,
    alreadyPublished: false,
    draft: {
      binding: { eligibilityVersion: 4, maximumScore: 100 },
      attemptId,
      score: 72,
      confirmedAt: new Date('2027-01-14T10:00:00.000Z'),
      approvedAt: new Date('2027-01-14T12:00:00.000Z'),
    },
    current: { eligibilityVersion: 4, maximumScore: 100 },
    eligibleAttemptId: attemptId,
    publicationHeld: false,
    ...overrides,
  });
}

function publishBody(overrides: Record<string, unknown> = {}) {
  return {
    expectedEligibilityVersion: 4,
    expectedMaximumScore: 100,
    expectedVersion: 2,
    ...overrides,
  };
}

describe('publication policy', () => {
  it('accepts the exact strict publish shape and nothing wider', () => {
    expect(gradePublishSchema.safeParse(publishBody()).success).toBe(true);
    // The published value is the stored draft's; a caller cannot name a score, an
    // attempt, a student, feedback or a publication instant.
    for (const extra of [
      { score: 100 },
      { attemptId },
      { personId: assignmentId },
      { enrollmentId: assignmentId },
      { feedback: 'invented' },
      { publishedAt: '2027-01-16T00:00:00.000Z' },
      { maximumScore: 100 },
      { revision: 2 },
    ]) {
      expect(gradePublishSchema.safeParse(publishBody(extra)).success).toBe(
        false,
      );
    }
    for (const missing of [
      'expectedEligibilityVersion',
      'expectedMaximumScore',
      'expectedVersion',
    ]) {
      const body: Record<string, unknown> = publishBody();
      delete body[missing];
      expect(gradePublishSchema.safeParse(body).success).toBe(false);
    }
    // Bounded integers only; a negative revision or a zero denominator is refused.
    expect(
      gradePublishSchema.safeParse(publishBody({ expectedVersion: -1 }))
        .success,
    ).toBe(false);
    expect(
      gradePublishSchema.safeParse(publishBody({ expectedMaximumScore: 0 }))
        .success,
    ).toBe(false);
    expect(
      gradePublishSchema.safeParse(
        publishBody({ expectedMaximumScore: 10_001 }),
      ).success,
    ).toBe(false);
  });

  it('accepts only a bounded own-results query', () => {
    expect(gradeResultQuerySchema.parse({}).limit).toBe(20);
    expect(gradeResultQuerySchema.parse({ limit: '50' }).limit).toBe(50);
    for (const query of [
      { limit: '0' },
      { limit: '51' },
      { assignmentId: 'nope' },
      { personId: assignmentId },
      { order: 'score' },
    ])
      expect(gradeResultQuerySchema.safeParse(query).success).toBe(false);
    expect(gradeResultQuerySchema.parse({ assignmentId }).assignmentId).toBe(
      assignmentId,
    );
  });

  it('is ready only when every publication condition holds', () => {
    const ready = readiness();
    expect(ready.ready).toBe(true);
    expect(ready.blockers).toEqual([]);
    expect(ready.description).toMatch(/Every publication condition is met/);
  });

  it('refuses publication before the effective deadline has passed', () => {
    // The deadline instant itself is not "passed": a student may still submit at
    // the last accepted instant, so equality is a blocker.
    for (const now of [deadline, new Date(deadline.getTime() - 1)]) {
      const result = readiness({ now });
      expect(result.ready).toBe(false);
      expect(result.blockers).toEqual(['EFFECTIVE_DEADLINE_NOT_PASSED']);
      expect(result.description).toMatch(/effective deadline has not passed/);
    }
    // One millisecond later it is passed.
    expect(readiness({ now: new Date(deadline.getTime() + 1) }).ready).toBe(
      true,
    );
  });

  it('refuses publication while a relevant timely scan is unresolved', () => {
    const held = readiness({ publicationHeld: true });
    expect(held.ready).toBe(false);
    expect(held.blockers).toEqual(['PUBLICATION_HELD']);
    expect(held.description).toMatch(/unresolved scan/);
  });

  it('refuses a stale draft, a changed maximum and an out-of-range score', () => {
    const revision = readiness({
      current: { eligibilityVersion: 5, maximumScore: 100 },
    });
    expect(revision.blockers).toEqual(['STALE_ELIGIBILITY_REVISION']);

    const maximum = readiness({
      current: { eligibilityVersion: 4, maximumScore: 50 },
    });
    expect(maximum.blockers).toEqual([
      'STALE_MAXIMUM_SCORE',
      'SCORE_OUTSIDE_MAXIMUM',
    ]);

    const both = readiness({
      current: { eligibilityVersion: 5, maximumScore: 50 },
    });
    expect(both.blockers).toEqual([
      'STALE_ELIGIBILITY_REVISION',
      'STALE_MAXIMUM_SCORE',
      'SCORE_OUTSIDE_MAXIMUM',
    ]);

    // A denominator that changed but still contains the score is a stale
    // maximum, not a range failure.
    const widerMaximum = readiness({
      current: { eligibilityVersion: 5, maximumScore: 120 },
    });
    expect(widerMaximum.blockers).toEqual([
      'STALE_ELIGIBILITY_REVISION',
      'STALE_MAXIMUM_SCORE',
    ]);
  });

  it('never silently rebinds to another attempt', () => {
    const moved = readiness({ eligibleAttemptId: otherAttemptId });
    expect(moved.blockers).toEqual(['DRAFT_ATTEMPT_NOT_SELECTED']);
    // ...and no eligible attempt at all is its own reason.
    expect(readiness({ eligibleAttemptId: null }).blockers).toEqual([
      'NO_ELIGIBLE_ATTEMPT',
    ]);
  });

  it('requires a confirmed draft and refuses a second publication', () => {
    expect(
      readiness({
        draft: {
          binding: { eligibilityVersion: 4, maximumScore: 100 },
          attemptId,
          score: 72,
          confirmedAt: null,
          approvedAt: null,
        },
      }).blockers,
    ).toEqual(['DRAFT_NOT_CONFIRMED']);
    // SRS M03-03: a confirmed draft still needs independent approval.
    expect(
      readiness({
        draft: {
          binding: { eligibilityVersion: 4, maximumScore: 100 },
          attemptId,
          score: 72,
          confirmedAt: new Date('2027-01-14T10:00:00.000Z'),
          approvedAt: null,
        },
      }).blockers,
    ).toEqual(['DRAFT_NOT_APPROVED']);
    expect(readiness({ draft: null }).blockers).toEqual(['NO_DRAFT']);
    expect(readiness({ alreadyPublished: true }).blockers).toEqual([
      'ALREADY_PUBLISHED',
    ]);
  });

  it('reports every blocker at once, in a stable order', () => {
    const all = readiness({
      now: deadline,
      alreadyPublished: true,
      draft: null,
      eligibleAttemptId: null,
      publicationHeld: true,
    });
    expect(all.blockers).toEqual([
      'ALREADY_PUBLISHED',
      'NO_DRAFT',
      'EFFECTIVE_DEADLINE_NOT_PASSED',
      'PUBLICATION_HELD',
    ]);
    // The description names each distinct reason rather than a generic failure.
    expect(all.description.split('. ').length).toBeGreaterThan(2);
  });

  it('describes a published result as final without mentioning drafts', () => {
    const first = publishedResultDescription({
      revision: 1,
      maximumScore: 100,
    });
    expect(first).toMatch(/published result out of 100/);
    expect(first).toMatch(/final/);
    expect(first).not.toMatch(/draft/i);
    expect(
      publishedResultDescription({ revision: 2, maximumScore: 100 }),
    ).toMatch(/published revision 2/);
  });
});
