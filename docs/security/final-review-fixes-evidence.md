# Final cross-cutting review fixes — local evidence

**Ticket:** post-run review pass over the integration branch, applying the verified items in
`aegis-orchestration/notes/code-review-backlog.md`. **Traceability:** B01, B2x follow-ups; references the
#24 and #25 slices whose code this pass corrects. **Date:** 30 October 2026. Local synthetic data only.

## Preconditions and revision

Base is integration tip `1505b15` on branch `review/final-fixes`. The review batch changes no schema, no
route and no permission rule: one cache-key defect, one scope-picker defect, one coverage gap, one
convention audit. Authorization is the same local-synthetic scope; no purchase, provider provisioning,
deployment, real-user access or persistent schedule was performed, and no issue was closed.

Every item below was re-verified by reading the current code before being changed. Two proposed fixes in
the review notes were **rejected as misdiagnosed** and are recorded as such, not silently dropped.

## What changed, and what was confirmed correct

| # | Item | Verdict | Change |
| --- | --- | --- | --- |
| 1 | `keyring.ts` cached key **material** on `mtimeMs`+`size` | real defect | cache key is now a SHA-256 of the file bytes |
| 2 | `PrivilegesService` scope picker truncated/reordered | real defect | organisations uncapped and ordered; offerings ordered with a reported ceiling |
| 3 | Storage-guard escalation arm had no coverage | coverage gap | unit assertions added; runtime predicate **unchanged** |
| 4 | Pre-hydration `GET` credential leak convention | one non-compliant form | `method="post"` added to `/mfa`; test route list extended |
| 5 | WAF tuning 9002 include ordering | already correct | none |
| 6 | Migration prefix collisions | harmless | none; names confirmed unique, set applied twice |

### 1. Keyring cache (real defect)

`fileCache` stored the built `Keyring`, `material` included, and returned it whenever `mtimeMs` and `size`
matched. A same-size rewrite inside one mtime tick therefore served the **previous** material from memory:
no error, no log. The documented rotation procedure is append-only, which makes this look safe, but its
step 4 removes retired versions once no row references them, and deleting an entry is precisely a
content-shrinking in-place edit. A key the operator retired would keep signing and decrypting.

