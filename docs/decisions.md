# Aegis LMS — decisions and review frontier

**Revision:** 0.4, 16 November 2026. Q62 authorizes local synthetic-data implementation following Q52–Q60 planning and Q61 independent-person availability. The 2026/27 brief decisions (BR01–BR10, below) supersede parts of Q1–Q62; superseded entries stay in place and are annotated, not rewritten. Paid provisioning remains the owner's: the owner buys the demo environment, and BR06 authorizes agent hardening, synthetic deployment and external scanning of that one host.

## Status vocabulary

- **Agreed:** explicit interview decision; not an implementation claim. Actual partial implementation evidence is recorded separately in [local foundation](local-foundation.md).
- **Approved baseline default:** engineering selection accepted under Q59, subject to compatibility/evidence checks; not an installed or verified control.
- **Proposed detail:** subordinate implementation choice still requiring validation; material scope/security/cost/operational changes require user approval.
- **Open gate:** unresolved fact/decision that must not be concealed as a promise.
- **Excluded:** outside initial assessed scope.

## Design tree

```text
Secure LMS coursework
├── Product: one fictional Egyptian university; synthetic academic data [agreed; university superseded by BR01: Simpsons University, ADR 0001]
│   ├── Course/term/enrollment/submission/grade lifecycle [agreed]
│   └── Detailed schema and grading race semantics [baseline approved; unverified]
├── Identity: provisioned accounts + password/TOTP + revocable sessions [agreed]
│   ├── Scoped role families and dual approvals [agreed]
│   └── Exact grant matrix/bootstrap/library integration [review required]
├── Architecture: Next + Nest + PostgreSQL; VPS/Compose; worker [agreed; VPS now the demo environment only, BR03/BR05]
│   ├── Scenario production: critical workload in the on-prem data center; cloud for non-critical workloads and an EU recovery site [BR03]
│   ├── Demo environment: one Contabo Cloud VPS 4 standing in for a data-center host [BR05]
│   ├── ORM/session/queue selections [baseline approved; versions/connector compatibility gate]
│   └── Host quote, encryption unlock and external alert/storage credentials [open gates]
├── Assurance: ASVS-selected requirements + risk matrix + evidence [agreed]
│   └── Actual ASVS IDs, findings, residual ratings and named owners [open/not yet tested]
└── Governance: Egypt; adult invited real testers; English-first app [agreed; Egypt and real testers superseded by BR02/BR07: GDPR/FERPA/state-specific baseline, synthetic-only demo environment]
    ├── Real operator/institution/transfer permissions [open gates; not pursued under BR07]
    └── Required Arabic notices also include English [agreed; content/legal review open; kept as a feature, no longer legally driven, BR02]
```

## Interview traceability

