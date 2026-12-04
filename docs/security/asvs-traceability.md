# ASVS 5.0.0 traceability: assessment state

**Ticket:** GitHub #31. **Date:** 2 December 2026. **Reviewer:** none independent; the implementation agent
classified every row. **Source:** the 229 requirements selected in [asvs-5.0.0.csv](asvs-5.0.0.csv).

[asvs-traceability.csv](asvs-traceability.csv) gives each selected requirement an assessment, the repository
files that evidence it and a note. The selection file keeps `planned`. It records what was chosen, and
`check:acceptance` refuses any other status there. This file records what the #31 assessment found.

## Vocabulary

| Assessment | Meaning | Count |
| --- | --- | --- |
| `test-evidenced` | An automated test, or a recorded run in an `*-evidence.md` file, asserts the behaviour | 95 |
| `documented` | A documentation requirement, met by the cited document | 5 |
| `partial` | Some aspect is evidenced; the note says what is missing | 91 |
| `unverified` | No evidence, or an open `GAP-ASVS-xx` decision | 36 |
| `failed` | Checked and not met | 2 |

There is no `verified` or `passed`. A cited test shows that a check exists and passed, not that the
requirement is fully met. The full gate and the `demo-6` release run are the revision these tests passed on;
see [assessment-evidence.md](assessment-evidence.md).

## Failed

- **v5.0.0-6.2.2, v5.0.0-6.2.3:** no self-service password change (F31-15).

Four requirements were failing on `demo-5` and are fixed in this ticket:

- v5.0.0-3.4.8: COOP (F31-14).
- v5.0.0-4.1.2: API over HTTP (F31-13).
- v5.0.0-7.4.4: sign-out on every page (F31-16).
- v5.0.0-7.5.3: freshness on amendment decisions (F31-02).

## Unverified

The 36 `unverified` rows fall into three groups:

- **Open decisions:** GAP-ASVS-02 to GAP-ASVS-14 in [asvs-applicability.md](asvs-applicability.md). These include
  session inventory and limits, full re-authentication, internal TLS, backend authentication, secret lifecycle,
  data classification, URL-borne tokens, client-state clearing on network failure, and remediation timeframes.
- **Not assessed in #31:**
  - regex and ReDoS handling;
  - URL-scheme encoding;
  - template and format-string sinks;
  - DOM clobbering;
  - HTTP/2 framing and CR/LF at termination;
  - cache deception;
  - SBOM;
  - native-dependency review;
  - entropy stress;
  - TLS client certificate checks;
  - suspicious-sign-in notification.
- **Belongs elsewhere:** pool contention and starvation (v5.0.0-15.4.4) is the capacity assessment, #32.

## Guard

`pnpm check:asvs-traceability` (CI `unit` job) fails when:

- a selected requirement has no row, or a row is not selected;
- a control differs from the selection;
- an assessment is outside the vocabulary;
- a cited file does not exist;
- a `test-evidenced` row cites no test or evidence record;
- a `documented` row cites no document;
- a row that is not evidenced has no note.
