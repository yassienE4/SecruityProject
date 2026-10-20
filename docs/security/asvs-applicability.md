# Aegis LMS — ASVS 5.0.0 applicability and intended controls

Issue #2 / B00, parent #1; reviewed 20 October 2026. This document and [the CSV](asvs-5.0.0.csv) are a **planned acceptance map**, not an assessment report. No selected requirement, control, E checkpoint, complete backlog item or production safeguard is declared passed. This is neither OWASP certification nor a claim of complete ASVS L1, L2 or L3 conformity.

Read alongside the [approved specification](../specs/aegis-lms.md), [verification catalog and risk register](../security-verification.md), [implementation backlog](../implementation-plan.md), [published ticket index](../tickets/aegis-lms.md), [permission rules P00–P34 and workflows W01–W08](permission-map.md), and [76-story/proposal acceptance map](acceptance-map.md). The latter maps the overall story inventory; this document does not duplicate or replace it. The live issue #2 was open, parent #1, with no blockers when read. Ownership references below assign intended work to existing tickets, not permission to start blocked tickets or a change to their live acceptance criteria.

## Authoritative source and reproducibility

The standard is the **plain official English OWASP Application Security Verification Standard 5.0.0 flat JSON**, not a secondary checklist, generated summary, OWASP Cheat Sheet or invented identifier list. All 345 full requirement descriptions were read to make these dispositions; this repository records references and project-specific acceptance obligations rather than copying the standard's full text.

Source SHA-256: 8201b20eec2908c3380ac600c91c8ba746346fbb808859366abb232027532311

- Supplied source file: `/tmp/aegis-asvs-5.0.0.json`, 162870 bytes, with top-level `requirements` array and fields `req_id`, `L`, `chapter_id`, `chapter_name`, `section_id`, `section_name`, `req_description`.
- Supplied fetch URL: `https://raw.githubusercontent.com/OWASP/ASVS/v5.0.0/5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.flat.json`.
- Provenance correction: the published release tag found with `git ls-remote` is **`v5.0.0_release`**, not a Git tag named `v5.0.0`. It resolves to **`5cf9b032440be53ce345ab3c130fda46ba1ce7a2`**. Fetching the same path at that immutable commit produced byte-identical JSON and the SHA-256 above. A tag name or a cached URL alone is not an immutable provenance guarantee.
- Immutable source URL: `https://raw.githubusercontent.com/OWASP/ASVS/5cf9b032440be53ce345ab3c130fda46ba1ce7a2/5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.flat.json`.

Reproduce the source check without modifying the CSV:

```sh
git ls-remote https://github.com/OWASP/ASVS.git refs/tags/v5.0.0_release
curl --fail --location \
  https://raw.githubusercontent.com/OWASP/ASVS/5cf9b032440be53ce345ab3c130fda46ba1ce7a2/5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.flat.json \
  --output /tmp/aegis-asvs-5.0.0.json
sha256sum /tmp/aegis-asvs-5.0.0.json
```

On macOS, `shasum -a 256` can replace `sha256sum`. Compare the exact digest before using a downloaded file; do not silently regenerate against a newer release or normalize source bytes before hashing. For inventory checking, read `requirements`, transform each `req_id` from `V1.1.1` to `v5.0.0-1.1.1`, and compare sets, row counts, levels and sections with the CSV. This source is suitable for a checker invoked with `--standard /tmp/aegis-asvs-5.0.0.json`. Preserve source order; decimal identifiers are strings, not numeric values. Hash/inventory verification proves provenance and map integrity, **not control effectiveness**.

## Selection policy and CSV contract

The target is the applicable L1/L2 requirements plus a risk-selected L3 subset for credential theft, private academic records, independent approvals, origin identity forwarding, immediate revocation, hostile PDFs, shared-resource exhaustion, cryptographic misuse and concurrency/TOCTOU. A row's level is the standard's minimum verification level; selecting an L2 row does not silently select its stricter embedded L3 clause. In particular, password plus TOTP is the L2 target for `v5.0.0-6.3.3`, not phishing-resistant hardware MFA; `v5.0.0-16.3.2` does not claim logging every L3 authorization decision. Similarly, the selected crypto/TLS/secret-management rows do not assert their additional L3 hardware or configuration guarantees.

| Minimum level | Selected | Not applicable | Not selected | Total |
| --- | ---: | ---: | ---: | ---: |
| L1 | 57 | 13 | 0 | 70 |
| L2 | 124 | 59 | 0 | 183 |
| L3 | 48 | 20 | 24 | 92 |
| Total | 229 | 92 | 24 | 345 |