| Questions | Result |
| --- | --- |
| Q1 | User requests agent-heavy execution/nightly assistance and assumes ample tokens; no actual schedule, team size or calendar-hours commitment created |
| Q2/Q6 | No rubric supplied; final approximately December 2026; exact dates unknown. _Superseded by BR08: the 2026/27 brief supplies the marking criteria and a 13 December 2026 deadline_ |
| Q3–Q5 | Fictional single university, synthetic academic records, free stack selection, only implementable commitments. _The university is Simpsons University (BR01, ADR 0001)_ |
| Q7 | Core LMS scope accepted; optional video/chat/AI/payments/exams excluded |
| Q8/Q11 | Position-to-scoped-role mapping; multiple roles with duty-based limits; no extra access for no-duty positions |
| Q9 | Egypt jurisdiction; not a determination of every applicable legal duty. _Superseded by BR02 (ADR 0001): GDPR, FERPA and state-specific privacy laws_ |
| Q10/Q12 | Closed provisioned accounts and controlled enrollment/teaching assignment |
| Q13/Q23 | Mandatory password + authenticator TOTP for everyone; one-use recovery codes; no initial SMS/passkeys |
| Q14/Q21 | VPS; provisional US$30/month infrastructure ceiling, domain separate. _Superseded by BR03/BR05: the VPS is the demo environment only; the brief sets no budget, so costs use relative bands_ |
| Q15/Q16 | User familiar with multiple backend frameworks; explicitly selected NestJS + Next.js + PostgreSQL after C#/Express/single-Next discussion |
| Q17 | One repository, modular backend monolith, separate processes, same-origin reverse proxy; private PostgreSQL |
| Q18 | TA drafts, instructor publishes, independent academic approval/reason for post-publication amendments |
| Q19 | PDF-only teaching materials/submissions; 20 MiB maximum; private quarantine/scanning/downloads |
| Q20 | Invited adult evaluators/staff; no real student work. _Superseded by BR07: real evaluator access (#33) is not planned; synthetic accounts only_ |
| Q22 | PostgreSQL server-side sessions, opaque secure HttpOnly SameSite cookie, CSRF, rotation, 30-minute idle/12-hour absolute expiry |
| Q24 | Independent approved privileged-role grants/scope expansion; audited bootstrap |
| Q25 | Single VPS/no HA; daily encrypted off-host backups; RPO24h/RTO4h subject to demonstration. _Single VPS/no HA now describes the demo environment only (BR03); backups and RPO/RTO stand_ |
| Q26 | Audit90d/access14d; off-host audit copies, minimized logs, no secrets |
| Q27 | ASVS5.0.0 L1/L2 applicability review; selected requirements, not blanket L2 compliance |
| Q28 | SP800-39-informed management / SP800-30 assessment, project-defined 5×5 register/matrix. _Band 5–9 renamed Medium (BR04)_ |
| Q29 | Self-hosted WAF agreed; Caddy/Coraza/CRS remains a proposed compatibility-dependent combination |
| Q30 | Hardened Linux, TLS, VPN-restricted SSH, private services, patches/reproducible configuration |
| Q31 | Automated/manual security release gate; no unresolved project-classified critical/high findings |
| Q32 | University/faculty/department/catalog/term/offering relational model |
| Q33 | Individual versioned PDF attempts, latest eligible clean attempt; explicit extensions, no automatic late penalties |
| Q34 | Suspension/session revocation; withdrawal/reassignment remove current access; retained history; archived read-only except amendments |
| Q35 | Verified assisted recovery; extra approver for privileged users; no ID-document uploads or email-only MFA disablement |
| Q36 | Support/platform roles lack default grades/submissions; scoped academic/audit access |
| Q37 | Prototype designed with reference to Egyptian law; no blanket independently verified compliance/certification. _Superseded by BR02: designed against GDPR/FERPA; still no certification claim_ |
| Q38/Q47 | Frankfurt/Germany preferred, not fixed; research nearby German regions within budget; transfer review remains independent. _Superseded by BR05: Contabo EU region for the demo environment; EU-only cloud regions_ |
| Q39 | Minimal real account/security information; no national IDs, phones, DOB/photos/health, ads/session replay |
| Q40 | Close real evaluator profiles30d after final assessed discussion; backup30d; access14d/audit90d remain separately bounded |
| Q41 | Historical decision: English only; superseded by Q55 for required Arabic-and-English notices while the application remains English-first |
| Q42/Q43 | Argon2id, hashed recovery tokens/codes, encrypted TOTP seeds, separated keys; restricted DB identities/constraints/transactions |
| Q44 | Compose, CI-built pinned artifacts, separate deployment secrets, tested rollback; no Kubernetes |
| Q45 | Target500 synthetic accounts/50 active users/5 uploads; ordinary API p95<=1s under a defined workload; not achieved yet |
| Q46 | Transactional email for invitation/recovery/security; announcements in-app; no mail server |
| Q48 | Private local file volumes and PostgreSQL metadata; separate PostgreSQL-backed worker/queue; no Redis solely for jobs |
| Q49 | Operator monitoring/alerts and incident tabletop, not24/7 staffed operation |
| Q50 | Select justified engineering defaults and produce consolidated review; no implementation/purchases/deployment authorization |
| Q51 | Working name Aegis LMS; placeholders allowed for author/institution/team and operator details |

## Approved baseline defaults — Q59

Prisma + reviewed SQL constraints; Express adapter with express-session/connect-pg-simple/csrf-sync/argon2/otplib; pg-boss/outbox; LUKS2 application-data encryption and manual unlock; restic; Pino; WireGuard; CI/test/scanner tools; five-minute authentication freshness/audit-export interval; defined grading publication eligibility; one account per known person initially; off-host uptime check; risk rating anchors and test workload.

The user accepted these as a baseline to validate, including the review's grading safeguards. This is not approval of an untested integration or permission to silently change security, cost, scope or operating burden. No application/spike code, purchase, provisioning, deployment or recurring job is authorized.

## Follow-up decisions — Q52–Q62

| Question | Confirmed decision |
| --- | --- |
| Q52 | Keep author/student/institution details as visibly marked placeholders until supplied; required before assessed submission |
| Q53 | Solo coursework; subsequent Q61 confirms someone can participate independently, with appointment/authority still pending. Synthetic approval actors demonstrate software rules, not real independent oversight |
| Q54 | December 2026 remains approximate; no new rubric/milestone dates supplied; schedule by dependency rather than invented dates. _Superseded by BR08_ |
| Q55 | English-first application; privacy or other notices requiring Arabic may include Arabic, always with English too. Supersedes Q41's English-only privacy choice. _The notices stay; no Egyptian requirement drives them (BR02). From 5 December 2026 the Arabic text sits behind the "Arabic notices" header button, always beside the English text; it is off by default and remembered per browser._ |
| Q56 | Keep real-user/public access closed until actual operator/contact and required institutional/legal arrangements are established; local synthetic-data work may proceed once implementation is authorized. _Still applies; BR07 opens only a synthetic-only public demo_ |
| Q57 | Manual encrypted-data unlock accepted; exact custody, separately recoverable keys and recovery procedure still need design/evidence; availability dependence remains explicit |
| Q58 | No existing VPS/domain/mail/backup/repository-CI service setup assumed; resources can be acquired later. US$30/month infrastructure ceiling and domain separate remain; no procurement authorization. _Superseded by BR05/BR06_ |
| Q59 | Consolidated design and engineering defaults accepted as the validation baseline; material changes return for approval |
| Q60 | Produce implementation backlog and acceptance criteria only; hold application code, provisioning, purchases and recurring agent schedules |
| Q61 | A trusted adult can participate in occasional independent privileged-access/recovery approvals. Identity, willingness/role confirmation, eligibility, authority, availability and offline recovery arrangements must be documented before enabling the corresponding real operations; no appointment or key transfer assumed |
| Q62 | Authorize local compatibility checks, scaffolding, implementation and tests using synthetic data only; no purchases, external provisioning/deployment, real-user access or recurring schedules |

Exact versions for the initial local slice are pinned in the lockfile and image digests; local checks and limitations are recorded in [local foundation](local-foundation.md). This is not a complete support-lifecycle or production-compatibility verdict. Caddy/Coraza maintenance and full-edge integration remain specific risks.

## Brief 2026/27 decisions — BR01–BR10

Agreed with the owner on 1 November 2026 after the KH6000CMD 2026/27 brief replaced the earlier one. The decision record is [ADR 0001](adr/0001-adopt-simpsons-university-scenario.md); the working rules are the [specification's "Brief 2026/27 alignment" section](specs/aegis-lms.md); the vocabulary is in [`coursework/GLOSSARY.md`](coursework/GLOSSARY.md). Where these conflict with an earlier Q-decision, these win.

| Decision | Agreed result |
| --- | --- |
| BR01 | Aegis LMS is the LMS of Simpsons University, a fictional mid-sized university whose location is not stated; the author writes as its CISO. Replaces the fictional Egyptian university |
| BR02 | Compliance baseline: GDPR, FERPA and applicable state-specific privacy laws. Replaces the Egypt PDPL baseline and the "do not assert GDPR/FERPA" rule. No certification claim. The Arabic-and-English notices stay as a feature |
| BR03 | Scenario production: Aegis LMS is a critical workload in the on-prem data center; cloud carries non-critical workloads only, plus an EU pilot-light recovery site used only after a declared disaster. The proposal's controls carry over as data-center design |
| BR04 | Severity bands Low (1–4), Medium (5–9), High (10–16), Critical (17–25); "Moderate" is renamed with unchanged ranges. R01–R14 are kept and re-scored, with Simpsons infrastructure, cloud, continuity and regulatory risks added; risk owners are fictional Simpsons roles |
| BR05 | Demo environment: one Contabo Cloud VPS 4 in an EU region (1-month prepaid, Ubuntu 24.04 LTS), a cheap project-owned domain, Mailpit only, Backblaze B2 EU encrypted backup copies, UptimeRobot and healthchecks.io, GitHub Actions with manual deploy approval |
| BR06 | The owner purchases every paid resource. With a dedicated, revocable agent SSH key, the agent may harden the host, deploy synthetic data and run external security scans against it. The agent never handles payment or secrets in tickets, logs or commits |
| BR07 | The publicly reachable demo environment holds synthetic `@example.invalid` accounts only: no registration, `noindex`, no marker logins. Real evaluator access (#33) is not planned |
| BR08 | Due 13 December 2026. Code and testing freeze 29 November, full draft 6 December, submit by 11 December. Work report-first |
| BR09 | Deliverables follow the brief: report (.docx and PDF, APA 7th, AI-assistance statement), standalone Risk Register and Treatment Plan (.xlsx), 12–15 slide presentation with a recorded demo, and the code. The author writes the analytical argument |
| BR10 | Proposal commitments that do not conflict with the brief stand. Anything unfinished at the freeze becomes a disclosed limitation, stated openly in the report. The submitted proposal in `output/milestone-1/` is not changed |

## Open gates before proposal freeze / real deployment

| ID | Unresolved item | Required disposition |
| --- | --- | --- |
| O01 | Author, student code, institution, actual operator/privacy contact | Solo confirmed; remaining placeholders explicitly authorized until submission. User supplies accurate details; confirm institutional accountability, not a fictitious controller |
| O02 | Exact milestones/final date and marking expectations | Obtain when announced; review the finite fictional position appendix and confirm the lecturer's interpretation and ASVS expectations. _Dates and criteria resolved by BR08; position-appendix interpretation remains open_ |
| O03 | VPS/storage/mail/registrar/uptime provider, exact region/stock/tax/currency/eligibility and total cost | Verified current quote under ceiling or explicit budget change; no purchase yet. _Providers chosen by BR05; the actual checkout total stays open until the owner supplies it_ |
| O04 | Overseas processing, operator permissions, applicable Egyptian regulatory duties | Institutional/qualified legal review using current authoritative materials; no automatic consent exemption. _Superseded by BR02: the scenario baseline maps GDPR/FERPA duties (N3, #38); with no real users (BR07), no real processing review is required for the demo_ |
| O05 | Arabic-and-English notice content, presentation and applicable requirements | Language exception approved in Q55; English-only restriction removed. Draft/review both versions and verify appropriate presentation before real-user access; permission to translate is not legal clearance. _No longer a legal gate (BR02); the unreviewed Arabic text is a disclosed limitation_ |
| O06 | Exact ASVS version-qualified requirements/exclusions and evidence mapping | Complete applicability appendix before assessed proposal; no blanket L2 claim |
| O07 | WAF connector, session/CSRF integration, supported runtime versions | Compatibility/security spike and pinned build; bring material architecture changes back for approval |
| O08 | Data-at-rest key custody/unlock; separately recoverable secrets; backup/audit export isolation | Manual unlock accepted in Q57; document actual custodian, mechanism, isolated recovery copy and recovery test; no assumed provider encryption/WORM |
| O09 | Named human duty owners and independent approval/recovery arrangements | Feasibility confirmed in Q61: a trusted adult can participate. Actual identity, confirmed duties/authority, eligibility/conflicts, availability and offline recovery procedure remain open. Synthetic-only simulation is not human oversight. Keep corresponding real workflows unavailable until arrangements are established; no single-operator override |
| O10 | Capacity/RPO/RTO and protection controls | Validate with evidence during implementation; not prerequisites to drafting, but required before delivery claims |

O01–O09 require resolution or explicit permissible disposition before their corresponding final proposal/deployment commitment. Missing rubric dates may remain a stated scheduling assumption, not an invented deadline. O04/O05 cannot be cleared merely by calling a risk accepted.

## Approval boundary and next deliverable

Q59 approves the consolidated baseline, Q60 authorizes the [implementation backlog and acceptance criteria](implementation-plan.md), and Q62 subsequently authorizes local synthetic-data execution. A partial local foundation now exists. The design is not yet submission-ready or deployment-cleared: the gates above still apply. No paid services, real-data processing, external deployment or recurring agent jobs are authorized or created.

## Independent design review — round 1

Review found three material design gaps: restored credentials/privileges could be resurrected, grade revisions needed same-student/same-assignment constraints, and post-publication deadline changes needed an explicit rule. The draft now specifies fail-closed restored accounts with fresh identity/access reconciliation, composite revision constraints, and serialized eligibility changes with no ordinary post-publication deadline edits. Smaller fixes add representable approval expiry, RPO consistency-point measurement/scheduling margin, and the fictional position appendix. These are design corrections, not passed implementation tests.

## Independent design review — round 2

The recheck confirmed the three original material findings resolved at design level and identified one further gap: changing an assignment's maximum score could reinterpret published grades. The draft now freezes that maximum permanently after first publication, serializes earlier changes against drafting/publication and invalidates existing drafts for revalidation. Denominator-wide reassessment remains out of scope. Amendment requests now bind the immutable exact proposed attempt, score and feedback, with same-student/same-assignment composite constraints; backup summaries consistently state at least daily with a proposed 12-hour schedule. E11 includes the corresponding negative and race scenarios. These responses have been checked for document consistency, not independently re-reviewed or implementation-tested; existing open gates remain unresolved.
