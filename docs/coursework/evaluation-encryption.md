# Critical evaluation: encryption and key custody (learning outcome 1)

**Ticket:** GitHub #41 (N6). **Prepared:** 16 November 2026, as a draft for the author, who writes as Simpsons University's **CISO**, to revise in their own words. Synthetic data only. This part belongs to [`critical-evaluation.md`](critical-evaluation.md). Sources are keyed `[E13]` and so on and resolve in [`evaluation-sources.md`](evaluation-sources.md). Risk IDs resolve in [`risk-register.json`](risk-register.json) and carry that register's scores.

## What this part argues

Encryption in this work protects four different things, and each protection has a different edge: data in transit between the browser and the edge, small secrets inside the application (TOTP seeds, mail tokens), the volumes that hold the database and files, and the **encrypted backup copy** that leaves the on-prem data center. The draft argument is that the choices are sound for what they cover, that **none of them protects against an attacker who controls the running host** (R10), and that several are **designed or rehearsed but not deployed**. The evaluation states, for each mechanism, what it protects against and what it does not, because an encryption claim without that second column is the usual way a report overstates.

**Status labels.** The baseline's vocabulary is kept: **Implemented locally** (built, recorded in an evidence document, on synthetic data), **Planned data-center design** (described, with no running implementation) and **Not implemented**. "Rehearsed" is used only where an evidence document records a rehearsal, and it never means deployed. The restic backup, the Backblaze B2 target, LUKS2 on a real host and public TLS on the demo host **do not exist yet** (tickets #26, #27, #29 and #30 are open on 16 November 2026).

## Risks the choices answer to

| Risk | Scenario (register wording) | Inherent | Target residual (not yet verified) |
| --- | --- | --- | --- |
| R10 | Host or provider compromise bypasses audit and keys: root or provider control rewrites records, with resident keys and host-level authority | 3×5=15, High | 2×5=10, High |
| R08 | Host loss or inconsistent recovery set | 3×5=15, High | 2×5=10, High |
| R18 | Ransomware reaches the encrypted backup copy: a compromised backup identity deletes or encrypts every recoverable copy | 4×5=20, Critical | 2×5=10, High |
| R19 | Cloud misconfiguration and shared-responsibility gaps | 4×4=16, High | 2×4=8, Medium |
| R20 | GDPR international-transfer exposure | 3×4=12, High | 2×4=8, Medium |
| R05 | CSRF, XSS or session theft | 4×4=16, High | 2×4=8, Medium |
| R07 | Exposed database, management or container ports | 3×5=15, High | 2×5=10, High |
| R16 | Natural disaster or physical damage to the data center | 3×5=15, High | 2×5=10, High |
| R23 | Vendor or third-party service failure (DNS, TLS issuance, storage) | 3×4=12, High | 2×4=8, Medium |
| R14 | Restore resurrects revoked access or stale jobs | 3×5=15, High | 2×5=10, High |

## 1. TLS configuration

### What exists

The edge is Caddy with the Coraza WAF and the OWASP core rule set (`infra/edge/Caddyfile`). The Caddyfile sets **no protocol range, cipher list or curve list**, so Caddy's defaults apply: a minimum of TLS 1.2 and a maximum of TLS 1.3, with the vendor's statement that its "default TLS settings are secure" and should rarely be changed [E13]. The one TLS listener is `https://localhost:8443`, serving a certificate from Caddy's **local certificate authority** (`tls internal`, `infra/edge/Caddyfile:154`; `local_certs`, line 36), with `Strict-Transport-Security: max-age=31536000` set on that listener only (line 156), and a plain listener on port 8081 that answers a 308 redirect (line 174). The fixture "claims no public certificate" and the evidence lists what it does not prove: public issuance, a real host, external IPv4 and IPv6 exposure, and a certificate lifecycle (`docs/security/edge-integration-evidence.md`). Traffic from the edge to Next.js and on to Nest is plain HTTP between components on the one host in the local fixture (`reverse_proxy {env.AEGIS_UPSTREAM}`, `infra/edge/Caddyfile:121`; the upstream defaults to `host.docker.internal:3100` in `infra/edge/compose.edge.yml:31`).

### Options compared