- Header is exactly `id,level,section,decision,control,evidence,rationale,status` in that order. UTF-8; one requirement per record; LF endings; every data field double-quoted with embedded quotes doubled. No requirement description column and no copied full-standard inventory text.
- `id` is the exact version-qualified requirement reference; `level` is the numeric string `1`, `2` or `3` (L1, L2 or L3); `section` is the authoritative section ID followed by its name, for example `V1.1 Encoding and Sanitization Architecture`.
- `selected` means an intended obligation, including unresolved design work. Its `control` is exactly one defined Sxx heading below, `evidence` is a semicolon-separated set of E checkpoints, and `status` is always `planned`. E references are checkpoints, not evidence artifact paths or test results. The rationale narrows the intended behavior and names relevant GAP-ASVS entries where needed.
- `not-applicable` is only a real architectural/feature exclusion, with a reason and `status=not-applicable-with-reason`. `not-selected` identifies applicable or potentially relevant L3 assurance beyond the chosen subset, with a reason and `status=not-selected`. Excluded rows have empty control/evidence fields; neither decision is a pass.
- Revisit exclusions on feature/dependency/transport changes. No JWT or OAuth does **not** make ordinary token lifecycle, CSRF, authorization, cryptography or session controls inapplicable. PDF-only does not make scanner/parser risk inapplicable. One university does not make cross-offering isolation optional.

True exclusions include LDAP, XPath, LaTeX, JNDI, memcache, XML ingestion, accepted HTML/SVG/images, archive extraction, GraphQL, application WebSockets, biometric/push/SMS/cryptographic challenge authenticators, external IdP/SAML/SSO, self-contained tokens, OAuth/OIDC, multi-tenancy, and WebRTC/TURN/media/signaling. The single Next/Nest origin is one LMS application, not separate browser trust domains. No `postMessage` interface is approved. CORS preflight is not the CSRF mechanism. If any of those assumptions changes, reclassify the exact affected rows before calling the feature secure; inspect indirect dependency use too. Development HMR is not an externally deployable LMS WebSocket feature.

The 24 unselected L3 rows are not disguised N/A decisions. Examples include adaptive location/device risk and continuous posture, hardware-isolated crypto/full memory encryption, PQC planning, message signatures, ECH, HSTS preload, universal external-navigation interstitials, CSP report collection and PDF metadata stripping/consent. VPN/MFA, LUKS, audit hashes or scanning cannot be relabeled as those stronger guarantees.

## Evidence and execution boundary

Each control below describes **intended behavior and verification**. Use the evidence record format in `docs/security-verification.md`: exact requirement/control, threat, implementation commit/image/configuration, environment, preconditions, procedure, expected and actual outcomes, timestamp, reviewer, sanitized artifacts and open findings. A control can require multiple evidence records; an E number is not a blanket result for every row that references it. For each selected CSV row, show how its specific obligation is exercised, including its exact level, rather than attaching one unrelated screenshot to a whole control.

Use Jest/Supertest against disposable **real PostgreSQL**, with isolated Playwright actors through actual Next/Nest routes for end-to-end flows. Exercise allowed behavior, denied access, failure, expiry, replay, concurrent requests and audit rollback where relevant. Inspect the actual scanner, edge and deployed configuration for their own obligations; mocks, unit tests, standalone WAF responders, fixture identities and scanner reports cannot replace workflow or production evidence. Include direct API and SSR, lists/counts/pagination, downloads and supported reports/exports; hiding a UI action is not authorization. Use P00–P34 and W01–W08 as the shared actor/workflow contract.

**Loopback HTTP exception:** the local fixture intentionally lacks Secure and cannot use the production `__Host-` contract; production startup is refused by that local profile. This is not N/A or a pass for `v5.0.0-3.3.1`, `v5.0.0-3.3.3`, `v5.0.0-12.2.1` or HSTS. Keep local E03 behavior separate from authorized HTTPS E03/E15 evidence showing actual cookie attributes, TLS/trust, redirects, headers and full edge paths. Ordinary local Docker storage is not LUKS evidence either. No broad WAF upload bypass is permitted; the current `Expect: 100-continue` spike limitation stays visible until resolved/tested.

Only local synthetic-data documentation, implementation and tests are authorized here. Purchases, provider accounts/provisioning, external deployment, real-user access and persistent schedules require separate explicit authority. B02/#3 and G2/G3 remain gates for provider/processing/custody and real access. G4 requires reviewed evidence and no unresolved project-classified critical/high findings, not a clean CSV. Missing independent-person identity/authority/custody cannot be satisfied by two synthetic accounts, a label change, a risk score or this document. Author/student/institution and actual operator/privacy-contact placeholders remain unresolved; the approximate December 2026 deadline is not an invented exact date. Existing NIST framing, the local 5×5 matrix, R01–R14 and unaccepted residual risks remain unchanged.

## Intended control catalog

All owners below are implementation/accountability **duties**, not newly appointed people. B labels refer to the approved backlog, while GitHub numbers refer to its published ticket slices in `yassienE4/SecruityProject`. These mappings do not create new issues. B25/#31 reviews and retests every selected requirement; B00/#2 maintains traceability. Concrete design gaps are listed after the catalog.

### S01 — Encoding and safe interpreters

