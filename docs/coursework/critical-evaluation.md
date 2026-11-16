# Critical evaluation of authentication, encryption and assessment approaches

**Module:** KH6000CMD-Security, 2026/27 brief. **Ticket:** GitHub #41 (N6), blocked by #39 (N4, whose deliverables are on `integration/aegis-lms`). **Prepared:** 16 November 2026, as a draft for the author, who writes as Simpsons University's **CISO**, to revise in their own words. The author owns the analytical argument. This document and its three parts supply the comparisons, the tables, the evidence read from the code and the sources record; they are not the report's final prose. Synthetic data only. No certification, legal approval, risk acceptance or independent assurance is claimed.

**Vocabulary** follows [`GLOSSARY.md`](GLOSSARY.md). **Decision record:** [ADR 0001](../adr/0001-adopt-simpsons-university-scenario.md). **Scenario facts and assumptions A01-A17:** [`scenario-baseline.md`](scenario-baseline.md). **Risk IDs and scores:** [`risk-register.json`](risk-register.json), narrated in [`risk-assessment.md`](risk-assessment.md). **Sources:** keys `[E01]` to `[E31]` resolve in [`evaluation-sources.md`](evaluation-sources.md), formatted for APA 7. `pnpm check:critical-evaluation` guards the structure of these files (see the last section).

## The parts

| Part | Covers | Learning outcome |
| --- | --- | --- |
| [`evaluation-authentication.md`](evaluation-authentication.md) | Password plus TOTP against SMS, email, push approval, WebAuthn and SSO; Argon2id against bcrypt, scrypt and PBKDF2 with the recorded benchmark; server-side sessions against JWTs; recovery codes and assisted recovery | 1 |
| [`evaluation-encryption.md`](evaluation-encryption.md) | TLS configuration; AES-256-GCM against ChaCha20-Poly1305 and envelope or KMS designs; key versioning and custody; LUKS2 against application-level and provider encryption; restic; hashing of action tokens; what each protects against and does not | 1 |
| [`evaluation-assessment.md`](evaluation-assessment.md) | NIST SP 800-30 and 800-39 against ISO/IEC 27005 and OCTAVE Allegro; qualitative against quantitative scoring; SAST, DAST, SCA, secret scanning, manual review and penetration testing; a marked placeholder for #31's results | 2 |
| [`evaluation-sources.md`](evaluation-sources.md) | The APA 7 reference record with retrieval notes | both |

## How to read the labels

Four kinds of statement appear, and none passes as another. The first three are the baseline's labels; the fourth is added here.

| Label | Meaning |
| --- | --- |
| **Implemented locally** | Built in this repository and recorded in an evidence document under `docs/security/`, on synthetic data on a developer machine. Not a production deployment and not an independent verification. The evidence documents were written by an automated coding agent with self-review and record no independent human approval, and `docs/security/evidence-artifact-gaps.md` records that 21 artifacts they cite do not exist |
| **Planned data-center design** | Described in the proposal or specification, with no running implementation. Never counted as a control in place |
| **Not implemented** | Nothing in the repository does it |
| **Assumption / this draft's reasoning** | A scenario figure or a judgement chosen here. Marked where it occurs, and distinguished from a sourced finding or a figure read from a file |

**Two further conventions.** A statement about the build was read from the file it cites (path and line), not recalled. A statement about an external standard was checked against the page named in the sources record, which also says where a page could not be read in full. Where a comparison rests on published guidance and no measurement exists, the text says "guidance, not measured".

## What each learning-outcome criterion needs, and where it is met

