import {
  notificationStatusQuerySchema,
  notificationStatuses,
  toStatusView,
} from '../../src/notification-policy';

/**
 * The operator projection is a security boundary, not formatting: it decides
 * which columns an authorized reader can see. These cases keep the field set
 * exact, so a later column cannot leak into the response by being spread.
 */
describe('sanitized notification status projection', () => {
  const row = {
    id: '10000000-0000-4000-8000-000000000001',
    kind: 'invitation-activation',
    status: 'sent',
    attempts: 1,
    reason: null,
    created_at: new Date('2026-11-02T10:00:00.000Z'),
    finished_at: new Date('2026-11-02T10:00:05.000Z'),
    secret_retained: false,
    // Columns that exist on the table but must never reach a reader.
    email_canonical: 'recipient@example.invalid',
    encrypted_secret: 'ciphertext',
    token_id: '10000000-0000-4000-8000-000000000002',
  };

  it('emits exactly the sanitized field set and drops recipient and secret columns', () => {
    const view = toStatusView(row);
    expect(Object.keys(view).sort()).toEqual([
      'attempts',
      'createdAt',
      'finishedAt',
      'id',
      'kind',
      'reason',
      'secretRetained',
      'status',
    ]);
    expect(JSON.stringify(view)).not.toContain('example.invalid');
    expect(JSON.stringify(view)).not.toContain('ciphertext');
  });

  it('reports whether a secret is still held without ever returning it', () => {
    expect(toStatusView({ ...row, secret_retained: true }).secretRetained).toBe(
      true,
    );
    expect(toStatusView({ ...row, secret_retained: true })).not.toHaveProperty(
      'encryptedSecret',
    );
  });

  it('renders instants as explicit UTC and keeps an open row null', () => {
    const open = toStatusView({
      ...row,
      status: 'queued',
      finished_at: null,
    });
    expect(open.createdAt).toBe('2026-11-02T10:00:00.000Z');
    expect(open.finishedAt).toBeNull();
  });

  it('keeps the status vocabulary aligned with the lifecycle', () => {
    expect(notificationStatuses).toEqual([
      'queued',
      'sent',
      'expired',
      'revoked',
      'failed',
    ]);
  });

  it('rejects unknown query keys rather than ignoring them', () => {
    expect(
      notificationStatusQuerySchema.safeParse({ status: 'queued' }).success,
    ).toBe(false);
    expect(
      notificationStatusQuerySchema.safeParse({ userId: 'anything' }).success,
    ).toBe(false);
    expect(notificationStatusQuerySchema.safeParse({}).success).toBe(true);
  });

  it('bounds the page size and refuses a non-canonical cursor', () => {
    expect(notificationStatusQuerySchema.parse({}).limit).toBe(25);
    expect(
      notificationStatusQuerySchema.safeParse({ limit: '0' }).success,
    ).toBe(false);
    expect(
      notificationStatusQuerySchema.safeParse({ limit: '51' }).success,
    ).toBe(false);
    expect(
      notificationStatusQuerySchema.safeParse({ limit: '2.5' }).success,
    ).toBe(false);
    expect(
      notificationStatusQuerySchema.safeParse({ cursor: 'abc/def=' }).success,
    ).toBe(false);
    expect(
      notificationStatusQuerySchema.safeParse({ cursor: 'a'.repeat(201) })
        .success,
    ).toBe(false);
    expect(
      notificationStatusQuerySchema.safeParse({ cursor: 'U2VjdXJlQ3Vyc29y' })
        .success,
    ).toBe(true);
  });
});
