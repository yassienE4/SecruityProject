# Aegis LMS — decisions and review frontier

**Revision:** 0.3, 19 October 2026. Q62 authorizes local synthetic-data implementation following Q52–Q60 planning and Q61 independent-person availability. Paid provisioning and deployment remain unauthorized.

## Status vocabulary

- **Agreed:** explicit interview decision; not an implementation claim. Actual partial implementation evidence is recorded separately in [local foundation](local-foundation.md).
- **Approved baseline default:** engineering selection accepted under Q59, subject to compatibility/evidence checks; not an installed or verified control.
- **Proposed detail:** subordinate implementation choice still requiring validation; material scope/security/cost/operational changes require user approval.
- **Open gate:** unresolved fact/decision that must not be concealed as a promise.
- **Excluded:** outside initial assessed scope.

## Design tree

```text
Secure LMS coursework
├── Product: one fictional Egyptian university; synthetic academic data [agreed]
│   ├── Course/term/enrollment/submission/grade lifecycle [agreed]
│   └── Detailed schema and grading race semantics [baseline approved; unverified]
├── Identity: provisioned accounts + password/TOTP + revocable sessions [agreed]
│   ├── Scoped role families and dual approvals [agreed]
│   └── Exact grant matrix/bootstrap/library integration [review required]
├── Architecture: Next + Nest + PostgreSQL; VPS/Compose; worker [agreed]
│   ├── ORM/session/queue selections [baseline approved; versions/connector compatibility gate]
│   └── Host quote, encryption unlock and external alert/storage credentials [open gates]
├── Assurance: ASVS-selected requirements + risk matrix + evidence [agreed]
│   └── Actual ASVS IDs, findings, residual ratings and named owners [open/not yet tested]
└── Governance: Egypt; adult invited real testers; English-first app [agreed]
    ├── Real operator/institution/transfer permissions [open gates]
    └── Required Arabic notices also include English [agreed; content/legal review open]
```

## Interview traceability