Intended behavior: decode expected inputs once before validation, preserve canonical identity/path handling, and context-encode at the final HTML, URL, JSON, header, mail and log sink. Render academic text as plain text; do not evaluate it or compile it into templates. Escape dynamic regex literals; bound inputs and review expressions for catastrophic backtracking. Prevent format-string, mail-header, script-context and template injection, including through stored content. Use only safe URL schemes.

Owners: B05/#5; B12/#14/#15; B18/#24; B25/#31. Evidence: E13, E21. Verify through browser announcements/feedback and direct API/search/reset-mail paths with double encodings, markup, script terminators, CR/LF and pathological regex input; output remains inert and bounded, with safe errors and no forged mail/log fields.

### S02 — Trusted validation and data boundaries

Intended behavior: document every DTO's fields/types/lengths/ranges and contextual combinations. Nest performs runtime allowlist validation, strict comparisons and parameterized SQL, rejects unknown or forbidden fields, unsafe deserialization/prototype keys, conflicting duplicate parameters and cross-resource relationships. Browser validation is supplementary. PostgreSQL constraints bind assignment, enrollment, attempt, grade and revision; no raw user fragments in report/search SQL.

Owners: B03–B04/#4; B10/#11/#12; B13–B15/#16–#20. Evidence: E12, E13. Bypass the UI with injection, duplicate query/body keys, prototype keys, mass assignment and wrong-student/wrong-assignment payloads; assert no unauthorized rows/fields change. Test composite constraints through invalid direct database writes as well as real API workflows.

### S03 — Atomic business rules and race safety

Intended behavior: document and enforce state order, score/deadline/extension/eligibility limits, quota reservations and shared lock/version rules. Sensitive changes and mandatory audit/outbox commit atomically. Completed receipt time, pending scans, latest eligible clean selection and publication serialize consistently. Freeze maximum score after first publication, invalidate stale drafts before it, retain immutable grade history and reject stale/concurrent amendments. Coordinate shared files/caches/counters across workers, use consistent lock ordering, bounded retries and fair bounded resource allocation; never trust a preflight permission check after state has changed.

Owners: B04/#4; B11/#13; B13–B15/#16–#20; B26/#32. Evidence: E10, E11, E12. W02–W04 tests run competing PostgreSQL transactions with explicit barriers: scan/extension/receipt/publication, maximum-score edits, revoke-versus-commit and duplicate approvals. Assert exactly the permitted state, no duplicate effect, no starvation/deadlock loop, and rollback when audit/outbox fails. Shared-resource tests cover multi-process access rather than assuming JavaScript's event loop removes races.

### S04 — Anti-automation and bounded demand

Intended behavior: document persisted per-account/client and global throttles, avoid malicious permanent account lockout, and bound upload/report/search/hash/notification cost. Define quotas and admission behavior before measuring; process restart must not clear important attempt counters. Rate controls use a verified forwarding chain and do not treat an IP as a person's identity.

Owners: B05–B06/#5/#6; B11/#13; B16/#21; B26/#32. Evidence: E01, E09, E20. Run credential stuffing, restart, enumeration and concurrent quota tests plus 500 synthetic accounts/50 active users/five uploads. Ordinary API p95 target is at most one second; report errors, endpoint mix and scan queue/duration separately, without implying one-second scanning.

### S05 — Browser interpretation, origins and headers

Intended behavior: use safe text/DOM bindings, correct content types, nosniff, referrer restrictions, CSP with object-src/base-uri and default-deny frame-ancestors, and compatible document COOP. No JSONP or private data in script assets. Restrict authenticated-resource embedding. Same-origin CORS must not reflect arbitrary origins; fixed allowed protocols/redirect destinations prevent open redirects. All mutations, including login/recovery, require session-bound synchronizer CSRF and origin validation; no safe-method mutations. Supported client technologies only. HSTS needs GAP-ASVS-10 resolution.

Owners: B06/#7; B12/#14/#15; B18/B21/#24; B25/#31. Evidence: E03, E13. In isolated browser contexts, attempt cross-origin forms/fetch, forged origins, framing, DOM clobbering, stored XSS and external redirects. Inspect page/API/error/download headers and static assets; verify real login, recovery and attachment workflows still work with CSP/COOP and no hidden CSRF bypass.

### S06 — Edge framing and trusted forwarding

Intended behavior: route public pages/API/auth/uploads through Caddy/Coraza/CRS; prevent backend bypass. Strip client-provided identity and forwarding headers, set authoritative values at trusted hops and limit Nest trust to that chain. Preserve the original subject via opaque session forwarding, never a spoofable user-ID header. Enforce supported methods, request/response length/framing agreement, HTTP/2/3 header rules and bounded URI/header sizes throughout edge/Next/Nest. Reject malformed traffic rather than normalize it differently downstream.

Owners: B01/#4; B18/B21/#24; B19/#26; B22/#27. Evidence: E03, E13, E14, E16. Compare direct/SSR requests with forged X-Forwarded-*/X-User-ID, duplicate framing and CR/LF probes through the actual edge. Inspect throttling/log identity and origin decisions; test supported full-size multipart alongside malicious framing and unsupported methods. Correct request generation is required too. No responder-only WAF result proves the chain. API HTTP behavior remains GAP-ASVS-10.

