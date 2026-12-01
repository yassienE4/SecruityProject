/**
 * Measurement of one restore exercise (#30): the RPO against the 24-hour target
 * and the RTO against the conditional four-hour target.
 *
 * The specification keeps both as acceptance targets *until measured*, so this
 * module only computes what a recorded timeline supports and says plainly when it
 * supports nothing. It never fills a missing instant in.
 *
 *   RPO  the age of the restored consistency point at the instant recovery was
 *        declared: the data that would be lost. It is measured from the point the
 *        backup says it is consistent to, not from when the upload finished.
 *   RTO  from the declared recovery start to the instant the restored service was
 *        verified clean (hold in place, old credentials refused, restricted
 *        recovery state, academic consistency). A healthy login page is not that.
 *
 * The RTO is conditional: it assumes the recovery key bundle, its passphrase, the
 * provider credentials and an operator are available at the declared start. A drill
 * that had them waiting measures the procedure, not the time to find them.
 */

export type DrillPhase = {
  name: string;
  startedAt: string;
  endedAt: string | null;
  ok: boolean;
};

export type DrillTimeline = {
  declaredAt: string;
  consistencyPoint: string;
  phases: DrillPhase[];
  /** Set only once every verification passed on the restored service. */
  serviceVerifiedAt: string | null;
  environment: {
    where: string;
    synthetic: boolean;
    keysAndAccessPresent: boolean;
    /**
     * False when the exercise stopped at the data path (restore, hold, reconcile,
     * checks) and never started the application. The RTO is then not a time to
     * service. Absent means true.
     */
    serviceStarted?: boolean;
  };
};

export type DrillMeasurement = {
  rpoHours: number | null;
  rpoTargetHours: number;
  rpoMet: boolean | null;
  rtoMinutes: number | null;
  rtoTargetMinutes: number;
  rtoMet: boolean | null;
  phases: { name: string; minutes: number | null; ok: boolean }[];
  /** Why a figure is absent or unreliable. Empty when everything was measured. */
  notes: string[];
};

const minutesBetween = (from: string, to: string) =>
  (Date.parse(to) - Date.parse(from)) / 60_000;

export function measureDrill(
  timeline: DrillTimeline,
  targets: { rpoHours?: number; rtoHours?: number } = {},
): DrillMeasurement {
  const rpoTargetHours = targets.rpoHours ?? 24;
  const rtoTargetMinutes = (targets.rtoHours ?? 4) * 60;
  const notes: string[] = [];

  const declared = Date.parse(timeline.declaredAt);
  const point = Date.parse(timeline.consistencyPoint);
  let rpoHours: number | null = null;
  if (Number.isNaN(declared) || Number.isNaN(point))
    notes.push('The declared start or the consistency point is unreadable.');
  else if (point > declared)
    notes.push(
      'The consistency point is after the declared start; RPO is not computed.',
    );
  else rpoHours = (declared - point) / 3_600_000;

  let rtoMinutes: number | null = null;
  if (!timeline.serviceVerifiedAt)
    notes.push(
      'The restored service was never verified, so no RTO was measured.',
    );
  else if (
    Number.isNaN(Date.parse(timeline.serviceVerifiedAt)) ||
    Number.isNaN(declared)
  )
    notes.push('The verification instant is unreadable.');
  else if (Date.parse(timeline.serviceVerifiedAt) < declared)
    notes.push(
      'The service was verified before recovery was declared; RTO is not computed.',
    );
  else
    rtoMinutes = minutesBetween(
      timeline.declaredAt,
      timeline.serviceVerifiedAt,
    );

  const failed = timeline.phases.filter((phase) => !phase.ok);
  if (failed.length > 0 && timeline.serviceVerifiedAt)
    notes.push(
      `Phases failed but the service was marked verified: ${failed.map((phase) => phase.name).join(', ')}.`,
    );
  if (!timeline.environment.keysAndAccessPresent)
    notes.push(
      'Keys or access were not available at the declared start; the RTO is not the conditional four-hour figure.',
    );
  if (timeline.environment.serviceStarted === false)
    notes.push(
      'No service was started; the RTO covers the data path only and is not a time to verified service.',
    );
  if (timeline.environment.synthetic)
    notes.push(
      'Synthetic data on the stated host only; an actual human-operated recovery, real data volume and real approvals were not exercised.',
    );

  return {
    rpoHours,
    rpoTargetHours,
    rpoMet: rpoHours === null ? null : rpoHours <= rpoTargetHours,
    rtoMinutes,
    rtoTargetMinutes,
    rtoMet: rtoMinutes === null ? null : rtoMinutes <= rtoTargetMinutes,
    phases: timeline.phases.map((phase) => ({
      name: phase.name,
      minutes:
        phase.endedAt === null
          ? null
          : minutesBetween(phase.startedAt, phase.endedAt),
      ok: phase.ok,
    })),
    notes,
  };
}
