import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { roleActions } from '../../src/permission-catalog';
import { resetAttemptLedger } from '../helpers/attempts';

describe('scoped permissions through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let student: Awaited<ReturnType<typeof actor>>;
  let teacher: Awaited<ReturnType<typeof actor>>;
  let fixture: Awaited<ReturnType<typeof resources>>;
  const password = 'river lantern cotton orbit 472!';

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    // Every spec's synthetic actors come from the same loopback address, so the
    // per-address activation throttle would otherwise leak between specs.
    await resetAttemptLedger(admin);
    student = await actor();
    teacher = await actor();
  });
  beforeEach(async () => {
    await admin.query(
      'UPDATE role_assignment SET revoked_at=now() WHERE user_id IN ($1,$2)',
      [student.userId, teacher.userId],
    );
    fixture = await resources();
  });
  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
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
    const email = `permission-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await admin.query(
      'INSERT INTO person (id, display_name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [personId, 'Synthetic permission actor'],
    );
    await admin.query(
      'INSERT INTO user_account (id, person_id, email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, email],
    );
    await admin.query(
      "INSERT INTO action_token (id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')",
      [randomUUID(), userId, tokenDigest(token)],
    );
    expect((await post('/api/activation', { token, password })).status).toBe(
      201,
    );
    const enrollment = await post('/api/auth/enrollment', {});
    expect(enrollment.status).toBe(201);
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
    return { userId, personId, browser, post };
  }

  async function grant(
    userId: string,
    role: string,
    action: string,
    kind: string,
    scope = 'OFFERING',
    offeringId = fixture.offering,
    orgId = fixture.organization,
  ) {
    const roleId = randomUUID();
    const assignmentId = randomUUID();
    const grantId = randomUUID();
    await admin.query(
      'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING',
      [roleId, role],
    );
    await admin.query(
      "INSERT INTO role_assignment(id,user_id,role_id,scope_type,offering_id,org_unit_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),$4,$5,$6,now()-interval '1 minute')",
      [
        assignmentId,
        userId,
        role,
        scope,
        scope === 'OFFERING' ? offeringId : null,
        scope === 'ORG_UNIT' ? orgId : null,
      ],
    );
    await admin.query(
      'INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,$4)',
      [grantId, assignmentId, action, kind],
    );
    return { grantId, assignmentId };
  }

  async function resources() {
    const organization = randomUUID();
    const offering = randomUUID();
    await admin.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [organization, 'Synthetic organization'],
    );
    await admin.query(
      'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
      [offering, organization],
    );
    const own = randomUUID(),
      other = randomUUID(),
      draft = randomUUID(),
      learning = randomUUID();
    for (const [id, owner, kind, published] of [
      [own, student.personId, 'grade', true],
      [other, teacher.personId, 'grade', true],
      [draft, student.personId, 'grade', false],
      [learning, null, 'learning', true],
    ]) {
      await admin.query(
        'INSERT INTO permission_resource(id,offering_id,owner_person_id,kind,label,published,clean) VALUES ($1,$2,$3,$4,$5,$6,true)',
        [id, offering, owner, kind, `Synthetic ${id}`, published],
      );
    }
    const enrollment = randomUUID(),
      teaching = randomUUID();
    await admin.query(
      "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT'),($4,$5,$3,'TEACHING')",
      [enrollment, student.personId, offering, teaching, teacher.personId],
    );
    return {
      organization,
      offering,
      own,
      other,
      draft,
      learning,
      enrollment,
      teaching,
    };
  }

  const root = '/api/permission-probe/resources';
  async function visible(recipient = student, suffix = '?kind=grade') {
    return recipient.browser.get(`${root}${suffix}`).expect(200);
  }

  it('denies missing grants, unknown kinds/filters and malformed identifiers', async () => {
    expect((await visible()).body).toEqual({ items: [], total: 0 });
    await student.browser.get(`${root}/${fixture.own}`).expect(403);
    await student.browser.get(`${root}/invalid`).expect(400);
    await student.browser.get(`${root}?kind=unknown`).expect(400);
    await student.browser.get(`${root}?role=instructor`).expect(400);
    await student.browser.get(`${root}?limit=0`).expect(400);
    await student.browser.get(`${root}/export`).expect(400);
  });

  it('filters before count, cursor, pagination and download; hides same-offering wrong student and drafts', async () => {
    await grant(student.userId, 'student', 'grade.read', 'grade');
    const result = await visible();
    expect(result.body.total).toBe(1);
    expect(result.body.items.map((item: { id: string }) => item.id)).toEqual([
      fixture.own,
    ]);
    expect(
      (
        await visible(student, `?kind=grade&after=${fixture.other}&limit=1`)
      ).body.items.every((item: { id: string }) => item.id === fixture.own),
    ).toBe(true);
    await student.browser.get(`${root}/${fixture.own}`).expect(200);
    await student.browser
      .get(`${root}/${fixture.own}/download`)
      .set('Range', 'bytes=0-1')
      .expect(200);
    for (const id of [fixture.other, fixture.draft]) {
      await student.browser.get(`${root}/${id}`).expect(403);
      await student.browser.get(`${root}/${id}/download`).expect(403);
      await student.browser.head(`${root}/${id}/download`).expect(403);
    }
  });

  it.each(['grant', 'role', 'enrollment', 'suspension', 'expiry', 'future'])(
    'rechecks %s changes on subsequent direct requests without relogin',
    async (change) => {
      const permission = await grant(
        student.userId,
        'student',
        'grade.read',
        'grade',
      );
      await student.browser.get(`${root}/${fixture.own}`).expect(200);
      if (change === 'grant')
        await admin.query(
          'UPDATE permission_grant SET revoked_at=now() WHERE id=$1',
          [permission.grantId],
        );
      if (change === 'role')
        await admin.query(
          'UPDATE role_assignment SET revoked_at=now() WHERE id=$1',
          [permission.assignmentId],
        );
      if (change === 'enrollment')
        await admin.query(
          'UPDATE permission_relationship SET revoked_at=now() WHERE id=$1',
          [fixture.enrollment],
        );
      if (change === 'suspension')
        await admin.query(
          "UPDATE user_account SET status='SUSPENDED' WHERE id=$1",
          [student.userId],
        );
      if (change === 'expiry')
        await admin.query(
          "UPDATE permission_grant SET valid_from=now()-interval '2 minutes',valid_until=now()-interval '1 minute' WHERE id=$1",
          [permission.grantId],
        );
      if (change === 'future')
        await admin.query(
          "UPDATE permission_grant SET valid_from=now()+interval '1 minute' WHERE id=$1",
          [permission.grantId],
        );
      try {
        await student.browser.get(`${root}/${fixture.own}`).expect(403);
        await student.browser
          .get(`${root}/${fixture.own}/download`)
          .set('If-None-Match', 'anything')
          .expect(403);
        const list = await student.browser.get(`${root}?kind=grade`);
        if (change === 'suspension') expect(list.status).toBe(403);
        else expect(list.body).toEqual({ items: [], total: 0 });
      } finally {
        if (change === 'suspension')
          await admin.query(
            "UPDATE user_account SET status='ACTIVE' WHERE id=$1",
            [student.userId],
          );
      }
    },
  );

  it('denies wrong offering and organization; permits explicit organization scope without title overrides', async () => {
    const second = await resources();
    await grant(
      teacher.userId,
      'instructor',
      'grade.read',
      'grade',
      'ORG_UNIT',
    );
    await teacher.browser.get(`${root}/${fixture.own}`).expect(200);
    await teacher.browser.get(`${root}/${second.own}`).expect(403);
    expect(
      (await visible(teacher, `?kind=grade&offeringId=${second.offering}`)).body
        .total,
    ).toBe(0);
    await expect(
      admin.query('UPDATE permission_offering SET org_unit_id=$1 WHERE id=$2', [
        fixture.organization,
        second.offering,
      ]),
    ).rejects.toThrow('scope reconciliation');
  });

  it.each([
    'student_support',
    'platform_administrator',
    'registrar',
    'academic_manager',
    'auditor',
    'security_officer',
    'content_officer',
  ])(
    'denies academic grade access from %s even with a planted explicit university grant',
    async (role) => {
      await grant(teacher.userId, role, 'grade.read', 'grade', 'UNIVERSITY');
      await teacher.browser.get(`${root}/${fixture.own}`).expect(403);
      expect((await visible(teacher)).body.total).toBe(0);
    },
  );

  it('requires exact action and resource kind plus current teaching or content delegation', async () => {
    const permission = await grant(
      teacher.userId,
      'instructor',
      'grade.draft',
      'grade',
    );
    await teacher.browser.get(`${root}/${fixture.own}`).expect(403);
    await admin.query(
      "UPDATE permission_grant SET action='grade.read',resource_kind='attempt' WHERE id=$1",
      [permission.grantId],
    );
    await teacher.browser.get(`${root}/${fixture.own}`).expect(403);
    await admin.query(
      "UPDATE permission_grant SET resource_kind='grade' WHERE id=$1",
      [permission.grantId],
    );
    await teacher.browser.get(`${root}/${fixture.own}`).expect(200);
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=now() WHERE id=$1',
      [fixture.teaching],
    );
    await teacher.browser.get(`${root}/${fixture.own}`).expect(403);
  });

  it('enforces clean download state and current content delegation separately from grade access', async () => {
    await grant(teacher.userId, 'content_officer', 'learning.read', 'learning');
    await admin.query(
      "UPDATE permission_relationship SET kind='CONTENT' WHERE id=$1",
      [fixture.teaching],
    );
    await teacher.browser
      .get(`${root}/${fixture.learning}/download`)
      .expect(200);
    await admin.query(
      'UPDATE permission_resource SET clean=false WHERE id=$1',
      [fixture.learning],
    );
    await teacher.browser
      .get(`${root}/${fixture.learning}/download`)
      .expect(403);
    await teacher.browser.get(`${root}/${fixture.own}`).expect(403);
  });

  it('denies linked-person self marking and enrollment conflicts despite additive instructor privilege', async () => {
    const linked = await actor(student.personId);
    await grant(linked.userId, 'instructor', 'grade.draft', 'grade');
    await admin.query(
      "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'TEACHING')",
      [randomUUID(), student.personId, fixture.offering],
    );
    expect(
      (
        await linked.post(`${root}/${fixture.draft}/draft`, {
          version: 0,
          label: 'forbidden',
        })
      ).status,
    ).toBe(403);
    await admin.query(
      'UPDATE permission_resource SET owner_person_id=$1 WHERE id=$2',
      [teacher.personId, fixture.draft],
    );
    expect(
      (
        await linked.post(`${root}/${fixture.draft}/draft`, {
          version: 0,
          label: 'also forbidden',
        })
      ).status,
    ).toBe(403);
  });

  it('serializes stale writes, rejects CSRF bypass and rolls back mutation and outbox on audit failure', async () => {
    await grant(teacher.userId, 'instructor', 'grade.draft', 'grade');
    await teacher.browser
      .post(`${root}/${fixture.draft}/draft`)
      .send({ version: 0, label: 'no csrf' })
      .expect(403);
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect(
        (
          await teacher.post(`${root}/${fixture.draft}/draft`, {
            version: 0,
            label: 'rolled back',
          })
        ).status,
      ).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    expect(
      (
        await admin.query(
          'SELECT version FROM permission_resource WHERE id=$1',
          [fixture.draft],
        )
      ).rows[0].version,
    ).toBe(0);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM outbox_event WHERE dedupe_key=$1',
          [`permission:${fixture.draft}:1`],
        )
      ).rows[0].total,
    ).toBe(0);
    const results = await Promise.all([
      teacher.post(`${root}/${fixture.draft}/draft`, {
        version: 0,
        label: 'first',
      }),
      teacher.post(`${root}/${fixture.draft}/draft`, {
        version: 0,
        label: 'second',
      }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 403]);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS total FROM audit_event WHERE target_id=$1 AND action='permission.probe.draft' AND outcome='success'",
          [fixture.draft],
        )
      ).rows[0].total,
    ).toBe(1);
  });

  it('enforces constrained scope shape, validity and references at persistence', async () => {
    const permission = await grant(
      student.userId,
      'student',
      'grade.read',
      'grade',
    );
    await expect(
      admin.query(
        "UPDATE role_assignment SET scope_type='UNIVERSITY' WHERE id=$1",
        [permission.assignmentId],
      ),
    ).rejects.toThrow();
    await expect(
      admin.query('UPDATE role_assignment SET offering_id=$1 WHERE id=$2', [
        randomUUID(),
        permission.assignmentId,
      ]),
    ).rejects.toThrow();
    await expect(
      admin.query(
        'UPDATE permission_grant SET valid_until=valid_from WHERE id=$1',
        [permission.grantId],
      ),
    ).rejects.toThrow();
    await expect(
      admin.query("UPDATE permission_grant SET action='*' WHERE id=$1", [
        permission.grantId,
      ]),
    ).rejects.toThrow();
  });

  it('can persist every exact catalog action, including underscore segments, without accepting wildcards', async () => {
    const permission = await grant(
      student.userId,
      'student',
      'grade.read',
      'grade',
    );
    for (const action of new Set(Object.values(roleActions).flat())) {
      await admin.query(
        'INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,$4)',
        [randomUUID(), permission.assignmentId, action, 'catalog_probe'],
      );
    }
    await expect(
      admin.query(
        "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,'grade.*','grade')",
        [randomUUID(), permission.assignmentId],
      ),
    ).rejects.toThrow();
  });

  it('supports self scope without allowing another person, draft or enrollment bypass', async () => {
    const permission = await grant(
      student.userId,
      'student',
      'grade.read',
      'grade',
      'SELF',
    );
    await admin.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,'learning.read','learning')",
      [randomUUID(), permission.assignmentId],
    );
    await student.browser.get(`${root}/${fixture.learning}`).expect(200);
    await student.browser.get(`${root}/${fixture.own}`).expect(200);
    await student.browser.get(`${root}/${fixture.other}`).expect(403);
    await student.browser.get(`${root}/${fixture.draft}`).expect(403);
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=now() WHERE id=$1',
      [fixture.enrollment],
    );
    await student.browser.get(`${root}/${fixture.own}`).expect(403);
    await student.browser.get(`${root}/${fixture.learning}`).expect(403);
  });

  it('uses an explicit descendant scope snapshot and removes it without relogin', async () => {
    const second = await resources();
    const permission = await grant(
      teacher.userId,
      'instructor',
      'grade.read',
      'grade',
      'ORG_UNIT',
    );
    await teacher.browser.get(`${root}/${second.own}`).expect(403);
    await admin.query(
      'INSERT INTO permission_organization_scope(grant_id,org_unit_id) VALUES ($1,$2)',
      [permission.grantId, second.organization],
    );
    await teacher.browser.get(`${root}/${second.own}`).expect(200);
    await admin.query(
      'DELETE FROM permission_organization_scope WHERE grant_id=$1',
      [permission.grantId],
    );
    await teacher.browser.get(`${root}/${second.own}`).expect(403);
  });

  it('rechecks a concurrently committed grant revocation before a blocked mutation can commit', async () => {
    const permission = await grant(
      teacher.userId,
      'instructor',
      'grade.draft',
      'grade',
    );
    const revoker = await admin.connect();
    let mutation: Promise<request.Response> | undefined;
    try {
      await revoker.query('BEGIN');
      const revokerPid = (await revoker.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await revoker.query(
        'UPDATE permission_grant SET revoked_at=now() WHERE id=$1',
        [permission.grantId],
      );
      mutation = teacher.post(`${root}/${fixture.draft}/draft`, {
        version: 0,
        label: 'must not commit',
      });
      let blocked = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        const locks = await admin.query(
          'SELECT count(*)::int AS total FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
          [revokerPid],
        );
        if (locks.rows[0].total > 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
      await revoker.query('COMMIT');
      expect((await mutation).status).toBe(403);
      expect(
        (
          await admin.query(
            'SELECT version FROM permission_resource WHERE id=$1',
            [fixture.draft],
          )
        ).rows[0].version,
      ).toBe(0);
    } finally {
      await revoker.query('ROLLBACK');
      revoker.release();
      await mutation;
    }
  });

  it('rolls back both resource version and success audit when mandatory outbox insertion fails', async () => {
    await grant(teacher.userId, 'instructor', 'grade.draft', 'grade');
    await admin.query('REVOKE INSERT ON outbox_event FROM aegis_api');
    try {
      expect(
        (
          await teacher.post(`${root}/${fixture.draft}/draft`, {
            version: 0,
            label: 'rollback',
          })
        ).status,
      ).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON outbox_event TO aegis_api');
    }
    expect(
      (
        await admin.query(
          'SELECT version FROM permission_resource WHERE id=$1',
          [fixture.draft],
        )
      ).rows[0].version,
    ).toBe(0);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS total FROM audit_event WHERE target_id=$1 AND action='permission.probe.draft' AND outcome='success'",
          [fixture.draft],
        )
      ).rows[0].total,
    ).toBe(0);
  });

  it('separates unpublished attempt metadata from clean bytes and independently revocable download authority', async () => {
    const attempt = randomUUID();
    await admin.query(
      "INSERT INTO permission_resource(id,offering_id,owner_person_id,kind,label) VALUES ($1,$2,$3,'attempt','Synthetic quarantined attempt')",
      [attempt, fixture.offering, student.personId],
    );
    const read = await grant(
      student.userId,
      'student',
      'attempt.read',
      'attempt',
    );
    await student.browser.get(`${root}/${attempt}`).expect(200);
    expect(
      (await visible(student, `?kind=attempt&offeringId=${fixture.offering}`))
        .body.total,
    ).toBe(1);
    await student.browser.get(`${root}/${attempt}/download`).expect(403);
    const download = randomUUID();
    await admin.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,'submission.download','attempt')",
      [download, read.assignmentId],
    );
    await student.browser.get(`${root}/${attempt}/download`).expect(403);
    await admin.query('UPDATE permission_resource SET clean=true WHERE id=$1', [
      attempt,
    ]);
    await student.browser.get(`${root}/${attempt}/download`).expect(200);
    await grant(teacher.userId, 'instructor', 'submission.download', 'attempt');
    await teacher.browser.get(`${root}/${attempt}/download`).expect(200);
    await admin.query(
      'UPDATE permission_grant SET revoked_at=now() WHERE id=$1',
      [download],
    );
    await student.browser.get(`${root}/${attempt}/download`).expect(403);
    await student.browser.get(`${root}/${attempt}`).expect(200);
    await admin.query(
      "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT')",
      [randomUUID(), teacher.personId, fixture.offering],
    );
    await teacher.browser.get(`${root}/${attempt}/download`).expect(403);
  });

  it('applies linked-person marking conflicts to draft reads, lists and downloads, not only mutations', async () => {
    const linked = await actor(student.personId);
    await grant(linked.userId, 'instructor', 'grade.read', 'grade');
    await admin.query(
      "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'TEACHING')",
      [randomUUID(), student.personId, fixture.offering],
    );
    await linked.browser.get(`${root}/${fixture.draft}`).expect(403);
    await linked.browser.get(`${root}/${fixture.draft}/download`).expect(403);
    const list = await visible(linked);
    expect(
      list.body.items.some((item: { id: string }) => item.id === fixture.draft),
    ).toBe(false);
    await grant(linked.userId, 'student', 'grade.read', 'grade');
    await linked.browser.get(`${root}/${fixture.own}`).expect(200);
  });

  it('serializes a newly inserted enrollment conflict with an in-flight draft commit', async () => {
    await grant(teacher.userId, 'instructor', 'grade.draft', 'grade');
    const gate = await admin.connect();
    const enrollment = await admin.connect();
    let mutation: Promise<request.Response> | undefined;
    let relationship: Promise<unknown> | undefined;
    async function blockedBy(pid: number) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await admin.query(
          'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
          [pid],
        );
        if (result.rows[0]) return result.rows[0].pid as number;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('Expected controlled transaction lock');
    }
    try {
      await gate.query('BEGIN');
      const gatePid = (await gate.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await gate.query('LOCK TABLE outbox_event IN ACCESS EXCLUSIVE MODE');
      mutation = teacher.post(`${root}/${fixture.draft}/draft`, {
        version: 0,
        label: 'serialized before enrollment',
      });
      const mutationPid = await blockedBy(gatePid);
      relationship = enrollment.query(
        "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT')",
        [randomUUID(), teacher.personId, fixture.offering],
      );
      await blockedBy(mutationPid);
      await gate.query('COMMIT');
      expect((await mutation).status).toBe(201);
      await relationship;
      expect(
        (
          await teacher.post(`${root}/${fixture.draft}/draft`, {
            version: 1,
            label: 'now conflicted',
          })
        ).status,
      ).toBe(403);
    } finally {
      await gate.query('ROLLBACK');
      await mutation;
      await relationship;
      gate.release();
      enrollment.release();
    }
  });
});
