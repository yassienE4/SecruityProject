# Integrated security assessment: evidence

**Ticket:** GitHub #31, Aegis 30/34. **Traceability:** B25; the E-checkpoints in the ticket are mapping
references, not passed checkpoints. **Date:** 1 December 2026. **Reviewer:** none independent; the
implementation agent ran everything below. **Revision tested:** base `fcf2c8dfeb34` plus this ticket's
uncommitted changes, which are committed as the commit that adds this file. The diff at the time of each
run is recorded in `.local/issue-31-final-tree.log`. The integration and format runs were repeated after
two test-only isolation fixes (below). The other suites ran before those fixes and did not include those
two test files. **Data:** synthetic only.

Findings, severities and fixes are in [assessment-findings.md](assessment-findings.md).

## Test suites

| Check | Result | Artifact |
| --- | --- | --- |
| `pnpm typecheck` | Passed | `.local/issue-31-final-typecheck.log` |
| `pnpm test` | 445 unit tests in 32 suites passed | `.local/issue-31-final-unit.log` |
| `pnpm test:web` | 27 passed | `.local/issue-31-final-web.log` |
| `pnpm test:local-scripts` | 62 passed, including 9 new `check-evidence.test.mjs` cases | `.local/issue-31-final-local-scripts.log` |
| `pnpm test:acceptance`, `pnpm check:crypto` | 19 passed; crypto check passed | `.local/issue-31-final-acceptance.log`, `.local/issue-31-final-crypto.log` |
| `pnpm test:integration`, real PostgreSQL | 377 passed in 23 suites, plus the 8-test demo-seed run. New: 3 AUTH-01 cases in `mfa.spec.ts`, 1 AUTH-02 case in `amendments.spec.ts`, 1 bucket-expiry case in `privacy.spec.ts` | `.local/issue-31-final-integration.log` |
| `pnpm test:e2e`, Chromium through the edge | 28 passed | `.local/issue-31-final-e2e.log`, `.local/issue-31-final-edge-build.log` |
| `pnpm build`, `pnpm format:check` | Both passed | `.local/issue-31-final-build.log`, `.local/issue-31-final-format.log` |

Red runs before each fix: `.local/issue-31-mfa-red.log` (3 failed with 403),
`.local/issue-31-amendments-red.log` (stale approval returned 201) and `.local/issue-31-privacy-red.log`.

**Two order-dependent test failures surfaced and were fixed as test isolation, not product changes.**
The new tests changed Jest's suite order. That exposed two assertions that depended on rows other
suites leave in the shared database:

- `recovery.spec.ts` "holds privileged recovery when no independent authority exists" assumed no live
  university-wide `recovery.approve` grant anywhere. It now suspends any such grant for the recording and
  restores exactly those rows. It passed alone before and after the change.
- `restore.spec.ts` "accepts a file that matches its restored receipt exactly" compared `ok` against
  `missing` only, while `ok` also requires zero orphaned memberships, which the suite neither creates nor
  asserts on. The expectation now states that conjunct.

The first full run with both failures is not kept as a separate artifact: the reruns overwrote
`issue-31-final-integration.log`. This note is the record.

## Scanners

| Tool | Scope | Result | Artifact |
| --- | --- | --- | --- |
| `pnpm audit --audit-level high` | Lockfile | Exit 0: 8 moderate, all dev or test tooling (F31-10) | `.local/issue-31-pnpm-audit.log`, `.local/issue-31-pnpm-audit-detail.log` |
| Gitleaks (CI image digest), `git` mode | Every local ref, 281 commits | 21 hits. All are in two unpushed commits carrying the Shannon record and in three local T3 checkpoint refs (F31-07), or are reviewed fixtures | `.local/issue-31-gitleaks-history.log` |
| Gitleaks, `dir` mode | `docs/security/pentest` before the last redaction | 6 hits: one refused probe credential, since redacted, and placeholder values | `.local/issue-31-gitleaks-pentest.log` |
| Semgrep (CI image and rule packs) | `apps infra scripts`, git-tracked files | 0 at ERROR, 0 at WARNING; 44 rules on 262 files | `.local/issue-31-semgrep-error.log`, `.local/issue-31-semgrep-warning.json` |
| Trivy (CI image digest, HIGH/CRITICAL, fixed only) | api, web, tools and edge images at the tagged revision | `demo-4` (`504cbe5`, run 46856144905): 17 HIGH in pnpm's bundled tar, so the release was refused (F31-12). `demo-5` (`8f1e53a`, run 46860502367): 0 on all four images, then deployed | GitHub Actions runs 46856144905 and 46860502367 |

