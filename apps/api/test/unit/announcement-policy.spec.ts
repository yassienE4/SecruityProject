import {
  announcementBodySchema,
  announcementCreateSchema,
  announcementListQuerySchema,
  announcementManageQuerySchema,
  announcementRetireSchema,
  announcementTransitionAllowed,
  announcementTransitions,
  announcementUpdateSchema,
  decodeAnnouncementCursor,
  encodeAnnouncementCursor,
} from '../../src/announcement-policy';

const offering = '10000000-0000-4000-8000-000000000001';

describe('reviewed announcement lifecycle state machine', () => {
  const states = ['DRAFT', 'PUBLISHED', 'RETIRED'] as const;

  it('allows exactly draft to published to retired', () => {
    const allowed: string[] = [];
    for (const from of states)
      for (const to of states)
        if (announcementTransitionAllowed(from, to))
          allowed.push(`${from}->${to}`);
    expect(allowed).toEqual(['DRAFT->PUBLISHED', 'PUBLISHED->RETIRED']);
  });

  it('treats retirement as terminal and rejects unknown states', () => {
    expect(announcementTransitions.RETIRED).toEqual([]);
    for (const to of states)
      expect(announcementTransitionAllowed('RETIRED', to)).toBe(false);
    for (const from of [...states, '', 'published', 'DRAFT ', 'DELETED'])
      for (const to of [...states, ''])
        if (from === to)
          expect(announcementTransitionAllowed(from, to)).toBe(false);
  });

  it('never permits a self-transition, a skip or a reopen', () => {
    for (const state of states)
      expect(announcementTransitionAllowed(state, state)).toBe(false);
    expect(announcementTransitionAllowed('DRAFT', 'RETIRED')).toBe(false);
    expect(announcementTransitionAllowed('PUBLISHED', 'DRAFT')).toBe(false);
    expect(announcementTransitionAllowed('RETIRED', 'PUBLISHED')).toBe(false);
  });
});

describe('bounded strict announcement input', () => {
  it('accepts a plain-text announcement and preserves hostile characters verbatim', () => {
    const hostile =
      '<img src=x onerror=alert(1)></div><script>alert(1)</script>';
    expect(
      announcementCreateSchema.parse({
        offeringId: offering,
        title: 'Notice',
        body: hostile,
      }),
    ).toEqual({ offeringId: offering, title: 'Notice', body: hostile });
  });

  it('rejects unknown fields, unknown offering ids and empty values', () => {
    expect(
      announcementCreateSchema.safeParse({
        offeringId: offering,
        title: 'Notice',
        body: 'Body',
        published: true,
      }).success,
    ).toBe(false);
    expect(
      announcementCreateSchema.safeParse({
        offeringId: 'not-a-uuid',
        title: 'Notice',
        body: 'Body',
      }).success,
    ).toBe(false);
    for (const body of ['', '   ', '\n\t ']) {
      expect(
        announcementCreateSchema.safeParse({
          offeringId: offering,
          title: 'Notice',
          body,
        }).success,
      ).toBe(false);
    }
    expect(
      announcementCreateSchema.safeParse({
        offeringId: offering,
        title: '   ',
        body: 'Body',
      }).success,
    ).toBe(false);
  });

  it('bounds the title and body length', () => {
    expect(announcementBodySchema.safeParse('x'.repeat(4000)).success).toBe(
      true,
    );
    expect(announcementBodySchema.safeParse('x'.repeat(4001)).success).toBe(
      false,
    );
    expect(
      announcementCreateSchema.safeParse({
        offeringId: offering,
        title: 'x'.repeat(201),
        body: 'Body',
      }).success,
    ).toBe(false);
    expect(
      announcementCreateSchema.safeParse({
        offeringId: offering,
        title: 'x'.repeat(200),
        body: 'Body',
      }).success,
    ).toBe(true);
  });

  it('rejects control characters that are not ordinary whitespace', () => {
    for (const body of [
      'bell\u0007',
      'nul\u0000',
      'escape\u001b',
      'del\u007f',
    ]) {
      expect(announcementBodySchema.safeParse(body).success).toBe(false);
    }
    expect(
      announcementBodySchema.safeParse('line one\nline two\ttabbed').success,
    ).toBe(true);
  });

  it('requires a version and at least one change on update', () => {
    expect(
      announcementUpdateSchema.safeParse({ expectedVersion: '3' }).success,
    ).toBe(false);
    expect(
      announcementUpdateSchema.safeParse({
        expectedVersion: '3',
        body: 'Changed',
      }).success,
    ).toBe(true);
    expect(
      announcementUpdateSchema.safeParse({
        expectedVersion: '-1',
        body: 'Changed',
      }).success,
    ).toBe(false);
    expect(
      announcementRetireSchema.safeParse({ expectedVersion: 2 }).success,
    ).toBe(true);
    expect(
      announcementRetireSchema.safeParse({ expectedVersion: 2, reason: 'x' })
        .success,
    ).toBe(false);
  });

  it('bounds pagination and rejects unknown filter fields', () => {
    expect(announcementListQuerySchema.parse({}).limit).toBe(20);
    expect(announcementListQuerySchema.safeParse({ limit: '0' }).success).toBe(
      false,
    );
    expect(announcementListQuerySchema.safeParse({ limit: '51' }).success).toBe(
      false,
    );
    expect(
      announcementListQuerySchema.safeParse({ role: 'instructor' }).success,
    ).toBe(false);
    expect(
      announcementListQuerySchema.safeParse({ offeringId: 'nope' }).success,
    ).toBe(false);
    expect(announcementManageQuerySchema.parse({}).limit).toBe(25);
  });
});

describe('opaque announcement pagination cursor', () => {
  it('round-trips publication instants and identifiers', () => {
    const cursor = encodeAnnouncementCursor({
      publishedAt: '2026-10-30T12:34:56.789Z',
      id: offering,
    });
    expect(cursor).not.toContain('2026');
    expect(decodeAnnouncementCursor(cursor)).toEqual({
      publishedAt: '2026-10-30T12:34:56.789Z',
      id: offering,
    });
  });

  it('rejects tampered, uncanonical, oversized and malformed cursors', () => {
    const canonical = encodeAnnouncementCursor({
      publishedAt: '2026-10-30T12:34:56.789Z',
      id: offering,
    });
    const tampered = [
      '',
      'v1',
      'not-base64!',
      'x'.repeat(201),
      Buffer.from(`v2|2026-10-30T12:34:56.789Z|${offering}`).toString(
        'base64url',
      ),
      Buffer.from(`v1|2026-10-30|${offering}`).toString('base64url'),
      Buffer.from('v1|2026-10-30T12:34:56.789Z|not-a-uuid').toString(
        'base64url',
      ),
      Buffer.from('v1|not-a-date|' + offering).toString('base64url'),
      // Same content, non-canonical base64 padding.
      `${canonical}=`,
      // Extra fields must not be accepted.
      Buffer.from(`v1|2026-10-30T12:34:56.789Z|${offering}|extra`).toString(
        'base64url',
      ),
    ];
    for (const cursor of tampered)
      expect(decodeAnnouncementCursor(cursor)).toBeNull();
  });
});
