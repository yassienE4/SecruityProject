# Integrated local edge and browser boundary — evidence

**Ticket:** GitHub #24, Aegis 23/34. **Traceability:** B01/B21; E03/E09/E13/E14/E15/E21 are mapping references, not completed assessment checkpoints. **Date:** 30 October 2026. Local synthetic data only.

## Preconditions and revision

The live issue description, comments, labels and native blocked-by relationship were inspected before implementation. Its blockers — #7 (browser sessions/CSRF/Next proxy) and #13 (private PDF intake) — are implemented on the integration tip. No tracker status is inferred from a label or from the downstream Linear link. Nothing here closes an issue, pushes a branch or touches `master`.

Base commit: `d038833` (`integration/aegis-lms` tip at the start of work). `integration/aegis-lms` was merged into `ticket/issue-24` before the final validation run; the merge was additive (the other side only appended controller/route rows, test files and README/`local-foundation` prose) and every conflicting region was kept on both sides.

Environment: Darwin arm64, Node `24.22.2`, pnpm `10.34.7`, Docker Desktop. Disposable PostgreSQL 18 and Mailpit on the fixed foundation ports `127.0.0.1:55433`/`127.0.0.1:58025`, `.env.test`, `NODE_ENV=test`, `AEGIS_DISPOSABLE_TEST_DATABASE=1`. Every command below that binds those ports was run under the machine-wide `/Users/yassien/Documents/Uni/Secruity/aegis-orchestration/bin/test-lock.mjs` wrapper, because two worktrees otherwise collide on the shared fixture.

## Pinned edge build

The edge is a real container built from `infra/edge/Dockerfile`; it is never emulated in-process. Every input is pinned twice — immutable tag _and_ digest or content checksum — so the connector/engine/rule combination cannot drift between builds. `latest` appears nowhere.

| Component                 | Pin                                                                                            | Verification                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Build base                | `golang:1.26.9-alpine@sha256:3082400e369fa24d5fc60bca20edab3f6d604e0c5a690ec66b295eff4dd87ade` | digest                                                                                           |
| Runtime base              | `caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f`  | digest                                                                                           |
| Caddy                     | `2.11.7` (built with xcaddy `v0.4.7`)                                                          | module pin                                                                                       |
| Coraza connector          | `github.com/corazawaf/coraza-caddy/v2@v2.6.2`                                                  | module pin                                                                                       |
| Coraza engine             | `github.com/corazawaf/coraza/v3@v3.8.1`                                                        | module pin                                                                                       |
| OWASP CRS                 | `4.30.0`                                                                                       | SHA-256 `a4bb3688ef6205b64471a9ccbf0d7b024eb8edf39b97c6f6c0006e7a948f8550` checked before unpack |
| `coraza.conf-recommended` | from `coraza v3.8.1`                                                                           | SHA-256 `372f7fde584115d9192d46023e9debd4cd59b62c30e9ca0eddc59bc1d1e63891`                       |

