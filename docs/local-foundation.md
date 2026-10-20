# Local foundation — implementation and verification record

**Implementation / verification dates:** 19–20 October 2026. **Authority:** Q62, local synthetic data only.

This is an initial compatibility/foundation slice, not a functional LMS, a complete B01/B03/B04 delivery or a passed E01–E24/ASVS assessment. No provider was provisioned, no deployment was made and no recurring agent schedule was created.

## Implemented boundary

- Separate Next.js frontend, Nest API and worker, with PostgreSQL and local Mailpit capture in Docker Compose. The frontend forwards `/api/*` to the loopback API; it has no database credentials.
- API environment validation rejects production startup, non-loopback/non-`aegis_local` database URLs, unexpected database ports and connection-string query/fragment overrides. API/frontend ports and published database/mail ports bind to `127.0.0.1`.
- PostgreSQL-backed anonymous sessions, synchronizer CSRF tokens and exact-origin checks for state-changing requests. The local probe reports `authenticated: false`; it is not an authentication system.
- A partial Prisma schema and explicit SQL migration: people, invited accounts, action-token metadata, roles/scoped grants, sessions, audit events, transactional outbox and synthetic worker receipts. This does not implement the complete proposed academic/approval model.
- Separate migration/API/worker database roles. Integration tests exercise denied runtime DDL, denied audit UPDATE/DELETE and denied worker account reads. Application mutation, audit insertion and outbox insertion share one transaction.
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

Local HTTP deliberately uses a non-`Secure` cookie; production startup is refused rather than treating this as deployable configuration. Local PostgreSQL storage is not the proposed encrypted Linux data volume. Compose uses a normal Docker bridge and loopback-published ports; production host firewall, WireGuard and network isolation are not implemented by this configuration. Docker administrators and other trusted local processes are outside the local probe's protection boundary.

## Verification commands and observed results

Run from the root with the pinned toolchain. Integration checks require Docker; browser checks require `pnpm exec playwright install chromium` once and the normal local database already migrated.

| Command                 | Observed result                         | Boundary                                                                                                                                                                                           |
| ----------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`        | Passed                                  | API, worker and frontend types; not runtime security proof                                                                                                                                         |
| `pnpm test`             | 18 tests passed                         | Environment allow/reject cases, disposable-runner override denial and initialization cleanup                                                                                                       |
| `pnpm test:integration` | 6 tests plus queue probe passed         | Real disposable PostgreSQL; session/CSRF, transactional audit rollback, SQL constraints/privileges, queue rollback/idempotency, abandoned-active-job recovery and shutdown during blocked dispatch |
| `pnpm check:crypto`     | Passed                                  | Valid/wrong Argon2 password, valid/expired TOTP and AES-GCM identity-associated-data tamper denial; no replay-prevention claim                                                                     |
| `pnpm build`            | Passed                                  | API compilation and optimized Next build; no production deployment                                                                                                                                 |
| `pnpm test:e2e`         | 2 Chromium tests passed                 | Page probe and independent-browser session/token isolation through Next forwarding                                                                                                                 |
| `pnpm check:waf`        | 11 cases passed with known restrictions | Standalone synthetic responder, not the application path                                                                                                                                           |
| `pnpm audit --json`     | 0 critical/high; 1 moderate advisory    | Registry snapshot only, not complete security verification                                                                                                                                         |

The integration runner accepts only `127.0.0.1:55433/aegis_local` and a disposable marker, starts a dedicated tmpfs database, migrates it and removes only that test container in cleanup. Its outage probe temporarily pauses only the label-verified `postgres-test` container, unpauses it in cleanup and never pauses the normal database on port `55432`. The runner also attempts to unpause the fixture before removing it if a child check fails. Never point this runner at external or real-user data. Full test output is terminal evidence; ignored `.local` artifacts are ephemeral observations, not a tamper-evident evidence archive.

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

- Finish B00's action/scope and exact ASVS applicability/evidence mapping before treating the assessed baseline as frozen.
- Finish B01 on a disposable Linux VM: real LUKS unlock, absent-mount fail-closed startup, reboot and recovery. No host disks were modified; macOS Docker results do not prove Linux host encryption.
- Complete scanner compatibility and the full edge/application path. ClamAV is not integrated or claimed working.
- Complete remaining B03/B04 criteria, including migrations/recovery handling and durable operational evidence. The current audit/outbox schema is partial, not the final evidence-retention system.
- Then implement identity/session lifecycle and authorization according to the backlog, including invited activation, password/MFA/recovery, revocation, absolute session lifetime, scoped permission enforcement and negative/race tests. Academic functionality follows its dependencies.
- TLS, encrypted storage/key custody, backups/restores, CI/release scans, host/network hardening, capacity/RPO/RTO and incident drills remain unverified. Legal/operator details, reviewed bilingual notice, independent-person arrangements and provider/region/cost decisions remain gates before their corresponding real operations.

Formatting scripts cover implementation files/configuration, this guide and the README. Existing design documents remain separately maintained prose; formatting is not a security gate or a replacement for their substantive review.
