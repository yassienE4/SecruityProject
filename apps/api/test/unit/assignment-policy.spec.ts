import {
  assignmentMutationAllowed,
  assignmentUpdateSchema,
  assignmentCreateSchema,
  deadlineFrozen,
  effectiveDeadline,
  extensionCreateSchema,
  formatInstant,
  isIanaTimeZone,
  maximumFrozen,
  maxScoreSchema,
  minimumScore,
  maximumScore,
  postPublicationEditAllowed,
} from '../../src/assignment-policy';

describe('assignment and extension policy', () => {
  it('bounds the maximum score as an integer, never a float', () => {
    expect(maxScoreSchema.safeParse(100).success).toBe(true);
    expect(maxScoreSchema.safeParse('100').success).toBe(true);
    for (const rejected of [0, -1, maximumScore + 1, 1.5, '1.5', 'ten', 'NaN'])
      expect(maxScoreSchema.safeParse(rejected).success).toBe(false);
    expect(minimumScore).toBe(1);
    expect(maximumScore).toBe(10_000);
  });

  it('accepts a real IANA zone and rejects offsets, abbreviations and garbage', () => {
    for (const zone of [
      'Europe/Berlin',
      'Africa/Cairo',
      'UTC',
      'America/Argentina/Buenos_Aires',
    ])
      expect(isIanaTimeZone(zone)).toBe(true);
    for (const zone of [
      '',
      '+02:00',
      'UTC+2',
      'CEST',
      'Europe',
      ' Europe/Berlin',
      'Europe/Berlin ',
      'x'.repeat(65),
    ])
      expect(isIanaTimeZone(zone)).toBe(false);
  });

  it('requires an absolute instant and a strict bounded create body', () => {
    const valid = {
      offeringId: '10000000-0000-4000-8000-000000000001',
      title: 'Coursework 1',
      dueAt: '2027-01-15T23:59:00.000Z',
      dueTimeZone: 'Europe/Berlin',
      maxScore: 100,
    };
    expect(assignmentCreateSchema.safeParse(valid).success).toBe(true);
    expect(
      assignmentCreateSchema.safeParse({ ...valid, instructions: 'Read me' })
        .success,
    ).toBe(true);
    // Unknown keys, a local-looking timestamp, an offset instead of a zone and a
    // float score are all refused.
    for (const body of [
      { ...valid, eligibilityVersion: 1 },
      { ...valid, dueAt: '2027-01-15 23:59' },
      { ...valid, dueTimeZone: '+02:00' },
      { ...valid, maxScore: 12.5 },
      { ...valid, title: '' },
      { ...valid, title: 'x'.repeat(201) },
      { ...valid, instructions: 'x'.repeat(8001) },
      { ...valid, offeringId: 'offering' },
    ])
      expect(assignmentCreateSchema.safeParse(body).success).toBe(false);
  });

  it('requires at least one change and an expected version on edit', () => {
    expect(
      assignmentUpdateSchema.safeParse({ expectedVersion: '0' }).success,
    ).toBe(false);
    expect(
      assignmentUpdateSchema.safeParse({ title: 'Renamed', expectedVersion: 2 })
        .success,
    ).toBe(true);
    expect(assignmentUpdateSchema.safeParse({ title: 'Renamed' }).success).toBe(
      false,
    );
    expect(
      assignmentUpdateSchema.safeParse({
        title: 'Renamed',
        expectedVersion: 2,
        maxScore: 100,
      }).success,
    ).toBe(true);
  });

  it('binds an extension to one enrollment with a bounded reason', () => {
    const valid = {
      enrollmentId: '10000000-0000-4000-8000-000000000002',
      newDueAt: '2027-01-22T23:59:00.000Z',
      reason: 'Documented illness, agreed with the module leader.',
    };
    expect(extensionCreateSchema.safeParse(valid).success).toBe(true);
    for (const body of [
      { ...valid, offeringId: '10000000-0000-4000-8000-000000000003' },
      { ...valid, enrollmentId: 'student' },
      { ...valid, reason: '' },
      { ...valid, reason: 'x'.repeat(501) },
      { ...valid, newDueAt: 'next Friday' },
    ])
      expect(extensionCreateSchema.safeParse(body).success).toBe(false);
  });

  it('allows assignment changes only while the delivery is being planned or taught', () => {
    const allowed: string[] = [];
    for (const state of ['DRAFT', 'OPEN', 'CLOSED', 'ARCHIVED'])
      for (const mutation of ['create', 'edit', 'extend'] as const)
        if (assignmentMutationAllowed(state, mutation))
          allowed.push(`${state}:${mutation}`);
    expect(allowed).toEqual([
      'DRAFT:create',
      'DRAFT:edit',
      'DRAFT:extend',
      'OPEN:create',
      'OPEN:edit',
      'OPEN:extend',
    ]);
    // Unknown states fail closed rather than defaulting to permissive.
    for (const state of ['', 'open', 'OPEN ', 'PUBLISHED'])
      for (const mutation of ['create', 'edit', 'extend'] as const)
        expect(assignmentMutationAllowed(state, mutation)).toBe(false);
  });

  it('freezes the maximum and the ordinary deadline once a result is published', () => {
    const unpublished = null;
    const published = new Date('2027-02-01T10:00:00.000Z');
    expect(maximumFrozen(unpublished)).toBe(false);
    expect(deadlineFrozen(unpublished)).toBe(false);
    expect(maximumFrozen(published)).toBe(true);
    expect(deadlineFrozen(published)).toBe(true);
    expect(maximumFrozen(undefined)).toBe(false);
    expect(postPublicationEditAllowed('maximum')).toBe(false);
    expect(postPublicationEditAllowed('deadline')).toBe(false);
    expect(postPublicationEditAllowed('title')).toBe(true);
  });

  it('applies only that student’s extension to the effective deadline', () => {
    const due = new Date('2027-01-15T23:59:00.000Z');
    const extended = new Date('2027-01-22T23:59:00.000Z');
    expect(effectiveDeadline(due, null)).toEqual(due);
    expect(effectiveDeadline(due, { newDueAt: extended })).toEqual(extended);
  });

  it('renders an instant in an explicit zone without losing the instant', () => {
    const instant = new Date('2027-01-15T22:59:00.000Z');
    const berlin = formatInstant(instant, 'Europe/Berlin');
    const cairo = formatInstant(instant, 'Africa/Cairo');
    expect(berlin).toContain('23:59');
    expect(berlin).toContain('2027');
    // The same instant renders differently once the declared zone changes, so the
    // zone is genuinely applied rather than decorative.
    expect(cairo).toContain('00:59');
    expect(cairo).not.toEqual(berlin);
    // The stored value itself is untouched by rendering.
    expect(instant.toISOString()).toBe('2027-01-15T22:59:00.000Z');
  });
});
