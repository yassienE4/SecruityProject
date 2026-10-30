import {
  accessLogMethods,
  defaultRetentionPeriods,
  expired,
  privacyChannels,
  privacyCompletionSchema,
  privacyDecisionSchema,
  privacyKinds,
  privacyListSchema,
  privacyOutcomeDescription,
  privacyOutcomes,
  privacyRecordSchema,
  privacyVerificationMethods,
  profileRemovalDue,
  profileRemovalInstant,
  retentionCeilings,
  retentionExtensionReasons,
  retentionExtensionSchema,
  retentionJobSchema,
  retentionNames,
  retentionPeriods,
  retentionStatusQuerySchema,
  routeClass,
  routeClasses,
  evaluatorDiscussionSchema,
} from '../../src/privacy-policy';

const day = 86_400_000;

describe('configured retention periods', () => {
  it('ships exactly the four approved names at their approved ceilings', () => {
    expect(retentionNames).toEqual([
      'access-log',
      'audit-event',
      'evaluator-profile',
      'transient',
    ]);
    expect(retentionCeilings).toEqual({
      'access-log': 14,
      'audit-event': 90,
      'evaluator-profile': 30,
      transient: 7,
    });
    // P34 / section 10: access logs 14 days, audit events 90 days, evaluator
    // profiles 30 days after the final assessed discussion.
    expect(defaultRetentionPeriods).toEqual(retentionCeilings);
    expect(retentionPeriods(defaultRetentionPeriods)).toEqual(
      defaultRetentionPeriods,
    );
  });

  it('allows shortening but refuses every longer-than-approved period', () => {
    expect(
      retentionPeriods({
        'access-log': 1,
        'audit-event': 1,
        'evaluator-profile': 1,
        transient: 1,
      }),
    ).toEqual({
      'access-log': 1,
      'audit-event': 1,
      'evaluator-profile': 1,
      transient: 1,
    });
    for (const name of retentionNames) {
      expect(() =>
        retentionPeriods({
          ...defaultRetentionPeriods,
          [name]: retentionCeilings[name] + 1,
        }),
      ).toThrow(/exceeds the approved/);
    }
  });

  it('refuses a missing, zero, negative, fractional or non-numeric period instead of guessing', () => {
    for (const value of [undefined, 0, -1, 1.5, Number.NaN]) {
      expect(() =>
        retentionPeriods({
          ...defaultRetentionPeriods,
          'audit-event': value as number,
        }),
      ).toThrow(/not configured/);
    }
  });

  it('ignores an unapproved extra period name', () => {
    const periods = retentionPeriods({
      ...defaultRetentionPeriods,
      'backup-copy': 3650,
    });
    expect(Object.keys(periods).sort()).toEqual([...retentionNames].sort());
  });
});

describe('retention boundaries are testable on both sides', () => {
  const now = new Date('2026-03-01T12:00:00.000Z');

  it.each([
    ['access-log', 14],
    ['audit-event', 90],
    ['evaluator-profile', 30],
    ['transient', 7],
  ] as const)(
    'evaluates %s just inside and just outside its boundary',
    (name, days) => {
      const boundary = new Date(now.getTime() - days * day);
      // Exactly at the boundary is lapsed: retention is inclusive of the instant.
      expect(expired(boundary, days, now)).toBe(true);
      // One millisecond younger is still inside the period and must not be removed.
      expect(expired(new Date(boundary.getTime() + 1), days, now)).toBe(false);
      // One millisecond older is plainly outside.
      expect(expired(new Date(boundary.getTime() - 1), days, now)).toBe(true);
      expect(days).toBe(retentionCeilings[name]);
    },
  );
});