The integration test recorded the constraint rather than disproving it ("Distinct mtime is required for the
cache key") and rewrote via `rmSync`. It now rewrites in place. The loader reads the bytes, hashes them and
reuses the parsed registry only on a digest match; parsing is what the cache saves, not the read. The
owner-only mode check, regular-file check, invalid-JSON refusal and duplicate/reuse refusals are unchanged
and still run before the cache lookup.

Coverage: a same-byte-length, same-mtime rotation is observed without `rmSync` and without
`resetKeyringCache()` (including that the retired version is gone from memory), and a second test asserts an
unchanged file is returned by **identity**, so the fix cannot silently disable the cache.

### 2. Privilege scope picker (real defect, pre-dates this run at `653cbbe`)

`context()` built the picker with `ORDER BY id LIMIT 100` for organisations and a bare `LIMIT 100` with **no**
`ORDER BY` for offerings. Both are pickers, not authority checks — the write path re-validates the chosen
scope in `eligible()` — so truncation never granted anything. It did silently hide legitimate options: a
university-scoped approver could not select an organisation past the hundredth, and which offerings survived
the cap was not stable across two calls with unchanged data.

Organisations are now ordered by `label, id` and no longer cut, because that query is already gated by the
"acting user holds a UNIVERSITY delegation" boolean. Offerings keep a bound per delegation, ordered by id,
with an explicit `offeringScopeCeiling = 5000` and a `privileges.scope-picker.truncated` warning when it is
reached, so a future large catalogue loses options visibly rather than silently. No pagination was added
because the UI does not page.

Coverage: a new test seeds 120 organisations under a UNIVERSITY delegation and asserts every one is offered
(the pre-existing inclusion test seeded one, which is why the cap was never caught); a second asserts
repeated calls return an identical offering order. Both were run **red** against the old query before the
fix — the >100 case fails, the ordering case does not, which is consistent with the analysis.

**This also resolves the intermittently failing `privileges.spec.ts` case.** The #21 implementer saw the
"includes organization scopes authorized by a university delegation" assertion fail once and pass on two
later runs. It is not a flake: `seedOrgUnit()` inserts one organisation per call, several specs call it
from `beforeEach`, and nothing truncates `permission_organization`, so the table accumulates to roughly
309 rows across a run (measured in `docs/security/edge-integration-evidence.md`). Against that table the
same `LIMIT 100` query selected a low random UUID and omitted a high one. The failing assertion was
sampling a truncated list, so the fix is the query, not the test — the assertion was always correct.

### 3. Storage-guard predicate (rejected fix, coverage added)

The review suggestion was to require both `AEGIS_STORAGE_GUARD=local-plaintext-exception` **and**
`AEGIS_DISPOSABLE_TEST_DATABASE=1`. **Not applied.** `.env` (local dev) sets only the guard flag and
`.env.test` sets only the disposable marker, so the AND would break `pnpm dev` and force a
"throwaway database" marker into a long-lived file — a marker whose whole meaning is the opposite. The arms
are distinct on purpose and the real barrier is `APP_MODE: z.literal('local')`.

The genuine gap was coverage. Unit assertions now pin that the disposable marker alone does not downgrade
the guard outside `NODE_ENV=test` (development, production, staging, unset), that test mode without the
marker is still `verify`, that a non-literal marker value is not the marker, that no unrecognised guard
value is promoted to the exception, and that both legitimate arms still return it. Applying the rejected
AND-only predicate fails three of those assertions, so a future "tightening" cannot land unnoticed.

### 4. Hydration convention audit (one form fixed)

Every `<form>` under `apps/web/app/**` was enumerated and read:

- `method="post"` **and** a hydration gate: `/sign-in`, `/invitations`, `/announcements`, `/privacy`,
  `/grades`, `/reports` (`useHydrated()`), and `/activate`, `/recovery/complete` (a `ready` flag set in the
  same effect that installs the handler).
- Mutation forms that only exist after a client fetch resolves (`catalog`, `assignments`, `enrollment`,
  `materials`, `privileges`, `private-files`, `submissions`, `recovery` lifecycle) are never in the
  server-rendered HTML, so no native submit can reach them. These carry `onSubmit` with `preventDefault` and
  a `fieldset disabled={busy}`.
- `/results`, `/reports` list views, `/amendments` have no credential form; `/grades` was already compliant.

**One credential form was non-compliant**: `/mfa`'s second-factor form had no `method` attribute. It is not
in the server HTML today (`pending` only becomes true after the session probe resolves), so there was no
live leak, but it is a credential form and the attribute was only absent by luck. `method="post"` added with
the reasoning recorded at the markup.

`tests/browser/edge.spec.ts` now also walks `/activate` and `/recovery/complete` — real server-rendered
password forms the previous route list never covered — counts `code` as a sensitive field so a one-time
factor cannot leak either, and includes `/mfa` to pin the invariant for that markup (asserting nothing
today, and the comment says so).

### 5. WAF tuning 9002 ordering (confirmed correct)

Read and agreed, no change. `infra/edge/Caddyfile` includes `/etc/coraza/crs-tuning.conf` between
`crs-setup.conf.example` and `rules/*.conf` in **both** listeners (`:8080` at lines 113/117/118 and
`https://localhost:8443` at 161/162/163), which is what the tuning file's own header requires: every `ctl:`
there is phase-1 and only affects rules evaluated afterwards. Tuning 9002 is narrow in five ways
(`REQUEST_FILENAME` only, `GET` only, a bracketed chunk-name pattern, `.js|.css|.map`, `nolog`).

The proof is behavioural, which is the right layer: `scripts/edge-checks.mjs` fetches every `<script src>`
out of the real rendered document and asserts none is refused (a misplaced include fails this), and asserts
the paired attacks — `/_next/static/$(id).js`, `/_next/static/chunks/[turbopack].$(id).js`, a traversal
under the static prefix and an argument payload on an allowed chunk path — are still 403 (a widened tune
fails those). A grep of the include order would duplicate the behaviour and still miss a tuning file that
loaded in the right place with the wrong effect, so it was not added.

### 6. Migration prefixes (confirmed harmless)

`202610300001_{catalog,recovery_lifecycle,totp_key_id}`, `202610310001_{announcement,enrollment}` and
`202611020001_{material,notification_lifecycle}` share a timestamp prefix. Full directory names are unique
(22 migrations, zero duplicates) and the runner applies the whole set twice, which is how Prisma records
them. Renaming an applied migration changes its `_prisma_migrations.migration_name`, so this was left alone.

## Recorded validation

| Command | Expected | Actual | Artifact |
| --- | --- | --- | --- |
| `pnpm test` | 382 baseline, additions only | **385** unit, 26 suites passed (+2 keyring, +1 storage guard) | `.local/review-fixes-unit.log` |
| `pnpm test:integration` | 302 baseline, additions only | **304** passed, 20 suites (+2 privilege picker); queue/outage probes passed | `.local/review-fixes-integration.log` |
| `pnpm test:e2e` | 27 baseline, no retargeting | **27** passed | `.local/review-fixes-e2e.log` |
| `pnpm typecheck` | pass | API and web passed | `.local/review-fixes-typecheck.log` |
| `pnpm build` | pass | API compilation and optimized Next build passed | `.local/review-fixes-build.log` |
| `pnpm format:check` | pass | all matched files pass | `.local/review-fixes-format.log` |
| `pnpm test:web` / `pnpm test:local-scripts` / `pnpm check:acceptance` | pass | 27 / 15 passed; acceptance map valid | same log |

Red-first evidence: the keyring in-place-rotation test fails on the old loader
(`expect(reloaded).not.toBe(first)`); the >100-organisation test fails on the old query (verified by
temporarily restoring it); the rejected AND-only storage predicate fails three guard assertions.

Existing assertions were not weakened, skipped or retargeted. The one pre-existing integration case that
was edited (`reads a rotated keyring from disk without a restart`) is **strengthened**: it no longer needs
`rmSync` to force a distinct mtime, so it now proves invalidation instead of working around it.

## Open findings and not claimed

1. **Scope picker ceiling is a judgement, not a measurement.** 5000 offerings is unreachable for the
   synthetic catalogue and comfortably beyond any realistic single-approver fan-out, but no real
   institution's size was consulted. It reports by log line only; there is no metric, alert or UI affordance
   when it is hit, so a deployment that reaches it still needs an operator reading the logs.
2. **Organisation list is now unbounded.** Correct for the gate it has (one boolean, one organisation table),
   but a pathological institution with tens of thousands of units would make `GET /api/privileges` a large
   response. That is a known, accepted trade for removing a silent omission; it is not measured at scale.
3. **Keyring cache still guarantees nothing about concurrent reads.** The digest is computed from a single
   `readFileSync`, so a writer that replaces the file between `statSync` and `readFileSync` yields the new
   content (correct) — but a partial write observed mid-flight produces the invalid-JSON refusal, which is
   fail-closed by design, not a torn read that silently succeeds. Atomic replace (`rename`) remains the
   operator's responsibility and is documented in the rotation procedure.
4. **The hydration fix on `/mfa` is invariant-pinning only.** No live pre-hydration leak existed there
   before this pass, so the new route entry asserts the markup, not a demonstrated vulnerability.
5. **Still no independent review or human approval.** Reviewer identity: implementation agent (this session),
   applying verdicts already recorded by the orchestration review. No independent human, security or
   institutional approval is claimed, and the #25 open gates (real Linux boot ordering, host-root
   resistance, independent custody) remain open.
6. **Migration prefixes remain colliding.** Harmless and deliberate; the readability cost is unchanged and
   recorded here so the next reader does not mistake it for breakage.
