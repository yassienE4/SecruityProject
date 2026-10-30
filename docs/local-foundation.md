# Local foundation — implementation and verification record

**22 October invitation slice:** see [invitation evidence](security/invitation-evidence.md) and [candidate password policy](security/invitation-password-policy.md). The historical foundation results below retain their original revision/scope; they are not silently extended to new identity behavior.

**22 October MFA slice:** [MFA evidence](security/mfa-evidence.md) records mandatory enrollment, sign-in, one-time recovery codes and the minimum session boundary. The older compatibility-only descriptions below are historical; full session lifecycle, assisted recovery and academic authorization are still separate backlog work.

**22 October session slice:** [session evidence](security/session-evidence.md) supersedes the historical thirty-minute-only session description with separate idle/absolute/freshness enforcement, durable transition revocation, browser states and constrained no-store Next forwarding. Assisted recovery, future business-sensitive actions and production edge/deployment remain separate work.

**30 October encrypted-runtime slice:** [encrypted-runtime evidence](security/encrypted-runtime-evidence.md) adds a fail-closed storage guard, a versioned runtime key registry outside the database and repository, an encrypted Compose overlay and a disposable-Linux LUKS2 rehearsal. Local development and the disposable test fixture run under an explicitly labelled plaintext exception; a Linux host must prove a real LUKS2 mount. Host units, real reboots, host-root resistance, backup/restore and actual independent key custody remain open.

**30 October recovery/lifecycle slice:** [recovery evidence](security/recovery-lifecycle-evidence.md) records assisted recovery (restricted expiring state, purpose-bound single-use completion, mandatory fresh MFA), privileged recovery held without an independent currently authorised approver, password reset that cannot bypass MFA, suspension/closure/sign-out-everywhere, atomic audit plus local-mail notification, and closure that removes access without cascade-deleting retained academic rows. Real independent-human approval, appeal/restoration policy, real mail delivery and production operation remain open gates.

**Implementation / verification dates:** 19–20 October 2026. **Authority:** Q62, local synthetic data only.

This is an initial compatibility/foundation slice, not a functional LMS, a complete B01/B03/B04 delivery or a passed E01–E24/ASVS assessment. No provider was provisioned, no deployment was made and no recurring agent schedule was created.

## Implemented boundary

- Separate Next.js frontend, Nest API and worker, with PostgreSQL and local Mailpit capture in Docker Compose. The frontend forwards `/api/*` to the loopback API; it has no database credentials.
- API environment validation rejects production startup, non-loopback/non-`aegis_local` database URLs, unexpected database ports and connection-string query/fragment overrides. API/frontend ports and published database/mail ports bind to `127.0.0.1`.
- PostgreSQL-backed anonymous sessions, synchronizer CSRF tokens and exact-origin checks for state-changing requests. The local probe reports `authenticated: false`; it is not an authentication system.
- A partial Prisma schema and explicit SQL migration: people, invited accounts, action-token metadata, roles/scoped grants, sessions, audit events, transactional outbox and synthetic worker receipts. This does not implement the complete proposed academic/approval model.
- Separate bootstrap/migration/API/worker database roles. Only bootstrap is a cluster superuser; migration owns the local database/schema without cluster administration privileges. Integration tests exercise role attributes, denied runtime DDL, denied audit UPDATE/DELETE and denied worker account reads. Application mutation, audit insertion and outbox insertion share one transaction, including rollback on either audit or outbox insertion failure.
- pg-boss queue with migrations run separately, outbox enqueue in the same database transaction as dispatch marking, and duplicate-safe synthetic worker receipts. Runtime supervision recovers expired active jobs; reindexing and runtime schema migrations remain disabled. No mail/scanner delivery worker is implemented.
- Argon2, TOTP and authenticated-encryption compatibility probes. These exercise libraries only: no login, MFA enrollment, replay ledger or account-recovery workflow exists yet.
- Safe generic API errors, no-store responses and security headers. No raw request bodies or credentials are intentionally logged. This is not the complete logging/retention/incident subsystem.

## Local setup

Prerequisites: Docker Desktop running, Node `24.22.x` and pnpm `10.34.x`. Exact tool versions are in `.nvmrc` and `package.json`. If global Node/pnpm differ, wrap each command with:

```sh
npx --yes --package=node@24.22.0 --package=pnpm@10.34.7 -c 'pnpm <command>'
```

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm local:setup
pnpm local:up
pnpm db:generate
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Visit `http://127.0.0.1:3000` and run the anonymous local check. Mailpit is `http://127.0.0.1:8025`. The seed is an invited `student@example.invalid` identity without a password, not a usable login. Stop dev with Ctrl-C. `pnpm local:down` retains the persistent database volume.

