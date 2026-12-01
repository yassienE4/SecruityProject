# Monitoring, alerts and off-host audit evidence

**Ticket:** GitHub #28, Aegis 27/34. **Traceability:** B23; E16, E18, E19, E21, E22 and
E23 are mapping references, not passed checkpoints. **Date:** 27 November 2026.
**Reviewer:** none independent. The agent recorded this evidence; the owner operates
the system.

The design and the operator commands are in
[release-runbook.md](release-runbook.md#audit-export-monitoring-and-alerts-28).
Two kinds of check are kept separate below:

- **Fixture-only:** local PostgreSQL, plus a local S3-compatible test server driven
  by the real S3 client.
- **Live:** the Contabo VPS and Backblaze B2.

## Owner decisions (27 November 2026)

- The audit export reuses the backup bucket `backups-aegis` and its
  bucket-restricted key, under the prefix `audit/v1/`. It does not use a separate
  key. The consequence is listed under "Not claimed and open".
- The agent may deploy and enable the five-minute `aegis-audit-export.timer` and
  `aegis-monitor.timer`.

## Fixture-only checks (local, revision `0cae5dd71725`)

Environment: macOS, Docker `postgres:18-bookworm` disposable database on
127.0.0.1:55433, synthetic audit rows only.

| Requirement | Test | Result |
| --- | --- | --- |
| Integrity: edited row, forged checkpoint, wrong key, deleted middle, missing checkpoint, swapped batches, genesis, expired prefix, missing tail, local mismatch, deleted live prefix, unknown remote batch | `test/unit/audit-export-integrity.spec.ts` (15) | pass |
| SigV4 signing | `test/unit/s3-signing.spec.ts`: the published AWS "GET Object" and "GET Bucket" examples | pass |
| Secret-free logs | `test/unit/logger.spec.ts`: password, token, secret, seed, recovery code, cookie, authorization, headers, body, connection string and error messages are absent | pass |
| Export at the workflow seam, as `aegis_worker` against real PostgreSQL | `test/integration/audit-export.spec.ts` (14) | pass |

The 14 integration cases cover these behaviours:

- **Verifiable chain:** each exported row appears exactly once, the chain
  verifies, and the lag returns to zero.
- **Crash and retry:** a crash between upload and confirmation leaves the batch
  pending. The retry re-uploads identical keys and bytes, without resealing.
- **Bounded upload failure:** three attempts with 1 s and 2 s backoff, then the
  error `Audit export failed at upload for batch 1`, which carries no key,
  endpoint or credential. Nothing is confirmed, and a later run recovers.
- **Read-back mismatch:** the batch is not confirmed.
- **Late commit:** a transaction that is still open while later rows are exported
  is exported once after it commits, and nothing is skipped or duplicated.
- **Concurrent runs:** exactly one of two runs proceeds.
- **Lag:** a row 600 s old reports `lagSeconds: 600`.
- **Off-host retention:** one millisecond before 90 days nothing is deleted; at
  90 days everything is, and a repeat run is a no-op.
- **Tamper detection against the local copy:**
  - a changed byte gives `content-mismatch`;
  - a deleted newest batch gives `missing-tail`;
  - a deleted oldest live batch gives `missing`.
- **Local retention:** a row past 90 days is kept until it is exported, and audit
  expiry is skipped while an export run holds its lock.
- **Database guards:** the worker cannot change or delete a checkpoint,
  `exported_at` can be set only once, and even the owner role cannot change a
  sealed column.
- **Uploaded content:** no key material, credential or database password appears,
  and a batch row has exactly the seven minimized fields.

Mutation checks confirmed that the tests can fail. Each of the following made the
tests fail:

- removing the `export_tx < xmin` condition;
- removing the advisory lock;
- removing the retention lock.

The first full-suite run found a real race. Before the first batch existed, a
retention sweep could delete rows between the sealing snapshot and their
regeneration, which would have blocked the exporter for good. Retention now
yields to the export lock.

The full local integration runner could not complete. Its ClamAV gate refused
signatures older than 48 hours (see below), so the ClamAV and mail suites could not
run. The other suites passed against the disposable database. `pnpm typecheck` and
426 unit tests pass.

Re-run directly against the disposable database with a real, 60-hour-old daemon, the
result is precise: 18 suites and 321 tests pass, including `audit-export.spec.ts`
(14/14). The 28 failures are all in the four suites the runner's gate guards —
`materials`, `private-files`, `publications` and `submissions` — and every one of them
is the scanner answering `stale-signatures` / `scanner-unavailable`, which is the
fail-closed behaviour those tests exist to prove. No failure in that run had any other
cause.

## CI: which job failures this branch owns (27 November 2026)

`ci` on `40e19cb` (run `46048324051`) failed `integration` and `browser`. The `unit`
and `scan` jobs passed. Neither branch commit touches `scripts/`, `.github/` or the
private-file specs, and `master` fails the same two jobs on the same runs
(`46017761224`, `46015105297`), so this is a pre-existing environment failure, not a
regression from this PR.

The cause in every run is the ClamAV fixture, and it has two distinct shapes:

| Run and job | Failure |
| --- | --- |
| `46017761224` integration and browser | `ClamAV signature database is older than 48h` |
| `46015105297` integration and browser | `clamd zVERSION timed out` |
| `46048324051` integration | `ClamAV signature database is older than 48h` |
| `46048324051` browser | `clamd zVERSION timed out` |

The age failures are genuine and unavoidable: the vendor's newest published daily is
`28194`, built 25 Nov 2026 06:26 UTC, which is 60 hours old against our 48-hour gate,
and `freshclam` (including the CI step that runs it) confirms there is nothing newer
to fetch. The application is right to refuse uploads in that state; the price is that
the ClamAV-dependent suites cannot pass until the vendor publishes.

The timeouts were a defect in the test runner, fixed here. `awaitFreshSignatures`
did a single `zVERSION` with no retry, so a daemon that had answered the compose
healthcheck (`PING`/`PONG`) but was still loading or reloading the database was
reported as having stale signatures. Worse, an unreachable daemon produced the
stale-signature message, which would have pointed an operator at the vendor for a
local startup problem. The handshake now retries, an unreachable daemon is named as
such, and the stale message reports the build and age the daemon actually loaded.
The age gate itself is unchanged and never bypassed; three new cases in
`scripts/clamd-probe.test.mjs` cover the retry, the unreachable daemon and the build
stamp in the message. All six cases pass, as do `pnpm typecheck`, 426 unit tests and
53 local-script tests.

Reproduced locally against the pinned image: with a warm signature volume the daemon
takes several minutes of database loading after the healthcheck turns green, which is
exactly the window the old single-shot probe failed in.

### Confirmed on `592b308` (run `46053991771`)

The retry fix was verified by the next run: `unit` and `scan` passed, and both
`integration` and `browser` now fail with the same accurate message instead of a
timeout —

```
ClamAV signature database is older than 48h and could not be refreshed;
the daemon reports 28194, built 2026-11-25T06:26:59.000Z (60.6h old).
```

(`browser` on the same run reports the same build at 60.7h; the difference is only
the minute the job started.) No `clamd zVERSION timed out` appears in either job.
The remaining failure is the vendor gap alone: the CI step's own `freshclam`
refreshed to `28194`, which is that same 60-hour-old build, and the vendor's
`current.cvd.clamav.net` record still publishes `28194` as newest. Consequences while
it lasts, all correct behaviour:

- `integration` and `browser` failed at the freshness gate before any suite ran, so
  CI provided **no** ClamAV-dependent coverage on any branch while the outage lasted,
  `master` included (`46017761224`).
- The VPS monitor keeps failing `scanner-signatures`, and uploads are refused
  fail-closed.
- `master` merged #29 (PR #50) with these two jobs red, on the owner's approval.
  `master` has not re-run since; its last run (`98558418`, 27 November) failed on the
  same two jobs for the same reason.

Not weakened to get green: the 48-hour gate is the control that makes the
clean/EICAR evidence mean something, and the application refuses uploads with the
same stale database, so the suites cannot pass by relaxing the runner alone. CI goes
green again on the first run after the vendor publishes a newer daily.

### The vendor published, and CI narrowed to one real defect (`a49ba99`)

ClamAV published daily `28196` (29 November, 06:25 UTC). On the re-run of
`46054998083` the `browser` job went green, `unit` and `scan` stayed green, and
`integration` failed for a different reason — a genuine test defect in this PR's own
spec:

```
AuditExportError: Audit export failed at regenerate for batch 1
```

**Cause.** `audit-export.spec.ts` truncates `audit_export_batch` before each case but
not `audit_event`. Every suite in one process shares a database, so this spec sealed
whatever audit rows earlier suites had committed, and one of its own later cases
deletes rows past the 90-day period using a forged retention clock. That deleted a
row the sealed batch still had to regenerate, and the integrity check correctly
refused to fabricate it. It passed alone and failed in the full run — which is why it
survived the earlier local sweeps.

**Reproduction.** Three back-dated rows inserted into an otherwise clean database
turned `audit-export.spec.ts` from 14/14 into 4 failures; three fresh rows produced a
different failure in the same suite. Both shapes are now green with the fix.

**Fix.** The spec truncates `audit_event` alongside `audit_export_batch` in
`beforeEach`. `TRUNCATE` is the only available route: the retention guard raises on
any row `DELETE`, and no runtime role holds `DELETE` on `audit_event`.

**Verification.** A full runner-driven run on this revision:

```
pnpm test:integration   → Test Suites: 22 passed, 22 total
                          Tests:       349 passed, 349 total
                          demo-seed.spec: 8 passed
                          exit 0
pnpm typecheck          → clean
```

The earlier instrumented run of the same revision, before this fix, is kept here as
the contrast: 343/349 with the six failures all `stale-signatures` (the 34-minute-old
`28196` set was *not* yet loaded when `submissions` and `publications` constructed
their scanners), and `audit-export` failing as above.

### CI green (`a6723ea`, run `46319853828`; head `06d555f`, run `46323684081`)

The fixed spec plus the refreshable signature set made every job pass for the first
time on this branch:

| Job | Result |
| --- | --- |
| `unit` | success |
| `integration` | success |
| `browser` | success |
| `scan` | success |
| `images` | success (build plus the four-image Trivy scan; it also runs the deploy step only on a `demo-*` tag, so it built and scanned without deploying) |

That is the complete `ci` workflow, not a subset, and the first time all five have
passed together on this branch. `images` is gated on the other four (`needs:`), which
is why it read `skipped` on every earlier run. `master` was red on `integration` and
`browser` for three days (`46017761224`, 27 November) and is not made green by this
branch; it picks the fix up when this branch merges.

### A second test defect, unrelated to this ticket (`06d555f`)

The next run on documentation-only commits (`46321820955`) failed `integration` on
`mfa.spec.ts`, a suite this branch does not touch. It is a timing defect in the test,
not a hole in the control: the case accepted `code(secret, 1)`, then re-generated
`code(secret, 1)` a few seconds later and asserted the server must refuse it. The
helper follows the wall clock, so when the 30-second step rolled over between the two
calls it produced a *different, fresh* code for the next step — and the server
correctly accepted it. The replay check only means anything with the identical string,
so the accepted value is now pinned and reused. Reproduced from the clock alone (the
old shape returns 201 at a step boundary, the pinned string 403), `mfa.spec.ts` passed
three consecutive isolated runs, and `46323684081` is green on all five jobs. This is
recorded because it is a real flake on the branch head, not because it weakens any
claim of this ticket.

### A third defect of the same kind: the queue probe hid its own timeout (`5ace823`)

`46325403575` then failed `integration` twice with **no test failures at all** —
`349/349` passed, and the runner's queue probe exited 1 with `All queue probe
resources must close`. That assertion was the messenger, not the fault.

The probe races `worker.close()` against a 12 s deadline because the database is
paused at that point. When the deadline won, the `worker` handle was still set, so
`finally` called `close()` a second time; closing an already-closed pool rejects with
`Called end on pool more than once`, and that rejection replaced the timeout message.
The probe was built to report a close that outlived its budget and could not say so.

The real fault is a thin margin: under a paused database the worker waits up to 6 s
for in-flight dispatch and then up to 5 s in pg-boss's graceful stop — 11 s worst
case, **measured at 9.85 s** in three local runs — so 12 s was under a second of
slack. The fix closes the worker once, names each resource so a leak says which one,
never prints a rejection reason (it can carry a connection string), and raises the
deadline to 20 s, which is the worker's own budget plus margin rather than a second
opinion about it. No assertion was relaxed: forcing the constant to 2 s now fails with
`Worker shutdown exceeded outage deadline`, the message the probe always meant to
print.

Verified with 5 isolated probe runs, then the full runner: 22/22 suites, 349/349
tests, demo-seed 8/8, exit 0, probe passing. `check-queue.ts` was identical to
`master` before this change, so `master` carries the same masked diagnostic.

### A fourth budget, in the browser suite (`794577a`)

`46333939604` failed `browser` on `invitation.spec.ts` with the password field still
`disabled`: the activation form only enables once the client component has read the
fragment token, and the default expect budget is 5 s on a stack that compiles routes on
demand behind the edge. The same run passed on retry, and the spec passes locally, so
this is a budget rather than a broken control. `page.goto` is now awaited and its
status asserted — a failed navigation is reported as such instead of as a disabled
field — and the readiness wait gets 20 s, the budget this file already uses for one
local mail round trip. The field must still become enabled, the fragment must still be
cleared and the path must still be `/activate`.

That is the fourth test-side timing defect this branch has surfaced, all in code this
ticket does not change, and none of them relaxed a control: the fixes are a
wall-clock-following TOTP helper, a double close that hid its own timeout, a close
deadline with under a second of margin, and a 5 s wait for a dev-server compile. Each
is recorded here because the branch head is only green when all four are.

### Final green run (`794577a`, `46337325311`)

All five jobs pass — `unit`, `integration`, `browser`, `scan`, `images` — with the
integration job reporting 349/349 tests and the queue probe `PASS`. `mergeable:
MERGEABLE`, `mergeStateStatus: CLEAN`. Documentation-only commits made after it were
green on the same five jobs, so the branch carries no failing code at any point after
that run.

## Live: deploy and first export (VPS, revision `0cae5dd71725`)

Before deploying, a backup run succeeded (snapshot `5340ff96`, files 41). The
revision was shipped with `infra/release/deploy.sh` and activated with
`aegis activate`. Migration `202611270001_audit_export` applied, and all seven
services ran healthy afterwards.

| Check (2026-11-27, UTC) | Expected | Actual |
| --- | --- | --- |
| `aegis audit-export run` at 16:14:30 | First batch sealed, uploaded to B2, read back, confirmed | `sealed 1, exported 1, rows 1983, expired 0` |
| `aegis audit-export status` | Within the lag limit | `ok true, lagSeconds 0, pendingBatches 0, head sequence 1` |
| `aegis audit-export verify` against B2 | Chain intact and matching the local copy | `ok true, batches 1, rows 1983, findings []` |
| Heartbeat | Not configured yet | `heartbeat audit-export: not configured` |

`verify` lists and downloads from the real bucket, so this is also the first check
of the hand-written SigV4 client against B2.

## Live: host checks

The first `aegis monitor` run passed every check except one:

| Check | Result |
| --- | --- |
| volume | ok |
| seven services | ok |
| https | ok (200) |
| **scanner-signatures** | **FAIL (57h)** |
| scan-queue | ok |
| outbox-queue | ok |
| backup | ok |
| audit-export | ok |
| disk-system | ok (31%) |
| disk-volume | ok (1%) |

The failure is real. ClamAV upstream had not published a signature update since
daily 28194 (25 November, 06:26 UTC), and the application refuses uploads with
signatures older than 48 hours. The monitor exits 1 and names the check. No alert
was delivered, because healthchecks.io was not configured yet.

Daily 28196 (29 November, 06:25 UTC) resumed publication. The monitor's first green
run, after the signature set refreshed, was `{"time":"2026-11-29T21:47:21Z","ok":true}`
— scanner-signatures `15h` — after two days of correctly failing on the same check.

## Live: timers

Both timers were enabled at 16:15 UTC alongside the existing `aegis-backup.timer`.

| Unit (first timer-driven run) | Expected | Actual |
| --- | --- | --- |
| `aegis-audit-export.service`, 16:20:28 UTC | Succeeds; nothing new to seal | `Result=success`, `ExecMainStatus=0`, 4.6 s CPU, 24 MB peak; status `lagSeconds 0`, head sequence 1 |
| `aegis-monitor.service`, 16:17:33 UTC | Fails while signatures are stale | `Result=exit-code`, `ExecMainStatus=1` (scanner-signatures) |

The monitor unit keeps failing every five minutes until ClamAV publishes fresh
signatures. That is the intended signal, not a defect in the unit.

## Alert receipt and response ownership

- **Recipient and response:** the owner is the only operator and the only alert
  recipient. Response is best-effort, when the owner next reads their email. There
  is no staffed, continuous or 24/7 response and no response-time commitment.
- **healthchecks.io is configured and delivering (29–30 November 2026).** The owner
  created the account and supplied three ping URLs on 29 November. They were written
  to `/srv/aegis-data/secrets/monitor.env` as root `0600` on the host (three keys,
  223 bytes); the file holds the URLs only and no other credential. The agent did not
  create the account and has not seen the check names, periods or grace times in the
  owner's dashboard, so those settings are **owner-reported, not verified**.

| Evidence (VPS, revision `0cae5dd71725`) | Expected | Actual |
| --- | --- | --- |
| Manual `aegis heartbeat monitor ok` | Delivered | `heartbeat monitor: ok sent`, rc 0 |
| Manual `aegis heartbeat audit-export ok` | Delivered | `heartbeat audit-export: ok sent`, rc 0 |
| Manual `aegis heartbeat backup ok` | Delivered | `heartbeat backup: ok sent`, rc 0 |
| Failure path, `aegis heartbeat monitor fail "failed=scanner-signatures test=1"` | Delivered | `heartbeat monitor: fail sent`, rc 0 |
| Timer-driven `aegis-monitor.service`, 22:58:36 and 23:02:44 UTC | Success ping each run | `heartbeat monitor: ok sent`, `Result=success`, `ExecMainStatus=0`, `{"ok":true}` |
| Timer-driven `aegis-audit-export.service`, 23:00:34 and 23:05:43 UTC | Success ping each run | `heartbeat audit-export: ok sent` |
| Timer-driven totals by 23:49 UTC the same day | One ping per run, none lost | `aegis-monitor` 10, `aegis-audit-export` 10, `NOT delivered` 0; last state `{"time":"2026-11-29T23:47:44Z","ok":true}` |
| `hc-ping.com/<uuid>` reachability for all three URLs | 200 | 200, 200, 200 |
| Ping URLs in the host journal | Absent | 0 matches |

The URLs themselves are not reproduced in this document or in any log. The heartbeat
script prints only the check name and outcome; `curl` writes nothing unless it fails,
and a failure prints `NOT delivered` without the URL. The four manual pings and the
twenty timer-driven pings above are the receipt record.

**Owner confirmation (1 December 2026).** The owner confirmed that the alert email
reached their inbox, and that both healthchecks.io and UptimeRobot use the free plan
(US$0) in the provider's default processing region. The owner does not know which
region that is, and it is recorded as unknown rather than guessed.

### UptimeRobot: the off-host probe is real and continuous

The agent cannot read the UptimeRobot dashboard, so this was verified from the
receiving end instead: every probe it sends lands in the edge container's access log,
which is the only path that can reach the application from outside the host.

| Evidence (edge access log, `aegis-release-edge-1`) | Expected | Actual |
| --- | --- | --- |
| Probes carrying the UptimeRobot user agent | Present | 472 records |
| Window covered | Continuous since creation | `2026-11-29T21:56:06Z` → `2026-12-01T13:53:30Z`, 39.96 h |
| Interval | 5 minutes | consecutive gaps `[304, 306, 305, 305, 304, 305…]` s |
| Probes counted against interval | No gap wider than one period | 472 observed vs 471.6 expected; **0 gaps > 350 s** |
| Request shape | Public HTTPS check | `HEAD /`, `host: aegis.194-163-179-150.sslip.io`, HTTP/1.1 |
| Responses | All 200 | `{200: 472}` |

Probes arrive from many distinct provider addresses (`5.161.177.47`,
`178.156.185.127`, `54.167.223.174`, `52.22.236.30` and others), which is consistent
with a hosted multi-node monitor rather than a single scheduler. Because the checker
sits outside the VPS, this is the check that can still fail when the host is dead — the
capability `aegis monitor`'s own `https` check structurally cannot provide.

What is still unproven is only the **alert** half: no probe has failed, so the monitor
has never had a reason to raise anything, and the agent cannot read the owner's inbox
to confirm a test alert arrived. The probe itself, its interval and its continuity are
measured facts above.

What this does **not** yet prove:

- **No failure was raised through the real path.** The failure ping was sent manually
  because every check passes. A genuine monitor failure — a stopped timer, a locked
  volume, stale signatures — has not been observed reaching the owner's inbox. The
  unit previously did exit 1 with `scanner-signatures` for two days while the account
  did not exist, so that path is proven to *fire* but not proven to *deliver*.
- **Receipt is owner-confirmed, not agent-verified.** The owner confirmed receipt on
  1 December 2026; the agent cannot read the owner's email.
- **No missing-heartbeat alert has been tested.** That is the property that covers a
  dead or locked host, and proving it requires stopping the timer for longer than the
  grace period and confirming the alert arrives. It is untested.
- **UptimeRobot is running, but no alert from it has been received.** The monitor
  exists and probes from outside the host; the edge access log proves it. What is
  unproven is the other half — that a failure it detects actually reaches the owner.
  No probe has failed yet, so no alert has been raised or received.

### Owner steps

1. Done (1 December 2026): alert receipt confirmed by the owner.
2. Done (1 December 2026): both accounts on the free plan, US$0, default region
   (not known to the owner), recorded in [provider-record.md](provider-record.md).
3. Not done, recommended: stop `aegis-monitor.timer` for longer than its grace
   period once, confirm the missing-heartbeat email arrives, then re-enable it; and
   fire one UptimeRobot test alert.

Suggested periods and grace times (owner-reported if the dashboard matches):

| Check | Period | Grace |
| --- | --- | --- |
| backup | 1 day | 2 hours |
| audit-export | 5 minutes | 15 minutes |
| monitor | 5 minutes | 15 minutes |


## Defect found while testing #30 (1 December 2026)

The cursor query selected `export_tx::text AS export_tx` and then ordered by
`export_tx`. PostgreSQL resolves that name to the text output column, so rows were
sealed in lexicographic transaction order ("10069" before "9932") while regeneration
compares numerically. The first batch whose rows mix transaction numbers of different
digit counts could not be regenerated, and the export failed at `regenerate`. It
appeared in CI of PR #53 once the disposable database passed 10,000 transactions.

Fixed in `rowsAfter` by ordering on the table's own `xid8` column, with a regression
case that inserts transactions 9, 10, 99 and 100 (red before, green after).

**The live exporter still runs the old code, and is not broken today.** On the VPS
(read-only check, 1 December 2026) the audit table holds 3,581 rows with six-digit
transaction numbers and 4 with seven-digit ones, and `aegis audit-export status` is
`ok` with head 95 and no pending batch. The seven-digit rows were sealed in a batch of
their own, so no batch has yet mixed digit counts. A mixed batch is possible at the
next boundary (ten-million transactions) or whenever a batch straddles one, and would
stop the export at `regenerate`, which the lag alert would then report. The fix reaches
the VPS only when a revision containing it is activated; that needs the owner's
approval and was not done.

## Not claimed and open

- **Alert delivery and the off-host outage check:** healthchecks.io delivery is
  evidenced for all three checks from two timer cycles each, and the failure path was
  exercised manually. The UptimeRobot probe is evidenced continuous from outside the
  host (472 probes, 0 gaps over 39.96 h). Still open: no *automatically* raised failure
  has been received from either service, no UptimeRobot alert has fired, the
  missing-heartbeat alert is untested. The owner confirmed receipt of an alert email
  on 1 December 2026 (above).
- **Shared key:** one B2 key covers backups and audit evidence. It can read,
  overwrite and delete both, and root on the VPS holds it.
- **Detection, not prevention:** without Object Lock or WORM, deleting off-host
  audit objects is detected (`verify`, compared against the local checkpoints),
  not prevented.
- **Same-host key:** the checkpoint key is on the same host, so root can re-seal a
  forged chain consistently. Only a divergence between the local and off-host
  copies shows it, and a root attacker can change both.
- **Shared database identity:** the exporter runs as `aegis_worker`, not a
  dedicated role, and the worker therefore also gained read access to the
  minimized audit columns.
- **Loss window:** everything after the last confirmed batch, normally at most five
  minutes plus any outage. It is visible as lag and alerted after 15 minutes.
- **Not monitored:** suspicious authentication, CPU and memory, and the in-process
  access-log drop counter.
- **Fixture-only tamper tests:** crash, retry and tamper behaviour was proved
  against the fixture server only. The live B2 evidence covers successful export,
  read-back and verification.
- **Off-host retention:** proven only at the boundary in the fixture. The first
  live expiry will happen 90 days after the oldest exported row.
