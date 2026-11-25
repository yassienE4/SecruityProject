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

Activation is the manual release approval. Migrations only move forward, so a
rollback target must be compatible with the current schema.

## Secrets

Database passwords, the edge token, the keyring and demo credentials exist only on
the LUKS2 volume (`/srv/aegis-data/secrets`, `/srv/aegis-data/demo`). The agent
generated the LUKS passphrase, on the owner's instruction, into an owner-only file
on the owner's Mac. The owner moves it to a password manager and deletes the file.
There is no second custodian.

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
- Backups are not yet in place (#29). The five moderate `pnpm audit` advisories left
  are in development tooling; the gate is high and critical.
- Up to revision `cd1e69307a70` the API container also holds the worker database role
  (F22). The fix on `ticket/issue-44` removes it; see the pending release below.

## Verified on 25 November 2026 (revision `e3c58aeecc46`)

From an external IPv4 network: only 22, 80 and 443 answered among the probed ports
(22, 80, 443, 2019, 3000, 3001, 3100, 3310, 3773, 5432, 8025, 8080, 8443, 55432).
Let's Encrypt certificate, HTTP-to-HTTPS redirect, TLS 1.1 refused, `__Host-` Secure
session cookie, per-request CSP nonce, `noindex`. Three WAF attack probes and `/.env`
returned 403. Student and instructor sign-in with TOTP, forged origin and CSRF
refusal, pre-MFA refusal, PDF download and logout passed. Image rollback and return,
wrong LUKS passphrase, locked-volume start refusal and unlock without a reboot passed.

The authorization audit findings F1-F22 (#44) also apply to this release. They are
fixed in the repository ([evidence](authorization-audit-evidence.md)) but **not yet
deployed**.

**Pending release for #44.** Deploy from the merged revision with a `demo-<n>` tag, then
record the revision here. Migration `202611250001_authorization_audit` removes the
worker's direct `DELETE` rights. An older image still runs after it, but its retention
sweep fails, so do not leave a rollback in place. Grade drafts stored before the
migration stay valid only if they were current at that moment.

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
