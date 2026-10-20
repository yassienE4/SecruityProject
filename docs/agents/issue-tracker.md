# Issue tracker: GitHub

GitHub Issues in `yassienE4/SecruityProject` is the authoritative publication and execution tracker. The user chose direct GitHub publication because Linear is linked to GitHub Issues. This replaces the earlier Linear-only convention; downstream synchronization has not been independently verified.

## Conventions

- Use the `gh` CLI from this checkout for GitHub issue operations. Confirm the target repository against `git remote -v`; use `--repo yassienE4/SecruityProject` when outside this checkout.
- When a skill says “publish to the issue tracker”, publish a GitHub issue. This applies to `/to-spec`, `/to-tickets`, triage, and implementation workflows.
- When a skill says “fetch the relevant ticket”, read the live GitHub issue, including its description, comments, labels, state, parent, and blocking relationships.
- Preserve issue descriptions, relationships, labels, status, and comments when synchronizing work.
- Check for an existing spec or ticket before creating one. Do not create a second Linear copy, or republish the existing GitHub backlog.
- Read back mutations to verify publication, labels, and relationships. Report GitHub verification separately from any unverified Linear synchronization.

## Existing specification and tickets

- GitHub issue `#1` is the published Aegis LMS parent specification; `docs/specs/aegis-lms.md` holds the local specification.
- `docs/tickets/aegis-lms.md` indexes the approved implementation sub-issues and publication-time dependency snapshot. Read live GitHub state before selecting work; the snapshot is not a current status board.
- Use native GitHub sub-issues for parent membership and native blocked-by dependencies for ordering. Body links and local tables supplement, rather than replace, those relationships.
- Do not start a blocked ticket or infer completion from a `ready-for-agent` label. Verify that prerequisites and the ticket's acceptance criteria are actually satisfied. Preserve `ready-for-human` gates until the required people and decisions exist.

## Common operations

- Read: `gh issue view <number> --json number,title,body,labels,comments,state`.
- List: `gh issue list --state open --label ready-for-agent`.
- Create: `gh issue create --title "..." --body-file <file>`.
- Comment: `gh issue comment <number> --body-file <file>`.
- Labels: `gh issue edit <number> --add-label "..." --remove-label "..."`.
- Use `gh api` for native sub-issue and dependency relationships. Resolve numeric issue database IDs through the API; do not substitute issue numbers or node IDs where a database ID is required.
- Close issues only when their acceptance criteria and required evidence are met, not merely because planning or publication is complete.