| Criterion in issue #41 | Where | Status in this draft |
| --- | --- | --- |
| Authentication: password plus TOTP against SMS, email, push, WebAuthn and SSO | `evaluation-authentication.md`, section 1 | Met as a draft comparison. Costs are relative bands and this draft's assumptions; no price is stated |
| Password hashing: Argon2id against bcrypt, scrypt and PBKDF2, including the benchmarked parameters | `evaluation-authentication.md`, section 2 | Met as a draft for the recorded laptop benchmark (22 October 2026). The other three are compared on guidance only. **No benchmark exists for the demo host or a data-center host** |
| Session model (server-side against JWTs), recovery-code design, assisted recovery | `evaluation-authentication.md`, sections 3 and 4 | Met as a draft |
| Each choice justified against named risks (R01, R05, R13 and others) and the real implementation | `evaluation-authentication.md`, the risk table and section 5; code lines cited throughout | Met as a draft |
| Encryption: TLS choices; AES-256-GCM against ChaCha20-Poly1305 and envelope or KMS; key versioning and custody; LUKS2 against application-level and cloud-provider; restic; hashing of action tokens; what each protects against and does not | `evaluation-encryption.md`, sections 1 to 7 | Met as a draft. restic, B2, LUKS2 on a real host and public TLS are not deployed and are labelled so |
| Assessment: NIST SP 800-30 and 800-39 against ISO/IEC 27005 and OCTAVE Allegro; qualitative against quantitative | `evaluation-assessment.md`, sections 1 and 2 | **Partly met.** ISO/IEC 27005 was not read and OCTAVE Allegro was known from its abstract only; the comparison says so |
| Testing approaches (SAST, DAST, SCA, secret scanning, manual review, penetration testing), "with what each found or missed in #31" | `evaluation-assessment.md`, sections 3 and 4 | **Partly met.** The approaches are compared. #31 has produced no results, so the "found or missed" cells hold a marked **PENDING #31** placeholder, and only a clearly separated interim record of earlier findings exists |
| Draft sections plus comparison tables for the author to revise; claims cite primary sources for APA 7 | All parts; `evaluation-sources.md` | Met as a draft |

## Choices, risks and verdicts at a glance

This table is the quick map for the report. The risk scores are the register's: inherent score and band, then the conditional target that is "not yet verified". Verdicts are this draft's, for the author to revise.

| Choice | Alternatives weighed | Risks it answers (inherent → target) | Draft verdict | Main residual limit |
| --- | --- | --- | --- | --- |
| Password plus TOTP | SMS, email, push, WebAuthn, SSO | R01 (20, Critical → 10, High) | Defensible and buildable; **not phishing-resistant** | Real-time phishing relay; a gap against NIST's phishing-resistant expectation; disclose |
| Argon2id, 64 MiB, 3 passes, 1 lane | bcrypt, scrypt, PBKDF2 | R01, R12 (16, High → 8, Medium) | Strong choice; parameters sit above OWASP's minimum | Benchmarked on one laptop only; the admission bound can fail legitimate sign-ins under load |
| Server-side sessions with grant revocation | JWTs | R05 (16, High → 8, Medium), R14 (15, High → 10, High) | Fits the revocation and restore requirements | `__Host-` cookie and TLS profile are configuration shape, not deployed |
| Hashed recovery codes and assisted recovery | Email-only reset, security questions, document checks | R13 (15, High → 10, High) | Refuses the email-bypass; no self-service factor reset | Independent approvers are synthetic; a single-authority site cannot recover a privileged account |
| TLS with Caddy defaults | Explicit profile, appliance termination | R05, R01, R23 (12, High → 8, Medium) | Reasonable for the fixture | Local certificate authority only; cleartext edge-to-application hop; no TLS scan |
| AES-256-GCM, keyring with versions | ChaCha20-Poly1305, envelope, KMS | R10 (15, High → 10, High) | Fine for few small secrets; cloud KMS conflicts with the keys-on-prem rule | Resident keys; no independent custody; mail envelope has no versioning |
| LUKS2 with a fail-closed guard | Application-level, provider disk encryption | R10, R08 (15, High → 10, High), R16 | Right for lost media; says nothing about a live host | Rehearsed in a container; never run on a real host |
| restic to an EU object store | Provider-side encryption | R18 (20, Critical → 10, High), R08 | Matches the encrypted-backup-copy definition | **Not implemented**; no backup has been produced or restored |
| SHA-256 digests of 256-bit tokens | Plain, HMAC, slow hash, signed tokens | R13, R01 | Sound at that entropy | Disclosure at the browser or mail relay |
| NIST SP 800-39 and 800-30 with a 5×5 scale | ISO/IEC 27005, OCTAVE Allegro | All 26 | Defensible; free and structured | Coarse: 21 of 26 risks share a band; alternatives judged on thin information |
| Ordinal rather than quantified scoring | Quantitative loss figures | All 26 | No data exist for a quantitative method | No cost-benefit support; N5 uses cost bands |
| Layered testing (planned) | Any single approach | R05, R06, R09 and parts of R02, R04, R07, R10 | Layering is the only sensible design | **#31 has not run**; scanners cannot reach most of the register |

## Brief and proposal: what changed and what was kept

