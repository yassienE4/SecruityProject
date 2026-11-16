# Aegis LMS — secure university LMS implementation specification

**Module:** KH6000CMD-Security  
**Specification date:** 20 October 2026  
**Author / student code / institution:** [TO BE PROVIDED BEFORE ASSESSED SUBMISSION]  
**Actual operator / privacy contact:** [TO BE CONFIRMED WITH THE INSTITUTION]  
**Delivery:** solo coursework; due **13 December 2026** under the 2026/27 brief (see "Brief 2026/27 alignment"; the approximate-December wording elsewhere is superseded)  
**Testing seams:** confirmed by the user on 20 October 2026  
**Intended tracker:** GitHub Issues in yassienE4/SecruityProject, per the user's explicit publication instruction; intended triage label `ready-for-agent`

**Publication status:** published and verified on 20 October 2026 as GitHub issue #1: https://github.com/yassienE4/SecruityProject/issues/1; `ready-for-agent` applied; downstream Linear synchronization not independently verified

This specification synthesizes the approved design and Q1–Q62 decisions. It is not a new proposal, a claim that all features exist, or permission to provision infrastructure. Q62 authorizes local compatibility checks, implementation and tests using synthetic data only. Publishing this specification to the issue tracker does not authorize purchases, external provisioning/deployment, real-user access or persistent agent schedules. The intended triage label applies to implementation within those boundaries; human-gated work remains gated.

## Brief 2026/27 alignment

**Recorded:** 1 November 2026. **Source:** the KH6000CMD 2026/27 assignment brief (handed out 27 October 2026, due **13 December 2026** on Moodle, individual, 100% of the module mark). **Decision record:** [ADR 0001](../adr/0001-adopt-simpsons-university-scenario.md); vocabulary in [`docs/coursework/GLOSSARY.md`](../coursework/GLOSSARY.md).

The brief changed after this specification and the Milestone-1 proposal were written. **Where this section conflicts with the rest of the specification, this section wins.** Every proposal commitment that does not conflict with the brief still stands. The submitted Milestone-1 proposal stays frozen as a historical record. The report explains each change instead of rewriting it.

### Scenario and compliance

- Aegis LMS is the LMS of **Simpsons University**, a fictional mid-sized university whose location is not stated. The author writes as its **CISO**. This replaces "one fictional Egyptian university".
- The **compliance baseline** is **GDPR, FERPA and applicable state-specific privacy laws**, which the brief makes mandatory. This replaces the Egypt PDPL baseline and the earlier "do not assert GDPR/FERPA" rule. No certification or verified compliance is claimed.
- The implemented Arabic-and-English notices stay as a feature but are no longer driven by an Egyptian legal requirement.
- **Labelled baseline assumptions:** about 12,000 students and 1,000 staff; one main on-prem data center; the 1 TB of storage about 90% used, with data growing about 25% a year; EU-only cloud regions. The brief gives no budget, so costs use relative bands (Low, Medium, High) backed by indicative public list prices.

### Scenario production versus the demo environment

- **Scenario production:** Aegis LMS is a **critical workload** in the expanding on-prem data center. Cloud carries **non-critical workloads** only: **encrypted backup copies** (ciphertext only, with the keys on-prem), uptime monitoring and alerting. The **recovery site** is an EU cloud "pilot light". It runs Aegis LMS only after a formally declared disaster, for a limited time, and is the single documented exception. The proposal's controls (VPN-only administration, LUKS2, Coraza WAF, restic, segmentation) carry over as data-center design. The single VPS with no high availability is no longer the target architecture.
- **Demo environment:** one **Contabo Cloud VPS 4** (4 vCPU, 8 GB, 100 GB SSD) in an EU region, on a 1-month prepaid term, running Ubuntu 24.04 LTS. It stands in for one data-center host. The owner purchases it and adds a dedicated agent SSH key that can be revoked afterwards. The owner authorized hardening, synthetic deployment and external security scanning of that host on 1 November 2026. Contabo's VNC console is the documented lockout recovery path.
- Supporting services:
  - A cheap project-owned domain with DNS-only records and Let's Encrypt.
  - Mailpit only (reachable over WireGuard, no external email delivery).
  - restic and the audit export to **Backblaze B2 EU**, a separate provider, using a key restricted to one bucket.
  - **UptimeRobot** for HTTPS checks and **healthchecks.io** for backup and export heartbeats.
  - **GitHub Actions** CI on the private repository, with manual deploy approval.
