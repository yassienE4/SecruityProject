# Aegis story, proposal and evidence traceability

Issue #2 / B00, 20 October 2026. Source: approved [parent specification](../specs/aegis-lms.md), [proposal](../proposal.md), [backlog](../implementation-plan.md) and [published ticket index](../tickets/aegis-lms.md). Stories use the parent's stable numbered inventory, not newly invented requirements. Ticket numbers below refer to `yassienE4/SecruityProject`; #1 is the parent. Tickets remain subject to their **live** blockers and acceptance criteria; this map does not change status or remove a human gate.

**Every row describes intended acceptance, with status planned.** [P rules and W workflows](permission-map.md) define action/resource/scope/relationship/conflict and representative negative/race/rollback tests. E identifiers refer to the existing [evidence catalog](../security-verification.md), not ASVS identifiers. No application behavior is claimed passed by validating this document.

## All 76 parent stories

| Story | Implementation tickets | B backlog | Permission / workflow | Intended acceptance obligation | Evidence |
| --- | --- | --- | --- | --- | --- |
| US01 | #5 | B05 | P05/P06 | Invited managed identity activates; public registration denies | E01 |
| US02 | #5 | B05 | P05/P06 | Expired, used and concurrently consumed activation links fail | E01/E12 |
| US03 | #5 | B05 | P06 | User chooses password; password-manager paste works; support never sees secret | E01/E24 |
| US04 | #6 | B06 | P01/P06 | MFA enrollment/verification precedes normal access; pending actor cannot read course | E02 |
| US05 | #6/#10 | B06/B09 | P06/P09/W05 | Single-use recovery codes and restricted assisted recovery; no MFA bypass | E02/E07 |
| US06 | #6/#10 | B06/B09 | P06/P09/W05 | Expiry, replay and concurrent recovery material reuse fail atomically | E02/E07/E12 |
| US07 | #7/#24 | B06/B18/B21 | P01/P03 | Idle/absolute expiry, warning and secure reauthentication work in browser | E03/E24 |
| US08 | #7/#10/#22 | B06/B09/B17 | P07/P33 | Sign out everywhere revokes all sessions; retry-safe security notification | E03/E07/E18 |
| US09 | #10/#23 | B09/B23 | P10/P34 | Suspension/closure deny next request while retaining required academic history | E07/E12/E23 |
| US10 | #10 | B09 | P08/P09/W05 | Known-person/pre-established-channel proof yields restricted recovery only | E07/E08 |
| US11 | #9/#10 | B08/B09 | P02/P09/W05 | Privileged recovery held without different eligible human; linked accounts fail | E06/E07 |
| US12 | #8/#12 | B07/B10 | P14/W01 | Only active enrolled offerings in list, count, detail and SSR | E04 |
| US13 | #14/#15 | B12 | P16/W01 | Enrolled student reads published material/announcements, not staff drafts | E04/E09 |
| US14 | #13/#14/#17 | B11/B12/B13 | P16/P20/W01 | Every private download checks current actor, relationship and clean state | E04/E05/E09 |
| US15 | #16 | B13 | P17 | Deadline rendered with explicit timezone, server UTC authoritative | E10/E24 |
| US16 | #16/#17 | B13 | P17/P19 | Effective student extension consistently drives receipt and eligibility | E10/E12 |
| US17 | #13/#17 | B11/B13 | P19/W07 | Single PDF ≤20 MiB; reject malformed/type/size abuse with safe UI status | E09/E10 |
| US18 | #13/#17 | B11/B13 | P19/W07 | Receipt only after complete bounded durable upload, not upload start | E09/E10 |
| US19 | #13/#17 | B11/B13 | P19/P33/W07 | Pending/accepted/rejected visible; scanner outage/staleness fails closed | E09/E10 |
| US20 | #17 | B13 | P19/W01 | Student sees own retained attempts/statuses and deterministic eligible attempt | E04/E10 |
| US21 | #17 | B13 | P19/W07 | Later pending/rejected attempt never erases earlier eligible clean attempt | E10 |
| US22 | #18/#19 | B14 | P23/W01 | Only own released grades/feedback reach API, list and SSR | E04/E11 |
| US23 | #19/#20 | B14/B15 | P22/P24/W03 | Immutable revision history; no silent overwrite or reassociation | E11/E12 |
| US24 | #8/#12/#24 | B07/B10/B18 | P03/W01 | Withdrawal denies next API/SSR/download/export without relogin | E04/E05 |
| US25 | #14/#15 | B12 | P15/P16 | Assigned instructor manages only scoped materials/announcements | E05/E09 |
| US26 | #16 | B13 | P17/P18 | Individual assignments carry bounded score and explicit deadlines | E05/E10/E11 |
| US27 | #16 | B13 | P17/W02 | Explicit student-specific extension permission, audit and shared lock | E05/E10/E12 |
| US28 | #17/#18 | B13/B14 | P20/P21/W02 | Draft references exact latest eligible clean attempt and current version | E05/E10/E11 |
| US29 | #18/#19 | B14 | P21/P22/W02 | Scoped TA drafts; publication and approval deny | E05/E11 |
| US30 | #16/#18/#19 | B13/B14 | P18/P21/P22/W02 | Eligibility/maximum-score change rejects stale draft until revalidated | E10/E11/E12 |
| US31 | #17/#19 | B13/B14 | P22/W02 | Publication waits for effective deadline and relevant timely pending scans | E10/E11 |
| US32 | #18/#19/#20 | B14/B15 | P02/P21/P24/W03 | Self-marking and self-amendment deny across linked-person accounts | E05/E06/E11 |
| US33 | #16/#19 | B13/B14 | P18/P22/W02 | First publication permanently freezes denominator; prepublication race serialized | E11/E12 |
| US34 | #20 | B15 | P24/W03 | Request immutable reason, revision and exact proposed attempt/score/feedback | E06/E11 |
| US35 | #20 | B15 | P02/P24/W03 | Independent eligible coordinator approves only exact same-student/assignment payload | E06/E11/E12 |
| US36 | #20 | B15 | P24/W03 | Stale revision, expiry and concurrent approval reject without duplicate result | E11/E12 |
| US37 | #11/#20 | B10/B15 | P04/P11/P24 | Archived offerings read-only except controlled independently approved amendment | E05/E11/E12 |
| US38 | #11 | B10 | P11 | Delegated hierarchy, terms, catalog and offerings remain distinct/constrained | E05/E08/E12 |
| US39 | #12 | B10 | P12/W01 | Registrar enrolls/withdraws explicitly; student/instructor membership escalation denies | E04/E05/E12 |
| US40 | #12 | B10 | P13 | Only delegated manager/registrar assigns teaching; title alone denies | E05/E06 |
| US41 | #11/#12/#17 | B10/B13 | P12/P14/P19 | Repeat has separate offering/enrollment; earlier results not overwritten | E04/E10/E12 |
| US42 | #21 | B16 | P25/W06 | Scoped counts/statuses without automatic student work/grade access | E08 |
| US43 | #21 | B16 | P26/W06 | Identifiable reports, pagination, filters and supported exports share row/field policy | E04/E05/E08/E13 |
| US44 | #14/#15 | B12 | P15/W06 | Content delegation publishes resources, never grants student-record browsing | E08/E09 |
| US45 | #8/#10 | B07/B09 | P08/W06 | Support status projection excludes coursework, feedback and grades | E07/E08 |
| US46 | #8/#21 | B07/B16 | P25/P31/W06 | Leadership receives approved aggregate subset, no superuser entitlement | E08 |
| US47 | #2/#8 | B00/B07 | P00/P25/P31 | Every finite position row maps to explicit subset or no extra access | E06/E08/E24 |
| US48 | #9 | B08 | P27/W04 | Immutable requested family/action/scope cannot be broadened after approval | E06/E12 |
| US49 | #9 | B08 | P28/W04 | Current requester/approver eligibility/delegation checked at commit | E06/E12 |
| US50 | #9/#20 | B08/B15 | P02/W03/W04 | Stable person linkage prevents two accounts simulating independence | E06/E11 |
| US51 | #9 | B08 | P32 | Signed one-time bootstrap establishes separate authorities then disables path | E06/E12/E22 |
| US52 | #8/#9/#28 | B07/B08/B23 | P29 | Delegated security events/containment, not default academic browsing | E06/E08/E18 |
| US53 | #8/#21/#28 | B07/B16/B23 | P30/W06 | Scoped minimized read-only audit; no mutation/coursework entitlement | E08/E18 |
| US54 | #4/#22/#28 | B04/B17/B23 | P04/P33 | Mandatory events contain minimized actor/action/outcome, never secret/body payload | E12/E18 |
| US55 | #4/#9/#19 | B04/B08/B14 | P04/W02/W04 | Forced required-audit failure rolls back sensitive domain mutation | E06/E11/E12 |
| US56 | #28 | B23 | P33 | Off-host digest checkpoints with export lag alert; no WORM/root-proof claim | E18 |
| US57 | #4/#13/#22 | B04/B11/B17 | P33/W07 | Outbox/deduplicated retries do not duplicate domain effects; no exactly-once mail promise | E09/E12/E18/E21 |
| US58 | #4/#13/#22 | B03/B11/B17 | P33 | Recover abandoned jobs; bound DB/outbound/shutdown waits and partial-startup cleanup | E12/E18/E21 |
| US59 | #13/#17/#28 | B11/B13/B23 | P19/P33/W07 | Scanner outage/staleness remains visible; no unverified download | E09/E10/E18 |
| US60 | #26/#27 | B19/B21/B22 | P32 | External IPv4/IPv6 probe only intended edge/VPN; internal ports inaccessible | E15/E16 |
| US61 | #26 | B19 | P32 | Named key-only SSH through VPN; root/password SSH disabled | E15/E16/E22 |
| US62 | #25/#27 | B20/B22 | P32/W08 | LUKS2 absent/unmounted volume refuses startup with no plaintext fallback | E17 |
| US63 | #3/#25/#30 | B02/B20/B24 | P32/W08 | Actual separate custody, versioned keys and independently recoverable copies | E17/E19/E22 |
| US64 | #29/#30 | B24 | P32/W08 | Coordinated DB/accepted-file manifest encrypted off-host, verified consistent point | E17/E19 |
| US65 | #30 | B09/B24 | P32/P34/W08 | Restored accounts held; post-backup identity/access/deletion and job reconciliation | E07/E19/E23 |
| US66 | #28 | B23 | P33 | Health/queue/scanner/disk/backup/audit alerts and off-host total-outage check | E18/E19/E22 |
| US67 | #32 | B26 | P32 | Measure specified load, p95/errors/scan queues and timed RPO/RTO honestly | E19/E20 |
| US68 | #27/#31 | B22/B25 | P32 | Reproducible restricted builds, scans, release/rollback procedures and reviewed findings | E16/E21 |
| US69 | #3/#23/#33 | B02/B23 | P34 | Real operator/contact/rights and processing review before adult evaluator access | E23 |
| US70 | #3/#23/#33 | B02/B18/B23 | P34 | Required Arabic notice with English alongside, reviewed content/presentation | E23/E24 |
| US71 | #6/#7/#13/#24/#35 | B18/B28 | P01/P06/P19 | Keyboard/labels/errors/MFA/upload/session states usable, English-first | E03/E09/E24 |
| US72 | #23/#28/#29/#30 | B23/B24 | P34/W08 | Expiry/deletion covers local/exported/restored data and justified retained references | E18/E19/E23 |
| US73 | #2/#31/#35 | B00/B25/B28 | P00 | Commitment→ticket→permission/control→test→sanitized evidence; gaps remain visible | E04/E05/E06/E07/E08/E23/E24 |
| US74 | #2/#31/#34/#35 | B00/B25/B27/B28 | P00 | NIST framing/assessment/treatment/monitoring, local 5×5 risk register/reassessment | E21/E22/E24 |
| US75 | #2/#3/#33/#35 | B00/B02/B28 | P00/P32/P34 | Accurate placeholders, unknown rubric/dates and human/legal/provider gates retained | E17/E23/E24 |
| US76 | #30/#34/#35 | B24/B27/B28 | P32/W08 | Reproducible setup/user/operator/incident/recovery guidance and discussion pack | E19/E22/E24 |

