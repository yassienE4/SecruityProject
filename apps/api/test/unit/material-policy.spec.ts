import {
  decodeMaterialCursor,
  downloadable,
  encodeMaterialCursor,
  materialCreateSchema,
  materialListQuerySchema,
  materialManageQuerySchema,
  materialTitleSchema,
  materialTransitionAllowed,
  materialTransitions,
  materialUpdateSchema,
  materialUploadQuerySchema,
  publishability,
} from '../../src/material-policy';

const offering = '10000000-0000-4000-8000-000000000001';
const file = '20000000-0000-4000-8000-000000000002';
const material = '30000000-0000-4000-8000-000000000003';

describe('reviewed material lifecycle state machine', () => {
  const states = ['DRAFT', 'PUBLISHED', 'RETIRED'] as const;

  it('allows exactly draft to published to retired', () => {
    const allowed: string[] = [];
    for (const from of states)
      for (const to of states)
        if (materialTransitionAllowed(from, to)) allowed.push(`${from}->${to}`);
    expect(allowed).toEqual(['DRAFT->PUBLISHED', 'PUBLISHED->RETIRED']);
  });

  it('treats retirement as terminal and rejects unknown states', () => {
    expect(materialTransitions.RETIRED).toEqual([]);
    for (const to of states)
      expect(materialTransitionAllowed('RETIRED', to)).toBe(false);
    for (const from of [...states, '', 'published', 'DRAFT ', 'DELETED'])
      for (const to of [...states, ''])
        if (from === to)
          expect(materialTransitionAllowed(from, to)).toBe(false);
  });

  it('never permits a self-transition, a skip or a reopen', () => {
    for (const state of states)
      expect(materialTransitionAllowed(state, state)).toBe(false);
    expect(materialTransitionAllowed('DRAFT', 'RETIRED')).toBe(false);
    expect(materialTransitionAllowed('PUBLISHED', 'DRAFT')).toBe(false);
    expect(materialTransitionAllowed('RETIRED', 'PUBLISHED')).toBe(false);
  });
});

describe('publishability', () => {
  const clean = {
    status: 'CLEAN' as const,
    scannedAt: new Date('2026-10-30T00:00:00.000Z'),
    scanSignature: 'OK',
    deletedAt: null,
  };

  it('accepts only a clean verdict with a recorded scan instant and OK signature', () => {
    expect(publishability(clean)).toEqual({ ok: true });
    for (const status of ['PENDING', 'REJECTED', 'ERROR', 'CLEAN '])
      expect(publishability({ ...clean, status }).ok).toBe(false);
    expect(publishability({ ...clean, scannedAt: null }).ok).toBe(false);
    expect(publishability({ ...clean, scanSignature: null }).ok).toBe(false);
    expect(publishability({ ...clean, scanSignature: 'Eicar-Test' }).ok).toBe(
      false,
    );
    expect(
      publishability({ ...clean, deletedAt: new Date('2026-10-30') }).ok,
    ).toBe(false);
  });

  it('reports the reason so the caller can say "erased" rather than "unclean"', () => {
    expect(publishability({ ...clean, deletedAt: new Date() })).toEqual({
      ok: false,
      reason: 'erased',
    });
    expect(publishability({ ...clean, status: 'REJECTED' })).toEqual({
      ok: false,
      reason: 'not-clean',
    });
    expect(publishability({ ...clean, scannedAt: null })).toEqual({
      ok: false,
      reason: 'unscanned',
    });
  });

  it('does not treat a string instant as a missing verdict', () => {
    expect(
      publishability({ ...clean, scannedAt: '2026-10-30T00:00:00.000Z' }),
    ).toEqual({ ok: true });
  });
});

describe('downloadable', () => {
  const cleanFile = {
    status: 'CLEAN',
    scannedAt: new Date('2026-10-30T00:00:00.000Z'),
    scanSignature: 'OK',
    deletedAt: null,
  };

  it('requires both publication and a currently clean receipt', () => {
    expect(downloadable({ status: 'PUBLISHED', file: cleanFile })).toBe(true);
    for (const status of ['DRAFT', 'RETIRED'])
      expect(downloadable({ status, file: cleanFile })).toBe(false);
    expect(
      downloadable({
        status: 'PUBLISHED',
        file: { ...cleanFile, status: 'ERROR' },
      }),
    ).toBe(false);
    // A demoted receipt stops the bytes even though the material is still published.
    expect(
      downloadable({
        status: 'PUBLISHED',
        file: {
          status: 'ERROR',
          scannedAt: new Date(),
          scanSignature: 'OK',
          deletedAt: null,
        },
      }),
    ).toBe(false);
  });
});