The brief wins where it conflicts with the Milestone-1 proposal, and the report states each change (baseline, "Where the brief and the proposal disagree"). For this evaluation the relevant changes and carry-overs are:

| Proposal commitment | Treatment here |
| --- | --- |
| Single hardened VPS as the target | Replaced by the on-prem data center for **scenario production**; the VPS is the **demo environment** only. The LUKS2, key-custody and edge choices are evaluated as data-center design with the demo host as the rehearsal |
| Cloud provider disk encryption not relied on | Kept. LUKS2 is the design; provider disk encryption is not accepted as a substitute |
| Backblaze B2 EU and restic for off-host backups | Carried over as the **encrypted backup copy**. **Not implemented**; the evaluation labels it so and the report must list it as a disclosed limitation if it is not delivered by the freeze |
| SMS MFA and passkeys excluded from the assessed scope | Kept as an exclusion for the build. The evaluation compares both on the merits and recommends WebAuthn as a staged remedy, which is a recommendation for N5, not a change to the build |
| Argon2id with benchmarking and bounded concurrency | Delivered locally. **Re-benchmarking on the chosen host is a pending item** that the proposal itself requires |
| AES-256-GCM TOTP seeds with versioned key IDs and bound associated data | Delivered locally, with the mail-envelope exception noted |
| Egyptian legal baseline | Replaced by GDPR, FERPA and state-specific laws (ADR 0001). Nothing in this evaluation depends on the earlier baseline |

## Open items and disclosed limitations for the author

None of these is repaired by this draft. Each is either a pending deliverable or a limitation to disclose.

1. **#31 results are pending.** The tools in the assessment document's section 4 table have not run. The placeholder is marked **PENDING #31**. Fill it from #31's findings table, not from this draft.
2. **No Argon2id benchmark exists for the demo host or a data-center host.** Re-run `pnpm --filter @aegis/api benchmark:passwords` there. The 17-verifications-per-second figure in the authentication part is derived arithmetic from the laptop run, not a capacity.
3. **No TLS scan exists.** Cipher suites are not verified, and public TLS is #27, open.
4. **restic, Backblaze B2, LUKS2 on a real host and the host mount units are not deployed.** #26, #29 and #30 are open on 16 November 2026. The restic part of the encryption evaluation is design and published documentation only.
5. **No phishing-resistant authenticator exists** and no identity provider is assumed. Disclose and stage the remedy.
6. **Key custody is a single-operator fixture.** No second custodian exists, which bounds R10 and R22's targets.
7. **ISO/IEC 27005 was not read, and OCTAVE Allegro is known from its abstract only.** Read both, or say so in the report.
8. **The 21 missing evidence artifacts** (`docs/security/evidence-artifact-gaps.md`) are re-recorded by #31, marked as captured later.
9. **Standards to re-check before submission:** the W3C WebAuthn Level 3 status and date as the tool read them (a Recommendation dated 25 August 2026); whether a final revision of NIST SP 800-38D has replaced the 2007 edition; the later RFCs that update RFC 9325; and the unread tails of long pages noted in the sources record.
10. **GitHub state.** Issue #39 still reads open on GitHub although its deliverables are merged on `integration/aegis-lms`. This ticket was built on those files and changed no issue.

## What this evaluation does not do

- It runs no scanner, benchmark, load test or TLS scan, and it creates no measurement. Every figure is read from an existing file or is labelled derived arithmetic.
- It states no price, no provider choice and no purchase. Costs are relative bands and assumptions.
- It does not grant, imply or recommend acceptance of any risk, and it treats synthetic accounts and changed labels as incapable of satisfying human approvals.
- It does not treat any evidence document as independent verification.
- It is not legal advice, and it gives no compliance conclusion under GDPR, FERPA or any state law.

## How this is guarded

`pnpm check:critical-evaluation` (`scripts/check-critical-evaluation.mjs`, tested at its command-line seam by `scripts/check-critical-evaluation.test.mjs`) fails when:

- one of the five files above is missing;
- a repository file cited in backticks does not exist;
- a cited source key has no heading in `evaluation-sources.md`;
- a cited risk ID is not in `risk-register.json`;
- the "PENDING #31" placeholder is removed from the assessment part;
- a term the coursework glossary lists under "Avoid" appears.

The checker reads structure only. It cannot tell whether a comparison is fair, a figure is right, or a source says what the text says. That remains the author's judgement. When #31 delivers real results, replace the placeholder and retire the placeholder rule in the same change.
