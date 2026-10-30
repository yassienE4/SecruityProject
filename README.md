# Aegis LMS — security coursework design

**Status: local synthetic-data implementation authorized by Q62, 19 October 2026. A partial application foundation is implemented; submission, production security and deployment gates remain open. Nothing has been deployed.**

This repository contains the proposed design and initial local foundation for KH6000CMD-Security coursework. It is not yet a functional LMS or a submission-ready compliance statement.

## Review documents

- [Milestone-one proposal](docs/proposal.md): scope, architecture, stack, roles, security controls, operations, compliance boundaries, and milestones.
- [Database design](docs/data-model.md): proposed tables, relationships, constraints, and transaction boundaries; not executable migrations.
- [University position map](docs/position-map.md): finite fictional-university position inventory and explicit role/no-extra-access mappings.
- [Security verification and risk register](docs/security-verification.md): threats, initial risk scores, evidence requirements, and acceptance gates.
- [Implementation backlog](docs/implementation-plan.md): dependency-ordered work packages, acceptance criteria, evidence mapping and release gates; local execution authorized by Q62.
- [Implementation specification](docs/specs/aegis-lms.md): consolidated user stories, implementation/testing decisions, exclusions and gates; published as GitHub issue #1. GitHub Issues is the authoritative tracker; downstream Linear synchronization is not independently verified.
- [Local foundation](docs/local-foundation.md): setup, implemented boundaries, checks and remaining compatibility gaps.
- [Encrypted-runtime evidence](docs/security/encrypted-runtime-evidence.md): issue #25's fail-closed storage guard, versioned runtime key registry, encrypted Compose overlay and disposable-Linux LUKS2 rehearsal, with the host/human gates it does not close.
- [Scoped permission evidence](docs/security/permission-evidence.md): issue #8's persisted synthetic policy, immediate revocation, linked-person conflicts and workflow checks.
- [Privilege governance](docs/security/privilege-governance.md): issue #9's one-time signed synthetic bootstrap, independent request/review flows and real-operation hold.
- [Decision and open-item register](docs/decisions.md): agreed commitments, approved baseline defaults, remaining blockers, and Q1–Q62 traceability.
- [Research sources](docs/sources.md): primary documentation, verification limits, and dated hosting observations.

Start with the open-item register before freezing the assessed proposal. Author/operator details, provider quotes, data-at-rest custody, overseas processing, the reviewed Arabic-and-English privacy notice, independent human approval arrangements, and the exact applicable ASVS requirements need resolution. This is solo coursework: separate synthetic actors demonstrate approval workflows but do not establish real independent oversight.

Q62 authorizes local compatibility checks, scaffolding, implementation and tests with synthetic data only. Purchases, provider provisioning, publication, real-user access and recurring agent runs remain separately gated. No nightly task has been scheduled.

## Run locally

Use Node `24.22.x`, pnpm `10.34.x` and running Docker Desktop. The current machine's global Node is older; commands can instead be wrapped with `npx --yes --package=node@24.22.0 --package=pnpm@10.34.7 -c '<command>'` without changing global tools.

```sh
pnpm install --frozen-lockfile
pnpm local:setup
pnpm local:up
pnpm db:generate
pnpm db:migrate
pnpm db:seed
pnpm dev
```

For local synthetic invitations, open `/invitations` and use the owner-readable capability saved by `db:seed` in `.local/operator-credential`. It authorizes only synthetic invitations, not learning or general administration. Mailpit at `http://127.0.0.1:8025` captures activation links. Open a link in a separate browser to choose a password; success creates only a restricted, ten-minute MFA-enrollment session. Follow **Continue to MFA enrollment**, choose **Set up authenticator**, and enter the manual secret into a TOTP authenticator on a clock-synchronized device. Verify its six-digit code, then save the ten recovery codes privately: they are shown only once. Later visits use `/sign-in`, password, and TOTP or one unused recovery code. Seed reruns rotate the invitation capability and invalidate older invitation-operator sessions. Do not share the capability or use real addresses; only `@example.invalid` recipients are accepted.

MFA guards ordinary Nest controllers by default. `/api/learning` is only an authenticated boundary check, not an implemented academic resource. PostgreSQL sessions enforce separate thirty-minute idle, twelve-hour absolute and five-minute sensitive-action freshness limits. The MFA screen reports server deadlines and expiry; its background polling never renews activity. When freshness expires, complete a new password/MFA sign-in. Session identifiers and CSRF tokens rotate at authentication transitions, and logout clears the cookie and durably revokes its grant. See [session implementation and evidence](docs/security/session-evidence.md) for the constrained Next proxy, migration invalidation, HTTPS configuration and remaining gates. See [MFA implementation and evidence](docs/security/mfa-evidence.md) for replay, recovery, audit, clock and key-custody limitations. Never delete or replace the TOTP key material on an enrolled local database — neither `TOTP_KEY` nor the corresponding `totp` version in `AEGIS_KEYRING_FILE`: version-1 seeds cannot be decrypted without it. Rotation is additive (a new higher version alongside the old), and off-host recovery is a documented procedure, not an automated control.