- The public demo holds synthetic accounts only: no registration, `noindex`, and no marker logins. Real evaluator access (#33) is **not planned**.
- The clean-host restore runs on a **local Linux VM**.

### Deliverables and marks

| Brief deliverable / criterion | Weight | Where it is delivered |
| --- | --- | --- |
| Risk assessment | 25% | N3 scenario baseline, N4 risk assessment |
| Mitigation plan and data-center/cloud recommendations | 20% | N5 |
| Build web application | 20% | Closed slices #2, #4–#25, plus N2 demo dataset |
| Security testing (vulnerability scanning, code review) | 20% | #31 |
| Presentation and reporting | 15% | N7 report, N8 presentation |
| Risk Register and Treatment Plan | — | N4 (.xlsx, about 26 risks) |
| All code files | — | Repository archive with N7 |
| Learning outcomes 1 and 2 (critical evaluation) | — | N6 |

- **Risk method:** NIST SP 800-39 / 800-30 r1 with the local 5×5 matrix. The severity bands are now **Low (1–4), Medium (5–9), High (10–16) and Critical (17–25)**, with "Moderate" renamed "Medium". The mitigation plan covers Critical, High and Medium. Keep R01–R14, re-scored, and add about 12 Simpsons infrastructure, cloud, business-continuity and regulatory risks. **Risk owners** are named fictional Simpsons roles, not real appointments.
- **Security testing:**
  - Tools: OWASP ZAP (baseline and authenticated full scan), Semgrep, Trivy, Gitleaks and `pnpm audit`, plus a manual code review against the selected ASVS 5.0.0 requirements and the OWASP Top 10, written up as a findings table.
  - Re-run and re-record the 21 missing evidence logs, marked as captured later, and add a `pnpm check:evidence` guard.
- **Report:** a .docx and PDF structured by the brief's marking criteria. APA 7th edition referencing, an AI-assistance statement, and no fixed length.
  - The author writes and owns the analytical argument.
  - Agents supply code, evidence, tables, diagrams, outlines and draft sections for the author to revise.
- **Presentation:** a 12–15 slide .pptx with an embedded 3–4 minute recorded demo as a fallback.

### Schedule

Work report-first: N3–N6 first, then #31, then the remaining infrastructure, then N7–N8. **Code and testing freeze: 29 November 2026. Full draft: 6 December 2026. Submit by 11 December 2026.** Infrastructure priority:

- **Must-have:** #26, #27, #29, #31.
- **Should-have:** #28 (reduced), #30 (local VM restore), #32 (k6 at 50 sessions).
- **Could-have:** #34 (two tabletop exercises plus a ransomware-and-restore drill).

Anything unfinished at the freeze becomes a **disclosed limitation** in the report.

## Problem Statement

Students and university staff need a reliable LMS that makes ordinary learning and administration straightforward without exposing academic records, weakening account recovery or giving powerful job titles unrestricted access. The coursework specifically assesses security across application code, client requests, server requests, database configuration, files, users, hosting infrastructure and the network—not elaborate graphics or AI.

The author must also explain and demonstrate the system's architecture, university position-to-role mapping, privileges, relational schema, deployment stack, risk method, logging, intended regulatory treatment and operational recovery. Every commitment in the assessed proposal needs an implementation and verifiable evidence by final handoff. A design document, a clean dependency scan or a successful login page cannot substitute for those results.

A partial local foundation already exists. Authentication, academic workflows and production safeguards are not yet implemented. The remaining work needs one coherent specification that preserves the agreed security boundaries, concurrency rules, human approval requirements and unresolved deployment gates instead of silently weakening them to make implementation easier.

## Solution

Build **Aegis LMS** for **Simpsons University** (superseding "one fictional Egyptian university"; see "Brief 2026/27 alignment"), using synthetic academic identities, courses, submissions and grades. Use an English-first, accessible interface, with Arabic-and-English notices where required. When separately authorized and the applicable gates are satisfied, restrict real evaluator access to invited adults; do not admit real students or process real academic records. _Brief 2026/27: real evaluator access (#33) is not planned; the publicly reachable demo environment holds synthetic accounts only._

Deliver a modular application consisting of a Next.js frontend, an authoritative NestJS REST backend, a separate background worker and PostgreSQL. Deploy through Docker Compose to one hardened Linux VPS behind a self-hosted Caddy/Coraza/OWASP CRS edge. Keep academic authorization in NestJS, private files behind authorized downloads, and security-critical actions transactional and auditable.

Provide managed accounts with mandatory MFA, scoped permissions, independent privileged approvals, catalog and offering administration, enrollment, teaching assignments, materials, announcements, individual PDF assignments, submission history, grade publication, controlled amendments and scoped reporting. Complete the operational boundary with encrypted data storage, restricted administration, monitoring, off-host evidence export, consistent encrypted backups, tested restoration and user/operator guidance.

Deliver through the existing dependency-ordered B00–B28 backlog and M0–M4 milestones. Treat security and recovery figures as acceptance targets until measured. Preserve explicit limitations, including the single-host architecture, independent-person dependencies and open legal/provider decisions.

## User Stories

### Account access and recovery

1. As an invited student or staff member, I want to activate a university-managed account, so that I can access the LMS without public self-registration.
2. As an invited user, I want activation links to expire and work only once, so that a forwarded or old link cannot repeatedly create access.
3. As a user, I want to choose my own password using a password manager, so that support staff never need to know or select it.
4. As a user, I want mandatory MFA enrollment and verification before normal access, so that password theft alone does not expose learning records.
5. As a user, I want single-use recovery codes and a clear assisted-recovery process, so that losing a factor does not require an insecure bypass.
6. As a user, I want expired, reused or concurrently replayed recovery material to fail, so that recovery cannot be exploited to take over my account.
7. As a user, I want understandable session-expiry warnings and secure reauthentication, so that I can protect my account without confusing access failures.
8. As a user, I want to sign out everywhere and receive relevant security notifications, so that I can respond when I suspect account compromise.
9. As a departing or suspended user, I want my access terminated without erasing protected academic history, so that account lifecycle and academic integrity remain separate.
10. As a support officer, I want known-person recovery procedures with restricted recovery state, so that helping a user does not grant me unrestricted account access.
11. As a privileged user, I want recovery to require the designated independent authority, so that one compromised operator cannot silently recover a powerful account.

### Student learning and assessment

12. As a student, I want to see only my currently authorized offerings, so that I can find my learning activities without seeing another student's courses or records.
13. As a student, I want to read published materials and announcements, so that I can follow course requirements and updates.
14. As a student, I want private, authorized downloads, so that knowing a file identifier or storage name does not expose coursework.
15. As a student, I want assignment deadlines shown with an explicit timezone, so that I can understand when the server will accept my submission.
16. As a student with an approved extension, I want my effective deadline reflected consistently, so that I am assessed against the correct cutoff.
17. As a student, I want to submit a single PDF of at most 20 MiB per attempt, so that submission requirements are predictable and bounded.
18. As a student, I want confirmation only after the complete upload has been stored, so that starting an upload before the deadline does not falsely imply timely receipt.
19. As a student, I want visible pending, accepted and rejected scan states, so that I know whether an uploaded document can be used for assessment.
20. As a student, I want all retained attempts and their statuses shown, so that I can understand which document is eligible and what happened to later uploads.
21. As a student, I want a later pending or rejected attempt not to erase my earlier clean submission, so that unsuccessful replacement uploads do not silently remove valid work.
22. As a student, I want to see only my released grades and feedback, so that drafts and other students' records remain private.
23. As a student, I want published grade changes to have a controlled history, so that my result cannot be silently overwritten or attached to different work.
24. As a withdrawn student, I want access changes applied on subsequent requests, so that a previously open tab or remembered URL does not retain unauthorized access.

### Teaching and academic decisions

25. As an instructor, I want to manage materials and announcements only in assigned offerings, so that teaching authority remains scoped.
26. As an instructor, I want to create individual assignments with clear maximum scores and deadlines, so that students and markers share the same assessment rules.
27. As an authorized academic actor, I want to record student-specific extensions, so that legitimate deadline changes are explicit and auditable.
28. As an instructor, I want marking to reference the exact eligible clean attempt, so that feedback and scores cannot drift to another document.
29. As a teaching assistant, I want to prepare draft grades and feedback within my teaching scope, so that I can assist assessment without gaining publication or approval authority.
30. As an instructor, I want stale drafts rejected after eligibility or maximum-score changes, so that publication cannot use outdated assumptions.
31. As an instructor, I want publication blocked until the effective deadline and timely pending scans are resolved, so that results cannot precede a valid final submission.
32. As a student who also holds a teaching role, I want conflicts to override additive permissions, so that I cannot mark or approve changes to my own academic record.
33. As an instructor, I want assignment maximum scores frozen after first publication, so that an existing result cannot be reinterpreted by changing its denominator.
34. As an instructor, I want published-grade corrections to use a reasoned amendment request, so that correction does not become unilateral grade editing.
35. As an eligible course coordinator, I want to independently approve an exact proposed attempt, score and feedback against the current revision, so that approval authorizes a specific change rather than an open-ended edit.
36. As an academic reviewer, I want stale, conflicting or concurrent amendment decisions rejected, so that approval cannot duplicate or overwrite a newer decision.
37. As an authorized academic actor, I want archived offerings to remain read-only except controlled amendments, so that completed teaching periods retain their history.

### University administration and least privilege

38. As a registrar, I want to manage delegated organization units, terms, courses and offerings, so that catalog identity stays distinct from term-specific delivery.
39. As a registrar, I want to enroll and withdraw students explicitly, so that students and instructors cannot assign arbitrary course membership.
40. As an authorized manager or registrar, I want to maintain teaching assignments within delegation, so that staff cannot obtain course access merely by claiming a teaching title.
41. As a returning student, I want repeated courses represented by separate offerings and enrollments, so that later study does not replace earlier results.
42. As an academic manager, I want scoped counts and status reports, so that I can oversee delivery without automatic access to every submission or grade.
43. As an explicitly authorized report user, I want identifiable assessment reports limited to my permission and scope, so that report filters, pagination or exports cannot bypass normal access rules.
44. As a content officer, I want delegated learning-resource publication without student-record access, so that library and learning-support duties do not imply marking privileges.
45. As a support officer, I want necessary account-status information without coursework access, so that helping users does not expose grades, feedback or submissions.
46. As university leadership, I want approved aggregate oversight without implicit superuser access, so that seniority is not mistaken for operational or academic authority.
47. As an author defining university roles, I want every position in the agreed fictional position inventory mapped to a duty or no additional access, so that the proposal covers positions without inventing unnecessary privileged roles.

### Privilege governance and audit

48. As a privileged-access requester, I want my requested role and scope recorded immutably, so that approval cannot later be reused for broader authority.
49. As a designated approver, I want the system to recheck my delegation and the requester's eligibility at decision time, so that revoked authority or stale requests cannot grant access.
50. As a security officer, I want same-person linked accounts to fail independent-approval checks, so that two sessions or accounts cannot simulate two people.
51. As an operator, I want one-time bootstrap to establish designated authorities and then be disabled, so that setup does not leave a permanent backdoor.
52. As a security officer, I want scoped security events and containment actions, so that I can respond to suspicious access without default academic-content privileges.
53. As an auditor, I want relevant read-only permission and action evidence, so that I can examine governance without gaining mutation authority or unrestricted coursework access.
54. As an affected user, I want sensitive actions recorded without passwords, tokens or unnecessary record contents, so that accountability does not create another sensitive-data leak.
55. As an operator, I want a required audit failure to roll back the sensitive mutation, so that success cannot occur without the promised evidence.
56. As an operator, I want integrity-checkable audit batches exported off-host with lag alerts, so that local compromise does not automatically erase all evidence.

### Reliable processing and infrastructure

57. As a user, I want background retries not to duplicate academic or notification effects, so that transient failures do not create inconsistent outcomes.
58. As an operator, I want abandoned jobs recovered and shutdowns bounded, so that worker crashes or database stalls do not silently strand processing or hang maintenance.
59. As a student or instructor, I want scanner failures to remain visible and fail closed, so that unavailable or stale scanning never makes an unverified file accessible.
60. As an operator, I want only the intended edge and VPN transports exposed, so that database, scanner and internal service ports are not publicly reachable.
61. As an operator, I want SSH restricted to named key-based access through the VPN, so that administration is separated from ordinary public web access.
62. As an operator, I want protected application-data storage to fail closed when the encrypted volume is unavailable, so that a reboot cannot silently create an unencrypted replacement database or file directory.
63. As an operator, I want separately recoverable encryption material and explicit custody procedures, so that encrypting data does not make legitimate restoration impossible.
64. As an operator, I want consistent encrypted backups of the database and accepted files, so that recovery does not restore mismatched academic state.
65. As an operator, I want restored credentials and privileges held until current identity and entitlement are independently reconciled, so that old backups cannot resurrect revoked access.
66. As an operator, I want health, queue, scanner, storage, backup and audit-export alerts with an off-host outage check, so that total host failure is not invisible to an on-host monitor.
67. As a user, I want documented capacity and recovery targets tested honestly, so that availability claims reflect measured limits rather than assumptions.
68. As an operator, I want reproducible releases, rollback procedures and security scans, so that deployments are explainable and recoverable rather than ad hoc host changes.

### Privacy, usability and coursework delivery

69. As an invited adult evaluator, I want understandable privacy information and a real contact/rights route, so that access to a synthetic demonstration does not obscure processing of my account or logs.
70. As a user who needs an Arabic notice, I want the required notice available in Arabic with English alongside it, so that the English-first application does not prevent appropriate notice presentation.
71. As a keyboard user, I want labeled controls, usable errors and understandable MFA/upload/session states, so that security requirements do not make essential tasks inaccessible.
72. As an operator, I want retention and deletion applied to local, exported and restored data, so that removing a profile does not merely hide another retained copy.
73. As the coursework author, I want every assessed commitment traced to a feature, security control and evidence checkpoint, so that I can demonstrate what is delivered and identify what is still open.
74. As the coursework author, I want a documented threat assessment, risk register and 5×5 matrix, so that security priorities and residual acceptance decisions are explicit.
75. As the coursework author, I want clearly marked personal-detail placeholders and unresolved human/legal/provider gates, so that incomplete information is not presented as approval or compliance.
76. As the coursework author, I want setup, user, operator, incident and recovery guidance plus a final discussion pack, so that I can explain and reproduce the implementation rather than relying on agent-generated claims.

## Implementation Decisions

### 1. Architecture and ownership

- Use a TypeScript pnpm workspace with a Next.js/React frontend, a NestJS backend using its Express adapter, a separate NestJS worker and PostgreSQL. This is a modular monolith, not business microservices.
- NestJS alone owns academic business rules, permissions and database access. Next.js renders the interface and may call NestJS server-side with controlled session forwarding; it must not hold database credentials or independently authorize academic operations.
- Expose one public HTTPS origin through Caddy with Coraza and OWASP CRS. Public page and API routes, including authentication and uploads, traverse that boundary. Preserve the distinction between the current local Next forwarding setup and the future fully integrated edge.
- Use REST/OpenAPI contracts with validated request/response models. Keep production documentation and management endpoints non-public. Exact endpoint naming is an implementation detail; no new endpoint inventory is approved merely by this synthesis.

### 2. Identity, MFA and session lifecycle

- Use university-managed invitations; no public registration. The user sets their password. Apply Argon2id with justified, benchmarked parameters, bounded hashing concurrency and parameter upgrades; allow password-manager paste and use an approved local compromised-password check. Do not add periodic password expiry or security questions.
- Invitation/reset/recovery tokens are cryptographically random, purpose-bound, expiring and consumed atomically once. Persist one-way hashes rather than permanent bearer secrets. Generic responses and persisted important attempt counters must resist account enumeration, replay and trivial restart resets.
- Password success creates only restricted MFA-challenge/enrollment state. Require TOTP before normal access. Encrypt TOTP seeds with AES-256-GCM, distinct nonces, key versions and identity-bound associated data; enforce narrow clock acceptance, replay protection, time synchronization and bounded attempts. Recovery codes are random, hashed and atomically single-use.
- Persist opaque session state in PostgreSQL. For HTTPS deployment use a `__Host-` cookie with Secure, HttpOnly, Path=/, no Domain and SameSite=Lax. Do not store authentication tokens in browser storage. Enforce 30-minute idle expiry, 12-hour absolute expiry and five-minute sensitive-action freshness separately; rotate identifiers at authentication/privilege transitions.
- Protect all state-changing requests, including login and recovery, with a session-bound synchronizer CSRF token/header and expected-origin validation where appropriate. Do not mutate through GET or add exceptions merely to pass tests.
- Suspension, recovery and sign-out-everywhere revoke sessions. Ordinary assisted recovery requires known-person verification and a pre-established channel; privileged recovery additionally requires an independent authorized approver. Recovery remains restricted until fresh password/MFA setup completes, with user notification and audit. Do not collect identity-document uploads for this demonstration.

### 3. Scoped permissions and university positions

- Define permissions as explicit actions scoped to university, organization unit, offering or self. Recheck account state, MFA state, grant validity, current memberships/teaching and conflicts on each request, including SSR-driven requests, lists, reports and downloads. Conflict-of-interest restrictions override otherwise additive roles.
- Students see their own authorized learning resources, attempts and released results. Instructors manage assigned teaching and eligible publication; teaching assistants assist and draft but cannot publish or approve. Course coordinators independently review eligible academic amendments.
- Academic managers govern delegated teaching/offerings and approved oversight, not unrestricted academic records. Registrars manage delegated academic memberships/catalog/enrollment. Student support handles account duties; content officers publish delegated resources. Neither gains default submission/grade access.
- Security officers receive delegated security/governance actions; auditors receive read-only relevant evidence; platform administrators operate the application and delegated platform-role governance. None is an application-wide academic superuser or database superuser.
- Map leadership to approved aggregate oversight and other fictional university positions to explicit duties or no extra access. Do not create health, disciplinary, HR, finance or other unrelated data modules to justify job-title coverage. Retain the existing finite position inventory and its lecturer-interpretation gate.
- Withdrawal and role/teaching revocation take effect on subsequent requests without requiring relogin. Do not claim the ability to retract bytes already delivered or an already-completing response.

### 4. Independent governance and bootstrap

- Privileged grants, scope expansions and restoration of revoked privileged authority require immutable requests and different eligible requester/approver people, not merely different accounts. Check expiry, expected version, current delegation and actor eligibility at commit; concurrent decisions must produce at most one grant.
- Keep grant families and delegation boundaries explicit: academic managers approve delegated academic roles; designated security authorities approve delegated registry/support/security/auditor roles; designated platform authority approves platform administration. Approval permission is not universal grant authority.
- Bootstrap establishes at least two separate named approvers through a documented one-time operator procedure, records provenance in a signed manifest, and disables the bootstrap path afterward. Host/provider control remains a disclosed bypass risk, not a solved application boundary.
- Q61 confirms possible independent participation, not appointment, key transfer or authority. Synthetic fixtures may demonstrate policy, but two accounts controlled by the author do not constitute two independent people. Keep corresponding real grants/recovery unavailable until actual authority, eligibility, conflicts, availability and recovery arrangements are established; no solo fallback.

### 5. Academic structure and relational integrity

- Model the university/faculty/department hierarchy, academic terms, catalog courses and term-specific offerings separately. Repeats create separate offerings/enrollments. Enrollment and teaching assignments require explicit delegated administration and audit; students cannot self-enroll and instructors cannot arbitrarily change enrollment.
- Use PostgreSQL and Prisma with reviewed explicit SQL for constraints the ORM cannot express. Use UUID entity identifiers without treating them as authorization. Store instants as UTC `timestamptz` and render explicit timezones. Use parameterized queries, bounded values, canonical-email uniqueness, restrictive foreign keys and appropriate indexes.
- Complete the proposed identity/person/account, session/MFA/token, permission/role/grant-request, organization/catalog/membership, file/material/announcement, assignment/extension/submission, grade/revision/amendment, audit/outbox/export and restore-safety models. The current partial migration is a foundation, not the complete target schema.
- Enforce coherent same-offering relationships and composite grade/revision/submission constraints that bind the exact assignment and enrollment. Reject a same-offering but wrong-student or wrong-assignment reference at the relational boundary wherever feasible. Apply cross-table rules transactionally rather than pretending they are simple row CHECKs.
- Avoid indiscriminate cascading deletion of academic/audit history. Separate profile lifecycle, retained academic history, minimized audit references and their access/retention policies. Store bounded JSON only where structured event/session/job data justify it, not as an alternative academic database model.

### 6. Private files and background processing

- Support individual PDF submissions only, one PDF of at most 20 MiB per attempt. Validate extension, size and detected format; use randomized exclusive private storage names, treat original names as display metadata and reject traversal/symlinks. Do not execute, convert or extract uploaded content.
- Record server receipt only after the complete bounded upload is stored. Quarantine uploaded bytes; identify the exact scanned bytes by content hash. Only accepted files become available through current authorized backend attachment downloads with safe headers. Storage metadata or a guessed key alone cannot authorize access.
- Run isolated, resource-limited ClamAV scanning privately. Unavailable, failed or stale scanning fails closed with a visible pending/error state. Define bounded cleanup for pending/rejected/orphaned files; do not back them up as accepted academic content. A clean scan is risk reduction, not a safety guarantee.
- Use pg-boss and a PostgreSQL transactional outbox. Enqueue/mark dispatch coherently, deduplicate and make handlers retry-safe. Enable abandoned-job recovery without schema-owner runtime authority; keep runtime migrations and reindexing disabled. Bound database connection/query waits, outbound timeouts/retries and shutdown; clean up partial startup failures.
- Use local mail capture until external mail is approved. Invitation/recovery/security messages are minimal; announcements remain in-app. Any expiring secret required for delivery is encrypted transiently and erased after delivery/expiry, not retained as a plaintext permanent outbox or log. Test expired mail and crash/retry reconciliation; do not promise exactly-once external delivery.

### 7. Assignment eligibility, grades and amendments

- Retain multiple attempts and deterministically select the latest eligible clean attempt. A later pending/rejected attempt must not erase a prior clean attempt. A timely upload may complete scanning after its deadline; pending does not mean clean or downloadable, and rejection does not silently create an extension.
- A student-specific extension replaces that student's effective deadline. Serialize receipt/eligibility/deadline/extension/scan changes and publication using the agreed shared lock/version protocol. Publish only after the effective deadline and all relevant timely pending scans are resolved.
- Bind drafts and feedback to the exact graded attempt and eligibility version. A newly eligible attempt or a pre-publication maximum-score change invalidates stale drafts for explicit revalidation and range checks. Before first publication, serialize maximum-score changes against drafting/publication; after first publication freeze that maximum permanently.
- Ordinary deadline/extension edits cannot reinterpret a published result. Exceptional post-publication academic changes require an independently approved amendment/reassessment decision binding immutable exact attempt, score and feedback to the same student/assignment. Do not automatically select a different attempt after approval.
- Published results are immutable revision history. Amendment requests include a reason and expected current revision; requester/approver eligibility, person independence, self-marking conflicts, score range and exact approved payload are checked in the committing transaction. Reject stale/concurrent decisions and preserve old/new history. Denominator-wide reassessment remains excluded.
- Archived offerings are read-only except approved amendments. History retention alone does not authorize continued access. Report counts/status and delegated enrollment/assessment information; identifiable grades need explicit permission, and aggregates, particularly small cohorts, are not automatically anonymous.

### 8. Browser, server and database defenses

- Use semantic HTML, simple styling, React escaping and initially plain-text announcements/feedback. Avoid arbitrary raw HTML. Implement a tested CSP, frame restrictions, nosniff, appropriate referrer policy and HTTPS/HSTS after readiness. Keep secrets out of client bundles.
- Mark personalized HTML/API/downloads private/no-store and prevent cross-user SSR, proxy, browser and service-worker cache leakage. Frontend visibility/navigation checks are usability, not authorization.
- Validate request schemas, reject unexpected fields, bound bodies/pagination, allowlist writable properties and encode output. Apply per-account/per-source authentication and recovery throttles plus request/file quotas; tune numeric rates under abuse tests without indefinite attacker-triggered account lockout. Trust forwarded headers only from the configured edge.
- Do not fetch arbitrary user-supplied URLs or shell out with user-controlled input. Configure/allowlist outbound destinations, verify TLS certificates and bound requests/retries; restrict metadata access/SSRF paths. Return generic safe errors without stack traces or secret payloads.
- Separate API, worker, migration and backup database identities. Runtime roles must not own schema or perform unrestricted DDL. Protect database transport and authentication, review grants/limits and keep PostgreSQL unexposed externally. Test migrations and invalid writes on disposable real PostgreSQL.

### 9. Hosting, encryption and network

- Target one supported Ubuntu LTS VPS with Docker Engine/Compose and CI-built images. Prefer a German region; Frankfurt remains preferred rather than fixed. The research sizing target is x86, 8 GiB RAM, approximately four shared vCPUs and at least 80 GB disk, subject to measured workload and procurement review. _Brief 2026/27: this describes the demo environment only, a Contabo Cloud VPS 4 in an EU region; scenario production is the on-prem data center (ADR 0001)._
- _Superseded by the 2026/27 brief: no budget is set, so costs use relative bands and the owner's actual checkout total; see "Brief 2026/27 alignment". The original text follows._ Preserve the provisional US$30/month infrastructure ceiling, excluding the domain, including relevant IP, backup/audit storage, mail, tax/currency and operating allowances. Provider, checkout cost, account eligibility, stock, exact region and processing inventory remain unapproved. Do not treat historical research prices or candidate services as a purchase instruction.
- Use named operators, key-only SSH, disabled root/password SSH, time synchronization and timely security patching. Restrict SSH to the WireGuard interface. Expose HTTPS, HTTP only as necessary for redirect/ACME, and the restricted WireGuard UDP entry; block direct API/frontend/database/scanner/metrics exposure.
- Test provider/host firewall behavior, Docker-published port effects and both IPv4/IPv6 from outside the host. A UFW status screen or an internal-only probe is not proof of effective isolation. Use non-root services, dropped capabilities, no privileged mode or Docker-socket mounts, resource limits and read-only roots where compatible.
- Use a LUKS2 application-data volume for PostgreSQL/private files, with manual unlock accepted as an availability/custody trade-off. Fail closed on absent/unmounted storage rather than creating ordinary fallback directories. Prove unlock, reboot, absent-mount and restore behavior on disposable Linux before claiming it works.
- Keep TOTP, session-signing, backup and audit-checkpoint keys separated, outside PostgreSQL/Git, with restricted runtime loading, versioned rotation and separately protected recovery copies. Document actual custody and offline recovery. Encryption does not protect resident keys or data from a compromised running root/provider authority.
- Build/pin the Caddy/Coraza connector and CRS reproducibly. Test legitimate pages, authentication and bounded multipart alongside attack cases; document false positives and narrowly justified tuning. Do not add an upload-wide WAF bypass. Complete TLS and real application-path integration rather than treating the standalone responder spike as deployment proof.

### 10. Logging, retention and monitoring

- Use Pino structured events, protected audit/outbox persistence and correlation identifiers. Record required authentication/recovery, access-governance, academic mutation/publication/amendment, scanning, denial and operational outcomes with minimized context. Do not log passwords, session IDs, bearer tokens, TOTP/recovery material, upload bytes or unnecessary grade/body contents.
- Sensitive mutations and mandatory audit/outbox events commit together; forced audit failure must roll back the mutation. Academic revision history retains approved values in its protected model without duplicating all contents into routine exported audit events.
- Export integrity-checkable audit batches off-host with separately retained checkpoints. The proposed interval is five minutes with lag alerts. Restrict storage credentials/access and disclose the export loss window; do not claim WORM or privileged-attacker-proof immutability.
- Enforce the approved retention targets across local/exported copies: access logs 14 days, audit events 90 days and encrypted backups 30 days. Close evaluator access and remove real profiles 30 days after final assessed discussion unless an explicit assessment extension is recorded; retain only justified minimized references for their remaining lawful period.
- Monitor application health, queue age, scanner/signature freshness, resources/disk pressure, suspicious authentication, backup success/recoverable-point age and audit export. Use tested operator alerts plus an off-host heartbeat for total-host failure. Do not claim a staffed 24/7 service.

### 11. Backup, restore and capacity acceptance

- Produce coordinated backups of PostgreSQL and matching accepted-file manifest/snapshot: drain relevant mutations/workers, obtain a consistent point, encrypt/export/verify and resume. Do not call a live dump plus an unrelated changing directory copy consistent. Keep a verified last-good point while preserving the 30-day expiry boundary.
- Target RPO of at most 24 hours, with at least daily consistent backups and the proposed 12-hour schedule for retry margin. Measure age from the recoverable consistency point, not upload completion; a stale last-good point is a breach even after a recent failed or unusable backup job.
- Target RTO of at most four hours from declared recovery start to verified clean-machine service, with necessary keys/provider access available. Include actual safe restoration of designated real evaluator accounts when such access is authorized; a healthy login page is insufficient.
- Hold all restored real accounts closed. Invalidate restored sessions, action tokens, TOTP factors, recovery codes and pending approval/recovery requests. Reapply independently retained deletion, suspension, role/scope, enrollment/withdrawal and teaching revocations; restored credentials/roles are not evidence of current entitlement.
- Release accounts only after known-person verification, new password/MFA setup and independently confirmed current-access reconciliation. Privileged restoration additionally requires authorized independent approval; missing reconciliation stays held. Keep offline recovery authority outside untrusted restored administrator roles. Synthetic accounts may be regenerated from reviewed fixtures.
- Reconcile restored jobs/outbox without duplicated effects; verify database/file integrity, compatible migrations, retention and post-backup revocations. Exercise incident triage, containment, evidence preservation, applicable notification assessment, remediation, recovery and review without inventing legal deadlines.
- Test 500 synthetic accounts, 50 active sessions and five simultaneous bounded PDF uploads. For the agreed ordinary API mix, target p95 at most one second; report errors and endpoint-class latency transparently. Measure upload receipt, scan queue wait and scan duration separately. There is no one-second scanning or high-availability/SLA promise.

### 12. Privacy, risk and deliverables

- Use synthetic academic records and invited adult evaluators only after applicable gates clear (_Brief 2026/27: real evaluator access (#33) is not planned, so only synthetic accounts are used_). Do not include real student/child records, health data, national IDs, phone numbers, identity documents, photos, advertising analytics or session replay. Real evaluator identities, logs and sessions still require assessment.
- _Superseded by ADR 0001:_ the compliance baseline is GDPR, FERPA and applicable state-specific privacy laws (see "Brief 2026/27 alignment"), still not a compliance certification. The original text follows. Retain Egypt as the applicable planning context and the recorded Egyptian privacy-law/regulatory references as review inputs, not a compliance certification. Before real access, establish actual operator/contact, institutional permissions, applicable legal duties, purposes/grounds, rights handling, retention, reviewed Arabic-and-English notices and overseas-processing/recipient assessment. Consent or a German hosting region does not automatically clear those gates.
- Inventory VPS, backup/audit, email, DNS/registrar/support, uptime and any CI exposure. Do not send live personal records, production copies, credentials or operational secrets to coding agents or CI artifacts. Do not assert GDPR, FERPA or ISO certification solely by analogy.
- Use NIST SP 800-39 risk-management framing and SP 800-30 Rev. 1 assessment guidance. Maintain threats/assets, owners, treatments, evidence and residual acceptance. Use the approved local 5×5 likelihood/impact convention: multiply ordinal scores; 1–4 Low, 5–9 Medium, 10–16 High and 17–25 Critical. Do not describe those bands as a NIST-mandated formula or score reductions as verified without evidence.
- Map the assessed scope to exact version-qualified OWASP ASVS 5.0.0 requirements and justified exclusions, with OWASP secure-coding guidance and relevant Cheat Sheets. Preserve the E01–E24 evidence catalog; no blanket ASVS pass, certification or deployment-readiness claim follows from this specification.
- Deliver architecture, role/position/permission matrices, relational schema, full deployment stack, security/network/host/user controls, risk matrix/register, source/evidence records, guides and final discussion material. Retain visibly marked author/institution/operator placeholders until supplied. Any material security/scope/cost/operating-burden change returns for approval.

### 13. Implementation order and completion boundary

- Complete B00 action/scope/ASVS traceability and remaining B01 compatibility work first. Continue B03–B04 foundation acceptance rather than treating partial scaffolding as complete. B02 human/provider/privacy/custody research can proceed in parallel, but external actions require the corresponding authority.
- Proceed through provisioning/tokens, MFA/sessions, scoped authorization, independent grants/bootstrap and recovery before academic vertical slices. Complete organization/enrollment/teaching, scanning, materials, assignments, grades/amendments, reporting, notifications and the frontend according to their recorded dependencies.
- Complete host/network/encryption, TLS/WAF, release/rollback, audit/alerts, backup/restore, verification, capacity, incident guidance and assessed handoff before a final deployment-ready claim. Preserve the existing complete B00–B28 dependency lists rather than substituting this abbreviated order for them.
- A feature is done only when its positive, negative and relevant race/fault cases pass at the approved seam, required audit/authorization/retention behavior is implemented, documentation and evidence are current, and applicable human/external gates are satisfied. A gated operation remains visibly unavailable rather than silently bypassed.

## Testing Decisions

1. **Primary seam, confirmed by the user:** exercise observable NestJS API behavior against disposable real PostgreSQL, using the actual session store, constraints, transactions and queue adapters. Prefer this seam to new internal testing interfaces. Assert outcomes, denied access, persisted externally relevant state and rollback—not private method calls, query ordering or incidental internal structure.
2. **Browser seam, confirmed by the user:** keep a small number of Playwright journeys through the actual Next.js-to-NestJS request path. Cover activation/MFA/recovery, student/staff tasks, publication/amendment, session warnings and upload states. Use two isolated browser contexts for cross-user/session checks; hidden buttons alone are not permission evidence.
3. **Infrastructure seam, confirmed by the user:** use isolated black-box checks for the real WAF/application path, private scanning, encrypted-volume startup/reboot, external network exposure, backup and clean-host restore. Application mocks or macOS Docker behavior cannot prove Linux host encryption or effective external firewall rules.
4. **Existing prior art:** extend the working Jest/Supertest real-database session/CSRF and transaction-denial tests, isolated-browser probe, pg-boss rollback/idempotency/recovery/outage probes, crypto compatibility checks and standalone WAF cases. Retain narrow environment/lifecycle unit regressions where needed, but do not replace workflow-level evidence with mocks of core persistence or permission decisions.
5. **Identity/authentication cases:** test invitation/reset purpose/expiry/reuse/concurrent consumption, generic failures, bounded attempts, mandatory MFA restrictions, TOTP replay and concurrent code reuse, session fixation/rotation, idle/absolute expiry, freshness, CSRF/origin including login/recovery and revocation. A crypto library probe does not prove the completed authentication flow.
6. **Permission matrix:** include allow and deny cases for each agreed action/scope, wrong student within the same offering, wrong offering/organization, linked-account conflicts, support/platform academic denial, revoked teaching/grants, withdrawal, downloads, SSR, lists, pagination and any supported export. Test subsequent requests without relogin after revocation.
7. **Approval/academic races:** test same-person/self-record decisions, delegation loss before commit, expired requests, concurrent approvals, direct invalid relational writes, receipt/deadline/extension/scan/publication races, newer eligible attempts, stale draft/revision, pre-publication maximum changes and post-publication maximum/deadline denial. An approved amendment must commit only its exact immutable proposed payload.
8. **File/job faults:** include over-size/format/traversal and unauthorized download cases, real ClamAV clean/malicious controls, scanner unavailable/stale/signature errors, timely pending scans, orphan cleanup and WAF multipart compatibility. Use deterministic injected external-service faults as well as real adapter checks. Exercise transactional audit failure, crash/retry, duplicate jobs, expired mail, abandoned-active-job recovery, partial startup failure and stalled-database shutdown.
9. **Database/host adversarial checks:** verify role grants, denied runtime DDL/audit tampering, migrations and required SQL constraints. Scan dependencies, secrets, source and images; perform authorized authenticated dynamic/manual tests. Validate TLS/security headers, cache isolation and IPv4/IPv6/Docker exposure from outside the host; do not treat scanners as complete security certification.
10. **Restore/retention tests:** restore a consistent database/file set onto a clean machine with the actual recovery key path. Verify hashes, old-credential rejection, post-backup suspension/deletion/scope and membership reconciliation, independently authorized privileged restoration, safe job reconciliation and deletion/retention across backups/exports. Measure RPO consistency-point age and the full RTO exercise.
11. **Performance/usability tests:** seed 500 scoped synthetic accounts; exercise 50 active sessions with the approved 60% materials/assignment reads, 25% own-grade/announcement reads and 15% ordinary authorized-write mix. Document warmup, think time, request rate, dataset and proposed 15-minute steady phase; report p50/p95/p99, failures and saturation. Include five simultaneous 20-MiB uploads with separate scanning metrics, and keyboard/labels/error/RTL-notice checks. Do not exclude failing or slow ordinary endpoints to manufacture a pass.
12. **Safety/evidence:** tests use synthetic data and explicitly disposable targets. Validate effective database targets before migrations/destructive checks; reject connection overrides and clean up even on failure. Fault injection may affect only designated disposable resources, never the ordinary local database, user host disks or third-party targets. Record version/configuration, environment, expected/actual result, time, sanitized artifacts, reviewer and open findings. Full E01–E24 checkpoints remain open until their complete evidence is satisfied.

Release acceptance requires passed relevant workflow/abuse/permission tests, reviewed dependency/secret/static/container and authenticated dynamic/manual findings, no unresolved project-classified critical/high findings, a tested clean-host restore, measured effective exposure and applicable legal/provider/human gates. Retain the documented moderate test-tooling advisory as an open finding until resolved or explicitly assessed; do not suppress it to claim a clean result.

## Out of Scope

- Real university student/child records, real academic data or a general public service; any real evaluator access remains separately gated and limited to invited adults.
- Public registration, student self-enrollment, arbitrary instructor enrollment changes, anonymous guest access or a public/mobile API.
- Online exams/proctoring, live video, chat/forums, payments, AI/profiling, plagiarism detection, external university-system integration and cross-listed courses.
- Group submissions, automatic late penalties, non-PDF uploads, archive extraction, document conversion and execution of uploaded content.
- SMS MFA, passkeys, security-question recovery, support-selected passwords or email-only privileged recovery.
- Full bilingual application UI; Arabic-and-English required notices remain included.
- Health, counseling, disciplinary, national-ID, financial/HR or other unrelated university data modules; unrelated job titles do not require unrelated privileged functions.
- Microservices, Kubernetes, multi-host high availability, uptime SLAs and a staffed 24/7 operations service.
- Denominator-wide reassessment after first publication, silent grade reassociation, unilateral published-grade edits or a solo bypass of independent approval/recovery rules.
- Universal anonymity of aggregates, WORM/privileged-attacker-proof audit, exactly-once external delivery, protection from a compromised running root/provider or legal/security certification claims.
- New purchases, external provisioning/deployment, real-user onboarding, recurring/nightly agent schedules, commits or branches merely because this specification exists. Those actions retain their separate authorization boundaries.

## Further Notes

### Current implementation versus target

The existing local foundation has separate frontend/API/worker processes, PostgreSQL and mail capture, local-only environment guards, a partial identity/audit/outbox schema, anonymous PostgreSQL sessions/CSRF, safe errors, restricted database roles, duplicate-safe queue delivery and selected lifecycle/crypto/WAF compatibility checks. It is not a login system, complete academic application, complete B01/B03/B04 delivery or passed ASVS/evidence checkpoint.

Recorded checks on 19–20 October 2026 passed 18 unit tests, six real-database integration tests, two Chromium tests, eleven standalone WAF cases, queue rollback/idempotency/recovery/outage probes, crypto checks, typechecking, formatting and builds. Targeted review closed the four local-foundation findings and the separate-pool timeout follow-up. This is historical local evidence, not an independent full security assessment or evidence that future changes remain correct.

The local cookie intentionally lacks Secure under loopback HTTP and production startup is refused; ordinary local Docker storage is not the promised LUKS volume. The WAF spike uses a synthetic responder, leaves TLS/application integration open and retains an explicit `Expect: 100-continue` compatibility rejection. Real ClamAV integration and Linux encrypted-volume proof remain open. Preserve these distinctions in the tracker rather than marking all security work complete.

### Gates and assumptions retained

- Obtain author/student/institution details before assessed submission; identify actual operator/privacy contact and accountabilities rather than inventing them.
- Obtain the actual rubric, milestone dates and final deadline when announced. Confirm that the finite fictional position inventory and ASVS scope meet lecturer expectations; approximately December 2026 is not an exact due date. _Brief 2026/27: the criteria and the 13 December 2026 deadline are now supplied; the position-inventory and ASVS confirmation remain._
- Complete exact ASVS applicability, action/scope matrix, traceability and remaining compatibility proof before calling the assessed proposal frozen or submission-ready.
- Approve current provider/cost/region/account/processing choices before expenditure or external provisioning; Frankfurt remains a preference, not a fixed promise. _Superseded for the demo environment by the Contabo EU choice; see "Brief 2026/27 alignment"._
- Resolve actual institutional/legal/overseas-processing requirements, reviewed Arabic-and-English notices and rights handling before real evaluator access. Risk acceptance cannot substitute for legal permission.
- Establish actual independent-person authority, custody, separately recoverable keys and offline recovery procedure before enabling the corresponding real operations. Availability of a willing adult alone does not clear these gates.
- Validate capacity, RPO/RTO, restore, scanning, isolation and security controls before making delivery claims. Missing evidence remains visible; do not reduce scope or weaken a control silently.

### Tracker handoff

Publish this specification as one GitHub implementation issue in yassienE4/SecruityProject with the canonical `ready-for-agent` label, following the user's explicit override of the repository's Linear publication convention. Preserve existing tracker relationships/status if synchronizing an existing issue, and avoid duplicates. The specification is a parent implementation contract; it does not create or publish separate B00–B28 issues automatically.

The user's testing-seam confirmation is complete. The user reports that Linear is linked to GitHub Issues and has authorized publishing directly to GitHub. Verify the created GitHub issue and label before recording a publication result; downstream Linear synchronization is not independently verified. Publication does not clear any execution, procurement, deployment, real-data or recurring-schedule gate.
