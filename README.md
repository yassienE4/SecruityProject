# Aegis LMS — security coursework design

**Status: design review draft, 19 October 2026. No application has been implemented or deployed.**

This repository currently contains the proposed design for KH6000CMD-Security coursework. It consolidates the planning interview; it is not yet a submission-ready compliance statement.

## Review documents

- [Milestone-one proposal](docs/proposal.md): scope, architecture, stack, roles, security controls, operations, compliance boundaries, and milestones.
- [Database design](docs/data-model.md): proposed tables, relationships, constraints, and transaction boundaries; not executable migrations.
- [University position map](docs/position-map.md): finite fictional-university position inventory and explicit role/no-extra-access mappings.
- [Security verification and risk register](docs/security-verification.md): threats, initial risk scores, evidence requirements, and acceptance gates.
- [Decision and open-item register](docs/decisions.md): agreed commitments, proposed engineering defaults, remaining blockers, and Q1–Q51 traceability.
- [Research sources](docs/sources.md): primary documentation, verification limits, and dated hosting observations.

Start with the open-item register before approving the proposal. In particular, author/operator details, provider quotes, data-at-rest setup, overseas processing, the English-only privacy notice, and the exact applicable ASVS requirements need resolution.

Implementation, paid provisioning, publication, and recurring agent runs are **not** authorized by this design-review draft. No nightly task has been scheduled.