`local:setup` creates ignored owner-readable `.env` and `.env.test` files, without printing secrets or overwriting existing credentials. Do not commit, attach or paste these files. `.env.example` documents names with deliberately invalid placeholders; it is not a ready-to-run secret file. Changing environment passwords does not rotate existing PostgreSQL role credentials. Do not delete the normal database volume to resolve setup issues without separately deciding to discard its synthetic records.

Fresh databases use `aegis_bootstrap` with a separate generated `BOOTSTRAP_DB_PASSWORD`; the existing `POSTGRES_PASSWORD` setting supplies only the migration role password. Setup adds the missing bootstrap setting to older ignored configurations without changing existing passwords. **Existing persistent volumes are not automatically upgraded:** an older volume can still have a superuser `aegis_migrator`. Keep it out of acceptance evidence until an authorized operator migrates it to the new role layout or explicitly chooses to discard its synthetic data and initialize a fresh volume. The tests always create a new tmpfs database and never modify the normal volume to fix this mismatch.

`pnpm dev` supervises the three processes with bounded sibling cleanup on startup failure or shutdown. Backend commands run directly, not under a watcher that would hide application failure; restart `pnpm dev` after backend source changes. Next still provides its own frontend hot reload. Its Next process receives a minimal environment with no database/password/session/key settings. Backend database connections and session queries have three-second connection/lock limits and five-second client/server query limits. API initialization actually probes PostgreSQL; a successful pool allocation alone is not readiness.

Local HTTP deliberately uses a non-`Secure` cookie; production startup is refused rather than treating this as deployable configuration. Local PostgreSQL storage is not the proposed encrypted Linux data volume. Compose uses a normal Docker bridge and loopback-published ports; production host firewall, WireGuard and network isolation are not implemented by this configuration. Docker administrators and other trusted local processes are outside the local probe's protection boundary.

## Encrypted-data guard and runtime keys

The API and worker refuse to start, and refuse to resolve a write path, unless the configured application-data root is the intended encrypted mount. `AEGIS_STORAGE_GUARD=verify` is the default: on Linux it requires `AEGIS_DATA_ROOT` to be an absolute path whose real path is itself a mount point, on `ext4`/`xfs`, backed by a device-mapper device whose UUID is `CRYPT-LUKS2-…`. The guard never creates a directory, so an absent, unmounted or mis-mounted volume cannot fall back to plaintext. Refusals carry a stable reason (`absent`, `not-a-mount-point`, `unexpected-filesystem`, `not-device-mapper`, `not-luks2`, `symlinked-root`, `not-provisioned`) and HTTP 503, and `/api/health/ready` re-checks the mount on every request rather than trusting startup.

`local:setup` therefore writes `AEGIS_STORAGE_GUARD=local-plaintext-exception` into the ignored local `.env`, and backfills it into an older configuration that predates the guard. That mode is permitted only with `APP_MODE=local` and is reported as `storage: 'unverified-local'`. The disposable test runner uses the same labelled exception through `AEGIS_DISPOSABLE_TEST_DATABASE=1`; a stray marker in any other mode does not downgrade the guard. Never present a green local suite as storage-encryption evidence.

Runtime keys (TOTP, session signing, invitation mail, backup, audit checkpoint) load from `AEGIS_KEYRING_FILE`, an owner-readable `0600` JSON file outside the repository and outside PostgreSQL, with a positive `version` and an operator key `id` per entry. The loader refuses a group/world-readable or non-regular file, duplicate IDs, a repeated purpose+version, one secret reused across purposes, and unknown fields. The highest version is active and older versions stay readable, so rotation is additive; `totp_factor.key_version`/`key_id` record which key sealed each seed. Key material is non-enumerable, so logs, JSON and `describe()` expose only purpose/version/id/fingerprint. When no keyring file is configured, the loader falls back to `TOTP_KEY`/`SESSION_SECRET`/`MAIL_KEY` from the ignored `.env`, labelled `source: 'environment'`; that fallback provides no backup or audit material and is **not** custody. Operator rotation, recovery-copy and host provisioning procedures are in `infra/host/keyring/README.md`; they have not been run against a real host or a second custodian.

Two verification commands exercise this slice:

```sh
pnpm verify:encrypted-runtime   # disposable privileged container, LUKS2 + real PostgreSQL, 13 stages
pnpm verify:key-custody         # synthetic rotation/restore fixture, 13 steps, workspace removed
```

