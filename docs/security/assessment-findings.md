# Integrated security assessment: findings

**Ticket:** GitHub #31, Aegis 30/34 (brief criterion: Security Testing). **Date:** 1 December 2026.
**Reviewer:** none independent; the implementation agent reviewed the code and ran the tools. **Data:**
synthetic only. **Target:** source at the revision named in
[assessment-evidence.md](assessment-evidence.md), and the Contabo demo at
`https://aegis.194-163-179-150.sslip.io` (external scanning authorized by the owner on 1 November 2026;
the ZAP runs below were confirmed again by the owner on 1 December 2026).

This is a findings table, not a certification. A clean scanner run is not evidence that a control works,
and no ASVS requirement is marked verified here. The selected requirement IDs are the ones each finding
bears on, from [asvs-5.0.0.csv](asvs-5.0.0.csv).

## Inputs

| Input | What it covered | Record |
| --- | --- | --- |
| Shannon v3.6.1 autonomous pentest, 28 November 2026 | Authenticated, exploitation enabled: injection, XSS, authentication, authorization, SSRF | [pentest/shannon-2026-11-28](pentest/shannon-2026-11-28/README.md) |
| OWASP ZAP 2.17.1 baseline (passive) | Unauthenticated spider of the demo | [assessment-evidence.md](assessment-evidence.md) |
| OWASP ZAP 2.17.1 authenticated full scan | Synthetic student session, spider, AJAX spider, active scan | [assessment-evidence.md](assessment-evidence.md) |
| Semgrep, Gitleaks, `pnpm audit` | Source, history, dependencies; the CI-pinned images and rule packs | [assessment-evidence.md](assessment-evidence.md) |
| Trivy | Release images | CI `images` job: `demo-4` refused (F31-12), `demo-5` passed and deployed |
| Manual review | Authentication throttles, session freshness, raw SQL, outbound requests, upload validation, headers, report export encoding, the Shannon artifacts | This document |

## Findings

Severity bands are Low, Medium, High and Critical. "Retest" names the test that now fails on the old
behaviour and passes on the fix. A live retest against the demo needs a deploy of this revision, which
this pass did not do.

| ID | Finding | Location | Severity | ASVS / Top 10 | Fix | Retest |
| --- | --- | --- | --- | --- | --- | --- |
| F31-01 | **Per-source login lockout** (Shannon AUTH-01). The per-source bucket was a hard refusal taken before the password was checked. 30 cheap failures from one address refused every user behind it for 15 minutes, repeatably, on password, factor, enrollment and activation. | `apps/api/src/mfa.service.ts`, `apps/api/src/invitation.service.ts` | Medium | v5.0.0-6.1.1, v5.0.0-6.3.1; A07:2025 | The source buckets now slow (1 s, audited `*.throttled` / `delayed`) and never refuse. A new hard limit of 30 per source **and** account caps online guessing from one place. The per-account factor limit and mandatory MFA stay hard. The invitation operator credential keeps its hard per-source limit: it guards a staff credential, not end-user sign-in. | `mfa.spec.ts`: an exhausted source still admits a correct password and factor, and a valid activation and enrollment; 30 failures for one source and account refuse that pair only. Passes; the same tests fail with 403 on the old code. **Live, 2 December 2026, `demo-5` (`8f1e53a0a0b8`):** after 31 refused wrong passwords for random addresses from one source, a correct sign-in from that source was admitted after 2.35 s and its factor succeeded. |
| F31-02 | **Grade-amendment approval without five-minute freshness** (part of Shannon AUTH-02). Permission map P01 requires fresh MFA for sensitive approvals. `amendment.decide` checked only the 12-hour and 30-minute windows. | `apps/api/src/amendment.service.ts` | Low | v5.0.0-7.5.3; A07:2025 | `decide` adds `consumed_at > now − 5 min` for both approve and reject, since either is the reviewer's decision. A stale reviewer's refusal writes a `grade.amendment.denied` row against the request. The review page now names the stale sign-in as a cause. | `amendments.spec.ts`: a reviewer six minutes past MFA gets 403 for approve and reject, no revision is written, two denials are recorded; after refreshing, the same decision succeeds. |
| F31-03 | **Rest of Shannon AUTH-02: academic reads and writes without five-minute freshness.** Shannon proposed adding the clause to nine academic services (submissions, materials, assignments, announcements, membership, catalog, grades, reports). | Those services' actor predicates | None (not a defect) | v5.0.0-7.5.3 | No change. P01 limits freshness to approval, recovery, credential and privilege changes. Applying it to every submission and read would force sign-in every five minutes, which the approved policy does not ask for. Recorded as a policy decision on 1 December 2026, not as an unfixed defect. | n/a |
| F31-04 | **Expired throttle buckets were never deleted.** `identity_attempt` rows only reset on their next hit, so a source spraying distinct addresses grew the table without bound. F31-01's pair bucket made each sprayed request leave more rows. | `identity_attempt`, `apps/api/src/retention.ts` | Low | v5.0.0-6.3.1; A04:2025 | Migration `202612010002_identity_attempt_expiry` adds `retention_expire_identity_attempts(batch)` (security definer, bounded). The worker's retention sweep calls it and counts `identityAttempts`. | `privacy.spec.ts`: the sweep removes an expired bucket, keeps a live one and is not a no-op. **Live on `demo-7`:** the 14:03Z sweep reclaimed 11 expired buckets and left none. |
| F31-05 | **Residual: a co-located guesser can still block one named account from a shared address.** 30 wrong passwords for one account from one address refuse that account from that address for 15 minutes. | `mfa.service.ts` pair bucket | Low | v5.0.0-6.1.1 | Accepted residual. It is narrower than F31-01: one known account, from the attacker's own egress only, and other addresses are unaffected. | Covered by the pair test above. |
| F31-06 | **Residual: no edge or global rate limit.** A distributed source is slowed per address and per account but has no global cap, and the edge (Caddy/Coraza) applies no request-rate limit. | `infra/edge` | Low | v5.0.0-2.4.2 (not selected); A04:2025 | Open. Mandatory MFA, Argon2 cost and the per-account delay bound the gain. Each slowed request writes an audit row, so the audit log grows during a spray; the 90-day audit retention bounds it. | n/a |
| F31-07 | **Live synthetic demo credentials in git history and a third-party model's context.** The Shannon run logged the real password and TOTP seed of one demo account, `simpsons-student-061`. Every Shannon workspace and the original commit were matched against all 500 demo credentials, and no other account appears. The values were in local commit `a3c87a3` on `master` (not pushed) and in local T3 checkpoint refs, and were sent to the model gateway Shannon ran on. | Shannon record, local refs | Medium | v5.0.0-13.3.1; A02:2025 | **Fixed, 2 December 2026, owner-approved.**
- Redacted record: this branch carries the pentest record with every credential value replaced, matched against the demo credential set rather than by pattern, plus one refused probe credential. The unverifiable PDF was dropped.
- Commit dropped: local `master` was reset to `origin/master`, dropping `a3c87a3`, and the local branch holding it was deleted. Only local T3 checkpoint refs, which a normal push does not send, still reference it.
- Account suspended: `simpsons-student-061` was suspended on the demo through the audited lifecycle API (reason `SECURITY_INCIDENT`, by a synthetic designated authority). Suspension bumps its auth version and revokes its factors and sessions.

