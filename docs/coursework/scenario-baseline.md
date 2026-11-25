# Simpsons University scenario baseline and compliance mapping

**Module:** KH6000CMD-Security, 2026/27 brief. **Ticket:** GitHub #38 (N3). **Prepared:** 16 November 2026, as a draft for the author, who writes as Simpsons University's **CISO**, to revise. The author owns the analytical argument. This document supplies the baseline facts, the inventory, the diagram and the mapping that the risk assessment (N4), the mitigation plan (N5) and the report (N7) draw on.

**Vocabulary** follows [`GLOSSARY.md`](GLOSSARY.md). **Decision record:** [ADR 0001](../adr/0001-adopt-simpsons-university-scenario.md). **Sources:** keys such as [C01] resolve in [`scenario-sources.md`](scenario-sources.md), formatted for APA 7. `pnpm check:scenario-baseline` guards this file's structure (see "How this file is guarded").

## How to read the labels

Three kinds of statement appear here, and none is allowed to pass as another.

| Label | Meaning |
| --- | --- |
| **Assumption** | A scenario figure or reading chosen for the coursework. The brief does not state it as a fact about Simpsons University (or states it only as a scenario premise). Each is listed in "Labelled assumptions". |
| **Implemented locally** | A control that exists in this repository, with the file or evidence document that records it. It was built and tested against synthetic data on a developer machine. It is not a production deployment, not an independent verification and not a certification. |
| **Planned data-center design** | A control the scenario production architecture would need, described in the proposal or specification, that does not exist as running software or infrastructure yet. It is never counted as a control in place. |
| **Not implemented** | Nothing in the repository does this. The report lists it as a **disclosed limitation** or hands it to the institution as a decision. |

**What "Implemented locally" is worth.** The evidence documents under `docs/security/` were written by an automated coding agent with local self-review. They record no independent human approval. They cite `.local/` log files that are not under version control, and [`docs/security/evidence-artifact-gaps.md`](../security/evidence-artifact-gaps.md) records that 21 of those cited files do not exist. Re-recording them is ticket #31. Read "Implemented locally" as "built, and recorded in an evidence document".

## Where the brief and the proposal disagree

The brief wins, and the report states each change openly. The submitted Milestone-1 proposal is frozen. The full decision is in ADR 0001 and the specification's "Brief 2026/27 alignment" section.

