# SRS v3 P3 extras: evidence

**Ticket:** GitHub #62 (parent #1). **PR:** #63. **Date:** 5 December 2026.
**Reviewer:** none independent; the agent built, tested and deployed everything
below. **Authorization:** on 5 December 2026 the owner authorized building the P3
features, including merge, push and deployment to the demo VPS, and took four
decisions: passkeys as an *alternative* second factor (TOTP stays), DPoP not built,
crypto-shredding of free text only, and an in-app rule engine plus a Loki/Grafana
log stack. Synthetic data only.

The requirement-by-requirement mapping is in
[srs-v3-traceability.md](srs-v3-traceability.md); P2 evidence is in
[srs-v3-evidence.md](srs-v3-evidence.md).

## What changed

| SRS feature | Control | Status |
| --- | --- | --- |
| M04-02 Signed transcripts | The PDF names a verification ID; its SHA-256 is signed with Ed25519 (new keyring purpose `signing`) and recorded in append-only `transcript_issue`. Public `/verify` hashes the file in the browser; `GET /api/transcripts/verification-keys` publishes the public keys | Done |
| M07-05 Crypto-shredding | New feedback and correction reasons are sealed under a random per-student data key (`aegis-rec:v2`), stored only wrapped by the `record` key. An approved erasure calls `subject_key_shred`; the text then reads as erased, while scores and the audit trail stay. Restore replays the destruction | Done (free text) |
| M01-07 WebAuthn/FIDO2 | Passkeys or security keys as an alternative second factor at sign-in and at the network step-up; `/passkeys` to register and revoke after a sign-in under 5 min. RP ID and origin are the deployment's own; user verification is required; challenges are single use; a non-advancing counter is refused; deleting the TOTP factor revokes every passkey | Done |
| M10-03 SIEM and alerting | Nine detection rules in the worker, deduplicated append-only `security_alert` rows, acknowledged on `/security`; audit rows and alerts forwarded to Loki; Alloy ships the edge access log; Grafana on the WireGuard address only, with a dashboard and two alert rules mailing the synthetic inbox | Done |
| M06-07 DPoP | Not applicable: there are no bearer tokens. Session device binding (M06-05) is the equivalent control | Justified |

## Automated verification

Run locally against disposable PostgreSQL 18 and ClamAV, then in GitHub Actions on
#63 (unit, integration, browser, scan and images all passed).

| Suite | Result |
| --- | --- |
| Unit | 462 passed |
| Integration (full run) | 401 passed; demo seed 8 passed |
| Browser (CI) | passed, including an anonymous `/verify` of a student's PDF and refusal of an edited copy |

New tests: `transcript-signature.spec` (unit); v2 envelopes and key wrapping in
`record-crypto.spec`; `passkeys.spec` (5 cases, driven by a software FIDO2
authenticator that produces real CBOR attestation and P-256 assertions, because
browsers refuse WebAuthn on the IP-literal test origin); `detection.spec` (5); the
erasure case in `privacy.spec` (key destroyed, text erased, key cannot be restored
or deleted); the acknowledgement case in `publications.spec`.

CI's integration job failed twice on TOTP-step timing in tests this PR does not
touch (`mfa.spec` enrollment, then the demo seed's previous-step code) and passed
on the third run. The same suites passed locally on the same commit.

## Deployment (5 December 2026, revision `58bb06867e2f`)

1. Shipped and built `58bb06867e2f` (`git archive` of `master` after #63).
2. **Pre-migration backup:** `backup ok`, restic snapshot `7d6d43d6…`, consistency
   point `2026-12-05T10:49:36Z`, 47 files.
3. `aegis keyring-add signing` appended an independent Ed25519 seed; the file stays
   `0600`, owned by the runtime identity.
4. `aegis observability-init` created the Loki, Grafana and edge-log directories on
   the encrypted volume and generated `GRAFANA_ADMIN_PASSWORD`.
5. `aegis activate 58bb06867e2f`: ten services healthy, no restarts. Migrations
   applied: `202612060001_transcript_signature`, `202612060002_subject_key`,
   `202612060003_security_alert`, `202612060004_webauthn`.
6. Grafana listens on `10.77.0.1:3000` only (the public IP does not answer). Through
   `ssh -L 3000:10.77.0.1:3000 contabo` its login page returns 200.
7. Host memory after activation: 8.6 GB available of 12 GB.

### SIEM drill

From the VPS, 20 sign-ins for a non-existent synthetic address
(`siem-drill@example.invalid`) were all refused. Within two minutes the worker
raised `auth.throttle-engaged` (medium) and `auth.failure-burst` (high, 21 events),
both reached Loki, and at 10:57:40 UTC Grafana mailed `[FIRING:1] High-severity
detection raised by Aegis` to `security-officer@aegis.invalid` in Mailpit.
The detection arrived one run after the last refusal. Throttled requests are held
for a few seconds, so the burst was still being written when the previous run
looked (`.local/srs-v3/siem-drill.txt`).

### Role walkthrough

`scripts/smoke-roles.mjs` ran from the VPS in the release's tools image against the
public URL (the laptop path was again dropping packets). **All checks matched**
(`.local/srs-v3/smoke-roles-p3.md`), including the new ones: a student lists their
passkeys; their signed transcript PDF verifies for an anonymous client; one changed
byte makes it fail; the bootstrap security authority's dashboard carries the
detections section.

## Not claimed and open

- **Recovery bundle.** The owner must regenerate it (`aegis backup bundle`, needs
  the passphrase) so it carries both the `record` key (#60) and the new `signing`
  key. Until then a clean-host restore from the old bundle could not verify new
  transcripts or read text sealed after 4 December.
- **Crypto-shredding and backups.** Backups taken before an erasure still hold the
  wrapped key until they age out. A restore replays the audited destruction;
  shredding does not reach a backup nobody restores.
- **Passkeys in a real browser** are verified on the live HTTPS origin only by
  hand. Automated tests use the software authenticator, for the origin reason above.
- **The rules see only what the application audits.** Failed passwords for unknown
  accounts carry no actor and no address, so they are detected by volume. Per-source
  patterns are left to the edge log in Loki.
- **Single-host SIEM.** Loki and Grafana share the demo host. If the host is lost,
  so is the 30-day log store. The authoritative audit trail is still exported off
  host (#28).
- **DPoP** is not built, by decision.
