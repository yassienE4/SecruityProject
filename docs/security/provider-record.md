# Provider and custody record (#3, closed; #28 monitoring item recorded)

Recorded from the Contabo API on 25 November 2026 unless marked otherwise.

| Item                     | Value                                                                                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VPS                      | Contabo Cloud VPS 6 (2026), product `V154`, no setup fee variant; 6 vCPU, 12 GB RAM, 200 GB SSD. The tickets named Cloud VPS 4; the owner bought this plan |
| Region                   | European Union, data center "European Union 2"                                                                                                             |
| Instance created         | 25 November 2026                                                                                                                                           |
| Add-on                   | One unit of Contabo add-on 1501 was present before the agent made changes; the agent bought nothing                                                        |
| VPS checkout total       | US$9, as stated by the owner (25 November 2026)                                                                                                            |
| Hostname                 | `sslip.io`, no purchase (#45)                                                                                                                              |
| TLS                      | Let's Encrypt, no purchase                                                                                                                                 |
| CI                       | GitHub Actions on the private repository                                                                                                                   |
| Mail                     | Mailpit on the same host; nothing leaves it                                                                                                                |
| Backups                  | Backblaze B2, account created by the owner on 27 November 2026; region EU Central (`s3.eu-central-003`), bucket `backups-aegis`, one bucket-restricted read/write key. About 22 MB per snapshot; expected cost US$0 within the 10 GB free tier (#29) |
| Audit export             | Same B2 account, bucket and bucket-restricted key as the backups, prefix `audit/v1/` (owner decision, 27 November 2026; #28). A few KB per five-minute batch; expected cost US$0 within the free tier |
| Monitoring               | healthchecks.io (heartbeats) and UptimeRobot (public HTTPS check). healthchecks.io account created by the owner on 29 November 2026 and its three ping URLs installed on the host. UptimeRobot monitors `https://aegis.194-163-179-150.sslip.io` on a 305 s interval, measured from the edge access log (472 probes, 0 gaps, 29 Nov 21:56 UTC onward). Both on the **free plan, US$0**, in each provider's default processing region, which the owner does not know (owner-reported, 1 December 2026). Alert receipt confirmed by the owner on 1 December 2026 (#28) |

## Custody

The owner holds the LUKS passphrase in a password manager and verified that copy
against the volume before the reboot test. There is no second custodian and no
independent recovery authority; this is a disclosed limitation. On 27 November 2026 the
owner received a separate protected copy of the runtime keyring and the restic
password: a GnuPG-encrypted bundle stored outside the VPS, with the passphrase in the
owner's password manager. It was verified against the live keyring and the B2
repository (see `backup-evidence.md`). The owner holds both the bundle and its
passphrase; having no second custodian is a disclosed limitation.

The owner is the operator. No institutional privacy contact, legal authority or
independent reviewer exists; under the 2026/27 amendment these are disclosed
limitations for a synthetic-only demo.