The other 499 accounts were not exposed and were not rotated. | After suspension, the leaked password and the TOTP code from the leaked seed both get `403`. Gitleaks on this branch: no leaks. |
| F31-08 | **CSP allows inline styles** (ZAP 10055). `style-src 'unsafe-inline'` on documents. Scripts are nonce-bound. | `apps/web/proxy.ts` | Low | v5.0.0-3.4.3; A05:2025 | Open. React inline `style` attributes need it; style injection without script is low impact here. | n/a |
| F31-09 | **Test CSRF probe reachable on the demo** (ZAP 10062 context). `/api/local-probe/csrf` and `/echo` are served in the synthetic release. They mint a session-bound token and echo a fixed body; no data, no authentication. | `apps/api/src/local-probe.controller.ts` | Low | v5.0.0-13.4.2; A05:2025 | Open. The status page uses it, so removing it needs a replacement status check. | n/a |
| F31-10 | **Dependency advisories, dev tooling only.** `pnpm audit`: 8 moderate, 0 high or critical. All are jest's `glob`/`minimatch` and `exceljs`→`uuid`, and `exceljs` is used only by `scripts/generate-risk-register.mjs`. None ship in the runtime images. | `pnpm-lock.yaml` | Low | v5.0.0-15.2.1; A06:2025 | Open; CI fails on high and above. | `pnpm audit --audit-level high` exit 0 |
| F31-11 | **ZAP false positives, recorded with reasons.** 10202 "absence of anti-CSRF tokens": forms submit through `fetch` with the `x-csrf-token` synchronizer and an origin check, and the pre-hydration form posts nowhere. 10062 "PII disclosure": a digit run inside a random CSRF token. 90004 COEP missing: COOP is the selected control (v5.0.0-3.4.8) and no cross-origin isolation feature is used. 10015/10049: deliberate `private, no-store`. | — | None | — | None. | n/a |
| F31-12 | **Bundled `tar` in the tools image** (Trivy, `demo-4` release run 46856144905). pnpm 10 bundles tar 7.5.22: 17 HIGH advisories, CVE-2026-140234 to 140252, several fixed only in tar 8. The release gate refused to deploy. | `infra/release/Dockerfile` (tools stage) | High | v5.0.0-15.2.1; A06:2025 | Swap in tar 8.0.5, the same approach as the earlier cross-spawn fix. Only the bundled node-gyp loads tar, and the image never compiles a native addon at runtime. The build asserts the version and that it loads. | Trivy passed on all four images in release run 46860502367 (`demo-5`), which then deployed. |
| F31-13 | **API over plain HTTP was redirected, not refused** (live check, `demo-5`). `POST http://…/api/auth/password` got a silent `308` to HTTPS, so a misconfigured client sending credentials over HTTP would succeed after one plaintext hop. | `infra/release/Caddyfile` | Low | v5.0.0-4.1.2, v5.0.0-12.2.1; A02:2025 | An explicit `http://` site answers `400` for `/api` and `/api/*` and still redirects navigation with `308`. | Against the release Caddyfile in the real edge image: API paths `400` for GET and POST, `/` and `/apiary` `308`. **Live on `demo-7`:** POST and GET over HTTP to `/api/*` get `400`, navigation and `/apiary` still get `308`. |
| F31-14 | **No Cross-Origin-Opener-Policy** (live check, `demo-5`). The selected requirement asks for COOP on rendered documents. | `apps/web/next.config.ts`, `infra/edge/Caddyfile`, `infra/release/Caddyfile` | Low | v5.0.0-3.4.8; A05:2025 | `Cross-Origin-Opener-Policy: same-origin` is set by Next for everything it serves, which already owns the other document headers. The edge sets it only if absent, for its own responses. Aegis opens no cross-origin windows. | `tests/browser/edge.spec.ts` now asserts it; header present from the release Caddyfile. **Live on `demo-7`:** `same-origin` on documents, API responses and edge `400`s. |
| F31-15 | **No self-service password change.** A user can only change a password through assisted recovery and a purpose token; there is no ordinary change path requiring the current password. | `apps/api/src/recovery.controller.ts` (credentials routes) | Medium | v5.0.0-6.2.2, v5.0.0-6.2.3; A07:2025 | **Open.** Adding the flow (current password, new password, fresh MFA, session rotation, notice) is a feature beyond this ticket. | Recorded `failed` in [asvs-traceability.csv](asvs-traceability.csv). |
| F31-16 | **Sign-out only on `/mfa`** (accessibility pass, `demo-5`). Every other authenticated page had no way to sign out. | `apps/web/app/layout.tsx` | Low | v5.0.0-7.4.4, v5.0.0-14.3.1 | A shared account bar shows Sign out on every page while the backend says the session is authenticated, and replaces the page with `/sign-in` afterwards. `/mfa` keeps its own control. | `tests/browser/sign-out.spec.ts`: present on four pages, absent when anonymous, keyboard sign-out ends the session. Red before the change, green after. **Live on `demo-7`:** absent when anonymous, present on five pages, keyboard sign-out lands on `/sign-in` with an anonymous session. |

