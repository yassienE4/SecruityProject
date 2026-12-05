# SRS v3 requirements traceability matrix

Maps every feature of the course's *Enterprise SRS & Rubric v3* (M01–M10, tiers P0–P3) to the Aegis control that implements it, the code, the tests that check it, and the risk-register IDs it treats (`docs/coursework/risk-register.json`, R01–R26). This is the RTM the report's section 7 asks for.

Status: **Done** = implemented and covered by an automated test. **Partial** = implemented with a stated gap. **Design** = described in the architecture but not built on the single demo host. **Not built** = intentionally out of scope, with the reason given.

Test files: `apps/api/test/unit/*.spec.ts` (unit), `apps/api/test/integration/*.spec.ts` (real PostgreSQL 18 and ClamAV), `tests/browser/*.spec.ts` (Playwright through the real Next proxy). DAST and pentest evidence: `docs/security/assessment-evidence.md`, `docs/security/pentest/`.

## Role mapping (SRS §1.1)

| SRS actor | Aegis role(s) | Notes |
| --- | --- | --- |
| `ROLE_STUDENT` | `student` | Self scope and live enrollments only |
| `ROLE_FACULTY` | `instructor`, `teaching_assistant` | A TA drafts and never signs off (`grade.publish` is instructor-only) |
| `ROLE_APPROVER` | `academic_manager`, `course_coordinator` | Hold `grade.approve` (M03-03) and `amendment.approve` |
| `ROLE_ADMIN` | `platform_administrator`, `security_officer` | No grade-editing action exists for either role (`permission-catalog.ts`) |
| `SERVICE_ACCOUNT` | `aegis_worker`, retention and backup identities | Separate PostgreSQL roles with column-level grants |

## M01: identity, accounts and isolation

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M01-01 Account lifecycle | P0 | Done | Invitation-only activation; suspend, close and recovery (`invitation.service.ts`, `recovery.service.ts`) | `invitation.spec`, `recovery.spec`, `lifecycle` cases | R01, R22 |
| M01-02 Role-scoped workspaces | P0 | Done | Every page asks the API; the server decides what each role sees | Browser specs per surface; `scripts/smoke-roles.mjs` on the VPS | R02 |
| M01-03 Server-side RBAC and anti-IDOR | P1 | Done | `scoped-authority.ts`: exact grant, exact scope and live relationship on every query; uniform 403 | `authorization-audit.spec` (F1–F22), `permissions.spec`, Shannon IDOR replay | R02, R22 |
| M01-04 Cohort and department isolation | P1 | Done | Scope branches (`UNIVERSITY`/`ORG_UNIT`/`OFFERING`) and conflict rule | `reports.spec`, `publications.spec` cross-offering denials | R02, R21 |
| M01-05 Argon2id and breached-password block | P2 | Done | Argon2id, 64 MiB, t=3, p=1 (`passwords.ts`); local breached-password corpus with a pinned SHA-256, not a network API | `passwords` unit tests, `invitation.spec` | R01 |
| M01-06 TOTP MFA and hashed recovery codes | P2 | Done (stricter) | RFC 6238 for **all** roles including students; step replay refused; 10 single-use hashed recovery codes (`mfa.service.ts`) | `mfa.spec`, `mfa` browser spec | R01, R13 |
| M01-07 WebAuthn/FIDO2 | P3 | Done | Passkeys and security keys as an alternative second factor after the password and for the network step-up (`mfa.service.ts` `passkeyOptions`/`passkeyVerify`, `passkey.service.ts`, `/passkeys`). RP ID and origin pinned to the deployment (phishing-resistant), user verification required, single-use server-side challenge, signature-counter clone check, public key only stored. Register/revoke need a sign-in under 5 min. Deleting the TOTP factor (recovery, closure) revokes every passkey by trigger; a passkey older than the current TOTP enrollment never counts. TOTP and recovery codes stay | `passkeys.spec` (5, software FIDO2 authenticator: sign-in, step-up, replay, wrong origin, no UV, cloned counter, foreign key, revocation, factor reset) | R01, R13 |

## M02: documents and submissions

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M02-01 Coursework upload with receipt | P0 | Partial | PDF only, by design: DOCX macros and ZIP bombs were excluded at the risk assessment. A timestamped receipt is issued for each attempt (`submission.service.ts`) | `submissions.spec`, browser `submissions.spec` | R04 |
| M02-02 Allowlist, magic bytes, size cap, random names | P1 | Partial | Magic bytes, structure and MIME checked; random 48-hex storage keys. The cap is 20 MiB, not the SRS's 10 MB | `private-files.spec` (disguised ZIP and PNG refused) | R04, R12 |
| M02-03 Non-executable private storage | P1 | Done | Outside the web root on the LUKS volume; `attachment`, `nosniff` and a sandbox CSP on download | `private-files.spec`, `materials.spec` | R04 |
| M02-04 ClamAV quarantine before staff download | P2 | Done | Pending files are held; `REJECTED` files are never served (`private-file-scan.ts`) | `private-files.spec` (EICAR), `submissions.spec` | R04 |

