import {
  amendmentDecisionReadiness,
  amendmentDecisionSchema,
  amendmentIndependence,
  amendmentQuerySchema,
  amendmentRequestReadiness,
  amendmentRequestSchema,
  amendmentRequirement,
  presentAmendment,
  type AmendmentRecord,
  type PublishedTarget,
} from '../../src/amendment-policy';

const gradeId = '20000000-0000-4000-8000-000000000001';
const assignmentId = '20000000-0000-4000-8000-000000000002';
const enrollmentId = '20000000-0000-4000-8000-000000000003';
const personId = '20000000-0000-4000-8000-000000000004';
const offeringId = '20000000-0000-4000-8000-000000000005';
const attemptId = '20000000-0000-4000-8000-000000000006';
const otherAttemptId = '20000000-0000-4000-8000-000000000007';
const requesterId = '20000000-0000-4000-8000-000000000008';
const requesterPersonId = '20000000-0000-4000-8000-000000000009';
const approverPersonId = '20000000-0000-4000-8000-00000000000a';
const approverId = '20000000-0000-4000-8000-00000000000b';
const otherId = '20000000-0000-4000-8000-00000000000c';

const now = new Date('2027-02-01T12:00:00.000Z');
const later = new Date('2027-02-02T12:00:00.000Z');
const expired = new Date('2027-02-03T12:00:00.000Z');

const latest: PublishedTarget = {
  revision: 1,
  attemptId: otherAttemptId,
  score: 61,
  feedback: 'Adequate answer.',
  maximumScore: 100,
};

function requestBody(overrides: Record<string, unknown> = {}) {
  return {
    gradeId,
    expectedRevision: 1,
    attemptId,
    proposedScore: 74,
    proposedFeedback: 'The second answer was marked too harshly.',
    reason: 'The rubric was applied unevenly by the first marker.',
    ...overrides,
  };
}

function readiness(overrides: Record<string, unknown> = {}) {
  return amendmentRequestReadiness({
    expectedRevision: 1,
    latest,
    proposed: { attemptId, score: 74, feedback: 'Corrected feedback.' },
    attempt: { live: true, scanState: 'CLEAN' },
    ...overrides,
  });
}

function record(overrides: Partial<AmendmentRecord> = {}): AmendmentRecord {
  return {
    id: '20000000-0000-4000-8000-00000000000d',
    gradeId,
    assignmentId,
    enrollmentId,
    personId,
    offeringId,
    expectedRevision: 1,
    attemptId,
    attemptNumber: 2,
    proposedScore: 74,
    proposedFeedback: 'Corrected feedback.',
    reason: 'The rubric was applied unevenly by the first marker.',
    status: 'PENDING',
    requestedBy: requesterId,
    requestedAt: now,
    expiresAt: later,
    decidedBy: null,
    decidedAt: null,
    resultingRevision: null,
    version: 0,
    requesterPersonId,
    latestRevision: 1,
    ...overrides,
  };
}

