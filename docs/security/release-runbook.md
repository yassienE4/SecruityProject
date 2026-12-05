# Demo environment runbook (#26, #27)

One Contabo VPS, Ubuntu 24.04, `https://aegis.194-163-179-150.sslip.io`. Synthetic
accounts only. The owner also uses this host for personal work, so every change is
additive and Aegis runs isolated in its own Compose project.

## Operator commands

Run from the owner's Mac; `contabo` is the SSH alias.

| Task | Command |
| --- | --- |
| Unlock after a reboot | `ssh -t contabo sudo aegis unlock` then `ssh contabo sudo aegis start` |
| Stop and lock the data volume | `ssh contabo sudo aegis lock` |
| Deploy through CI | `git tag demo-<n> <commit> && git push origin demo-<n>` |
| Ship and build by hand | `infra/release/deploy.sh contabo [commit]` |
| Activate a shipped revision | `ssh contabo sudo aegis activate <revision>` |
| Roll back to the previous images | `ssh contabo sudo aegis rollback` |
| Status and logs | `ssh contabo sudo aegis compose ps` / `... logs` |
| Backup now / backup health | `ssh contabo sudo aegis backup run` / `... backup status` |
| List or restore snapshots | `ssh contabo sudo aegis backup restic snapshots` / `... restic restore` |
| Restore on a clean host | `sudo aegis restore` (steps in the section below) |
| Audit export now / lag / verify | `ssh contabo sudo aegis audit-export run` / `... status` / `... verify` |
| Host checks now | `ssh contabo sudo aegis monitor` |
| Prepare the SIEM stack once (SRS M10-03) | `ssh contabo sudo aegis observability-init` |
| Open the SIEM console | `ssh -L 3000:10.77.0.1:3000 contabo`, then <http://127.0.0.1:3000> as `aegis-soc` (password: `GRAFANA_ADMIN_PASSWORD` in `/srv/aegis-data/secrets/release.env`) |
| Add a key purpose to an old keyring | `ssh contabo sudo aegis keyring-add record` or `... keyring-add signing` |

Activation is the manual release approval. Migrations only move forward, so a
rollback target must be compatible with the current schema.

## Secrets

Database passwords, the edge token, the keyring and demo credentials exist only on
the LUKS2 volume (`/srv/aegis-data/secrets`, `/srv/aegis-data/demo`). The agent
generated the LUKS passphrase, on the owner's instruction, into an owner-only file
on the owner's Mac. The owner moves it to a password manager and deletes the file.
There is no second custodian.

## Backups (#29)

`infra/release/aegis-backup`, called as `aegis backup`, sends encrypted restic
snapshots to Backblaze B2 (EU Central, bucket `backups-aegis`, prefix `aegis`). The
B2 application key is limited to that one bucket. The restic password and the B2
key are stored only on the encrypted volume (`secrets/restic.pass`,
`secrets/backup.env`, root 0600), so backups run only while the volume is unlocked.

A run is one consistent set. A single `REPEATABLE READ` transaction exports a
snapshot, and both `pg_dump --snapshot` and the accepted-file manifest (`CLEAN` and
not deleted) read that same snapshot. Each accepted file is hard-linked into staging
and checked against its recorded size and SHA-256. A missing or changed file fails
the whole run. Pending, rejected, deleted and orphan bytes are never included.
`meta.json` records the consistency point (`now()` of that transaction, so the RPO
is measured from the data rather than from when the job finished), the hashes, the
revision and the keyring IDs (not their material) needed to read the data.

After upload, the run reads the dump, manifest and meta back through restic and
compares their hashes. It then applies 30-day retention (`forget --keep-within 30d
--group-by host --prune`; the newest snapshot always stays) and runs `restic check`
on one seventh of the pack data, rotating by weekday, so a week reads everything.
Only then does it write `/var/lib/aegis/backup/last-success.json`. Any failure
writes `last-failure.json` with the failed step, exits non-zero and leaves the last
success unchanged. `aegis backup status` exits 1 when the last run failed or the
newest verified consistency point is older than 26 hours.

The owner approved a daily run on 27 November 2026: `infra/host/aegis-backup.timer`
runs at 03:00 UTC with up to 10 minutes of random delay, and `Persistent=true`
catches up after downtime. Install it on the host:

```sh
sudo install -m 0644 /opt/aegis/releases/$(cat /opt/aegis/current)/infra/host/aegis-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now aegis-backup.timer
```