## M03: courses, assessment and grades

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M03-01 Course and enrollment management | P0 | Done | Registrar and academic manager through `membership.service.ts`; guarded projections | `enrollment.spec`, `catalog.spec` | R02 |
| M03-02 Grade entry; student read-only results | P0 | Done | Drafts by markers; only `grade_publication` rows are readable by the student | `grade-drafts.spec`, `publications.spec` | R03 |
| M03-03 Draft → Submitted → Approved → Published | P2 | Done | Draft (marker) → Confirmed (instructor) → **Approved** (academic manager or course coordinator, a different person from student, marker and confirmer) → Published. Enforced by `grade_draft_guard` and `grade_publication_guard` (migration `202612050001`) and the `/approvals` page | `publications.spec` "independent grade approval" (4 tests), browser `publications.spec` | R03, R22 |
| M03-04 Optimistic concurrency | P2 | Done | `version` on every mutable row; `409` on a stale version; assignment row lock serializes publication | `publications.spec` concurrent publish, `amendments.spec` races | R03 |

## M04: reporting

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M04-01 Student transcript PDF/CSV | P1 | Done | `GET /api/grades/transcript?format=pdf|csv`: own latest published revisions only; dependency-free PDF writer; formula-safe CSV; audited | `publications.spec` "transcript" | R02, R21 |
| M04-02 Signed transcripts | P3 | Done | Each PDF carries a verification ID; its SHA-256 is signed with Ed25519 under the keyring's `signing` purpose and recorded in append-only `transcript_issue` (`transcript-signature.ts`). Public `/verify` hashes the file in the browser and checks it; `GET /api/transcripts/verification-keys` publishes the public keys for offline checks. The answer reveals no name or mark | `transcript-signature.spec` (unit: tamper, wrong ID, rotation, offline check), `publications.spec` transcript case, browser `publications.spec` (anonymous verify, edited copy refused) | R03 |

## M05: input validation and browser defences

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M05-01 Parameterized queries | P0 | Done | Prisma tagged templates only; no string-built SQL | Semgrep in CI; ZAP and Shannon injection probes | R06 |
| M05-02 Strict schema validation | P1 | Done | Zod `.strict()` on every body and query; unknown fields are a 400 | Per-route "strict bounded input" tests | R06 |
| M05-03 Output encoding | P1 | Done | Plain text only, rendered by React escaping; no rich text, so no sanitizer is needed | XSS probes in `assessment-evidence.md` | R05 |
| M05-04 CSP, HSTS, X-Frame-Options, Referrer-Policy | P2 | Done | Nonce CSP with `strict-dynamic` and `object-src 'none'` (`proxy.ts`), HSTS at the edge, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, COOP | `edge.spec`, ZAP baseline | R05 |

## M06: sessions

The SRS models sessions as JWTs. Aegis deliberately uses **opaque server-side sessions** (decision recorded in the report): every request is checked against the database, so logout, suspension, revocation and expiry take effect on the very next request, with no token deny-list to keep in sync.

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M06-01 CSPRNG session id; rotate on login and elevation | P1 | Done | `express-session` ids; rotated after the password step, after MFA and after step-up | `foundation.spec`, `mfa.spec` (cookie changes on step-up) | R05 |
| M06-02 `HttpOnly; Secure; SameSite=Strict; __Host-` | P2 | Done | `__Host-aegis-session`, Strict (`session-policy.ts`); the proxy refuses any other cookie shape | `foundation.spec`, `session-proxy.test.ts` | R05 |
| M06-03 Short-lived asymmetric JWT | P2 | Not applicable | Replaced by opaque server-side sessions (above): there is no bearer token to forge, so `alg`, `aud` and `exp` validation does not arise | — | R05 |
| M06-04 Refresh rotation and reuse detection | P2 | Not applicable | No refresh token exists. The equivalent property, a stolen session being unusable after revocation, is shown by revocation on the next request | `recovery.spec` revoke-all | R05 |
| M06-05 Device and context binding | P2 | Done | Salted digests of browser family and /24 (or /48) network on the session; a new browser family revokes the session, a new network forces a TOTP step-up (`device-binding.ts`, `POST /api/auth/step-up`) | `mfa.spec` "session device binding" (5 tests), `device-binding.spec` | R05, R01 |
| M06-06 15 min idle, 8 h absolute, immediate revocation | P2 | Done | `session-policy.ts` and every SQL session predicate; revocation is a database row, checked per request | `session-policy.spec`, `mfa.spec` expiry tests | R05 |
| M06-07 DPoP | P3 | Not applicable | DPoP binds a bearer token to a client key. Aegis issues no bearer tokens: the session is an opaque, HttpOnly, `SameSite=Strict` cookie bound to the device family and network (M06-05), which is the equivalent control for this architecture. Adding tokens only to bind them would add attack surface (owner decision, 5 Dec 2026) | `mfa.spec` "session device binding" | — |