### S07 — Private PDF intake, processing and delivery

Intended behavior: accept one PDF per attempt, at most 20 MiB, with separately bounded multipart overhead, file counts/bytes and concurrency. Check extension, MIME and PDF structure, not just magic bytes. Generated private paths, symlink/path defenses and non-execution prevent direct public access. Quarantine until real ClamAV scans the exact stored hash; stale signatures/failure/retry never imply clean. Isolate scanner/native risky code with restricted identity, mounts/network and resource limits. No archive extraction, conversion or executable user content. Sanitize/encode attachment names and authorize every clean-file download.

Owners: B11/#13; B12/#14; B13/#17; B22/#27. Evidence: E09, E12, E13. Exercise browser upload/download, oversize/malformed/polyglot/type/path/symlink attempts, concurrent quotas, interrupted receipt, stale scanner, exact-hash substitution and duplicate job recovery. Deny quarantined/rejected files and cross-student downloads, even by known storage name. A simulated antivirus success is not E09 completion.

### S08 — Password policy and user interaction

Intended behavior: managed invitation activation, user-chosen passwords, password change requiring the current password on the ordinary change path, no composition rules/periodic expiry/security questions, exact input verification, masked accessible fields, paste/autofill allowed and local breached-password checking. Define documented minimum/upper bounds, common/context-specific word lists and corpus coverage through GAP-ASVS-01 rather than treating an unspecified policy as approved.

Owners: B05/#5; B09/#10; B18/#24. Evidence: E01, E07, E24. Real browser and API tests cover long/non-ASCII passwords without silent normalization/truncation, common/context/compromised passwords, bad current password, password-manager paste and support inability to choose the user's new password. Record corpus version and hashing cost without retaining supplied passwords.

### S09 — Authentication pathways and action secrets

Intended behavior: inventory every activation, password, MFA, reset, recovery and bootstrap path; none yields ordinary access before required MFA. CSPRNG purpose-bound expiring invitation/reset tokens are stored one-way and consumed atomically once; no permanent initial password, default login, email login factor or knowledge-based questions. Generic responses/status/timing must resist enumeration. Bootstrap has provenance and is disabled after use. Notifications are audit/outbox-backed, not an alternate authentication authority.

Owners: B05/#5; B06/#6; B08/#9; B09/#10. Evidence: E01, E02, E07. Run two browser actors and concurrent real-database token redemption; reject expired/reused/wrong-purpose values and any password-only route into coursework. Compare known/unknown-account failures and timing distributions, and demonstrate restart-resistant attempt bounds. Address URL secret delivery under GAP-ASVS-09.

### S10 — TOTP and recovery-factor cryptography

Intended behavior: require TOTP with encrypted AES-256-GCM seeds, versioned keys, distinct nonces and identity-bound associated data. Generate seeds/codes with CSPRNGs; record recovery-code entropy and select suitable one-way storage (salted password hashing if below 112 bits). TOTP/recovery codes are atomically single-use; trusted synchronized server time governs validation. Lost factors can be revoked with sessions/codes invalidated. GAP-ASVS-02 resolves precise lifetimes and code parameters before a pass.

Owners: B06/#6; B09/#10; B20/#25. Evidence: E02, E07, E17. Race identical code redemption across transactions, test clock boundaries/replay, wrong account associated data, corrupt tag/seed/key version, key rotation and loss. No client timestamp may widen acceptance; unavailable key/time trust fails closed without secret-bearing errors.

### S11 — Session lifecycle, cookies and freshness

Intended behavior: Nest verifies dynamic opaque PostgreSQL sessions generated with at least 128 bits of CSPRNG entropy. Authentication/re-authentication and privilege transitions rotate/invalidate identifiers. Require explicit sign-in/MFA action. Enforce 30-minute idle, 12-hour absolute expiry and five-minute sensitive-action freshness separately. HTTPS uses `__Host-`, Secure, HttpOnly, Path=/, no Domain and SameSite=Lax, delivered through Set-Cookie and bounded in size. Suspension, closure, recovery and sign-out-everywhere revoke backend state; visible logout on every authenticated page. Define session inventory/concurrency/admin powers and full re-authentication under GAP-ASVS-03/04.

Owners: B06/#7; B07/#8; B09/#10; B18/#24. Evidence: E03, E07, E24. Replay predecessor/expired/revoked cookies through API, SSR and browser downloads; test elapsed-time boundaries server-side, concurrent refresh and accessible expiry warnings. Verify local HTTP and HTTPS separately as described above, not as one cookie-flags pass. Re-authenticate before sensitive factor/identity operations according to the resolved policy.

### S12 — Scoped authority and immediate revocation

