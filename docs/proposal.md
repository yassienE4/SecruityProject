# Aegis LMS — milestone-one proposal

**Module:** KH6000CMD-Security

**Revision:** 0.3, 16 November 2026 (0.2 of 19 October 2026 was the submitted Milestone-1 basis)

**Status:** design baseline approved; partial local foundation evidence recorded separately; submission/deployment gates open

**Author / student code / institution:** [TO BE PROVIDED BEFORE SUBMISSION]

**Team:** solo coursework

**Actual operator / privacy contact:** [TO BE CONFIRMED WITH THE INSTITUTION]

**Final deadline:** 13 December 2026 under the 2026/27 brief. This supersedes "approximately December 2026; exact date and intervening milestones unannounced".

References such as [S01] resolve in `sources.md`. Engineering defaults selected under Q50 were approved as the validation baseline in Q59. Q60 authorized planning; Q62 subsequently authorized local synthetic-data implementation and testing. Partial version/integration results are recorded in `local-foundation.md`, not represented as full production verification. Interview agreements and open items are recorded in `decisions.md`.

> **Brief 2026/27 status (recorded 1 November 2026).** The coursework brief changed after this proposal was submitted. Under [ADR 0001](adr/0001-adopt-simpsons-university-scenario.md), Aegis LMS is the LMS of **Simpsons University**, the compliance baseline is **GDPR, FERPA and applicable state-specific privacy laws**, and Aegis LMS is a **critical workload** in Simpsons University's on-prem data center. Where the brief and this proposal conflict, the brief wins. Each superseded passage below is marked in place rather than rewritten, so the change stays visible. Every commitment that does not conflict with the brief still stands: it is delivered, or the report states it as a **disclosed limitation**. The submitted copy in `output/milestone-1/` is frozen. The working rules are in the [specification's "Brief 2026/27 alignment" section](specs/aegis-lms.md) and the vocabulary in [`coursework/GLOSSARY.md`](coursework/GLOSSARY.md).

## 1. Purpose and deployment claim

Aegis LMS will demonstrate a secure, usable learning-management system for one fictional Egyptian university. Academic identities, grades, course content, and submissions will be synthetic. Real access will be restricted to invited adult assessors and project staff.