Run `pnpm local:setup` again on existing local setups to add the separate mail-encryption key, then apply migrations. Keep `MAIL_KEY` outside Git; drain/expire transient mail before rotation. See [invitation evidence](docs/security/invitation-evidence.md) and the [candidate password policy and corpus provenance](docs/security/invitation-password-policy.md), whose institutional approval remains open. Integration/browser tests use disposable PostgreSQL and Mailpit instances on ports 55433/58025 and remove both afterward. The test seed overwrites `.local/operator-credential`; reseed the development database before returning to its UI.

Open `http://127.0.0.1:3000`. The page verifies an anonymous session/CSRF request, not login. Local mail capture is at `http://127.0.0.1:8025`; no real mail provider is configured. `pnpm local:down` stops local services without deleting the database volume. See the local-foundation guide before running tests or changing credentials.

Run `pnpm test:integration` and then `pnpm test:e2e` for isolated PostgreSQL and browser checks. Each command creates, migrates, seeds and removes its own disposable database; neither uses the normal development database. Browser checks need Chromium installed through `pnpm exec playwright install chromium`. Existing database volumes created before the separate bootstrap role are not automatically upgraded; follow the [local-foundation guidance](docs/local-foundation.md) rather than treating them as least-privilege evidence.

Run `pnpm test:web` for focused proxy/header/body-limit regressions; these synthetic adapter tests complement, not replace, the real browser/database journeys. Session migration `202610220003_sessions` revokes existing authenticated grants instead of silently extending old sessions; sign in again after migration.

The API and worker refuse to start unless the application-data mount is provably the intended encrypted volume. `AEGIS_STORAGE_GUARD=verify` is the default and requires `AEGIS_DATA_ROOT` to be a real LUKS2 `dm-crypt` mount; the guard never creates a fallback directory. `pnpm local:setup` writes the explicitly labelled `local-plaintext-exception` for this macOS development machine, which is why local readiness reports `storage: 'unverified-local'` rather than `'verified'`. Do not present a green local suite as storage-encryption evidence.

Runtime TOTP, session, mail, backup and audit-checkpoint keys load from an owner-readable `AEGIS_KEYRING_FILE` outside the repository and outside PostgreSQL, with a version and operator key ID per entry; older versions stay readable during rotation and `totp_factor.key_id` records which key sealed each seed. Without a keyring file the loader falls back to `TOTP_KEY`/`SESSION_SECRET`/`MAIL_KEY` from the ignored `.env`, labelled `environment` — that is a local convenience, not custody, and it cannot supply backup or audit material. See `infra/host/keyring/README.md` for the operator rotation and recovery-copy procedure.

`pnpm verify:encrypted-runtime` performs the disposable-Linux rehearsal: a per-run privileged container with a LUKS2 loopback file in its own tmpfs, a real PostgreSQL 18 data directory written through the shipped guard, exact refusals for locked/absent/plain-ext4/tmpfs/wrong-passphrase cases, a successful manual re-unlock, and full cleanup of the container and image. `pnpm verify:key-custody` exercises the synthetic rotation/restore fixture. Neither binds a host path or device, and neither is run against the normal development database. See [encrypted-runtime evidence](docs/security/encrypted-runtime-evidence.md) for exactly what is proven and what — host reboot, systemd mount ordering, host-root resistance, real independent custody, off-host restore — remains an open gate.

`/permissions` is an MFA-protected synthetic authorization demonstration, not a gradebook. With the ordinary seed it has no grants or resources and shows no authorized rows. The disposable tests create exact grants, scopes and relationships through the migration identity; there is no user-facing grant/bootstrap bypass. `/privileges` provides immutable role/scope requests and independent approval/denial through Nest. Its initial designated authority comes only from the documented one-time signed local bootstrap, never the invitation capability. Real independent operation remains held; see [privilege governance](docs/security/privilege-governance.md). Never seed real student data into these probe tables.

`/catalog` adds the first academic administration slice: the university/faculty/department hierarchy, catalog courses, academic terms and term-specific offerings, all administered through Nest. Offerings follow an enforced `DRAFT → OPEN → CLOSED → ARCHIVED` lifecycle with archived rows read-only, terms store UTC instants plus an immutable IANA zone for rendering, and every mutation requires a session-bound CSRF token, strict validated input and an atomic audit row. Authorization is an exact scope check, never inherited from the hierarchy: a move that would silently widen a grant is refused, and the Next page keeps no authority of its own. This is catalog identity only — no enrollment, teaching assignment or reporting. See [organization, catalog and offering evidence](docs/security/organization-catalog-evidence.md).

`/private-files` accepts one PDF of at most 20 MiB and moves it through a visible `PENDING → CLEAN | REJECTED | ERROR` scan lifecycle. The backend stores bytes under a random exclusive private name, records a receipt only after the complete bounded upload is fsynced and re-hashed, and runs a real isolated ClamAV daemon over exactly the stored digest. A missing, timing-out, unparseable or signature-stale scanner leaves the file in `ERROR` and not downloadable; duplicate jobs, crashes and restarts can never mark unscanned bytes clean. Only a clean receipt you may currently read is downloadable, as an `attachment` with `nosniff`; nothing is executed, converted or extracted. Downloads and status reads re-check live session, grant, scope and enrolment, so a guessed identifier or storage key authorizes nothing. This slice owns intake and scanning only: assignments, deadlines and teaching materials arrive in later tickets. See [private-file evidence](docs/security/private-files-evidence.md).