**ZAP authenticated full scan** (synthetic student, 24 min 40 s active): no injection, XSS, traversal or
server-error alert. Only F31-08 and the F31-11 heuristics were raised, plus informational items: 10058
"GET for POST" on the `/announcements` page, which renders a form and accepts no form post; 10104
user-agent variance; and 10112 session cookie identified. One role was scanned; see the limits in the
evidence file.

**Semgrep** (CI rule packs `p/typescript`, `p/security-audit`, `p/dockerfile`, `p/owasp-top-ten`, over
`apps infra scripts`): 0 findings at ERROR and 0 at WARNING. Only 44 rules ran on 262 git-tracked files
(no registry login), so this is a narrow pattern check, not a review. **Gitleaks**: the pushed history is
clean apart from reviewed test fixtures already in `.gitleaksignore`. Every other history hit is in the
unpushed refs named in F31-07, or in reviewed placeholder values (an all-`A` token, a
`Synthetic-Pass` password).

## Manual review notes (no finding)

- Raw SQL: `$queryRawUnsafe` in `eligibility.ts` runs fixed statements with positional parameters. The
  three `Prisma.raw` uses interpolate module constants (`'72 hours'`, `'60 minutes'`, `'14 days'`).
- Outbound requests: the mail transport and S3 store call configured endpoints only, with
  `redirect: 'error'` and timeouts. No user-supplied URL reaches `fetch` (SSRF).
- Uploads: streamed with busboy byte, part and field limits, then the stored bytes are re-read and
  validated as a PDF before scanning.
- XSS: no `dangerouslySetInnerHTML` in the web app; announcements render as text nodes.
- Report export: cells are neutralised against spreadsheet formulas (`report-policy.ts`).

## Shannon findings not reproduced as defects

AUTHZ-01/02/03 (state-oracle ordering) and AUTHZ-04 (privacy officer scope) were exploited unsuccessfully
by Shannon. Injection, XSS and SSRF produced no exploitable defect. These are tool results, not proofs of
absence.

## What is still open

F31-05, F31-06, F31-08, F31-09 and F31-10 are open Low items, and F31-15 is an open Medium item. F31-07 is fixed. No finding is
High or Critical in the project's classification, so nothing here blocks a **synthetic demo release**.
That is not real-user readiness, ASVS verification or legal clearance. F31-12 was High and blocked the
first release until it was fixed. The fixes are deployed as `demo-7` (`ee0ed85a9870`, 2 December 2026).
