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
| Ship a commit and build images | `infra/release/deploy.sh contabo [commit]` |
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
- **Agent key.** The owner's existing SSH key was used; no separate revocable agent
  key exists yet.
- **IPv6.** Nothing is published on IPv6. No external IPv6 vantage point was
  available, so this has not been probed from outside.
- Not yet done: a real reboot and unlock, the Contabo provider firewall, GitHub
  Actions CI with a protected deployment environment, static/secret/dependency/
  container scans, and backups (#29).
- The API container also holds the narrow worker database role for
  operator-triggered retention, as designed in the privacy slice.

## Verified on 25 November 2026 (revision `e3c58aeecc46`)

From an external IPv4 network: only 22, 80 and 443 answered among the probed ports
(22, 80, 443, 2019, 3000, 3001, 3100, 3310, 3773, 5432, 8025, 8080, 8443, 55432).
Let's Encrypt certificate, HTTP-to-HTTPS redirect, TLS 1.1 refused, `__Host-` Secure
session cookie, per-request CSP nonce, `noindex`. Three WAF attack probes and `/.env`
returned 403. Student and instructor sign-in with TOTP, forged origin and CSRF
refusal, pre-MFA refusal, PDF download and logout passed. Image rollback and return,
wrong LUKS passphrase, locked-volume start refusal and unlock without a reboot passed.

The open authorization audit findings F1-F22
(#44, branch `audit/authorization-findings`) also apply to this release.
