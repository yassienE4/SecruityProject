# SRS v3 P2 gap closure: evidence

**Ticket:** GitHub #60 (parent #1). **PRs:** #57, #58, #59. **Date:** 5 December 2026.
**Reviewer:** none independent; the agent built, tested and deployed everything
below. **Authorization:** on 4 December 2026 the owner authorized steps 1–6 of the
SRS v3 plan, including merge, push and deployment to the demo VPS, and chose to keep
opaque server-side sessions rather than JWTs. Synthetic data only.

The requirement-by-requirement mapping is in
[srs-v3-traceability.md](srs-v3-traceability.md). This file records what was run.

## What changed

| SRS feature | Control | PR |
| --- | --- | --- |
| M06-02 | Session cookie `__Host-aegis-session; HttpOnly; Secure; SameSite=Strict; Path=/`; the Next proxy refuses any other shape | #58 |
| M06-06 | Idle timeout 15 min, absolute 8 h (were 30 min / 12 h), in `session-policy.ts` and in every SQL session predicate | #58 |
| M06-05, M06-01 | Session bound to salted digests of the browser family and the /24 (IPv6 /48) network. A different browser family revokes the session; a new network suspends it until `POST /api/auth/step-up` with a fresh TOTP or recovery code, which rebinds it and rotates the session id | #58 |
| M03-03 | Draft → Confirmed → **Approved** → Published. `grade.approve` for `academic_manager` and `course_coordinator`; the approver must be a different person from the student, the marker and the confirmer; database guards withdraw the approval on any change and refuse revision 1 without it | #58 |
| §5.4 | `docs/api/openapi.json` generated from the controllers and checked in CI | #58 |
| M07-02 | Grade feedback and correction reasons sealed with AES-256-GCM under a new `record` key; AAD binds field and grade; publication copies the envelope byte for byte | #59 |
| M04-01 | `GET /api/grades/transcript?format=pdf|csv`, the caller's own latest published results | #59 |
| M07-04 | `GET /api/account/data-export`, the caller's own data as JSON, after a sign-in under 5 min old | #59 |
| M10-02 | `GET /api/security/dashboard` and `/security`: aggregates for a university-scope security officer or platform administrator | #59 |
| Catalog | Migration `202612050004` backfills the two new actions onto live, previously approved assignments with the same validity and scope, audited per grant | #59 |

## Automated verification

