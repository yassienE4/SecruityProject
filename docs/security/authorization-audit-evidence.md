# Authorization audit fixes (F1-F22): local evidence

**Ticket:** #44. **Audit:** 17 November 2026, `authorization-audit.spec.ts`.
**Date:** 25 November 2026. Local synthetic data only; nothing was deployed.

## What changed

| # | Fix |
| --- | --- |
| F1 | `session.revoke_all` on another account needs an officer role (support, security, designated authority), not the owner's own grant |
| F2 | Every recovery and lifecycle action must reach its subject: university scope, or a live relationship inside the officer's scope. A privileged account needs university scope |
| F3 | A material is created only from the author's own receipt, never a submission. The database refuses a receipt that is both; a material already published from one is no longer served |
| F4, F15 | Assignment and extension authoring, and the managed view, refuse a person enrolled in the offering |
| F5 | Rewriting a draft needs `grade.draft` itself |
| F6 | The requester reads an amendment only while holding the authority they filed it under |
| F7, F18 | Staff receipt access refuses an enrolled person, excludes receipts behind materials, and covers only receipts owned by a current or former student of the offering |
| F8 | Entering the recovery hold erases the old password hash. A lapsed recovery can be recorded again, which is now the only way back. The migration clears accounts already held |
| F9 | Approval checks the account under its row lock; suspended or closed accounts are a conflict |
| F10 | A teaching role acts in an offering only with a matching duty there. The instructor duty also covers assistant work |
| F11 | One student's result closes only that student's submissions and grading. Maximum, deadline and extensions still freeze for the assignment |
| F12 | All four cursors accept only an instant the server could have written |
| F13 | Eligibility events are attributed to one enrollment; see below |
| F14 | The account password budget delays each check by one second and records it, instead of refusing. The per-source limit, hash limit and MFA limit still refuse |
| F16 | Membership changes refuse an actor enrolled in the offering |
| F17 | Hashing beyond two concurrent operations waits in a queue of 32, at most five seconds; beyond that the answer is 503, not a wrong password. Hashing inside the recovery transaction still never waits |
| F19 | The evaluator clock needs a profile registered by a different person and a discussion no earlier than that registration. The API can no longer register profiles |
| F20 | The janitor keeps submitted work and material receipts until a verdict, and offers unscanned ones for another scan at most once an hour |
| F21 | The retention sweep reclaims expired sessions |
| F22 | A runtime identity can move the retention clock only backwards. Deletion runs in bounded owner functions; the worker holds no `DELETE` on audit, access-log or token rows. The API process holds neither the worker nor the migration credential |

Migration: `202611250001_authorization_audit`.

**Eligibility (F13).** `assignment.eligibility_version` is still the one counter. A
draft is current while it was bound at or above its student's floor: the later of the
last assignment-wide event and that student's own last event. An advance that names no
enrollment counts as assignment-wide, so a missing attribution makes drafts stale.
Existing rows are treated as assignment-wide. `assignment_guard` writes the floors as
their owner. A runtime role can raise a floor by naming an enrollment, which only makes
drafts stale; it cannot lower one.

## Tests changed, and why

| Test | Reason |
| --- | --- |
| Audit F22 | It required the API configuration to lack the worker credential and then connected with that same value, so no fix could pass it. It now reads `readApiEnvironment()` and takes the attacker's connection from the operator configuration |
| Audit suite | The throttle is cleared before each case. The suite needs more than the 30 activations one address may make, so F11-F20 could fail in setup whatever the code did |
| `mfa`: account throttle | Asserted the F14 lockout |
| `passwords`: hash limit | Asserted the F17 refusal; now proves the queue and its bound |
| `grade-policy`: staleness | A draft bound above the student's floor is not stale (F13) |
| `grade-drafts`, `submissions`, browser `publications` | Asserted that one result closes the assignment for everybody (F11) |
| `privacy`: 400-day sweep | Moves the clock forwards, which only the schema owner may now do (F22) |
| `enrollment` setup | Clears the shared throttle first; it depended on suite order |

No test was skipped or deleted. With the throttle fix alone, all 22 audit tests failed
on the unfixed code at their own assertion.

## Results

| Check | Result |
| --- | --- |
| Unit | 407 passed |
| Integration | 335 passed, including the 22 findings and seven added cases |
| Queue check and demo-seed suite | passed (8 demo tests) |
| Browser | 28 passed |
| Web, local scripts, acceptance scripts | 27, 50 and 19 passed |
| Typecheck, format check, acceptance map | passed |

## Remaining limits

- **F14:** the hard limit on guessing is per source. The account delay does not serialise
  parallel requests, so many sources together are recorded and slowed, not stopped. MFA, the 15-character minimum and the compromised-password list remain.
- **F14:** a shared address can still exhaust its own 30-attempt budget.
- **F11:** no extension can be recorded after the first publication, for any student.
- **F19:** registering an evaluator profile is now an operator action with no UI; real
  evaluator access (#33) is not planned.
- **F20:** held submissions still count towards the five-pending intake quota.
- The API role still holds `DELETE` on `action_token`, and may close an account through
  `retention_close_profile`, as before.