## Approved proposal commitments beyond individual stories

Each row inventories a proposal section; linked backlog owners must preserve its entire approved scope, not just the example below. The parent implementation decisions and non-goals remain authoritative where the older proposal differs. In particular Q55 requires Arabic **and** English notices, not English-only notices.

**Brief 2026/27:** where a row below names the Egyptian regulatory context, a single VPS as the target, real evaluator access or approximate dates, [ADR 0001](../adr/0001-adopt-simpsons-university-scenario.md) and decisions BR01–BR10 supersede it: Simpsons University, a GDPR/FERPA/state-specific compliance baseline, an on-prem data center for scenario production with the VPS as the demo environment, synthetic-only access, and a 13 December 2026 deadline. The rows' non-conflicting obligations stand; anything not delivered is reported as a disclosed limitation.

| Commitment | Approved proposal section and acceptance obligation | Tickets | B backlog | Evidence |
| --- | --- | --- | --- | --- |
| C01 | §1 Purpose: limited assessed synthetic LMS; eight assessed security layers; no certification/production/compliance assertion | #2/#31/#33/#35 | B00/B25/B28 | E21/E23/E24 |
| C02 | §2 Functional boundary: managed accounts, individual PDF assessment, finite roles; exclude public registration, online exams, plagiarism, finance/HR/health modules and live student data | #2/#5/#13/#16/#35 | B00/B05/B11/B13/B28 | E01/E09/E24 |
| C03 | §3 Architecture: pnpm TypeScript modular monolith; Next/React semantic HTML/simple CSS renders only; Nest Express-adapter REST/OpenAPI business/permission/DB authority; separate restricted worker; PostgreSQL/Prisma with reviewed SQL; one HTTPS Caddy/Coraza/CRS origin; no bypass routes | #4/#8/#24/#27 | B01/B03/B04/B07/B21/B22 | E03/E12/E13/E14/E15/E21 |
| C04 | §4 Stack/provider: supported pinned Next/Nest/Node/PostgreSQL and real compatibility spikes; single supported Ubuntu LTS Docker VPS; candidate x86 8 GiB/~4 shared vCPU/≥80 GB, German region preference not promise; provisional US$30/month ceiling excluding domain including taxes/IP/storage/mail; restic encrypted repository with B2 EU preferred research candidate/Storage Box alternative, Resend mail candidate, project-owned domain/DNS and ACME; no provider or registrar selected/approved | #3/#4/#25/#26/#27/#32 | B01/B02/B03/B19/B20/B22/B26 | E14/E16/E17/E19/E20/E21/E23 |
| C05 | §5 Roles/governance: finite title map, default deny, scoped permissions, immediate revocation, person conflicts, immutable independent approvals, disabled one-time bootstrap; actual authority not synthetic role labels | #2/#8/#9/#10/#12/#21 | B00/B07/B08/B09/B10/B16 | E04/E05/E06/E07/E08 |
| C06 | §6 Academic data: constrained hierarchy/catalog/term/offering/repeats, enrollment/teaching; multiple attempts; complete receipt and effective deadlines; latest eligible clean attempt; lock/version races; frozen published denominator; exact revisioned independently approved amendments; archived read-only | #11/#12/#16/#17/#18/#19/#20 | B10/B13/B14/B15 | E04/E05/E10/E11/E12 |
| C07 | §7.1 Browser: session-bound CSRF and origin checks including login/recovery; output encoding, CSP/clickjacking, safe downloads/cache, no secrets in browser storage, validation and accessible UI | #7/#13/#14/#24/#31 | B06/B11/B12/B18/B21/B25 | E03/E09/E13/E14/E24 |
| C08 | §7.2 Identity/server: benchmarked Argon2id/concurrency/upgrade, local compromised-password check, no periodic expiry/security questions, password-manager support; otplib TOTP/AES-256-GCM identity-bound seed protection/replay prevention; hashed purpose-bound one-time material; express-session/connect-pg-simple PostgreSQL sessions, HTTPS __Host- Secure/HttpOnly/Path=/no-Domain/SameSite=Lax cookies, 30-min idle/12-h absolute/5-min fresh MFA; csrf-sync; restricted independently approved recovery; validation/mass-assignment/SSRF/outbound timeout controls | #4/#5/#6/#7/#8/#10/#22/#24/#31 | B01/B04/B05/B06/B07/B09/B17/B21/B25 | E01/E02/E03/E07/E12/E13/E17 |
| C09 | §7.3 Database/files/keys: UUIDs not permissions; same-student/assignment composite FKs; UTC timestamptz; restricted API/worker/migration/backup DB identities; PDF ≤20 MiB, quotas/random private paths/safe headers, exact-hash isolated ClamAV; fail-closed encrypted volume; separated recoverable keys | #4/#13/#17/#20/#25/#29/#30 | B04/B11/B13/B15/B20/B24 | E09/E10/E11/E12/E17/E19 |
| C10 | §7.4 Host/network: named patched non-root least-capability services, no privileged/Docker-socket access, limits/read-only roots where compatible, trusted proxy rules; VPN-only key SSH; external IPv4/IPv6 verification; reproducible WAF build/legitimate multipart and attack tests, no upload-wide bypass | #4/#24/#25/#26/#27/#31 | B01/B19/B20/B21/B22/B25 | E14/E15/E16/E17/E21 |
| C11 | §7.5 Users/logging/incident: training/account duties; atomic audit/outbox, secret-free Pino correlation events, protected revisions; integrity-checkable off-host batches proposed 5-min cadence with lag alerts; monitor resources/jobs/scanner/backup age and off-host outage; no WORM/24×7 claim | #4/#22/#28/#34/#35 | B04/B17/B23/B27/B28 | E12/E18/E22/E24 |
| C12 | §8 Reliability: idempotent jobs, bounded retries/shutdown, recover abandoned work; consistent encrypted backup ≥daily with proposed 12-h margin, 30-day expiry; consistency-point RPO ≤24h and timed clean-host RTO ≤4h; held restored access/secret/job reconciliation; 500 accounts/50 active/five uploads/ordinary API p95 ≤1s, measured client location/errors/resources; no HA | #4/#13/#22/#28/#29/#30/#32 | B03/B11/B17/B23/B24/B26 | E12/E18/E19/E20/E21 |
| C13 | §9 Verification/risk: exact ASVS 5.0.0 applicability, NIST SP 800-39/SP 800-30 Rev.1 method and local likelihood×impact 5×5; preserve R01–R14; GitHub Actions/Jest/Supertest/real-DB/Playwright/k6 and Semgrep/Gitleaks/Trivy/dependency scans plus authenticated ZAP/manual tests; verify registry/CI availability/limits; no unresolved classified critical/high findings at release; evidence-based residual ratings with named human acceptance only | #2/#31/#32/#34/#35 | B00/B25/B26/B27/B28 | E01/E02/E03/E04/E05/E06/E07/E08/E09/E10/E11/E12/E13/E14/E15/E16/E17/E18/E19/E20/E21/E22/E23/E24 |
| C14 | §10 Privacy: actual institutional/legal/overseas-processing review including every recipient/provider; invited adults only; no sensitive/live student data/analytics/session replay; reviewed Arabic+English notices/contact/rights; access logs 14 days/audit 90 days/backups 30 days; profiles removed/access closed 30 days after final discussion unless explicit extension; no consent-as-universal-transfer-permission | #3/#23/#28/#29/#30/#33 | B02/B23/B24 | E18/E19/E23 |
| C15 | §11 Milestones/evidence: M0–M4 dependencies and exit evidence, real author/student/institution/operator placeholders, unknown rubric/exact dates and lecturer position-inventory acceptance; no invented deadlines or measured targets | #2/#3/#31/#32/#33/#34/#35 | B00/B02/B25/B26/B27/B28 | E21/E22/E23/E24 |
| C16 | §12 Planning boundary: Q59/Q60 design/backlog and Q62 local synthetic execution only; no purchase/provision/deploy/real users/recurring agents without applicable authorization; G1–G4/O01–O10 remain open where unresolved | #2/#3/#26/#27/#33/#35 | B00/B02/B19/B22/B28 | E17/E23/E24 |