describe('amendment policy', () => {
  it('accepts the exact strict request shape and nothing wider', () => {
    expect(amendmentRequestSchema.safeParse(requestBody()).success).toBe(true);
    // The container, the student, the offering, the frozen denominator and the
    // requester are read from the record and the session; a body cannot name
    // them, so a caller cannot substitute a different student's mark.
    for (const extra of [
      { personId },
      { enrollmentId },
      { assignmentId },
      { offeringId },
      { maximumScore: 100 },
      { score: 74 },
      { status: 'APPROVED' },
      { requestedBy: requesterId },
      { expiresAt: '2027-03-01T00:00:00.000Z' },
      { revision: 2 },
    ]) {
      expect(amendmentRequestSchema.safeParse(requestBody(extra)).success).toBe(
        false,
      );
    }
    for (const missing of [
      'gradeId',
      'expectedRevision',
      'attemptId',
      'proposedScore',
      'reason',
    ]) {
      const body: Record<string, unknown> = requestBody();
      delete body[missing];
      expect(amendmentRequestSchema.safeParse(body).success).toBe(false);
    }
    // `proposedFeedback` is legitimately optional: correcting the mark without
    // written feedback is a normal correction.
    const noFeedback: Record<string, unknown> = requestBody();
    delete noFeedback.proposedFeedback;
    const parsed = amendmentRequestSchema.parse(noFeedback);
    expect(parsed.proposedFeedback).toBe('');
  });

  it('refuses a malformed score, an uncoercible revision and a thin reason', () => {
    // The score is never coerced: `null`, `""` and `false` would otherwise
    // silently become a real zero mark.
    for (const proposedScore of [null, '', false, '74', 74.5, -1, 10_001]) {
      expect(
        amendmentRequestSchema.safeParse(requestBody({ proposedScore }))
          .success,
      ).toBe(false);
    }
    for (const expectedRevision of [0, -1, 'x', 1.5]) {
      expect(
        amendmentRequestSchema.safeParse(requestBody({ expectedRevision }))
          .success,
      ).toBe(false);
    }
    // The reason must actually say something: nine characters is refused, ten
    // is accepted, and whitespace does not count towards the minimum.
    expect(
      amendmentRequestSchema.safeParse(requestBody({ reason: 'too short' }))
        .success,
    ).toBe(false);
    expect(
      amendmentRequestSchema.safeParse(requestBody({ reason: '          ' }))
        .success,
    ).toBe(false);
    expect(
      amendmentRequestSchema.safeParse(requestBody({ reason: 'ten chars!' }))
        .success,
    ).toBe(true);
    expect(
      amendmentRequestSchema.safeParse(
        requestBody({ reason: 'a'.repeat(1001) }),
      ).success,
    ).toBe(false);
    expect(
      amendmentRequestSchema.safeParse(
        requestBody({ reason: `bad\u0000reason` }),
      ).success,
    ).toBe(false);
  });

  it('keeps feedback plain text and bounded', () => {
    const hostile = '<script>alert(1)</script> & "quoted"';
    expect(
      amendmentRequestSchema.parse(requestBody({ proposedFeedback: hostile }))
        .proposedFeedback,
    ).toBe(hostile);
    expect(
      amendmentRequestSchema.safeParse(
        requestBody({ proposedFeedback: 'x'.repeat(4001) }),
      ).success,
    ).toBe(false);
    expect(
      amendmentRequestSchema.safeParse(
        requestBody({ proposedFeedback: 'bad\u0007body' }),
      ).success,
    ).toBe(false);
  });

  it('accepts only a bounded listing query', () => {
    expect(amendmentQuerySchema.parse({}).limit).toBe(20);
    expect(amendmentQuerySchema.parse({ limit: '50' }).limit).toBe(50);
    for (const query of [
      { limit: '0' },
      { limit: '51' },
      { gradeId: 'nope' },
      { personId },
      { status: 'APPROVED' },
    ])
      expect(amendmentQuerySchema.safeParse(query).success).toBe(false);
    expect(amendmentQuerySchema.parse({ gradeId }).gradeId).toBe(gradeId);
  });

  it('decides with no payload and no invented decision', () => {
    expect(
      amendmentDecisionSchema.safeParse({
        decision: 'APPROVE',
        expectedVersion: 0,
      }).success,
    ).toBe(true);
    expect(
      amendmentDecisionSchema.safeParse({
        decision: 'REJECT',
        expectedVersion: 3,
      }).success,
    ).toBe(true);
    // A decision is about the request that exists. There is no field to change
    // the attempt, the score, the feedback or the reason: that is a new request.
    for (const extra of [
      { proposedScore: 99 },
      { proposedFeedback: 'changed' },
      { attemptId },
      { reason: 'a different reason entirely' },
      { expectedRevision: 2 },
      { status: 'APPROVED' },
    ]) {
      expect(
        amendmentDecisionSchema.safeParse({
          decision: 'APPROVE',
          expectedVersion: 0,
          ...extra,
        }).success,
      ).toBe(false);
    }
    for (const decision of ['approve', 'APPROVED', 'AMEND', '', null]) {
      expect(
        amendmentDecisionSchema.safeParse({ decision, expectedVersion: 0 })
          .success,
      ).toBe(false);
    }
    for (const expectedVersion of [-1, 1.5, 'x']) {
      expect(
        amendmentDecisionSchema.safeParse({
          decision: 'APPROVE',
          expectedVersion,
        }).success,
      ).toBe(false);
    }
  });

  it('is ready only when the proposal is a real, bounded correction', () => {
    const ready = readiness();
    expect(ready.ready).toBe(true);
    expect(ready.blockers).toEqual([]);
    expect(ready.description).toMatch(/corrects published revision 1/);
    expect(ready.description).toMatch(/independent person approves it/);
  });

  it('refuses a correction with nothing to correct', () => {
    expect(readiness({ latest: null }).blockers).toEqual([
      'NO_PUBLISHED_RESULT',
    ]);
  });

  it('refuses a stale expected revision rather than reinterpreting it', () => {
    // The request names revision 1, but the container is now on revision 2.
    const stale = readiness({
      expectedRevision: 1,
      latest: { ...latest, revision: 2 },
    });
    expect(stale.ready).toBe(false);
    expect(stale.blockers).toEqual(['STALE_EXPECTED_REVISION']);
  });

  it('refuses a missing, deleted or unclean attempt', () => {
    expect(readiness({ attempt: null }).blockers).toEqual(['ATTEMPT_NOT_LIVE']);
    expect(
      readiness({ attempt: { live: false, scanState: 'CLEAN' } }).blockers,
    ).toEqual(['ATTEMPT_NOT_LIVE']);
    // A failed scan of a live attempt is its own reason.
    expect(
      readiness({ attempt: { live: true, scanState: 'REJECTED' } }).blockers,
    ).toEqual(['ATTEMPT_NOT_CLEAN']);
    expect(
      readiness({ attempt: { live: true, scanState: 'PENDING' } }).blockers,
    ).toEqual(['ATTEMPT_NOT_CLEAN']);
  });

  it('corrects the mark, never the frozen denominator', () => {
    // At the frozen maximum is legitimate; one hundredth over is not.
    expect(
      readiness({
        proposed: { attemptId, score: 100, feedback: 'Full marks.' },
      }).ready,
    ).toBe(true);
    expect(
      readiness({
        proposed: { attemptId, score: 101, feedback: 'Full marks.' },
      }).blockers,
    ).toEqual(['SCORE_OUTSIDE_FROZEN_MAXIMUM']);
  });

  it('refuses a proposal that changes nothing', () => {
    const unchanged = readiness({
      proposed: {
        attemptId: latest.attemptId,
        score: latest.score,
        feedback: latest.feedback,
      },
    });
    expect(unchanged.blockers).toEqual(['PAYLOAD_UNCHANGED']);
    // Naming a different attempt *is* a change, even at the same score.
    expect(
      readiness({
        proposed: {
          attemptId,
          score: latest.score,
          feedback: latest.feedback,
        },
      }).ready,
    ).toBe(true);
  });

  it('refuses a second live request for one published revision', () => {
    expect(readiness({ openRequestExists: true }).blockers).toEqual([
      'OPEN_REQUEST_EXISTS',
    ]);
    // A rejected request is not live, so the caller passes `false` and may ask
    // again; the policy itself has no stored state to disagree about.
    expect(readiness({ openRequestExists: false }).ready).toBe(true);
  });

  it('reports every request blocker at once, in a stable order', () => {
    const all = readiness({
      expectedRevision: 1,
      latest: { ...latest, revision: 2 },
      // Naming the already-published attempt, score and feedback changes nothing,
      // so the payload blocker joins the state blockers rather than replacing
      // them: the requester sees every reason in one answer.
      proposed: {
        attemptId: latest.attemptId,
        score: latest.score,
        feedback: latest.feedback,
      },
      attempt: { live: true, scanState: 'PENDING' },
      openRequestExists: true,
    });
    expect(all.blockers).toEqual([
      'STALE_EXPECTED_REVISION',
      'ATTEMPT_NOT_CLEAN',
      'PAYLOAD_UNCHANGED',
      'OPEN_REQUEST_EXISTS',
    ]);
    expect(all.description.split('. ').length).toBeGreaterThan(3);

    // A score outside the frozen maximum is its own reason and does not need to
    // be accompanied by the others.
    expect(
      readiness({
        proposed: { attemptId, score: 101, feedback: 'Too high.' },
      }).blockers,
    ).toEqual(['SCORE_OUTSIDE_FROZEN_MAXIMUM']);
  });

  it('compares independence on people, not accounts', () => {
    // A second account of the requester is the same person: not independent.
    expect(
      amendmentIndependence({
        requesterPersonId,
        studentPersonId: personId,
        approverPersonId: requesterPersonId,
      }),
    ).toEqual(['APPROVER_IS_REQUESTER']);
    // An approver who is the student is not independent either.
    expect(
      amendmentIndependence({
        requesterPersonId,
        studentPersonId: personId,
        approverPersonId: personId,
      }),
    ).toEqual(['APPROVER_OWNS_RECORD']);
    expect(
      amendmentIndependence({
        requesterPersonId: personId,
        studentPersonId: personId,
        approverPersonId: personId,
      }),
    ).toEqual(['APPROVER_IS_REQUESTER', 'APPROVER_OWNS_RECORD']);
    expect(
      amendmentIndependence({
        requesterPersonId,
        studentPersonId: personId,
        approverPersonId,
      }),
    ).toEqual([]);
  });

  it('decides only a pending request that is still decidable', () => {
    const base = {
      status: 'PENDING',
      version: 0,
      expectedVersion: 0,
      expiresAt: later,
      now,
      latestRevision: 1,
      expectedRevision: 1,
      requesterEligible: true,
    };
    const ready = amendmentDecisionReadiness(base);
    expect(ready.ready).toBe(true);
    expect(ready.description).toMatch(/appends published revision 2/);

    // Equality on the expiry instant is still decidable; one millisecond later
    // it is not.
    expect(amendmentDecisionReadiness({ ...base, now: later }).ready).toBe(
      true,
    );
    expect(
      amendmentDecisionReadiness({
        ...base,
        now: new Date(later.getTime() + 1),
      }).blockers,
    ).toEqual(['REQUEST_EXPIRED']);
  });

  it('refuses a decided, moved, superseded or orphaned request', () => {
    const base = {
      status: 'PENDING' as const,
      version: 0,
      expectedVersion: 0,
      expiresAt: later,
      now,
      latestRevision: 1,
      expectedRevision: 1,
      requesterEligible: true,
    };
    expect(
      amendmentDecisionReadiness({ ...base, status: 'APPROVED' }).blockers,
    ).toEqual(['ALREADY_DECIDED']);
    expect(
      amendmentDecisionReadiness({ ...base, status: 'REJECTED' }).blockers,
    ).toEqual(['ALREADY_DECIDED']);
    // A decider whose copy is one version behind must refresh, not overwrite.
    expect(
      amendmentDecisionReadiness({
        ...base,
        version: 1,
        expectedVersion: 0,
      }).blockers,
    ).toEqual(['STALE_VERSION']);
    // The revision this request corrects was superseded meanwhile.
    expect(
      amendmentDecisionReadiness({ ...base, latestRevision: 2 }).blockers,
    ).toEqual(['TARGET_NO_LONGER_LATEST']);
    // The requester lost the delegation they proposed under.
    expect(
      amendmentDecisionReadiness({ ...base, requesterEligible: false })
        .blockers,
    ).toEqual(['REQUESTER_NO_LONGER_ELIGIBLE']);
    // A read of the surface (no `expectedVersion`) never claims staleness.
    expect(
      amendmentDecisionReadiness({
        ...base,
        version: 1,
        expectedVersion: undefined,
      }).ready,
    ).toBe(true);
  });

  it('presents a pending request with the actions the viewer actually holds', () => {
    const reviewer = presentAmendment(record(), {
      keys: new Map(),
      viewerUserId: approverId,
      viewerPersonId: approverPersonId,
      now,
      canApprove: true,
      canReject: true,
      requesterEligible: true,
    });
    expect(reviewer.canApprove).toBe(true);
    expect(reviewer.canReject).toBe(true);
    expect(reviewer.requestedByMe).toBe(false);
    expect(reviewer.decidedByMe).toBe(false);
    expect(reviewer.proposedFeedback).toBe('Corrected feedback.');
    expect(reviewer.reason).toMatch(/rubric/);
    expect(reviewer.description).toMatch(/pending exactly one independent/);
    // The requester's own identifier is never emitted, only "was this me".
    expect(JSON.stringify(reviewer)).not.toContain(requesterId);

    // The requester reads the same record and cannot act on it.
    const requester = presentAmendment(record(), {
      keys: new Map(),
      viewerUserId: requesterId,
      viewerPersonId: requesterPersonId,
      now,
      canApprove: true,
      canReject: true,
      requesterEligible: true,
    });
    expect(requester.requestedByMe).toBe(true);
    expect(requester.canApprove).toBe(false);
    expect(requester.canReject).toBe(false);
    expect(requester.independenceBlockers).toEqual(['APPROVER_IS_REQUESTER']);
    expect(requester.description).toMatch(/different person/);
  });

  it('never lets the student decide their own record', () => {
    const student = presentAmendment(record(), {
      keys: new Map(),
      viewerUserId: otherId,
      viewerPersonId: personId,
      now,
      canApprove: true,
      canReject: true,
      requesterEligible: true,
    });
    expect(student.canApprove).toBe(false);
    expect(student.canReject).toBe(false);
    expect(student.independenceBlockers).toEqual(['APPROVER_OWNS_RECORD']);
  });

  it('withholds the actions on a blockaded request but still shows the reason', () => {
    const expiredView = presentAmendment(record(), {
      keys: new Map(),
      viewerUserId: approverId,
      viewerPersonId: approverPersonId,
      now: expired,
      canApprove: true,
      canReject: true,
      requesterEligible: true,
    });
    expect(expiredView.expired).toBe(true);
    expect(expiredView.blockers).toEqual(['REQUEST_EXPIRED']);
    expect(expiredView.canApprove).toBe(false);
    expect(expiredView.description).toMatch(/expired before it was decided/);

    const revoked = presentAmendment(record(), {
      keys: new Map(),
      viewerUserId: approverId,
      viewerPersonId: approverPersonId,
      now,
      canApprove: true,
      canReject: true,
      requesterEligible: false,
    });
    expect(revoked.blockers).toEqual(['REQUESTER_NO_LONGER_ELIGIBLE']);
    expect(revoked.canApprove).toBe(false);

    // Holding no action is enough on its own, even on a perfectly decidable row.
    const noAction = presentAmendment(record(), {
      keys: new Map(),
      viewerUserId: approverId,
      viewerPersonId: approverPersonId,
      now,
      canApprove: false,
      canReject: false,
      requesterEligible: true,
    });
    expect(noAction.blockers).toEqual([]);
    expect(noAction.canApprove).toBe(false);
    expect(noAction.canReject).toBe(false);
  });

  it('describes a decided request without offering another decision', () => {
    const approved = presentAmendment(
      record({
        status: 'APPROVED',
        version: 1,
        decidedBy: approverId,
        decidedAt: now,
        resultingRevision: 2,
        latestRevision: 2,
      }),
      {
        keys: new Map(),
        viewerUserId: approverId,
        viewerPersonId: approverPersonId,
        now,
        canApprove: true,
        canReject: true,
        requesterEligible: true,
      },
    );
    expect(approved.canApprove).toBe(false);
    expect(approved.canReject).toBe(false);
    expect(approved.decidedByMe).toBe(true);
    expect(approved.resultingRevision).toBe(2);
    expect(approved.description).toMatch(/earlier revision remains readable/);

    const rejected = presentAmendment(
      record({
        status: 'REJECTED',
        version: 1,
        decidedBy: approverId,
        decidedAt: now,
      }),
      {
        keys: new Map(),
        viewerUserId: approverId,
        viewerPersonId: approverPersonId,
        now,
        canApprove: true,
        canReject: true,
        requesterEligible: true,
      },
    );
    expect(rejected.canApprove).toBe(false);
    expect(rejected.description).toMatch(/mark the student reads is unchanged/);
  });

  it('states the rule both the requester and the reviewer read', () => {
    expect(amendmentRequirement).toMatch(/independent/);
    expect(amendmentRequirement).toMatch(/frozen denominator/);
    expect(amendmentRequirement).toMatch(/teaching assistant/);
    expect(amendmentRequirement).toMatch(/own record/);
  });
});