Run locally against disposable PostgreSQL 18 and ClamAV, then in GitHub Actions on
each PR (unit, integration, browser, scan and image jobs all passed on #58 and #59).

| Suite | Result |
| --- | --- |
| Unit | 456 passed |
| Integration (full run, #58 branch) | 385 of 386; the one failure (an F11 loop missing the new approval step) fixed in #58 |
| Integration (full run, #59 branch) | 388 of 390; both failures were fixtures comparing raw columns, updated in #59. Publications 20/20, amendments 14/14, catalog backfill 1/1 and the demo seed 8/8 then passed |
| Browser (full runs) | 28 of 29 each time; the server-rendered `/permissions` failure (#58) and the amendments fixture (#59) were fixed and passed on rerun |

New tests: `device-binding.spec` and `record-crypto.spec` (unit); in
`mfa.spec`, "session device binding" (5); in `publications.spec`, "independent
grade approval" (4) and "field encryption, transcript, data export and dashboard"
(4); `catalog-backfill.spec` (1); and the approver journey through `/approvals` in
browser `publications.spec`.

## Deployment (5 December 2026, revision `d727862c1a9e`)

Steps, run from the owner's Mac over one multiplexed SSH connection:

1. Shipped and built `d727862c1a9e` (`git archive` of `master` after #59; `aegis build`).
2. **Pre-migration backup:** `aegis backup run` returned `backup ok`, restic snapshot
   `8b227d29…`, consistency point `2026-12-05T00:24:37Z`, 47 accepted files.
3. `aegis keyring-add-record` appended an independent `record` key. Purposes are
   now `audit-checkpoint, backup, mail, record, session, totp`; the file stays `0600`,
   owned by the runtime identity.
4. `aegis activate d727862c1a9e`: all seven services healthy;
   `/api/health/ready` returns 200.
5. Migrations applied: `202612040001_session_binding`, `202612050001_grade_approval`,
   `202612050002_record_encryption`, `202612050003_security_dashboard`,
   `202612050004_catalog_backfill`.
6. The backfill added 23 grants, each with a `catalog.amendment.backfilled` audit
   row: `grade.approve` for 7 academic-manager and 8 course-coordinator assignments,
   and `security.events.read` for 8 platform-administrator assignments.

**Live headers** (`.local/srs-v3/live-headers.txt`): `Set-Cookie:
__Host-aegis-session=…; Path=/; Expires=<now + 15 min>; HttpOnly; Secure;
SameSite=Strict`, nonce CSP with `strict-dynamic`, `Strict-Transport-Security:
max-age=31536000`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.

### Role walkthrough

`scripts/smoke-roles.mjs` signs in one synthetic holder of each role with password
and TOTP through the public edge and checks what that role can and cannot reach. It
ran from the VPS itself, in the release's tools image, against the public URL,
because the path from the operator's laptop was dropping packets (both ports 22 and
443 timed out for several minutes; a host-side check found no firewall or fail2ban
block, so the loss was outside the host). Credentials were piped from the encrypted
volume through stdin and never printed.

Result (`.local/srs-v3/smoke-roles-final.md`): **all checks matched** for student,
instructor, teaching assistant, course coordinator, academic manager, registrar,
content officer, security officer, platform administrator, auditor and the bootstrap
security authority. Points worth knowing for the discussion:

- The first generated student account is refused at the password step. It is the
  demo account deliberately suspended in #31; the walkthrough moves on to the next
  student.
- The first generated academic manager can open the security dashboard. It is one of
  the two signed bootstrap authorities and also holds university-scope
  `platform_administrator` and `security_officer` roles. An ordinary academic
  manager is refused (403), which the walkthrough checks.
- An ordinary academic manager is also refused `/api/privileges`: approving
  privileges needs a governance delegation, not the role alone.

Three earlier runs are kept beside the final one. Two failed on a bug in the
script itself (the CSRF call's session cookie was attached too late); one had the
two expectations above wrong. None of them showed a product defect.

## Not claimed and open

- **JWT features (M06-03, M06-04, M06-07)** are not applicable: there are no
  bearer tokens. This is a design decision, not a gap that was missed.
- **The recovery bundle** must be regenerated by the owner after the `record` key
  was added (`aegis backup bundle`, which needs the owner's passphrase). Until then
  a clean-host restore from the old bundle could not read feedback written after
  the deployment.
- **Rows written before the deployment** keep plain-text feedback. Published
  revisions are immutable, so they were not rewritten.
- **The database's "a correction must change something" check** now catches only
  byte-identical copies; the service compares decrypted text before it inserts.
- **Device binding uses the User-Agent**, which a client controls. It raises the
  cost of replaying a stolen cookie; it does not replace `HttpOnly`, `Secure`,
  `SameSite=Strict` or server-side revocation.

## Appendix: final role walkthrough output

| Role | Check | Expected | Actual | Result |
| --- | --- | --- | --- | --- |
| student | sign-in, account 1 | 201 | password step 403 | refused |
| student | sign-in (password + TOTP) (account 2; earlier refused) | 201 | 201 | ok |
| student | `GET /api/learning` | 200 | 200 | ok |
| student | `GET /api/grades/results` | 200 | 200 | ok |
| student | `GET /api/grades/transcript?format=csv` | 200 | 200 | ok |
| student | `GET /api/account/data-export` | 200 | 200 | ok |
| student | `GET /api/memberships` | 200 | 200 | ok |
| student | `GET /api/security/dashboard` | 403 | 403 | ok |
| student | `GET /api/catalog` | 403 | 403 | ok |
| instructor | sign-in (password + TOTP) | 201 | 201 | ok |
| instructor | `GET /api/grades/assignments` | 200 | 200 | ok |
| instructor | `GET /api/assignments/managed` | 200 | 200 | ok |
| instructor | `GET /api/materials` | 200 | 200 | ok |
| instructor | `GET /api/security/dashboard` | 403 | 403 | ok |
| instructor | `GET /api/catalog` | 403 | 403 | ok |
| teaching_assistant | sign-in (password + TOTP) | 201 | 201 | ok |
| teaching_assistant | `GET /api/grades/assignments` | 200 | 200 | ok |
| teaching_assistant | `GET /api/security/dashboard` | 403 | 403 | ok |
| teaching_assistant | `GET /api/catalog` | 403 | 403 | ok |
| course_coordinator | sign-in (password + TOTP) | 201 | 201 | ok |
| course_coordinator | `GET /api/grades/approvals` | 200 | 200 | ok |
| course_coordinator | `GET /api/amendments` | 200 | 200 | ok |
| course_coordinator | `GET /api/security/dashboard` | 403 | 403 | ok |
| academic_manager | sign-in (password + TOTP) | 201 | 201 | ok |
| academic_manager | `GET /api/grades/approvals` | 200 | 200 | ok |
| academic_manager | `GET /api/reports` | 200 | 200 | ok |
| academic_manager | `GET /api/privileges` | 403 | 403 | ok |
| academic_manager | `GET /api/security/dashboard` | 403 | 403 | ok |
| registrar | sign-in (password + TOTP) | 201 | 201 | ok |
| registrar | `GET /api/catalog` | 200 | 200 | ok |
| registrar | `GET /api/memberships` | 200 | 200 | ok |
| registrar | `GET /api/security/dashboard` | 403 | 403 | ok |
| content_officer | sign-in (password + TOTP) | 201 | 201 | ok |
| content_officer | `GET /api/materials` | 200 | 200 | ok |
| content_officer | `GET /api/security/dashboard` | 403 | 403 | ok |
| security_officer | sign-in (password + TOTP) | 201 | 201 | ok |
| security_officer | `GET /api/security/notifications` | 200 | 200 | ok |
| security_officer | `GET /api/catalog` | 403 | 403 | ok |
| platform_administrator | sign-in (password + TOTP) | 201 | 201 | ok |
| platform_administrator | `GET /api/catalog` | 403 | 403 | ok |
| auditor | sign-in (password + TOTP) | 201 | 201 | ok |
| auditor | `GET /api/privacy/requests` | 200 | 200 | ok |
| auditor | `GET /api/security/dashboard` | 403 | 403 | ok |
| bootstrap security authority | sign-in (password + TOTP) | 201 | 201 | ok |
| bootstrap security authority | `GET /api/security/dashboard` | 200 | 200 | ok |

All checks matched.