## Backlog to published execution ticket crosswalk

Splitting a B item across tickets does not remove its shared acceptance criteria. All B00–B28 are represented; #4 includes partial existing foundation but must not claim all B01/B03/B04 complete from historical checks.

| Backlog | Published execution tickets |
| --- | --- |
| B00 | #2 |
| B01 | #4/#24/#25 |
| B02 | #3/#33 |
| B03 | #4 |
| B04 | #4 |
| B05 | #5 |
| B06 | #6/#7 |
| B07 | #8 |
| B08 | #9 |
| B09 | #10 |
| B10 | #11/#12 |
| B11 | #13 |
| B12 | #14/#15 |
| B13 | #16/#17 |
| B14 | #18/#19 |
| B15 | #20 |
| B16 | #21 |
| B17 | #22 |
| B18 | #5/#6/#7/#10/#11/#12/#13/#14/#15/#16/#17/#18/#19/#20/#21/#23/#24 |
| B19 | #26 |
| B20 | #25 |
| B21 | #24/#27 |
| B22 | #27 |
| B23 | #23/#28 |
| B24 | #29/#30 |
| B25 | #31 |
| B26 | #32 |
| B27 | #34 |
| B28 | #35 |

## Brief 2026/27 ticket crosswalk

The 2026/27 brief added N1–N8 under #1 on 1 November 2026. They extend the existing obligations rather than replacing them; the B items and E checkpoints below are the closest existing owners. #33 is closed as not planned, so its share of B02, C14 and US69/US70 is reported as a disclosed limitation: there is no real evaluator access.

