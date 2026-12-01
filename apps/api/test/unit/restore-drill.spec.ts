import { measureDrill, type DrillTimeline } from '../../src/restore-drill';

const base: DrillTimeline = {
  declaredAt: '2026-12-01T10:00:00.000Z',
  consistencyPoint: '2026-12-01T03:00:00.000Z',
  phases: [
    {
      name: 'unseal-bundle',
      startedAt: '2026-12-01T10:00:00.000Z',
      endedAt: '2026-12-01T10:05:00.000Z',
      ok: true,
    },
    {
      name: 'restore-and-verify',
      startedAt: '2026-12-01T10:05:00.000Z',
      endedAt: '2026-12-01T10:35:00.000Z',
      ok: true,
    },
  ],
  serviceVerifiedAt: '2026-12-01T11:10:00.000Z',
  environment: {
    where: 'local Linux VM',
    synthetic: true,
    keysAndAccessPresent: true,
  },
};

describe('restore drill measurement (RPO and RTO, #30)', () => {
  it('measures RPO from the consistency point and RTO from the declared start', () => {
    const result = measureDrill(base);
    expect(result.rpoHours).toBeCloseTo(7, 6);
    expect(result.rpoMet).toBe(true);
    expect(result.rtoMinutes).toBeCloseTo(70, 6);
    expect(result.rtoMet).toBe(true);
    expect(result.phases.map((phase) => phase.minutes)).toEqual([5, 30]);
  });

  it('reports a breach of each target', () => {
    const result = measureDrill({
      ...base,
      consistencyPoint: '2026-11-30T05:00:00.000Z',
      serviceVerifiedAt: '2026-12-01T14:30:00.000Z',
    });
    expect(result.rpoMet).toBe(false);
    expect(result.rtoMet).toBe(false);
    expect(result.rtoMinutes).toBeCloseTo(270, 6);
  });

  it('measures no RTO when the service was never verified', () => {
    const result = measureDrill({ ...base, serviceVerifiedAt: null });
    expect(result.rtoMinutes).toBeNull();
    expect(result.rtoMet).toBeNull();
    expect(result.notes.join(' ')).toMatch(/never verified/);
  });

  it('does not compute a figure from impossible instants', () => {
    expect(
      measureDrill({ ...base, consistencyPoint: '2026-12-02T00:00:00.000Z' })
        .rpoHours,
    ).toBeNull();
    expect(
      measureDrill({ ...base, serviceVerifiedAt: '2026-12-01T09:00:00.000Z' })
        .rtoMinutes,
    ).toBeNull();
    expect(
      measureDrill({ ...base, declaredAt: 'nonsense' }).rpoHours,
    ).toBeNull();
  });

  it('states the fixture limitation and missing prerequisites', () => {
    const notes = measureDrill({
      ...base,
      environment: { where: 'x', synthetic: true, keysAndAccessPresent: false },
    }).notes.join(' ');
    expect(notes).toMatch(/Synthetic data/);
    expect(notes).toMatch(/Keys or access were not available/);
  });

  it('does not present a data-path-only exercise as a time to service', () => {
    const result = measureDrill({
      ...base,
      environment: { ...base.environment, serviceStarted: false },
    });
    expect(result.notes.join(' ')).toMatch(/No service was started/);
    expect(measureDrill(base).notes.join(' ')).not.toMatch(
      /No service was started/,
    );
  });

  it('flags a verified service whose phases failed', () => {
    const result = measureDrill({
      ...base,
      phases: [{ ...base.phases[0]!, ok: false }],
    });
    expect(result.notes.join(' ')).toMatch(
      /Phases failed but the service was marked verified/,
    );
  });
});