| Topic | Milestone-1 proposal | 2026/27 brief and this baseline |
| --- | --- | --- |
| Institution | One fictional university in Egypt | Simpsons University, a fictional mid-sized university whose location is not stated |
| Compliance baseline | Egyptian personal-data law as the review input; GDPR and FERPA not asserted | GDPR, FERPA and applicable state-specific privacy laws, mandatory; still no certification claimed |
| Target architecture | One hardened VPS, no high availability | An expanding on-prem data center. Cloud carries non-critical workloads, plus a minimal recovery site after a declared disaster |
| Single VPS | The proposal's single-host target architecture | Only the **demo environment**, a stand-in for one data-center host. Its limits are reported, not presented as scenario production |
| Budget | A US$30 per month ceiling | No budget in the brief. Costs use relative bands, and the baseline gives no price |
| Real evaluator access | Possible, behind human gates | Not planned (#33 closed as not planned). The demo environment holds synthetic accounts only |
| Arabic-and-English notices | Driven by an Egyptian notice requirement | Kept as a feature, with no legal driver (see GD01) |

**Proposal commitments that do not conflict still stand.** The proposal's controls (VPN-only administration, encrypted volumes, WAF, off-host encrypted backups, segmentation) carry over as data-center design. As of 16 November 2026 the live tracker shows the tickets that would deliver the infrastructure half still open: #26 host and administrative network, #27 TLS and release, #28 monitoring and off-host audit evidence, #29 encrypted backups, #30 restore, #32 capacity and recovery objectives, #34 incident exercises. Whatever is unfinished at the 29 November 2026 code freeze becomes a **disclosed limitation**. Nothing is declared dropped here.

## Labelled assumptions

Every row is an **Assumption**. Where the brief supplies the figure, the row says the brief is the origin, and it is still a scenario premise rather than a measured fact about a real institution. The decision on each belongs to the author as CISO.

| ID | Assumption | Label | Origin and use |
| --- | --- | --- | --- |
| A01 | About 12,000 students | Assumption | Scenario premise; sizes the user base and the data-subject population |
| A02 | About 1,000 staff | Assumption | Scenario premise; sizes the staff and privileged-role population |
| A03 | One main on-prem data center | Assumption | Scenario premise; the home of every critical workload |
| A04 | 1 TB of storage in the data center | Assumption | Scenario premise; capacity ceiling for the planned expansion |
| A05 | That storage is about 90% used (about 900 GB) | Assumption | Scenario premise; leaves about 100 GB free |
| A06 | Data grows about 25% a year | Assumption | Scenario premise; compounding growth assumed for the arithmetic below |
| A07 | Cloud regions are EU-only | Assumption | Scenario premise; bounds the international-transfer analysis (GD17) |
| A08 | No budget is stated, so costs use relative bands (Low, Medium, High) | Assumption | The brief gives none; the baseline invents no price, and N5 backs the bands with indicative public list prices |
| A09 | Simpsons University's location and the applicable states are unstated and stay unstated | Assumption | The brief gives none; no jurisdiction is chosen (see "State-specific privacy laws") |
| A10 | Simpsons University is an educational institution to which FERPA applies | Assumption | The brief makes FERPA mandatory; the funding condition that normally triggers coverage is not stated |
| A11 | Every student is an "eligible student", so FERPA rights belong to the student and not to a parent | Assumption | Reading of 34 C.F.R. § 99.3 for a university where students are in postsecondary attendance [C02] |
| A12 | Simpsons University is the controller of Aegis LMS personal data | Assumption | Reading of GDPR Art. 4(7) [C01]; the university decides purposes and means |
| A13 | The university may or may not be a public authority; this is not decided | Assumption | Matters for lawful basis under Art. 6(1) (see GD08); the brief does not say |
| A14 | The recovery site holds no readable personal data until a disaster is formally declared | Assumption | Design premise for the "pilot light"; the design decision is N5's |
| A15 | Cloud providers are processors for ciphertext-only storage and for monitoring, and the university signs the terms | Assumption | Reading of Art. 28 [C01]; no provider has been contracted or purchased |
| A16 | The Recovery Point Objective is at most 24 hours and the Recovery Time Objective at most four hours | Assumption | Acceptance targets from the proposal and specification; never measured |
| A17 | Aegis LMS's share of the 1 TB is not known | Assumption | No measurement exists; the baseline does not invent one |

**Derived arithmetic, not a measurement.** If A05 and A06 hold, 900 GB growing 25% a year reaches the 1 TB ceiling after ln(1.111) / ln(1.25), about 0.47 years, or about **5.7 months**, and holds about 1.125 TB after one year. This is the planning case for the data-center expansion, shown to size the problem. It is not a forecast for any real data center.

## Asset inventory

The brief's initial infrastructure, Aegis LMS and its components, the planned expansion, candidate cloud services, people and data categories. **Classification rule** (glossary): a **critical workload** processes sensitive student or staff data, or its loss stops teaching and assessment, and stays in the on-prem data center (the recovery site after a declared disaster is the one exception). A **non-critical workload** holds no sensitive data in readable form, or its loss does not stop teaching and assessment, and may move to cloud services. For people and for data categories, the classification names the workload that processes them.

### Initial infrastructure (from the brief)

| ID | Asset | Classification | Reason |
| --- | --- | --- | --- |
| AS01 | Multiple servers in the on-prem data center | Critical workload | They run Aegis LMS and the databases holding student records, so their loss stops teaching and assessment |
| AS02 | 1 TB storage (A04, A05) | Critical workload | Holds education records and grades in readable form |
| AS03 | Routers | Critical workload | Supporting network for AS01 and AS02; loss isolates every critical workload |
| AS04 | Switches | Critical workload | Same dependency as AS03; they carry internal traffic and the segmentation |
| AS05 | Firewalls | Critical workload | The perimeter and segmentation control; a failure or misconfiguration exposes AS01 |
| AS06 | On-prem backup systems | Critical workload | Hold readable copies of the same data as AS02 |

### Aegis LMS and its components

| ID | Asset | Classification | Reason |
| --- | --- | --- | --- |
| AS07 | Aegis LMS web front end (Next.js) | Critical workload | Serves every teaching and assessment interaction; it is a session-bearing boundary |
| AS08 | Aegis LMS API (NestJS), the authorization authority | Critical workload | Enforces scoped permissions over grades and submissions |
| AS09 | Background worker (scanning, notifications, retention sweep) | Critical workload | Processes uploads and mail containing student data, with narrow database grants |
| AS10 | PostgreSQL database | Critical workload | The system of record for identities, enrollment, submissions, grades and audit |
| AS11 | Private file volumes (quarantine and accepted PDFs) | Critical workload | Student submissions and teaching materials in readable form |
| AS12 | ClamAV scanning service | Critical workload | Receives every student upload before acceptance; if it fails, submission stops |
| AS13 | Edge: Caddy with Coraza WAF and OWASP CRS | Critical workload | Sits inline on every request; its failure is a loss of access to Aegis LMS |
| AS14 | Runtime key material (TOTP, session, mail, backup, audit-checkpoint keys) | Critical workload | Compromise exposes sealed secrets; loss blocks recovery of encrypted backup copies |
| AS15 | Administrative path (VPN, SSH, operator access) | Critical workload | Privileged control over every other critical asset |
| AS16 | Planned expansion: added servers and storage in the data center | Critical workload | Will host the same critical workloads; sized by the 5.7-month derived case |
| AS17 | Transactional mail relay for account and security notices | Critical workload | Messages carry personal addresses and one-time links; local synthetic mail capture only today |

### Candidate cloud services and the recovery site

| ID | Asset | Classification | Reason |
| --- | --- | --- | --- |
| AS18 | Encrypted backup copies in an EU cloud region | Non-critical workload | Encrypted before they leave the data center, with keys held on-prem, so the cloud holds only ciphertext (glossary) |
| AS19 | Recovery site, a minimal standby "pilot light" in an EU cloud region | Critical workload | After a declared disaster it runs Aegis LMS and handles readable student data. It is the documented exception to on-prem hosting and is time-limited |
| AS20 | Uptime monitoring and alerting (HTTPS checks, backup heartbeats) | Non-critical workload | Should carry no personal data (a design limit to verify); losing it does not stop teaching |
| AS21 | DNS records and public TLS issuance | Non-critical workload | Hold no personal data; availability matters, so N4 treats the dependency as a risk |
| AS22 | CI service and source repository | Non-critical workload | Hold code and synthetic test data only; no live personal records may reach CI (specification, section 12) |
| AS23 | Demo environment (a single VPS in an EU region, synthetic accounts) | Non-critical workload | Holds only synthetic data and stands in for one data-center host; it is not scenario production |

### People and roles

| ID | Asset | Classification | Reason |
| --- | --- | --- | --- |
| AS24 | Students, about 12,000 (A01), as data subjects and eligible students | Critical workload | Their grades, submissions and identities are processed by Aegis LMS |
| AS25 | Teaching staff: instructors, teaching assistants, course coordinators | Critical workload | Hold scoped duties over assessment; they author grades and feedback |
| AS26 | Academic and registry administration: academic managers, registrars, content officers, student support | Critical workload | Provision enrollment and accounts; they hold scoped views over student records |
| AS27 | Security, audit and governance roles: security officer, auditor, designated authority | Critical workload | Approve privileges and review privacy requests; no default access to coursework |
| AS28 | Platform administrators and infrastructure operators (staff total about 1,000, A02) | Critical workload | Root and database trust sits below application roles and is not constrained by them |
| AS29 | Named fictional risk owners such as the Head of IT Infrastructure and the Data Protection Officer | Critical workload | Scenario roles, not real appointments; they own treatments for risks to critical workloads |

### Data categories

| ID | Asset | Classification | Reason |
| --- | --- | --- | --- |
| AS30 | Account identity: display name, canonical email, account status | Critical workload | Personal data; basis for every access decision |
| AS31 | Authentication secrets: Argon2id password hashes, sealed TOTP seeds, recovery-code hashes, session rows | Critical workload | Their exposure enables account takeover |
| AS32 | Academic structure and enrollment: organisation units, courses, offerings, enrollment, teaching assignments | Critical workload | Enrollment is directly related to a student (an education record, FERPA 34 C.F.R. § 99.3) |
| AS33 | Assignments, extensions and PDF submissions | Critical workload | Student work product; an education record |
| AS34 | Grades, feedback and grade amendments | Critical workload | The most sensitive education records; immutable once published |
| AS35 | Teaching materials and announcements | Critical workload | Contain no student personal data, but their loss stops teaching |
| AS36 | Audit events, access log, privacy-request and retention records | Critical workload | Hold person references and security history; minimised by design, still personal data |
| AS37 | Non-personal operational telemetry (health, queue age, heartbeat) | Non-critical workload | Intended to carry no personal data; loss does not stop teaching |

**Categories the data model does not hold.** The proposal excludes health, disability, counselling, payment, HR and finance data, and national identification numbers or dates of birth (`docs/data-model.md`, `docs/position-map.md`). Aegis LMS therefore holds none of the GDPR Art. 9 special categories by design, and the baseline treats that as a design fact to preserve, not a legal conclusion.

## Data flows and trust boundaries

The diagram shows the **scenario production** architecture. Solid arrows exist, at least as a local rehearsal. Dashed arrows are planned data-center design with no running implementation. Every subgraph is a trust boundary, and a flow that crosses one is listed in the table below.

```mermaid
flowchart TB
  subgraph TB1["Trust boundary: untrusted networks and browsers"]
    USER["Students, staff, evaluators: browsers"]
  end

  subgraph TB2["Trust boundary: on-prem data center edge"]
    EDGE["Edge: Caddy, Coraza WAF, OWASP CRS"]
  end

  subgraph TB3["Trust boundary: on-prem application and data zone"]
    WEB["Next.js front end"]
    API["NestJS API: authorization authority"]
    WORKER["Worker: scan, notify, retention sweep"]
    SCAN["ClamAV scanner"]
    DB[("PostgreSQL on encrypted volume")]
    FILES[("Private file volumes")]
    MAIL["Mail relay"]
    BACKUP["Backup and audit-export service"]
    KEYS["Key material held on-prem"]
  end

  subgraph TB4["Trust boundary: administrative path"]
    OPS["Named operators over VPN"]
  end

  subgraph TB5["Trust boundary: EU cloud, encrypted backup store"]
    BSTORE[("Encrypted backup copies: ciphertext only")]
  end

  subgraph TB6["Trust boundary: EU cloud, recovery site"]
    PILOT["Pilot light: Aegis LMS after a declared disaster"]
  end

  subgraph TB7["Trust boundary: third-party monitoring"]
    MON["Uptime and heartbeat monitoring"]
  end

  subgraph TB8["Trust boundary: demo environment, synthetic data only"]
    DEMO["Single VPS standing in for one data-center host"]
  end

  USER -->|"F01 HTTPS"| EDGE
  EDGE -->|"F02 filtered requests"| WEB
  EDGE -->|"F02 filtered requests"| API
  WEB -->|"F03 session-bearing calls"| API
  API -->|"F04 SQL, narrow grants"| DB
  API --> FILES
  WORKER --> DB
  WORKER -->|"F05 scan"| SCAN
  WORKER --> FILES
  WORKER -->|"F06 notices"| MAIL
  OPS -.->|"F07 VPN, SSH keys"| BACKUP
  BACKUP -.->|"F08 encrypt before leaving"| BSTORE
  BACKUP --- KEYS
  BACKUP -.->|"F09 heartbeat, no personal data"| MON
  BSTORE -.->|"F10 restore after declaration"| PILOT
  KEYS -.->|"F10 keys released"| PILOT
  DEMO -.->|"F11 synthetic only"| MON
```

| Flow | From to | Data | Protection | Status |
| --- | --- | --- | --- | --- |
| F01 | Browser to edge (TB1 to TB2) | Credentials, session cookie, uploads up to 20 MiB, grades | HTTPS; WAF; CSRF and exact-origin checks | Implemented locally with a local certificate authority; public TLS is #27, open |
| F02 | Edge to web and API (TB2 to TB3) | The same requests, filtered | One public origin; spoofable forwarding headers stripped; edge attestation token | Implemented locally (`infra/edge/Caddyfile`) |
| F03 | Web to API (inside TB3) | Session-bearing calls | Allowlisted routes; the front end holds no authority | Implemented locally |
| F04 | API and worker to database and files (inside TB3) | All education records | Separate database identities; fail-closed LUKS2 storage guard | Implemented locally on a Linux rehearsal; the real host is #26, open |
| F05 | Worker to scanner (inside TB3) | Uploaded PDFs | Private scanning; "scanner unavailable" is never "clean" | Implemented locally with real ClamAV |
| F06 | Worker to mail relay (inside TB3) | Notices with one-time links | Only synthetic recipients accepted; links are single-use | Implemented locally to a local mail capture tool only; a production relay is not designed |
| F07 | Operators to host (TB4 to TB3) | Administrative commands | VPN-only administration; SSH keys | Planned data-center design; host setup is #26, open |
| F08 | Backup service to cloud store (TB3 to TB5) | Encrypted backup copies | Encrypted before leaving; keys stay on-prem (AS14) | Planned data-center design; #29, open |
| F09 | Backup and monitoring to third party (TB3 to TB7) | Heartbeats and availability checks | Payload limited to the check result; no personal data | Planned data-center design; #28, open |
| F10 | Cloud store to recovery site (TB5 to TB6) | Ciphertext, then keys on a declared disaster | Formal declaration; time-limited; recovery-hold on restored accounts | Planned data-center design. The restore is rehearsed on a local VM (#30, open), not on a cloud recovery site |
| F11 | Demo environment to monitoring (TB8 to TB7) | Synthetic availability checks | Synthetic data only; `noindex`; no registration | Planned for the demo environment; #26 to #28, open |

**Boundary summary.** The brief's central rule shows in the diagram. Readable personal data lives in TB3 and, after a declaration, in TB6. TB5 and TB7 are cloud-facing and are meant to receive only ciphertext or availability results. TB8 never holds real data.

## Compliance mapping

**Limits of the claim.** No certification is claimed. Mapping an obligation to a control shows how the design addresses the obligation. It does not show that Simpsons University complies, that any regulator or auditor accepts the control, or that the legal analysis is complete. A real compliance position needs the institution's own legal review, an appointed data-protection role, signed provider terms and operating evidence, none of which exist. A control marked **Implemented locally** covers the application behaviour only, on synthetic data.

**Controller and processor split (GDPR Art. 4(7), 4(8), 26, 28 [C01]).** Under A12, Simpsons University determines the purposes and means, so it is the controller. Under A15, any cloud provider that stores or monitors on its behalf is a processor and needs an Art. 28 contract. Aegis LMS itself is the university's own application, not a processor. FERPA has no equivalent split. It lets an institution treat an outsourced party as a **school official** only if that party performs an institutional service, is under the institution's direct control over use and maintenance of records, and is subject to the redisclosure limits of § 99.33(a) (§ 99.31(a)(1)(i)(B) [C02]).

### GDPR

| ID | Obligation | Aegis LMS and data-center control | Evidence | Status |
| --- | --- | --- | --- | --- |
| GD01 | Art. 5(1)(a) and Art. 12-14: lawful, fair and transparent processing; information to the data subject [C01] | The privacy-requests page states the synthetic-data scope, the closure-is-not-deletion distinction and three of the four retention periods, in English with Arabic notices alongside. It is a staff workflow page, not a reviewed Art. 13 notice: it names no controller, contact or lawful basis, and the page itself says a real deployment needs reviewed notices in both languages | `apps/web/app/privacy/page.tsx`, `docs/security/privacy-retention-evidence.md` | Implemented locally |
| GD02 | Art. 5(1)(b): purpose limitation [C01] | Scoped, default-deny permissions tie each action to a role, a scope and a purpose; no wildcard role. There is no written purposes register | `apps/api/src/permission-catalog.ts`, `docs/security/permission-evidence.md` | Implemented locally |
| GD03 | Art. 5(1)(c) and Art. 25: data minimisation, protection by design and by default [C01] | Privacy-request input is a four-field strict schema with no free text. The access log keeps method, route class and time only. The audit table has no payload column. No national ID or date of birth is held | `apps/api/src/privacy-policy.ts`, `apps/api/src/access-log.ts`, `apps/api/src/audit.service.ts`, `docs/data-model.md` | Implemented locally |
| GD04 | Art. 5(1)(d): accuracy [C01] | Published grades are immutable, and a post-publication correction needs an independent approver. This corrects academic records. It is not an Art. 16 request workflow (GD11) | `docs/security/amendment-evidence.md` | Implemented locally |
| GD05 | Art. 5(1)(e): storage limitation [C01] | Four named retention periods with enforced ceilings: access log 14 days, audit events 90, evaluator profiles 30, transient tokens 7. A bounded, idempotent sweep applies them. The periods do not cover exports, backups or restored copies, and no retention period is set for academic records or for the privacy-request record itself | `apps/api/src/retention.ts`, `docs/security/privacy-retention-evidence.md` | Implemented locally |
| GD06 | Art. 5(1)(f) and Art. 32: integrity, confidentiality and security of processing [C01] | Mandatory TOTP MFA; Argon2id password hashing; server-side sessions with idle, absolute and freshness limits; CSRF checks; scoped permissions with immediate revocation; independent approval of privileged roles; WAF edge; private PDF scanning; a fail-closed encrypted-volume guard; separated runtime keys | `docs/security/mfa-evidence.md`, `docs/security/session-evidence.md`, `docs/security/privilege-evidence.md`, `docs/security/edge-integration-evidence.md`, `docs/security/private-files-evidence.md`, `docs/security/encrypted-runtime-evidence.md`, `apps/api/src/keyring.ts` | Implemented locally |
| GD07 | Art. 32(1)(b)-(d): availability, resilience, restore and regular testing [C01] | Consistent encrypted backups, restore to a clean host, an off-host monitoring heartbeat, and exercises. Target RPO 24 hours and RTO four hours (A16), unmeasured | `docs/specs/aegis-lms.md` | Planned data-center design |
| GD08 | Art. 6(1): lawful basis for each purpose [C01] | The lawful basis is the controller's decision and depends on whether Simpsons University is a public authority (A13), because Art. 6(1)(f) does not apply to a public authority's tasks. Core teaching and assessment would normally rest on a task in the public interest, a contract or a legal obligation, and not on consent. The application records no basis per purpose | `docs/proposal.md` | Not implemented |
| GD09 | Art. 15: right of access [C01] | An `ACCESS` privacy request is recorded with a closed verification method and channel, reviewed within a 14-day handling window, and given a closed outcome. The workflow copies nothing: the data copy is supplied by the operator outside it. The 14 days sit inside the Art. 12(3) one-month limit | `apps/api/src/privacy.service.ts`, `docs/security/privacy-retention-evidence.md` | Implemented locally |
| GD10 | Art. 17: right to erasure [C01] | An approved `ERASURE` request closes access (`profile-access-closed`) and revokes sessions, factors and grants. It deletes no academic, grade or audit record, so history is retained. Whether Art. 17(3) exceptions justify that retention is a legal decision the baseline does not make | `apps/api/src/privacy.service.ts`, `docs/security/privacy-retention-evidence.md` | Implemented locally |
| GD11 | Art. 16 rectification, Art. 18 restriction, Art. 19 notification, Art. 20 portability, Art. 21 objection [C01] | None has a request workflow. A `RESTRICTION` decision is recorded but nothing reads it to limit processing. There is no data export. No Art. 19 recipient notification exists | `docs/security/privacy-retention-evidence.md` | Not implemented |
| GD12 | Art. 22: automated decision-making [C01] | Grades are set and published by named staff. The proposal excludes AI features, so there is no automated decision with legal effect. This is a property of the design, not a control to test | `docs/proposal.md` | Implemented locally |
| GD13 | Art. 24 and Art. 5(2): accountability [C01] | Sensitive mutations write an audit event in the same transaction. Each slice has an evidence document with limits stated. The controller must still be able to demonstrate compliance, which needs the missing items in this table | `apps/api/src/audit.service.ts`, `docs/security/asvs-applicability.md` | Implemented locally |
| GD14 | Art. 30: records of processing activities [C01] | The inventory and flow table in this file are inputs to a record. They are not one: they name no controller contact, retention period per category or recipients | `docs/coursework/scenario-baseline.md` | Not implemented |
| GD15 | Art. 33: breach notification to the supervisory authority within 72 hours of awareness, unless a risk is unlikely [C01] | No incident or breach-assessment workflow exists. Audit events and the retention sweep's records could feed detection and the timeline. Incident exercises are #34, a could-have ticket | `docs/security/privacy-retention-evidence.md` | Not implemented |
| GD16 | Art. 34: communication of a breach to the data subject [C01] | The notification outbox exists for security notices, but there is no breach-communication template or decision rule | `docs/security/notifications-evidence.md` | Not implemented |
| GD17 | Art. 44-49: transfers to third countries [C01] | Cloud regions are EU-only (A07), and backup copies leave the data center only as ciphertext with the keys on-prem. Whether a provider's own staff or support can reach data from outside the EEA, and which provider terms apply, is an open question for the provider inventory (#3, open) | `docs/specs/aegis-lms.md` | Planned data-center design |
| GD18 | Art. 4(7), 4(8), 26, 28: controller and processor split [C01] | Simpsons University as controller (A12); cloud storage and monitoring providers as processors (A15). No provider is contracted, and no Art. 28 terms exist | `docs/adr/0001-adopt-simpsons-university-scenario.md` | Planned data-center design |
| GD19 | Art. 35 and Art. 37: impact assessment and data-protection officer [C01] | No impact assessment has been done, and whether one is required is a legal question. The Data Protection Officer is a named fictional role that can own risks (AS29). It is not an appointment | `docs/coursework/GLOSSARY.md` | Not implemented |

### FERPA

| ID | Obligation | Aegis LMS and data-center control | Evidence | Status |
| --- | --- | --- | --- | --- |
| FE01 | Education records (34 C.F.R. § 99.3): records directly related to a student and maintained by the institution or a party acting for it [C02] | The records are AS32 to AS34 and part of AS36. Scoped permissions decide who may read each category, and aggregate reports withhold cells under five students | `docs/security/permission-evidence.md`, `docs/security/reports-evidence.md`, `apps/api/src/report-policy.ts` | Implemented locally |
| FE02 | School officials and legitimate educational interests (§ 99.31(a)(1)(i)(A) and (ii)): reasonable methods to limit officials to the records they need [C02] | Instructors, assistants and coordinators reach only their assigned offerings. Registry, support and security roles have no default grade or submission access. Named-record reports need a separate `report.identifiable` grant | `docs/security/permission-map.md`, `apps/api/src/scoped-authority.ts`, `docs/security/reports-evidence.md` | Implemented locally |
| FE03 | Outsourced parties as school officials (§ 99.31(a)(1)(i)(B)) and redisclosure limits (§ 99.33) [C02] | Cloud providers would hold only ciphertext (AS18) or availability data (AS20). The "direct control" and § 99.33(a) conditions would be met by contract. No contract exists | `docs/adr/0001-adopt-simpsons-university-scenario.md` | Planned data-center design |
| FE04 | Prior written consent before disclosure (§ 99.30) [C02] | Aegis LMS has no outward disclosure feature: no public API, no external-system integration, no public registration, and an allowlisted route set. It has no consent-capture mechanism, because it has no disclosure to consent to | `docs/proposal.md`, `docs/security/session-evidence.md` | Implemented locally |
| FE05 | Right to inspect and review education records, within 45 days (§ 99.10) [C02] | A student sees their own published grades and feedback. A wider records request uses the `ACCESS` workflow (GD09), which records the answer and sits well inside 45 days. The institution supplies copies of anything held outside Aegis LMS | `apps/web/app/results/page.tsx`, `docs/security/privacy-retention-evidence.md` | Implemented locally |
| FE06 | Right to request amendment and to a hearing (§ 99.20-99.22) [C02] | The grade-amendment workflow is a staff-initiated academic correction with an independent approver. It is not a student-initiated § 99.20 request, and no hearing procedure exists | `docs/security/amendment-evidence.md` | Not implemented |
| FE07 | Directory information and the right to opt out (§ 99.3, § 99.37) [C02] | Aegis LMS discloses no directory information. No designation, public notice or opt-out record exists. Which fields Simpsons University designates is the institution's decision. Note that § 99.3 lets a student identifier count as directory information only if it cannot be used to gain access to education records without another factor, and Aegis LMS's mandatory MFA is relevant to that test | `docs/security/mfa-evidence.md` | Not implemented |
| FE08 | Annual notification of rights (§ 99.7) [C02] | The privacy page is not the annual notification, which must tell students of the inspect, amend, consent and complaint rights | `apps/web/app/privacy/page.tsx` | Not implemented |
| FE09 | Record of requests and disclosures (§ 99.32) [C02] | `audit_event` records sensitive actions but not every read, and it is purged after 90 days (GD05). It is not a § 99.32 disclosure log, and the retention gap against the life of the education record is a finding for N4 | `apps/api/src/audit.service.ts`, `apps/api/src/retention.ts` | Not implemented |
| FE10 | Rights pass to the student when eligible (§ 99.5) [C02] | Under A11, no parent role exists in the role catalog, so no parental access path is built | `apps/api/src/permission-catalog.ts` | Implemented locally |

**Where the two regimes pull apart.** GDPR Art. 17 invites erasure and FERPA § 99.10 requires that records stay available for inspection. Aegis LMS resolves the tension in one direction: closing access leaves the education records in place (GD10). The report should present that as a deliberate retention choice that needs the institution's legal sign-off, not as a settled legal position. Part 99 as retrieved (§§ 99.1-99.67) has no section on breach notification, so the breach-notification duty in this scenario comes from GDPR Art. 33-34 and from any state law the author identifies.

### State-specific privacy laws

The brief makes "applicable state-specific privacy laws" part of the **compliance baseline**, but it names no state and does not locate Simpsons University (A09). The baseline therefore **names no state statute and assigns no jurisdiction**. This is a deliberate limit, not an oversight. The treatment is:

1. **Record the gap as a labelled assumption** (A09) and carry it into the risk register as a regulatory risk with a named risk owner, instead of resolving it by guessing.
2. **Design to the stricter of the two named regimes** where they differ, so a later state statute is more likely to be met than missed. An example is the 72-hour breach clock from GDPR Art. 33 as the working internal target.
3. **List the questions to answer** once a jurisdiction is chosen: whether a state statute covers the institution or exempts FERPA-covered records; whether it sets its own breach-notification period or content; whether it adds student-data or vendor-contract duties; and whether it sets retention rules for any category in AS30 to AS36.
4. **Use the conflict route FERPA itself provides.** If an institution cannot comply with FERPA because of a conflict with State or local law, 34 C.F.R. § 99.61 requires it to notify the Office within 45 days [C02]. The baseline mentions the route and does not invoke it.

## What the baseline does not do

- It does not choose a jurisdiction, a lawful basis, a retention period for academic records, or a provider.
- It gives no price, no measurement and no approval. Cost bands, the 24-hour RPO and the four-hour RTO are labelled assumptions or targets.
- It does not treat any evidence document as an independent verification. Each of them was written by an automated agent with self-review.
- It makes no claim that Simpsons University is GDPR- or FERPA-compliant, and it claims no ISO or other certification.
- It reads statute and regulation text from primary sources ([C01], [C02]) but is not legal advice and has not had legal review.

## How this file is guarded

`pnpm check:scenario-baseline` (`scripts/check-scenario-baseline.mjs`, tested by `scripts/check-scenario-baseline.test.mjs`) fails when:

- an assumption row (A01 and so on) is not labelled "Assumption";
- an asset row (AS01 and so on) is not classified as a critical or non-critical workload;
- a repository file cited in backticks does not exist;
- a compliance row says "Implemented locally" but cites no repository file, or uses a status outside the three allowed;
- a cited source key has no entry in `scenario-sources.md`;
- the diagram is missing, or no subgraph in it is labelled a trust boundary;
- the file drops "No certification is claimed" or the state-specific treatment;
- it uses a term the glossary lists under "Avoid".

The checker reads structure only. It cannot tell whether a mapped control actually satisfies the obligation, which remains the author's judgment.