> **Superseded by ADR 0001:** the institution is now Simpsons University, a fictional mid-sized university whose location is not stated, not a fictional Egyptian university. Real evaluator access (#33) is not planned: the publicly reachable demo environment holds synthetic accounts only.

The project will demonstrate deployment readiness through implemented controls, repeatable configuration, abuse-case tests, and operational exercises. It does not claim certification, a university production-service assurance level, perfect security, or that fictional records exempt operational personal data from applicable law.

Every final proposal commitment must map to an implementation and verification artifact. Unimplemented future ideas will not be described as delivered features. Nothing in this document has passed verification yet.

## 2. Functional boundary

Included:

- University-managed account invitation, activation, login, mandatory MFA, recovery, suspension, and departure handling; no public self-registration.
- University/faculty/department structure, academic terms, course catalog, and term-specific course offerings.
- Authorized enrollment and teaching assignments; no student self-enrollment or arbitrary instructor enrollment changes.
- Course materials, announcements, individual assignments, PDF submissions, grades, feedback, and scoped administrative reporting.
- Draft/published grades, recorded post-publication amendment requests, and independent academic approval.
- Account/security audit events, privileged-role approval, quarantined file scanning, backups, monitoring, and incident/recovery exercises.
- English-first application and account-security guidance; privacy or other notices requiring Arabic include both Arabic and English. Full bilingual application UI remains excluded; notice content/presentation review remains a gate in section 10.
  - _Brief 2026/27:_ the Arabic-and-English notices are implemented and stay as a feature, but no Egyptian legal requirement drives them any more (ADR 0001).

Excluded from the assessed initial scope: online exams/proctoring, live video, chat/forums, payments, AI features, plagiarism detection, group submissions, automatic late penalties, non-PDF uploads, archive extraction, document conversion, public/mobile API support, external university-system integration, cross-listed courses, public registration, SMS MFA, passkeys, full bilingual UI, microservices, Kubernetes, high availability, and a staffed 24/7 operations service.

## 3. Architecture and trust boundaries

The system is one modular application with separate frontend, backend, and worker processes, deployed through Docker Compose on one Linux VPS. It is not a collection of independently deployed business microservices.

> **Superseded by ADR 0001:** the single Linux VPS is no longer the target architecture. In **scenario production**, Aegis LMS runs in Simpsons University's on-prem data center, and cloud carries only non-critical workloads (encrypted backup copies, uptime monitoring and alerting) plus an EU **recovery site** used only after a declared disaster. The one-VPS Compose deployment below now describes the **demo environment**: a single Contabo VPS standing in for one data-center host. Its trust boundaries and controls carry over as data-center design.

```mermaid
flowchart TB
    Browser["Untrusted browser"] -->|"HTTPS; one public origin"| Edge["Caddy + Coraza + OWASP CRS"]
    Edge -->|"Pages and assets"| Web["Next.js frontend"]
    Edge -->|"/api/*"| API["NestJS authoritative backend"]
    Web -->|"Server-side calls when necessary"| API
    API --> DB[("Private PostgreSQL")]
    API --> Quarantine["Private quarantine volume"]
    Worker["NestJS worker + pg-boss"] --> DB
    Worker --> Quarantine
    Worker --> Scanner["ClamAV; private socket/network"]
    Worker --> Accepted["Private accepted-PDF volume"]
    API -->|"Authorized downloads"| Accepted
    Worker -->|"TLS; minimal messages"| Email["Transactional email provider"]
    Host["Host backup / audit-export services"] --> DB
    Host --> Accepted
    Host -->|"Encrypted backups and audit batches"| Offhost["Restricted off-host storage"]
    Admin["Named operator"] -->|"WireGuard VPN; SSH keys"| Host
```

Only the edge exposes public web ports. A separate WireGuard UDP port permits VPN establishment; SSH is reachable through the VPN interface only. The VPN does not imply that no administrative transport port exists publicly. IPv4 and IPv6 rules must both be tested.

NestJS alone owns academic business rules, authorization, and database access. Next.js must not connect directly to PostgreSQL or become an independent permission authority. Server rendering may call NestJS with a carefully forwarded session and no shared/private-response caching. Browser calls use the same public origin, avoiding an unnecessary cross-origin authentication arrangement.

Backend modules: identity, authorization, organization/catalog, enrollment/teaching, learning content, assessment, files, reporting, audit, and operations. The worker reuses backend services but runs with its own restricted credentials and network/volume access. It is not a second public API.

Boundaries to evaluate: browser→edge; edge→services; authenticated user→course resource; API/worker→database/files; VPS→backup/email services; operator/CI→host; provider/operator→all resident data.

## 4. Stack and remaining provider choices

| Concern | Agreed direction / proposed engineering default | Qualification |
| --- | --- | --- |
| Frontend | Next.js, React, TypeScript; semantic HTML and simple CSS | No UI framework is needed to meet coursework requirements |
| Backend | NestJS, TypeScript, Express adapter, REST/OpenAPI | Thin endpoints, reusable service/policy layer; no duplicated Next.js business logic |
| Runtime | Supported Node.js LTS; pnpm workspace | Exact supported versions and lockfile fixed at implementation kickoff, not invented here |
| Database | PostgreSQL; Prisma for application queries/migrations | Explicit SQL migrations for unsupported CHECK/partial-index constraints; parameterized SQL only [S07] |
| Sessions / credentials | `express-session`, `connect-pg-simple`, `argon2`, `otplib`, stateful `csrf-sync` | Compatibility/security spike required; no production MemoryStore; no hand-written crypto primitives [S08–S12] |
| Jobs | `pg-boss`, separate NestJS worker; transactional outbox | Idempotent handlers and deduplication; no blanket exactly-once side-effect claim [S06] |
| Files | Private VPS volumes, ClamAV, authenticated backend downloads | No direct public file directory, third-party public scanner, or executable processing [S13] |
| Edge / WAF | Caddy with Coraza connector, OWASP CRS | Custom build and connector maintenance/compatibility must be proven before freezing [S14] |
| Network | Provider firewall where available; explicit host IPv4/IPv6 filtering; WireGuard | Docker port publishing must be considered, not just UFW status [S15] |
| Host / deployment | Supported Ubuntu LTS, Docker Engine/Compose, CI-built images | Non-root services, limited mounts/capabilities; root/container-admin trust remains |
| Data at rest | Proposed LUKS2 application-data volume; AES-256-GCM for TOTP secrets; restic backups | Key custody/unlock/recovery feasibility is a pre-deployment gate [S18] |
| Logging / monitoring | Pino structured events, PostgreSQL audit/outbox, health checks, operator-email alerts | Off-host export integrity and alert delivery must be tested |
| Backup storage | Encrypted restic repository on restricted off-host storage | Backblaze B2 EU is the preferred research candidate; Storage Box remains an alternative [S19] |
| Mail | Transactional email service; Resend is a research candidate | Pricing, delivery, subprocessors, processing regions and eligibility unapproved |
| CI / tests | GitHub Actions, Jest/Supertest, Playwright, k6, Semgrep, Gitleaks, Trivy, OWASP ZAP | Repository/registry availability and free usage limits checked before reliance; authenticated tests required |
| Domain / DNS | Project-owned domain and DNS; automatic ACME TLS | Registrar not selected; domain costs excluded from monthly infrastructure ceiling |

### Hosting and capacity gate

> **Superseded by the 2026/27 brief:** the demo environment is a Contabo Cloud VPS 4 (4 vCPU, 8 GB, 100 GB SSD) in an EU region, purchased by the owner; the German-region preference, the Hetzner/DigitalOcean candidates and the US$30/month ceiling below no longer select the host. The brief gives no budget, so the report uses relative cost bands (Low, Medium, High) backed by indicative public list prices, and quotes the actual checkout total only once the owner supplies it. Backblaze B2 EU remains the encrypted-backup-copy target. Mail is Mailpit only, with no external delivery. See the specification's "Brief 2026/27 alignment" section.

Germany is preferred; Frankfurt is not mandatory. Target candidate: x86 VPS with 8 GiB RAM, approximately 4 shared vCPUs and at least 80 GB disk, subject to benchmark and procurement review. ClamAV's published RAM recommendation makes a 4 GiB all-services plan an unverified risk, not an accepted sizing conclusion [S13].

Provisional ceiling: **US$30/month for infrastructure, excluding the domain**. It must cover VPS, necessary IP charges, backup/audit storage, mail allowances, applicable taxes, currency conversion, and a reasonable operating allowance. No paid purchase is authorized.

| Candidate | Verified observation on 19 October 2026 | Decision |
| --- | --- | --- |
| Hetzner German region, 8 GB cost-optimized x86 candidate | Published CX33 tariff US$9.99/month plus US$0.60/month IPv4, excluding tax; alternate EUR tariff is not an exchange-rate conversion; stock/checkout unconfirmed [S17] | Preferred research lead; no final provider promise |
| DigitalOcean Frankfurt, Basic 8 GiB | Listed compute US$48/month, excluding backup/storage and other charges [S16] | Exceeds current ceiling; reference fallback only after budget change |
| Backblaze B2 EU (Amsterdam), retained backup/audit storage | Published storage US$6.95/TB/month; proposed 100 GB backups + 10 GB audit data imply approximately US$0.77/month before applicable extras/tax, without relying on free allowances [S19] | Separate provider/account; exact retention/access/restore-cost review outstanding |
| Transactional mail / off-host uptime | Product candidates identified; account eligibility and total invoice not yet verified | Processing-region and delivery review outstanding |

The published USD compute/IP/storage arithmetic is approximately **US$11.36/month before applicable taxes, other services and extras** (US$9.99 + US$0.60 + US$0.7645). This is not a checkout total or a measured retained-storage requirement. Account currency determines the applicable tariff; assess retention growth, mail/uptime allowances, fees and stock before procurement.

It is not yet established that the selected resource targets and complete service set fit the budget in practice. If no verified candidate fits, the owner must approve a budget/scope change before final proposal submission. Do not silently shrink security controls or invent a price. Overseas processing approval is independent of price.

## 5. Roles, duties, and privileges

Permissions are explicit actions with university, organization-unit, offering, or self scope. Job titles map to duties; seniority does not imply universal access. Multiple scoped roles are permitted, but conflict-of-interest restrictions override otherwise additive permissions. No application role is a database superuser.

| Role family | Typical university positions | Allowed duties | Explicit boundaries |
| --- | --- | --- | --- |
| Student | Undergraduate/postgraduate learner | Own enrolled materials, announcements, submissions, released grades and feedback | No other student's work/grades; no enrollment control |
| Instructor | Lecturer, professor, assigned examiner | Assigned offering content/assignments, grade drafts, publish eligible grades | No arbitrary enrollment; no own-record grading; no unilateral published-grade edits |
| Teaching assistant | Demonstrator, tutor, assistant marker | Assigned offering assistance and draft feedback/grades | No grade publication or approval; no self-marking |
| Course coordinator | Module leader, designated independent reviewer | Scoped academic review and approval of eligible grade amendments | No self-approval or own-record changes; no global administration |
| Academic manager | Head of department, dean, program director | Scoped offerings/teaching governance, aggregate reports; explicit named-record permission where justified | No automatic grade editing or submission browsing |
| Registrar | Registry, academic affairs, authorized admissions/enrollment staff | Provision academic memberships, terms/catalog, enrollment and teaching administration within delegation | No default grade editing, security-role grants or submission access |
| Student support | Helpdesk, student-services account support | Account status and approved recovery procedures | No default grades, feedback, submissions or privilege-grant authority |
| Content officer | Library, learning-resource, instructional-design staff | Authorized learning-resource publication within assigned scope | No student submissions, grades or enrollment authority |
| Security officer | Named incident responder/access-governance officer | Relevant security events, incident/session containment, approved security-role administration | No academic-content access by default; cannot self-approve grants |
| Auditor | Internal auditor, external assessor with explicit delegation | Read-only relevant audit evidence and permission history | No mutation; redact secret/personal payloads; no blanket coursework access |
| Platform administrator | LMS application operator | Application configuration, operational status, approved platform-role administration | No application grade-editing or general student-record privilege |
| Leadership / no-duty positions | Rector, vice-chancellor, finance, HR, facilities, security guards, external visitors | Leadership mapped to approved aggregate oversight; others receive no extra LMS privilege unless an actual duty is documented | Job title alone never grants access; no guest registration |

Specialists such as disability services, counseling, medical staff, and disciplinary officers receive no health/disciplinary-data module: those data are outside scope. If a support duty is needed, map only the necessary account-support action. `position-map.md` defines a finite position inventory for the fictional institution and maps every listed title to an existing role or no additional privilege. Confirm this interpretation of the lecturer's broad wording before assessed submission; it is not a claim to enumerate every title used by every real university.

### Privilege governance

Privileged grants, scope expansions and restoration of a revoked privileged grant require request and approval by different authorized **people**, not merely different browser sessions. A person cannot approve their own privilege change or an amendment of their academic record. Grant policy must authorize the role and target scope; possession of approval permission is not permission to grant every role.

Proposed grant matrix: designated academic managers approve academic-role requests within delegated organization scope; designated security officers approve registry/support/security/auditor grants within their delegation; an existing platform-authority approver handles platform-admin grants. Cross-family or higher-scope grants require the corresponding designated authority. All requests require a distinct eligible requester and approver; authority cannot be self-created through the same workflow.

Bootstrap uses a documented, one-time operator procedure to establish at least two separate named approvers, records a signed bootstrap manifest, and disables the bootstrap path afterward. The assessor/team may simulate different duties with synthetic actors, but that is not evidence of independent human oversight in a real organization. Host root and provider control can bypass application controls and remain explicit residual risks.

This is solo coursework. Q61 confirms a trusted adult can participate in occasional independent privileged-access/recovery approvals; actual identity, confirmed duties/authority, eligibility/conflicts, availability and offline recovery arrangements remain to be documented. Synthetic fixtures may exercise the approval policy locally, but two accounts operated by the author do not count as two independent people. Real privileged grants/recovery that require independence remain unavailable until appropriate independent people and recovery authorities are established; there is no solo-operator override. Any resulting inability to restore service remains an explicit operational limitation rather than a weakened approval rule.

## 6. Academic workflows and data design

The detailed proposed relational schema is in `data-model.md`; no NoSQL document example is applicable.

- Catalog courses are separate from term-specific offerings. Repeats create separate offerings/enrollments, not replacement results.
- Enrollment/teaching changes require explicit authority and an audit event. Withdrawal removes course access without deleting academic history.
- Suspension revokes all sessions and prevents subsequent authenticated requests. Removing a role/teaching assignment takes effect on subsequent requests, without waiting for relogin. Already-delivered data or in-flight responses cannot be retracted.
- Assignments are individual. Each attempt contains one PDF of at most 20 MiB. Multiple eligible attempts are retained; no archives or conversions.
- The backend records receipt only after the complete bounded upload has been stored. The latest eligible **clean** attempt is selected; a pending/rejected attempt does not erase a previous clean one.
- Before-deadline receipt may finish scanning afterward. A pending attempt is not available or accepted as clean. A rejected attempt must show a clear failure; it does not silently earn an extension.
- A recorded student-specific extension replaces that student's effective deadline. Server-authoritative times are stored as UTC `timestamptz` and displayed with an explicit timezone.
- Ordinary deadline/extension changes cannot affect an already-published result. Deadline/extension writes and grade publication share an eligibility lock/version. Exceptional academic changes after publication must use an independently approved amendment/reassessment decision binding the immutable exact proposed attempt, score and feedback to the same student and assignment; no automatic grade reassociation or post-approval attempt selection.
- Assignment maximum score is permanently frozen once any result is published; denominator-wide reassessment is out of scope. Before first publication, maximum-score changes serialize against drafting/publication, increment the eligibility version and invalidate existing drafts until explicitly revalidated, including score-range checks.
- Proposed grading rule: publishing waits until the student's effective deadline and any timely pending scan are resolved. Draft/feedback version references identify exactly which attempt was graded. A newer eligible attempt invalidates a stale draft, rather than silently attaching the grade to another document.
- Published grades are revisioned. Amendments need a reason and independent eligible academic approval; the transaction checks the expected current revision. No self-marking or self-approval.
- Archived offerings are read-only except controlled amendments; access follows current enrollment/role policy. Retention of history is not automatic permission to view it.
- Proposed reporting default: counts/status summaries and scoped enrollment/assessment reports. Individually identifiable grades require explicit permission; aggregate data are not automatically anonymous, especially for small cohorts.

## 7. Intended security controls

### 7.1 Browser and client-originated requests

Treat all browser input as untrusted. React escaping is not permission to render arbitrary HTML: initially use plain-text announcements/feedback and avoid raw HTML injection. Use a tested CSP, `frame-ancestors`, `nosniff`, appropriate referrer policy, and HTTPS/HSTS after HTTPS readiness. Do not put secrets in client bundles.

Use a `__Host-` session cookie with `Secure`, `HttpOnly`, `Path=/`, no `Domain`, and proposed `SameSite=Lax`. The signed opaque identifier references PostgreSQL session state; no authentication tokens in local/session storage. A browser-session cookie is not a substitute for server expiry [S08–S10].

Require a session-bound synchronizer CSRF token/header on state-changing routes, validate expected origin where appropriate, and protect login/recovery endpoints too. No mutation through GET. CSRF exceptions must not be created simply to make a test pass. A same-origin design and SameSite cookie do not remove the CSRF requirement.

Frontend navigation checks are usability only. All backend requests re-evaluate current account, MFA, scope and resource authority. Personalized HTML/API/downloads are private/no-store; no CDN or service-worker caching of academic records. Accessibility checks cover keyboard access, field labels, validation, MFA, session-expiry warnings and upload status.

### 7.2 Identity and server-side requests

Use Argon2id with parameter benchmarking and bounded concurrency. Proposed initial floor is the OWASP Argon2id minimum at implementation time; stored hashes carry parameters and are upgraded when needed [S02, S11]. Allow password-manager paste, reject known-compromised passwords using an approved local check, and do not invent periodic password expiry or recovery security questions.

Invitation/recovery links use cryptographically random, expiring, single-use tokens; store one-way token hashes. Public registration remains disabled. Credentials must be set by the invited user, not support staff.

Password success alone grants only a short-lived, restricted MFA challenge/enrollment session. No course/API access until TOTP completes. TOTP seeds use AES-256-GCM with per-record nonce, versioned key ID and identity-bound associated data. Enforce replay protection, a documented narrow clock window, server time synchronization, and bounded verification attempts. Recovery codes are random, single-use and hashed [S03, S12].

Session idle expiry is 30 minutes; absolute lifetime 12 hours. Track creation time separately from rolling activity; regenerate the session at privilege/authentication transitions. Reauthentication is required for sensitive account/privilege changes, with a proposed five-minute freshness window. Suspension, password recovery, MFA recovery and explicit sign-out-everywhere revoke existing sessions.

Ordinary assisted recovery requires a known-person verification meeting plus a pre-established channel. Privileged recovery requires an independent authorized approver. It creates a short-lived restricted recovery path, not an unrestricted session or a support-selected password. Complete MFA re-enrollment before normal access, notify the user, record the event, and do not collect identity-document uploads for this demo.

Validate request schemas, reject unexpected fields, bound body sizes and pagination, encode output, and allowlist writable properties to prevent mass assignment. Use parameterized ORM/SQL operations. Check resource ownership/scope on every access; client-supplied user, course or role IDs are never authoritative.

Use per-account and per-source throttling for authentication/recovery, plus request/file quotas. Proposed defaults are selected during abuse testing; backoff must not create an indefinite attacker-triggered account lockout. Persist important attempt counters so a restart does not trivially reset them. Trust forwarded headers only from the configured edge, not arbitrary client proxies.

The server must not fetch user-supplied URLs or invoke shell commands with user input. Outbound HTTP targets are configured/allowlisted. Use TLS certificate verification, timeouts and retry budgets; protect against SSRF and metadata access through application/network restrictions. Do not expose stack traces or secret payloads in errors. Disable public API documentation/management routes in production.

### 7.3 Database, files, and keys

Use separate restricted identities for API, worker, migrations and backup. App identities cannot own schema or run unrestricted DDL. Database connections use a private network/local transport with authenticated access and SCRAM where applicable; PostgreSQL has no host-published port. Review roles, grants, connection limits and backup privileges explicitly.

Enforce keys/constraints and transactions as described in `data-model.md`. Database schema changes are version-controlled, reviewed and tested on a disposable database before release. No broad cascade deletion of grades, submissions, approvals or audit history.

Proposed data-at-rest default: LUKS2-encrypted application-data volume for PostgreSQL and file volumes, rather than an unverified claim about provider disk encryption. Startup must fail closed when the volume is unavailable; never fall back to an unencrypted directory. Manual unlock after reboot is an acknowledged availability/key-custody trade-off. Test this before accepting the four-hour recovery objective. Root/host metadata and provider access are not automatically protected by this application-data volume.

Keep encryption keys outside PostgreSQL and Git. Separate keys for TOTP encryption, session signing, backups and audit checkpoints; load restricted runtime material from protected configuration/tmpfs, and retain separately protected recovery copies. Rotation procedures must include historical key IDs and a restoration exercise. An attacker controlling the running host can use resident keys; encryption is not a boundary against root [S18].

Uploads use randomized internal names and exclusive private paths; original filenames are display metadata only. Verify size, extension and detected format, reject path traversal/symlinks, and never execute/convert PDFs. Scan in an isolated, resource-limited worker; failed/unavailable/stale scanning fails closed with a visible pending/error state. A clean result reduces risk but is not a guarantee of safety.

Proposed queue default: PostgreSQL transactional outbox plus pg-boss dispatch/reconciliation. Job side effects are idempotent. Expiring invitation secrets needed by email workers are encrypted in transient job payloads and erased after delivery/expiry, not stored as plaintext logs or permanent outbox data. Content hashes identify the exact scanned bytes. Download checks current permissions and returns an attachment with safe headers [S06].

### 7.4 Host and network

Use a supported Ubuntu LTS with a minimal package set, time synchronization, named operator account, key-based SSH, disabled root/password SSH, and prompt security patching. Container services use non-root identities, dropped capabilities, no privileged mode, no Docker socket mounts, resource limits, and read-only root filesystems where compatible. CI builds images; the VPS does not need to compile the frontend alongside scanning traffic.

Use a provider firewall plus host filtering where available. Allow HTTPS, HTTP only for redirect/ACME, and a restricted WireGuard UDP entry. Allow SSH on the VPN interface only. Block direct service/database/ClamAV/metrics exposure, inspect IPv6, and test Docker-published ports from an external host. UFW alone is not evidence of effective container filtering [S15].

Caddy terminates TLS; Coraza/CRS inspects public page/API routes, including login and uploads. Tune bounded multipart inspection and exclusions using legitimate traffic; no blanket WAF bypass on the upload endpoint. Record WAF mode/rules/version and acceptance/false-positive results. A pinned custom connector build and maintenance review are required [S14].

Protect repository, cloud, registrar, backup and mail-provider accounts with MFA, restricted credentials and separate administrative duties where practicable. Use pinned CI actions/images, minimal workflow permissions, protected deployment secrets, reviewed changes and manual release approval. CI source/runner compromise remains a threat, not solved by containerization.

### 7.5 Users, logging, and incident response

Provide concise guidance on password managers, authenticator setup, recovery-code storage, phishing, suspicious-login reporting, session revocation, and synthetic-only uploads. Support verification must not rely on an email request alone.

Record structured security/academic audit events: actor identifier, action, target, scope, timestamp, outcome, correlation ID and relevant revision/approval reference. Never log passwords, tokens, cookies, MFA seeds, full request bodies or document contents. Grade history stores approved old/new values in the protected academic model; routine exported audit events need not duplicate grades.

Successful sensitive mutations and their audit/outbox event must commit together. High-risk mutations fail if their required audit transaction cannot be recorded. Ship integrity-checkable audit batches off-host with restricted access and separately stored checkpoints. Proposed export interval: five minutes, with alerts on lag. Do not claim WORM/immutability: a privileged attacker may stop forwarding and the export window leaves a loss interval. Approval of storage/credential isolation is still required.

Retain access logs 14 days and audit events 90 days, with enforced expiry across local and exported copies. Encrypted backups expire after 30 days. Close evaluator access and remove real account profiles 30 days after the final assessed discussion, unless an explicit assessment extension is recorded. Preserve only justified minimized identifiers in still-retained audit events; pseudonymous identifiers are not automatically anonymous.

Monitor API/frontend health, queue age, scanner health/signature freshness, resource/disk pressure, backup/export success and suspicious authentication. Send alerts to the actual operator. An on-VPS checker cannot independently detect total VPS failure; an off-host heartbeat/uptime check and tested delivery path are required before claiming outage alerting.

Incident runbook: triage, contain/revoke, preserve evidence, assess affected data and legal notifications, remediate, recover, validate and review. The operator is not a 24/7 SOC. Exact duties and notification deadlines require current legal confirmation, not assumptions in a technical runbook.

## 8. Reliability and recovery targets

Targets, not achieved measurements:

| Objective | Proposed acceptance |
| --- | --- |
| Demonstration population | 500 synthetic accounts |
| Interactive concurrency | 50 simultaneously active users under a documented mixed workload |
| Upload concurrency | Five simultaneous bounded PDF uploads; scans may queue at a lower concurrency |
| Ordinary API latency | p95 at most one second for the agreed request mix; separately report errors and exclude neither failed requests nor slow endpoints without explanation |
| Upload/scanning | Measure upload receipt, queue wait and scan duration separately; no one-second scan promise |
| RPO | At most 24 hours of accepted data loss; consistent backups at least daily, with a proposed 12-hour schedule and consistency-point age monitoring |
| RTO | At most four hours from declared recovery start to verified service on a clean machine, with required keys and provider access available |
| Availability | Single VPS; no high-availability or uptime-SLA promise. _Brief 2026/27:_ this now describes the demo environment only; business-continuity recommendations for the data center (N5, #40) address scenario production |

Backups run at least daily, with a proposed 12-hour schedule to leave export/retry margin against the 24-hour RPO. Use a coordinated maintenance window: drain relevant workers/mutations, obtain a consistent PostgreSQL dump and matching accepted-file manifest/snapshot, encrypt/export, verify, then resume. Measure recoverable-point age from the snapshot's consistency time, not the upload completion time; a last-good recoverable point older than 24 hours is an RPO breach, even if a backup job recently ran. Do not claim a live `pg_dump` plus arbitrarily changing file copy is necessarily consistent. Keep the most recent successful backup until a newer verified one exists, alert on age/failure, and preserve the 30-day deletion boundary.

Restore on a clean machine, obtain keys through the documented independent custody path, verify database/file hashes and migration compatibility, and put all restored real accounts into a fail-closed recovery hold. Invalidate restored sessions, action tokens, TOTP factors and recovery codes; void pending approval/recovery requests. Reapply independently retained deletion/suspension/revocation records, including role scope, enrollment/withdrawal and teaching changes. Never accept restored authority or credentials as evidence of current entitlement.

Release a real account only after known-person verification, password/MFA re-enrollment and reconciliation against an independently confirmed current access roster; privileged restoration additionally requires independent authorized approval. Gaps in reconciliation keep access held. Offline designated recovery authorities are documented separately rather than bootstrapped from untrusted restored administrator roles. Synthetic accounts may be regenerated from reviewed fixtures. Reconcile outbox/jobs without duplicate side effects and run health/authorization tests, including a role/factor revocation after the chosen backup. Recheck that old backups cannot reintroduce expired audit data or deleted accounts. The timed recovery exercise must include safe restoration of designated real evaluator/test accounts, not merely a green login page. A successful backup upload alone is not a recovery test.

The RPO accepts a possible day's loss of submissions in a catastrophic failure. RTO depends on operator availability, working recovery credentials/keys and provider provisioning; measure and record those assumptions. Manual encrypted-data unlock was accepted in Q57; do not promise unattended recovery. The solo author's availability and unresolved independent-approval arrangements can delay recovery, so four hours remains a conditional test target, not a guaranteed end-to-end outage limit. A compromised-host recovery also requires a trustworthy restore point, not blindly restoring the newest snapshot.

## 9. Risk management and verification

Use a coursework-scaled **NIST SP 800-39-informed** frame/assess/respond/monitor process, with **SP 800-30 Rev. 1** guiding assessment. This is not a claim of a formal federal RMF authorization or organizational certification [S04–S05].

Deliver a risk register and 5×5 likelihood/impact matrix with documented rating anchors, inherent scores, proposed treatments, owners, evidence, residual-risk reassessment and acceptance decisions. Multiplication/rating bands are a project convention, not a mandated NIST formula. Initial illustrative scores are not empirical probabilities; residual ratings remain unverified until controls are tested.

Use **OWASP ASVS 5.0.0**, reviewing Level 1 and Level 2 applicability, with a finalized list of version-qualified requirement IDs before submission. Map selected requirements to design, code/configuration, test, evidence and review status. Do not claim blanket ASVS Level 2 compliance. Use OWASP Developer Guide and relevant Cheat Sheets for secure coding [S01–S03].

Release gates: passing permission/abuse tests; reviewed dependency/secret/static/container scans; authenticated dynamic/manual tests; no unresolved project-classified critical/high findings; tested restore; effective external exposure tests; legal/provider gates resolved. Agent review or clean scanner output is not a substitute for human understanding and test evidence.

The initial risk register, evidence catalog, workload definition and mandatory negative tests are in `security-verification.md`.

> **Brief 2026/27:** the severity bands are Low (1–4), **Medium** (5–9, formerly "moderate"), High (10–16) and Critical (17–25), with unchanged score ranges. The standalone Risk Register and Treatment Plan (.xlsx) keeps R01–R14, re-scored, and adds Simpsons University infrastructure, cloud, business-continuity and regulatory risks with fictional Simpsons **risk owners** (N4, #39).

## 10. Egyptian privacy/regulatory boundary

> **Superseded by ADR 0001.** The compliance baseline is now **GDPR, FERPA and applicable state-specific privacy laws**, which the brief makes mandatory for Simpsons University. The Egypt PDPL references, PDPC guidance and the closing statement that GDPR and FERPA are not asserted no longer apply. Designing against the baseline is still not a claim of certification or verified compliance; the scenario baseline and its GDPR/FERPA mapping are N3 (#38). The non-conflicting commitments in this section still stand: synthetic academic data, no sensitive categories, the 14-day/90-day/30-day retention limits, and no live personal records sent to agents, third-party AI or CI artifacts. The section is kept below as the submitted text.

Design with reference to Egypt's Personal Data Protection Law No. 151/2020 and applicable Executive Regulations (Decision No. 816/2025), subject to authoritative current applicability checks. Legal compliance depends on the actual operator, processing, purposes, permissions and circumstances; this technical design is not legal advice [S20].

Synthetic academic data reduce exposure, but real names/emails, logs, sessions and support interactions still need assessment. No general educational-prototype exemption is assumed. Real testers are invited adults; no real student/child records, identity documents, health information, national IDs, phone numbers, photos, advertising analytics or session replay are included.

Before real evaluator deployment: identify operator/privacy contact; confirm institutional authorization and any applicable licensing/DPO/notification/rights obligations; assess overseas storage/processing and actual recipients; map lawful purposes/grounds and retention; issue the notice; establish a rights-request/contact procedure. Do not describe consent as universal authorization for overseas processing.

Inventory not just the VPS: backup/audit storage, email subprocessors, DNS/registrar/provider support and any uptime checker/CI exposure. Germany is not a legal conclusion. No live personal records, tokens or production database copies may be sent to coding agents, third-party AI or CI test artifacts.

**Language decision updated in Q55:** the application remains English-first, but required Arabic notices will include both Arabic and English. This supersedes the earlier English-only privacy restriction. The existing research records PDPC Arabic-primary privacy-notice guidance; review the actual Arabic/English content and presentation against applicable requirements before real-user access. The translation decision is not evidence of legal compliance, overseas-transfer authorization or institutional permission. Do not promise fully compliant public/real-student deployment while these legal gates remain open. Current legal sources/verification limits are recorded in `sources.md` [S20].

GDPR, FERPA and ISO/IEC 27001 certification are not asserted to apply or be achieved merely because they are familiar names. Reassess actual legal scope if users, institutions or processing change.

## 11. Delivery milestones and evidence

| Milestone | Deliverables / exit evidence | Scheduling status |
| --- | --- | --- |
| M0 — design freeze | Final proposal, author/operator details, role matrix, ERD, provider quote, ASVS applicability, threat/risk register, signed open-item decisions | First assessment deadline to be confirmed |
| M1 — identity/authorization | Provisioning, password/MFA/recovery/session flows, scoped grants, bootstrap, negative permission tests | After M0 |
| M2 — academic vertical slice | Offerings/enrollment, materials/announcements, PDF quarantine/scan, attempt history, grades/amendments; real PostgreSQL integration tests | After identity boundary works |
| M3 — deployment/operations | Hardened VPS, TLS/WAF/VPN/firewall, isolated services, secret/key custody, backup/export/alerts, release pipeline | Legal gates before real evaluator access |
| M4 — verification/discussion | ASVS evidence, risk reassessment, authenticated testing, load results, clean-host restore, incident exercise, user/operator guidance, recorded limitations | Before the approximately December 2026 final discussion. _Brief 2026/27:_ submission due 13 December 2026; code and testing freeze 29 November, full draft 6 December, submit by 11 December |

Nightly agent execution may assist after a separately approved implementation plan. It does not create test evidence, authorize deployments or remove the author's duty to explain the code and security boundaries. No recurring job is scheduled by this proposal.

## 12. Approved planning boundary

The user approved the consolidated design/defaults as a validation baseline (Q59), preparation of an [implementation backlog and acceptance criteria](implementation-plan.md) (Q60), and local synthetic-data implementation/testing (Q62). Provisioning, purchases, deployment, real-user access and recurring agent execution still require separate authorization. Resolve the applicable open items in `decisions.md` before turning this into the submitted milestone-one contract or admitting real users. Partial [local foundation evidence](local-foundation.md) does not establish a completed proposal or delivered secure LMS.