Integrated image `aegis-edge-integrated:local` at the validated revision: `sha256:65243fcb574912672bf471fcc26c8bf5fef019755c78230feea4f68ce68a97e6` (arm64-native; no `--platform` emulation is used, unlike the `linux/amd64` ClamAV test image from #13).

The runtime posture mirrors the spike and the encrypted-runtime rehearsal: `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user 65534:65534`, a `160m` `noexec,nosuid,nodev` tmpfs for Coraza's request-body spill, `--memory 512m`, `--pids-limit 64`, `--cpus 1`, and `admin off`. The container name is ticket-unique (`aegis-issue24-edge`) and every entry point removes it on all exit paths, so a crashed run cannot hold the shared loopback ports.

## Implemented boundary

**One intended origin.** `http://127.0.0.1:3000` is published by the edge. Next.js moved to `:3100` and Nest stays on `:3001`; neither is a browser-facing listener in the intended topology. `scripts/dev.mjs` starts the edge first and then the real trio, and `playwright.config.ts`/`tests/browser/*.spec.ts` already address `:3000`, so the entire existing browser suite now traverses the edge rather than a synthetic responder. `AEGIS_SKIP_EDGE=1` exists only for debugging an application-only stack and is never used by an evidence run.

**WAF ordering.** `infra/edge/Caddyfile` uses an explicit `route {}` rather than implicit directive ordering. With implicit ordering Caddy sorts `header` _after_ `coraza_waf`, so a Coraza 403 reached the browser with no CSP and no `nosniff` at all — a miss that the happy path hides. The explicit route makes response hygiene wrap the WAF, so a _refused_ request still carries the documented header set.

**Header ownership, with no contradictory duplicates.** Caddy owns HSTS on the TLS listener and a `?Header` (set-only-if-absent) CSP for responses it generates itself, such as its own error pages. Next `apps/web/proxy.ts` owns the per-request nonce CSP for documents, because only it knows the nonce its bootstrap scripts carry. Nest owns the attachment download sandbox CSP. Because the edge only ever sets a value when one is absent, exactly one policy reaches the browser in each case; `scripts/edge-checks.mjs` asserts the count is exactly 1 for a document and ≤ 1 for an API response, and that a blocked request's 403 also carries exactly one.

**Trusted-proxy boundary.** Express' `trust proxy` stays `false`: it treats the whole `X-Forwarded-For` chain as trustworthy, so a client able to reach the API could prepend a forged hop. Instead `apps/api/src/client-address.ts` requires **two** independent conditions before a client address is believed: the TCP peer must be a configured literal edge address, **and** the request must carry the per-deployment `X-Aegis-Edge-Token`, compared in constant time. On this machine Next and any local process share `127.0.0.1`, so the peer condition alone cannot separate them; the token is what makes the edge distinguishable from a client that merely claims to be the edge. An absent token means "trust nothing", never "trust everyone".

The middleware deletes every spoofable header (`X-Forwarded-For/Host/Proto/Port`, `X-Real-IP`, `X-Client-IP`, `Client-IP`, `True-Client-IP`, `X-Original-Forwarded-For`, `Forwarded`, `X-Original-URL`, `X-Rewrite-URL`) on every request, then re-adds a single attestation header only when both conditions hold. It installs before helmet, session and the throttles, and shadows Express' `ip` prototype getter with an own property so no later reader can re-derive a different answer from a header. The trust list accepts literal IPs only — no CIDR — so `0.0.0.0/0` cannot be written by accident. The local value is `127.0.0.1` because the API's peer is Next on loopback, not the container bridge.

Caddy is the outer half: no `trusted_proxies` are configured (the block is `static` with no entries), so Caddy trusts no peer's inbound forwarded headers and **replaces** `X-Forwarded-For/Proto/Host` rather than appending. It also deletes the aliases it does not know about, and sets `X-Aegis-Client-Address` from `{remote_host}` (the address Caddy measured) and `X-Aegis-Edge-Token` from `{env.AEGIS_EDGE_TOKEN}` (a deployment secret that never travels toward the browser).

Next is explicitly _not_ a trust boundary. `edgeAttestation()` in `apps/web/app/api/[...path]/route.ts` re-presents the _configured_ secret — not the client-supplied string — only when the presented token matches, so a request that reaches Next directly, or a forged header, is dropped and Nest falls back to the measured TCP peer.

**Upload envelope.** #13 documents 20 MiB per file plus a 1 MiB multipart-framing budget, for a 21 MiB (22 020 096-byte) whole-request ceiling. The edge enforces that exact number, and only that number: `SecRequestBodyLimit 22020096` with `SecRequestBodyLimitAction Reject`, so it refuses a body it could not fully inspect rather than silently inspecting a prefix. `SecRequestBodyInMemoryLimit` is deliberately 1 MiB so a large body spills to the tmpfs instead of being held in the 512 MiB container.

The ceiling is enforced by **Coraza, not by Caddy's `request_body` middleware**, for a concrete reason found during implementation: with `request_body` in front, `http.MaxBytesReader` raises a typed 413 that Coraza re-wraps as an opaque error and the client received `500 "failed to append request body"` — a wrong answer for a client that simply sent too much. `request_body` was therefore removed from both listeners. Coraza's own limit produces the clean refusal, and a `handle_errors` block normalises any remaining 413 back to 413.

There is no path-, content-type- or size-based immunity from inspection. No rule is disabled for the upload route and no "upload bypass" exists: the small and full-size multipart uploads are inspected exactly like any other body.

**Protocol and transport.** `auto_https disable_redirects` (not `auto_https off`), `local_certs` and `skip_install_trust` keep the fixture deterministic: each listener speaks only the scheme declared for it, no implicit ACME redirect listener appears, and the fixture cannot quietly attempt public issuance. The TLS listener `https://localhost:8443` serves a certificate from Caddy's local CA purely to exercise the configuration surface (TLS termination, HSTS on HTTPS only, HTTP→HTTPS redirect). The cleartext `:8081` listener only issues `308` redirects.

## Verification record

Reviewer: implementation agent; **not independent human approval**. Artifact logs are the ignored local files named below.

| Command / requirement                                           | Expected and actual result                                                                                                                                                                      | Local artifact                                               |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `pnpm check:edge` — pinned image, real application path         | PASSED: 33 observations across legitimate, attack, assets, upload, proxy, isolation and TLS groups, with the real Caddy → Next `:3100` → Nest `:3001` chain and an application-generated health payload; `edgeImage` recorded as the digest above | `.local/issue-24-edge.log`                                   |
| `pnpm check:waf` — standalone spike, 11 original cases retained | 15/15 cases passed; CRS tuning, upload envelope and `Expect` behaviour re-checked against the rebuilt image                                                                                     | `.local/issue-24-waf.log`, `.local/waf-spike/result.json`    |
| `pnpm test:integration` — real PostgreSQL (+ real ClamAV)       | PASSED: 11 suites / 177 tests                                                                                                                                                                   | `.local/issue-24-integration.log`                            |
| `pnpm test:e2e` — Chromium over the edge                        | PASSED: 18 tests, including the new `tests/browser/edge.spec.ts` (4)                                                                                                                            | `.local/issue-24-e2e.log`                                    |
| `pnpm --filter @aegis/api test`                                 | 269 tests in 17 suites, including 11 new `client-address` unit tests                                                                                                                            | `.local/issue-24-unit.log`                                   |
| `pnpm typecheck`, `pnpm build`, `pnpm format:check`             | All passed                                                                                                                                                                                      | `.local/issue-24-typecheck.log`, `-build.log`, `-format.log` |

### What the integrated run observed

`scripts/edge-checks.mjs` creates a **real authenticated actor** the same way the browser suites do — synthetic rows, a single-use invitation token, activation, TOTP enrolment and TOTP verification — because an unauthenticated POST would be refused by the MFA guard before the body mattered. It then drives:

| Group      | Observation                                                                                  | Expected = actual                                             |
| ---------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| legitimate | document `/`, `/api/health/live`, `/api/auth/csrf`                                           | 200                                                           |
| legitimate | health payload is the application's own (`"status":"ok"`), not a synthetic responder         | `ok`                                                          |
| legitimate | session-bound CSRF POST with `Origin` + `X-CSRF-Token`                                       | 201                                                           |
| legitimate | the same POST without the CSRF header                                                        | 403                                                           |
| legitimate | the same POST with a foreign `Origin`                                                        | 403                                                           |
| legitimate | relayed `Set-Cookie` keeps `HttpOnly`, `SameSite=Lax`, `Path=/`, gains no `Domain`           | asserted per cookie                                           |
| attack     | SQLi query, XSS query, XSS JSON body, XSS multipart field                                    | 403                                                           |
| attack     | path traversal query, log4shell header                                                       | 403                                                           |
| attack     | over-envelope body                                                                           | 413                                                           |
| attack     | two contradictory `Content-Length` headers                                                   | 400                                                           |
| upload     | small multipart                                                                              | 201                                                           |
| upload     | 20 MiB file at the exact file limit, real multipart framing                                  | 201                                                           |
| upload     | measured whole request `20 971 983` bytes = 20 MiB + `463` bytes framing ≤ `22 020 096`      | asserted arithmetic                                           |
| upload     | 20 MiB + 1 file byte                                                                         | 413 (the #13 parser's refusal, not the edge's)                |
| upload     | `Expect: 100-continue`                                                                       | 403, recorded not hidden                                      |
| proxy      | direct-to-API with forged `X-Forwarded-For`/`X-Real-IP`/`Forwarded`/`X-Aegis-Client-Address` | 403, and the forged address never becomes the throttle bucket |
| proxy      | through the edge with the same forgery                                                       | 403, exactly one measured peer bucket, never the forged one   |
| proxy      | straight at Next without the token, and with a wrong token                                   | 403, attestation dropped, measured peer used                  |
| proxy      | the same forgery _with_ the real deployment secret                                           | honoured — the token is load-bearing                          |
| proxy      | Next with a wrong token still serves normally                                                | 200 (a trust downgrade is never a denial of service)          |
| isolation  | two independent cookie jars get independent CSRF secrets                                     | differ                                                        |
| isolation  | a token minted for one jar used with the other                                               | 403                                                           |
| TLS        | HSTS `max-age=31536000` on the local-CA listener, exactly one CSP                            | asserted                                                      |
| TLS        | cleartext listener answers `308` to `https://…` preserving the path                          | asserted                                                      |
| hygiene    | no `crz*` Coraza spill file survives a completed probe                                       | none found                                                    |

The direct-edge-bypass check reads the actual listener bindings this run created (`lsof` on `:3000`, `:3100`, `:3001`) and records them in the JSON summary, so the local claim is "the only published browser-facing port is the edge", exactly what a local fixture can prove. It is not an external-exposure claim.

### Security headers

A document through the edge carries exactly **one** CSP with `default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, a `base-uri` directive, a per-request `'nonce-…'` and `'strict-dynamic'`, and no `unsafe-inline` in `script-src`. It also carries one `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`, and no `X-Powered-By` or `Server` banner (the edge strips both). HSTS is absent on the cleartext origin — promising it over a channel that cannot honour it would be a worse signal than omitting it — and present on the TLS listener. A WAF refusal carries the same header set, so a 403 does not become a distinguishing fingerprint, and an API response never acquires a second, conflicting policy.

### Private response isolation

`/api/auth/session` through the edge stays `no-store`, and its combined `Vary` set names `Cookie` (Next appends its own router-state variants and the proxy adds `Cookie, Origin`; several `Vary` lines are legal, and the assertion checks membership rather than an exact string). Two independent cookie jars receive different CSRF secrets, and a token minted for one is refused with the other — the cross-user seam at the edge.

## CRS tuning and observed false positives

Two tunes exist, both in `infra/edge/crs-tuning.conf`. Both were found by actually driving the application through the edge, and both are asserted by a paired probe that must still be blocked.

**Ordering is load-bearing.** Every `ctl:` directive below is phase 1 and only affects rules evaluated _after_ it, so the Caddyfile includes the tuning file **between** `crs-setup.conf.example` and `rules/*.conf`. The obvious placement — after the rule files — shipped first and was silently inert: the file parsed, Coraza started, and the `ctl` simply ran too late to change anything. That is invisible on the happy path, so both the false-positive fix and the attack it must not open are now asserted.

**Tune 9001 — rule `920350`, "Host header is a numeric IP address".** The intended local origin is `http://127.0.0.1:3000`, so _every_ legitimate request carries a numeric `Host` and accumulates 3 anomaly points on top of any other finding. At the default threshold of 5 that is enough to turn an unrelated warning into a block — precisely the "legitimate traffic refused" failure this ticket must not ship. The exclusion is bound to a literal loopback `Host` (`127.0.0.1`, `localhost` or `[::1]`, optionally with a port), removes one rule id rather than lowering the anomaly threshold, and does nothing for any other `Host` value; the regression probe asserts that `920350` still fires for a non-loopback numeric `Host` such as `203.0.113.7`. A public deployment serving a DNS name does not need the exclusion at all.

**Tune 9002 — rule `932130`, "Unix Shell Expression Found", on the _filename_ of a Next development static chunk.** This was a real, user-visible defect and the most important finding of the slice. Next 16's Turbopack names its dev chunks `/_next/static/chunks/[turbopack]_…js`, and 932130's bracket alternative (`\[[^\]]*\]`) matches `[turbopack]` in `REQUEST_FILENAME` at paranoia level 1. The result: a legitimate script was answered with a WAF 403, so React never hydrated. **Every UI-interaction browser test failed while every pure-API test passed** — the failure signature that points at hydration rather than at the journey logic. The check that catches it now fetches every `<script src>` out of the rendered document and requires each one to be served, so a header-only or API-only assertion cannot miss it again.

The relaxation is narrow in four ways: it touches `REQUEST_FILENAME` only, so the same rule's cookie, argument-name, argument and XML targets stay fully enforced; it requires the exact Next dev-chunk shape (`/_next/static/…` with a bracketed `[turbopack]` segment and a `.js`/`.css`/`.map` suffix); it applies to `GET` only, so a `POST` to the same path is not relaxed; and Turbopack is a development-only naming pattern, so a production build does not need it at all. Four paired probes assert that `/_next/static/$(id).js`, `/_next/static/chunks/[turbopack].$(id).js`, `/_next/static/../../../etc/passwd` and an argument payload on an otherwise-allowed chunk path are all still 403.

No other rule is removed, no threshold is lowered, and `SecRuleEngine` stays `On`. `SecAuditEngine` is `Off` so the edge does not become a second store of request bodies or session cookies; application audit remains the authoritative record. `SecResponseBodyAccess` is `Off`.

### `Expect: 100-continue`

This is recorded as a real limitation rather than hidden. CRS rule `920450` restricts the `Expect` header with critical severity, so a request carrying `Expect: 100-continue` is refused with 403 **before the body is sent**. Browsers do not send `Expect` for `fetch`/XHR/form uploads, which is why the 20 MiB browser path works, but a non-browser client that insists on it — some `curl`/SDK configurations, certain proxies — will be refused. No rule bypass was added to accommodate it, in line with the "no broad upload bypass" requirement. The checked path uses `-H 'Expect:'` and the limitation is asserted explicitly in both `check:waf` and `check:edge`.

## Findings, limits and handoff

The first implementation attempt enforced the 21 MiB envelope with Caddy's `request_body`. The failure was instructive rather than cosmetic: `http.MaxBytesReader` produced a typed 413 that Coraza re-wrapped into a generic error, so an oversized-but-legitimate client received `500 "failed to append request body"`. The middleware was removed from both listeners in favour of Coraza's own limit plus a `handle_errors` normalisation, and the envelope assertion now measures the actual bytes on the wire (`%{size_upload}`) instead of assuming framing overhead.

The first `check:waf` re-run also failed a newly added case — 20 MiB + 1 byte against the _spike_ — because the spike's synthetic responder has no per-file cap and a 23 MiB envelope, so it correctly answered 200. That case belongs to the application parser (#13) and is asserted there by `check:edge` against the real route; the spike case was corrected to assert the edge-level property (carried, inside the envelope) with the reasoning recorded inline. Retaining the original 11 cases was a requirement, and they are unchanged apart from this one new case's expectation being made correct.

The most consequential finding was the `[turbopack]` false positive described above: it was found only because the full browser suite ran against the real application _after_ the transport-level checks had already gone green. A WAF that blocks a framework's own asset is not detectable from status codes alone, so the check that now guards it enumerates the document's script `src`s and requires each to be served. That is the check that would have caught it immediately.

A second, quieter defect was the inert tuning file. Its position after `rules/*.conf` meant the phase-1 `ctl` never took effect, and because the numeric-`Host` rule only _adds_ anomaly points, nothing failed outright until an unrelated warning pushed a request over the threshold. The include order is now explicit in both the Caddyfile and the tuning file's own header, and tune 9001 has a non-loopback probe that fails if the exclusion silently widens or silently disappears. The same defect bit twice in miniature: a comment containing a backtick inside Caddy's backtick-delimited `directives` block truncated the config, so `startEdge` now runs `caddy validate` in a throwaway container first and reports the parse error at its line instead of "the edge did not start answering".

A genuine cross-slice conflict surfaced once the WAF sat in front of the real application: #15's browser journey proved rendering inertness by submitting an active XSS payload _through the UI_ and asserting it was stored and displayed as text. With the edge in the path that POST is now refused with 403 before the route is reached — which is the correct new behaviour, but it left the older assertion unable to run. Neither property was dropped. The journey now proves both at the layer that owns them: a markup payload that survives the WAF (`<b>bold</b></div><u>under</u> & <i>italic</i>`) is created, published, read back and asserted to produce zero `b`/`u`/`i`/`img`/`script` elements and escaped source text; and the active payload is asserted to be refused at the edge **and** to leave no announcement row behind, so it cannot reach storage at all. The application-layer inertness property is therefore still proven for real stored content, and the WAF property is proven for the payload that used to be stored. The API-level integration spec is unchanged because it exercises Nest directly, behind the edge, where the payload is still stored and rendered inertly.

**Not claimed.** This is a local fixture. It does **not** prove: public certificate issuance or any ACME/CA behaviour (the TLS listener uses Caddy's internal CA and `skip_install_trust`); a real host, real DNS or real network topology; external IPv4/IPv6 exposure or host-firewall behaviour; that the browser-facing port would remain the only reachable one outside this machine; WAF effectiveness against a real attacker or an independent scanner; performance under 500 accounts or concurrent 20 MiB uploads (owned by #32); PDF parsing, scanner acceptance or malware verdicts (owned by #13); or independent human review and approval. External IPv4/IPv6 exposure and public TLS remain separate authorized-host acceptance.

Also out of scope and untouched: migrations are not created by this slice; the edge is not deployed anywhere; no provider is provisioned; no purchase, real-user access or persistent schedule is created; no issue is closed, no branch is pushed and `master` is untouched.

The production-shaped equivalent of `https://localhost:8443 { tls internal }` is a hostname site block with automatic ACME issuance. That would additionally require a real DNS name, an authorized host, working outbound ACME reachability, an operator-monitored certificate lifecycle and an external scan — none of which this fixture can stand in for.
