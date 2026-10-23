# Scoped permissions and immediate revocation — local evidence

**Ticket:** GitHub #8, Aegis 07/34. **Traceability:** B07; E04/E05/E06/E08/E12 are mapping references, not completed assessment checkpoints. **Date:** 23 October 2026. Local synthetic data only.

## Preconditions and revision

The live issue description/comments/labels and native blocked-by relationship were inspected before implementation. Its sole blocker, #7, was closed; its session evidence and local implementation were inspected. No tracker status is inferred from a label or downstream Linear link.

The working tree is based on `73c3f8e1f5245a453d6bb9434b4595d031c5f130`, with 17 implementation/source files identified by `docs/security/permission-source.sha256` (manifest SHA-256 `a6ca9256900b9d150e868b320ccdddf98078935d025db6304590fa18a8d03c90`). Verify it with `LC_ALL=C shasum -a 256 -c docs/security/permission-source.sha256`. All 17 hashes were verified after final validation. The evidence and manifest omit themselves to avoid circular hashes. No commit or branch was created.

Use the pinned Node 24.22.0 and pnpm 10.34.7, installed dependencies, running local Docker and Chromium. This machine's global Node/pnpm are unsuitable; validation uses the existing ignored `.local/tooling/node-v24.22.0-darwin-arm64/bin` and `.local/bin` wrappers. The test runner requires `.env.test`, `NODE_ENV=test`, `AEGIS_DISPOSABLE_TEST_DATABASE=1`, and the disposable PostgreSQL endpoint `127.0.0.1:55433/aegis_local`. It starts PostgreSQL/Mailpit locally, applies all migrations twice, seeds synthetic identities and removes both test containers. Do not point tests at development or external databases.

## Implemented boundary

- Nest owns a single SQL authorization predicate for synthetic `learning`, `grade` and `attempt` resources. Each request checks current active account, authentication version, verified MFA factor, durable session lifetime/revocation, named exact grant/action/resource kind, current role assignment, scope, relationship and person-level conflicts. There is no login-time role snapshot or client-supplied authority.
- The explicit role/action catalog covers all 12 canonical role bundles and all 37 finite position rows, preserving conditional duties and no-additional-access dispositions. Catalog eligibility is not a grant. Unknown roles/actions and wildcard grants cannot authorize requests; support/platform and other non-assessment bundles cannot read academic resources through planted broad grants.
- PostgreSQL constrains grant validity, scope shape and offering/organization references. Scopes are self, offering, explicit organization and named-action university scope. Organization descendants are explicitly enumerated per grant, not recursively inferred from a movable hierarchy. Offering organization moves fail closed pending later reconciliation design. The API cannot insert grants, scope expansions or relationships; worker receives no new table privileges.
- Stable non-null person identities can link multiple accounts; email remains unique. Existing invitation/seed code handles the resulting account collection. There is no public account-linking route. Conflicts compare person identity, not account/session identity. Staff grade-draft reads, marking writes and submission downloads deny self-targets and current enrolled-person conflicts even through another account. Student access still requires ownership and current enrollment.
- Publication controls learning/released-grade visibility, not an owner's attempt status/history. Attempt metadata can be visible while unpublished/quarantined; bytes additionally require clean state and exact `submission.download` permission. Revoking download authority does not remove an independent metadata grant, but does deny bytes on the next request.
- Filtering happens before counts, cursor comparison, ordering and limits. Individual reads, HEAD/range/conditional download requests and SSR re-evaluate the same backend predicate. Synthetic downloads return a fixed safe attachment filename and no storage URL. Unsupported exports/routes confer no authority.
- The Next proxy forwards only the originating session context and preserves query filters/cursors; it does not decide roles or query the database. `/permissions` is dynamic SSR with a no-store backend fetch. Private responses are no-store, and browser tests use separately authenticated contexts.
- The synthetic grade-draft mutation uses current version preconditions, resource/account/session/factor/grant/assignment locks, and a stable person advisory lock. A database relationship trigger takes the same lock for insert/update/delete, including absent-to-present enrollment conflicts. Organization-scope changes lock the parent grant. Required audit and outbox writes are in the same transaction; failure rolls back the resource and success audit. No privileged grant/approval API was introduced ahead of #9.

## Verification record

Reviewer: implementation agent with a separate delegated code-review pass; **not independent human approval**. Artifact logs are ignored local files under `.local/issue-8-*`; reproducible source/tests and the manifest are retained in the repository. Expected results are deny/no disclosure after revocation, at most one versioned mutation, and no domain/outbox/success-audit effect after injected persistence failure.