Intended behavior: P00–P34 define function/object/field read/write rules by actor, state, scope, relationship and linked-person conflict, not job title. Nest alone queries/enforces them. Recheck active account/MFA/current grant/enrollment/teaching and conflicts for every request, including reports, pagination, exports and downloads; sensitive commits recheck under transaction locks. Changes to authority take effect immediately for subsequent requests. No support/platform/senior-title academic superuser; drafts and protected account fields remain restricted.

Owners: B00/#2; B07/#8; B10/#11/#12; B16/#21. Evidence: E04, E05, E08. W01/W06 tests compare allowed actors to same-offering wrong-student, cross-offering staff, withdrawn enrollment, revoked teaching, expired delegation and unprivileged support/admin. Test API/SSR/detail/list/count/field/export/download paths with already-open browser sessions, not just fresh logins or hidden controls. Test commit-time races with S03.

### S13 — Independent approval and assisted recovery

Intended behavior: immutable expiring grant/amendment requests bind exact role/scope or grade/attempt/score/feedback. Recheck both actors' current delegated authority at commit; stable person identity rejects linked-account self-grant, self-marking and self-approval. TA cannot publish/approve. Known-person/pre-established-channel recovery requires enrollment-strength proof; privileged recovery additionally needs independently authorized approval. Support initiates but cannot select passwords. No normal access until fresh password/MFA completes and sessions/factors are revoked as required.

Owners: B08/#9; B09/#10; B15/#20. Evidence: E06, E07, E11, E12. W03/W04/W05 use independent synthetic fixtures to test allowed/denied/expired/stale/duplicate/raced decisions and audit rollback. Explicitly label fixture independence as a software test only; real operation stays held without the actual appointed eligible human and offline authority/custody. No solo fallback or identity-document collection is introduced.

### S14 — Cryptographic inventory, key lifecycle and storage

Intended behavior: inventory every actual key, certificate, hash/KDF, purpose, owner/custodian and allowed use; separate TOTP, backup and audit material outside Git/PostgreSQL. Use maintained crypto libraries and configurations with at least 128-bit security, approved AEAD/hashes, sufficiently sized digests, constant-time secret comparisons and secure randomness under demand. Benchmark Argon2id and bound concurrency; reject tag/key/tamper errors safely. Version and rotate keys with nonce uniqueness, re-encryption, protected independent recovery and algorithm/parameter upgrades. GAP-ASVS-07 resolves lifecycle, derivation, expiry and agility detail.

Owners: B05/#5; B06/#6; B02/#3; B20/#25; B24/#29/#30. Evidence: E17, E19, E21. Verify actual library/config inventory, token entropy, password cost, AEAD associated-data/nonce/tamper tests, rotation/re-encryption and separately recoverable keys in disposable Linux restore drills. At-rest encrypted volume must fail closed on missing mount/reboot; ordinary Docker volumes do not prove it. Resident keys remain exposed to compromised running root/provider; no HSM/in-use-encryption claim.

### S15 — TLS and service transport trust

Intended behavior: approved TLS versions (prefer 1.3) and cipher suites, publicly trusted external certificates and verified client trust/hostname/expiry without plaintext fallback. Document every internal/external application, database, scanner, mail, monitoring and management link. GAP-ASVS-05 must decide encrypted internal transport and trust anchors; network isolation is not encryption. No mTLS client identity is currently approved; reassess its exclusion if chosen under GAP-ASVS-06.

Owners: B19/#26; B21/#24; B22/#27; B02/#3. Evidence: E03, E15, E16. Inspect protocols/ciphers/trust on each link, deliberately present wrong-host/expired/untrusted certificates and attempt downgrade. Authorized external IPv4/IPv6 survey proves edge-only exposure with intended VPN, not direct API/DB/scanner/SSH. Separate local-loopback HTTP tests from later production TLS/renewal/header evidence.

### S16 — Service identities, secrets and egress

Intended behavior: document the complete connection matrix and fixed allowed destinations/protocols/ports/paths; reject arbitrary URLs, redirect pivots, metadata/loopback/internal SSRF and unsafe file loads. Separate API/worker/migration/backup identities and minimum database/host privileges; never ship default credentials. Restrict secret consumers and exclude secrets from source/images/artifacts. GAP-ASVS-06/08 must resolve backend authentication and secret lifecycle management; a private network or static per-service password is not enough to claim full compliance.

Owners: B03–B04/#4; B19/#26; B20/#25; B22/#27; B02/#3. Evidence: E12, E15, E16, E17. Exercise direct DB privilege denials, blocked outbound destinations/redirect chains and altered integration configuration; inspect identities, grants, mounts and actual secret access/destruction paths. Confirm Next has no DB credentials. Do not provision a vault or external provider merely to make this row pass.

### S17 — Minimal release and non-public diagnostics

Intended behavior: exclude source-control metadata, fixtures, debug/dev endpoints and unnecessary runtime functionality; disable directory listing and TRACE, restrict internal API documentation and monitoring, suppress unnecessary version banners, return safe errors. Run pinned supported non-root containers with restricted capabilities/mounts and no privileged container/Docker socket. Only explicit production routes/resources are exposed; dynamic Next/API routing does not imply extension-only serving.