describe('evaluator profile removal instants', () => {
  const discussion = new Date('2026-01-01T00:00:00.000Z');

  it('starts the clock from the recorded discussion and never from "now"', () => {
    expect(
      profileRemovalInstant({
        finalDiscussionAt: discussion,
        extendedUntil: null,
        periodDays: 30,
      }),
    ).toEqual(new Date(discussion.getTime() + 30 * day));
    expect(
      profileRemovalInstant({
        finalDiscussionAt: null,
        extendedUntil: null,
        periodDays: 30,
      }),
    ).toBeNull();
  });

  it('honours an explicit extension only when it is later than the default instant', () => {
    const base = new Date(discussion.getTime() + 30 * day);
    expect(
      profileRemovalInstant({
        finalDiscussionAt: discussion,
        extendedUntil: new Date(base.getTime() + day),
        periodDays: 30,
      }),
    ).toEqual(new Date(base.getTime() + day));
    // An earlier "extension" cannot shorten the approved period either.
    expect(
      profileRemovalInstant({
        finalDiscussionAt: discussion,
        extendedUntil: new Date(base.getTime() - day),
        periodDays: 30,
      }),
    ).toEqual(base);
  });

  it('is due just after the instant and not due just before it', () => {
    const instant = new Date(discussion.getTime() + 30 * day);
    const input = {
      finalDiscussionAt: discussion,
      extendedUntil: null,
      periodDays: 30,
    };
    expect(profileRemovalDue(input, new Date(instant.getTime() - 1))).toBe(
      false,
    );
    expect(profileRemovalDue(input, instant)).toBe(true);
    expect(profileRemovalDue(input, new Date(instant.getTime() + 1))).toBe(
      true,
    );
  });

  it('is never due without a recorded discussion', () => {
    expect(
      profileRemovalDue(
        {
          finalDiscussionAt: null,
          extendedUntil: new Date(Date.now() + day),
          periodDays: 30,
        },
        new Date('2030-01-01T00:00:00.000Z'),
      ),
    ).toBe(false);
  });
});

