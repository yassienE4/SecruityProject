# Aegis LMS — implementation backlog and acceptance criteria

**Revision:** 0.3, 16 November 2026 (brief 2026/27 annotations; the B-item acceptance criteria are unchanged).
**Status:** planning deliverable authorized by Q60; Q62 authorizes local synthetic-data execution. B01/B03/B04 have partial foundation work; no complete backlog item or E01–E24 checkpoint is declared passed. See [local foundation](local-foundation.md).
**Execution authority:** local checks, scaffolding, implementation and tests only. Provisioning, purchases, deployment, real-user access and recurring schedules remain separately gated.

This backlog implements the approved [proposal](proposal.md), [data model](data-model.md) and [decisions](decisions.md); it does not expand assessed scope. The project is solo coursework. Dates/rubric remain unknown beyond an approximately December 2026 final deadline. Work is ordered by dependencies and exit evidence, not invented weekly promises or assumed unlimited human review capacity.

> **Brief 2026/27 (recorded 1 November 2026).** The brief now supplies the marking criteria and a **13 December 2026** deadline, which supersedes the "approximately December 2026" wording above and in §5. Aegis LMS is the LMS of **Simpsons University** under a **GDPR, FERPA and state-specific privacy** baseline, and is a **critical workload** in its on-prem data center ([ADR 0001](adr/0001-adopt-simpsons-university-scenario.md); decisions BR01–BR10 in [decisions](decisions.md)). Read "VPS" below as the **demo environment** (one Contabo VPS standing in for a data-center host), not scenario production. The B items keep their acceptance criteria. The new brief work (doc alignment, demo dataset, scenario baseline, risk register, mitigation plan, LO1/LO2 evaluation, report and presentation) is tracked as N1–N8 (#36–#43) in the [ticket index](tickets/aegis-lms.md), and the order is: N3–N6 first, then B25, then the remaining infrastructure, then the report and presentation. Code and testing freeze on 29 November 2026; anything unfinished becomes a **disclosed limitation**.

## 1. Working rules and gates

- The author is the provisional implementation/test/runbook owner, with name/student/institution placeholders retained. Actual legal/operator responsibilities must be established separately; an LMS role does not appoint a legal officeholder.
- Separate synthetic actors may demonstrate role/approval rules locally. They are not evidence of independent human oversight. Q61 confirms a trusted adult can participate, but actual appointment/authority and recovery arrangements remain pending. Real workflows requiring independent people remain unavailable until those arrangements are established; no solo bypass.
- After explicit implementation authorization, use local synthetic fixtures and local mail capture until provider/legal/real-user gates clear. Do not send real accounts, production records or secrets to coding agents or CI artifacts.
- Implementation authorization does not imply procurement, publication or scheduled autonomous runs. Request the applicable authorization separately. Never change security, scope, cost or operating burden silently to pass a spike or benchmark.
- All evidence uses the record/status format in [security verification](security-verification.md). E01–E24 are evidence IDs, not claims of passing controls or substitutes for exact ASVS IDs.

| Gate | Required disposition | What remains blocked |
| --- | --- | --- |
| G0 — execution | Satisfied by Q62 for local synthetic-data implementation and compatibility spikes | Does not authorize purchases, external provisioning, deployment, real-user access or schedules |
| G1 — assessed proposal | O01/O02/O03/O06/O07 resolved or expressly permissible stated assumptions; scoped permission/ASVS matrices, credible stack and priced candidate documented | Calling milestone one submission-ready; real legal/operator gates remain explicit even if the lecturer accepts a constrained prototype |
| G2 — infrastructure action | Approved resource acquisition, final cost/region/account eligibility and processing inventory; applicable operator/legal permissions for data used | Purchase, provider provisioning and uploading real operational data; private hosting is not an exemption |
| G3 — real-user access | O04/O05 plus actual operator/contact, reviewed Arabic-and-English notice, rights/retention procedure and necessary permissions; O08/O09 arrangements for enabled operations. _Brief 2026/27: not pursued; real evaluator access (#33) is not planned and the publicly reachable demo environment holds synthetic accounts only (BR07)_ | Inviting real assessors or opening access; real privileged operations requiring independence stay blocked if independent people are unavailable |
| G4 — release evidence | Relevant E01–E24 passed, findings reviewed, no unresolved project-classified critical/high security findings, external exposure and clean-host recovery verified | Reporting a verified deployment-ready release; measurements remain conditional and limitations explicit |

Missing exact dates may remain a disclosed planning assumption. A scope/permission/legal failure cannot be cleared merely by accepting a risk score. Submit no unverified certification, blanket ASVS L2, uptime or legal-compliance claim.

## 2. Dependency-ordered backlog

Each item requires its dependencies plus applicable gates. All items below start `planned`. UI work accompanies each feature; B18 integrates and verifies the resulting end-to-end user experience rather than postponing all frontend work until the end.

### M0 — design readiness and compatibility

**B00 — Requirement, permission and ASVS traceability**

Dependencies: none; document-only work allowed now. Evidence: E04–E08, E23, E24.
- Acceptance: every proposal commitment maps to a backlog item and intended evidence; each position maps to an explicit permission subset or no-extra-access decision. Complete the action/resource/scope/relationship/conflict matrix, including lists, reports and downloads. Select exact version-qualified ASVS 5.0.0 requirement IDs and justified exclusions using the authoritative standard, without inventing identifiers. Incorporate the rubric when supplied.

**B01 — Compatibility and security spikes**

Dependencies: B00; G0. Evidence: E03, E12, E14, E17, E21.
- Acceptance: record supported/pinned Node, Next, Nest, PostgreSQL and tool versions; prove the real session/CSRF adapters, Prisma custom constraints, pg-boss/outbox transaction boundary and session forwarding through the edge. Reproduce a pinned Caddy/Coraza/CRS build, legitimate multipart handling and a blocking probe. Test encrypted-volume fail-closed startup on a disposable Linux environment. Record reproducible commands, failures and cleanup; any material substitution needs approval before freeze.

**B02 — Provider, privacy, custody and duty readiness**

Dependencies: none for document research; G2/G3 before corresponding external actions. Evidence: E17, E19, E22, E23.
- _Brief 2026/27:_ the demo-environment providers are chosen (BR05: Contabo EU, Backblaze B2 EU, UptimeRobot, healthchecks.io, Mailpit only), the Frankfurt preference is superseded, and the regulatory review is the GDPR/FERPA scenario baseline (N3, #38) rather than an Egyptian legal review. The cost inventory uses relative bands until the owner supplies the checkout total.
- Acceptance: produce a current complete candidate cost/processing inventory for VPS, backup/audit storage, mail, DNS/domain, uptime and CI. Keep Frankfurt preferred, not fixed. Identify actual operator/privacy contact and permissions; draft/review Arabic-and-English notices and rights handling. Record key custodian, separately recoverable copy, offline recovery authority and independent-person feasibility. An unanswered gate stays open; solo status is not a second approver or a legal clearance.

### M1 — secure foundation and identity

**B03 — Workspace, local services and test harness**

Dependencies: B01; G0. Evidence: E12, E21, E24.
- Acceptance: one pnpm workspace runs Next frontend, Nest API and separate worker with local PostgreSQL/mail capture/scanner services. Nest alone accesses the DB. Strict typing, deterministic builds, example configuration without secrets, lockfile and synthetic fixtures work from a clean checkout. Jest/Supertest use disposable real PostgreSQL; Playwright can run two isolated browser contexts. No production resources are created.

**B04 — Identity persistence, audit and outbox foundation**

Dependencies: B03. Evidence: E06, E12, E18.
- Acceptance: identity/session/grant/token schema has reviewed constraints and incremental migrations, separate runtime/migration credentials and no schema-owner runtime role. Sensitive mutation and mandatory audit/outbox insert share a transaction: forced audit failure rolls back the mutation. Audit records omit secret/body contents. Invalid scopes, duplicate identities and replayed request decisions fail under concurrent direct/service tests.

**B05 — Provisioning, passwords and bounded tokens**

Dependencies: B04. Evidence: E01, E07, E13.
- Acceptance: authorized invitation, activation, expiry and consume-once transitions work; no public registration. Store password hashes and action-token hashes, never plaintext permanent tokens. Purpose-bound invitation/reset/recovery paths reject reuse, expiry, wrong purpose and concurrent consumption. Generic failures, bounded attempts and persisted important counters avoid enumeration and trivial restart reset. Password reset cannot bypass MFA.

**B06 — MFA, sessions and CSRF**

Dependencies: B05. Evidence: E02, E03, E13, E17.
- Acceptance: password-only/enrollment-pending sessions cannot access learning resources. Encrypted TOTP seeds, replay-window checks and atomic recovery-code consumption survive concurrency tests. Session rotation, PostgreSQL persistence, cookie flags, 30-minute idle/12-hour absolute limits and five-minute sensitive-action freshness work. Missing/wrong session-bound CSRF token or disallowed origin fails on mutations including login/recovery; logout/recovery revoke sessions. No tokens in browser storage.

**B07 — Scoped authorization and immediate revocation**

Dependencies: B04, B06, B00. Evidence: E04, E05, E08.
- Acceptance: policy tests cover every approved permission/scope with allow and deny cases, including same-offering wrong student and cross-offering staff access. Current enrollment, teaching assignment, role validity, account state and conflicts are checked per request. Suspension, withdrawal and scope revocation take effect on subsequent requests, including SSR and downloads. Support/platform roles cannot browse academic records; senior titles grant no implicit permissions.

**B08 — Bootstrap and independent privilege approvals**

Dependencies: B07. Evidence: E06, E12, E22.
- Acceptance: one-time documented bootstrap has explicit provenance and is disabled afterward. Immutable role/scope requests expire; both actors must remain authorized at commit; same-person linked-account, self-grant, scope escalation and stale-policy attempts fail. Concurrent approvals cannot duplicate grants. Synthetic actors are labeled fixtures; no real independent-operation claim or solo fallback is permitted.

**B09 — Recovery and account lifecycle**

Dependencies: B05–B08. Evidence: E07, E17, E22.
- Acceptance: known-person verification and pre-established channel are recorded without collecting ID documents; privileged recovery cannot complete without independent authorized approval. Restricted expiring recovery state requires fresh password/MFA before access, revokes sessions/factors/codes as applicable and notifies the account. Suspension/closure and sign-out-everywhere work. Failure to establish independence leaves recovery held, not bypassed.

### M2 — academic vertical slice

**B10 — Organization, catalog, enrollment and teaching**

Dependencies: B07, B08. Evidence: E04, E05, E08, E12.
- Acceptance: university/faculty/department hierarchy, terms, courses and draft/open/closed/archived offerings use constrained migrations and authorized forms/API. Prevent hierarchy cycles and cross-offering joins. Enrollment/teaching changes preserve history and update required authority atomically. Moving an org/course does not silently broaden grants. Unassigned instructors and withdrawn students fail access tests.

**B11 — Private upload, scan and job lifecycle**

Dependencies: B04, B07, B10. Evidence: E09, E12, E13, E21.
- Acceptance: enforce PDF-only and at most 20 MiB with request/multipart overhead accounted for separately; reject malformed/type/path/symlink abuse and bound quotas. Private randomized storage transitions through receiving/quarantine/clean/rejected; no direct public path. Real ClamAV scans the exact hash. Scanner failure/staleness, worker retries and restart recovery never mark unscanned bytes clean; duplicate jobs are safe and cleanup handles abandoned uploads.

**B12 — Materials and announcements**

Dependencies: B10, B11. Evidence: E04, E05, E08, E09, E13.
- Acceptance: authorized staff publish only clean, correctly scoped PDF materials and bounded plain-text announcements. Lists/downloads recheck current authorization; rejected/quarantined files are inaccessible. Retired materials and archived offerings follow the documented state policy. Attachment headers and safe filename handling work; raw HTML/script content is not rendered as executable markup.

**B13 — Assignments, extensions and submission attempts**

Dependencies: B10, B11. Evidence: E04, E05, E10, E12.
- Acceptance: trusted completed-upload time controls deadline eligibility; per-student extensions match assignment/enrollment. Preserve attempt history and deterministically select the latest eligible clean attempt. Timely pending scans block premature publication; rejected attempts do not silently replace a clean attempt. Concurrency tests cover receipt/deadline/extension/scan changes, expected eligibility versions and forbidden ordinary post-publication deadline changes.

**B14 — Grade drafts and publication**

Dependencies: B13. Evidence: E05, E10, E11, E12.
- Acceptance: TA can draft but not publish; instructor cannot self-mark or cross scopes. Composite FKs bind revision to both grade and submission's exact assignment/enrollment, including direct invalid-write tests. Range checks, stale draft/revision rejection and shared eligibility locking hold under races. Maximum-score changes before first publication invalidate drafts for revalidation; any maximum-score change after first publication is rejected. Published history is immutable.

**B15 — Controlled grade amendments**

Dependencies: B08, B14. Evidence: E06, E11, E12.
- Acceptance: requester and independent eligible academic approver authorize the immutable exact proposed submission, score, feedback and reason against the expected current revision. Reject same-person/own-record approval, changed attempt, wrong assignment/student, stale or concurrent decision and out-of-range score. Commit only the approved new revision plus audit; no automatic reassociation or denominator-wide reassessment.

**B16 — Scoped reporting and oversight**

Dependencies: B10, B14, B15. Evidence: E04, E05, E08, E13, E18.
- Acceptance: implement the approved count/status and scoped enrollment/assessment reports, including any supported export path; individual grades require explicit permission. Lists, pagination, filters and exported/downloaded data do not leak other scopes. Minimize audit/oversight output and test small-cohort disclosure assumptions rather than treating all aggregates as anonymous. No unrestricted generic export feature is added.

**B17 — Notifications and retry-safe worker behavior**

Dependencies: B04, B05, B09, B11. Evidence: E01, E07, E12, E18, E21.
- Acceptance: invitations/recovery/security messages use local mail capture until external service approval. Transient secrets needed for delivery are encrypted and erased on delivery/expiry; no permanent secret-bearing outbox/log. Bound retries/timeouts, enforce configured outbound destinations and idempotency/reconciliation, and test crash/retry and expired-token mail. Announcements remain in-app; no blanket exactly-once delivery claim.

**B18 — English-first end-to-end frontend**

Dependencies: B09–B17. Evidence: E03–E11, E13, E24.
- Acceptance: student/staff/admin task flows, denied access, MFA/recovery, upload pending/rejection, grade publication/history and session-warning states are usable with keyboard/labels and clear errors. Next has no DB credentials/business-policy authority; session forwarding and private-response caching tests prevent cross-user leakage. Required Arabic notices also include English and support readable RTL notice sections; app-wide localization is not added. Test controls through actual browser requests, not just hidden buttons.

### M3 — hardening, deployment and operations

**B19 — Host, VPN and effective network isolation**

Dependencies: B01, B02, B03; G2. Evidence: E15, E16, E22.
- Acceptance: reproducible supported-Linux setup uses named key-only SSH, disabled root/password SSH, WireGuard-only SSH access, time sync, patching and provider/host filtering. An authorized external IPv4/IPv6 survey finds only intended web/redirect/VPN entry points; direct API/PostgreSQL/scanner/metrics/SSH are blocked. Test Docker publication behavior and administrative lockout recovery without exposing public SSH as a shortcut.

**B20 — Encrypted volumes and recoverable secret custody**

Dependencies: B01, B02, B19. Evidence: E17, E19, E22.
- Acceptance: DB and private files reside on the approved encrypted data volume. Reboot/absent mount fails closed without creating unencrypted fallback data. Manual unlock and restricted runtime-key loading work; independent protected recovery copies are available by the documented custody procedure, not inside the only encrypted backup. Test TOTP key IDs/rotation and recovery; never claim host-root resistance.

**B21 — TLS, WAF and browser boundary**

Dependencies: B01, B18, B19. Evidence: E03, E13, E14, E15.
- Acceptance: one-origin routing, trusted proxy chain, TLS, appropriate headers/CSP and HSTS readiness are verified with the pinned edge build. WAF blocks authorized attack probes but permits legitimate pages/auth/CSRF and full allowed PDF uploads without a broad upload exemption. Record inspection/body limits, CRS tuning and false positives; direct backend bypass remains closed.

**B22 — Reproducible release, restricted services and rollback**

Dependencies: B17, B18, B20, B21. Evidence: E12, E16, E21, E23.
- Acceptance: CI-built pinned images run with appropriate non-root users, restricted capabilities/mounts, no Docker socket/privileged containers and measured resource limits. Separate API/worker/migration/backup privileges work. External mail/uptime credentials and regions are approved before use. Minimal CI/provider credentials, manual release approval, health checks and a tested rollback/migration compatibility procedure are documented; rollback never silently destroys academic data.

**B23 — Audit export, retention and operational alerts**

Dependencies: B04, B17, B22; G3 for real accounts/data. Evidence: E18, E22, E23.
- Acceptance: sanitized correlated events and mandatory audit coverage work; five-minute off-host digest/checkpoint export detects lag/tampering limitations without claiming WORM. Enforce access-log 14-day/audit 90-day/backup 30-day limits and profile deletion 30 days after final assessed discussion once that date is known. Verify health/disk/queue/scanner/auth/backup/export alerts and off-host outage detection with a real delivery test. Secrets/document bodies do not appear in logs or alert payloads.

**B24 — Consistent backup and clean-host restore**

Dependencies: B09, B20, B22, B23. Evidence: E17, E19, E22.
- Acceptance: coordinated DB/accepted-file consistency point and hash manifest restore correctly; proposed 12-hour backup schedule monitors age against the 24-hour RPO, not upload completion. Test corruption/missing files, expiry and failed exports. A clean-host timed drill includes manual unlock, sessions/tokens/factors/pending approvals invalidation, real-account recovery holds and independent current-access/deletion reconciliation, including post-backup revocations. Record safe job replay and conditional four-hour RTO result; missing real independent authority leaves G3/G4 unmet rather than faking a pass with fixtures.

### M4 — verification and discussion readiness

**B25 — Security verification and findings remediation**

Dependencies: B18, B21–B24. Evidence: E01–E19, E21, E23.
- Acceptance: run unit/real-DB integration/browser suites plus static, dependency, secret and container scans. Authorized authenticated ZAP/manual abuse tests exercise all roles/scopes and critical races on disposable data. Link each selected ASVS requirement to exact code/config/test/evidence and justify exclusions. Review scanner findings, fix root causes, rerun affected tests and report no unresolved project-classified critical/high security findings; clean scan output alone is insufficient.

**B26 — Capacity and recovery-objective assessment**

Dependencies: B22–B25. Evidence: E19, E20.
- Acceptance: execute the frozen 500-account/50-active-user workload and five simultaneous bounded 20-MiB uploads; use the documented mixed workload and steady phase. Report endpoint p50/p95/p99, throughput, errors, client location, CPU/RAM/disk, scan wait/duration and worker concurrency. Ordinary API p95 target is at most one second without hiding failed/slow requests. Record restore/RPO results; if targets fail, report/resolve them through approved changes, not revised measurement exclusions.

**B27 — Incident, recovery and user guidance exercise**

Dependencies: B23–B26. Evidence: E07, E17–E19, E22, E24.
- Acceptance: rehearse compromised instructor, lost VPS and lost MFA scenarios; record containment, notification, key/recovery authority access, alert response and timeline. User guidance covers password managers/MFA/recovery codes/phishing/session revocation/synthetic-only uploads. Operator runbooks cover patching, rotation, rollback, unlock, recovery and deletion. Label author-run fixtures and actual human participation honestly; no 24/7 coverage claim.

**B28 — Final assessed handoff and discussion**

Dependencies: B00, B02, B25–B27; applicable G1–G4.
- Acceptance: replace required author/institution placeholders, reconcile actual rubric/dates and inventory every promised feature/control against delivered evidence. Reassess the 14 initial risks using measured findings, named actual responsibilities and explicit residual limitations. Include architecture, position/permission matrix, executable schema/migrations, versioned configuration, setup/runbooks and sanitized evidence. The author can explain request authorization, CSRF/MFA, grade races, WAF/host boundaries, recovery and legal limits without relying on agent assertions. No undeployed/failed item is marked delivered.

## 3. Critical path and parallel work

Core implementation path after G0: **B00 → B01 → B03 → B04 → B05 → B06 → B07 → B10 → B11 → B13 → B14 → B15 → B18**. B08/B09 are also prerequisites for the integrated approval/recovery workflows; the full dependency lists above govern, not this abbreviated path.

- B02 provider/privacy/custody work runs alongside document traceability, but external action waits for its gates. A cheaper provider does not clear legal processing requirements.
- B12 content, B16 reports and B17 notifications can proceed in parallel only after their dependencies; early feature UI accompanies backend work. Workers and frontend never become alternative authorization authorities.
- B19–B21 may overlap mature academic implementation after their listed prerequisites, but secrets/external actions remain gated. Security tests start with each slice, not only at B25.
- The author reviews integration and test evidence. If later authorized, agents can handle bounded synthetic-data implementation/research/review tasks; they cannot supply human independence, legal approval or invented test results. Nightly execution needs its own schedule/timezone/scope/budget authorization.

## 4. Definition of done and milestone exits

Every implementation item is done only when its acceptance criteria, allow/deny/failure cases and applicable race tests pass; migrations/configuration are repeatable; sanitized evidence records identify exact revisions/environment; related documentation is current; no new secret or real-data leak exists. Screenshots, mocked success or a merged branch alone are not proof. No commit/branch creation is implied by this planning deliverable.

| Milestone | Exit condition |
| --- | --- |
| M0 | B00–B02 dispositions recorded and G1 met; unresolved deployment gates remain explicitly gated, not relabeled resolved |
| M1 | B03–B09 pass locally with real PostgreSQL and synthetic identities; recovery/approval limitations documented |
| M2 | B10–B18 form working student/staff/admin browser flows with isolation, file/grade race tests and no placeholder feature pages |
| M3 | B19–B24 pass in the authorized environment; real-user access stays closed until G3 is satisfied |
| M4 | B25–B28 complete, G4 met and assessed claims match actual results; failed/open gates are stated, not concealed |

## 5. Remaining user-owned inputs

No more framework, ORM, queue or WAF-library preference questions are needed to prepare this plan. Research/compatibility evidence is engineering work after the applicable authorization.

1. Before submission: actual author/student/institution details; exact rubric and dates when announced. Marked placeholders remain until then. _The brief now supplies the criteria and the 13 December 2026 deadline (BR08); the author details are still needed._
2. Before real independent operations: Q61 confirms a trusted adult can participate; document their actual identity, confirmed duties/authority, eligibility/conflicts, availability and offline recovery role/procedure. Availability alone does not appoint an approver, confer academic/legal authority or establish key custody.
3. Before real-user hosting: actual operator/privacy contact and necessary institutional/legal permissions, including the reviewed bilingual notices and actual processing locations/recipients. _Not pursued under the 2026/27 brief (BR07)._
4. Before expenditure/external provisioning: approved accounts/providers and final invoice; no existing resources or automatic purchasing permission assumed. _Brief 2026/27: the owner buys the Contabo VPS and domain and creates the B2 and monitoring accounts; BR06 then authorizes agent hardening, synthetic deployment and external scanning of that host._
5. Local implementation authorization is granted by Q62. Before recurring agents: separate requested schedule and boundaries; Q62 does not grant a schedule.

The initial executable slice is B01 compatibility work supported by B00 traceability, followed by B03–B04 foundation—not a wide unattended build of all features at once. Partial local results do not close B00, the Linux encrypted-volume proof, scanner integration or the full foundation acceptance criteria.
