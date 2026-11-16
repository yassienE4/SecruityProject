# Critical evaluation: authentication (learning outcome 1)

**Ticket:** GitHub #41 (N6). **Prepared:** 16 November 2026, as a draft for the author, who writes as Simpsons University's **CISO**, to revise in their own words. Synthetic data only. This part belongs to [`critical-evaluation.md`](critical-evaluation.md), which explains the labels, the evidence limits and the open items. Sources are keyed `[E01]` and resolve in [`evaluation-sources.md`](evaluation-sources.md). Risk IDs resolve in [`risk-register.json`](risk-register.json) and are scored as that register scores them.

## What this part argues

Aegis LMS is a **critical workload** that holds education records for about 12,000 students and 1,000 staff (assumptions A01 and A02 in [`scenario-baseline.md`](scenario-baseline.md)). Authentication is the control that most directly lowers the register's top-scoring risk, R01, and it carries R05 and R13 with it. The draft argument is that the build's choices (a password plus a time-based one-time password, Argon2id, server-side sessions, hashed single-use recovery codes and assisted recovery that never bypasses the second factor) are defensible for a demo and for a first release, are **not phishing-resistant**, and leave R01's target residual at High, as the register already says. The honest conclusion is a ranked set of next steps, not a claim that authentication is solved.