| Choice | What it gives | What it costs or leaves | Reading against RFC 9325 [E14] |
| --- | --- | --- | --- |
| **Caddy defaults (chosen for the fixture)** | TLS 1.2 minimum and TLS 1.3, little to misconfigure; the Caddyfile's own note describes automatic ACME issuance as the production-shaped form (`infra/edge/Caddyfile:148`) | The exact cipher suites are not stated in the documentation page read [E13] and were not scanned; the defaults can change with the Caddy version, so a pinned image matters | Protocol versions agree with Section 3.1.1 (TLS 1.2 supported, TLS 1.3 supported and preferred, 1.0 and 1.1 not negotiated). Whether the 1.2 suites match Section 4.2's recommended AEAD list was **not tested**; that needs a TLS scan |
| **Explicit profile (for example TLS 1.3 only, or a named cipher list)** | Predictable on every host and version | Breaks clients that lack TLS 1.3; a hand-written list becomes a maintenance duty, which Caddy's guidance discourages [E13] | Stricter than Section 3.1.1 requires; justified only if a requirement says so |
| **Terminate TLS at a data-center appliance or load balancer (scenario production)** | The university's own device and certificate policy; fits an on-prem design | Unknown: the brief names routers, switches and firewalls but no load balancer, so this is an **assumption** to confirm. Moves R17 (device configuration) into the TLS path | Same RFC requirements; evidence would have to come from that device's configuration |
| **Public ACME certificate versus an internal certificate authority** | Public: browsers trust it with no distribution step. Internal: no dependency on a public issuer | Public issuance adds an external dependency that R23 names (DNS and TLS issuance, asset AS21 in the baseline); an internal authority needs a trust distribution step, which this draft reasons would be awkward for students' own devices (an inference, not a sourced finding) | Not an RFC 9325 question. A decision for the author, with no evidence yet from either |
| **HSTS settings** | Browsers refuse cleartext after the first visit | `max-age=31536000` with no `includeSubDomains` or preload, on the TLS listener only. RFC 9325 says servers SHOULD use HSTS unless doing so would weaken security, and gives self-signed certificates as the example [E14] | Section 3.2 says servers SHOULD use HSTS [E14]. Correct for the fixture; to be revisited when a real certificate exists (#27) |

### What TLS protects against and what it does not

| Protects | Does not protect |
| --- | --- |
| Interception and tampering of credentials, session cookies and uploads between browser and edge (flow F01, R01, R05) | Phishing: a user who types a password and a code into a look-alike site (R01) |
| Passive observation on shared student networks | The hop from edge to Next.js to Nest in the local fixture, which is cleartext HTTP between components on the same host; in the data center that hop crosses a network that must be protected another way, and no design says how |
| Downgrade to cleartext after HSTS is cached | A compromised endpoint, a malicious browser extension or a host that holds the keys (R10) |
| | Availability. A lapsed or mis-issued certificate takes Aegis LMS offline for every user (R23) |

### Draft judgement

The configuration is reasonable and deliberately small, and nothing about it is tested against a real host. The honest status is **Implemented locally** as a fixture, with public TLS **not delivered** until #27 and a TLS scan (a #31 item, not run) exists. The evaluation should not describe the cipher suites as verified, and it should record the cleartext edge-to-application hop as a design gap that the data-center design must close with network separation, TLS between components, or both.

## 2. Authenticated encryption for application secrets

### What the build does

Two keyed envelopes use `aes-256-gcm` through Node's `crypto` module.

| | TOTP seed (`apps/api/src/mfa-crypto.ts`) | Transient mail token (`apps/api/src/mail-crypto.ts`) |
| --- | --- | --- |
| Key | The active `totp` key from the keyring (line 27) | The active `mail` key (line 33) |
| Nonce | 12 random bytes per record (line 28) | 12 random bytes per record |
| Tag | 16 bytes (Node's default), stored as `nonce ‖ tag ‖ ciphertext`, base64 | Same layout |
| Associated data | `aegis:totp:<userId>:v<keyVersion>` (line 19) | `<purpose>:<tokenId>:v1` (line 36) |
| Version and key ID stored | `key_version` and `key_id` columns beside the ciphertext; unknown versions fail closed (`apps/api/prisma/migrations/202610220002_mfa/migration.sql:17`, `apps/api/prisma/migrations/202610300001_totp_key_id/migration.sql:3`) | `key_version` fixed to 1 by a check constraint (`apps/api/prisma/migrations/202610220001_invitation/migration.sql:15`); decryption uses whatever key is active |
| Lifetime | Until the factor is replaced | Until delivery, expiry or revocation (`docs/security/recovery-lifecycle-evidence.md`) |

The associated data binds a seed to one account and key version, so a ciphertext copied to another row fails authentication (`docs/security/mfa-evidence.md`; unit cases in `apps/api/test/unit/mfa-crypto.spec.ts`). The mail envelope binds a blob to its purpose and token row, so it cannot be replayed against another token. The code's own comment states a limit: mail rotation "requires draining or expiring transient mail first; an operational rotate-with-in-flight-mail procedure is not implemented" (`apps/api/src/mail-crypto.ts:22`). That is a real asymmetry between the two envelopes, and the evaluation should say that the TOTP envelope has key versioning and the mail envelope does not.

### AES-256-GCM, ChaCha20-Poly1305, and envelope or KMS designs

| Choice | Strengths | Limits | Fit |
| --- | --- | --- | --- |
| **AES-256-GCM, direct keys from a keyring (chosen)** | Authenticated encryption with associated data; OWASP names GCM among the first-preference modes [E17]; NIST SP 800-38D specifies it [E15]. Provided by the platform's OpenSSL, so no extra library | **Nonce discipline.** SP 800-38D Section 8.3 caps the total invocations under one key at 2^32 for random IVs [E15]. With about 13,000 accounts (A01, A02) and one encryption per enrolment, the build is far below 4.3×10^9, which is **derived arithmetic**, not a measurement. A reused nonce under one key would be catastrophic, and the build relies on `randomBytes(12)` for uniqueness | **Chosen.** Appropriate for a few thousand small secrets |
| **ChaCha20-Poly1305** | 256-bit key, 96-bit nonce, 128-bit tag [E16]; considerably faster than AES in software-only implementations [E16] | Same nonce-uniqueness duty [E16]. Its speed advantage is irrelevant here: the build encrypts one seed per enrolment. Whether any institutional rule requires an algorithm "approved" in NIST publications is not in the brief; this evaluation did not check whether NIST has approved ChaCha20-Poly1305 and does not claim either way | Equivalent for this use. The choice is not a security decision, and the report should not pretend it is. An open question for a compliance reviewer |
| **Envelope design with a local key-encryption key** | Per-record data keys are wrapped by a higher key, so rotating the top key re-wraps small blobs and leaves the data alone. OWASP's key hierarchy says the key-encryption key must be stored apart from the data key [E17] | More code, more failure modes, and a second place where a key can be lost. Only worth it when there is a lot of data under each key or frequent rotation. TOTP seeds are tiny | Not needed now. The keyring already supports additive rotation with the version recorded per row (section 3) |
| **Cloud key-management service (KMS)** | Data keys are generated on hardware security modules and protected by a KMS key; encryption context joins the associated data [E18] | Puts the **keys for critical-workload data in a provider's service**. The glossary's rule is that the encrypted backup copy's keys stay on-prem so the cloud holds only ciphertext, and the same logic applies to TOTP seeds. A KMS also adds a provider as a processor (R19, R20) and a runtime dependency | **Unsuitable for scenario production as the brief frames it**. An on-premises hardware module or key manager would fit; whether Simpsons University owns one is not stated (an **assumption** to confirm). No cloud key service is contracted or priced here |

### What this encryption protects against and does not

| Protects | Does not protect |
| --- | --- |
| A database read, a stolen database dump or a backup of the database: TOTP seeds are unusable without the keyring file, which is "outside PostgreSQL and outside the repository" (`apps/api/src/keyring.ts:9`) | A host or process that holds the keyring in memory (R10). Resident keys let a root attacker decrypt every seed. The evidence says it plainly: it does not establish "offline custody, root/provider protection" (`docs/security/mfa-evidence.md`) |
| Swapping a ciphertext between rows or between purposes (associated data) | A weak or reused nonce (guarded only by the random source) |
| Silent use of a wrong key (an unknown version is refused) | Loss of the keyring: every seed and every in-flight mail ciphertext becomes unrecoverable. Recovery depends on a protected copy, and independent custody does not exist |
| | A user who loses the second factor, which is a recovery matter, not a cryptographic one |

## 3. Key versioning and custody

### What the build does

`apps/api/src/keyring.ts` loads one owner-only JSON registry from `AEGIS_KEYRING_FILE` with five separated purposes: `totp`, `session`, `mail`, `backup` and `audit-checkpoint` (line 20). It refuses a file readable by group or others (line 223), a duplicate key ID, a repeated purpose and version, one secret reused across purposes (line 141), a non-regular file, invalid JSON and unknown fields. The highest version per purpose is active and older versions stay readable, so rotation is additive; session secrets are listed newest first so cookies signed under the previous key survive the rotation window. Key material is a non-enumerable property, so serialising or logging a key shows only its purpose, version, ID and a short fingerprint (`docs/security/encrypted-runtime-evidence.md`). `readKeyring()` still has a labelled `environment` fallback for local work that cannot supply `backup` or `audit-checkpoint` material and "is never described as custody" (`apps/api/src/keyring.ts:16`).

The parsed-keyring cache is keyed on a SHA-256 of the file's bytes. The first version cached on modification time and size, and a same-size rewrite served a retired key from memory with no error and no log; a later review found it and fixed it (`docs/security/final-review-fixes-evidence.md`, item 1). That defect is worth citing in the report as a concrete example of what a manual review caught (see [`evaluation-assessment.md`](evaluation-assessment.md)).

`pnpm verify:key-custody` runs a thirteen-step synthetic fixture: a 0600 keyring, refusal of 0644, no material in serialised output, a protected copy, rotation of `totp` to version 2 with version 1 still readable, deletion of the live file, restore from the copy, and refusal of an incomplete copy (`docs/security/encrypted-runtime-evidence.md`).

### Comparison of custody designs

| Design | What it protects | What it leaves |
| --- | --- | --- |
| **File keyring outside the database, versioned (chosen, Implemented locally)** | Database-only compromise; rotation without a schema change; an accidental key reuse across purposes | One host, one operator. The custody fixture is "a single-operator synthetic procedure"; no second person, no offline medium, no separation of duties (`docs/security/encrypted-runtime-evidence.md`, open finding 3) |
| **Keys in environment variables (the labelled local fallback)** | Nothing beyond convenience | Values sit in an ignored `.env` file; no independent copy; "not custody" |
| **On-premises hardware security module or key manager (scenario production candidate)** | Keys that cannot be copied out; audited use | Unknown whether one exists (an **assumption**); cost band High; the application would call it at runtime, which adds a dependency for every sign-in |
| **Split custody with dual control (two custodians for the recovery copy)** | A lone administrator cannot recover or misuse the key (R22) | Needs two real people, the same gap that blocks independent approval. Not built |

**Rotation is not complete.** The procedure rotates forward and leaves old versions readable, and step 3 says to "re-enroll or migrate old factors at your own pace" (`infra/host/keyring/README.md`). No migration job is described, so a retired key stays live until every row that used it is replaced. The procedure itself "has never been run against a real host" (`infra/host/keyring/README.md`).

## 4. LUKS2 compared with application-level and provider-level encryption

### What exists

The design puts PostgreSQL data and private files on a LUKS2 volume and refuses to start otherwise. `apps/api/src/encrypted-storage.ts` reads the kernel's mount table and the device-mapper UUID and refuses an absent path, a symlink, a non-mount, an unexpected filesystem, a plain loopback mount and a mount that is not LUKS2, with a stable code for each; it never creates a fallback directory (`apps/api/src/encrypted-storage.ts:214`; `docs/security/encrypted-runtime-evidence.md`). The rehearsal (`pnpm verify:encrypted-runtime`) ran thirteen stages inside a privileged container on the Docker Desktop virtual machine, against a loopback **file**, including a real PostgreSQL 18 round trip on the volume, locked and unlocked refusal, and a wrong-passphrase refusal. Its own open findings say the Docker Desktop kernel "is not the target VPS", and that `infra/host/srv-aegis\x2ddata.mount` and `infra/host/provision-aegis-volume.sh` "have never been installed, enabled, booted or run against a real Linux host". The provisioning script calls `cryptsetup luksFormat --type luks2 --pbkdf argon2id` and names no cipher (`infra/host/provision-aegis-volume.sh:90`), so the cipher is cryptsetup's default, which the project's FAQ gives as `aes-xts-plain64` for LUKS since version 1.6.0 [E20]; that default was not checked against the installed version.

### Comparison

| Option | What it protects against | What it does not | Status |
| --- | --- | --- | --- |
| **LUKS2 volume (chosen design)** | Theft or loss of a disk or virtual-machine image; disposal of media; reading a volume while it is locked | A running system: "the keys may still be in the kernel if the device is mapped" [E20]; any process with root once the volume is open (R10). It adds no integrity: authenticated modes are "experimental" [E19]. A damaged header loses all data unless a header backup exists [E19, E20]. Manual unlock after a reboot costs availability, which matters against the four-hour recovery target (A16; R08, R16) | **Implemented locally as a rehearsal** (guard code, container rehearsal). Not run on a real host; #26 is open |
| **Application-level encryption of chosen fields** | A database administrator or a stolen dump for those fields only, independent of the disk | Needs the key in application memory; cannot cover files the application must serve, queries and indexes; a bug exposes it | **Implemented locally** for TOTP seeds and transient mail tokens only. Not extended to grades or submissions |
| **Cloud-provider disk encryption** | A stolen drive in the provider's data center | The provider holds the key and can use it; no protection against the provider's staff or a hypervisor-level reader. The proposal prefers LUKS2 "rather than an unverified claim about provider disk encryption" (`docs/proposal.md`) | For the **demo environment** a single VPS cannot offer more without LUKS. Not applicable to scenario production, which is on-prem |
| **Database-level (transparent) encryption** | Disk-level exposure | Not evaluated; no source read and no evidence in the repository | Open |

The "protects" column is this draft's reading of what volume encryption is for; the cited pages supply the limits in the "does not" column.

### Draft judgement

LUKS2 answers lost-media and decommissioning risks well and answers nothing about a live host. The register's R10 is the honest statement of that gap: its inherent rating of 15 is not reduced by disk encryption, because the threat is root control. Its mitigations are separate custody, restricted operators and off-host audit checkpoints. The report should present the guard as a **fail-closed startup check**, which is a design strength that prevents a silent plaintext fallback, and should not describe it as host-level assurance.

## 5. Backup encryption with restic

### Status first

**restic is not implemented.** The word appears in the proposal, the specification, the decisions record, the source list and the acceptance map, and nowhere in the code, the infrastructure files or any evidence document (a repository search on 16 November 2026 found no other use). No backup artifact has ever been produced, encrypted with the `backup` key or restored (`docs/security/encrypted-runtime-evidence.md`, open finding 6). Backblaze B2 EU, the intended target, has not been provisioned. How the keyring's `backup` material relates to restic's repository password is **not designed anywhere in the repository**. Tickets #29 and #30 are open. Everything below is design and published documentation, not evidence.

### Options compared

| Option | What it protects | What it does not | Fit with the brief |
| --- | --- | --- | --- |
| **restic with a repository password (the design)** | Encrypts and authenticates everything except the key-file metadata with AES-256 in counter mode and a Poly1305-AES MAC; derives keys by scrypt from the repository password; supports several passwords per repository [E21]. Client-side: the provider sees ciphertext | A reader of the storage can still attempt offline password guessing, and can infer which packs hold trees, and the size of backups from object timestamps [E21]. It does not prevent deletion or encryption of the stored objects by anyone holding the storage credentials: that is R18. Nothing here provides immutability; the proposal's own source notes say not to promise write-once storage without a tested configuration (`docs/sources.md`, S19) | Matches the glossary's definition of an **encrypted backup copy**: encrypted before it leaves the data center, keys on-prem, so the cloud holds only ciphertext |
| **Provider-side encryption of an unencrypted upload** | The provider's media | The provider holds the key and sees plaintext, which turns a non-critical workload into a critical one and breaks the brief's rule | Not suitable |
| **Another client-side tool (Borg, age, GPG)** | Similar in principle | **Not researched** for this draft; no source read | Open question, not a finding |

### Draft judgement

restic's published design fits the glossary's definition, and the proposal chose it. The evaluation can say that, and no more. The risks that decide whether the backup helps are not cryptographic: R18 (a compromised identity deleting every copy), R08 (a consistent set), R14 (a restore that brings back revoked access). Encryption makes the copy safe to place off-site and does nothing about whether it will still exist or restore safely. The report should present restic as a **Planned data-center design** with the demo-environment rehearsal as a #29-#30 deliverable, and should list "no backup has been produced or restored" as a **disclosed limitation** if the freeze arrives without it.

## 6. Hashing action tokens

### What the build does

Invitation, assisted-recovery and password-reset tokens are 32 random bytes encoded as base64url (256 bits, `apps/api/src/invitation.service.ts:122`, `apps/api/src/recovery.service.ts:450`). The database stores only `SHA-256(token)` in `action_token.token_hash`, with a unique index, a purpose check and an expiry check (`apps/api/prisma/migrations/202610190001_foundation/migration.sql:90`, `:115`). Lifetimes are 30 minutes for an invitation and 60 minutes for recovery (`apps/api/src/invitation.service.ts:128`, `apps/api/src/recovery.service.ts:455`). Consumption is a guarded update that admits one winner. Failed activation attempts are throttled per address and per token digest (`apps/api/src/invitation.service.ts:161`). The plaintext exists only in a transient AES-256-GCM ciphertext until mail delivery (section 2), and the link carries the token in a URL fragment.

### Comparison

| Option | Verdict |
| --- | --- |
| **Store the token in plain form** | Rejected. A read-only database leak would hand out live links |
| **Unsalted SHA-256 of a 256-bit random token (chosen)** | Sound. The token is not guessable, so a fast hash is enough: an attacker with the digest cannot invert 256 random bits, and precomputation is pointless. NIST makes the same distinction for look-up secrets: below 112 bits a password-hashing scheme is required, at or above it a plain hash may do [E03]. OWASP asks only that reset tokens be random, single-use, expiring and stored securely [E09] |
| **Keyed hash (HMAC with a server key)** | Adds a second secret that a database-only attacker lacks. The gain is small against a 256-bit token, and it adds a key to rotate and lose. Not adopted |
| **A slow password hash (Argon2id)** | Wasteful and harmful: a per-request memory cost on an unauthenticated endpoint is a denial-of-service lever (R12), for no gain at that entropy |
| **Signed, self-contained tokens (HMAC or JWT)** | No server state, but revocation and single use need a lookup anyway, and algorithm and audience mistakes are a known pitfall [E08] |

### What it protects against and does not

| Protects | Does not protect |
| --- | --- |
| A database read, a log or a backup that contains the table: digests cannot be replayed | The token in transit and at the end points: URL fragments, browser history, the clipboard, screen capture, the mail relay (`docs/security/recovery-lifecycle-evidence.md`) |
| Guessing a token at the endpoint: 256 random bits are infeasible to guess. Activation also throttles per token digest; the recovery evidence records no recovery-specific throttle (`docs/security/recovery-lifecycle-evidence.md`) | The transient ciphertext before delivery, which a host attacker with the `mail` key can open (R10); in-flight mail cannot be rotated |
| Cross-purpose use: lookups require the purpose, and a check constraint bounds the set | Delivery guarantees: a retry may send a second copy, which is why links are single-use and short-lived |

**Recovery codes** use the same pattern with a per-user prefix and 128 bits; see [`evaluation-authentication.md`](evaluation-authentication.md).

## 7. Summary: what each mechanism protects against

| Mechanism | Status | Protects against | Does not protect against | Risks |
| --- | --- | --- | --- | --- |
| TLS at the edge | Implemented locally (local certificate authority only) | Interception and tampering browser to edge | Phishing; cleartext edge-to-application hop; a lapsed certificate | R05, R01, R23, R07 |
| AES-256-GCM TOTP seeds | Implemented locally | Database-only theft; cross-row substitution | Host with resident keys; loss of keyring | R10, R01 |
| AES-256-GCM mail tokens | Implemented locally | Replay across purposes and rows | In-flight rotation; host with the key | R10, R14 |
| Keyring versioning | Implemented locally; fixture only | Reuse across purposes; wrong-version use; additive rotation | No independent custody; no migration job; never run on a host | R10, R22 |
| LUKS2 volume and guard | Implemented locally as a rehearsal; not on a real host | Lost media; plaintext fallback on a locked volume | Root on a running host; integrity; header loss without a backup | R10, R08, R16 |
| restic backup | Planned data-center design; not implemented | Provider reading backup content | Deletion, a wrong or lost password, offline guessing of a weak one | R18, R08, R14, R19, R20 |
| Hashed action tokens | Implemented locally | Replay from a database leak | Token disclosure at the browser or mail | R13, R01 |

## 8. Questions for the author to decide

1. Do you present the cleartext edge-to-application hop as a design gap that the data-center architecture must close, and which control (separate network, internal TLS, or both) do you recommend in the mitigation plan (N5)?
2. Do you state the ChaCha20-Poly1305 versus AES-GCM question as an open compliance check, as this draft does, or settle it from a source you add?
3. Who is the second custodian? Without a second real person, the independent-custody claim stays a fixture result, and R10's and R22's target residuals depend on it.
4. If #29 and #30 do not deliver a produced and restored backup by the 29 November 2026 freeze, the report must list that as a **disclosed limitation**. This draft assumes it will.