The scanners ran on the working tree at `.local/issue-31-scan-stamp`, recorded in
`.local/issue-31-scan-tree.log`. Semgrep scans git-tracked files only, so the new uncommitted files were
not in that run. CI scans them on push.

## Dynamic testing against the demo

Target `https://aegis.194-163-179-150.sslip.io`. The demo runs the **previous** release, not this
ticket's fixes. ZAP image `ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1…` (2.17.1).

| Run | Preconditions | Result | Artifact |
| --- | --- | --- | --- |
| ZAP baseline, 19:00Z | Unauthenticated; spider 5 min; passive rules only | 0 FAIL, 10 WARN, 61 PASS. Warnings dispositioned in F31-08, F31-09 and F31-11 | `.local/zap-baseline-20261201T190020Z` |
| ZAP authenticated full scan, 19:45–20:13Z | One synthetic **student** session (password + TOTP, via a script outside the repo), injected by replacer rules; 40 seeded pages and API reads; spider, AJAX spider (370 URLs); active scan 24 min 40 s with 2 threads. Excluded so the session survived and no account was changed: sign-in, factor, logout, account lifecycle, activation, invitations, credential reset, recovery completion and the retention run | 2 Medium (CSP `style-src 'unsafe-inline'` F31-08; anti-CSRF token heuristic F31-11), informational only otherwise. No injection, XSS, path traversal or server error alert. The session was still authenticated after the scan and was then signed out | `.local/issue-31-zap-full-20261201T194532Z` (reports, plan and console with session values redacted) |
| Shannon, 28 November 2026 | Authenticated, exploitation enabled | 2 confirmed (F31-01, F31-02), the rest blocked | [pentest/shannon-2026-11-28](pentest/shannon-2026-11-28/README.md) |

Limits of the dynamic runs: one student role was scanned, so ZAP gives **no IDOR coverage of staff or approver paths**; those were exercised only by Shannon and the integration suite.
The WAF sits in front of everything, so a quiet active scan partly measures the WAF. The authentication
endpoints were excluded from ZAP's active scan and tested by Shannon and the integration suite instead.

## Evidence-record guard

`pnpm check:evidence` (`scripts/check-evidence.mjs`, run in the CI `unit` job) fails when a
`docs/security/*-evidence.md` file cites a `.local/...` artifact that is neither recorded in
[evidence-artifacts.sha256](evidence-artifacts.sha256) nor declared lost with a recorded recapture. Where
the file is present, its digest must still match.

- 73 cited logs missing from this checkout were restored byte-for-byte from the run archive
  (`aegis-orchestration/artifacts/local-logs`) and recorded. The digests prove the bytes on 1 December
  2026, not at slice time.
- The 21 logs listed in [evidence-artifact-gaps.md](evidence-artifact-gaps.md) exist nowhere. Each is
  declared `LOST` in the manifest, and its row now says it was not retained and names the later recapture
  from this ticket's suite run. A recapture is a fresh run at a later revision; it is **not** the
  slice-time artifact and does not reproduce the slice-time counts.
- CI has no `.local/`, so in CI the guard checks the record: every citation is recorded or declared lost.
  It cannot see whether a file exists there. On an operator's checkout, `pnpm check:evidence:local`
  (`--strict`) also fails when a recorded file is absent. It passed on 1 December 2026.
- The guard checks that each record resolves, not that a log proves its claim.

## Races, invalid writes and forced audit failures (criterion 3)

These are existing integration tests (`apps/api/test/integration/`), run against real PostgreSQL in every
full gate. The latest local run is `.local/issue-31-gate2-integration.log`. Each line names the spec and the test.

| Area | Race or concurrency | Invalid relational write | Forced audit failure |
| --- | --- | --- | --- |
| Invitation / activation | `invitation`: exactly one concurrent token consumption | `invitation`: deduplicates concurrent invitations | `invitation`: activation rolled back, clean retry |
| MFA | `mfa`: at most one concurrent TOTP verification; recovery codes consumed atomically | `mfa`: ciphertext copied from another identity fails closed | `mfa`: enrollment, challenge, factor and logout rolled back |
| Recovery / approval | `recovery`: at most one recovery under concurrent token use; `privileges`: concurrent decisions give one grant | `privileges`: immutable payload against direct relational writes | `recovery`, `privileges`: every mutation rolled back |
| Receipt / scan / deadline / extension | `submissions`: concurrent submissions serialized; extension serialized against an in-flight submission | `submissions`: wrong-student/offering/author bindings refused at SQL | `submissions`, `private-files`: receipt, attempt, audit and outbox rolled back together |
| Draft / max score / publication | `grade-drafts`, `publications`: one binding or revision wins, the loser sees 409; serialized against a max-score change | `grade-drafts`, `publications`: wrong bindings and invalid published rows refused at SQL | `grade-drafts`, `publications`: rolled back, student visibility unchanged |
| Amendment | `amendments`: one of two simultaneous incompatible decisions wins | `amendments`: every invalid amendment and revision refused at SQL | `amendments`: decision rolled back |
| Foundation | `permissions`: revocation committed during a blocked mutation is observed | `foundation`: scope shape and validity constraints | `foundation`: mutation rolled back when audit or outbox fails |