| Slice | Ticket | Brief deliverable and obligations extended | B backlog | Evidence |
| --- | --- | --- | --- | --- |
| N1 | #36 | Working docs and app copy name Simpsons University and the GDPR/FERPA baseline; superseded statements marked; Medium severity band (C01/C14/C15) | B00/B28 | E23/E24 |
| N2 | #37 | Simpsons University demo dataset: 500 scoped synthetic accounts for the demo and load test (C12, US67) | B26 | E20/E24 |
| N3 | #38 | Scenario baseline and GDPR/FERPA/state-law mapping with labelled assumptions (C14) | B02 | E23 |
| N4 | #39 | Risk assessment and standalone Risk Register and Treatment Plan: R01–R14 re-scored plus Simpsons risks, Medium band, fictional risk owners (C13, US74) | B00/B28 | E21/E22 |
| N5 | #40 | Mitigation plan for Critical, High and Medium risks; data-center, cloud and business-continuity recommendations (C04/C10/C12) | B19/B24/B27 | E15/E19/E22 |
| N6 | #41 | Learning outcomes 1 and 2: critical evaluation of authentication, encryption and assessment approaches (C08/C09/C13) | B28 | E02/E17/E21 |
| N7 | #42 | Security Evaluation Report structured by the brief's criteria, with disclosed limitations (C15, US73/US75) | B28 | E21/E23/E24 |
| N8 | #43 | Presentation and recorded demo of the synthetic demo environment (US76) | B28 | E24 |