## M07: privacy, compliance and cryptography

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M07-01 TLS 1.3 with 1.2 AEAD fallback | P0 | Done | Caddy at the edge; internal links stay on the Compose network | TLS 1.2 and 1.3 with AEAD suites observed (`assessment-evidence.md`); TLS 1.0/1.1 refusal not shown | R07 |
| M07-02 Column-level AES-256-GCM | P2 | Done | Grade feedback and correction reasons are sealed with the `record` key; AAD binds field and grade; ciphertext is copied byte for byte into publications (`record-crypto.ts`, migration `202612050002`). Scores and e-mail stay plaintext for the database guards and the login lookup. TOTP seeds have been sealed since #6 | `record-crypto.spec`, `publications.spec`, `amendments.spec` | R10, R11, R21 |
| M07-03 Residency and minimization | P1 | Design | Single on-host deployment; the cloud split is in `docs/coursework/cloud-integration.md` | — | R19, R20 |
| M07-04 Data-subject rights portal | P2 | Done | `GET /api/account/data-export` (needs a sign-in < 5 min old, audited) and the `/my-data` page; erasure and restriction are administrator-approved on `/privacy` | `publications.spec` "data export", `privacy.spec` | R11, R21 |
| M07-05 Per-user crypto-shredding | P3 | Done (free text) | New feedback and correction reasons are sealed under a random per-student data key (`aegis-rec:v2`), stored only wrapped by the `record` key (`subject-keys.ts`). An approved erasure calls `subject_key_shred`, which destroys the wrapped key; the text then reads as erased while scores, rows and the audit trail are retained. The API cannot update or delete keys directly; restore replays `privacy.subject-key.destroyed`. Limit: backups taken before the erasure hold the wrapped key until they age out | `record-crypto.spec` (unit), `privacy.spec` erasure case, `publications.spec` envelope case | R26 |

## M08: gateway and abuse protection

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M08-01 Gateway, ingress filtering, size caps | P1 | Done | Caddy with the Coraza WAF (OWASP CRS), route allowlist in the Next proxy, body caps per route | `edge.spec`, `check:waf` | R07, R12 |
| M08-02 Rate limiting and lockout | P2 | Done | Per-source and per-account buckets on password, factor, recovery and step-up (`invitation.service.ts`) | `mfa.spec`, `recovery.spec` throttle cases | R01, R12 |
| M08-03 mTLS or IPsec hybrid tunnel | P2 | Design | WireGuard provisioned for admin access (#26); a cloud ↔ on-prem tunnel is not applicable on one host | `provider-record.md` | R19 |

## M09: data platform and continuity

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M09-01 Tiered hybrid storage | P1 | Design | `docs/coursework/data-center-recommendations.md` | — | R15 |
| M09-02 Encrypted, immutable 3-2-1 backups | P1 | Partial | restic (AES-256) to Backblaze B2 with daily verification; restore tooling tested; RPO met. The clean-host RTO drill is open (#54) | `backup-evidence.md`, `restore-evidence.md` | R08, R18 |
| M09-03 500 users, < 300 ms median | P1 | Not met | Measured on the 4-vCPU demo VPS: p95 5.54 s at the tested load (#32). Disclosed with the bottleneck analysis | `capacity-evidence.md` | R12 |

## M10: governance and observability

| Feature | Tier | Status | Control and code | Verification | Risks |
| --- | --- | --- | --- | --- | --- |
| M10-01 Tamper-evident audit log | P1 | Partial | Append-only `audit_event` (time, actor, action, target, outcome) in the same transaction as each change; HMAC-chained off-host export (#28). Role and IP are not stored on each row: IP is minimized by design | `audit-export-evidence.md`, audit rollback tests | R10, R22 |
| M10-02 CISO dashboard | P2 | Done | `/security`: failed sign-ins per hour, active and suspended sessions, binding events, denials, queues, backup and audit-export status. Aggregates only; university-scope `security.events.read`; every view audited | `publications.spec` "dashboard" | R10, R12, R18 |
| M10-03 SIEM and anomaly alerting | P3 | Done | Nine detection rules over the audit trail run by the worker every minute (`anomaly-detection.ts`: failed-sign-in burst, throttling, stolen-cookie revocation, network hopping, authorization probing, bulk export, mass grade change, privilege grant, backup failure); deduplicated, append-only `security_alert` rows, acknowledged on `/security`. Audit rows and alerts forwarded to Loki (`siem-forwarder.ts`); Alloy ships the edge access log (WAF refusals); Grafana, on the WireGuard address only, provisions a dashboard and mails high-severity alerts to the synthetic inbox (`infra/observability`). Host monitor and heartbeat (#28) remain | `detection.spec` (5), `publications.spec` dashboard acknowledgement case, local Grafana provisioning check | R10, R12 |

## SRS §5 constraints

| Constraint | Status |
| --- | --- |
| 1. No tier is both public and holding unencrypted PII | Done on one host: the edge is the only public listener; the database has no published port; PII is on LUKS2 and sensitive free text is sealed |
| 2. No tokens in browser storage | Done: no tokens exist; the session cookie is HttpOnly |
| 3. Server-side authorization and validation | Done (M01-03, M05-02) |
| 4. Seed script and OpenAPI | Done: `pnpm db:seed:demo` (500 synthetic accounts across all roles); `docs/api/openapi.json`, generated and checked in CI |