**Recovery copy.** The runtime keyring and the restic password are not stored in
the backups. `aegis backup bundle` writes both, and the repository URL, as a
GnuPG-encrypted file (AES-256, passphrase chosen by the owner).
`aegis backup verify-bundle <file>` decrypts it. It then checks that the keyring is
byte-identical to the live one and loads in the application's own loader, and that
the restic password opens the repository. The owner keeps the file outside the VPS
and the passphrase in a password manager. When a key rotates, make a new bundle.

**Rehearsal.** `infra/release/backup-rehearsal.sh` exercises the failure cases
against a scratch repository and a copy of the files. Results are in
[backup-evidence.md](backup-evidence.md).

## Clean-host restore and access reconciliation (#30)

A restored database is evidence of the past. Its password hashes, TOTP factors,
role assignments and queued jobs prove nothing about who may act now, so the
restore procedure never trusts them. `infra/release/aegis-restore` (run as
`aegis restore`) carries the steps; `apps/api/src/restore*.ts` and migration
`202612010001_restore_hold` carry the rules.

**Where it runs.** The brief's clean host is a local Linux VM, not the VPS. Install
the release as for the VPS (`deploy.sh`, then `aegis provision` and the manual
`aegis unlock`), but do not run `aegis init` first. `restore unseal` must install
the recovered keyring before `init`, which would otherwise invent a new one that
cannot read the data. The recovery bundle, its passphrase, the B2 key and a named
operator must be available at the declared start; the four-hour target is
conditional on them.

| Step | Command | What it does |
| --- | --- | --- |
| 1 | `AEGIS_RESTORE_OPERATOR='<name>' aegis restore declare` | Records the declared start (the RTO clock) |
| 2 | `aegis restore unseal <bundle>` (passphrase on stdin) | Installs the keyring and restic password; refuses over an existing keyring |
| 3 | `aegis init <hostname> <ipv4>` | Secrets and directories; keeps the recovered keyring |
| 4 | `aegis restore credentials` (key ID and key on stdin) | Opens the repository with the recovered password |
| 5 | `aegis restore fetch [snapshot]` | Restores into staging and verifies it (below) |
| 6 | `aegis restore load` | `pg_restore` into an empty database; accepted files into place |
| 7 | `aegis restore migrate` | Forward-only migrations; creates the hold functions |
| 8 | `aegis restore hold` | Ends every restored credential, token, factor, session and queued job |
| 9 | `aegis restore reconcile` | Verifies the off-host audit chain, replays post-backup revocations, seals the report |
| 10 | `aegis restore confirm <manifest> <sig> <key>` | Records the independent confirmation |
| 11 | `aegis restore serve` | Starts the service; asserts the held state and file consistency |
| 12 | `aegis restore report` | RPO and RTO from the recorded timeline |

**Verification before loading.** `fetch` refuses the whole set on the first finding:
a missing, resized, altered, non-regular or unlisted accepted file; a dump or
manifest whose hash differs from `meta.json`; a malformed manifest; a consistency
point in the future; or a keyring ID the snapshot needs that the recovered keyring
lacks. The consistency-point age is reported against the 24-hour RPO but does not
refuse the data: an old point is still the best data there is.

**The hold.** `restore_hold_system` is one SQL transition, run as the schema owner:

- every non-closed account gets a `restore_hold` row, loses its password hash and is
  moved to `RECOVERY_HOLD` (a suspended account stays suspended);
- every browser session, MFA challenge, recovery code and TOTP factor is ended;
- every unconsumed action token is consumed; queued deliveries are revoked and their
  ciphertext erased; undispatched delivery events are cancelled and queued delivery
  jobs removed;
- recovery requests open at the backup are expired;
- other pending approvals (privilege, amendment, privacy) keep their rows, but a
  database guard now refuses to approve any request recorded before the restore. They
  can still be rejected, which frees the one-live-request slot.

No person, account, grade, enrollment, publication or audit row is deleted. While a
hold is unreleased a database trigger refuses to make the account `ACTIVE`, whatever
the application does.

**Reconciliation.** The off-host audit chain (HMAC-checked with the recovered
`audit-checkpoint` key, and compared with every checkpoint the restored database
knew) is the independent record of what happened after the backup. Events whose id is
not in the restored audit table are replayed idempotently: `account.suspended`,
`account.closed` and `privacy.profile.closed` (closure through the shared
`retention_close_profile`), `enrollment.withdrawn` and `teaching.revoked`. The report
also counts what cannot be replayed (`unmapped`) and erasure completions whose subject
cannot be found (`unresolved`). Either makes the report unconfirmable. The retention
sweep then runs on the restored copy, so restored data does not outlive its period.