## Accessibility and Arabic notices (criterion 4)

A live pass on `demo-5` (2 December 2026, `.local/issue-31-a11y-live.json`), run with axe-core 4.10.3
(WCAG tags `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`) and Chromium.

**Results:**
- Signing in as a synthetic student by keyboard alone (Tab to the email field, type, Tab, type, Enter, then
  the authenticator code and Enter) reached "You are signed in".
- 11 pages had **0 axe violations** and **0 unlabelled controls**: sign-in, MFA, home, announcements,
  materials, assignments, submissions, results, privacy, notifications and recovery.
- Every Arabic notice is `lang="ar" dir="rtl"`, renders right to left, and sits beside English text.

**Gaps found:**
- **Sign-out:** it was present only on `/mfa` (F31-16), now fixed with a browser test.
- **Error-state probe:** the probe's selector matched an empty live region, so the run records no error
  text. The browser edge test separately asserts that a refused sign-in shows a focused `role="alert"`.

**Limits:** automated checking finds roughly a third of accessibility issues. No screen-reader or manual
WCAG audit was done. Only one student's pages were covered, not staff pages.

## Live transport and host checks (criterion 4)

The `demo-5` probe is in `.local/issue-31-live-transport.log`.

**As expected:**
- TLS 1.2 and 1.3 negotiate with AEAD suites. The certificate is a publicly trusted Let's Encrypt
  certificate for the exact host, valid to 23 February 2027.
- HSTS is set to one year.
- Headers: `nosniff`, `X-Frame-Options: DENY`, `no-referrer`, the nonce CSP, `private, no-store`, and no
  `Server` banner.
- Methods and paths: TRACE gets `403`, OPTIONS `405`, and `/.git/config` `403`.
- An unknown SNI gets a TLS alert, and a 70 KB header is dropped.

**Findings:**
- An API POST over HTTP got `308` (F31-13).
- Cross-Origin-Opener-Policy was absent (F31-14).

**Not tested:**
- My local OpenSSL build cannot offer TLS 1.0 or 1.1, so their refusal is not shown.
- Database privileges, restore and retention were not re-run on the host in #31. Their evidence is in
  [privilege-evidence.md](privilege-evidence.md), [restore-evidence.md](restore-evidence.md) and
  [privacy-retention-evidence.md](privacy-retention-evidence.md), at earlier revisions. On the integration
  stack, `foundation` and `audit-export` re-test the database-role limits.

## Second pass (2 December 2026)

The second pass adds the edge fixes (F31-13, F31-14), the sign-out bar (F31-16) and the ASVS traceability
guard. The full local gate ran on base `6293cee` with those changes uncommitted
(`.local/issue-31-gate2-tree.log`); they are committed as the commit that adds this section.

| Check | Result | Artifact |
| --- | --- | --- |
| typecheck, build, format | Passed | `.local/issue-31-gate2-typecheck.log`, `.local/issue-31-gate2-build.log`, `.local/issue-31-gate2-format.log` |
| Unit / web / local scripts / acceptance | 445 / 27 / 68 / 19 passed | `.local/issue-31-gate2-unit.log`, `.local/issue-31-gate2-web.log`, `.local/issue-31-gate2-local-scripts.log`, `.local/issue-31-gate2-acceptance.log` |
| `check:acceptance`, `check:evidence`, `check:asvs-traceability` | Passed | `.local/issue-31-gate2-checks.log` |
| Integration, real PostgreSQL | 377 passed, plus the 8-test demo-seed run | `.local/issue-31-gate2-integration.log` |
| Browser through the edge | 29 passed, including `sign-out.spec.ts` and the COOP assertion | `.local/issue-31-gate2-e2e.log` |

`sign-out.spec.ts` failed before the account bar existed (`.local/issue-31-signout-red.log`) and passes with
it (`.local/issue-31-signout-green.log`). The first full browser run of this pass failed one assertion:
COOP set only by the edge did not reach proxied Next documents. Setting the header in Next fixed it. The
browser log above is the rerun.

## After release (2 December 2026)

