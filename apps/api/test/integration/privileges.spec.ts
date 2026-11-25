import 'reflect-metadata';
import { Pool } from 'pg';
import request from 'supertest';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { seedGovernanceDelegation } from '../helpers/privileges';
import { resetAttemptLedger } from '../helpers/attempts';
import { bootstrapGovernance } from '../../src/governance-bootstrap';
import {
  seedMaterialScope,
  seedMaterialMembership,
} from '../helpers/materials';
import { syntheticPdf } from '../helpers/private-files';

describe('independent privilege governance through HTTP and PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let requester: Awaited<ReturnType<typeof actor>>;
  let reviewer: Awaited<ReturnType<typeof actor>>;
  let recipient: Awaited<ReturnType<typeof actor>>;
  let organization: string;
  let offering: string;
  let requesterDelegation: Awaited<ReturnType<typeof seedGovernanceDelegation>>;
  let reviewerDelegation: Awaited<ReturnType<typeof seedGovernanceDelegation>>;
  const root = '/api/privileges';
  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    await resetAttemptLedger(admin);
    requester = await actor();
    reviewer = await actor();
    recipient = await actor();
  });
  beforeEach(async () => {
    await admin.query(
      'UPDATE governance_delegation SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id IN ($1,$2) AND revoked_at IS NULL',
      [requester.userId, reviewer.userId],
    );
    organization = randomUUID();
    offering = randomUUID();
    await admin.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [organization, 'Synthetic governance organization'],
    );
    await admin.query(
      'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
      [offering, organization],
    );
    requesterDelegation = await seedGovernanceDelegation(admin, {
      userId: requester.userId,
      family: 'ACADEMIC',
      scopeType: 'ORG_UNIT',
      scopeId: organization,
    });
    reviewerDelegation = await seedGovernanceDelegation(admin, {
      userId: reviewer.userId,
      family: 'ACADEMIC',
      scopeType: 'ORG_UNIT',
      scopeId: organization,
    });
  });
  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
  });
  it('requires authenticated MFA for governance and has no HTTP bootstrap', async () => {
    await request(runtime.application.getHttpServer())
      .get('/api/privileges')
      .expect(403);
    await request(runtime.application.getHttpServer())
      .get('/api/privileges/bootstrap')
      .expect(404);
  });

  async function actor(personId = randomUUID()) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', 'http://127.0.0.1:3000')
        .set('x-csrf-token', csrf)
        .send(body);
    }
    const userId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await admin.query(
      'INSERT INTO person(id,display_name) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [personId, `Synthetic approver ${personId}`],
    );
    await admin.query(
      'INSERT INTO user_account(id,person_id,email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, `privilege-${userId}@example.invalid`],
    );
    await admin.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')",
      [randomUUID(), userId, tokenDigest(token)],
    );
    expect(
      (
        await post('/api/activation', {
          token,
          password: 'river lantern cotton orbit 472!',
        })
      ).status,
    ).toBe(201);
    const enrollment = await post('/api/auth/enrollment', {});
    expect(
      (
        await post('/api/auth/factor', {
          code: generateSync({
            secret: enrollment.body.secret,
            epoch: await previousTotpEpoch(),
          }),
          method: 'totp',
        })
      ).status,
    ).toBe(201);
    return {
      userId,
      personId,
      browser,
      post,
      totpSeed: enrollment.body.secret as string,
    };
  }
  function payload(overrides: object = {}) {
    return {
      targetUserId: recipient.userId,
      roleCode: 'instructor',
      scopeType: 'ORG_UNIT',
      scopeId: organization,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      policyVersion: '1',
      ...overrides,
    };
  }
  async function pending(overrides: object = {}) {
    const result = await requester.post(`${root}/requests`, payload(overrides));
    expect(result.status).toBe(201);
    return result.body.id as string;
  }
  function decide(id: string, overrides: object = {}, acting = reviewer) {
    return acting.post(`${root}/requests/${id}/decision`, {
      decision: 'APPROVE',
      expectedVersion: '0',
      policyVersion: '1',
      ...overrides,
    });
  }

  it('approves a configured role when catalog writes are unavailable', async () => {
    // Request creation configures the role; approval must only assign it.
    const id = await pending();
    await admin.query(`CREATE FUNCTION review_role_catalog_read_only() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic read-only role catalog'; END $$;
      CREATE TRIGGER review_role_catalog_read_only BEFORE INSERT ON role FOR EACH ROW EXECUTE FUNCTION review_role_catalog_read_only()`);
    try {
      expect((await decide(id)).status).toBe(201);
      const requests = await requester.browser
        .get(`${root}/requests`)
        .expect(200);
      expect(
        requests.body.items.find((item: { id: string }) => item.id === id),
      ).toMatchObject({
        status: 'APPROVED',
        version: 1,
      });
      await recipient.browser.get('/api/learning').expect(403);
    } finally {
      await admin.query(
        'DROP TRIGGER review_role_catalog_read_only ON role; DROP FUNCTION review_role_catalog_read_only()',
      );
    }
  });

  it('creates an immutable request, independently approves once, audits the exact grant and invalidates target sessions', async () => {
    const context = await requester.browser.get(root).expect(200);
    expect(context.body.syntheticOnly).toBe(true);
    const id = await pending();
    expect((await decide(id, {}, requester)).status).toBe(403);
    const approved = await decide(id);
    expect(approved.status).toBe(201);
    expect(approved.body).toMatchObject({
      id,
      status: 'APPROVED',
      version: 1,
      roleCode: 'instructor',
      scopeId: organization,
    });
    expect((await decide(id)).status).toBe(409);
    const stored = await admin.query(
      'SELECT assignment.*,role.code FROM role_assignment assignment JOIN role ON role.id=assignment.role_id WHERE assignment.id=$1',
      [approved.body.assignmentId],
    );
    expect(stored.rows[0]).toMatchObject({
      user_id: recipient.userId,
      code: 'instructor',
      scope_type: 'ORG_UNIT',
      org_unit_id: organization,
    });
    expect(
      (
        await admin.query(
          'SELECT action FROM audit_event WHERE target_id IN ($1,$2) ORDER BY action',
          [id, approved.body.assignmentId],
        )
      ).rows.map((row) => row.action),
    ).toEqual([
      'privilege.approved',
      'privilege.granted',
      'privilege.requested',
    ]);
    await recipient.browser.get('/api/learning').expect(403);
    await recipient.browser.get(root).expect(403);
    const second = await pending();
    expect((await decide(second, { decision: 'DENY' })).status).toBe(201);
    expect((await decide(second)).status).toBe(409);
  });

  it('lets an approved instructor author materials and announcements only within the granted offering, even with teaching duties elsewhere', async () => {
    const author = await actor();
    const own = await seedMaterialScope(admin);
    const foreign = await seedMaterialScope(admin);
    for (const scope of [own, foreign])
      await seedMaterialMembership(admin, {
        personId: author.personId,
        offeringId: scope.offering,
        kind: 'TEACHING',
      });
    for (const acting of [requester, reviewer])
      await seedGovernanceDelegation(admin, {
        userId: acting.userId,
        family: 'ACADEMIC',
        scopeType: 'OFFERING',
        scopeId: own.offering,
      });
    const id = await pending({
      targetUserId: author.userId,
      scopeType: 'OFFERING',
      scopeId: own.offering,
    });
    expect((await decide(id)).status).toBe(201);
    // Approval revoked the old session. Reauthenticate through the HTTP MFA flow.
    expect(
      (
        await author.post('/api/auth/password', {
          email: `privilege-${author.userId}@example.invalid`,
          password: 'river lantern cotton orbit 472!',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await author.post('/api/auth/factor', {
          method: 'totp',
          code: generateSync({ secret: author.totpSeed }),
        })
      ).status,
    ).toBe(201);
    async function upload(offeringId: string) {
      const csrf = (await author.browser.get('/api/auth/csrf')).body.csrfToken;
      return author.browser
        .post('/api/materials/upload')
        .set('origin', 'http://127.0.0.1:3000')
        .set('x-csrf-token', csrf)
        .field('offeringId', offeringId)
        .field('filename', 'synthetic-notes.pdf')
        .attach('file', syntheticPdf(), 'synthetic-notes.pdf');
    }
    expect((await upload(own.offering)).status).toBe(201);
    expect((await upload(foreign.offering)).status).toBe(403);
    for (const [scope, status] of [
      [own, 201],
      [foreign, 403],
    ] as const)
      expect(
        (
          await author.post('/api/announcements', {
            offeringId: scope.offering,
            title: 'Synthetic governed announcement',
            body: 'Synthetic plain-text teaching note.',
          })
        ).status,
      ).toBe(status);
    // The ordinary student recipient has neither authoring grant nor duty.
    expect(
      (
        await recipient.post('/api/announcements', {
          offeringId: own.offering,
          title: 'Denied synthetic announcement',
          body: 'No authoring authority.',
        })
      ).status,
    ).toBe(403);
  });

  it('rejects unknown input, invalid expiry, stale policy and missing CSRF', async () => {
    expect(
      (await requester.post(`${root}/requests`, payload({ canApprove: true })))
        .status,
    ).toBe(400);
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ expiresAt: new Date(Date.now() + 90000000).toISOString() }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ policyVersion: '2' }),
        )
      ).status,
    ).toBe(409);
    await requester.browser
      .post(`${root}/requests`)
      .set('origin', 'http://127.0.0.1:3000')
      .send(payload())
      .expect(403);
  });

  it('denies self-grants and linked-account requester/approver identities', async () => {
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ targetUserId: requester.userId }),
        )
      ).status,
    ).toBe(403);
    const linked = await actor(requester.personId);
    await seedGovernanceDelegation(admin, {
      userId: linked.userId,
      family: 'ACADEMIC',
      scopeType: 'ORG_UNIT',
      scopeId: organization,
    });
    const id = await pending();
    expect((await decide(id, {}, linked)).status).toBe(403);
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ targetUserId: linked.userId }),
        )
      ).status,
    ).toBe(403);
    const targetReviewer = await pending({ targetUserId: reviewer.userId });
    expect((await decide(targetReviewer)).status).toBe(403);
  });

  it('keeps grant families and delegated scopes separate and does not infer designation from a role', async () => {
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ roleCode: 'security_officer' }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ roleCode: 'platform_administrator' }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await requester.post(
          `${root}/requests`,
          payload({ scopeType: 'UNIVERSITY', scopeId: '' }),
        )
      ).status,
    ).toBe(403);
    const foreign = randomUUID();
    await admin.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [foreign, 'Other synthetic scope'],
    );
    expect(
      (await requester.post(`${root}/requests`, payload({ scopeId: foreign })))
        .status,
    ).toBe(403);
    const id = await pending({ scopeType: 'OFFERING', scopeId: offering });
    expect((await decide(id, { decision: 'DENY' })).status).toBe(201);
    await admin.query(
      'UPDATE governance_delegation SET revoked_at=now() WHERE id=$1',
      [reviewerDelegation.id],
    );
    await reviewer.browser.get(root).expect(403);
    await reviewer.browser.get(`${root}/requests`).expect(403);
  });

  it('rejects stale policy and expected versions without changing the request', async () => {
    const id = await pending();
    expect((await decide(id, { expectedVersion: '1' })).status).toBe(409);
    await admin.query('UPDATE governance_policy SET version=2');
    try {
      expect((await decide(id)).status).toBe(409);
    } finally {
      await admin.query('UPDATE governance_policy SET version=1');
    }
    expect(
      (await requester.browser.get(`${root}/requests`)).body.items.find(
        (item: { id: string }) => item.id === id,
      ).status,
    ).toBe('PENDING');
  });

  it('allows explicitly designated security and platform authorities only within their exact grant families', async () => {
    for (const family of ['SECURITY', 'PLATFORM'] as const) {
      await seedGovernanceDelegation(admin, {
        userId: requester.userId,
        family,
        scopeType: 'ORG_UNIT',
        scopeId: organization,
      });
      await seedGovernanceDelegation(admin, {
        userId: reviewer.userId,
        family,
        scopeType: 'ORG_UNIT',
        scopeId: organization,
      });
      const roleCode =
        family === 'SECURITY' ? 'registrar' : 'platform_administrator';
      const id = await pending({ roleCode });
      expect((await decide(id)).status).toBe(201);
      expect(
        (
          await admin.query(
            'SELECT role_code,status FROM privilege_request WHERE id=$1',
            [id],
          )
        ).rows[0],
      ).toEqual({ role_code: roleCode, status: 'APPROVED' });
    }
  });

  it('denies requester delegation loss, approver role revocation, suspension and enrolled-person conflicts', async () => {
    const id = await pending();
    await admin.query(
      'UPDATE governance_delegation SET revoked_at=now() WHERE id=$1',
      [requesterDelegation.id],
    );
    expect((await decide(id)).status).toBe(403);
    await seedGovernanceDelegation(admin, {
      userId: requester.userId,
      family: 'ACADEMIC',
      scopeType: 'OFFERING',
      scopeId: offering,
    });
    const offered = await pending({ scopeType: 'OFFERING', scopeId: offering });
    await admin.query(
      "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT')",
      [randomUUID(), reviewer.personId, offering],
    );
    expect((await decide(offered)).status).toBe(403);
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=now() WHERE person_id=$1',
      [reviewer.personId],
    );
    await admin.query(
      'UPDATE role_assignment SET revoked_at=now() WHERE id=$1',
      [reviewerDelegation.assignmentId],
    );
    expect((await decide(offered)).status).toBe(403);
  });

  it('serializes concurrent decisions to exactly one immutable grant', async () => {
    const id = await pending();
    const decisions = await Promise.all([decide(id), decide(id)]);
    expect(decisions.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM audit_event WHERE target_id=$1 AND action=$2',
          [id, 'privilege.approved'],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('rolls back grants, target invalidation, request decisions and audits on real database audit failure', async () => {
    const id = await pending();
    const before = (
      await admin.query('SELECT auth_version FROM user_account WHERE id=$1', [
        recipient.userId,
      ])
    ).rows[0].auth_version;
    await admin.query(
      "CREATE FUNCTION privilege_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='privilege.approved' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER privilege_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION privilege_test_failure()',
    );
    try {
      expect((await decide(id)).status).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER privilege_test_failure ON audit_event; DROP FUNCTION privilege_test_failure()',
      );
    }
    const row = (
      await admin.query(
        'SELECT status,assignment_id FROM privilege_request WHERE id=$1',
        [id],
      )
    ).rows[0];
    expect(row).toEqual({ status: 'PENDING', assignment_id: null });
    expect(
      (
        await admin.query('SELECT auth_version FROM user_account WHERE id=$1', [
          recipient.userId,
        ])
      ).rows[0].auth_version,
    ).toBe(before);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM role_assignment assignment JOIN role ON role.id=assignment.role_id WHERE assignment.user_id=$1 AND role.code='instructor' AND assignment.org_unit_id=$2",
          [recipient.userId, organization],
        )
      ).rows[0].count,
    ).toBe(0);
    expect((await decide(id)).status).toBe(201);
  });

  it('enforces immutable payload and decision shape against direct relational writes', async () => {
    const id = await pending();
    await expect(
      admin.query(
        'UPDATE privilege_request SET target_user_id=$1 WHERE id=$2',
        [reviewer.userId, id],
      ),
    ).rejects.toThrow('immutable');
    await expect(
      admin.query(
        "UPDATE privilege_request SET expires_at=expires_at+interval '1 hour' WHERE id=$1",
        [id],
      ),
    ).rejects.toThrow('immutable');
    await expect(
      admin.query('DELETE FROM privilege_request WHERE id=$1', [id]),
    ).rejects.toThrow('cannot be deleted');
    expect((await decide(id, { decision: 'DENY' })).status).toBe(201);
    await expect(
      admin.query(
        "UPDATE privilege_request SET status='PENDING',version=0,decided_by=NULL,decided_at=NULL WHERE id=$1",
        [id],
      ),
    ).rejects.toThrow('immutable');
  });

  it('does not expose unrelated accounts to scoped delegates and permits an approve-only review inbox', async () => {
    expect((await requester.browser.get(root)).body.accounts).toEqual([]);
    const id = await pending();
    await admin.query(
      'UPDATE governance_delegation SET revoked_at=now() WHERE id=$1',
      [reviewerDelegation.id],
    );
    await admin.query(
      'UPDATE role_assignment SET revoked_at=now() WHERE id=$1',
      [reviewerDelegation.assignmentId],
    );
    await seedGovernanceDelegation(admin, {
      userId: reviewer.userId,
      family: 'ACADEMIC',
      scopeType: 'ORG_UNIT',
      scopeId: organization,
      canRequest: false,
    });
    expect(
      (await reviewer.browser.get(`${root}/requests`)).body.items.map(
        (item: { id: string }) => item.id,
      ),
    ).toContain(id);
    expect((await reviewer.post(`${root}/requests`, payload())).status).toBe(
      403,
    );
    expect((await decide(id, { decision: 'DENY' })).status).toBe(201);
  });

  it('invalidates actions when their exact governance permission is revoked or expired', async () => {
    const id = await pending();
    await admin.query(
      "UPDATE permission_grant SET revoked_at=now() WHERE assignment_id=$1 AND action='grant.approve'",
      [reviewerDelegation.assignmentId],
    );
    expect((await decide(id)).status).toBe(403);
    await admin.query(
      "UPDATE permission_grant SET valid_until=clock_timestamp() WHERE assignment_id=$1 AND action='grant.request'",
      [requesterDelegation.assignmentId],
    );
    expect((await requester.post(`${root}/requests`, payload())).status).toBe(
      403,
    );
  });

  it('does not expose an account directory to a university delegate with a person-level conflict', async () => {
    await seedGovernanceDelegation(admin, {
      userId: requester.userId,
      family: 'ACADEMIC',
      scopeType: 'UNIVERSITY',
      scopeId: '',
    });
    await admin.query(
      "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT')",
      [randomUUID(), requester.personId, offering],
    );
    const metadata = await requester.browser.get(root).expect(200);
    expect(metadata.body.accounts).toEqual([]);
  });

  it('includes organization scopes authorized by a university delegation in the browser catalog', async () => {
    await seedGovernanceDelegation(admin, {
      userId: requester.userId,
      family: 'ACADEMIC',
      scopeType: 'UNIVERSITY',
      scopeId: '',
    });
    const additionalOrganization = randomUUID();
    await admin.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [additionalOrganization, 'Synthetic university-delegated organization'],
    );
    const metadata = await requester.browser.get(root).expect(200);
    expect(metadata.body.scopes).toContainEqual({
      scopeType: 'ORG_UNIT',
      scopeId: additionalOrganization,
      label: 'Synthetic university-delegated organization',
    });
  });

  it('offers every organization behind a university delegation past any cap, in a stable order', async () => {
    await seedGovernanceDelegation(admin, {
      userId: requester.userId,
      family: 'ACADEMIC',
      scopeType: 'UNIVERSITY',
      scopeId: '',
    });
    // The scope picker used to end in `ORDER BY id LIMIT 100`. That cap never
    // grants authority - the write path re-checks scope eligibility - but it
    // silently hides legitimate scopes from a university delegate once the
    // institution has more than a hundred organisation units, and the delegate
    // then cannot select them at all. One organisation (the shape of the
    // pre-existing test) can never catch it.
    const seeded = Array.from({ length: 120 }, (_, index) => ({
      id: randomUUID(),
      label: `Synthetic bulk organization ${String(index).padStart(3, '0')}`,
    }));
    for (const organization of seeded)
      await admin.query(
        'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
        [organization.id, organization.label],
      );
    const metadata = await requester.browser.get(root).expect(200);
    const offered = [
      ...new Set(
        metadata.body.scopes
          .filter(
            (scope: { scopeType: string }) => scope.scopeType === 'ORG_UNIT',
          )
          .map((scope: { scopeId: string }) => scope.scopeId as string),
      ),
    ];
    for (const organization of seeded)
      expect({
        label: organization.label,
        offered: offered.includes(organization.id),
      }).toEqual({
        label: organization.label,
        offered: true,
      });
  });

  it('lists offering scopes in a deterministic order for the same delegations', async () => {
    // The offering picker had no `ORDER BY` at all, so which offerings survived
    // its cap depended on the plan and could differ between two calls with
    // unchanged data. A picker that reshuffles is a correctness problem even
    // when it truncates nothing.
    const local = randomUUID();
    await admin.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [local, 'Synthetic deterministic offering scope'],
    );
    const offerings = Array.from({ length: 8 }, () => randomUUID());
    for (const id of offerings)
      await admin.query(
        'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
        [id, local],
      );
    await seedGovernanceDelegation(admin, {
      userId: requester.userId,
      family: 'ACADEMIC',
      scopeType: 'ORG_UNIT',
      scopeId: local,
    });
    const scopeIds = async () =>
      (await requester.browser.get(root).expect(200)).body.scopes
        .filter(
          (scope: { scopeType: string }) => scope.scopeType === 'OFFERING',
        )
        .map((scope: { scopeId: string }) => scope.scopeId) as string[];
    const first = await scopeIds();
    const second = await scopeIds();
    expect(first).toEqual(second);
    for (const id of offerings) expect(first).toContain(id);
  });

  it('requires a new independent request to restore revoked permissions or renew an expired assignment', async () => {
    for (const loss of ['permission', 'expiry']) {
      const first = await pending({
        roleCode: loss === 'permission' ? 'instructor' : 'teaching_assistant',
      });
      const previous = await decide(first);
      expect(previous.status).toBe(201);
      const oldAssignment = previous.body.assignmentId;
      if (loss === 'permission')
        await admin.query(
          "UPDATE permission_grant SET revoked_at=clock_timestamp() WHERE assignment_id=$1 AND action='grade.draft'",
          [oldAssignment],
        );
      else
        await admin.query(
          'UPDATE role_assignment SET valid_until=clock_timestamp() WHERE id=$1',
          [oldAssignment],
        );
      const replacement = await pending({
        roleCode: loss === 'permission' ? 'instructor' : 'teaching_assistant',
      });
      const renewed = await decide(replacement);
      expect(renewed.status).toBe(201);
      expect(renewed.body.assignmentId).not.toBe(oldAssignment);
      expect(
        (
          await admin.query(
            'SELECT revoked_at IS NOT NULL AS revoked FROM role_assignment WHERE id=$1',
            [oldAssignment],
          )
        ).rows[0].revoked,
      ).toBe(true);
      expect(
        (
          await admin.query(
            "SELECT count(*)::int AS count FROM permission_grant WHERE assignment_id=$1 AND action='grade.draft' AND revoked_at IS NULL",
            [renewed.body.assignmentId],
          )
        ).rows[0].count,
      ).toBe(1);
    }
  });

  it('rechecks fresh MFA for both requester and approver at the decision boundary', async () => {
    const id = await pending();
    for (const acting of [requester, reviewer]) {
      const original = (
        await admin.query(
          'SELECT id,consumed_at FROM mfa_challenge WHERE user_id=$1 AND revoked_at IS NULL AND consumed_at IS NOT NULL',
          [acting.userId],
        )
      ).rows[0];
      await admin.query(
        "UPDATE mfa_challenge SET consumed_at=clock_timestamp()-interval '6 minutes' WHERE id=$1",
        [original.id],
      );
      try {
        expect((await decide(id)).status).toBe(403);
      } finally {
        await admin.query(
          'UPDATE mfa_challenge SET consumed_at=$1 WHERE id=$2',
          [original.consumed_at, original.id],
        );
      }
    }
  });

  it('does not let an unrelated live delegation mask exact authority expiry while audit is committing', async () => {
    const id = await pending();
    const foreign = randomUUID();
    await admin.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [foreign, 'Unrelated surviving authority'],
    );
    await seedGovernanceDelegation(admin, {
      userId: reviewer.userId,
      family: 'ACADEMIC',
      scopeType: 'ORG_UNIT',
      scopeId: foreign,
    });
    await admin.query(
      "UPDATE permission_grant SET valid_until=clock_timestamp()+interval '1 second' WHERE assignment_id=$1 AND action='grant.approve'",
      [reviewerDelegation.assignmentId],
    );
    await admin.query(`CREATE FUNCTION privilege_test_expiry() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE deadline timestamptz; BEGIN
      IF NEW.action='privilege.approved' THEN SELECT valid_until INTO deadline FROM permission_grant WHERE assignment_id='${reviewerDelegation.assignmentId}'::uuid AND action='grant.approve';
      PERFORM pg_sleep(GREATEST(0,EXTRACT(epoch FROM deadline-clock_timestamp()))+0.05); END IF; RETURN NEW; END $$`);
    await admin.query(
      'CREATE TRIGGER privilege_test_expiry BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION privilege_test_expiry()',
    );
    try {
      expect((await decide(id)).status).toBe(403);
    } finally {
      await admin.query(
        'DROP TRIGGER privilege_test_expiry ON audit_event; DROP FUNCTION privilege_test_expiry()',
      );
    }
    expect(
      (
        await admin.query(
          'SELECT status,assignment_id FROM privilege_request WHERE id=$1',
          [id],
        )
      ).rows[0],
    ).toEqual({ status: 'PENDING', assignment_id: null });
  });

  it('rejects a request that expires during the decision transaction without a partial grant', async () => {
    const id = await pending({
      expiresAt: new Date(Date.now() + 2000).toISOString(),
    });
    await admin.query(`CREATE FUNCTION privilege_test_deadline() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE deadline timestamptz; BEGIN
      IF NEW.action='privilege.approved' THEN SELECT expires_at INTO deadline FROM privilege_request WHERE id=NEW.target_id;
      PERFORM pg_sleep(GREATEST(0,EXTRACT(epoch FROM deadline-clock_timestamp()))+0.05); END IF; RETURN NEW; END $$`);
    await admin.query(
      'CREATE TRIGGER privilege_test_deadline BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION privilege_test_deadline()',
    );
    try {
      expect((await decide(id)).status).toBe(409);
    } finally {
      await admin.query(
        'DROP TRIGGER privilege_test_deadline ON audit_event; DROP FUNCTION privilege_test_deadline()',
      );
    }
    expect(
      (
        await admin.query(
          'SELECT status,assignment_id FROM privilege_request WHERE id=$1',
          [id],
        )
      ).rows[0],
    ).toEqual({ status: 'PENDING', assignment_id: null });
  });

  it('observes permission revocation committed while a decision is waiting for its transaction lock', async () => {
    const id = await pending();
    const revoker = await admin.connect();
    try {
      await revoker.query('BEGIN');
      const pid = (await revoker.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await revoker.query(
        "UPDATE permission_grant SET revoked_at=clock_timestamp() WHERE assignment_id=$1 AND action='grant.approve'",
        [reviewerDelegation.assignmentId],
      );
      const decision = decide(id).then((result) => result);
      let blocked = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        blocked = (
          await admin.query(
            'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',
            [pid],
          )
        ).rows[0].blocked;
        if (blocked) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await revoker.query('COMMIT');
      expect((await decision).status).toBe(403);
      expect(blocked).toBe(true);
    } finally {
      await revoker.query('ROLLBACK');
      revoker.release();
    }
    expect(
      (
        await admin.query('SELECT status FROM privilege_request WHERE id=$1', [
          id,
        ])
      ).rows[0].status,
    ).toBe('PENDING');
  });

  it('rolls back request creation when its mandatory audit fails', async () => {
    await admin.query(
      "CREATE FUNCTION privilege_test_request_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='privilege.requested' THEN RAISE EXCEPTION 'synthetic request audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER privilege_test_request_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION privilege_test_request_failure()',
    );
    try {
      expect((await requester.post(`${root}/requests`, payload())).status).toBe(
        500,
      );
    } finally {
      await admin.query(
        'DROP TRIGGER privilege_test_request_failure ON audit_event; DROP FUNCTION privilege_test_request_failure()',
      );
    }
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM privilege_request WHERE org_unit_id=$1',
          [organization],
        )
      ).rows[0].count,
    ).toBe(0);
  });

  it('validates exact signed two-person bootstrap, atomically rolls back failed audit and permanently consumes successful provenance', async () => {
    const first = await actor();
    const second = await actor();
    const keys = generateKeyPairSync('ed25519');
    const publicKey = keys.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString();
    const manifest = {
      ceremonyId: randomUUID(),
      operatorName: 'Synthetic local ceremony operator',
      syntheticOnly: true,
      issuedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      approvers: [first, second].map((approver) => ({
        userId: approver.userId,
        personId: approver.personId,
        displayName: `Synthetic approver ${approver.personId}`,
        delegations: [
          { family: 'ACADEMIC', scopeType: 'ORG_UNIT', scopeId: organization },
        ],
      })),
    };
    const bytes = Buffer.from(JSON.stringify(manifest));
    const signature = sign(null, bytes, keys.privateKey);
    const connection = await admin.connect();
    try {
      await expect(
        bootstrapGovernance(
          connection,
          Buffer.concat([bytes, Buffer.from(' ')]),
          signature,
          publicKey,
        ),
      ).rejects.toThrow('signature');
      const linkedBytes = Buffer.from(
        JSON.stringify({
          ...manifest,
          approvers: [manifest.approvers[0], manifest.approvers[0]],
        }),
      );
      await expect(
        bootstrapGovernance(
          connection,
          linkedBytes,
          sign(null, linkedBytes, keys.privateKey),
          publicKey,
        ),
      ).rejects.toThrow('different named people');
      const mixedCaseBytes = Buffer.from(
        JSON.stringify({
          ...manifest,
          approvers: [
            manifest.approvers[0],
            {
              ...manifest.approvers[0],
              userId: first.userId.toUpperCase(),
              personId: first.personId.toUpperCase(),
              delegations: [
                {
                  family: 'SECURITY',
                  scopeType: 'ORG_UNIT',
                  scopeId: organization,
                },
              ],
            },
          ],
        }),
      );
      await expect(
        bootstrapGovernance(
          connection,
          mixedCaseBytes,
          sign(null, mixedCaseBytes, keys.privateKey),
          publicKey,
        ),
      ).rejects.toThrow('different named people');
      const invalidEncoding = Buffer.from([255]);
      await expect(
        bootstrapGovernance(
          connection,
          invalidEncoding,
          sign(null, invalidEncoding, keys.privateKey),
          publicKey,
        ),
      ).rejects.toThrow('UTF-8');
      const expiredBytes = Buffer.from(
        JSON.stringify({
          ...manifest,
          issuedAt: new Date(Date.now() - 60000).toISOString(),
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        }),
      );
      await expect(
        bootstrapGovernance(
          connection,
          expiredBytes,
          sign(null, expiredBytes, keys.privateKey),
          publicKey,
        ),
      ).rejects.toThrow('current');
      const wrongNameBytes = Buffer.from(
        JSON.stringify({
          ...manifest,
          approvers: manifest.approvers.map((approver) => ({
            ...approver,
            displayName: 'Not the named fixture',
          })),
        }),
      );
      await expect(
        bootstrapGovernance(
          connection,
          wrongNameBytes,
          sign(null, wrongNameBytes, keys.privateKey),
          publicKey,
        ),
      ).rejects.toThrow('Named approver');
      const unsignedKeys = generateKeyPairSync('ed25519');
      await expect(
        bootstrapGovernance(
          connection,
          bytes,
          sign(null, bytes, unsignedKeys.privateKey),
          publicKey,
        ),
      ).rejects.toThrow('signature');
      await admin.query(
        "CREATE FUNCTION privilege_test_bootstrap_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='governance.bootstrap.completed' THEN RAISE EXCEPTION 'synthetic bootstrap audit failure'; END IF; RETURN NEW; END $$",
      );
      await admin.query(
        'CREATE TRIGGER privilege_test_bootstrap_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION privilege_test_bootstrap_failure()',
      );
      try {
        await expect(
          bootstrapGovernance(connection, bytes, signature, publicKey),
        ).rejects.toThrow('audit failure');
      } finally {
        await admin.query(
          'DROP TRIGGER privilege_test_bootstrap_failure ON audit_event; DROP FUNCTION privilege_test_bootstrap_failure()',
        );
      }
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM governance_bootstrap',
          )
        ).rows[0].count,
      ).toBe(0);
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM governance_delegation WHERE user_id IN ($1,$2)',
            [first.userId, second.userId],
          )
        ).rows[0].count,
      ).toBe(0);
      await first.browser.get('/api/learning').expect(200);
      expect(
        await bootstrapGovernance(connection, bytes, signature, publicKey),
      ).toMatchObject({
        ceremonyId: manifest.ceremonyId,
        approvers: 2,
        syntheticOnly: true,
      });
      const provenance = (
        await admin.query(
          'SELECT manifest,manifest_sha256,signature FROM governance_bootstrap',
        )
      ).rows[0];
      expect(provenance).toEqual({
        manifest: bytes.toString(),
        manifest_sha256: createHash('sha256').update(bytes).digest('hex'),
        signature: signature.toString('base64'),
      });
      await first.browser.get('/api/learning').expect(403);
      await second.browser.get('/api/learning').expect(403);
      await expect(
        bootstrapGovernance(connection, bytes, signature, publicKey),
      ).rejects.toThrow('permanently consumed');
      await expect(
        admin.query('DELETE FROM governance_bootstrap'),
      ).rejects.toThrow('immutable');
      await expect(
        admin.query('UPDATE governance_bootstrap SET synthetic_only=true'),
      ).rejects.toThrow('immutable');
      expect(
        (
          await admin.query(
            "SELECT count(*)::int AS count FROM audit_event WHERE correlation_id=$1 AND action='governance.bootstrap.completed'",
            [manifest.ceremonyId],
          )
        ).rows[0].count,
      ).toBe(1);
    } finally {
      connection.release();
    }
  });
});
