import {
  offeringMutationAllowed,
  offeringTransitionAllowed,
  offeringTransitions,
  termTransitionAllowed,
} from '../../src/catalog-policy';

describe('reviewed offering lifecycle state machine', () => {
  const states = ['DRAFT', 'OPEN', 'CLOSED', 'ARCHIVED'] as const;

  it('allows exactly the documented forward transitions', () => {
    const allowed: string[] = [];
    for (const from of states)
      for (const to of states)
        if (offeringTransitionAllowed(from, to)) allowed.push(`${from}->${to}`);
    expect(allowed).toEqual([
      'DRAFT->OPEN',
      'OPEN->CLOSED',
      'CLOSED->ARCHIVED',
    ]);
  });

  it('treats archival as terminal and rejects unknown states', () => {
    expect(offeringTransitions.ARCHIVED).toEqual([]);
    for (const to of states)
      expect(offeringTransitionAllowed('ARCHIVED', to)).toBe(false);
    for (const from of ['', 'archived', 'DRAFT ', 'PUBLISHED'])
      for (const to of states)
        expect(offeringTransitionAllowed(from, to)).toBe(false);
  });

  it('never permits a self-transition or a skip', () => {
    for (const state of states) {
      expect(offeringTransitionAllowed(state, state)).toBe(false);
    }
    expect(offeringTransitionAllowed('DRAFT', 'CLOSED')).toBe(false);
    expect(offeringTransitionAllowed('DRAFT', 'ARCHIVED')).toBe(false);
    expect(offeringTransitionAllowed('OPEN', 'ARCHIVED')).toBe(false);
    expect(offeringTransitionAllowed('CLOSED', 'DRAFT')).toBe(false);
  });

  it('keeps archived offerings read-only for ordinary updates', () => {
    for (const state of states) {
      expect(offeringMutationAllowed(state, 'update')).toBe(state === 'DRAFT');
      expect(offeringMutationAllowed(state, 'lifecycle')).toBe(
        state !== 'ARCHIVED',
      );
    }
    expect(offeringMutationAllowed('ARCHIVED', 'update')).toBe(false);
    expect(offeringMutationAllowed('ARCHIVED', 'lifecycle')).toBe(false);
  });

  it('applies the same reviewed shape to academic terms', () => {
    const allowed: string[] = [];
    for (const from of ['PLANNED', 'ACTIVE', 'CLOSED'])
      for (const to of ['PLANNED', 'ACTIVE', 'CLOSED'])
        if (termTransitionAllowed(from, to)) allowed.push(`${from}->${to}`);
    expect(allowed).toEqual(['PLANNED->ACTIVE', 'ACTIVE->CLOSED']);
    expect(termTransitionAllowed('CLOSED', 'ACTIVE')).toBe(false);
    expect(termTransitionAllowed('ACTIVE', 'PLANNED')).toBe(false);
    expect(termTransitionAllowed('unknown', 'ACTIVE')).toBe(false);
  });
});