describe('access-log route classes', () => {
  it('maps every path to one closed class and never returns the path', () => {
    const paths: [string, string][] = [
      ['/api/auth/session', 'auth'],
      ['/api/activation', 'auth'],
      ['/api/credentials/password-reset', 'auth'],
      ['/api/recovery/requests', 'recovery'],
      ['/api/accounts/lifecycle/close', 'lifecycle'],
      ['/api/privacy/requests', 'privacy'],
      ['/api/security/notifications', 'security'],
      ['/api/audit/events', 'security'],
      ['/api/grades/results', 'academic'],
      ['/api/health/live', 'local'],
      ['/api/something-unlisted', 'other'],
    ];
    for (const [path, expected] of paths) {
      expect(routeClass(path)).toBe(expected);
      expect(routeClasses).toContain(routeClass(path));
    }
  });

  it('drops a path parameter, a query string and an identifier entirely', () => {
    expect(routeClass('/api/grades/results')).toBe(
      routeClass('/api/grades/results?student=aee1&cursor=abc'),
    );
    expect(
      routeClass('/api/privacy/requests/10000000-0000-4000-8000-000000000001'),
    ).toBe('privacy');
    for (const result of [routeClass('/api/x'), routeClass('/y')])
      expect(result).not.toMatch(/\//);
  });

  it('bounds the methods the log records', () => {
    expect(accessLogMethods).toEqual([
      'GET',
      'HEAD',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'OPTIONS',
    ]);
  });
});

describe('privacy request schemas', () => {
  const record = {
    accountEmail: 'synthetic@example.invalid',
    kind: 'ERASURE',
    verificationMethod: 'TELEPHONE_CALLBACK',
    channel: 'REGISTRY_TELEPHONE',
  };

  it('accepts exactly the four bounded fields and canonicalises the address', () => {
    expect(privacyRecordSchema.safeParse(record).success).toBe(true);
    expect(
      privacyRecordSchema.parse({
        ...record,
        accountEmail: '  SYNTHETIC@example.invalid ',
      }).accountEmail,
    ).toBe('synthetic@example.invalid');
  });

  it('refuses a note, a narrative, an identity document or an outcome chosen by the client', () => {
    for (const extra of [
      { note: 'free text' },
      { narrative: 'case history' },
      { identityDocument: 'scan' },
      { attachment: 'file' },
      { outcome: 'everything-erased' },
      { status: 'APPROVED' },
    ])
      expect(
        privacyRecordSchema.safeParse({ ...record, ...extra }).success,
      ).toBe(false);
  });

  it('refuses an unsupported kind or verification method', () => {
    expect(privacyKinds).toEqual(['ACCESS', 'ERASURE', 'RESTRICTION']);
    expect(privacyVerificationMethods).toEqual([
      'IN_PERSON',
      'TELEPHONE_CALLBACK',
      'WRITTEN_CHANNEL',
    ]);
    expect(privacyChannels).toContain('DEPARTMENT_OFFICE');
    for (const kind of ['DELETION', 'PORTABILITY', 'ALL', '*'])
      expect(privacyRecordSchema.safeParse({ ...record, kind }).success).toBe(
        false,
      );
    expect(
      privacyRecordSchema.safeParse({
        ...record,
        verificationMethod: 'DOCUMENT',
      }).success,
    ).toBe(false);
  });

  it('maps every kind onto exactly one non-deletion outcome', () => {
    expect(privacyOutcomes).toEqual({
      ACCESS: 'access-disclosed',
      ERASURE: 'profile-access-closed',
      RESTRICTION: 'processing-restricted',
    });
    for (const description of Object.values(privacyOutcomes))
      expect(description).not.toMatch(/delet/i);
    for (const kind of privacyKinds)
      expect(privacyOutcomeDescription(kind)).not.toMatch(/erase every/i);
  });

  it('requires an expected version and state for a decision, and a version for completion', () => {
    expect(
      privacyDecisionSchema.safeParse({
        decision: 'APPROVE',
        expectedVersion: 0,
        expectedStatus: 'PENDING_REVIEW',
      }).success,
    ).toBe(true);
    expect(
      privacyDecisionSchema.safeParse({
        decision: 'APPROVE',
        expectedVersion: 0,
        expectedStatus: 'APPROVED',
      }).success,
    ).toBe(false);
    expect(
      privacyDecisionSchema.safeParse({
        decision: 'APPROVE',
        expectedVersion: -1,
        expectedStatus: 'PENDING_REVIEW',
      }).success,
    ).toBe(false);
    expect(
      privacyCompletionSchema.safeParse({ expectedVersion: 1 }).success,
    ).toBe(true);
    expect(
      privacyCompletionSchema.safeParse({ expectedVersion: 0 }).success,
    ).toBe(false);
  });

  it('bounds listing and status queries', () => {
    expect(privacyListSchema.parse({})).toEqual({ limit: 25 });
    expect(privacyListSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(privacyListSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(privacyListSchema.safeParse({ status: 'DELETED' }).success).toBe(
      false,
    );
    expect(retentionStatusQuerySchema.parse({})).toEqual({ limit: 25 });
    expect(
      retentionStatusQuerySchema.safeParse({ cursor: 'not a cursor!' }).success,
    ).toBe(false);
    expect(retentionJobSchema.parse({})).toEqual({ batch: 200 });
    expect(retentionJobSchema.safeParse({ batch: 501 }).success).toBe(false);
  });
});

describe('evaluator discussion and extension schemas', () => {
  it('requires a real instant and a future-bounded extension with a closed reason', () => {
    expect(
      evaluatorDiscussionSchema.safeParse({
        accountEmail: 'synthetic@example.invalid',
        finalDiscussionAt: '2026-01-01T00:00:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      evaluatorDiscussionSchema.safeParse({
        accountEmail: 'synthetic@example.invalid',
        finalDiscussionAt: 'yesterday',
      }).success,
    ).toBe(false);
    expect(
      evaluatorDiscussionSchema.safeParse({
        accountEmail: 'synthetic@example.invalid',
        finalDiscussionAt: '2026-01-01T00:00:00.000Z',
        note: 'why',
      }).success,
    ).toBe(false);
  });

  it('bounds the extension reason and forbids an indefinite hold', () => {
    expect(retentionExtensionReasons).toEqual([
      'ASSESSMENT_DISCUSSION',
      'APPEAL_WINDOW',
      'STUDENT_REQUEST',
      'INCIDENT_REVIEW',
    ]);
    expect(
      retentionExtensionSchema.safeParse({
        accountEmail: 'synthetic@example.invalid',
        extendedUntil: '2026-05-01T00:00:00.000Z',
        reason: 'APPEAL_WINDOW',
      }).success,
    ).toBe(true);
    for (const reason of ['FOREVER', 'BECAUSE_I_SAID_SO', ''])
      expect(
        retentionExtensionSchema.safeParse({
          accountEmail: 'synthetic@example.invalid',
          extendedUntil: '2026-05-01T00:00:00.000Z',
          reason,
        }).success,
      ).toBe(false);
    expect(
      retentionExtensionSchema.safeParse({
        accountEmail: 'synthetic@example.invalid',
        extendedUntil: '2026-05-01T00:00:00.000Z',
        reason: 'APPEAL_WINDOW',
        days: 3650,
      }).success,
    ).toBe(false);
  });
});
