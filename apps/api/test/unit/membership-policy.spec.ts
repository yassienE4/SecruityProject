import {
  dutyRoles,
  enrollSchema,
  lookupBudget,
  membershipEmail,
  membershipMutationAllowed,
  removalWritableStates,
  revokeTeachingSchema,
  teachingDuty,
  withdrawSchema,
} from '../../src/membership-policy';

describe('membership policy', () => {
  const states = ['DRAFT', 'OPEN', 'CLOSED', 'ARCHIVED'] as const;
  const mutations = ['enroll', 'withdraw', 'assign', 'revoke'] as const;

  it('allows exactly the documented offering states per mutation', () => {
    const allowed: string[] = [];
    for (const state of states)
      for (const mutation of mutations)
        if (membershipMutationAllowed(state, mutation))
          allowed.push(`${state}:${mutation}`);
    expect(allowed).toEqual([
      'DRAFT:withdraw',
      'DRAFT:assign',
      'DRAFT:revoke',
      'OPEN:enroll',
      'OPEN:withdraw',
      'OPEN:assign',
      'OPEN:revoke',
      'CLOSED:enroll',
      'CLOSED:withdraw',
      'CLOSED:assign',
      'CLOSED:revoke',
    ]);
  });

  it('treats an archived delivery as closed to every membership change', () => {
    for (const mutation of mutations)
      expect(membershipMutationAllowed('ARCHIVED', mutation)).toBe(false);
    for (const mutation of mutations)
      for (const state of removalWritableStates)
        if (mutation === 'withdraw' || mutation === 'revoke')
          expect(membershipMutationAllowed(state, mutation)).toBe(true);
  });

  it('fails closed on unknown states instead of defaulting to permissive', () => {
    for (const state of ['', 'archived', 'OPEN ', 'PUBLISHED'])
      for (const mutation of mutations)
        expect(membershipMutationAllowed(state, mutation)).toBe(false);
  });

  it('maps every duty to one reviewed staff role', () => {
    expect(dutyRoles).toEqual({
      INSTRUCTOR: 'instructor',
      TEACHING_ASSISTANT: 'teaching_assistant',
      COORDINATOR: 'course_coordinator',
    });
    expect(teachingDuty.options).toEqual([
      'INSTRUCTOR',
      'TEACHING_ASSISTANT',
      'COORDINATOR',
    ]);
  });

  it('accepts only one complete canonical address and normalises case and space', () => {
    expect(membershipEmail.parse(' Student@Example.INVALID ')).toBe(
      'student@example.invalid',
    );
    for (const value of [
      '',
      'not-an-address',
      'student@',
      '@example.invalid',
      'student@example.invalid extra',
      'student@example.invalid,other@example.invalid',
      `${'x'.repeat(250)}@example.invalid`,
    ])
      expect(membershipEmail.safeParse(value).success).toBe(false);
  });

  it('refuses unknown keys and partial or wildcard lookups', () => {
    expect(enrollSchema.safeParse({ email: 'a@example.invalid' }).success).toBe(
      true,
    );
    for (const body of [
      { email: 'a@example.invalid', role: 'registrar' },
      { email: 'a@example.invalid', duty: 'INSTRUCTOR' },
      { email: 'a@example.invalid', expectedVersion: 0 },
      { email: '*@example.invalid' },
      { email: 'a@' },
      { e_mail: 'a@example.invalid' },
      {},
      { email: 42 },
    ])
      expect(enrollSchema.safeParse(body).success).toBe(false);
    for (const body of [
      { expectedVersion: 0, email: 'a@example.invalid' },
      { expectedVersion: -1 },
      { expectedVersion: 1.5 },
      { expectedVersion: 'one' },
      {},
    ])
      expect(withdrawSchema.safeParse(body).success).toBe(false);
    expect(withdrawSchema.parse({ expectedVersion: '3' })).toEqual({
      expectedVersion: 3,
    });
    for (const body of [
      { expectedVersion: 0, duty: 'INSTRUCTOR' },
      { expectedVersion: 0, revoked: 'now' },
    ])
      expect(revokeTeachingSchema.safeParse(body).success).toBe(false);
  });

  it('keeps the lookup budget short and finite', () => {
    expect(lookupBudget.window).toBe('15 minutes');
    expect(lookupBudget.attempts).toBeGreaterThan(0);
    expect(lookupBudget.attempts).toBeLessThan(1000);
  });
});