**Confirmation and release.** The report's digest is sealed in `restore_run`. A
confirmation is a manifest signed with a key the confirmer holds, verified against a
public key supplied out of band (never read from the restored database), naming the
restore and the digest, expiring within an hour, and naming a confirmer other than the
operator. A restore that is not synthetic cannot be confirmed by this software: no
real independent authority is established, so real accounts stay held. Confirmation
releases nothing. Each account then passes the ordinary recovery path (known-person
verification, independent approval for a privileged account, a fresh password and a
fresh second factor); `restore_release_hold` refuses until the restore is confirmed.
Recovery staff for a restored system come from a post-restore ceremony, because the
restored officers are held like everyone else.

**Rehearsal.** `infra/release/restore-rehearsal.sh <revision>` runs the same
pipeline in a scratch namespace on the VPS against the newest real snapshot. It
reads the repository and never writes it, starts no live service and touches no live
state. It is a rehearsal, not the clean-host exercise: the live keys are present.
Results are in [restore-evidence.md](restore-evidence.md).

## Audit export, monitoring and alerts (#28)

**Audit export.** `aegis audit-export run` starts the one-shot `audit-export`
container. It has the worker database identity, the keyring read-only and its own
egress network. The worker and the tools container have no internet access, so they
cannot upload. Each run does four things:

1. It uploads any batch an earlier run sealed but did not confirm. The batch is
   rebuilt from its cursor range and must hash to the sealed digest.
2. It seals new batches. A batch contains only rows whose inserting transaction is
   older than the snapshot's xmin (`audit_event.export_tx`). A transaction that
   commits late goes into a later batch instead of being skipped.
3. It uploads the batch to `audit/v1/batches/<sequence>.jsonl` and its checkpoint
   to `audit/v1/checkpoints/<sequence>.json` in the backup bucket. Both are read
   back byte-for-byte before `exported_at` is set. Each step gets three attempts.
4. It deletes off-host batches whose newest row is past the audit period, which is
   read from the database (`retention_days('audit-event')`, 90 days).

A checkpoint holds the sequence, the row count, the time range, the SHA-256 of the
batch and the previous checkpoint's MAC. It is authenticated with the
`audit-checkpoint` key. The local copy is the `audit_export_batch` table. Its
sealed columns are immutable, and runtime identities cannot delete from it.

`aegis audit-export verify` downloads everything and checks the chain. Every
confirmed, unexpired local checkpoint must exist off-host with the same MAC, and
the off-host copy may hold nothing the local copy does not know.

Local audit retention never removes a row before it is confirmed off-host, and it
skips audit expiry while an export run holds its lock. `aegis audit-export status`
exits 1 when the oldest audit row not yet off-host is older than 15 minutes, or
when the last run failed.

A batch row carries the event ID, action, actor ID, target ID, correlation ID,
outcome and time. It holds no name, address, body, token or key.

**Host checks.** `aegis monitor` checks:

- the volume is unlocked;
- all seven services are running, and healthy where they have a check;
- the public HTTPS page answers;
- ClamAV signatures are at most 48 hours old;
- no upload has waited more than 15 minutes for its scan;
- no outbox event has waited more than 15 minutes;
- backup status;
- audit-export status;
- the system disk and the volume are below 85% used.

It writes `/var/lib/aegis/monitor/last.json`.

**Heartbeats and alerts.** `aegis heartbeat` sends success and failure pings to
healthchecks.io. The backup, the audit export and the monitor each ping after
every run. The ping URLs live in `/srv/aegis-data/secrets/monitor.env` (root 0600),
one per check: `HC_PING_BACKUP`, `HC_PING_AUDIT_EXPORT` and `HC_PING_MONITOR`. An
unconfigured check prints `not configured` and never fails the job. A heartbeat
can be missing because the host is down, the volume is locked or a timer has
stopped. healthchecks.io raises that from outside the host after its grace period,
and that is the off-host outage check. UptimeRobot separately checks the public
HTTPS URL. Both services email the owner.

Since 29 November 2026 the three URLs are installed and delivering. To check them by
hand:

```
sudo aegis heartbeat monitor ok          # success ping
sudo aegis heartbeat monitor fail test   # failure ping, short reason
sudo journalctl -u aegis-monitor.service -n 5   # prints "ok sent" or "NOT delivered"
```

A ping that prints `NOT delivered` means the service was unreachable, not that the
host is broken. The URLs are credentials and are never printed or logged; do not put
them in a ticket, a commit or a message body.

