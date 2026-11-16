# Critical evaluation sources (APA 7)

Sources for [`critical-evaluation.md`](critical-evaluation.md) and its three parts, keyed `E01` to `E31` so the text can cite them as `[E01]`. This record exists so the report author can paste the reference list straight into the report's APA 7th edition bibliography. It is separate from `docs/sources.md` (keys `S01`-`S20`, the proposal's research) and [`scenario-sources.md`](scenario-sources.md) (keys `C01`-`C02`, the regulations), which are not reused here.

**Retrieved:** 16 November 2026, from the primary publisher's page named in each entry (OWASP, NIST, IETF, W3C, ISO, SEI, Caddy, restic, cryptsetup and the tool vendors' own documentation). Statements in the evaluation that rest on an external source were checked against the page named here, not recalled from memory. Where a page could not be read in full, the entry says so under "Retrieval note", and the evaluation does not rely on the unread part.

**What this record does not do.** It does not check the reference text mechanically. `pnpm check:critical-evaluation` checks only that every `[Enn]` key cited in the evaluation has a heading below. The author should open each address once before submission, confirm the version and date the entry names, and add page or section numbers to in-text citations as the report's style requires. Cheat-sheet and documentation pages change without a version number, so a later retrieval may read differently.

## E01

OWASP Foundation. (n.d.). _Password storage cheat sheet_. OWASP Cheat Sheet Series. https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html

**Relied on:** preference order (Argon2id first, scrypt when it is unavailable, bcrypt for legacy systems, PBKDF2 where FIPS-140 is required); the Argon2id minimum (19 MiB, 2 iterations, 1 degree of parallelism) and its equal-strength alternatives; scrypt, bcrypt (work factor 10 or more; 72-byte limit) and PBKDF2 (600,000 iterations with HMAC-SHA-256) parameters; the pepper discussion.

## E02

Biryukov, A., Dinu, D., Khovratovich, D., & Josefsson, S. (2021). _Argon2 memory-hard function for password hashing and proof-of-work applications_ (RFC 9106). Internet Engineering Task Force. https://www.rfc-editor.org/info/rfc9106

**Relied on:** Section 4 first and second recommended parameter sets; Argon2id as the primary variant (Section 1). The RFC's status is Informational (an IRTF product), which the evaluation states.

## E03

Temoshok, D., Fenton, J., Choong, Y.-Y., Lefkovitz, N., Regenscheid, A., Galluzzo, R., & Richer, J. (2025). _Digital identity guidelines: Authentication and authenticator management_ (NIST Special Publication 800-63B-4). National Institute of Standards and Technology. https://doi.org/10.6028/NIST.SP.800-63b-4

**Relied on:** authenticator types and assurance levels (Sections 2 and 3); phishing resistance (3.2.5); restricted PSTN delivery (3.1.3.3); email prohibited for out-of-band authentication (3.1.3.2); memorized-secret length, composition and blocklist rules (3.1.1.2); look-up secrets (3.1.2); OTP single use and rate limiting (3.1.4-3.1.5); approval-only push requests (the out-of-band section); account recovery (4.2); session management (5).

**Retrieval note.** The HTML edition at https://pages.nist.gov/800-63-4/sp800-63b.html is 289,336 characters. The first 200,000 characters were read; the last 89,336 (the end of Section 5 onward, including the appendices) were not, so no claim here rests on the appendix on syncable authenticators. Section numbers above follow the edition read; the author should confirm each against the final PDF.

## E04

M'Raihi, D., Machani, S., Pei, M., & Rydell, J. (2011). _TOTP: Time-based one-time password algorithm_ (RFC 6238). Internet Engineering Task Force. https://www.rfc-editor.org/info/rfc6238

**Relied on:** Section 1.2 (HMAC-SHA-256 and HMAC-SHA-512 permitted besides HMAC-SHA-1); Section 5.2 (30-second step; at most one step of network delay; a second use of an OTP must not be accepted); Section 5.1 (shared-key storage); Section 6 (drift and resynchronization). Status: Informational.

