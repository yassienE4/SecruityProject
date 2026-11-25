# Provider and custody record (#3, closed; open items moved to #28 and #29)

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
| Backups and audit export | Backblaze B2 EU planned (#29); **account and price open**                                                                                                  |
| Monitoring               | UptimeRobot and healthchecks.io planned (#28); **accounts open**                                                                                           |

## Custody

The owner holds the LUKS passphrase in a password manager and verified that copy
against the volume before the reboot test. There is no second custodian and no
independent recovery authority; this is a disclosed limitation. The runtime keyring
exists only on the encrypted volume, so **its separate protected copy is open** (#29).

The owner is the operator. No institutional privacy contact, legal authority or
independent reviewer exists; under the 2026/27 amendment these are disclosed
limitations for a synthetic-only demo.
