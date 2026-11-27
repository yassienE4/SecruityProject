# Encrypted off-host backups: evidence

**Ticket:** GitHub #29, Aegis 28/34. **Traceability:** B24; E12, E17, E18, E19 and E23
are mapping references, not passed checkpoints. **Date:** 27 November 2026.
**Reviewer:** none independent; recorded by the agent, owner-operated.

Environment: Contabo VPS (Ubuntu 24.04), release revision `dc581db67cde` with synthetic
demo data only. restic 0.16.4 (Ubuntu package). Off-host target: Backblaze B2, EU
Central, bucket `backups-aegis`. The design and operator commands are in
[release-runbook.md](release-runbook.md#backups-29).

## Preconditions

- The owner created the B2 account, bucket and a key restricted to that one bucket.
  The agent never had the master key. `b2_authorize_account` for the issued key
  reported a single `bucketName` of `backups-aegis` and the S3 endpoint
  `s3.eu-central-003.backblazeb2.com`.
- The key reached the VPS through T3's secret prompt and SSH stdin. It never
  appeared in chat, the repository or a command line.
- The owner authorized a daily schedule on 27 November 2026.

## Live backup to B2

| Check | Expected | Actual |
| --- | --- | --- |
| `aegis backup init` | Repository created, credentials root 0600 on the volume | `created restic repository 41184525d7`; `600 root` for `backup.env` and `restic.pass` |
| First `aegis backup run` | Success, all accepted files | `files=41 bytes=20997194`, 26 s, snapshot `10a65d8b` |
| Manifest versus database | Only `CLEAN` and undeleted rows | Database: `CLEAN, not deleted, 41`; meta `accepted_files 41`, `excluded_files 0` |
| `meta.json` read back from B2 | Consistency point, hashes, keyring IDs and no key material | `consistency_point 2026-11-27T13:54:57.267678Z`, five keyring IDs, no material |
| Staging after the run | Removed | Not present |
| `aegis backup status` | OK | `OK: snapshot 10a65d8b5649 … age 0.0h files 41` |

## Deployed and scheduled

Merged as `1483d6dfed86` (PR #50) and deployed by hand on 27 November 2026 with
`infra/release/deploy.sh` and `aegis activate`. No `demo-*` tag was pushed, because
the CI test jobs could not pass at the time: ClamAV had not published signatures for
more than 48 hours (newest daily 28194, built 25 Nov 06:26 UTC), and our 48-hour
limit refuses them. No backup code is involved. The owner approved merging anyway.

| Check | Expected | Actual |
| --- | --- | --- |
| Install and enable `aegis-backup.timer` | Enabled, next run around 03:00 UTC | Next `Sat 2026-11-28 04:02:28 CET` (03:02 UTC, within the random delay) |
| `systemctl start aegis-backup.service` | `Result=success` | `Result=success`, `ExecMainStatus=0`, snapshot `9bd4bbad`, `rev=1483d6dfed86` |
| `aegis backup status` | OK | `OK: snapshot 9bd4bbadb9ba point 2026-11-27T14:37:20.335531Z age 0.0h files 41` |

## Failure rehearsal (`infra/release/backup-rehearsal.sh`)

The rehearsal used a scratch local repository, scratch state and a copied (not
hard-linked) set of the live files. It did not touch B2 or the live state. The
database was only read. Run at 2026-11-27T13:58:00Z on revision `dc581db67cde`.

```
PASS baseline run succeeds                                      expected=ok actual=ok
PASS expired 40-day snapshot forgotten (one snapshot left)      expected=1 actual=1
PASS snapshot holds exactly the manifest files                  expected=41 actual=41
PASS orphan/unaccepted bytes excluded                           expected=1 actual=1
PASS status reports a fresh verified backup                     expected=ok actual=ok
PASS status STALE when older than the RPO limit                 expected=refused actual=refused
PASS restored files match manifest hashes                       expected=ok actual=ok
PASS restored dump is a valid pg_restore archive                expected=ok actual=ok
PASS wrong repository password cannot decrypt                   expected=refused actual=refused
PASS missing accepted file fails the run                        expected=refused actual=refused
PASS   failure recorded at step                                 expected=files actual=files
PASS   last success unchanged                                   expected=0df031e9… actual=0df031e9…
PASS   status reports the failure                               expected=refused actual=refused
PASS corrupt accepted file (hash mismatch) fails the run        expected=refused actual=refused
PASS   no new snapshot created                                  expected=1 actual=1
PASS interrupted run leaves last success unchanged              expected=0df031e9… actual=0df031e9…
PASS interrupted run adds no snapshot                           expected=1 actual=1
PASS next run after interruption succeeds                       expected=ok actual=ok
PASS   and records a new snapshot                               expected=2 actual=2
PASS corrupted repository pack detected by check                expected=refused actual=refused
PASS run against corrupted repository fails                     expected=refused actual=refused
failures=0
```

The first rehearsal found a real defect. `restic forget` groups snapshots by host
and path by default, so a snapshot under another path was kept as the newest of its
own group and never expired. Retention now uses `--group-by host`, and the
40-day case passes.

The "interrupted" case kills the job's whole process group with SIGKILL once
`restic backup` appears. Orphan exclusion uses a file with no receipt. Pending and
rejected receipts are excluded by the same `status = 'CLEAN'` filter, but the live
dataset had none to observe.

## Recovery copy of the keyring and restic password

| Check | Expected | Actual |
| --- | --- | --- |
| `aegis backup bundle` | Encrypted file outside the VPS | 801-byte file, `PGP symmetric key encrypted data - AES with 256-bit key salted & iterated - SHA512`, saved owner-only on the owner's Mac |
| `verify-bundle` with the owner's passphrase | Keyring identical to live, loads in the app loader; password opens B2 | `keyring loads: totp@v1 session@v1 mail@v1 backup@v1 audit-checkpoint@v1`; `bundle verified` |
| `verify-bundle` with a wrong passphrase | Refused | Refused |

## Not claimed and open

- A verified backup is not a restore. A clean-host restore drill is #30.
- The RPO is bounded by the daily schedule plus run time. #32 measures it.
- The bucket key can delete objects because retention needs that. Without B2
  Object Lock, root on the VPS can erase the off-host copies.
- One custodian holds the bundle and its passphrase. There is no independent
  reviewer.
- The locked-volume refusal comes from the same `require_volume` check that `aegis`
  uses. It was not re-run against a locked live volume today.