Final verification completed at **2026-10-23T11:00:03Z**. Actual results matched the expected local synthetic outcomes:

| Command / requirement | Expected and actual result | Local artifact |
| --- | --- | --- |
| `pnpm test` — catalog and existing security policies | 137 tests passed in six suites; all position rows, no-extra-access cases, unknown actions and TA/support/platform restrictions covered | `.local/issue-8-unit-final.log` |
| `pnpm test:integration` — B07/P00–P04/P14–P23 representative seams | 80 tests passed in four suites, including 29 permission cases. Real persistence verified exact action/kind/scope, same-offering wrong student, wrong organization, self/explicit descendant scope, expiry/future/revoked grants, withdrawal, suspension, clean bytes, linked accounts, current teaching, schema constraints, all catalog action spellings, mandatory audit/outbox rollback, stale-version concurrency and controlled revocation/new-enrollment lock races | `.local/issue-8-integration-final.log` |
| Integration runner's actual worker/queue probes | Passed duplicate-safe delivery, rollback, worker recovery/outage and bounded shutdown checks; expected fault-injection errors did not count as workflow successes | `.local/issue-8-integration-final.log` |
| `pnpm test:e2e` — private SSR/download/direct-request seam | Eight Chromium journeys passed, including two isolated authenticated actors at `/permissions`; each saw only own data, and grant/relationship revocation denied refresh/direct retrieval without relogin | `.local/issue-8-browser-final.log` |
| `pnpm test:web` — presentation adapter | 12 tests passed, including exact upstream filter/cursor preservation; these mocks do not replace database/browser evidence | `.local/issue-8-proxy-final.log` |
| `pnpm test:local-scripts` | Seven lifecycle checks passed | `.local/issue-8-local-scripts.log` |
| `pnpm typecheck`, `pnpm build` | Both passed; `/permissions` remained a dynamic server-rendered route | `.local/issue-8-typecheck-final.log`, `.local/issue-8-build-final.log` |
| `pnpm format:check`, `git diff --check` | Both passed. Generated Next type imports were restored to repository formatting after Next rewrote them; there is no unrelated generated-file change | `.local/issue-8-format-final.log` and command output |

Both final database runs successfully applied migrations twice and removed their disposable PostgreSQL/Mailpit containers. No external provider or persistent schedule was used. The benign cleanup message that the test database was not paused is from the runner's unconditional unpause attempt; removal succeeded and both commands exited zero.

## Findings, limits and handoff

The first integration run exposed a test-isolation error (earlier fixture grants remained live), corrected by revoking fixture assignments between tests. A controlled lock test initially attempted to inspect another database role's redacted query text; it now observes `pg_blocking_pids` instead of elevating monitoring privileges.

Two delegated source-review rounds identified incorrect submission-download action selection, linked-person draft-read disclosure, over-restricted attempt-status visibility, an absent-enrollment insertion race and a grant-action grammar that rejected catalog underscores. Each received a focused real-PostgreSQL regression and a policy/locking/constraint fix. The second review found the four earlier fixes addressed in source; its remaining grammar finding was fixed and every catalog action was subsequently persisted in the final integration run. Review is engineering evidence, not institutional appointment or human oversight. No known implementation finding from those reviews remains unresolved; domain and human gates below remain open.

These resources deliberately do not implement courses/assignments/enrollments/grade revisions, eligibility/deadline/scan workflows, file storage, grant approval/bootstrap, reports/exports or privileged recovery. Future domain tickets must resolve the full course/offering/assignment/student/enrollment/attempt/revision chain and extend this matrix at their real workflow seam. Grade-draft labels and clean flags here are synthetic test data, not a scanner or gradebook. The normal seed grants no academic access. Already delivered bytes cannot be retracted.

Real-person approvers, O01–O10/G1–G4, production/legal/provider gates and the previously recorded test-tooling advisory remain open. No deployment, provider purchase/provisioning, real-user access, recurring schedule, commit, branch or issue closure is authorized by these tests.

## Authorized repository disposition

After implementation and validation, the user explicitly requested committing, pushing and closing #8 on 23 October 2026. All 17 pinned source hashes and `git diff --check` were reverified before committing; no additional test rerun is claimed for this disposition. The GitHub closure comment records the exact resulting commit and push verification. This separate repository authorization does not grant production, provider, real-user or independent-human approval.
