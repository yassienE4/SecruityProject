## Agent skills

### Issue tracker

Publish specs and implementation tickets to GitHub Issues in `yassienE4/SecruityProject`, including `/to-spec` and `/to-tickets`. Linear is linked downstream; do not publish duplicate Linear issues or assume synchronization succeeded. Before reading, publishing, or updating tickets, read `docs/agents/issue-tracker.md`.

### Implementation scope

Before implementation, read `docs/specs/aegis-lms.md`, `docs/tickets/aegis-lms.md`, and the relevant live GitHub issue, including its blockers and acceptance criteria. Existing authorization covers local implementation and tests with synthetic data only; purchases, provider provisioning, external deployment, real-user access, and persistent schedules require applicable explicit authorization. Human approvals cannot be replaced by synthetic accounts or label changes.

### Triage labels

Use the default canonical triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Use a multi-context layout with app-specific glossaries and ADRs. See `docs/agents/domain.md`.