Owners: B22/#27; B25/#31. Evidence: E13, E16, E21. Inspect built images and effective configuration; request dotfiles, source/maps/config paths, diagnostic URLs and unsupported methods through the real edge and verify no secrets or internals. Confirm legitimate user routes still operate and repeat after rollback in an authorized environment.

### S18 — Data classification, privacy, retention and restore

Intended behavior: classify academic/account/security/log/file/backup data and specify per-class encryption, integrity, access, minimization, logging, privacy and retention. No trackers/session replay or unrelated real data modules. Apply access-log 14-day, audit 90-day and backup 30-day limits; close evaluator access/remove real profiles 30 days after the final assessed discussion unless an approved extension exists. Minimize/mask sensitive fields/views appropriately. Coordinate consistent encrypted DB/file backups with manifests; target RPO at most 24 hours and **RTO at most four hours**, with recoverable-point age monitoring. Hold restored real accounts, invalidate sessions/tokens/factors/pending approvals and reconcile post-backup deletion/suspension/grant/withdrawal/teaching changes independently before release. GAP-ASVS-11 and real legal/operator gates remain open.

Owners: B02/#3; B20/#25; B23/#23/#28; B24/#29/#30. Evidence: E08, E17, E19, E23. Test retention in local/exported/restored copies, minimized reports, deletion tombstones, corrupt/missing-file detection and timed clean-host recovery with revocation reconciliation (W07/W08). Verify recipient/region/operator inventory and reviewed Arabic-and-English notices before real access. Fixtures do not prove lawful processing, actual independent custody or four-hour real recovery. Proposed backup cadence is a target, not authorization to create a persistent schedule.

### S19 — Private response state and originating subject

Intended behavior: Next forwards only the originating actor's session to fixed Nest destinations; neither SSR nor jobs substitute a privileged machine actor for academic authority. Private API/pages/downloads/reports use no-store and no shared user-data caches. No academic/auth secrets in browser storage except protected session cookies; no user-specific script resources. Clear private DOM/client state at session termination, including offline handling (GAP-ASVS-12). Avoid URL bearer secrets (GAP-ASVS-09); prevent cache-deception/fallback responses from masquerading as public static assets.

Owners: B07/#8; B17/#22; B18/#24; B05/#5; B09/#10. Evidence: E03, E04, E13, E24. Alternate isolated A/B browser sessions through SSR/API/cache paths; forged forwarding values and replayed jobs never broaden scope. Logout/expire offline and inspect DOM/history/storage/back navigation; request invented file-extension paths and inspect content/cache headers. Trace activation/reset redemptions through URL/referrer/access-log boundaries before closing the URL-token gap.

### S20 — Dependencies, secure build and remediation

Intended behavior: maintain SBOM including transitive libraries, trusted maintained registries, pinned images/builds, explicit risky native/parser components and dangerous sinks; prevent dependency confusion. Risk-based update/remediation deadlines (GAP-ASVS-13) govern releases, not scan color alone. Minimal reviewed CI/provider grants, secret scans, reproducible build/release and rollback accompany least-privilege runtime. Prefer bundled local client assets; any later remote assets reopen their L3 integrity disposition.

Owners: B03/#4; B22/#27; B25/#31; B27/#34. Evidence: E16, E21, E22. Review dependency provenance/SBOM against lock/build artifacts, simulate a vulnerable/out-of-policy component release, inspect CI grants and verify image/rollback integrity. Use unit/DB/browser/static/dependency/secret/container and authenticated dynamic checks with reviewed findings/retests, not a clean scanner as proof of complete ASVS assurance.

### S21 — Resource release, pools and availability

Intended behavior: document costly hashing/scanning/export/backup operations and each DB/file/thread/HTTP resource's concurrency/pool limit, release procedure, timeout, retry/backoff and exhaustion behavior. Bound synchronous work and asynchronous queues. Review native memory safety, safe integer ranges and resource cleanup; release buffers/handles on cancellation/failure. Isolate risky work and prevent unbounded retry, deadlock or starvation; no automatic success during outages.

Owners: B03/#4; B11/#13; B17/#22; B26/#32. Evidence: E09, E12, E20, E21. Run aborted/repeated uploads, queue redelivery, DB-pool exhaustion, scanner/HTTP stalls and worker shutdown/restart; measure file descriptors, memory, disk/queue growth and progress of competing users. Test actual native dependencies, not just TypeScript. Retain the single-host/no-HA limitation and report failed capacity targets honestly.

### S22 — Mandatory audit, structured logs and alerts

Intended behavior: inventory logs at every layer with event/field/format/storage/access/retention/destination policy. Use synchronized UTC/offset time, actor/action/target/outcome/correlation metadata and structured safe encoding; no passwords, session/bearer secrets, TOTP/recovery material, PDFs or unnecessary grades/bodies. Log all auth stages, authorization failures, required sensitive successes, bypass attempts and control failures. Mandatory audit/outbox participates in the sensitive transaction. Protected off-host digest/checkpoint export has a proposed five-minute interval and lag alerts, scoped credentials and independent retention. GAP-ASVS-14 preserves the explicit non-WORM/root-compromise limits.