## E05

OWASP Foundation. (n.d.). _Multifactor authentication cheat sheet_. OWASP Cheat Sheet Series. https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html

**Relied on:** the page's statements on SMS and voice codes, email codes, push fatigue and number matching, TOTP window and replay, FIDO2/WebAuthn phishing resistance, recovery codes and fallback mechanisms. The page gives no explicit ranking of factors; the evaluation says so.

## E06

OWASP Foundation. (n.d.). _Session management cheat sheet_. OWASP Cheat Sheet Series. https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html

**Relied on:** at least 64 bits of session-identifier entropy; opaque identifiers with meaning held server-side; Secure, HttpOnly, SameSite and `__Host-` cookie attributes; renewal after a privilege change; idle and absolute timeouts enforced server-side; the warning against keeping authentication tokens, session identifiers or JWTs in `localStorage` or `sessionStorage`.

## E07

OWASP Foundation. (n.d.). _JSON web token cheat sheet_. OWASP Cheat Sheet Series. https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_Cheat_Sheet.html

**Relied on:** the revocation discussion (a deny list makes sessions no longer fully stateless; short lifetimes and sender-constrained tokens as alternatives).

**Retrieval note.** This page was reached through a search result summary. It was not fetched and read in full, so the evaluation cites it only for the revocation point.

## E08

Sheffer, Y., Hardt, D., & Jones, M. B. (2020). _JSON web token best current practices_ (RFC 8725; BCP 225). Internet Engineering Task Force. https://www.rfc-editor.org/info/rfc8725

**Relied on:** the existence of the best-current-practice requirements on algorithm verification (Section 3.1), the `none` algorithm (3.2), issuer and audience validation (3.8, 3.9). The text read contained no statement on token lifetime, so none is attributed to it.

## E09

OWASP Foundation. (n.d.). _Forgot password cheat sheet_. OWASP Cheat Sheet Series. https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html

**Relied on:** reset tokens generated by a secure random generator, single use, expiring, stored securely; consistent responses for existing and non-existing accounts; rate limiting; no password in the notification email. The page does not itself say "store the token hashed"; it refers to the password-storage cheat sheet, and the evaluation says so.

## E10

Temoshok, D., Richer, J., Choong, Y.-Y., Fenton, J., Lefkovitz, N., Regenscheid, A., & Galluzzo, R. (2025). _Digital identity guidelines: Federation and assertions_ (NIST Special Publication 800-63C-4). National Institute of Standards and Technology. https://doi.org/10.6028/NIST.SP.800-63c-4

**Relied on:** the definitions of federation, identity provider and relying party; the relying party's dependence on the identity provider (Section 2.1); federation assurance levels 1 to 3 (Sections 2.2-2.4). **Retrieval note.** Only the first 100,000 of 355,409 characters of the HTML edition were read.

## E11

Cappalli, T., Kumar, A., Lundberg, E., Miller, M., Pascoe, & Satragno, N. (Eds.). (2026). _Web authentication: An API for accessing public key credentials - Level 3_ (W3C Recommendation). World Wide Web Consortium. https://www.w3.org/TR/webauthn-3/

**Relied on:** the abstract and Section 1 (scoped, public-key credentials; credentials accessible only to the origins of their Relying Party); Section 4 terminology for multi-device (backup-eligible) credentials. **Retrieval note.** The page read reports W3C Recommendation status and a date of 25 August 2026, which is after the 2026 proposal and close to the brief; the author should confirm the status and date on the W3C page. Only the first 100,000 of 502,432 characters were read, so Sections 6.1.3 and 6.5 were not read and are not relied on. The page's editor list gives a single name, Pascoe; check the byline format on the W3C page.

## E12

Express.js contributors. (n.d.). _express-session_ [Source code repository and README]. GitHub. https://github.com/expressjs/session

