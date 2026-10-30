import {
  lifecycleSchema,
  recoveryDecisionSchema,
  recoveryRecordSchema,
  signOutEverywhereSchema,
  tokenAndPasswordSchema,
} from '../../src/recovery-policy';

describe('recovery and lifecycle request schemas', () => {
  const record = {
    accountEmail: 'synthetic@example.invalid',
    verificationMethod: 'TELEPHONE_CALLBACK',
    channel: 'REGISTRY_TELEPHONE',
  };

  it('accepts only the recorded verification metadata', () => {
    expect(recoveryRecordSchema.safeParse(record).success).toBe(true);
    expect(
      recoveryRecordSchema.safeParse({
        ...record,
        accountEmail: '  SYNTHETIC@example.invalid ',
      }).success,
    ).toBe(true);
    // Canonicalisation is applied by the schema, not trusted from the client.
    expect(
      recoveryRecordSchema.parse({
        ...record,
        accountEmail: '  SYNTHETIC@example.invalid ',
      }).accountEmail,
    ).toBe('synthetic@example.invalid');
  });

  it('refuses identity documents, case notes and unsupported enumerations', () => {
    for (const extra of [
      { identityDocument: 'synthetic-passport-scan' },
      { note: 'free text case note' },
      { attachment: 'file' },
      { files: ['a'] },
    ])
      expect(
        recoveryRecordSchema.safeParse({ ...record, ...extra }).success,
      ).toBe(false);
    expect(
      recoveryRecordSchema.safeParse({
        ...record,
        verificationMethod: 'DOCUMENT',
      }).success,
    ).toBe(false);
    expect(
      recoveryRecordSchema.safeParse({ ...record, channel: 'PIGEON' }).success,
    ).toBe(false);
  });

  it('bounds the account email and rejects non-email input', () => {
    expect(
      recoveryRecordSchema.safeParse({
        ...record,
        accountEmail: 'not-an-email',
      }).success,
    ).toBe(false);
    expect(
      recoveryRecordSchema.safeParse({
        ...record,
        accountEmail: `${'a'.repeat(250)}@example.invalid`,
      }).success,
    ).toBe(false);
    expect(
      recoveryRecordSchema.safeParse({ ...record, accountEmail: '' }).success,
    ).toBe(false);
  });

  it('accepts only the two decision verbs, an explicit status and a version', () => {
    expect(
      recoveryDecisionSchema.safeParse({
        decision: 'APPROVE',
        expectedVersion: '0',
        expectedStatus: 'PENDING_APPROVAL',
      }).success,
    ).toBe(true);
    expect(
      recoveryDecisionSchema.safeParse({
        decision: 'APPROVE',
        expectedVersion: '0',
        expectedStatus: 'HELD',
      }).success,
    ).toBe(true);
    for (const rejected of [
      { decision: 'APPROVE' },
      {
        decision: 'MAYBE',
        expectedVersion: 0,
        expectedStatus: 'PENDING_APPROVAL',
      },
      {
        decision: 'APPROVE',
        expectedVersion: -1,
        expectedStatus: 'PENDING_APPROVAL',
      },
      { decision: 'APPROVE', expectedVersion: 0, expectedStatus: 'APPROVED' },
      {
        decision: 'APPROVE',
        expectedVersion: 0,
        expectedStatus: 'PENDING_APPROVAL',
        reason: 'ignored',
      },
    ])
      expect(recoveryDecisionSchema.safeParse(rejected).success).toBe(false);
  });

  it('requires a purpose-token shape and bounded password for completion', () => {
    const token = 'A'.repeat(43);
    expect(
      tokenAndPasswordSchema.safeParse({ token, password: 'x' }).success,
    ).toBe(true);
    for (const rejected of [
      { token: 'short', password: 'x' },
      { token: `${'A'.repeat(42)}+`, password: 'x' },
      { token, password: 'x'.repeat(513) },
      { token },
      { token, password: 'x', purpose: 'PASSWORD_RESET' },
    ])
      expect(tokenAndPasswordSchema.safeParse(rejected).success).toBe(false);
  });

  it('keeps lifecycle transitions to recorded reasons and known statuses', () => {
    const suspend = {
      accountEmail: 'synthetic@example.invalid',
      reason: 'SECURITY_INCIDENT',
      expectedStatus: 'ACTIVE',
    };
    expect(lifecycleSchema.safeParse(suspend).success).toBe(true);
    expect(
      lifecycleSchema.safeParse({ ...suspend, expectedStatus: 'RECOVERY_HOLD' })
        .success,
    ).toBe(true);
    // CLOSED is accepted so targeting a closed account reaches the service's
    // uniform denial rather than a distinguishable validation error.
    expect(
      lifecycleSchema.safeParse({ ...suspend, expectedStatus: 'CLOSED' })
        .success,
    ).toBe(true);
    for (const rejected of [
      { ...suspend, reason: 'BECAUSE' },
      { ...suspend, expectedStatus: 'DELETED' },
      { ...suspend, note: 'free text' },
      { accountEmail: suspend.accountEmail, reason: suspend.reason },
    ])
      expect(lifecycleSchema.safeParse(rejected).success).toBe(false);
  });

  it('accepts no fields at all for signing out everywhere', () => {
    expect(signOutEverywhereSchema.safeParse({}).success).toBe(true);
    for (const rejected of [
      { accountEmail: 'a@example.invalid' },
      { all: true },
    ])
      expect(signOutEverywhereSchema.safeParse(rejected).success).toBe(false);
  });
});