Owners: B04/#4; B17/#22; B23/#28; B27/#34. Evidence: E06, E12, E18, E22. Inject log delimiters and secret-bearing inputs, force audit failure, then verify rollback, parsable correlated sanitized records, correct allow/deny events and actual alert delivery. Test forbidden role modification, off-host tampering detection, export outage/lag and retention expiry. No exactly-once external notification, privileged-attacker-proof audit or staffed 24/7 claim; schedules need separate authorization.

### S23 — Fail-closed errors and dependency failure

Intended behavior: generic client errors do not expose queries, stack, credentials or internal keys. Trusted logs retain sanitized correlation and control failures. Exceptions, validation, mandatory-audit errors, failed storage and unavailable/stale scanner never commit unauthorized state or release unscanned bytes. Use bounded retry/backpressure/degraded states, duplicate-safe job effects and last-resort exception handling with safe shutdown/recovery rather than continuing corrupt state.

Owners: B04/#4; B11/#13; B17/#22; B25/#31. Evidence: E09, E12, E18, E21. Induce DB/scanner/mail/TLS/audit/disk failures at real seams and inspect client response, transaction rollback, queue state, retry counts and sanitized logs. Restart workers/processes and verify no duplicate academic effects; error handlers cannot turn a failed transaction into reported success.

### S24 — Narrow reports and safe exports

Intended behavior: return only allowed response DTO fields, scoped identifiable reports and approved aggregates. List/count/pagination/export paths use the same Nest policy as detail/download. Where CSV or spreadsheet export is supported, implement RFC 4180 structural quoting plus formula-leading-character neutralization, including equals, plus, minus, at-sign, tab and NUL; ordinary CSV quoting alone is insufficient. This documentation CSV contains controlled inventory values, not a new application export endpoint.

Owners: B16/#21; B07/#8; B25/#31. Evidence: E08, E13. W06 tests unauthorized columns and filters/pages, same-offering wrong-student reports, revoked access and text cells with delimiters/newlines/formula prefixes. Verify intended reader/spreadsheet behavior without executing malicious formulas. Aggregate oversight is not automatically anonymous and never implies unrestricted academic records.

## GAP-ASVS — selected requirements needing further design

These are **open design/acceptance gaps**, not findings that implementation has failed a performed test. Selected rows remain planned. Each listed exact requirement needs a documented decision and requirement-specific evidence before it can pass. Other ordinary implementation work remains planned too. B00/#2 tracks these obligations; existing owning tickets below are proposed destinations, not silently amended scope or newly created issues. Any material scope, architecture, cost or operating-burden change requires approval; if a requirement cannot be met, record that limitation explicitly rather than falsely excluding it or claiming full L2.

