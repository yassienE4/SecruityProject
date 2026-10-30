import {
  assessAttempts,
  attemptUsable,
  isTimely,
  scanStateDescription,
  scanUnresolved,
  staffInspectionQuerySchema,
  submissionCreateSchema,
  submissionQuerySchema,
  submissionUploadFieldsSchema,
  type AttemptView,
  type ScanState,
} from '../../src/submission-policy';

const due = new Date('2027-01-15T23:59:00.000Z');
const extended = new Date('2027-01-22T23:59:00.000Z');
const assignmentId = '10000000-0000-4000-8000-000000000001';
const privateFileId = '10000000-0000-4000-8000-000000000002';
const offeringId = '10000000-0000-4000-8000-000000000003';

/** One attempt with only the fields the selection rule reads. */
function attempt(
  attemptNumber: number,
  scanState: ScanState,
  receivedAt: Date = due,
): AttemptView {
  return {
    id: `attempt-${attemptNumber}`,
    attemptNumber,
    personId: 'person-1',
    receivedAt,
    scanState,
  };
}

describe('submission attempt policy', () => {
  it('accepts only the exact strict upload and query shapes', () => {
    expect(
      submissionUploadFieldsSchema.safeParse({
        assignmentId,
        filename: 'submission.pdf',
      }).success,
    ).toBe(true);
    expect(
      submissionCreateSchema.safeParse({ assignmentId, privateFileId }).success,
    ).toBe(true);
    expect(submissionQuerySchema.safeParse({}).success).toBe(true);
    expect(submissionQuerySchema.safeParse({ limit: '25' }).success).toBe(true);
    expect(staffInspectionQuerySchema.safeParse({}).success).toBe(true);
    expect(
      staffInspectionQuerySchema.safeParse({ offeringId, limit: 5 }).success,
    ).toBe(true);

    // There is no field for a client clock, an upload start or a receipt time:
    // the strict schemas refuse one rather than accepting and ignoring it.
    for (const body of [
      {
        assignmentId,
        filename: 'submission.pdf',
        receivedAt: due.toISOString(),
      },
      {
        assignmentId,
        filename: 'submission.pdf',
        uploadedAt: due.toISOString(),
      },
      {
        assignmentId,
        filename: 'submission.pdf',
        clientTime: due.toISOString(),
      },
      { assignmentId, filename: 'submission.pdf', offeringId: assignmentId },
    ])
      expect(submissionUploadFieldsSchema.safeParse(body).success).toBe(false);
    expect(
      submissionCreateSchema.safeParse({
        assignmentId,
        privateFileId,
        receivedAt: due.toISOString(),
      }).success,
    ).toBe(false);

    for (const body of [
      { assignmentId: 'assignment', filename: 'submission.pdf' },
      { assignmentId, filename: '' },
      { assignmentId, filename: 'x'.repeat(121) },
      { filename: 'submission.pdf' },
    ])
      expect(submissionUploadFieldsSchema.safeParse(body).success).toBe(false);

    for (const query of [
      { limit: 0 },
      { limit: 51 },
      { limit: 'ten' },
      { assignmentId: 'not-a-uuid' },
      { offeringId: 'not-a-uuid' },
      { after: 'cursor' },
    ]) {
      expect(submissionQuerySchema.safeParse(query).success).toBe(false);
      expect(staffInspectionQuerySchema.safeParse(query).success).toBe(false);
    }
  });

  it('treats only a clean verdict as usable and resolves only clean or rejected', () => {
    expect(attemptUsable('CLEAN')).toBe(true);
    for (const state of ['PENDING', 'REJECTED', 'ERROR'] as const)
      expect(attemptUsable(state)).toBe(false);

    // A rejection is decided: no retry can turn it into a usable attempt, so it
    // must not hold publication. Pending and error may still resolve.
    expect(scanUnresolved('PENDING')).toBe(true);
    expect(scanUnresolved('ERROR')).toBe(true);
    expect(scanUnresolved('CLEAN')).toBe(false);
    expect(scanUnresolved('REJECTED')).toBe(false);
  });

  it('accepts the deadline instant itself as timely and refuses one millisecond later', () => {
    expect(isTimely(new Date(due.getTime() - 1), due)).toBe(true);
    expect(isTimely(due, due)).toBe(true);
    expect(isTimely(new Date(due.getTime() + 1), due)).toBe(false);
    // The same receipt is late against the assignment deadline and timely
    // against that student's own extension, which is the whole point of
    // deriving timeliness from the *current* effective deadline.
    const afterDue = new Date(due.getTime() + 60_000);
    expect(isTimely(afterDue, due)).toBe(false);
    expect(isTimely(afterDue, extended)).toBe(true);
  });

  it('selects the latest timely clean attempt and ignores array order', () => {
    const attempts = [
      attempt(1, 'CLEAN'),
      attempt(3, 'PENDING'),
      attempt(2, 'CLEAN'),
    ];
    const assessment = assessAttempts(attempts, due);
    expect(assessment.eligibleAttemptId).toBe('attempt-2');
    expect(assessment.eligibleAttemptNumber).toBe(2);
    // The later pending attempt is real, so the earlier clean attempt is not
    // merely "the last one": the fact has to be stated.
    expect(assessment.aLaterAttemptIsNotEligible).toBe(true);
    // It may still become clean, so publication must wait.
    expect(assessment.publicationHeld).toBe(true);
    expect(assessment.heldBy).toEqual([
      { id: 'attempt-3', attemptNumber: 3, scanState: 'PENDING' },
    ]);
    expect(assessment.lateAttempts).toBe(0);
  });

  it('never lets a later pending, rejected or errored attempt erase an earlier clean one', () => {
    for (const state of ['PENDING', 'REJECTED', 'ERROR'] as const) {
      const assessment = assessAttempts(
        [attempt(1, 'CLEAN'), attempt(2, state)],
        due,
      );
      expect(assessment.eligibleAttemptNumber).toBe(1);
      expect(assessment.aLaterAttemptIsNotEligible).toBe(true);
    }
    // A rejection is decided, so it does not hold publication either.
    const rejected = assessAttempts(
      [attempt(1, 'CLEAN'), attempt(2, 'REJECTED')],
      due,
    );
    expect(rejected.publicationHeld).toBe(false);
    expect(rejected.heldBy).toEqual([]);
  });

  it('never selects a late attempt even after it becomes clean', () => {
    const late = new Date(due.getTime() + 1);
    const assessment = assessAttempts(
      [attempt(1, 'CLEAN'), attempt(2, 'CLEAN', late)],
      due,
    );
    expect(assessment.eligibleAttemptNumber).toBe(1);
    expect(assessment.lateAttempts).toBe(1);
    expect(assessment.aLaterAttemptIsNotEligible).toBe(true);
    // A late attempt cannot become eligible, so its scan holds nothing.
    expect(assessment.publicationHeld).toBe(false);

    // With no timely attempt at all, nothing is selected and nothing is held by
    // the late one, so a late upload can never be "pending on behalf of" a result.
    const onlyLate = assessAttempts([attempt(1, 'PENDING', late)], due);
    expect(onlyLate.eligibleAttemptId).toBeNull();
    expect(onlyLate.eligibleAttemptNumber).toBeNull();
    expect(onlyLate.lateAttempts).toBe(1);
    expect(onlyLate.publicationHeld).toBe(false);
    expect(onlyLate.aLaterAttemptIsNotEligible).toBe(false);
  });

  it('holds publication while any relevant timely attempt is unresolved', () => {
    // An earlier clean attempt does not license publication while a later timely
    // attempt could still become the selected one.
    expect(
      assessAttempts([attempt(1, 'CLEAN'), attempt(2, 'PENDING')], due)
        .publicationHeld,
    ).toBe(true);
    // ...including when the unresolved attempt is the earlier one.
    const earlierPending = assessAttempts(
      [attempt(1, 'PENDING'), attempt(2, 'CLEAN')],
      due,
    );
    expect(earlierPending.publicationHeld).toBe(true);
    expect(earlierPending.eligibleAttemptNumber).toBe(2);
    expect(earlierPending.heldBy).toEqual([
      { id: 'attempt-1', attemptNumber: 1, scanState: 'PENDING' },
    ]);
    expect(
      assessAttempts([attempt(1, 'CLEAN'), attempt(2, 'ERROR')], due)
        .publicationHeld,
    ).toBe(true);
    // A merely pending first attempt with no clean one holds publication and
    // selects nothing.
    const nothingSelected = assessAttempts([attempt(1, 'PENDING')], due);
    expect(nothingSelected.eligibleAttemptId).toBeNull();
    expect(nothingSelected.publicationHeld).toBe(true);
    // Only one student's attempts are passed in, so one student's pending scan
    // cannot hold another student's selection in this pure rule.
    expect(assessAttempts([], due)).toEqual({
      eligibleAttemptId: null,
      eligibleAttemptNumber: null,
      publicationHeld: false,
      heldBy: [],
      lateAttempts: 0,
      aLaterAttemptIsNotEligible: false,
    });
  });

  it('moves an attempt between false and true only through the effective deadline', () => {
    const received = new Date('2027-01-20T09:00:00.000Z');
    // Before an extension this receipt is late and cannot be selected.
    const before = assessAttempts([attempt(1, 'CLEAN', received)], due);
    expect(before.eligibleAttemptId).toBeNull();
    expect(before.lateAttempts).toBe(1);
    // After the extension it is timely and becomes the selected attempt, with no
    // stored flag to migrate: the same immutable receipt is re-evaluated.
    const after = assessAttempts([attempt(1, 'CLEAN', received)], extended);
    expect(after.eligibleAttemptId).toBe('attempt-1');
    expect(after.lateAttempts).toBe(0);
    // A shortened extension takes it back out again.
    const shortened = assessAttempts(
      [attempt(1, 'CLEAN', received)],
      new Date('2027-01-19T09:00:00.000Z'),
    );
    expect(shortened.eligibleAttemptId).toBeNull();
  });

  it('states each scan state in fixed wording that cannot read as clean', () => {
    for (const state of ['PENDING', 'REJECTED', 'ERROR'] as const) {
      const text = scanStateDescription(state, true);
      // None of these may read as the clean/usable state. `ERROR` may *mention*
      // a retry reaching a clean verdict; what it must never do is claim it.
      expect(text).not.toMatch(/— usable for assessment/);
      expect(text.startsWith('Clean')).toBe(false);
      expect(text).toMatch(/effective deadline/);
    }
    expect(scanStateDescription('CLEAN', true)).toMatch(
      /^Clean — usable for assessment when this attempt is the latest timely clean one\./,
    );
    expect(scanStateDescription('PENDING', true)).toMatch(/not usable/);
    expect(scanStateDescription('REJECTED', true)).toMatch(
      /never downloadable and never selected/,
    );
    expect(scanStateDescription('ERROR', true)).toMatch(/failed closed/);
    // The timeliness sentence is the same for every state and always names the
    // effective deadline rather than a client clock.
    for (const state of ['PENDING', 'CLEAN', 'REJECTED', 'ERROR'] as const) {
      expect(scanStateDescription(state, true)).toContain(
        'Received by the server on or before your effective deadline.',
      );
      expect(scanStateDescription(state, false)).toContain(
        'Received by the server after your effective deadline, so it cannot be selected.',
      );
    }
  });
});
