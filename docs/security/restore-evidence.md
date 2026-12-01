# Clean-host restoration and access reconciliation: evidence

**Ticket:** GitHub #30, Aegis 29/34. **Traceability:** B24; E03, E06, E07, E17, E18,
E19 and E22 are mapping references, not passed checkpoints. **Date:** 1 December
2026. **Reviewer:** none independent. The agent built and ran everything below; a
two-reviewer code review (standards and spec) ran on the first commit and its
findings are fixed in the second. **Revision tested:** `ca98a24cee31`.

The design and operator commands are in
[release-runbook.md](release-runbook.md#clean-host-restore-and-access-reconciliation-30).

## What this ticket proves, and what it does not

**The clean-host drill has not been run, and by the owner's decision on 1 December
2026 it will not be: there is no second Linux VM to restore onto.** The amendment's
requirement to restore from B2 into a local VM and measure the RTO from that run is
therefore a disclosed limitation, not pending work. The tooling exists for anyone who
later has a clean host. The brief's amendment puts the clean host on
a local Linux VM, restoring from the B2 backup with the real recovery bundle, its
passphrase, manual unlock and a named operator. None of those was used. What exists:

| Requirement | State | Evidence below |
| --- | --- | --- |
| Restore DB and accepted files with the actual recovery-key path and manual unlock | **Not done.** `aegis restore unseal`, `credentials`, `fetch`, `load` implement it; never run end to end | none |
| Verify point age, hashes, reject missing/corrupt artifacts | Done, fixture and real snapshot | unit tests; rehearsal |
| Hold accounts; invalidate sessions, tokens, factors, codes, pending requests | Done, real PostgreSQL | integration; rehearsal on 500 real synthetic accounts |
| Old browser credentials fail | Done through the real HTTP app; not through a browser | integration |
| Independent reconciliation; missing authority leaves the real operation held | Mechanism done; **no real independent person exists** | integration |
| Deletion/export/backup obligations and safe job replay | Partly: see limits | integration |
| Measure RPO and RTO | Rehearsal only; **no clean-host RTO** | rehearsal |
| Synthetic browser/API regression checks | API only; **no browser actor** | integration |

## Fixture-only checks (local, revision `ca98a24cee31`)

Environment: macOS, Docker `postgres:18-bookworm` disposable database on
127.0.0.1:55433, synthetic data, a local S3-compatible test server driven by the real
S3 client. No B2 request. The "backup" is a physical clone of a scratch database and
the "clean host" a second copy, not a `pg_restore` of a restic snapshot.

`apps/api/test/integration/restore.spec.ts` (23 cases) builds a world, takes the
backup copy, then lets the live database make four real audited decisions (a
suspension and a closure through the HTTP API, an enrollment withdrawal and a teaching
revocation) that the copy has never seen, and exports them off-host. The restore
procedure runs against the copy.

| Requirement | Case | Result |
| --- | --- | --- |
| What a naive restore resurrects | The pre-backup session cookie still returns 200 on the restored copy; suspended and closed accounts are still ACTIVE | pass |
| Hold | No session, factor, recovery code, open token, queued delivery, undispatched delivery event or queued job survives; no account is ACTIVE or holds a password hash; no person, account, assignment, enrollment or audit row is deleted | pass |
| Old credentials fail | Old cookie 403; old password refused; pre-backup recovery link and invitation refused; the old officer's cookie refused | pass |
| Pending approvals | A recovery request open at the backup is expired and cannot be approved; a pending privacy request cannot be approved but can be rejected | pass |
| Approved erasure survives | An erasure approved before the backup can still be completed once its account is closed | pass |
| Post-backup revocations | The off-host chain replays the suspension, closure, withdrawal and revocation; an account nobody revoked is untouched | pass |
| Idempotent replay | A second replay applies nothing | pass |
| Off-host integrity | A flipped byte, a removed checkpoint, the wrong key, an empty store and an export that stops before the backup are each refused | pass |
| Open obligations | An unresolvable erasure completion and an unreplayable revocation are reported; the sealed report cannot be confirmed, by the tool or directly in the database; a sealed report cannot be replayed again | pass |
| Confirmation | Unsealed, untrusted key, tampered manifest, wrong restore, wrong digest, same name as the operator, expired or over-long window and a real (non-synthetic) restore are each refused | pass |
| No release before confirmation | Recording a recovery is refused (409) and a direct `ACTIVE` update is refused by the database | pass |
| Release | After confirmation an ordinary account needs a recorded recovery, a fresh password (still restricted) and a fresh second factor; the old password then fails | pass |
| Privileged account | With no independent approver the request is held and the account stays held; with one it is approved | pass |
| Suspended and closed accounts | Kept out of the recovery path | pass |
| Concurrency | Of two simultaneous holds of one restore exactly one succeeds | pass |
| Files and academic state | A matching file is accepted; a missing, altered or extra file is refused | pass |
| Held-state check | Fails on the unheld copy, passes after the hold, and stays quiet about accounts created after the restore | pass |

Final runs on the committed code: `pnpm test` 32 suites and 445 tests passed;
`pnpm test:integration` (the official runner, with real ClamAV and the mail sink) 23
suites and 372 tests passed, then the queue probe and the demo-seed suite (8 tests)
passed. `pnpm check:critical-evaluation` fails on the unmodified baseline too (it cites
`infra/host/aegis-data.mount`, which does not exist) and `pnpm format:check` reports
`scripts/clamd-probe.test.mjs`, which this change does not touch; both are open and not
caused here.

Unit tests (`restore-verify.spec.ts`, `restore-drill.spec.ts`, 19 cases) cover the
backup-set verifier (missing, resized, altered, symlinked, unlisted and unreadable
artifacts, a replaced dump, an edited manifest, a future consistency point, a missing
key) and the RPO/RTO arithmetic.

The real `pg_dump`/`pg_restore` path was exercised by hand against a fresh
`postgres:18-bookworm` container initialised with `infra/local/init-database.sql`:
`pg_restore --exit-on-error` completed with no error, tables came up owned by
`aegis_migrator`, and `restore.ts` `verify`, `hold`, `check`, `consistency` and
`measure` all ran against it.

## Rehearsal on the demo VPS (1 December 2026, 15:42 UTC, revision `ca98a24cee31`)

`infra/release/restore-rehearsal.sh`, run by the agent with the owner's authorization
(1 December 2026) for this one run. It restored the newest real snapshot
(`6ac188fc0a66`) from Backblaze B2 into a scratch PostgreSQL 18 container (tmpfs data,
no published port) and read the real off-host audit chain. It only read the
repository, started no live service and wrote nothing to B2, the live database, the
live files or the live backup state. Afterwards no scratch container, network or
directory remained, the live revision was still `0cae5dd71725`, every service was
still running, `aegis backup status` was `OK` and the live database had no restore
tables.

```
PASS phase fetch                          23.117 MiB, 50 files/dirs, restored in 2 s
PASS newest real snapshot verifies (hashes, completeness, keys)
     consistency point 2026-12-01T03:09:30Z, age 12.56 h at rehearsal start
PASS missing / corrupted / extra accepted file, replaced dump, edited manifest: each refused
PASS the wrong repository password cannot decrypt
PASS phase load                           real pg_restore, 500 accounts, 500 with a live password, 500 factors
PASS phase migrate                        the new migration applied on top of the older backup
PASS phase hold                           500 accounts held, 500 factors and 61 MFA challenges ended
PASS no restored account has a usable password or factor; nothing replayable is queued
PASS held-state check passes
PASS phase reconcile                      off-host chain head 95 (95 batches verified), 4 post-backup events
PASS phase confirm                        scratch-key manifest accepted (self-signed: NOT independent)
PASS confirmation releases no account; no account is ACTIVE
PASS phase consistency                    43 accepted receipts, 43 files, none missing, extra or altered
PASS RPO and RTO were both measured
failures=0
```

| Measure | Result | Target | Reading |
| --- | --- | --- | --- |
| RPO (declared start minus consistency point) | 12.55 h | at most 24 h | Met. The backup is daily, so this is a snapshot of one point in a 24-hour cycle, not a bound. The worst case is just under 24 h plus run time |
| RTO (declared start to checks complete) | 3.6 min | at most 4 h | **Not the RTO.** No service was started, the host already held the keys and credentials, and the data was 23 MiB of synthetic records |

Phase timings (minutes): fetch 0.17, load 0.13, migrate 0.28, hold 0.13, reconcile
1.25, confirm 0.12, consistency 0.12.

The four post-backup events were all non-revocations, so the replay applied nothing on
the real chain. The replay itself is proven only by the fixture test above.

## Not claimed and open

- **No clean-host restore.** The rehearsal ran on a host holding the live keyring and
  the live B2 credentials. It does not exercise the recovery bundle, its passphrase,
  the manual unlock, `aegis restore unseal`/`credentials`/`load`/`serve`/`report`, a
  clean machine or a local Linux VM. Those commands are syntax-checked and the
  `phase` errexit behaviour was tested in isolation, but they have never run. The
  #30 acceptance criteria and the amendment ("restore from the B2 backup into the VM,
  measure the RTO from that run") remain open. The business-continuity RTO is still
  unmeasured.
- **No served-service verification.** The rehearsal starts no application. `aegis
  restore serve` starts the real services and runs the held-state and file checks, but
  has not been run, and neither checks a login through the web path.
- **No browser journey.** Old-credential denial and the release path are verified
  through the real Nest HTTP stack with real PostgreSQL, not with Playwright.
- **Independence is asserted, not established.** A confirmation is a manifest signed by
  a key the confirmer holds, naming someone other than the operator. This software
  cannot prove a second human exists. Every actor here is an author-controlled fixture,
  and the rehearsal signed its own manifest. A restore that is not synthetic is refused
  confirmation outright, so real accounts stay held: there is no real independent
  authority. Recovery staff after a restore must come from a post-restore ceremony,
  because the restored officers are held too.
- **Revocations without an off-host record cannot be re-derived.** Only suspensions,
  closures, enrollment withdrawals, teaching revocations and erasure closures are
  replayed. Anything else that looks like a revocation is reported as `unmapped` and
  blocks confirmation. A tail of the off-host chain removed beyond what the restored
  database already knew is not detectable.
- **Obligations are partial.** Accepted-file erasures are exported as counts without
  identifiers and cannot be replayed individually. Approved but uncompleted erasures
  stay completable; other approvals recorded before a restore must be recorded again.
- **Retention.** The sweep runs on the restored copy after reconciliation, and restic
  retention (30 days) is unchanged. Nothing here re-checks deletion across B2 copies.
- **One source of truth for revocations.** The off-host audit chain is the only
  independent record used; there is no separate entitlement roster to compare with.
- The rehearsal's `serviceStarted: false` is recorded in its measurement, so the
  4-minute figure is labelled as a data-path time and is not to be quoted as an RTO.

## Reproduce

```sh
# fixture suites
pnpm test                       # 32 unit suites, 445 tests
pnpm test:integration           # full runner: 23 suites, 372 tests, queue probe, demo seed
# rehearsal (needs the encrypted volume unlocked and an image for the revision)
infra/release/deploy.sh contabo <commit>       # ships and builds; never activates
ssh contabo sudo bash /opt/aegis/releases/<rev>/infra/release/restore-rehearsal.sh <rev>
```