**How the evidence is labelled.** A statement about the build was read from the file cited. "Implemented locally" means built and recorded in an evidence document under `docs/security/`; those documents were written by an automated coding agent with self-review and record no independent human approval (see the baseline's note on what that is worth). Where the comparison is of published guidance and no measurement exists, the text says "guidance, not measured".

## The risks the choices answer to

Scores are the register's: likelihood × impact, with the inherent rating before credit for controls, and the **target** residual that is conditional and "not yet verified" for every row.

| Risk | Scenario (register wording) | Inherent | Target residual (not yet verified) | Which authentication choices bear on it |
| --- | --- | --- | --- | --- |
| R01 | Credential theft and account takeover: phishing or credential replay against a public sign-in with reusable credentials across a large population | 4×5=20, Critical | 2×5=10, High | Factor choice, password hashing, throttling, session revocation |
| R05 | CSRF, XSS or session theft at the authenticated browser boundary | 4×4=16, High | 2×4=8, Medium | Session model and cookie profile, CSRF and origin checks |
| R13 | Social engineering of recovery bypasses MFA: an impersonator persuades support to reset factors | 3×5=15, High | 2×5=10, High | Recovery-code design, assisted recovery |
| R14 | Restore resurrects revoked access or stale jobs | 3×5=15, High | 2×5=10, High | Server-side revocation, `auth_version`, recovery-hold |
| R12 | Compute, queue or network resource exhaustion | 4×4=16, High | 2×4=8, Medium | Cost and admission bound of password hashing; throttle design |
| R22 | Privileged-administrator abuse | 3×5=15, High | 2×5=10, High | Independent approval inside recovery (not factor choice) |

R02 (cross-student record access) is an authorization risk, not an authentication one, and is outside this part.

## 1. Choosing the second factor

### What the build does

Sign-in is a password followed by a six-digit TOTP code or a one-time recovery code. Password success alone yields only a ten-minute MFA challenge, not a session with access (`apps/api/src/mfa.service.ts:53`). The TOTP check, read from `apps/api/src/mfa-crypto.ts:77`:

| Property | Implementation | Note |
| --- | --- | --- |
| Algorithm, digits, period | HMAC-SHA-1, 6 digits, 30-second step (`apps/api/src/mfa-crypto.ts:88`) | HMAC-SHA-1 is RFC 6238's default; SHA-256 and SHA-512 are permitted but not offered here [E04] |
| Accepted window | Steps -1, 0 and +1 (`apps/api/src/mfa-crypto.ts:84`) | RFC 6238 Section 5.2 recommends at most one step of network delay [E04]. Accepting one future step too is a wider window than that minimum; the evidence records it as a deliberate narrow window and warns against widening it further (`docs/security/mfa-evidence.md`). The rationale for the forward step is not recorded |
| Replay | The accepted step must exceed the persisted `last_step` (`apps/api/src/mfa.service.ts:281`) | Meets RFC 6238's single-use rule [E04] and NIST's "accept a given OTP only once" [E03]. A side effect: after step N is used, an older code from step N-1 is refused |
| Comparison | `timingSafeEqual` (`apps/api/src/mfa-crypto.ts:93`) | |
| Throttle | Ten factor attempts per account and thirty per address in 15-minute buckets that survive restarts (`apps/api/src/mfa.service.ts:240`, `apps/api/src/invitation.service.ts:31`) | See the denial-of-service point in section 2 |
| Seed at rest | AES-256-GCM, bound to the account (see [`evaluation-encryption.md`](evaluation-encryption.md)) | |

### Comparison of the factor options

"Phishing-resistant" follows NIST SP 800-63B-4: only cryptographic authenticators qualify, and any authenticator that involves manual entry of an output does not [E03]. Costs are relative bands (Low, Medium, High), as the baseline requires (assumption A08). The band given to each option is this draft's own **assumption**, and no price is stated.

| Option | How it works | Phishing-resistant? [E03] | Main weakness (source) | Data and cost implications | Fit for Simpsons University |
| --- | --- | --- | --- | --- | --- |
| **Password plus TOTP (chosen)** | Shared secret in an authenticator app; user types a six-digit code | No. A real-time relay of the code defeats it | The app often sits on a phone that can be compromised; a code can be phished and relayed [E05] | No per-message cost, no phone number held, no third party at sign-in. Cost band Low | Works without a mobile carrier and can be built and tested locally. It suits the demo and a first release; it does not meet NIST's expectation that a phishing-resistant option be offered at assurance level 2 (Section 2.2.2) [E03] |
| **SMS one-time code** | Code sent over the telephone network | No | NIST treats PSTN delivery as a restricted authenticator [E03]; OWASP notes SIM-swapping exposure [E05] | Holds a phone number per person (the specification lists phone numbers among data not to hold, `docs/specs/aegis-lms.md`); per-message cost, which is Medium and recurring at 13,000 accounts under A01 and A02 | Weak against R01 and adds personal data. Already excluded from the assessed initial scope by the proposal (`docs/proposal.md`) |
| **Email one-time code** | Code sent to a mailbox | No | NIST: "Email SHALL NOT be used for out-of-band authentication" [E03]. It is only as strong as the mailbox, which "often lacks MFA" [E05] | Needs a mail relay in the sign-in path; Aegis LMS has only local mail capture (baseline flow F06) | Reduces to mailbox security, which is exactly the bypass R13 describes. NIST does allow emailed codes for confirming an address or issuing a recovery code [E03], which the build does use for invitation and recovery links |
| **Push approval** | Approve or deny on a registered device | No | Approval-only requests are "no longer considered acceptable" in SP 800-63B-4 because of authentication-fatigue attacks [E03]. OWASP asks for number matching [E05] | Needs a mobile client and a push service (a third party); Medium to High | Would add an app and a provider to a build that has neither, and attackers can exploit fatigue. Not a good fit |
| **WebAuthn / passkeys** | Public-key credential scoped to the site's origin | Yes: it is a cryptographic authenticator. Assurance level 3 additionally needs a non-exportable key, and the keys on syncable authenticators are "inherently exportable" [E03] | Recovery and device loss (a lost authenticator needs a recovery path that is not weaker [E05]); multi-device credentials change the exportability analysis [E11] | Hardware keys cost per person (a relative cost, High at 13,000 under A01-A02, if issued to everyone); platform passkeys cost nothing per user | The strongest answer to R01. Not built: the proposal excluded passkeys from the assessed scope. The recommended next step for privileged roles first (AS27, AS28) |
| **SSO / federation** | The university's identity provider authenticates; Aegis LMS consumes a signed assertion | Depends on the identity provider's authenticators | The relying party "needs to trust the IdP to provide valid assertions" [E10]; a compromised identity provider compromises every service behind it; federation assurance level 3 exists for exactly that case [E10] | No credential store in Aegis LMS; the cost moves to the identity provider's owner. Whether Simpsons University already runs one is not in the brief (an **assumption** to confirm) | The natural destination in scenario production if an identity provider exists, because it removes password storage and recovery from Aegis LMS. The build cannot demonstrate it without one, and it moves R01 and R22 to the identity provider's owner |

### Draft judgement

TOTP is the only option in the table that is both buildable and testable without an external provider, adds no personal data and does not weaken to the level of a mailbox or a telephone number. That is the honest reason it was chosen, and the evaluation should not dress it up as the strongest option, because it is not. Against R01 it removes password-only takeover and password replay, which are the likely routes in the register's scenario, and it leaves real-time phishing relay open. The register gives no rationale for its target residual of 2×5=10, so this is a reading and not a quotation: impact stays 5 because the register's impact rationale includes fraudulent actions and academic harm, and likelihood drops only to 2 because the factor can still be phished. Raising that further needs the phishing-resistant option (WebAuthn, or SSO to an identity provider that offers one), which belongs in the mitigation plan (N5) as a staged step, privileged roles first.

**Disclosed limitation.** Aegis LMS offers no phishing-resistant authenticator. The brief does not make SP 800-63B-4 mandatory, so this is a gap against a benchmark and not a breach of a stated requirement; say that plainly. List it in the report as a **disclosed limitation** and name the staged remedy.

## 2. Choosing the password hash

### What the build does

Argon2id version 19 with 65,536 KiB (64 MiB) of memory, three passes and one lane, stored in the standard encoded form that carries its own parameters (`apps/api/src/passwords.ts:6`). `needsRehash` upgrades a stored hash after a correct sign-in when the parameters differ (`apps/api/src/passwords.ts:61`); a unit test upgrades an older 19,456 KiB, two-pass hash and checks the stored result is `m=65536,t=3,p=1` (`apps/api/test/unit/passwords.spec.ts:31`). At most two hash or verify operations run per API process at once, and a third returns a failure immediately instead of queueing (`apps/api/src/passwords.ts:39`). Passwords may be 15 to 128 code points and at most 512 UTF-8 bytes, with no composition rules, no periodic expiry and a local blocklist (`apps/api/src/passwords.ts:26`, `docs/security/invitation-password-policy.md`). A fixed dummy Argon2id hash is verified for an unknown email, so a missing account costs about the same as a wrong password (`apps/api/src/mfa.service.ts:439`).

### Measured cost: what exists and what does not

The only measurement is the author-agent benchmark of 22 October 2026 recorded in `docs/security/invitation-password-policy.md`, run by the checked-in script `apps/api/scripts/benchmark-passwords.ts` on a developer laptop (Darwin arm64, native argon2 0.45.1):

| Run | Result |
| --- | --- |
| Node v24.19.0, five sequential hashes | 124, 118, 118, 118, 118 ms |
| Node v24.22.0 (the pinned toolchain), five sequential hashes | 121, 119, 117, 118, 120 ms |
| Two concurrent hashes | 132 ms (v24.19.0); 134 ms (v24.22.0); third request rejected |
| Whole-process peak resident memory | 219,824 KiB; 219,840 KiB. This is the process, not one hash |

The evidence itself says this "is not a production-load benchmark, memory-hardness proof or production-host approval". The log artifacts it cites are ignored local files (`.local/issue-5-password-benchmark.log` and the pinned re-run) that are not in version control, and they are not in the list of 21 missing artifacts that `docs/security/evidence-artifact-gaps.md` records, so their absence from a fresh checkout is the ignored-file rule and not a defect. **No benchmark exists on the demo environment's host or on any data-center host.** Re-running `pnpm --filter @aegis/api benchmark:passwords` there is a pending item (see the open-items list in [`critical-evaluation.md`](critical-evaluation.md)); this draft supplies no figure for it.

### Comparison of the hash options

This is a comparison of **published parameter guidance and design properties, not of measured cost**: no bcrypt, scrypt or PBKDF2 benchmark exists in the repository, and none was run for this draft.

| Option | Guidance parameters [E01] | Properties that matter here | Fit |
| --- | --- | --- | --- |
| **Argon2id (chosen)** | Minimum m=19 MiB, t=2, p=1; equal-strength alternatives from m=46 MiB, t=1 down to m=7 MiB, t=5. RFC 9106's second recommended set is m=64 MiB, t=3, p=4 [E02] | OWASP's first choice, and the RFC's primary variant [E01, E02]. Memory-hard, so it costs an attacker memory as well as time. Stores its parameters, which allows the upgrade path above | **Chosen.** The build's m=64 MiB, t=3 sits above OWASP's minimum and matches the RFC's second set in memory and passes, with one lane instead of four. The rationale for p=1 is not recorded in the evidence; it follows OWASP's table, and the RFC's four lanes assume four cores are free per hash. Treat that as an inference to confirm |
| **scrypt** | N=2^17, r=8, p=1 minimum; trade-offs from N=2^16 with p=2 downward [E01] | OWASP's fallback "when [Argon2id] is not available" [E01]. Memory-hard | Acceptable, but with no reason to choose it here, since the Argon2id library works on the pinned toolchain (`pnpm check:crypto`) |
| **bcrypt** | Work factor 10 or more; enforce a 72-byte limit [E01] | For "legacy systems" only [E01]. The 72-byte limit conflicts with this policy, which accepts up to 512 bytes and encourages long passphrases from password managers | Poor fit. A long passphrase would be silently truncated unless the build pre-hashes it, which adds a design to get wrong |
| **PBKDF2** | HMAC-SHA-256 with 600,000 iterations; HMAC-SHA-512 220,000 [E01] | The option where FIPS-140 validated implementations are required [E01]. Not memory-hard, so offline guessing on dedicated hardware is cheaper per guess than against Argon2id | The right choice only if the university's baseline demands a FIPS-140 module. The brief does not say, and the evaluation should name that as an open question, not a finding |

**Pepper.** None is used (`apps/api/src/passwords.ts` has no secret input). OWASP calls a pepper defence in depth that "alone, it provides no additional secure characteristics", and changing it forces resets [E01]. Not adopting one is a defensible simplification, and R10 (host compromise exposes resident keys) is the reason it would help little.

### Weaknesses and trade-offs the evaluation should state

1. **The admission bound is an availability decision.** Rejecting a third concurrent hash protects memory, because each Argon2id operation holds 64 MiB (`apps/api/src/passwords.ts:39`), but it means a legitimate sign-in can fail when two others are in flight. From the recorded 118 ms, two concurrent operations give a ceiling of roughly 2 ÷ 0.118 ≈ 17 verifications per second per API process. That is **derived arithmetic from one laptop benchmark, not a measured throughput**, and it is the relevant number for R12 and for a start-of-term sign-in burst across 12,000 students. Capacity testing (#32) has not run. Do not quote 17 as a capacity.
2. **Throttling can lock out a victim.** Password attempts are counted per account email before the password is checked (`apps/api/src/mfa.service.ts:96`, `apps/api/src/mfa.service.ts:102`), ten per 15 minutes. Anyone who knows an email address can exhaust that bucket and block the owner's password sign-in for the rest of the window. The evidence acknowledges that the limits "can cause temporary lockout" (`docs/security/mfa-evidence.md`); the proposal's rule is that backoff "must not create an indefinite attacker-triggered account lockout", and a 15-minute window is not indefinite. It is still a lever against availability for a named student or staff member during an assessment.
3. **The blocklist is small.** The local corpus holds 20,906 hashes, the first 10,000 entries of a public list plus every length-matching entry, and is "not a complete/live breach database" (`docs/security/invitation-password-policy.md`). NIST expects a blocklist of breach corpora, dictionary words and context-specific terms [E03]; this meets the idea at small scale.
4. **Password length exceeds the NIST floor.** SP 800-63B-4 requires 15 characters for a single-factor password and allows 8 where the password is only one part of multi-factor authentication [E03]. Aegis LMS requires 15 even with a second factor: stricter than needed, defensible against R01, and a usability cost the author may weigh.

## 3. Session model: server-side sessions or JWTs

### What the build does

A signed, opaque identifier in a cookie selects a PostgreSQL row (`express-session` with `connect-pg-simple`, `apps/api/src/create-app.ts:119`). The cookie is `HttpOnly`, `SameSite=Lax`, path `/`, with no `Domain`; the name is `__Host-aegis-session` and `Secure` under the HTTPS profile and `aegis.local-session` otherwise (`apps/api/src/session-policy.ts:28`). The identifier is the library's default (`uid-safe`) [E12]; its entropy was not measured here, and OWASP asks for at least 64 bits [E06]. The session is not itself the authority: a consumed, unrevoked MFA grant row backs it, and the account's `auth_version` must still match, so suspension, closure, sign-out-everywhere and recovery cut access on the next request (`docs/security/session-evidence.md`, `docs/security/recovery-lifecycle-evidence.md`). Limits: 30-minute idle, 12-hour absolute and a five-minute freshness window for sensitive actions (`apps/api/src/session-policy.ts:3`). Identifiers rotate after activation, password, factor and logout transitions (`apps/api/src/auth.controller.ts:69`, `apps/api/src/auth.controller.ts:98`). Every unsafe method needs the exact configured `Origin` and a synchronizer CSRF token in a header (`apps/api/src/security.ts`).

**The `__Host-` profile is not what runs.** `createApplication` passes `sessionCookie(false)` (`apps/api/src/create-app.ts:122`), so the running profile is the local HTTP cookie. The HTTPS profile is unit-tested and "a tested cookie profile is not a deployed TLS boundary"; production and non-loopback startup are rejected by environment validation (`docs/security/session-evidence.md`). Public TLS is #27 and open. For R05 the cookie flags are therefore **Implemented locally as configuration shape**, not as a deployed protection.

### Comparison

| Question | Server-side sessions (chosen) | JSON web tokens as the session |
| --- | --- | --- |
| Immediate revocation (suspension, closure, "sign out everywhere", recovery) | A row lookup on every request; revoking the row ends access at once | Needs a deny list or very short lifetimes, which makes sessions "no longer completely stateless" [E07]. A long-lived token otherwise stays valid until it expires |
| Restoring a backup (R14) | Sessions and grants live in the restored database, so the restore procedure can revoke them all before access returns (`docs/proposal.md`, restore design) | A restored signing key would still validate tokens issued before the backup |
| Where the secret lives | Opaque identifier; meaning and state "stored on the server side" [E06] | The token carries claims; every consumer must validate algorithm, issuer and audience correctly [E08] |
| Browser storage | An `HttpOnly` cookie. Scripts cannot read it | Often kept in script-readable storage, which OWASP says not to do [E06]; an `HttpOnly` cookie can hold a JWT too, and then the main difference is only where state lives |
| Scaling | A database read per request. Capacity is untested (#32), so no claim is made | No lookup if no deny list |
| Fit | The requirements here (immediate revocation, an independent session grant, a five-minute freshness check, restore safety) need a server-side lookup anyway, so JWTs would give up their stateless benefit and keep their pitfalls | Sensible for short-lived tokens between services that trust one issuer, which Aegis LMS does not have |

**Timeouts against guidance.** NIST's assurance level 2 suggests an overall timeout of no more than 24 hours and an inactivity timeout of no more than one hour [E03]; the build's 12 hours and 30 minutes fit. OWASP lists "2-5 minutes" as a common idle range for high-value applications [E06], and 30 minutes is longer. That is a usability trade-off for a teaching system that the author should state as such. Sensitive actions use the five-minute freshness window, not the idle timer.

**What it does not protect against.** A script that runs in the page can still act as the user, so a cross-site scripting flaw defeats `HttpOnly` for actions; R05 depends on the content security policy and output escaping, which the edge evidence covers (`docs/security/edge-integration-evidence.md`). The WAF and a real browser-based security scan have not been run against a public TLS host (#27 and #31, open).

## 4. Recovery codes and assisted recovery

### What the build does

- **Recovery codes.** On first factor verification the account gets ten codes of 16 random bytes each (128 bits, 32 hexadecimal characters) from `randomBytes`, shown once (`apps/api/src/mfa.service.ts:298`). Only `SHA-256("recovery:" + userId + ":" + code)` is stored (`apps/api/src/mfa.service.ts:302`). A code is accepted only after password verification and only as an alternative second factor, never during enrollment, and is consumed by an atomic guarded update so concurrent use admits one winner (`apps/api/src/mfa.service.ts:288`, `docs/security/mfa-evidence.md`).
- **Assisted recovery.** A support officer records a request with exactly three fields: the account email, one of three closed verification methods (`IN_PERSON`, `TELEPHONE_CALLBACK`, `WRITTEN_CHANNEL`) and one of four pre-established channels; free text and documents are rejected by a strict schema and by the table's shape (`apps/api/src/recovery-policy.ts:9`). Recovery of a privileged account needs a different person's approval, evaluated at person level, so two accounts of one person count once; with no such approver the request is held and cannot be released (`docs/security/recovery-lifecycle-evidence.md`). Approval issues one 256-bit token (`randomBytes(32)`, base64url) with a 60-minute life, stored only as a SHA-256 digest (`apps/api/src/recovery.service.ts:450`). Releasing the recovery puts the account in `RECOVERY_HOLD` and deletes its factors and codes before the token is issued; completing it sets a new password and requires fresh MFA enrollment, and it never creates a session. A completed password reset behaves the same way, so it cannot become a password-only account.
- **Self-service reset of the second factor does not exist.** A person who loses the authenticator and every code must go through a human.

### Comparison of recovery designs

| Design | What it relies on | Verdict against R01 and R13 |
| --- | --- | --- |
| **Security questions or hints** | Knowledge anyone may find or guess | Rejected. NIST bars hints available to an unauthenticated claimant and knowledge-based questions [E03]; the proposal rules them out too |
| **Email-only reset that disables the second factor** | Control of a mailbox | The email-bypass in R13. OWASP asks that "fallback mechanisms are not weaker than the primary MFA methods" [E05]. NIST's recovery paths at assurance level 2 need two recovery codes from different methods, one code plus a bound authenticator, or repeated identity proofing [E03], so a single emailed link would not meet them |
| **Recovery codes only** | Saved codes held by the user | Good for the user who kept them; NIST requires at least 64 bits from an approved generator, hashed and single-use [E03]. Aegis LMS issues 128 bits. A user who loses them is locked out unless a human path exists |
| **Assisted recovery with known-person verification (chosen, with codes)** | A person at a desk or a call-back to a pre-registered channel; for privileged accounts, a second independent person | Closest in spirit to NIST's "repeated identity proofing" route [E03] without collecting identity documents (a minimisation choice, GD03 in the baseline). Its strength is the human procedure, which the build cannot supply |
| **Repeated identity proofing with documents** | Document checks | Collects more personal data than the model holds; not built |

### Draft judgement

The recovery code is well matched to guidance: 128 random bits sit above NIST's 64-bit floor for saved codes, and the same document says a secret of 112 bits or more need not use a password-hashing scheme, which is the reading under which a SHA-256 digest is adequate here [E03]. The domain separation by user ID and the single-use consumption matter more than hash strength. The assisted path is the important design choice: it refuses to turn a lost factor into an email link, which is exactly what R13 describes. Its weakness is not in the code.

**Limitations to disclose, not repair.**

1. **Independence is a mechanism, not a fact.** The tests prove person-level comparison with synthetic fixtures. No real approver has been appointed, so "genuine independent approvers" is still the register's own treatment for R13 (`docs/security/recovery-lifecycle-evidence.md`, open findings).
2. **A demo environment with only one designated authority cannot recover a privileged account at all**, by design (a held request has no escape hatch). The scenario needs at least two independent people before that state is useful. This is a business-continuity cost the author should weigh against R22.
3. **Social engineering is a human control.** No tool in #31 can test a persuasive caller; the tabletop exercises in #34 (a could-have) would. If #34 does not run, R13's target residual stays an unevidenced target.
4. **Notifications, mail delivery and key rotation for in-flight mail are placeholders** (`docs/security/recovery-lifecycle-evidence.md`).

## 5. How the choices meet the risks

| Risk | Choice | What it does | What remains (so the target stays at the register's rating) | Status of the evidence |
| --- | --- | --- | --- | --- |
| R01 | Password plus TOTP; Argon2id; throttles | Defeats password-only takeover and replay; makes offline guessing of a stolen hash costly | Real-time phishing relay of a code; a compromised authenticator device; no phishing-resistant option | Implemented locally; independent adversarial re-test is #31, open |
| R01, R12 | Two-at-a-time hash bound | Bounds memory under guessing floods | Legitimate sign-ins fail when slots are busy; per-email lockout lever | Implemented locally; capacity untested |
| R05 | Server-side session, rotation on transitions, Origin plus synchronizer token, `SameSite=Lax` | Removes fixation and cross-site request forgery paths in the tested cases | A script-injection flaw acts as the user; the `__Host-` cookie and TLS are not deployed | Implemented locally; HTTPS profile is configuration shape only |
| R13 | Codes plus assisted recovery; person-level independence | Removes email-only and self-service factor reset | Quality of the human procedure; no real independent approver exists | Implemented locally with synthetic fixtures; human controls not verified |
| R14 | Server-side grants backed by `auth_version`; recovery-hold on restore | Lets a restore revoke all access before release | The restore procedure itself is rehearsed only on a local VM at best (#30, open) | Planned data-center design for the restore; revocation logic implemented locally |
| R22 | Independent approval for privileged recovery | Blocks a lone administrator from recovering a privileged account | No real independent person exists; root can bypass application controls (R10) | Implemented locally |

## 6. Questions for the author to decide

1. Do you present the absence of a phishing-resistant option as a disclosed limitation with a staged remedy (privileged roles first), or recommend it in the mitigation plan as a must-have? The register's R01 target residual of 10 assumes the controls are re-tested and trained for, and says nothing about WebAuthn.
2. Do you state that SP 800-63B-4 is a benchmark you chose and not a requirement the brief set? This draft does.
3. Is a 15-minute, ten-attempt per-account limit acceptable, given that it lets a stranger block a named user's sign-in? The alternative designs (progressive delay, a challenge after failures) were not evaluated here and would need design work.
4. Is the identity provider assumption (SSO) worth stating as an assumption in the report? The baseline lists none for it.