**Relied on:** the default session-identifier generator (the `uid-safe` library); the secret option accepting an array for rotation; the `rolling`, `resave` and `saveUninitialized` options; the MemoryStore production warning. The README does not state the identifier's entropy in bits, and the evaluation does not state one.

## E13

Caddy contributors. (n.d.). _tls (Caddyfile directive)_. Caddy Documentation. https://caddyserver.com/docs/caddyfile/directives/tls

**Relied on:** the default minimum (TLS 1.2) and maximum (TLS 1.3) protocol versions; the statement that Caddy's default TLS settings are secure and should rarely be changed; the `internal` issuer and local certificate authority behaviour. The page names no single default cipher list.

## E14

Sheffer, Y., Saint-Andre, P., & Fossati, T. (2022). _Recommendations for secure use of Transport Layer Security (TLS) and Datagram Transport Layer Security (DTLS)_ (RFC 9325; BCP 195). Internet Engineering Task Force. https://www.rfc-editor.org/info/rfc9325

**Relied on:** Section 3.1.1 (TLS 1.0 and 1.1 must not be negotiated; TLS 1.2 must be supported; TLS 1.3 should be supported and preferred); Section 4.1-4.2 (forward secrecy; recommended TLS 1.2 AEAD suites); Section 3.2 (HSTS). **Retrieval note.** The final 7,988 characters were not read. The page records that later RFCs update this one; the author should check whether those updates change a section cited here.

## E15

Dworkin, M. (2007). _Recommendation for block cipher modes of operation: Galois/Counter Mode (GCM) and GMAC_ (NIST Special Publication 800-38D). National Institute of Standards and Technology. https://nvlpubs.nist.gov/nistpubs/legacy/sp/nistspecialpublication800-38d.pdf

**Relied on:** Section 5.2.1.1 (a 96-bit IV length is recommended); Section 8.3 (the total number of invocations of the authenticated encryption function must not exceed 2^32 under one key, unless the implementation uses only 96-bit IVs from the deterministic construction). **Retrieval note.** The PDF could not be read by the page-reading tool. The text was extracted from the PDF's compressed streams and the quoted passages were read there. A search result lists a draft Revision 1 of this publication; the author should check whether a final revision has replaced the 2007 edition.

## E16

Nir, Y., & Langley, A. (2018). _ChaCha20 and Poly1305 for IETF protocols_ (RFC 8439). Internet Engineering Task Force. https://www.rfc-editor.org/info/rfc8439

**Relied on:** Section 2.8 (256-bit key, 96-bit nonce, 128-bit tag); Section 1 (the performance statement: considerably faster than AES in software-only implementations); Section 4 (nonce uniqueness). Status: Informational. **Retrieval note.** The last 1,247 characters were not read.

## E17

OWASP Foundation. (n.d.). _Cryptographic storage cheat sheet_. OWASP Cheat Sheet Series. https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html

**Relied on:** authenticated modes (GCM and CCM named as a first preference); the data encryption key and key encryption key roles, and storing the key encryption key apart from the data encryption key; key rotation triggers and usage limits; storing keys apart from encrypted data; keys not hard-coded. The page does not mention ChaCha20-Poly1305 or associated-data binding, and the evaluation does not attribute either to it.

## E18

Amazon Web Services. (n.d.). _AWS Key Management Service cryptographic details: Basic concepts_. AWS Documentation. https://docs.aws.amazon.com/kms/latest/cryptographic-details/basic-concepts.html

**Relied on:** the definitions of KMS key, data key (generated on HSMs and protected by a KMS key) and encryption context (incorporated into the associated data of the authenticated encryption). Cited only as one vendor's description of an envelope design. No cloud key service is contracted or priced in this work.

## E19

cryptsetup contributors. (n.d.). _cryptsetup(8)_ [Manual page]. https://man7.org/linux/man-pages/man8/cryptsetup.8.html