## Evidence execution and honest gaps

For each implemented workflow, create sanitized records using the full evidence format in `docs/security-verification.md`: requirement/story/P/W/ASVS IDs, threat, owner, exact commit/image/config revision, environment, preconditions, procedure, expected/actual result, timestamp, reviewer, artifacts and open findings. “Planned” is not “passed”; document-check results only demonstrate mapping structure, not security behavior. Use real PostgreSQL for constraints, atomic rollback and concurrency; isolated synthetic browser actors for UI/SSR. Repeatable migrations/config, allow/deny, replay/races and audit rollback belong in their implementing tickets, not a fixture-only B00 success claim.

- **GAP01 — supplied rubric and dates:** _Brief 2026/27: the marking criteria and the 13 December 2026 deadline are now supplied (BR08); the lecturer's finite-position/ASVS interpretation is still unconfirmed._ Originally: actual marking rubric, exact due date/milestones and lecturer's finite-position/ASVS interpretation are not available. #35/B28 owns incorporation; this map is not assessed-proposal freeze. Exact dates must not be invented.
- **GAP02 — human and legal readiness:** author/student/institution **[TO BE PROVIDED BEFORE ASSESSED SUBMISSION]**, actual operator/privacy contact **[TO BE CONFIRMED WITH THE INSTITUTION]**, actual independent approvers/custodians and reviewed notices/processing permissions remain #3/#33 gates. Risk acceptance, synthetic accounts or labels cannot clear them. _Brief 2026/27: #33 is closed as not planned, so the real-user gates are not opened; they stay as disclosed limitations._
- **GAP03 — implementation/evidence:** all mapped workflows and full E01–E24 checkpoints remain planned. Historical partial local tests are only [foundation evidence](../local-foundation.md). Real scanner, fully integrated TLS/WAF, encrypted Linux volume, external exposure, restore and capacity must still be proven in their tickets.
- **GAP04 — selected-standard detail:** consult the ASVS applicability gap register before declaring O06 resolved or an L2 subset implemented; selected requirements may require explicit downstream design decisions and tests beyond the terse original ticket text. Unselected L3 is not a claim of inapplicability or permission to drop an independently approved commitment.
- **GAP05 — residual risk:** keep NIST framing→assessment→response→monitoring and the existing local 5×5 anchors/bands unchanged (1–4 Low, 5–9 Medium, 10–16 High, 17–25 Critical; the 5–9 band was called "moderate" before the 2026/27 brief). R01–R14 and O01–O10 are not closed here; residual scores/owner acceptance stay unverified/TBD. Single-host, privileged-root and recovery-person dependencies remain disclosed limitations.

