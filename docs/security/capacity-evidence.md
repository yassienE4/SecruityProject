# Capacity and recovery objectives: evidence

**Ticket:** GitHub #32, Aegis 31/34. **Traceability:** B26; E19, E20 and E21 are
mapping references, not passed checkpoints. **Date:** 4 December 2026.
**Reviewer:** none independent. The agent built the tooling and ran every
measurement below. **Release measured:** `ee0ed85a9870` on the Contabo demo VPS
(`https://aegis.194-163-179-150.sslip.io`), synthetic data only. **Tooling:** the
runs used the uncommitted tooling on top of `a8ac91d` (the `toolRevision` in each
summary). `full1` ran the version before the upload-executor fix described
below, and `uploads1` ran the committed version. The runner's later cleanup and
validation hardening changed no measured behaviour.

**Authorization.** The owner authorized one full run on 4 December 2026, plus a
fix-and-retest: 50 demo sessions, about 10 requests per second, a 2-minute warmup,
a 15-minute steady phase and five simultaneous 20 MiB uploads, with read-only host
sampling. The same day the owner chose to run k6 **on the VPS itself**, because the
network path from the operator's workstation was losing packets (see
[Client location](#client-location)).

## Result in one table

| Criterion | Result |
| --- | --- |
| 500 scoped synthetic accounts; 50 active sessions in the frozen mix | Dataset present (Simpsons University, #37). **49 of 50** sessions authenticated; one never got past the password step (F32-04). Realized mix 61.0 / 25.1 / 13.9 % against 60 / 25 / 15 %. Writes are 1.1 points short: the think-time arithmetic ignores response time, and the instructors' cycle lengthens proportionally more as latency rises. Recorded as a deviation, not corrected afterwards |
| Dataset, client location, revision, warmup, think time, rate, 15-minute steady phase | Recorded below and in `docs/security/capacity/full1-summary.json` |
| Five simultaneous bounded 20 MiB uploads | **Not met.** In `uploads1`, 1 of 5 was accepted. The edge WAF ran out of body-buffer space (F32-03) |
| Ordinary p50/p95/p99, throughput, failures, saturation; p95 ≤ 1 s | **Not met.** Steady-phase ordinary p95 **5.54 s**, 202 of 6,710 requests failed (3.0 %), 7.46 requests per second. Every endpoint's p95 exceeds 1 s (F32-01, F32-02) |
| Scanner queue wait and duration, worker concurrency, CPU/RAM/disk, uploads reported separately | Reported below. Observed scan concurrency is 1. There is no scan-latency guarantee |
| Backup consistency-point age against RPO ≤ 24 h | Point age at measurement **10.7 h**: met at that instant. The approved daily schedule cannot keep every point under 24 h, and the stale alarm fires at 26 h (F32-05) |
| Complete restore drill against conditional RTO ≤ 4 h | **Not measured.** No clean-host drill exists (#30, owner decision of 1 December 2026). This is a disclosed limitation, not a pass |
| Failed targets documented with remediation and retest, without silent changes | Findings F32-01 to F32-06 below. **No remediation was applied.** Each needs an owner decision. No workload, architecture or measurement exclusion was changed to improve a number |
| No HA/SLA promise for a single host | None is made. One VPS, no redundancy, shared with the owner's other workloads |

## Setup

| Item | Value |
| --- | --- |
| Dataset | Simpsons University synthetic demo (#37): 500 accounts (440 students, 60 staff), 8 offerings |
| Sessions | 44 student readers, 6 instructor authors (the demo has exactly six instructors, the only role allowed to author announcements; the authorization was written for 42 + 8). 5 more students upload |
| Endpoint classes | This run's reading of the frozen mix: "materials/assignment reads" are material list/detail/download, assignment list/detail and the student's own history for one assignment; "own-grade/announcement reads" are own results, own submissions and announcement list/detail; "ordinary authorized writes" are draft announcement edits. Students have no ordinary write in Aegis other than a submission, which is an upload and is measured separately, so the writes are one staff endpoint |
| Workload | Readers: 60/85 materials and assignment reads, 25/85 own grades, own submissions and announcement reads. Authors: edit one unpublished `Capacity run … synthetic draft` announcement each (`POST /api/announcements/:id/update`, transactional and audited). Identifier reads use what the session can see; students who see no material or announcement fall back to the list endpoints |
| Think time | Students uniform 3–7 s; instructors uniform 1.9–5.9 s, chosen so writes are 15 % of the aggregate (6/3.9 ÷ (6/3.9 + 44/5) = 0.149). The realized mix is measured, not assumed |
| Phases | Warmup 120 s (staggered logins over the first 90 s, then discovery reads). Steady 900 s, 13:15:50 to 13:30:50 UTC. Uploads 30 s after the steady phase in `full1`, retested alone in `uploads1` |
| Request rate | 7.46 ordinary requests per second achieved in the steady phase. This is a closed model: when the server slows down, the request rate falls with it |
| Load generator | k6 2.4.0 (`grafana/k6@sha256:d41bb79c…a7a276`) in a container on the VPS: host network, 1 CPU, 1.5 GiB cap. It enters through the public edge (TLS, Coraza WAF, Next proxy, API), the same path a browser uses. All requests share one source address, so the per-source login throttles apply as they would behind one campus NAT |
| Environment | Contabo Cloud VPS, 6 vCPU, 11.7 GiB RAM. Container caps: API 2 CPU / 1 GiB, Postgres 2 CPU / 1.5 GiB, edge 1 CPU / 512 MiB, web 2 CPU / 768 MiB, worker 1 CPU / 512 MiB, ClamAV 2 CPU / 3 GiB. The host also runs the owner's other workloads, which were not paused or measured |

### Client location

The first two smoke runs used k6 on the operator's workstation. During them, the
path to the VPS lost **45 % and then 93 %** of ICMP packets, and fresh TCP
connections to ports 22 and 443 timed out. Over the same period, packets to
1.1.1.1 and to the VPS's gateway were not lost. The VPS showed no drops:
fail2ban had no bans that day, conntrack held 27 of 262,144 entries, and eth0 had
no errors. Those runs measure the network path, not Aegis, so they are discarded.
The co-located generator removes the network path. It also uses VPS CPU (mean 0.28
of a core, peak 1.37, sampled with the other containers) and leaves out the
real internet round trip, which the workstation measured at about 70 ms when
packets got through.

### Runs that are not evidence

- `smoke1` to `smoke3`: wiring checks. `smoke1` and `smoke2` were affected by the
  lossy client path. `smoke2` and `smoke3` also hit a **tooling defect**: k6
  empties each VU's cookie jar at the start of every iteration by default, so
  every session lost its cookie after one request, and the server correctly
  answered 403. The script now sets `noCookiesReset: true`. None of the 403s were
  server faults.
- `smoke4`: the first valid wiring check (1-minute steady phase, p95 3.92 s,
  12 of 397 failed). Its login failures came from my earlier runs exhausting
  the per-account factor bucket (10 attempts per 15 minutes). `full1` started
  after every attempt bucket had expired.
- `full1` uploads: only 2 of the 5 upload VUs ran. The `per-vu-iterations`
  executor does not number iterations 0–4, so three VUs found no actor. The script
  now uses `shared-iterations`, and the uploads were rerun alone as `uploads1`.

## Ordinary endpoints, steady phase (`full1`)

Every steady-phase ordinary request counts, including failed and slow ones.
Percentiles use the nearest-rank method.

| Endpoint | Class | Requests | Failed | p50 s | p95 s | p99 s | Max s | Req/s | Statuses |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /api/announcements` | own-grades-announcements | 459 | 19 | 0.81 | 5.34 | 9.14 | 12.64 | 0.51 | 200: 440, 500: 19 |
| `GET /api/announcements/:id` | own-grades-announcements | 338 | 7 | 0.79 | 5.49 | 9.82 | 13.89 | 0.376 | 200: 331, 500: 7 |
| `GET /api/assignments` | materials-assignments | 703 | 19 | 0.89 | 5.69 | 9.39 | 14.22 | 0.781 | 200: 684, 500: 19 |
| `GET /api/assignments/:id` | materials-assignments | 701 | 18 | 0.86 | 5.29 | 9.22 | 13.05 | 0.779 | 200: 683, 500: 18 |
| `GET /api/grades/results` | own-grades-announcements | 427 | 15 | 1.00 | 6.10 | 9.31 | 13.98 | 0.474 | 200: 412, 500: 15 |
| `GET /api/materials` | materials-assignments | 702 | 20 | 0.78 | 5.03 | 8.94 | 12.77 | 0.78 | 200: 682, 500: 20 |
| `GET /api/materials/:id` | materials-assignments | 647 | 21 | 0.89 | 6.17 | 12.33 | 13.93 | 0.719 | 200: 626, 500: 21 |
| `GET /api/materials/:id/download` | materials-assignments | 632 | 17 | 0.82 | 5.21 | 8.88 | 12.91 | 0.702 | 200: 615, 500: 17 |
| `GET /api/submissions` | own-grades-announcements | 463 | 18 | 1.00 | 5.57 | 10.06 | 12.78 | 0.514 | 200: 445, 500: 18 |
| `GET /api/submissions/:assignmentId` | materials-assignments | 705 | 17 | 0.95 | 5.69 | 8.77 | 16.12 | 0.783 | 200: 688, 500: 17 |
| `POST /api/announcements/:id/update` | write | 933 | 31 | 0.97 | 5.32 | 8.78 | 13.34 | 1.037 | 201: 902, 500: 24, 502: 7 |
| **All ordinary** | mix | **6,710** | **202** | 0.89 | **5.54** | 9.73 | 16.12 | 7.456 | |

Per steady minute, p95 ranged from 2.4 s to 12.5 s. Failures clustered in the
minutes starting 13:17 (65), 13:20 (19), 13:25 (34), 13:26 (23) and 13:30 (40).

Per-minute figures come from `.local/capacity/full1/operator-notes.md`, derived
from the k6 stream with an approximate per-minute rank.

Sign-in is reported apart from the ordinary target. During the steady phase,
sessions re-establishing themselves made 100 login-class requests (43 failed) and
10 discovery (`setup`) reads. Those are outside the ordinary set, and the share is
small: 110 against 6,710. Warmup requests (logins and
discovery): 758, of which 61 failed, p50 1.27 s, p95 8.32 s. Login-class requests
over the whole run: 375, of which 61 failed, p95 8.05 s.

## Host and containers (`full1`)

206 samples about every 9 s from 13:13:54 to 13:46:17 (`docker stats` sampling
is slower than the 5 s requested). Peak host memory was 3,626 of 11,960 MiB.
Disk peaked at 42 % on `/` and 1 % on `/srv/aegis-data`. The **load average peaked
at 10.23** on 6 vCPUs.

| Container | CPU mean % | CPU peak % | Memory peak MiB / limit |
| --- | ---: | ---: | --- |
| API | 58.7 | 316.2 | 260 / 1,024 |
| Postgres | 67.0 | 306.9 | 125 / 1,536 |
| Edge (Caddy, Coraza) | 27.7 | 155.8 | 170 / 512 |
| Web (Next) | 25.4 | 260.3 | 320 / 768 |
| Worker | 12.2 | 163.9 | 89 / 512 |
| ClamAV | 2.2 | 70.6 | 979 / 3,072 |
| k6 (load generator) | 28.2 | 136.8 | 154 / 1,536 |
| Audit export (each 5-minute run) | 23–153 | up to 212 | about 130 / 512 |

`docker stats` peaks above a container's CPU cap are momentary sampling artifacts.
No container reached 90 % of its memory limit. The averages show no single
container pinned at its cap. The load average and the sampled container CPU
together exceed what Aegis alone used, so the owner's other workloads are a
confounder this run cannot separate.

## Uploads and scanning

| Run | Uploads | Accepted | Receipt time | Dispatch | Queue wait | Scan | Receipt to verdict |
| --- | ---: | ---: | --- | --- | --- | --- | --- |
| `full1` (2 VUs ran) | 2 | 2 | 15.6 s, 16.3 s | 3.6 s, 3.5 s | 1.9 s, **14.9 s** | 12.7 s, 6.1 s | 17.9 s, 24.5 s |
| `uploads1` (5 at once) | 5 | **1** | 7.1 s | 0.8 s | 1.0 s | 4.6 s | 6.4 s |

Both upload measurements ran **without concurrent ordinary load**, by design (the
five uploads follow the steady phase), so the receipt and scan times are an
unloaded best case. They do not show uploads during a busy period.

Every accepted upload was scanned `CLEAN` by the real ClamAV daemon, at 20,971,520
bytes each, with one scan attempt. The worker takes **one scan at a time**
(`batchSize: 1`), and the observed maximum concurrency was 1. In `full1` the second
upload waited 14.9 s for the first scan. Five accepted uploads would queue about
five scan durations deep. There is no scan-latency target, so none is claimed.

In `uploads1` the other four failed at the edge, not in the application. One got
`500` and three got `400`. The edge log shows Coraza's
`Failed to process request body … write /tmp/crzmp…: no space left on device`,
followed by a WAF rule violation. None of the four reached the API, so no partial
attempt was recorded.

## Recovery objectives

**RPO.** `aegis backup status` at 13:46 UTC: `OK: snapshot 66f81c002779 point
2026-12-04T03:02:44Z age 10.7h files 44`. The point age is within 24 h at that
instant. The owner-approved timer runs daily at 03:00 UTC with up to 10 minutes of
random delay, so just before each run the newest point is about 24 h old plus the
delay and run time. The worst case therefore slightly exceeds 24 h every day, and
`aegis backup status` only reports stale after 26 h (F32-05). #30's rehearsal
measured 12.55 h at one instant (restore-evidence.md).

**RTO.** Not measured. The clean-host drill was not run, and by the owner's decision
of 1 December 2026 it will not be ([restore-evidence.md](restore-evidence.md)). The
3.6-minute rehearsal figure there is a data-path time on the same host, not an RTO.
The four-hour target stays an unverified target.

## Findings

None is remediated. Each remediation changes architecture, configuration or a
persistent schedule, so each needs the owner's approval and a retest with this
tooling. The proposals are starting points, not measured fixes.

| ID | Finding | Evidence | Proposed remediation (needs approval) |
| --- | --- | --- | --- |
| F32-01 | Ordinary p95 5.54 s against ≤ 1 s, at only 7.5 requests per second; every endpoint misses | Table above | Profile the request path under load before changing anything. Candidates: the API's Postgres pool (`max: 5` in `database.service.ts`, `max: 3` for sessions), which every guarded request uses twice (guard plus service transaction); the audit export's CPU every 5 minutes; and isolating the shared host's other workloads during measurement |
| F32-02 | 3.0 % of ordinary requests failed with 500 (195) or 502 (7). The API logs only `request.failed` with no cause | Statuses above; failures cluster in the same minutes as the audit-export runs | Log a non-sensitive error class for 500s (for example a Prisma error code), then retest. The correlation with the audit export is not proven causation |
| F32-03 | Five simultaneous 20 MiB uploads: four refused at the edge because Coraza spills request bodies over 1 MiB to a **128 MiB tmpfs** that fills up | `uploads1`; edge log | Size the edge body spool for five bounded uploads plus overhead: a larger or disk-backed `/tmp`. The tmpfs counts against the 512 MiB memory limit, so raising it means raising that limit or using disk. Keep the WAF on uploads; no upload bypass |
| F32-04 | Concurrent sign-in from one source is refused rather than queued: 20 password denials and 28 consequent factor denials; one of 50 sessions never authenticated | Audit counts 13:13:50–13:31:30 | Argon2 verification is capped at 2 active and 32 queued with a 5 s wait (`passwords.ts`). Login bursts at term start would hit it. Decide whether to raise the cap, add capacity or accept refusal with a retry message |
| F32-05 | The daily backup cannot hold every consistency point under 24 h, and the stale alarm is set at 26 h | Timer and `aegis-backup` default `AEGIS_BACKUP_MAX_AGE_HOURS=26` | The specification proposed a 12-hour schedule for exactly this margin. Either approve it, or record that the RPO is 24 h plus delay and run time and align the alarm with that |
| F32-06 | Side finding: the edge access log records the `X-Csrf-Token` request header in full | Edge log entries for `/api/auth/*` | Redact it in the Caddy log config, as cookies already are. The token is session-bound, but the specification excludes session secrets from logs |

## Reproduce

```sh
# Needs the owner's authorization for the run, SSH as `contabo`, Docker locally.
pnpm capacity:run <run-id>          # full: 120 s warmup, 900 s steady, five uploads
pnpm capacity:run <run-id> smoke    # 60 s + 60 s, no uploads
pnpm capacity:run <run-id> uploads  # the five simultaneous uploads alone
pnpm capacity:report .local/capacity/<run-id>
```

The runner copies the demo credential file from the encrypted volume only long
enough to select actors. The actor file (0600, git-ignored) is staged in a
root-only directory on the encrypted volume and removed after the run. It samples
the host read-only, reads scan timings with `infra/capacity/scan-timings.sql`, and
records `aegis backup status`. A run leaves six `Capacity run … synthetic draft`
announcements (reused by later runs), submission attempts for the uploads, and
their audit rows. After these runs the k6 image was removed from the VPS
(4 December 2026), and no staging directory or k6 container remains. A retest pulls
the pinned digest again.

## Artifacts

- `.local/capacity/full1/summary.json`: the full run, committed as
  [capacity/full1-summary.json](capacity/full1-summary.json).
- `.local/capacity/uploads1/summary.json`: the upload retest, committed as
  [capacity/uploads1-summary.json](capacity/uploads1-summary.json).
- `.local/capacity/full1/k6.ndjson`, `.local/capacity/full1/host.ndjson`,
  `.local/capacity/full1/scans.json`, `.local/capacity/full1/backup-status.txt`.
- `.local/capacity/uploads1/k6.ndjson`, `.local/capacity/uploads1/scans.json`.
- `.local/capacity/full1/operator-notes.md`: client packet loss, audit counts,
  the edge's Coraza messages, the backup schedule and the per-minute series.
- `.local/capacity/smoke4/summary.json`: the discarded wiring check, kept for the
  record.

The raw k6 stream has templated endpoint names and no URLs, identifiers,
credentials or tokens. The actor files contain synthetic passwords and are not
recorded here.