| Gap | Exact selected requirements | Required decision / acceptance evidence | Intended ownership |
| --- | --- | --- | --- |
| GAP-ASVS-01 | v5.0.0-6.1.2; v5.0.0-6.2.1; v5.0.0-6.2.4; v5.0.0-6.2.9; v5.0.0-6.2.11 | Choose explicit password minimum (standard floor eight; fifteen recommended), upper bound allowing at least 64 characters, university/context word policy and versioned common-password coverage of at least 3000 policy-matching values. Existing local breached-password intent alone does not settle those details. | S08; B05/#5; E01/E24 |
| GAP-ASVS-02 | v5.0.0-6.5.2; v5.0.0-6.5.5 | Decide recovery-code entropy/algorithm (below 112 bits needs salted password hashing), exact expiry and TOTP clock acceptance. A thirty-second TOTP step plus accepting neighboring steps may exceed the standard's thirty-second maximum lifetime; a narrow window is not automatically equivalent. Record boundary tests and any unresolved deviation, not a silent weaker pass. | S10; B06/#6; E02/E17 |
| GAP-ASVS-03 | v5.0.0-7.1.2; v5.0.0-7.4.5; v5.0.0-7.5.2 | Specify concurrent-session limit/overflow behavior, session inventory and re-authenticated individual/all-session termination, plus scoped administrator per-user/global termination authority. Sign-out-everywhere alone does not implement all these powers; permission map must be reviewed before adding them. | S11; B06/#7; B07/#8; B09/#10; E03/E07/E24 |
| GAP-ASVS-04 | v5.0.0-7.5.1 | Decide full re-authentication immediately before sensitive identity/factor/recovery-attribute changes. The approved five-minute sensitive-action freshness window is not by itself evidence of full re-authentication for each such change. | S11/S13; B06/#7; B09/#10; E03/E07 |
| GAP-ASVS-05 | v5.0.0-12.3.1; v5.0.0-12.3.3; v5.0.0-12.3.4 | Enumerate edge–Next–Nest, API/worker–PostgreSQL/scanner/mail and management/monitoring links. Decide encrypted internal protocols and certificate/trust lifecycle; isolated plaintext Docker links do not satisfy these L2 requirements. Obtain approval before increasing infrastructure burden. | S15/S16; B19–B22/#24–#27; B02/#3; E15/E16 |
| GAP-ASVS-06 | v5.0.0-13.2.1 | Select suitable individual/short-lived/certificate backend authentication consistent with the full standard wording, including the restriction on unchanging credentials. Existing separate database-role passwords/least privilege do not by themselves demonstrate it. Reclassify v5.0.0-12.1.3 if mTLS is chosen; do not assume a service mesh is approved. | S16; B03–B04/#4; B20/#25; B22/#27; E12/E16/E17 |
| GAP-ASVS-07 | v5.0.0-11.1.1; v5.0.0-11.2.2; v5.0.0-11.4.4; v5.0.0-13.1.4; v5.0.0-13.3.4 | Complete key-management-standard policy, inventory, lifecycle/retirement/recovery, critical-secret rotation/expiry schedule and demonstrated algorithm/parameter migration/re-encryption. Inventory any password-derived backup keys and their KDF; if none exist, establish that from the chosen tooling before reclassifying that exact row. Versioned key fields and protected files alone do not establish agility or exercised rotation. | S14/S16; B02/#3; B20/#25; B24/#29/#30; E17/E19/E21 |
| GAP-ASVS-08 | v5.0.0-13.3.1 | Specify a concrete secrets-management solution supporting creation/storage/access/destruction and prove its lifecycle; no vault/HSM purchase or provisioning is approved here. Root-loaded files/environment are not automatically equivalent. L3 hardware backing is not selected. | S16; B02/#3; B20/#25; B22/#27; E16/E17 |
| GAP-ASVS-09 | v5.0.0-14.2.1 | Invitation/reset bearer links need an approved redemption transport that avoids secrets in HTTP URLs/query strings (for example a reviewed fragment-to-body design). Scrubbing logs/referrers after a token already traveled in a URL is not full satisfaction. Retain single-use/purpose/CSRF guarantees; no email-only privileged recovery. | S09/S19; B05/#5; B09/#10; B18/#24; E01/E03/E07/E13 |
| GAP-ASVS-10 | v5.0.0-3.4.1; v5.0.0-4.1.2 | Set HSTS at least one year plus includeSubDomains only after domain/subdomain readiness is reviewed; do not preload without authority. Separate permitted user-page HTTP redirects from non-redirecting HTTP API rejection. An undifferentiated edge redirect is not automatically compliant; loopback HTTP remains a disclosed fixture exception. | S05/S06; B21/#24; B22/#27; B02/#3; E03/E15 |
| GAP-ASVS-11 | v5.0.0-14.1.1; v5.0.0-14.1.2 | Finish per-data-class protection levels and obligations across DB/files/logs/exports/backups with actual operator/privacy/legal review and bilingual notices. Retention targets/synthetic data do not complete the classification or lawful-processing decision. | S18; B02/#3; B23/#23/#28; E17/E19/E23 |
| GAP-ASVS-12 | v5.0.0-14.3.1 | Specify clearing private client/DOM state on logout/expiry even offline, including back navigation and multi-tab state. HttpOnly/no-store alone is not evidence that previously rendered data has been cleared. | S19; B18/#24; E03/E13/E24 |
| GAP-ASVS-13 | v5.0.0-15.1.1; v5.0.0-15.2.1 | Agree risk-based dependency remediation/update deadlines and enforcement/retest procedure. The no-unresolved-critical/high release gate is necessary but does not define component-age/timeframe policy. | S20; B22/#27; B25/#31; E16/E21 |
| GAP-ASVS-14 | v5.0.0-16.4.2 | Define protected-log access/immutability threat boundary and demonstrate ordinary-role denial plus off-host integrity/lag detection. Explicitly assess the stronger wording against non-WORM storage and root/provider compromise; export loss window and privileged tampering remain limitations, not an invented privileged-attacker-proof pass. | S22; B04/#4; B23/#28; E12/E18/E22 |

## Maintenance and review exit

For every change, compare the exact 345 IDs/levels/sections to the pinned source, reject duplicates/missing/extra IDs, check the three decision/status pairings, resolve each selected Sxx heading and every E reference, and review rationales for new features or changed assumptions. Preserve the original standard reference when implementing a subset; do not renumber controls as if they were ASVS IDs. Control IDs S01–S24 are local to this catalog, distinct from source-catalog labels in other documents.

Closing mapping work does not close issue #2's other permission/story/risk obligations or any implementation ticket. Human review must disposition the GAP-ASVS items and link requirement-specific code/config/test artifacts before making assessment claims. Update this map and the upstream acceptance/permission documents together when an approved design changes; do not erase a gap by labeling an applicable selected requirement N/A. Keep production/legal/provider and independent-human gates visible through assessed handoff.