**Relied on:** LUKS2 as the default format; LUKS2 support for memory-hard Argon2 key derivation with a benchmark-chosen cost; "Support for authenticated modes is experimental, and only some modes are available now"; the warning that a damaged LUKS header loses all data without a header backup. The page did not state the default cipher or key size, and the evaluation cites the FAQ ([E20]) for the cipher.

**Retrieval note.** This is a rendering of the upstream manual page on man7.org, not the project's own site. The author should cite the project's documentation or the version-specific manual page that matches the cryptsetup version the demo environment installs.

## E20

cryptsetup contributors. (n.d.). _Frequently asked questions_. cryptsetup Wiki. https://gitlab.com/cryptsetup/cryptsetup/-/wikis/FrequentlyAskedQuestions

**Relied on:** the warning that keys may stay in the kernel while the device is mapped (Section 1.4); the default cipher aes-xts-plain64 for LUKS from cryptsetup 1.6.0 (Section 5.16); header backup advice and the statement that a damaged key slot cannot be recovered except from a header backup (Sections 4.2, 6.1, 6.2); that a header backup still grants access (Section 5.4). **Retrieval note.** Read through the wiki's Markdown rendering; the last 42,358 of 142,358 characters were not read. The FAQ says nothing explicit about integrity protection, so the evaluation draws that point from [E19].

## E21

restic contributors. (n.d.). _References: Design - cryptography_. restic Documentation (stable). https://restic.readthedocs.io/en/stable/100_references.html

**Relied on:** AES-256 in counter mode with a Poly1305-AES message authentication code; the scrypt key derivation from the repository password; key files and several passwords per repository; the threat-model statements about what a reader of the storage location can learn or attempt. The page's statement that a chunk-size weakness was mitigated in restic 0.18.0 is relayed as the page's claim, with no version check made here.

## E22

Joint Task Force Transformation Initiative. (2012). _Guide for conducting risk assessments_ (NIST Special Publication 800-30 Rev. 1). National Institute of Standards and Technology. https://doi.org/10.6028/NIST.SP.800-30r1

**Relied on:** Section 2.3.2 "Assessment approaches" (quantitative, qualitative and semi-quantitative, with the strengths and limits each carries); the statement that the guide does not specify algorithms for combining semi-quantitative values (the discussion of assessment scales in the risk-assessment process chapter). **Retrieval note.** The PDF was read by extracting its text; a section number outside 2.3.2 should be confirmed by the author.

## E23

Joint Task Force Transformation Initiative. (2011). _Managing information security risk: Organization, mission, and information system view_ (NIST Special Publication 800-39). National Institute of Standards and Technology. https://doi.org/10.6028/NIST.SP.800-39

**Relied on:** only as the method the risk assessment already cites (`docs/coursework/risk-assessment.md`). It was not re-read for this evaluation, and the evaluation makes no new claim about its content beyond that document's description.

## E24

International Organization for Standardization & International Electrotechnical Commission. (2022). _Information security, cybersecurity and privacy protection - Guidance on managing information security risks_ (ISO/IEC 27005:2022). https://www.iso.org/standard/80585.html

**Relied on:** only the catalogue entry as relayed by a search result: fourth edition of October 2022, replacing the 2018 edition, guidance rather than requirements, supporting an information security management system under ISO/IEC 27001, adapting ISO 31000 principles. **Retrieval note.** The ISO page returned HTTP 403 to the page-reading tool, and the standard's text is sold, not free. **The standard itself was not read.** Every statement about ISO/IEC 27005 in the evaluation is limited to the catalogue description, and the author must read the standard or a licensed summary before claiming any further difference from NIST.

## E25

Caralli, R. A., Stevens, J. F., Young, L. R., & Wilson, W. R. (2007). _Introducing OCTAVE Allegro: Improving the information security risk assessment process_ (Technical Report CMU/SEI-2007-TR-012). Software Engineering Institute, Carnegie Mellon University. https://www.sei.cmu.edu/library/introducing-octave-allegro-improving-the-information-security-risk-assessment-process/