The first builds a per-run pinned image, creates a LUKS2 loopback **file** in the container's own tmpfs, writes a real PostgreSQL 18 data directory to it through the shipped guard, then asserts exact refusals for locked, absent, plain-ext4-loop, tmpfs and wrong-passphrase cases plus a successful manual re-unlock, and removes the container and image even on failure. It never binds a host path or device and never runs a destructive command against a developer disk. Rehearsal logs land in ignored `.local/` files and contain only fixed sanitized stage names/verdicts.

## Verification commands and observed results

Run from the root with the pinned toolchain. Integration checks require a local Docker daemon; browser checks also require `pnpm exec playwright install chromium` once. Neither test command needs the normal development database, and direct Playwright invocation without the disposable runner is rejected. Do not run integration and browser suites concurrently: they deliberately share one exclusive disposable fixture on port `55433` and a `.local/foundation-test.lock` directory.

| Command                   | Observed result                         | Boundary                                                                                                                                                                                                                                       |
| ------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`          | Passed                                  | API, worker and frontend types; not runtime security proof                                                                                                                                                                                     |
| `pnpm test`               | 24 tests passed                         | Environment allow/reject cases, mixed-target/malformed URL denial, disposable-runner override denial and initialization cleanup                                                                                                                |
| `pnpm test:local-scripts` | 7 tests passed                          | Credential-free frontend environment, remote Docker denial, hung-child deadlines, interruption, repeated-signal shutdown, partial-startup sibling cleanup and failed-fixture cleanup                                                           |
| `pnpm test:integration`   | 8 tests plus queue/outage probe passed  | Real disposable PostgreSQL; session/CSRF, audit/outbox rollback, SQL constraints/privileges, queue rollback/idempotency, abandoned-job recovery, blocked dispatch, paused-database API/session/worker deadlines and failed API startup cleanup |
| `pnpm check:crypto`       | Passed                                  | Valid/wrong Argon2 password, valid/expired TOTP and AES-GCM identity-associated-data tamper denial; no replay-prevention claim                                                                                                                 |
| `pnpm build`              | Passed                                  | API compilation and optimized Next build; no production deployment                                                                                                                                                                             |
| `pnpm test:e2e`           | 2 Chromium tests passed                 | Page probe and independent-browser session/token isolation through Next forwarding                                                                                                                                                             |
| `pnpm check:waf`          | 11 cases passed with known restrictions | Standalone synthetic responder, not the application path                                                                                                                                                                                       |
| `pnpm audit --json`       | 0 critical/high; 1 moderate advisory    | Registry snapshot only, not complete security verification                                                                                                                                                                                     |

The foundation rows above are the historical 19–20 October observations for that slice and are not rewritten. The encrypted-runtime slice is recorded in [its evidence](security/encrypted-runtime-evidence.md) (188 unit, 108 integration, 9 browser, 11 local-script at that time). After those slices were merged, the whole-tree counts were 196 unit, 123 integration and 10 browser tests, recorded in [the organization, catalog and offering evidence](security/organization-catalog-evidence.md). After the assisted-recovery and announcement slices were merged, the current whole-tree counts are 216 unit, 147 integration, 12 browser, 16 web and 11 local-script tests, recorded in [the announcement evidence](security/announcements-evidence.md).

Both test runners accept only `127.0.0.1:55433/aegis_local`, test mode and a disposable marker. They resolve and pin a local Unix-socket Docker endpoint, refuse an existing test container, acquire the exclusive fixture lock, start a fresh tmpfs database, apply migrations twice, seed an invited synthetic account, and remove only the test container in cleanup. Each subprocess and cleanup command has a deadline and process-group termination; interruption follows the same cleanup path. Playwright gracefully shuts down the supervised servers. Test-mode backend validation independently checks all three connection targets, including direct API/queue-test invocation. The outage probe pauses only the label-verified `postgres-test` container and never pauses the normal database on port `55432`. Never point these runners at external or real-user data. After an uncatchable termination, inspect for an active runner/container before manually removing a stale lock or fixture; do not blindly delete them. Full test output is terminal evidence; ignored `.local` artifacts are ephemeral observations, not a tamper-evident evidence archive.

Issue #4's sanitized execution record is in [the local skeleton evidence](security/local-skeleton-evidence.md). B01/B03/B04 and E03/E06/E12/E18/E21/E24 remain partial mapping references, not wholesale passed requirements.

### Foundation review and regression response

A read-only review identified four medium-severity local-foundation defects: driver query parameters could override the validated loopback target; disabled supervision left abandoned jobs active; initialization failures could leak pools/timers; and dispatch shutdown could wait indefinitely. The implementation now rejects connection-string overrides (including in the disposable test runner), enables expiry supervision without reindex/schema privileges, cleans up initialization/listen failures, bounds database operations and dispatch draining, and installs a 15-second final process shutdown deadline. Regression coverage includes mocked start/work/app-factory failures, subprocess checks that reject unsafe test targets before Docker, a manually abandoned expired job recovered after worker restart, and shutdown while another transaction holds an exclusive outbox lock. The blocked-dispatch probe intentionally emits one safe `outbox.dispatch.failed` event.

A recheck flagged the separate pg-boss pool's client-side timeout requirement: server timeouts alone cannot respond while PostgreSQL is paused. Both worker pools now receive the client-side query timeout as well as connection/server timeouts. A real disposable-container outage probe verified that an established queue query rejects and direct worker close finishes before PostgreSQL is unpaused. These targeted regressions do not represent full network-fault or recovery qualification.

The final targeted read-only recheck on 20 October found no residual concrete lifecycle defect within these findings. It inspected source and the sanitized outage log; it did not independently rerun the Docker integration tests. Dispatch may span several individually bounded operations, so a single-query timeout is not represented as an overall dispatch deadline. This closes the stated local findings, not a full security assessment.

### Dependencies

Pinned local versions include Nest `12.1.3`, Next `16.4.2`, React `19.3.1`, Prisma `7.10.1`, PostgreSQL `18.6` image, pg-boss `12.38.0` and TypeScript `5.9.3`. The lockfile and Compose/Dockerfile digests are the source of truth. Nest's ESM packaging requires Jest's Node VM-module flag here; pg-boss's OpenTelemetry peer is installed explicitly. The package minimum-release-age policy remains enabled. These results establish observed local compatibility, not future maintenance guarantees.

The audit reports `GHSA-hp3w-g68c-fv3c` / `CVE-2026-97058`, a moderate `sprintf-js` denial-of-service advisory through Jest's Istanbul/config dependencies. The snapshot reports no patched version. It remains open; do not feed attacker-controlled test configurations or format strings into test tooling. No production exposure conclusion follows solely from dependency classification. Recheck before release and after dependency changes. No broad audit suppression or speculative override was added.

## WAF compatibility spike

Build the pinned custom image, then run the checks:

```sh
docker buildx build --load --tag aegis-waf-spike:local infra/spikes/waf
pnpm check:waf
```

The runtime is non-root/read-only with capabilities dropped, temporary buffering in constrained tmpfs and a random loopback-published port. It is removed after the probe. Caddy `2.11.7`, Coraza connector `2.6.2`, Coraza `3.8.1` and external CRS `4.30.0` were exercised. The synthetic PDF bodies are not parser-validated/scanner-approved documents.

Baseline, JSON and multipart inputs pass; SQL/XSS payloads are rejected; browser-style 20 MiB multipart passes; oversized input receives 413; malformed multipart receives 400. Explicit `Expect: 100-continue` receives 403 under the ruleset and remains a documented client-compatibility restriction; no rule bypass was added. Completed probes left no `crz*` temporary files.

The initial download check stopped on a checksum mismatch between archive URL forms. A separate download from the exact pinned codeload URL matched the new checksum, and extracted files matched the earlier research archive byte-for-byte. The script now pins that URL and checksum; mismatches still fail closed. Downloads are cached under ignored `.local/waf-spike`, with results in `result.json`.

This does not prove HTTPS, application/WAF integration, real PDF scanning, production false-positive tuning or audit-log integration. The earlier delegated WAF research ended with an authentication error; recovered shell results are observations, not independent approval.

## Outstanding gates and next slice

Issue #8 adds a local synthetic permission seam: `/permissions` renders only Nest-authorized rows, and `/api/permission-probe/resources` checks current grants, scope, account/MFA and relationships for lists, individual resources, downloads and a versioned draft mutation. See [permission evidence](security/permission-evidence.md) for exact boundaries and reproduction. No grants or academic resources are created by the normal seed. Issue #9 adds [one-time signed bootstrap and independent privilege governance](security/privilege-governance.md), with `/privileges` browser request/review/status flows, current family/action/scope delegation checks, linked-person conflicts and atomic audit. Synthetic fixtures do not clear the independent-human gate. These tables remain representative policy fixtures, not the academic domain; later domain tickets must extend the resource-chain matrix rather than trust a title or copy policy into Next/worker code.

Issue #11 adds the first academic vertical: `/catalog` administers the university/faculty/department hierarchy, catalog courses, academic terms and term-specific offerings through Nest. Organization and offering identities mirror `permission_organization`/`permission_offering` so an existing grant points at an immutable identity; the authorization predicate checks an exact university-wide, org-unit or offering scope and never walks the movable hierarchy to infer mutation authority, so a move that would broaden a grant is refused. Offering lifecycle `DRAFT → OPEN → CLOSED → ARCHIVED` and term lifecycle `PLANNED → ACTIVE → CLOSED` are enforced in the policy module and again by database guards; archived offerings are read-only. Terms store `timestamptz` instants with an immutable IANA zone used for rendering, and every mutation is CSRF/origin checked, strictly validated, and audited in the same transaction. See [organization, catalog and offering evidence](security/organization-catalog-evidence.md) for the exact boundaries; enrollment, teaching assignment, materials, assessment and reporting are not part of this slice.

Issue #15 adds scoped, in-app, plain-text announcements at `/announcements`. An announcement belongs to one offering projection, so there is no cross-offering broadcast. Reading reuses the reviewed `learning.read` action (P16 covers materials and announcements together) **plus** a live `permission_relationship` row of the kind the role requires, rather than a newly invented read action. Authoring needs both an `announcement.*` grant in an exact scope and a live teaching or content duty in that same offering, so a grant that outlives the duty authorizes nothing. Lifecycle is `DRAFT → PUBLISHED → RETIRED` with `RETIRED` terminal; there is no delete path, the database guard refuses `DELETE`, and published text is immutable so a correction is a new announcement. Archived offerings accept no new announcement and no publication but still allow retirement, which withdraws text without erasing the row or its audit trail. Text is stored as bounded plain text (200/4,000) and rendered only as React text children, so a hostile `<img onerror>`/`<script>` payload is displayed literally. Pagination is keyset with an opaque scope-free cursor that is rejected rather than repaired when non-canonical. Every mutation is CSRF/origin checked, strictly Zod validated and audited in the same transaction. There is no email or notification delivery — that is #22. See [announcement evidence](security/announcements-evidence.md).

- Finish B00's action/scope and exact ASVS applicability/evidence mapping before treating the assessed baseline as frozen.
- Finish B01 on a disposable Linux VM: real LUKS unlock, absent-mount fail-closed startup, reboot and recovery. No host disks were modified; macOS Docker results do not prove Linux host encryption. #25 delivers the fail-closed guard, the versioned key registry and a kernel-level LUKS2 rehearsal inside a disposable privileged container, but a real host reboot, the `infra/host/*` systemd mount unit, host-root resistance and an off-host restore are still unexecuted.
- Complete scanner compatibility and the full edge/application path. ClamAV is not integrated or claimed working.
- Complete remaining B03/B04 criteria, including migrations/recovery handling and durable operational evidence. The current audit/outbox schema is partial, not the final evidence-retention system.
- Then implement identity/session lifecycle and authorization according to the backlog, including invited activation, password/MFA/recovery, revocation, absolute session lifetime, scoped permission enforcement and negative/race tests. Academic functionality follows its dependencies.
- The catalog slice deliberately stops at catalog identity: no enrollment, teaching assignment, materials, assessment or reporting exists yet, archived-offering amendments have no path, hierarchy/course moves are refused rather than reconciled, and listing is bounded at 200 rows without a cursor. Treating terms as university reference data and refusing to inherit department authority across a move is an engineering reading of the permission map, not a governance decision; see [organization, catalog and offering evidence](security/organization-catalog-evidence.md).
- The announcement slice is the in-app reader surface only: no email, push or notification delivery (#22), no attachments or rich text, no edit-after-publication and no delete. Draft visibility is author-scoped rather than editor-scoped, so any actor with the announcement actions and a live duty in the offering can see that offering's drafts. The offering picker is capped at 50 and the author list at 25 per page. Binding read access to `learning.read` plus a live relationship row is an engineering reading of P16; see [announcement evidence](security/announcements-evidence.md).
- TLS, encrypted storage/key custody, backups/restores, CI/release scans, host/network hardening, capacity/RPO/RTO and incident drills remain unverified. Legal/operator details, reviewed bilingual notice, independent-person arrangements and provider/region/cost decisions remain gates before their corresponding real operations.

Formatting scripts cover implementation files/configuration, this guide and the README. Existing design documents remain separately maintained prose; formatting is not a security gate or a replacement for their substantive review.
