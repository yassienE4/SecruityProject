# Aegis LMS — verification, evidence, and initial risk register

**Status:** full evidence checkpoints remain planned. Partial local foundation checks were performed on 19–20 October 2026 and are recorded in [local foundation](local-foundation.md); they do not close any complete E01–E24 checkpoint. No risk-score reduction, performance target or recovery objective is claimed verified.

**Brief 2026/27 (recorded 1 November 2026):** the scenario is Simpsons University with a GDPR, FERPA and state-specific privacy compliance baseline ([ADR 0001](adr/0001-adopt-simpsons-university-scenario.md)). "VPS" in this document means the demo environment, a single Contabo VPS standing in for one data-center host. The severity band for scores 5–9 is now **Medium**; score ranges are unchanged. The standalone Risk Register and Treatment Plan (N4, #39) re-scores R01–R14 below and adds the Simpsons infrastructure, cloud, business-continuity and regulatory risks.

## Evidence record format

Each evidence record contains: ID, requirement/ASVS version-qualified ID where applicable, threat, control owner, implementation commit/image/configuration version, environment, preconditions, test procedure, expected result, actual result, timestamp, reviewer, sanitized artifact reference, and open finding.

Allowed statuses: `planned`, `implemented-unverified`, `passed`, `failed`, `not-applicable-with-reason`. Do not turn planned checklist rows into a claim of passing ASVS requirements. The [permission map](security/permission-map.md), [story/proposal acceptance map](security/acceptance-map.md) and [ASVS 5.0.0 applicability inventory](security/asvs-applicability.md) supply intended control/evidence mappings for issue #2. Their structural validation does not pass E01–E24 or resolve the remaining applicability/design and human gates before proposal submission.

## Evidence catalog

| ID | Required evidence / negative scenario | Milestone | Current status |
| --- | --- | --- | --- |
| E01 | Invitations expire/consume once; no public registration; generic auth failures; password hashing/attempt bounds | M1 | planned |
| E02 | Password-only/MFA-pending sessions cannot access courses; TOTP replay and concurrent recovery-code reuse fail | M1 | planned |
| E03 | Cookie flags, session fixation rotation, idle/absolute expiry, CSRF including login/recovery, origin checks | M1 | planned |
| E04 | Student A cannot read Student B's grades/submission through IDs, lists, exports or download routes | M1/M2 | planned |
| E05 | Instructor/TA cannot cross courses, self-mark, publish without authority, or retain revoked teaching access | M1/M2 | planned |
| E06 | Independent privilege approval; role/scope restrictions; two accounts linked to one person cannot self-approve | M1 | planned |
| E07 | Assisted recovery requires the agreed proof/approvers, fresh MFA, token expiry and notification; no email-only bypass | M1 | planned |
| E08 | Support/platform roles cannot browse academic records; explicit oversight/export permissions tested | M1/M2 | planned |
| E09 | PDF bounds/type/path controls; malformed/oversize files; scanner unavailable/stale; quarantined files cannot download | M2 | planned |
| E10 | Timely pending/rejected scans, extensions, multiple attempts, stale drafts, latest-clean selection, deadline/publication races and forbidden post-publication deadline changes | M2 | planned |
| E11 | Published-grade history, score limits, frozen published maximum score, prepublication maximum-score races/stale-draft invalidation, independent amendment bound to exact approved attempt/score/feedback, stale revision/concurrent approval rejection, same-offering wrong-student/wrong-assignment revision and amendment rejection | M2 | planned |
| E12 | Real PostgreSQL constraints/least privileges; parameterized queries; audit-write failure rolls back sensitive mutation | M2/M3 | planned |
| E13 | XSS/CSP, clickjacking, mass assignment, validation, SSRF/outbound limits, secret-free error responses | M2/M4 | planned |
| E14 | WAF blocks controlled attack probes and permits legitimate pages/login/20-MiB multipart traffic; no broad bypass | M3/M4 | planned |
| E15 | External IPv4/IPv6 port survey: HTTPS/redirect/VPN only; no direct API/DB/scanner/SSH; VPN access verified | M3 | planned |
| E16 | Host/container identity/capabilities/mounts, supported patches, trusted proxies and restricted CI/provider credentials | M3 | planned |
| E17 | Database/files at-rest volume, fail-closed startup, TOTP key custody/rotation, independent restore-key availability | M3 | planned |
| E18 | Sanitized structured logs, mandatory audit events, off-host digest checkpoints, forwarding lag and retention expiry | M3/M4 | planned |
| E19 | Consistent backups/RPO measured from consistency point, 30-day expiry, corruption/missing-file detection, clean-machine timed restore, held accounts and post-backup privilege/MFA/withdrawal revocation reconciliation | M3/M4 | planned |
| E20 | 500-account/50-active-user workload, five uploads, p95 ordinary API <=1s; errors/scan queues/resource usage reported | M4 | planned |
| E21 | CI unit/integration/E2E/static/secret/dependency/container results; authenticated dynamic tests and reviewed findings | M4 | planned |
| E22 | Incident tabletop including compromised instructor, lost VPS and lost MFA; operator alerts, key access and runbook decisions | M4 | planned |
| E23 | Provider cost/region/transfer map, operator/contact, privacy/retention/right-request review and Arabic-and-English notice content/presentation review. _Brief 2026/27: the review is against the GDPR/FERPA scenario baseline (N3), not Egyptian law_ | M0/M3 | planned |
| E24 | Keyboard/labels/status/session-warning flows, synthetic-only test data, clear setup and operator/user guidance | M4 | planned |

Use Jest and Supertest with disposable real PostgreSQL for service/API integration tests; include the actual queue/session adapters. Use Playwright for browser workflows and two-user/two-role access tests. Mock external email/scanner failure deterministically but also test a real ClamAV integration. ZAP must have an authorized authenticated context and safe test-data/reset procedure; perform destructive tests only on the project's disposable authorized environment.

## Workload specification to freeze before benchmarking

- Seed 500 synthetic accounts with realistic separate role/course scopes, offerings, submissions and grade history.
- Simulate 50 active sessions with a documented mix of reading materials/listing assignments (60%), reading own grades/announcements (25%), and authorized ordinary writes (15%). Record actual request rate, think time, session/MFA setup, dataset size and warmup.
- Report p50/p95/p99, throughput, non-success rates, saturation and resource pressure per endpoint class. Do not make the p95 pass by excluding slow ordinary requests or failures.
- Include five simultaneous 20-MiB bounded uploads; measure receipt latency, queue wait and scan duration separately. Set worker concurrency independently from upload concurrency.
- Run a proposed 15-minute steady phase after warmup, plus a longer resource-leak/disk-growth check if time permits. These test mechanics are an approved baseline under Q59, subject to validation, not completed results.
- Record client location/network to distinguish server/API time from client-to-data-center round-trip effects. For the demo environment, record the client location and the Contabo EU region; no region's latency superiority is assumed. (This replaces the earlier Cairo-to-Germany wording, superseded by ADR 0001.)

## Risk method and matrix

Frame assets/stakeholders and appetite, assess threats/vulnerabilities, respond by mitigation/avoidance/transfer/acceptance, and monitor after releases/incidents. Use NIST SP 800-39 with assessment guidance from SP 800-30 Rev. 1 [S04–S05]. The following ordinal scoring is a local coursework convention.

Likelihood anchors: **1 rare**, requires exceptional access/conditions; **2 unlikely**, constrained opportunity; **3 possible**, plausible under normal exposure; **4 likely**, common attack opportunity with weak controls; **5 very likely**, directly exposed/repeatable with little resistance.

Impact anchors: **1 negligible**, no meaningful confidentiality/integrity/availability loss; **2 minor**, isolated low-sensitivity disruption; **3 moderate**, material contained disclosure/disruption needing intervention; **4 major**, significant academic-record compromise or extended outage; **5 severe**, broad privileged compromise, widespread grade/data harm, or loss of recovery capability. Rate the highest material CIA/person/assessment impact, explain the context and avoid false probability precision.

Score = likelihood × impact. Bands: 1–4 Low (L), 5–9 Medium (M), 10–16 High (H), 17–25 Critical (C). Project bands do not override a concrete severe vulnerability merely because a numeric score is low.

| Likelihood \ Impact | 1 | 2 | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- |
| 5 | 5 M | 10 H | 15 H | 20 C | 25 C |
| 4 | 4 L | 8 M | 12 H | 16 H | 20 C |
| 3 | 3 L | 6 M | 9 M | 12 H | 15 H |
| 2 | 2 L | 4 L | 6 M | 8 M | 10 H |
| 1 | 1 L | 2 L | 3 L | 4 L | 5 M |

## Initial risk register

This is solo coursework. Technical work is provisionally assigned to the author, whose identifying details remain placeholders; specialized duty labels below do not mean additional staff have been appointed. Q61 confirms a trusted adult can participate in independent approvals, but actual appointment/eligibility/authority and offline recovery arrangements remain open, as does operator/privacy accountability. Synthetic test actors do not reduce the human-independence risk or satisfy a real deployment gate.

All inherent scores are **proposed initial judgments**, not measured incident frequencies. Residual likelihood/impact/score, evidence and owner acceptance remain **TBD after verification**, not automatically the expected improvement from a planned control.

| ID | Threat / asset and rationale | Inherent L×I | Treatment and evidence | Accountable duty | Residual / acceptance |
| --- | --- | --- | --- | --- | --- |
| R01 | Credential theft/account takeover; public login and sensitive accounts | 4×5=20 C | MFA, bounded attempts, secure recovery, revocation; E01–E03/E07 | Identity/security lead, named person TBD | Unverified / not accepted |
| R02 | Cross-student/course access; user-controlled resource identifiers | 4×5=20 C | Scoped default-deny policy, query/download/export checks; E04/E05/E08 | Backend lead, TBD | Unverified / not accepted |
| R03 | Grade tampering/conflicted approval; high academic integrity impact | 3×5=15 H | Revisioned grades, separate people, optimistic locking; E06/E11/E12 | Academic workflow owner, TBD | Unverified / not accepted |
| R04 | Malicious PDF, parser/scanner exploit or unbounded queue/disk use | 4×4=16 H | Private quarantine, bounds/quotas, isolated scan, no execution; E09/E14/E20 | File/operations owner, TBD | Unverified / not accepted |
| R05 | CSRF/XSS/session theft; browser trust boundary | 4×4=16 H | CSRF tokens/origin, output/CSP, cookie/session controls; E03/E13 | Web/backend lead, TBD | Unverified / not accepted |
| R06 | SQL injection or invalid cross-course references | 3×5=15 H | Parameterization, constraints, narrow DB grants; E12/E13 | Database/backend lead, TBD | Unverified / not accepted |
| R07 | Exposed DB/admin/container port despite host firewall | 3×5=15 H | Edge-only publishing, provider/host/VPN checks, IPv6 audit; E15/E16 | Host operator, TBD | Unverified / not accepted |
| R08 | VPS loss/ransomware or inconsistent backup; lost submissions | 3×5=15 H | Consistent encrypted off-host backup at least daily; proposed 12-hour schedule, consistency-point age monitoring and restore/key exercise; E17/E19 | Recovery operator, TBD | Unverified; 24h RPO/single-VPS trade-off agreed, not evidence of passing |
| R09 | Dependency/CI/secret compromise reaching deployment | 3×5=15 H | Pinned/reviewed builds, least CI grants, scans, provider MFA; E16/E21 | Release owner, TBD | Unverified / not accepted |
| R10 | Privileged host/provider attacker alters records/logs or steals resident keys | 3×5=15 H | Separate custody, restricted identities, off-host checkpoints, incident response; E17/E18/E22 | Host/security owner, TBD | Root bypass remains; acceptance pending |
| R11 | Personal-data processing/transfer without valid operator/legal arrangements | 3×4=12 H | Data map, operator/institution review, transfer and Arabic-and-English notice review; E23 | Actual operator/privacy contact, TBD | Deployment gate unresolved; bilingual notices approved, not yet delivered/reviewed. _Brief 2026/27: re-framed against GDPR/FERPA and re-scored in N4_ |
| R12 | Resource exhaustion/outage on shared single VPS | 4×3=12 H | Quotas, backpressure, resource limits, load test and external heartbeat; E16/E20/E22 | Host operator, TBD | No HA accepted; capacity still unverified |
| R13 | Recovery/social engineering bypasses mandatory MFA | 3×5=15 H | Known-person process, privileged dual approval, fresh MFA; E07/E22 | Support/security owner, TBD | Unverified / not accepted |
| R14 | Restore resurrects revoked privileges/deleted people or sends old recovery mail | 3×4=12 H | Tombstones, session/token invalidation, job reconciliation; E19 | Recovery/privacy owner, TBD | Unverified / not accepted |

## Acceptance and reassessment

- Reassess after architecture changes, significant dependency/configuration updates, security findings and the incident/restore exercise.
- Map each finding to affected requirement, severity, owner and retest. An agent-generated explanation does not close a finding.
- No unresolved project-classified critical/high vulnerability at release. A deliberate architecture limitation such as no HA must have a documented rationale/owner and must not disguise an exploitable unresolved high finding.
- Legal gates are not cleared by a numeric risk-acceptance signature. Do not claim an operator can accept away a binding requirement.
- Update residual ratings only with evidence; name the human accepting remaining risk. Separate hypothetical role owners from actual project accountability.
- Sanitize screenshots/reports/logs; never include real tokens, seed QR codes, backup keys or assessors' personal records in submitted evidence.