No missing story, proposal section, B item or E checkpoint is intentionally omitted. Semantic completeness still requires reviewer judgment; the executable checker cannot certify the correctness of a policy or a legal decision.

## Repeatable local mapping checks

The [local validation record](mapping-validation.md) records this mapping revision's environment, checks, artifact hashes, automated review and remaining limits separately from E01–E24 workflow evidence.

From the repository root with the pinned Node/pnpm toolchain:

```sh
pnpm check:acceptance
pnpm test:acceptance
```

The checker compares all 76 source story IDs, proposal commitments, B00–B28, published ticket references, E01–E24, P/W references and the full pinned ASVS ID/level inventory. Mutation tests prove it rejects missing/duplicate mappings, nonexistent references, invented ASVS IDs and planned requirements relabeled passed. It does not execute an authorization policy or upgrade any checkpoint status. `--root` supports isolated copied-document fixtures without altering live artifacts.

To additionally verify upstream provenance, download the exact official source identified in the ASVS appendix to a local temporary path, then run:

```sh
pnpm check:acceptance --standard /absolute/path/to/OWASP_ASVS_5.0.0_en.flat.json
```

This validates the complete source byte hash and ID/level/section tuples, not a mutable “latest” version. Ordinary checks require no network or external account. Re-run semantic review after changing source commitments or applicability, even if structural checks pass.
