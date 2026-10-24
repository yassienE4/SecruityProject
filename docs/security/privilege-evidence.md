# Bootstrap and independent privilege approval — local evidence

**Ticket:** GitHub #9, Aegis 08/34. **Traceability:** B08; E06/E12/E22/E24 are mapping references, not completed assessment checkpoints. **Date:** 23 October 2026. Local synthetic data only.

## Preconditions and revision

The live issue and its acceptance criteria were inspected; prerequisite #8 was closed. The working tree is based on `688d1f7db44be71fcdc84acfcb91eb02a631f42b`. The accompanying `docs/security/privilege-source.sha256` identifies 20 uncommitted implementation, test and procedure files (manifest SHA-256 `27bbd9951dcf9f642dcbc4658408b1e1c97c419c0334abf7a7839c8c630d140a`); verify with `LC_ALL=C shasum -a 256 -c docs/security/privilege-source.sha256`. All 20 source hashes were verified after final validation. The manifest and this evidence document omit themselves to avoid circular hashes. No commit, branch, push or issue closure was performed.

Validation uses macOS arm64, Node 24.22.0, pnpm 10.34.7, installed dependencies, local Docker, the repository-pinned PostgreSQL 18 and Mailpit images, and Playwright Chromium. Commands run through `npx --yes --package=node@24.22.0 --package=pnpm@10.34.7 -c '<command>'`. The disposable runner validates `.env.test`, test mode and `AEGIS_DISPOSABLE_TEST_DATABASE=1`, exclusively owns `127.0.0.1:55433/aegis_local`, applies migrations twice, seeds synthetic identities, then removes its containers and lock. Integration and browser runners ran sequentially, not against the ordinary development database.

## Expected behavior and coverage

- **Bootstrap provenance and disablement:** the operator-only CLI verifies a detached Ed25519 signature over exact manifest bytes using an externally selected public key. Two distinct named, active, MFA-enrolled synthetic persons/accounts are required, including case-insensitive UUID identity comparison. Invalid signatures, tampering, wrong keys, invalid UTF-8, expiry, wrong names and duplicate identities reject. Mandatory audit failure rolls back all authority and the singleton latch; successful provenance retains exact bytes/hash/signature, invalidates initial sessions, and permanently prevents reuse/update/deletion through the implemented path.
- **Immutable workflow:** the private allowlisted Next adapter exposes request, review, approve/deny and status, not bootstrap. Nest validates exact role/scope/expiry/policy payloads and expected versions, returns current scope-filtered status, supports approve-only delegates, and denies missing CSRF or stale/replayed decisions. Target UUID entry deliberately replaces an account directory for all delegates.
- **Current authority and independence:** separate governance delegations bind current authority assignments and exact `grant.request`/`grant.approve` permissions. Family/scope, account/session validity, both actors' five-minute MFA freshness, linked-person/self-grant and enrollment conflicts are checked inside the committing transaction. Revoked/expired permissions, assignments or delegations fail closed. Tests cover delegation expiry during audit processing and revocation waiting on the transaction lock.
- **Atomic grant and restoration:** concurrent decisions yield one grant. Request/decision/grant audits, exact role-action bundle and approved-target authentication invalidation commit together or roll back on forced real-PostgreSQL audit failures. Independent restoration retires stale/incomplete assignments and their remaining permissions with a supersession audit; it does not clear revocations or transfer an old governance designation.
- **Actual browser seam:** three separately authenticated synthetic actors traverse the Next/Nest/database workflow. Requester self-approval fails, an independent fixture approves once, replay returns conflict, a subsequent request can be denied, delegation revocation takes immediate effect, and missing CSRF fails. Separate browser contexts are not evidence of separate human control.

## Recorded validation

Final validation on 23 October 2026 used the UUID canonicalization fix and signed mixed-case regression. Sanitized local runner output is retained in ignored `.local/` files, not uploaded externally:

| Command                 | Actual result                                                                        | Local artifact                         |
| ----------------------- | ------------------------------------------------------------------------------------ | -------------------------------------- |
| `pnpm typecheck`        | API and web passed                                                                   | `.local/issue-9-final-validation.log`  |
| `pnpm test`             | 137 tests, 6 suites passed                                                           | `.local/issue-9-final-validation.log`  |
| `pnpm test:web`         | 13 adapter/client tests passed                                                       | `.local/issue-9-final-validation.log`  |
| `pnpm build`            | API and Next production build passed                                                 | `.local/issue-9-final-validation.log`  |
| `pnpm format:check`     | Passed                                                                               | `.local/issue-9-final-validation.log`  |
| `pnpm test:integration` | 102 tests, 5 suites passed, including 22 privilege cases; queue/outage probes passed | `.local/issue-9-final-integration.log` |
| `pnpm test:e2e`         | 9 Chromium journeys passed                                                           | `.local/issue-9-browser-final.log`     |

Additional checks in `.local/issue-9-evidence-checks.log`: `pnpm check:acceptance` validated the structural map (not workflow certification), `pnpm test:acceptance` passed 19 checker tests, and `pnpm test:local-scripts` passed 7 lifecycle tests. Final whitespace and source-hash verification also passed.

Final suites and cleanup were confirmed by `2026-10-23T17:00:20Z`. Both disposable containers and the exclusive lock were removed; no running Docker containers remained. Generated Next type-reference quote changes were restored to repository style after the browser run. No application logic changed after these suites.

The integration log includes intentional audit, queue and database-outage errors from negative tests; these are expected failures under test, not hidden successful operations. The runner's harmless unpause message for an already-unpaused fixture precedes successful removal. Earlier red regressions and intermediate logs are diagnostic artifacts, not final passing evidence.

## Review and limitations

Automated read-only reviews were performed by Codex `gpt-6.1-sol` subagents against the base and uncommitted files. Web review found no concrete findings; standards round 2 found no actionable documented-standard/design findings. Backend/spec rounds identified action-permission checks, commit-time eligibility/freshness, directory disclosure, approve-only discovery, restoration/catalog omissions, and UUID case-sensitive bootstrap identity deduplication. Each received a targeted source fix and integration coverage. Final backend/spec round 4 confirmed the mixed-case fix and regression, with no further concrete blocking finding. These are static engineering reviews, not independent human approval or certification. Runtime results belong to the parent-run suites above.

One intermediate renewal test initially retained requester/reviewer fixture assignments; setup was corrected to isolate those assignments between tests. No production exception or weakened predicate was introduced to make the test pass.

The coarse governance table-lock strategy serializes the tested authorization races; throughput/capacity is not established. Scope choices are bounded and request history is limited to 200 scope-filtered rows. Full administrative search/pagination, subsequent academic workflows, full ASVS assessment, external scanner verification and off-host audit protection are not claimed. Host/migration/database-owner/provider control remains a disclosed bypass risk.

Actual independent people, institutional appointment/authority, conflicts, availability, signing/recovery custody and offline arrangements remain open under O09 and related human gates. Real grants/recovery, production/legal/provider approval, external deployment, real-user access and persistent schedules remain held. Synthetic accounts and signatures, successful tests, automated reviews and an implementation ticket cannot clear those gates; there is no solo fallback. See `privilege-governance.md` for the operator and browser procedures.

## Authorized repository disposition

After implementation and validation, the user explicitly requested committing, pushing and closing #9 on 24 October 2026. All 20 pinned source hashes and `git diff --check` were reverified before committing; no additional runtime test rerun is claimed for this disposition. The GitHub closure comment records the resulting commit and push verification. This separate repository authorization does not grant production, provider, real-user or independent-human approval.