| Questions | Result |
| --- | --- |
| Q1 | User requests agent-heavy execution/nightly assistance and assumes ample tokens; no actual schedule, team size or calendar-hours commitment created |
| Q2/Q6 | No rubric supplied; final approximately December 2026; exact dates unknown |
| Q3–Q5 | Fictional single university, synthetic academic records, free stack selection, only implementable commitments |
| Q7 | Core LMS scope accepted; optional video/chat/AI/payments/exams excluded |
| Q8/Q11 | Position-to-scoped-role mapping; multiple roles with duty-based limits; no extra access for no-duty positions |
| Q9 | Egypt jurisdiction; not a determination of every applicable legal duty |
| Q10/Q12 | Closed provisioned accounts and controlled enrollment/teaching assignment |
| Q13/Q23 | Mandatory password + authenticator TOTP for everyone; one-use recovery codes; no initial SMS/passkeys |
| Q14/Q21 | VPS; provisional US$30/month infrastructure ceiling, domain separate |
| Q15/Q16 | User familiar with multiple backend frameworks; explicitly selected NestJS + Next.js + PostgreSQL after C#/Express/single-Next discussion |
| Q17 | One repository, modular backend monolith, separate processes, same-origin reverse proxy; private PostgreSQL |
| Q18 | TA drafts, instructor publishes, independent academic approval/reason for post-publication amendments |
| Q19 | PDF-only teaching materials/submissions; 20 MiB maximum; private quarantine/scanning/downloads |
| Q20 | Invited adult evaluators/staff; no real student work |
| Q22 | PostgreSQL server-side sessions, opaque secure HttpOnly SameSite cookie, CSRF, rotation, 30-minute idle/12-hour absolute expiry |
| Q24 | Independent approved privileged-role grants/scope expansion; audited bootstrap |
| Q25 | Single VPS/no HA; daily encrypted off-host backups; RPO24h/RTO4h subject to demonstration |
| Q26 | Audit90d/access14d; off-host audit copies, minimized logs, no secrets |
| Q27 | ASVS5.0.0 L1/L2 applicability review; selected requirements, not blanket L2 compliance |
| Q28 | SP800-39-informed management / SP800-30 assessment, project-defined 5×5 register/matrix |
| Q29 | Self-hosted WAF agreed; Caddy/Coraza/CRS remains a proposed compatibility-dependent combination |
| Q30 | Hardened Linux, TLS, VPN-restricted SSH, private services, patches/reproducible configuration |
| Q31 | Automated/manual security release gate; no unresolved project-classified critical/high findings |
| Q32 | University/faculty/department/catalog/term/offering relational model |
| Q33 | Individual versioned PDF attempts, latest eligible clean attempt; explicit extensions, no automatic late penalties |
| Q34 | Suspension/session revocation; withdrawal/reassignment remove current access; retained history; archived read-only except amendments |
| Q35 | Verified assisted recovery; extra approver for privileged users; no ID-document uploads or email-only MFA disablement |
| Q36 | Support/platform roles lack default grades/submissions; scoped academic/audit access |
| Q37 | Prototype designed with reference to Egyptian law; no blanket independently verified compliance/certification |
| Q38/Q47 | Frankfurt/Germany preferred, not fixed; research nearby German regions within budget; transfer review remains independent |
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
| Q54 | December 2026 remains approximate; no new rubric/milestone dates supplied; schedule by dependency rather than invented dates |
| Q55 | English-first application; privacy or other notices requiring Arabic may include Arabic, always with English too. Supersedes Q41's English-only privacy choice |
| Q56 | Keep real-user/public access closed until actual operator/contact and required institutional/legal arrangements are established; local synthetic-data work may proceed once implementation is authorized |
| Q57 | Manual encrypted-data unlock accepted; exact custody, separately recoverable keys and recovery procedure still need design/evidence; availability dependence remains explicit |
| Q58 | No existing VPS/domain/mail/backup/repository-CI service setup assumed; resources can be acquired later. US$30/month infrastructure ceiling and domain separate remain; no procurement authorization |
| Q59 | Consolidated design and engineering defaults accepted as the validation baseline; material changes return for approval |
| Q60 | Produce implementation backlog and acceptance criteria only; hold application code, provisioning, purchases and recurring agent schedules |
| Q61 | A trusted adult can participate in occasional independent privileged-access/recovery approvals. Identity, willingness/role confirmation, eligibility, authority, availability and offline recovery arrangements must be documented before enabling the corresponding real operations; no appointment or key transfer assumed |
| Q62 | Authorize local compatibility checks, scaffolding, implementation and tests using synthetic data only; no purchases, external provisioning/deployment, real-user access or recurring schedules |

Exact versions for the initial local slice are pinned in the lockfile and image digests; local checks and limitations are recorded in [local foundation](local-foundation.md). This is not a complete support-lifecycle or production-compatibility verdict. Caddy/Coraza maintenance and full-edge integration remain specific risks.

## Open gates before proposal freeze / real deployment

| ID | Unresolved item | Required disposition |
| --- | --- | --- |
| O01 | Author, student code, institution, actual operator/privacy contact | Solo confirmed; remaining placeholders explicitly authorized until submission. User supplies accurate details; confirm institutional accountability, not a fictitious controller |
| O02 | Exact milestones/final date and marking expectations | Obtain when announced; review the finite fictional position appendix and confirm the lecturer's interpretation and ASVS expectations |
| O03 | VPS/storage/mail/registrar/uptime provider, exact region/stock/tax/currency/eligibility and total cost | Verified current quote under ceiling or explicit budget change; no purchase yet |
| O04 | Overseas processing, operator permissions, applicable Egyptian regulatory duties | Institutional/qualified legal review using current authoritative materials; no automatic consent exemption |
| O05 | Arabic-and-English notice content, presentation and applicable requirements | Language exception approved in Q55; English-only restriction removed. Draft/review both versions and verify appropriate presentation before real-user access; permission to translate is not legal clearance |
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
