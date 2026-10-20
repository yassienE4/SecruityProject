# Issue #2 — local mapping-validation record

**Record:** MAP-002-20261020. **Result:** passed for document integrity and local regression checks only. **Not a passed E01–E24 checkpoint, completed application workflow, independent human approval, ASVS conformity claim or production/legal clearance.**

## Scope, environment and preconditions

- Requirement: issue #2 / B00; all 76 parent stories, approved proposal sections, position/permission rules, published ticket/backlog/evidence references and exact ASVS 5.0.0 applicability.
- Threat: silently dropped commitments, missing scope/conflict/denial rules, invented standard IDs, broken traceability or planned controls misreported as verified.
- Control owner: coursework author, identifying details still **[TO BE PROVIDED BEFORE ASSESSED SUBMISSION]**. Actual operator/privacy contact remains **[TO BE CONFIRMED WITH THE INSTITUTION]**.
- Revision: base Git HEAD `300782e230d2c39e64b4d0d21a84de1154a7e746` plus the uncommitted artifact hashes below. No commit/branch was created. Pre-existing unrelated edits to AGENTS.md, README.md and tracker/triage documentation were preserved and excluded from the implementation review.
- Environment: local macOS 15.1 arm64; Node 24.22.0, pnpm 10.34.7, Docker Engine 29.2.0. Synthetic data only, local mail capture, disposable real PostgreSQL at loopback port 55433 for integration tests, isolated Chromium actors against the local Next/Nest processes. Test database container removed afterward.
- Preconditions: repository dependencies available, Docker running, existing local database/environment ready, official flat ASVS source independently matched to the recorded immutable commit and SHA-256 in the applicability appendix. No provider access, real-user onboarding, external deployment or persistent schedule.
- Timestamp: final full regression run started **2026-10-20T13:29:54Z**, completed through formatting **2026-10-20T13:31:03Z**. A final mapping check after adding the validation-record link also passed.

## Procedure, expected and actual results

Commands used the pinned toolchain via `npx --yes --package=node@24.22.0 --package=pnpm@10.34.7 -c '<command>'`. No dependencies or runtime versions were upgraded.

| Procedure | Expected | Actual |
| --- | --- | --- |
| `pnpm check:acceptance --standard /tmp/aegis-asvs-5.0.0.json` | Complete mappings and exact pinned source ID/level/section tuples; no invented IDs or passed selected rows | Passed: 76 stories, 16 proposal commitments, 29 B items, 34 implementation tickets, 24 E checkpoints, 35 P rules, 8 W cases, 345 exact ASVS IDs |
| `pnpm test:acceptance` | CLI accepts valid documents and rejects isolated missing/duplicate/unknown/inflated mappings | 19/19 passed, including missing Bxx mapping cells and empty crosswalk ticket regression cases |
| `pnpm typecheck` | Existing API/worker/web compile-time contracts unaffected | Passed |
| `pnpm test` | Existing local unit regressions unchanged | 18/18 passed |
| `pnpm test:integration` | Repeatable disposable migration, real-DB constraints/session/CSRF/audit rollback and queue probes pass | 6/6 passed; queue transaction rollback, duplicate-safe dispatch, abandoned-job recovery, blocked shutdown and DB-outage timeout probes passed |
| `pnpm test:e2e` | Existing foundation UI and independent anonymous browser-session forwarding remain correct | 2/2 Chromium tests passed; not evidence of implemented login or complete academic authorization |
| `pnpm build` | Existing API/Next production builds compile without deployment | Passed; generated Next declaration churn restored to its original content afterward |
| `pnpm format:check`; `git diff --check` | Configured formatting and whitespace checks pass | Passed; Markdown maps and CSV are not covered by the repository's existing formatter glob |

Total: **45 tests passed**, plus the queue probes, source/mapping check, typecheck, build and formatting checks. No WAF, real scanner, Linux encryption, external exposure, production workload or restore completion is inferred from these results. The synthetic queue outage intentionally emits `outbox.dispatch.failed`; that expected negative-test event is not an unexplained application failure.

## Automated review

- Specification axis: delegated automated reviewer found no actionable scope/semantic findings after checking source commitments and representative security-critical official ASVS wording. It verified 17 mutation tests at its review snapshot; the final suite includes two additional crosswalk regressions.
- Standards axis, round 1: found P2, Bxx IDs could survive deletion of mapping cells. Fixed by requiring exactly two crosswalk columns and a valid ticket reference, with explicit missing-cell and empty-ticket negative tests.
- Standards axis, round 2: confirmed that fix and the current 19 tests, source tuple pinning and definition-only Sxx references; no remaining actionable findings reported.
- These are agent reviews, not independent human institutional/academic/legal approval. Semantic review cannot prove effectiveness of planned controls. The user retains the uncommitted patch for human review.

## Sanitized artifacts and exact revision ledger

The local raw command record is `.local/aegis-acceptance-final.log` (ignored by Git, not published). The repository-format record is this document; the source/test/map artifacts below can be reproduced without that transient log. SHA-256 values identify this uncommitted revision; this record is excluded from its own ledger to avoid a self-referential hash.

| Artifact | SHA-256 |
| --- | --- |
| `docs/security/permission-map.md` | `4cdd8ec3a8ece0bb470c1a8c600d0d8fc3bb544174794154ace69e26b93a1595` |
| `docs/security/acceptance-map.md` | `4c6cd0b8c8dd1aa31f5f284b773215233ee7f909308dedc79daa0a562cbd0c8b` |
| `docs/security/asvs-applicability.md` | `3ddf5a27a12e1fd89d6e5ca1a37bfaa24fa15ee93a306550ef6404fe7cfb4f73` |
| `docs/security/asvs-5.0.0.csv` | `4a3158c958e1a6dee4db741b29896cc14c4eeac04142b2a3f2eadd9d42d47b6a` |
| `scripts/check-acceptance-map.mjs` | `3c4bace715cb97338de74125302e54c989f884605ddf7fd2460e12c1de02b891` |
| `scripts/check-acceptance-map.test.mjs` | `ee7747ffcf1870f1c11e271b9fd80c1f62fac10ab4730b49ed9d7b2ec5c88aa1` |
| `package.json` | `457f7a0f0f1b951b66a9913e8b43dd33b2300b9c5d8fd52dddc592ba06cb72f7` |
| `docs/security-verification.md` | `d3fedbe65329fac563c9e91482754aef7d455385d723782a1af9ce793cf4f421` |
| `.local/aegis-acceptance-final.log` | `5c3891ca9b489fa7b548dfde3b22244f68a0b86adb5b4c0c11a3d9c359b6589b` |

## Open findings and execution limits

The applicability inventory contains **229 selected requirements, all planned**, 92 justified N/A dispositions and 24 explicitly unselected L3 requirements. All 14 GAP-ASVS decisions remain open for their stated downstream owners; GAP01–GAP05, R01–R14, O01–O10 and applicable G1–G4 gates are not closed by this record. No risk-score reduction, new actual officeholder, fictional independent approver, rubric/date, all-L2 verification, legal permission or deployment readiness is asserted.

Issue #2 remains open for human review of the local uncommitted patch. Its approved body, labels, parent and blockers are unchanged. A GitHub progress comment may summarize this work; no duplicate Linear issue or verified downstream synchronization is implied.