**Relied on:** the library page's description (streamlined for organizations with limited resources; considers people, technology and facilities in relation to information and the business processes they support). **Retrieval note.** Only the library abstract page was read. The report itself (its steps, worksheets and the information-asset focus the evaluation's table mentions) was not read, so the evaluation marks any point beyond the abstract as an inference.

## E26

Scarfone, K., Souppaya, M., Cody, A., & Orebaugh, A. (2008). _Technical guide to information security testing and assessment_ (NIST Special Publication 800-115). National Institute of Standards and Technology. https://csrc.nist.gov/pubs/sp/800/115/final

**Relied on:** the abstract (plan and conduct technical tests and examinations, analyze findings, develop mitigation strategies; techniques, benefits and limitations). **Retrieval note.** Only the catalogue abstract was read. The guide's own technique taxonomy was not, so none is attributed to it.

## E27

OWASP Foundation. (n.d.). _Web security testing guide, version 4.2_. https://wstg.owasp.org/v4.2/

**Relied on:** the introduction's statements that there is no silver bullet, that automated black-box scanning cannot be completely effective, that a penetration test identifies only a small representative sample of risks, and that source code review suits concurrency, business-logic and access-control problems; the framework page's statement that penetration testing is generally inefficient at finding bugs and that static code review returns more than other methods. **Retrieval note.** Page contents were relayed through the reading tool in excerpts. Version 4.2 is the version the site serves; check whether a later stable edition exists.

## E28

ZAP contributors. (n.d.). _ZAP baseline scan_. ZAP Documentation. https://www.zaproxy.org/docs/docker/baseline-scan/

**Relied on:** the baseline scan spiders for one minute by default, waits for passive scanning, performs no actual attacks, runs for a few minutes at most and is intended for continuous integration. "Passive only" is the evaluation's reading of those statements, not the page's wording.

## E29

Semgrep, Inc. (n.d.). _Semgrep documentation: Introduction_. https://docs.semgrep.dev/introduction

**Relied on:** Semgrep describes itself as static application security testing that identifies vulnerabilities in source code without executing it; the Community Edition has a scanning engine, community rules and editor plug-ins; cross-file and taint analysis appear under the platform's features. The page does not say whether the Community Edition lacks cross-file analysis, and the evaluation leaves that open.

## E30

Aqua Security. (n.d.). _Trivy documentation_. https://trivy.dev/latest/docs/

**Relied on:** the target and scanner names listed in the documentation navigation (container image, filesystem, code repository and others; vulnerability, misconfiguration, secret, license and cryptographic-asset scanners). The page describes none of them in detail. **Retrieval note.** Check the current publisher and project name on the site before citing.

## E31

Gitleaks contributors. (n.d.). _Gitleaks_ [Source code repository and README]. GitHub. https://github.com/gitleaks/gitleaks

**Relied on:** detection of secrets in git repositories, files and standard input; regular-expression rules with an optional entropy threshold; baseline files that suppress known findings; history scanning through `git log -p`. The README states that the tool is feature complete and receives only security patches.

## Sources deliberately not recorded

- **Anything about FAIR, annualised loss expectancy or other quantitative risk methods.** No source on them was read. The evaluation argues against quantification on the evidence the register lacks and on [E22]'s general discussion, and it does not describe any named quantitative method.
- **Anything on bcrypt or PBKDF2 cost beyond [E01].** No benchmark of either exists in this repository, and no vendor source on their memory use was read.
- **Borg, age and other backup tools.** Only restic ([E21]) was researched, because it is the proposal's choice.
- **CISA guidance on phishing-resistant MFA.** The PDF could not be read by the page-reading tool, so it is not cited. The phishing-resistance points rest on [E03], [E05] and [E11].
- **Provider prices and region terms.** No price is stated in the evaluation, and no provider has been contracted. See [`scenario-baseline.md`](scenario-baseline.md), assumption A08.