describe('material input schemas', () => {
  it('accepts a bounded title and rejects empty, whitespace, control and oversized ones', () => {
    expect(materialTitleSchema.safeParse('Week 1 notes').success).toBe(true);
    expect(materialTitleSchema.parse('  Week 1 notes  ')).toBe('Week 1 notes');
    for (const title of [
      '',
      '   ',
      'x'.repeat(201),
      'bell\u0007',
      'null\u0000',
    ])
      expect(materialTitleSchema.safeParse(title).success).toBe(false);
    // Angle brackets and quotes are metadata, never markup: they are kept.
    expect(materialTitleSchema.parse('<img src=x onerror=alert(1)>')).toBe(
      '<img src=x onerror=alert(1)>',
    );
  });

  it('rejects unknown fields rather than ignoring them', () => {
    const base = { offeringId: offering, fileId: file, title: 'Notes' };
    expect(materialCreateSchema.safeParse(base).success).toBe(true);
    expect(
      materialCreateSchema.safeParse({ ...base, status: 'PUBLISHED' }).success,
    ).toBe(false);
    expect(
      materialCreateSchema.safeParse({ ...base, offeringId: 'not-a-uuid' })
        .success,
    ).toBe(false);
    expect(
      materialUpdateSchema.safeParse({ title: 'Notes', expectedVersion: '0' })
        .success,
    ).toBe(true);
    expect(
      materialUpdateSchema.safeParse({ title: 'Notes', expectedVersion: -1 })
        .success,
    ).toBe(false);
  });

  it('bounds every listing and refuses an ordering or scope override', () => {
    expect(materialListQuerySchema.parse({}).limit).toBe(20);
    expect(materialListQuerySchema.safeParse({ limit: '51' }).success).toBe(
      false,
    );
    expect(materialListQuerySchema.safeParse({ limit: '0' }).success).toBe(
      false,
    );
    expect(
      materialListQuerySchema.safeParse({ role: 'instructor' }).success,
    ).toBe(false);
    expect(materialManageQuerySchema.parse({}).limit).toBe(25);
    expect(materialManageQuerySchema.safeParse({ limit: '26' }).success).toBe(
      false,
    );
    expect(materialUploadQuerySchema.parse({}).limit).toBe(20);
    expect(materialUploadQuerySchema.safeParse({ limit: '51' }).success).toBe(
      false,
    );
  });
});

describe('opaque material cursor', () => {
  const cursor = {
    publishedAt: '2026-10-30T12:34:56.789Z',
    id: material,
  };

  it('round-trips the exact position and carries no scope', () => {
    const encoded = encodeMaterialCursor(cursor);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeMaterialCursor(encoded)).toEqual(cursor);
    const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
    expect(decoded).toBe(`v1|${cursor.publishedAt}|${cursor.id}`);
    expect(decoded).not.toMatch(/offering|role|instructor/);
  });

  it('rejects truncated, padded-wrong, wrong-version and non-canonical values', () => {
    const encoded = encodeMaterialCursor(cursor);
    for (const value of [
      '',
      `${encoded}=`,
      'not-base64!',
      encoded.slice(0, -4),
      Buffer.from(`v2|${cursor.publishedAt}|${cursor.id}`).toString(
        'base64url',
      ),
      Buffer.from(`v1|${cursor.publishedAt}`).toString('base64url'),
      Buffer.from(`v1|not-an-instant|${cursor.id}`).toString('base64url'),
      Buffer.from(`v1|${cursor.publishedAt}|not-a-uuid`).toString('base64url'),
      Buffer.from(`v1|${cursor.publishedAt}|${cursor.id}|extra`).toString(
        'base64url',
      ),
      Buffer.from('v1||').toString('base64url'),
      'x'.repeat(201),
    ])
      expect(decodeMaterialCursor(value)).toBeNull();
    // A re-encoded position that is byte-identical is accepted; anything that
    // would need repair (padding, truncation, extra fields) is refused.
    expect(decodeMaterialCursor(encoded)).toEqual(cursor);
  });
});