Suggested periods and grace times:

| Check | Period | Grace |
| --- | --- | --- |
| backup | 1 day | 2 hours |
| audit-export | 5 minutes | 15 minutes |
| monitor | 5 minutes | 15 minutes |

**Response ownership.** The owner is the only operator and the only alert
recipient, and responds when they next read their email. This is best-effort solo
coverage, not a staffed, continuous or 24/7 service, and there is no response-time
commitment. The first steps are:

- `aegis monitor`, which names the failing check;
- `aegis audit-export status` / `aegis backup status`;
- `aegis compose ps` and `logs`.

Alert receipt is recorded in [audit-export-evidence.md](audit-export-evidence.md).

**Timers.** The owner approved both five-minute timers on 27 November 2026:
`aegis-audit-export.timer` at :00/:05/… and `aegis-monitor.timer` at :02/:07/….

```sh
r=/opt/aegis/releases/$(cat /opt/aegis/current)/infra/host
sudo install -m 0644 $r/aegis-audit-export.{service,timer} $r/aegis-monitor.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now aegis-audit-export.timer aegis-monitor.timer
```

## SIEM: detections, Loki and Grafana (SRS M10-03)

**Detections.** The worker runs nine rules over `audit_event` every minute
(`apps/api/src/anomaly-detection.ts`) and writes `security_alert` rows. A row is
unique per rule, subject and time bucket; later runs only raise its count. New
alerts are audited (`security.alert.raised`). A security officer or platform
administrator with university-scope `security.events.read` reviews and
acknowledges them on `/security`; acknowledgement is final and audited. Neither the
worker nor the API can delete an alert.

**Log store.** Every 15 seconds the worker forwards new audit rows (action,
outcome, ids, time only) and new or grown alerts to Loki on the internal `observe`
network. Alloy, running as the edge's unprivileged uid with no Docker socket, tails
the edge's JSON access log (`/srv/aegis-data/caddy/logs`), so WAF and rate-limit
refusals are searchable too. Loki keeps 30 days on the LUKS2 volume.

**Console and alerting.** Grafana is published only on the WireGuard address,
like Mailpit; reach it over the VPN or the SSH tunnel in the table above. It
provisions the *Aegis security events* dashboard and two alert rules: any
high-severity detection, and more than 50 edge refusals in five minutes. Alerts go
to `security-officer@aegis.invalid` in the synthetic Mailpit inbox, never to a
real address.

**Limits.** This is a single-host, best-effort SIEM for the demonstration. The
rules see only what the application audits (no per-address view of failed
passwords; that is left to the edge log). If Loki is down the forwarder retries
and the database stays authoritative. Grafana has internet egress through the
`ops` network it needs for the published port; update checks and telemetry are
switched off.

## Lockout recovery

Contabo VNC console. Public SSH is not a recovery shortcut once it is closed.

## Open findings and disclosed limitations

- **Administrative access is not VPN-only.** WireGuard is provisioned, but by the
  owner's decision (25 November 2026) public key-only SSH stays open for now. T3
  Code stays on the host with its Cloudflare tunnel; the owner may pause it for the
  submission. Deferred to #45.
- **Shared host.** The login user has passwordless sudo and runs coding agents, so a
  compromise of that account is root on the Aegis host while the volume is unlocked.
- **Disk-encryption scope.** A locked or powered-off disk image protects the data; a
  running, unlocked host does not resist its own root user.
- **Hostname.** `sslip.io` replaces the project-owned domain of #27. DNS depends on
  that third party. Accepted for now; deferred to #45.
- **Agent key.** A dedicated key (`aegis-agent-revocable`) exists for the agent. Revoke
  it by deleting its line from `~/.ssh/authorized_keys` on the host. It has the same
  account, and therefore the same sudo rights, as the owner's key.
- **Deploy approval.** GitHub required reviewers are unavailable for private
  repositories on this plan. A pushed `demo-*` tag is the manual approval; the
  environment and its key are limited to those tags. Anyone who can push a tag can
  deploy.
- **CI deploy key.** It is limited to a forced command with three steps, but the code
  it deploys runs on the host, so it is as powerful as the release itself.
- **Backups.** The B2 key can delete objects, because restic needs that for
  retention. Root on the VPS can therefore erase the off-host copies; B2 Object Lock
  is not used. A successful backup is not a restore drill; see
  [restore-evidence.md](restore-evidence.md) for what #30 did and did not exercise. No clean-host restore was run: no second Linux VM exists, and the owner decided not to run one.
  There is one custodian for the recovery bundle and its passphrase.