`demo-5` (`8f1e53a0a0b8`) is deployed by CI run 46860502367: unit, integration, browser and scan jobs
passed, then Trivy passed on all four images. Live F31-01 retest from one source: 31 refused wrong
passwords for random addresses, then a correct sign-in admitted after 2.35 s and a successful factor.
Before the fix, that sign-in got `403`. Artifact: `.local/issue-31-live-retest-auth01.log`.

## Release `demo-7` (2 December 2026)

**Releases:**
- **`demo-6`** (`c418100`, run 46880837462) was refused by CI. One integration test failed when a TOTP code
  generated for the previous 30-second step crossed a step boundary before the server checked it. The fix
  (`ee0ed85`) makes the test wait out the boundary with the shared helper. It was a test timing flaw, not a
  product defect.
- **`demo-7`** (`ee0ed85a9870`, run 46882784220): all jobs passed, Trivy passed on all four images, and it
  deployed.

**Live checks on `demo-7`:**
- **Transport** (`.local/issue-31-live-transport-demo7.log`): Cross-Origin-Opener-Policy `same-origin` on
  documents, API responses and the edge's own `400`. Over plain HTTP, `/api/*` gets `400` for GET and POST,
  while `/` and `/apiary` still get `308`.
- **Sign-out in a real browser** (`.local/issue-31-live-signout.log`): no control when anonymous. After a
  synthetic student signs in, the account bar's Sign out is visible on `/`, `/announcements`, `/materials`,
  `/privacy` and `/results`. Pressing Enter on it from `/materials` lands on `/sign-in`, and the session is
  anonymous.
- **Upload abuse through the edge** (`.local/issue-31-live-upload-probe.log`), against the assignment
  submission route as a synthetic student:

  | Request | Result |
  | --- | --- |
  | Valid PDF (control) | `201`, a real attempt |
  | PNG bytes named `.pdf` | `400` |
  | Traversal display name | `403` (WAF) |
  | Wrong file field | `400` |
  | Missing CSRF token | `403` |
  | 22 MiB body | `413` |

  An earlier probe against `/api/private-files` showed that a student is offered no upload target there:
  even the valid control got `403`.

**Authenticated ZAP as an instructor** (13:08–13:28Z, `.local/issue-31-zap-staff-20261202T130851Z`):
- **Setup:** one synthetic instructor session, injected by replacer rules. 35 seeded staff pages and read
  APIs: marking, managed materials, assignments and announcements, grades, amendments, reports,
  memberships and private files. Then the traditional spider (99 URLs) and an active scan of 19 minutes.
  The AJAX spider was deliberately not run, so nothing was clicked, published or retired on the demo.
- **Authorization was real:** after the scan, 19 of the 23 seeded staff API reads returned `200`.
  Catalog and privileges returned `403`, which is correct for an instructor, and one report read needs
  more parameters (`400`).
- **Result:** the same two Medium heuristics as the student scan (F31-08 CSP, F31-11 anti-CSRF form
  heuristic), plus informational items. No injection, XSS, traversal, IDOR or server-error alert. The
  session was still authenticated afterwards and was then signed out.
- **Limit:** POST-only staff mutations were reached only through seeded GETs and links. Their abuse cases
  are the integration suite's.

**Read-only host checks** (`.local/issue-31-live-host-checks.log`), through `aegis compose exec` as the
bootstrap role:

| Check | Result |
| --- | --- |
| Runtime roles `aegis_api`, `aegis_worker`, `aegis_migrator` | Not superuser, no CREATEROLE, no BYPASSRLS |
| CREATE on `public` for api and worker | Denied |
| DELETE or UPDATE on `audit_event` for api and worker | Denied |
| Worker SELECT on `user_account` and `totp_factor` | Denied |
| `202612010002_identity_attempt_expiry` | Applied; EXECUTE granted to the worker, not to PUBLIC |
| Hourly retention sweep | Ran at 10:54, 11:54 and 12:54Z (334, 98 and 9 rows reclaimed). The `demo-7` worker restarted at 13:03:39Z and sweeps at start and then hourly. The 11 buckets that expired at 13:20–13:23Z were reclaimed by the 14:03Z sweep (`identityAttempts: 11`), leaving none (F31-04, live) |
| Publicly listening ports | 22, 80 and 443 only (8025 is on a private bridge address) |

Restore was not re-run: the clean-host drill is recorded as not run by the owner's decision (#30, #54).

## Not claimed

No ASVS requirement is marked verified; see [asvs-traceability.md](asvs-traceability.md) for what is evidenced. F31-02 was not retested live; that needs a pending amendment and a stale reviewer. Database privilege and retention were checked read-only on the host; restore was not re-run. No real-user, provider, legal or independent human review is implied.
