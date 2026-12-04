# Evidence artifact gaps — recorded at end of run

**Date:** 30 October 2026. **Scope:** local synthetic data only. **Status:** the gaps below are recorded, not repaired. No log was fabricated and no evidence doc was rewritten to cite a different file.

## What was checked

`.local/` is git-ignored, so the log files cited in the artifact column of `docs/security/*-evidence.md` live outside version control. At the end of the implementation run, every distinct `.local/...` path cited across the 23 evidence documents was checked for existence (5 of 137 matches were grep artifacts — a path truncated at a line break — and are excluded).

## Finding: 21 cited artifacts do not exist

| Document | Cited artifact(s) that do not resolve |
| --- | --- |
| `amendment-evidence.md` | `.local/issue-20-{unit,integration,e2e,web,typecheck,build}.log` |
| `reports-evidence.md` | `.local/issue-21-{unit,integration,e2e,web,typecheck,build}.log` |
| `grade-drafts-evidence.md` | `.local/issue-18-{unit,integration,build}.log` |
| `submissions-evidence.md` | `.local/issue-17-{unit,build,local-scripts}.log` |
| `organization-catalog-evidence.md` | `.local/issue-11-build-final.log` |
| `announcements-evidence.md` | `.local/issue-15-unit-final.log` |
| `assignments-extensions-evidence.md` | `.local/issue-16-unit-final.log` |

These were verified absent from every worktree, from the main checkout's `.local/`, and from the archived copy at
`aegis-orchestration/artifacts/local-logs/`. They were not deleted by this run's cleanup: worktree cleanup copied
every existing `.local` file to that archive **before** removing anything, which is how the other 111 cited paths
were preserved.

## What is not claimed

This does **not** mean the numbers in those seven documents are wrong. All of the suites were re-run on the full
merged tree and the merged gate passes (385 unit / 304 integration / 27 e2e / 27 web / 15 local-scripts / 19
acceptance, plus typecheck, build and format). The new cases those documents describe exist in the specs that
ship. The behaviour they assert is covered by the merged-tree run.

## What is true

The per-slice artifact identifier for those rows does not resolve. The specification requires sanitized evidence to
identify its artifacts, so this is a real traceability gap in the record, not a cosmetic one.

## Why it was not repaired here

- Writing a "matching" log after the fact would be fabricated evidence.
- Re-running those suites now produces a genuine artifact, but not the artifact for the numbers recorded at slice
  time. Relabelling a fresh run as the slice-time artifact would also be false.

The honest fix is to re-run and re-record those rows with a new timestamp and an explicit note that the artifact was
re-captured later. That decision belongs to whoever owns the evidence record, so it is left open rather than guessed.

## Suggested guard

Add a `pnpm check:evidence` step that fails when a `docs/security/*-evidence.md` row cites a `.local/...` path that
does not exist. That check would have caught all 21 rows and costs one script.

## Resolution (#31, 1 December 2026)

The guard exists: `pnpm check:evidence` runs in CI against the tracked manifest
[evidence-artifacts.sha256](evidence-artifacts.sha256). The 21 rows above now say that the slice-time log
was not retained and name a recapture from the #31 suite run, with its date. The manifest declares each
one `LOST` against that recapture. The slice-time artifacts remain lost, and the recaptures are not
presented as them. Details: [assessment-evidence.md](assessment-evidence.md#evidence-record-guard).