- **Audit export.**
  - The owner decided to reuse the backup bucket and key (27 November 2026). One
    leaked key can therefore read, overwrite or delete both backups and audit
    evidence.
  - Off-host deletion is detected (`verify` against the local copy), not
    prevented. There is no Object Lock or WORM, and nothing resists root.
  - The checkpoint key lives on the same host. Root can re-seal a forged chain;
    only comparing the local copy with the off-host copy shows a divergence.
  - The exporter uses the worker database identity rather than a dedicated role.
    A new login role needs host-side password provisioning that the existing
    roles get only at database initialisation.
  - The loss window is everything after the last confirmed batch: normally up to
    five minutes, plus any outage. It is visible as lag.
- **Monitoring gaps.**
  - Nothing alerts on suspicious authentication.
  - Nothing alerts on the in-process access-log drop counter, which is not
    observable from the host.
  - Nothing alerts on CPU or memory.
  - Alerts reach one person by email only.
- The five moderate `pnpm audit` advisories left
  are in development tooling; the gate is high and critical.

## Verified on 25 November 2026 (revision `e3c58aeecc46`)

From an external IPv4 network: only 22, 80 and 443 answered among the probed ports
(22, 80, 443, 2019, 3000, 3001, 3100, 3310, 3773, 5432, 8025, 8080, 8443, 55432).
Let's Encrypt certificate, HTTP-to-HTTPS redirect, TLS 1.1 refused, `__Host-` Secure
session cookie, per-request CSP nonce, `noindex`. Three WAF attack probes and `/.env`
returned 403. Student and instructor sign-in with TOTP, forged origin and CSRF
refusal, pre-MFA refusal, PDF download and logout passed. Image rollback and return,
wrong LUKS passphrase, locked-volume start refusal and unlock without a reboot passed.

**Release `dc581db67cde` (26 November 2026, tag `demo-3`, run 45725234407)** fixes the
authorization audit findings F1-F22 (#44, [evidence](authorization-audit-evidence.md)).
CI passed unit, integration, browser, scans and image build, and migration
`202611250001_authorization_audit` applied. Afterwards the site and
`/api/health/ready` answered (`storage: verified`), and the API container held
`DATABASE_URL` only. The worker's retention sweep and janitor completed under the new
grants. Tag `demo-2` was not deployed, because a browser setup throttle failed its run
(fixed in #48).

Migrations only move forward. An image older than `dc581db67cde` runs on this schema,
but its retention sweep fails, so do not roll back across it.

Later the same day:

- **Provider firewall** `shared-vps` (Contabo API) allows TCP 22, 80, 443, UDP 51820
  and ICMP. With the host firewall opened for a test port, the port stayed
  unreachable, so the provider filter works on its own.
- **External IPv6** (two Globalping datacenter probes, with a working control): TCP 22
  answered; 80, 443, 3000, 3001, 3310, 5432 and 8025 timed out. IPv4 5432 timed out.
- **Reboot:** the boot ID changed; Docker, WireGuard, UFW and T3 returned; the volume
  stayed locked, writes below the mount point failed, `aegis start` and a direct
  PostgreSQL start were refused, and the site was down. Manual unlock restored it.
  Docker restarted the stateless web and scanner containers, which serve nothing alone.
- **Containers:** none privileged, no Docker socket, all capabilities dropped (PostgreSQL
  and ClamAV add back five). Web, API and worker had no internet access, and web could
  not reach PostgreSQL. Memory limits and PIDs are set on all.
- **CI** run 45691498380 on `19f0a9976230`: unit, integration, browser, `pnpm audit`,
  Gitleaks, Semgrep, image build and Trivy (no fixable high or critical) passed. The
  deploy key refused a shell, path traversal, injection and unknown revisions.
- **First CI deploy:** tag `demo-1`, approved by the owner, run 45694780869, revision
  `cd1e69307a70`. Live sign-in checks repeated and passed. Nine attack probes returned
  403; `X-Original-URL` returned the ordinary home page, because the edge deletes it. A
  20 MiB multipart request passed the WAF and was refused by the API for lacking a
  session; a 23 MiB request returned 413.
- **Maximum-size upload:** a signed-in instructor uploaded a PDF of exactly 20,971,520
  bytes; it was scanned CLEAN and its stored SHA-256 matched. One byte more returned
  413. No request-body spill files remained at the edge. The unpublished
  `max-size-check.pdf` receipt stays in the demo data.
