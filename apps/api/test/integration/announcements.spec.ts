import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { resetAttemptLedger } from '../helpers/attempts';
import {
  seedAcademicTerm,
  seedCourse,
  seedOffering,
  seedOrgUnit,
} from '../helpers/catalog';
import {
  seedAnnouncement,
  seedAnnouncementAuthority,
  seedOfferingMembership,
  seedReaderAuthority,
} from '../helpers/announcements';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const hostile = '<img src=x onerror=alert(1)></div><script>alert(1)</script>';

describe('scoped plain-text announcements through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let publisher: Awaited<ReturnType<typeof actor>>;
  let reader: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
  let university: string;
  let faculty: string;
  let department: string;
  let otherDepartment: string;
  let term: string;
  let offering: string;
  let siblingOffering: string;
  let foreignOffering: string;
  let memberPerson: string;
  const root = '/api/announcements';

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    // Every integration suite activates synthetic actors from the same loopback
    // address and shares the per-address activation ledger (30 per 15 minutes).
    // Jest runs the largest spec file first, so adding a big spec to the suite
    // reorders the runs and a later suite can inherit an already-spent bucket —
    // an ordering failure that looks like a product regression. Clear it here,
    // before any actor is created. The limiter itself is unchanged and is still
    // asserted directly, including an exhausted bucket, in the invitation and
    // MFA suites.
    await resetAttemptLedger(admin);
    publisher = await actor('Synthetic announcement publisher');
    reader = await actor('Synthetic announcement reader');
    outsider = await actor('Synthetic unrelated reader');
    memberPerson = reader.personId;
  });
  beforeEach(async () => {
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    const existing = await admin.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    university =
      existing.rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'SYNTH-UNI',
        name: 'Synthetic University',
      }));
    faculty = await seedOrgUnit(admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Faculty of Announcements',
    });
    department = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Announcing Department',
    });
    otherDepartment = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Foreign Department',
    });
    term = await seedAcademicTerm(admin, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 8, 1)),
      endsAt: new Date(Date.UTC(2027, 11, 20)),
      status: 'ACTIVE',
    });
    const course = await seedCourse(admin, {
      departmentId: department,
      code: `CRS-${short()}`,
    });
    offering = await seedOffering(admin, {
      courseId: course,
      termId: term,
      orgUnitId: department,
      sectionCode: 'A',
      status: 'OPEN',
    });
    siblingOffering = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: department,
        code: `CRS-${short()}`,
      }),
      termId: term,
      orgUnitId: department,
      sectionCode: 'B',
      status: 'OPEN',
    });
    foreignOffering = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: otherDepartment,
        code: `CRS-${short()}`,
      }),
      termId: term,
      orgUnitId: otherDepartment,
      sectionCode: 'A',
      status: 'OPEN',
    });
    // Publisher: offering-scoped announcement authority plus a live teaching
    // duty. Reader: student read authority plus a live enrollment. Neither needs
    // the other's grant, and neither inherits the other's scope.
    await seedAnnouncementAuthority(admin, {
      userId: publisher.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offering,
    });
    await seedOfferingMembership(admin, {
      personId: publisher.personId,
      offeringId: offering,
      kind: 'TEACHING',
    });
    await seedReaderAuthority(admin, {
      userId: reader.userId,
      role: 'student',
      scopeType: 'OFFERING',
      scopeId: offering,
    });
    await seedOfferingMembership(admin, {
      personId: memberPerson,
      offeringId: offering,
      kind: 'ENROLLMENT',
    });
  });
  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
  });

  function short() {
    return randomUUID().slice(0, 8).toUpperCase();
  }

  async function actor(name: string) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    const userId = randomUUID();
    const personId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person(id,display_name) VALUES ($1,$2)', [
      personId,
      name,
    ]);
    await admin.query(
      'INSERT INTO user_account(id,person_id,email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, `announcement-${userId}@example.invalid`],
    );
    await admin.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')",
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

  async function draft(
    acting: Awaited<ReturnType<typeof actor>> = publisher,
    body: string = 'Synthetic plain-text announcement body.',
    target: string = offering,
  ) {
    const response = await acting.post(root, {
      offeringId: target,
      title: 'Synthetic announcement',
      body,
    });
    expect(response.status).toBe(201);
    expect(response.body.status).toBe('DRAFT');
    return response.body as { id: string; version: number };
  }

  async function published(
    acting: Awaited<ReturnType<typeof actor>> = publisher,
    body?: string,
    target?: string,
  ) {
    const created = await draft(acting, body, target);
    expect(
      (
        await acting.post(`${root}/${created.id}/publish`, {
          expectedVersion: String(created.version),
        })
      ).status,
    ).toBe(201);
    return created;
  }

  it('carries one announcement from publisher to reader with transactional audit', async () => {
    const created = await draft();
    const publishedResponse = await publisher.post(
      `${root}/${created.id}/publish`,
      { expectedVersion: String(created.version) },
    );
    expect(publishedResponse.status).toBe(201);
    expect(publishedResponse.body.status).toBe('PUBLISHED');
    expect(publishedResponse.body.publishedAt).toMatch(/Z$/);

    const listing = await reader.browser.get(root).expect(200);
    expect(listing.body.syntheticOnly).toBe(true);
    expect(listing.body.items).toEqual([
      expect.objectContaining({
        id: created.id,
        offeringId: offering,
        title: 'Synthetic announcement',
        body: 'Synthetic plain-text announcement body.',
        status: 'PUBLISHED',
      }),
    ]);
    expect(listing.body.next).toBeNull();

    const detail = await reader.browser
      .get(`${root}/${created.id}`)
      .expect(200);
    expect(detail.body).toMatchObject({
      id: created.id,
      body: 'Synthetic plain-text announcement body.',
      status: 'PUBLISHED',
    });

    const audit = await admin.query(
      'SELECT action FROM audit_event WHERE target_id=$1 ORDER BY created_at',
      [created.id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      'announcement.created',
      'announcement.published',
    ]);

    // Retirement withdraws it from readers but keeps the row and its history.
    const retired = await publisher.post(`${root}/${created.id}/retire`, {
      expectedVersion: String(publishedResponse.body.version),
    });
    expect(retired.status).toBe(201);
    expect(retired.body.status).toBe('RETIRED');
    expect((await reader.browser.get(root)).body.items).toEqual([]);
    await reader.browser.get(`${root}/${created.id}`).expect(403);
    const kept = await admin.query(
      'SELECT status,body_plaintext,published_at,retired_at FROM announcement WHERE id=$1',
      [created.id],
    );
    expect(kept.rows[0]).toMatchObject({
      status: 'RETIRED',
      body_plaintext: 'Synthetic plain-text announcement body.',
    });
    expect(kept.rows[0].published_at).toBeInstanceOf(Date);
    expect(kept.rows[0].retired_at).toBeInstanceOf(Date);
    const retiredAudit = await admin.query(
      "SELECT count(*)::int AS count FROM audit_event WHERE target_id=$1 AND action='announcement.retired'",
      [created.id],
    );
    expect(retiredAudit.rows[0].count).toBe(1);
  });

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    await request(runtime.application.getHttpServer()).get(root).expect(403);
    await publisher.browser
      .post(root)
      .set('origin', origin)
      .send({ offeringId: offering, title: 'T', body: 'B' })
      .expect(403);
    await publisher.browser
      .post(root)
      .set('origin', 'http://attacker.invalid')
      .set('x-csrf-token', 'synthetic')
      .send({ offeringId: offering, title: 'T', body: 'B' })
      .expect(403);
    for (const body of [
      { offeringId: offering, title: 'T', body: 'B', status: 'PUBLISHED' },
      { offeringId: offering, title: 'T', body: '' },
      { offeringId: offering, title: '   ', body: 'B' },
      { offeringId: offering, title: 'T', body: 'x'.repeat(4001) },
      { offeringId: offering, title: 'x'.repeat(201), body: 'B' },
      { offeringId: 'not-a-uuid', title: 'T', body: 'B' },
      { offeringId: offering, title: 'T', body: 'bell\u0007' },
      { offeringId: offering, title: 'T' },
    ])
      expect((await publisher.post(root, body)).status).toBe(400);
    await publisher.browser.get(`${root}?limit=0`).expect(400);
    await publisher.browser.get(`${root}?role=instructor`).expect(400);
    await publisher.browser.get(`${root}?after=not-a-cursor`).expect(400);
    await publisher.browser.get(`${root}/not-a-uuid`).expect(400);
  });

  it('denies authoring without the announcement actions, without a live duty, or for a planted grant on an ineligible role', async () => {
    // An enrolled reader has read authority but no authoring grant.
    expect(
      (
        await reader.post(root, {
          offeringId: offering,
          title: 'Reader attempt',
          body: 'Reader attempt',
        })
      ).status,
    ).toBe(403);
    // An unrelated actor has nothing at all.
    expect(
      (
        await outsider.post(root, {
          offeringId: offering,
          title: 'Outsider attempt',
          body: 'Outsider attempt',
        })
      ).status,
    ).toBe(403);
    // A grant alone is not authority: the role must be eligible in the reviewed
    // catalog, and a live duty in the exact offering must exist.
    for (const role of [
      'student',
      'teaching_assistant',
      'academic_manager',
      'registrar',
      'platform_administrator',
      'security_officer',
      'auditor',
    ] as const) {
      await admin.query(
        'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [outsider.userId],
      );
      const authority = await seedAnnouncementAuthority(admin, {
        userId: outsider.userId,
        role:
          role === 'teaching_assistant'
            ? 'teaching_assistant'
            : (role as 'instructor'),
        scopeType: 'OFFERING',
        scopeId: offering,
      });
      // Preserve the granted actions but force the role code under test.
      await admin.query(
        'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
        [randomUUID(), role],
      );
      await admin.query(
        'UPDATE role_assignment SET role_id=(SELECT id FROM role WHERE code=$1) WHERE id=$2',
        [role, authority.assignmentId],
      );
      expect(
        (
          await outsider.post(root, {
            offeringId: offering,
            title: 'Planted grant attempt',
            body: 'Planted grant attempt',
          })
        ).status,
      ).toBe(403);
    }
    // The publisher's authority is offering-scoped, so a sibling offering in the
    // same department is out of reach even with a live duty there.
    await seedOfferingMembership(admin, {
      personId: publisher.personId,
      offeringId: siblingOffering,
      kind: 'TEACHING',
    });
    expect(
      (
        await publisher.post(root, {
          offeringId: siblingOffering,
          title: 'Cross-scope attempt',
          body: 'Cross-scope attempt',
        })
      ).status,
    ).toBe(403);
  });

  it('loses authoring and reading authority on the next request when the duty or membership is revoked', async () => {
    const created = await published();
    await reader.browser.get(root).expect(200);
    await admin.query(
      "UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1 AND offering_id=$2 AND kind='ENROLLMENT'",
      [memberPerson, offering],
    );
    const afterWithdrawal = await reader.browser.get(root).expect(200);
    expect(afterWithdrawal.body.items).toEqual([]);
    await reader.browser.get(`${root}/${created.id}`).expect(403);

    // Same for the author: revoking the teaching duty ends authoring even though
    // the offering-scoped grant is untouched.
    expect(
      (
        await publisher.post(root, {
          offeringId: offering,
          title: 'After duty revocation',
          body: 'After duty revocation',
        })
      ).status,
    ).toBe(201);
    await admin.query(
      "UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1 AND offering_id=$2 AND kind='TEACHING'",
      [publisher.personId, offering],
    );
    expect(
      (
        await publisher.post(root, {
          offeringId: offering,
          title: 'After duty revocation',
          body: 'After duty revocation',
        })
      ).status,
    ).toBe(403);
  });

  it('isolates every scope through the list, filters, cursors and detail lookup', async () => {
    // One announcement in the readable offering, one in a sibling offering of the
    // same department, one in a foreign department, and one that is published but
    // belongs to an offering the reader is not a member of.
    const visible = await published();
    const sibling = await seedAnnouncement(admin, {
      offeringId: siblingOffering,
      createdBy: publisher.userId,
      title: 'Sibling announcement',
    });
    const foreign = await seedAnnouncement(admin, {
      offeringId: foreignOffering,
      createdBy: publisher.userId,
      title: 'Foreign announcement',
    });
    // The reader is a member of the sibling offering but the publisher's
    // authority there does not exist; a read grant for the sibling would still not
    // expose the foreign offering.
    await seedReaderAuthority(admin, {
      userId: reader.userId,
      role: 'student',
      scopeType: 'OFFERING',
      scopeId: siblingOffering,
    });
    await seedOfferingMembership(admin, {
      personId: memberPerson,
      offeringId: siblingOffering,
      kind: 'ENROLLMENT',
    });

    const listing = await reader.browser.get(root).expect(200);
    const ids = listing.body.items.map((item: { id: string }) => item.id);
    expect(ids).toEqual(expect.arrayContaining([visible.id, sibling]));
    expect(ids).not.toContain(foreign);

    // An explicit filter can only narrow the already-authorized set.
    const filtered = await reader.browser
      .get(`${root}?offeringId=${offering}`)
      .expect(200);
    expect(filtered.body.items.map((item: { id: string }) => item.id)).toEqual([
      visible.id,
    ]);
    // Guessing a foreign detail id is a denial, not a disclosure.
    await reader.browser.get(`${root}/${foreign}`).expect(403);
    // Nor can a cursor manufactured for the foreign row be used.
    const cursorForForeign = Buffer.from(
      `v1|${new Date().toISOString()}|${foreign}`,
      'utf8',
    ).toString('base64url');
    await reader.browser.get(`${root}?after=${cursorForForeign}`).expect(200);

    // Even a reader with no membership at all sees nothing, and the same
    // identifiers still deny.
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1',
      [memberPerson],
    );
    expect((await reader.browser.get(root)).body.items).toEqual([]);
    await reader.browser.get(`${root}/${visible.id}`).expect(403);
    await reader.browser.get(`${root}/${sibling}`).expect(403);
    expect((await outsider.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    await outsider.browser.get(`${root}/${visible.id}`).expect(403);
  });

  it('never leaks across a paginated boundary or through a cursor', async () => {
    const made: string[] = [];
    for (let index = 0; index < 4; index++) {
      made.push((await published(publisher, `Paged body ${index}`)).id);
    }
    // A sibling-offering row interleaved between the pages must never appear.
    const hidden = await seedAnnouncement(admin, {
      offeringId: siblingOffering,
      createdBy: publisher.userId,
      title: 'Hidden sibling announcement',
    });
    const first = await reader.browser.get(`${root}?limit=2`).expect(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.next).toEqual(expect.any(String));
    const second = await reader.browser
      .get(`${root}?limit=2&after=${first.body.next}`)
      .expect(200);
    const seen = [...first.body.items, ...second.body.items].map(
      (item: { id: string }) => item.id,
    );
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(made));
    expect(seen).not.toContain(hidden);

    // A cursor assembled by hand for a foreign publication instant still returns
    // only rows the caller may read; it cannot be pointed at the hidden offering.
    const forged = Buffer.from(
      `v1|${new Date(Date.now() + 60000).toISOString()}|${hidden}`,
      'utf8',
    ).toString('base64url');
    const fromForged = await reader.browser
      .get(`${root}?after=${forged}`)
      .expect(200);
    expect(
      fromForged.body.items.map((item: { id: string }) => item.id),
    ).not.toContain(hidden);
  });

  it('stores a hostile plain-text payload verbatim and returns it as text, never as markup', async () => {
    const created = await published(publisher, hostile);
    const listing = await reader.browser.get(root).expect(200);
    const item = listing.body.items.find(
      (candidate: { id: string }) => candidate.id === created.id,
    );
    expect(item.body).toBe(hostile);
    const detail = await reader.browser
      .get(`${root}/${created.id}`)
      .expect(200);
    expect(detail.body.body).toBe(hostile);
    expect(detail.headers['content-type']).toMatch(/application\/json/);
    // The API never echoes the payload into an HTML or script media type, so a
    // browser cannot promote the stored text into markup.
    expect(detail.headers['content-type']).not.toMatch(/text\/html/);
    const stored = await admin.query(
      'SELECT body_plaintext FROM announcement WHERE id=$1',
      [created.id],
    );
    expect(stored.rows[0].body_plaintext).toBe(hostile);
  });

  it('keeps an archived offering readable but read-only for new announcements, while retirement still works', async () => {
    const existing = await published();
    await admin.query("UPDATE offering SET status='CLOSED' WHERE id=$1", [
      offering,
    ]);
    await admin.query("UPDATE offering SET status='ARCHIVED' WHERE id=$1", [
      offering,
    ]);
    // New authoring is refused at the API and independently at the database.
    expect(
      (
        await publisher.post(root, {
          offeringId: offering,
          title: 'Archived attempt',
          body: 'Archived attempt',
        })
      ).status,
    ).toBe(409);
    await expect(
      admin.query(
        "INSERT INTO announcement(id,offering_id,title,body_plaintext,created_by) VALUES ($1,$2,'Direct','Direct',$3)",
        [randomUUID(), offering, publisher.userId],
      ),
    ).rejects.toThrow('Archived offerings are read-only for new announcements');

    // Previously published text is withdrawn from readers of an archived offering.
    expect((await reader.browser.get(root)).body.items).toEqual([]);
    await reader.browser.get(`${root}/${existing.id}`).expect(403);

    // Retirement still works: it is the only safe withdrawal path and it never
    // deletes the record.
    const retired = await publisher.post(`${root}/${existing.id}/retire`, {
      expectedVersion: '1',
    });
    expect(retired.status).toBe(201);
    expect(retired.body.status).toBe('RETIRED');
    // Deleting is refused outright: history is not erasable.
    await expect(
      admin.query('DELETE FROM announcement WHERE id=$1', [existing.id]),
    ).rejects.toThrow('cannot be deleted');
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM announcement WHERE id=$1',
          [existing.id],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('refuses published-text rewrites, invalid transitions and stale versions', async () => {
    const created = await published();
    expect(
      (
        await publisher.post(`${root}/${created.id}/update`, {
          body: 'Silent rewrite',
          expectedVersion: '1',
        })
      ).status,
    ).toBe(409);
    await expect(
      admin.query(
        "UPDATE announcement SET body_plaintext='Direct rewrite' WHERE id=$1",
        [created.id],
      ),
    ).rejects.toThrow('immutable');
    for (const body of [{ expectedVersion: '0' }, { expectedVersion: '7' }])
      expect(
        (await publisher.post(`${root}/${created.id}/publish`, body)).status,
      ).toBe(409);
    // Published → DRAFT and RETIRED → PUBLISHED are not transitions.
    await expect(
      admin.query("UPDATE announcement SET status='DRAFT' WHERE id=$1", [
        created.id,
      ]),
    ).rejects.toThrow('Invalid announcement lifecycle transition');
    const retired = await publisher.post(`${root}/${created.id}/retire`, {
      expectedVersion: '1',
    });
    expect(retired.status).toBe(201);
    expect(
      (
        await publisher.post(`${root}/${created.id}/publish`, {
          expectedVersion: String(retired.body.version),
        })
      ).status,
    ).toBe(409);
    await publisher.browser.get(`${root}/managed`).expect(200);
  });

  it('rolls the whole mutation back when its mandatory audit write fails', async () => {
    await admin.query(
      "CREATE FUNCTION announcement_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='announcement.published' THEN RAISE EXCEPTION 'synthetic announcement audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER announcement_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION announcement_test_failure()',
    );
    const created = await draft();
    try {
      expect(
        (
          await publisher.post(`${root}/${created.id}/publish`, {
            expectedVersion: '0',
          })
        ).status,
      ).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER announcement_test_failure ON audit_event; DROP FUNCTION announcement_test_failure()',
      );
    }
    expect(
      (
        await admin.query(
          'SELECT status,published_at FROM announcement WHERE id=$1',
          [created.id],
        )
      ).rows[0],
    ).toEqual({ status: 'DRAFT', published_at: null });
    expect((await reader.browser.get(root)).body.items).toEqual([]);
    // And the same call succeeds once audit is healthy again.
    expect(
      (
        await publisher.post(`${root}/${created.id}/publish`, {
          expectedVersion: '0',
        })
      ).status,
    ).toBe(201);
    expect((await reader.browser.get(root)).body.items).toHaveLength(1);
  });

  it('keeps author drafts out of the reader listing while showing them to their author', async () => {
    const created = await draft();
    expect((await reader.browser.get(root)).body.items).toEqual([]);
    await reader.browser.get(`${root}/${created.id}`).expect(403);
    const managed = await publisher.browser.get(`${root}/managed`).expect(200);
    expect(managed.body.items).toEqual([
      expect.objectContaining({ id: created.id, status: 'DRAFT' }),
    ]);
    // The offering picker is computed server-side from the same author predicate,
    // so it offers exactly the offering the publisher may use.
    expect(managed.body.offerings).toEqual([
      expect.objectContaining({ id: offering, sectionCode: 'A' }),
    ]);
    expect(
      managed.body.offerings.map((candidate: { id: string }) => candidate.id),
    ).not.toContain(siblingOffering);
    expect(
      managed.body.offerings.map((candidate: { id: string }) => candidate.id),
    ).not.toContain(foreignOffering);
    // A reader with no authoring grant gets no drafts and no offering to author
    // in — an empty result, not another scope's rows.
    const readerManaged = await reader.browser
      .get(`${root}/managed`)
      .expect(200);
    expect(readerManaged.body.items).toEqual([]);
    expect(readerManaged.body.offerings).toEqual([]);
    expect((await outsider.browser.get(`${root}/managed`)).body.items).toEqual(
      [],
    );
  });
});
