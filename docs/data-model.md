# Aegis LMS — proposed relational data model

**Status:** proposed full logical model, 19 October 2026. This document is not executable DDL. A partial foundation schema/migration was implemented and tested locally on 19–20 October; see [local foundation](local-foundation.md). Academic and approval models and their race/restore constraints remain unimplemented.

## Conventions

- PostgreSQL with UUID primary keys for application entities; identifiers are not authorization controls.
- UTC `timestamptz` for persisted instants; explicit IANA display timezone. Server receipt time governs deadlines.
- Foreign keys with restrictive deletion for academic/audit history; no indiscriminate cascading deletion.
- Text/decimal bounds, status checks, canonical-email uniqueness, and explicit indices accompany application validation.
- JSONB only for bounded structured event/session/job payloads, not as a substitute for academic relations.
- Prisma is the proposed query/migration tool; use reviewed SQL migrations for constraints not expressible in the ORM schema [S07 in `sources.md`].
- New schema details here are engineering proposals under Q50, to be reviewed before implementation.

## Relationship overview

```mermaid
erDiagram
    PERSON ||--o{ USER_ACCOUNT : identifies
    USER_ACCOUNT ||--o{ ROLE_ASSIGNMENT : holds
    ROLE ||--o{ ROLE_ASSIGNMENT : defines
    ROLE ||--o{ ROLE_PERMISSION : includes
    PERMISSION ||--o{ ROLE_PERMISSION : grants
    ORG_UNIT ||--o{ ORG_UNIT : contains
    ORG_UNIT ||--o{ COURSE : owns
    COURSE ||--o{ OFFERING : scheduled_as
    ACADEMIC_TERM ||--o{ OFFERING : contains
    OFFERING ||--o{ ENROLLMENT : admits
    USER_ACCOUNT ||--o{ ENROLLMENT : participates
    OFFERING ||--o{ TEACHING_ASSIGNMENT : staffed_by
    USER_ACCOUNT ||--o{ TEACHING_ASSIGNMENT : teaches
    OFFERING ||--o{ ASSIGNMENT : assesses
    ASSIGNMENT ||--o{ SUBMISSION : receives
    ENROLLMENT ||--o{ SUBMISSION : submits
    FILE_OBJECT ||--o| SUBMISSION : represents
    ASSIGNMENT ||--o{ EXTENSION : permits
    ENROLLMENT ||--o{ EXTENSION : receives
    SUBMISSION ||--o{ GRADE_REVISION : evaluated_by
    GRADE ||--|{ GRADE_REVISION : histories
    GRADE ||--o{ GRADE_AMENDMENT : changes_via
    USER_ACCOUNT ||--o{ AUDIT_EVENT : acts
```

The diagrams show key relations, not all foreign keys. Tables below are the proposed source of truth.

## 1. Identity, sessions, and scoped authority

| Table | Principal columns | Constraints / purpose |
| --- | --- | --- |
| `person` | `id`, `display_name`, `created_at` | Internal identity used to prevent the same person approving through another linked account; no national ID/DOB; initially one account per person |
| `user_account` | `id`, `person_id`, `email_canonical`, `status`, `password_hash`, `auth_version`, `created_at`, `disabled_at` | Unique email; multiple accounts can reference the same stable person for conflict checking (issue #8); invited/active/suspended/recovery-hold/closed; no plaintext credentials |
| `mfa_factor` | `id`, `user_id`, `seed_ciphertext`, `nonce`, `key_id`, `last_accepted_step`, `confirmed_at`, `revoked_at` | One active TOTP factor per user; encrypted seed; unique nonce per key; monotonic replay protection under lock |
| `recovery_code` | `id`, `user_id`, `code_hash`, `created_at`, `consumed_at` | Hash only; atomic consume-once |
| `action_token` | `id`, `user_id`, `purpose`, `token_hash`, `expires_at`, `consumed_at` | Invitation/password/assisted-recovery purposes separated; unique hash; expiry/single use; tokens cannot grant roles |
| `web_session` | `sid`, `sess JSONB`, `expire` | Adapter-compatible PostgreSQL session table; session JSON has user/MFA/creation/auth-version state, not trusted cached role authority; server enforces idle and absolute expiry |
| `authentication_attempt` | `id`, `account_key`, `source_key`, `action`, `occurred_at`, `outcome` | Bounded-retention throttling/risk data; identifiers minimized; no password/TOTP values |
| `role` | `id`, `code`, `privileged`, `allowed_scope_types` | Seeded role families, reviewed permissions; no UI-defined arbitrary wildcard role |
| `permission` | `id`, `code` | Explicit actions such as `grade.publish`, `grade.amend.approve`, `account.recover` |
| `role_permission` | `role_id`, `permission_id` | Composite primary key |
| `role_assignment` | `id`, `user_id`, `role_id`, `scope_type`, `org_unit_id?`, `offering_id?`, `valid_from`, `valid_until?`, `revoked_at?`, `grant_request_id?` | CHECK scope shape; active assignment deduplication; role must permit that scope type |
| `role_grant_request` | `id`, `subject_user_id`, `role_id`, typed scope fields, `requested_by`, `requested_at`, `expires_at`, `reason`, `status`, `approved_by?`, `approved_at?`, `expected_policy_version` | Request and target scope immutable after request; independent authorized people; never replay approvals for a new scope |
| `recovery_request` | `id`, `user_id`, `requested_at`, `verification_method`, `verified_by?`, `approved_by?`, `status`, `expires_at`, `completed_at?` | Metadata only, no identity-document uploads; second-person approval for privileged recovery |

`scope_type` is `UNIVERSITY`, `ORG_UNIT`, `OFFERING`, or `SELF`. UNIVERSITY/SELF require both scope FKs null; ORG_UNIT requires only `org_unit_id`; OFFERING requires only `offering_id`. A SELF assignment refers to its subject user, never a client-provided arbitrary person. Same scoped grant-shape rule applies to requests.

Approval checks compare `person_id` for requester, approver and subject. SQL CHECKs can enforce simple row-local distinct IDs; person/authority/scope checks additionally require transactional service logic. A CHECK constraint is not falsely claimed to query other tables. Bootstrap grants have a distinct documented provenance; it is not an unrestricted bypass endpoint.

## 2. Organization, catalog, enrollment, and teaching

| Table | Principal columns | Constraints / purpose |
| --- | --- | --- |
| `org_unit` | `id`, `parent_id?`, `kind`, `code`, `name` | One UNIVERSITY root; FACULTY/DEPARTMENT descendants; unique code; allowed ancestry and cycle prevention |
| `academic_term` | `id`, `code`, `starts_at`, `ends_at`, `status` | Unique code; end after start |
| `course` | `id`, `department_id`, `code`, `title`, `description`, `active` | Unique catalog code; owning node must be a department |
| `offering` | `id`, `course_id`, `term_id`, `section_code`, `status`, `archived_at?` | Unique `(course_id, term_id, section_code)`; draft/open/closed/archived |
| `enrollment` | `id`, `offering_id`, `user_id`, `status`, `enrolled_at`, `withdrawn_at?`, `changed_by` | Unique `(offering_id, user_id)`; withdrawal changes status without deleting history |
| `teaching_assignment` | `id`, `offering_id`, `user_id`, `duty`, `assigned_at`, `revoked_at?` | Active offering/user/duty deduplication; instructor/assistant/coordinator duties |

Teaching authority requires a current teaching assignment and the corresponding allowed scoped role/permission. Both are created/revoked atomically by an authorized workflow; neither alone grants accidental global access. Enrollment and teaching may coexist, but conflict rules prohibit marking/approving one's own academic record.

Organization-scope expansion is not inferred from client input. Backend policy resolves approved hierarchy/descendants and excludes unrelated departments/offerings. Promotion of an org unit or moving a course cannot silently expand an existing grant; re-evaluate affected assignments and audit the change.

## 3. Content, files, submissions, and grading

| Table | Principal columns | Constraints / purpose |
| --- | --- | --- |
| `file_object` | `id`, `owner_user_id`, `storage_key`, `original_name`, `detected_type`, `byte_size`, `sha256`, `status`, `received_at`, `accepted_at?`, `rejected_at?` | Unique non-user-controlled storage key; `0 < byte_size <= 20971520`; PDF-only; receiving/quarantined/clean/rejected/deleted state |
| `file_scan` | `id`, `file_id`, `engine_version`, `signature_version`, `status`, `started_at`, `finished_at?`, `failure_code?` | Scan exact hash; scanner-unavailable is not clean; no malware body or private scanner response dump in logs |
| `material` | `id`, `offering_id`, `title`, `file_id`, `created_by`, `published_at?`, `retired_at?` | Only clean authorized PDF may publish; file bound to correct content scope |
| `announcement` | `id`, `offering_id`, `title`, `body_plaintext`, `published_by`, `published_at` | Plain text initially; bounded length |
| `assignment` | `id`, `offering_id`, `title`, `instructions_plaintext`, `due_at`, `max_score`, `status`, `created_by`, `eligibility_version` | Positive bounded max score; draft/open/closed; deadline and max-score changes locked/versioned against drafting/publication; max score frozen permanently once any result is published |
| `extension` | `id`, `assignment_id`, `enrollment_id`, `new_due_at`, `reason`, `granted_by`, `created_at` | Unique assignment/enrollment; offering consistency; version changes audited |
| `submission` | `id`, `assignment_id`, `enrollment_id`, `file_id`, `attempt_number`, `received_at`, `eligibility_status` | Unique file and `(assignment_id, enrollment_id, attempt_number)`; same offering; complete upload receipt time copied from trusted file record |
| `grade` | `id`, `assignment_id`, `enrollment_id`, `status`, `current_revision_id?`, `version` | Unique assignment/enrollment; draft/published; revision belongs to this grade |
| `grade_revision` | `id`, `grade_id`, `submission_id`, `assignment_id`, `enrollment_id`, `revision_number`, `score`, `feedback_plaintext`, `created_by`, `created_at`, `published_by?`, `published_at?`, `amendment_id?` | Unique `(grade_id, revision_number)`; composite FKs match BOTH grade and submission on assignment/enrollment; score range checked in transaction; versions immutable after publication |
| `grade_amendment` | `id`, `grade_id`, `expected_revision_id`, `proposed_submission_id`, `assignment_id`, `enrollment_id`, `proposed_score`, `proposed_feedback`, `reason`, `requested_by`, `approved_by?`, `status`, `decided_at?` | Immutable proposed attempt/score/feedback; composite FKs bind grade and proposed submission to the same assignment/enrollment; one independent decision; stale current revision rejects; both actors reauthorized at commit |

Use additional composite foreign keys/unique pairs to prevent a submission/extension/grade joining an enrollment from another offering. Additionally, define unique referenced triples on grade/submission and composite FKs from grade revisions so the submission belongs to exactly the grade's student enrollment AND assignment, not merely the same offering. Test same-offering/wrong-student and wrong-assignment cases. A service-only comparison is not the preferred sole safeguard when an explicit relational constraint is feasible. Cross-table rules not expressible as row CHECKs must be enforced in transactions and tested with direct invalid-write attempts where appropriate.

File bytes are not database blobs. Storage keys never resolve to user-supplied paths. `file_object` metadata alone never authorizes download: resolve the linked material/submission and current actor's authority. Pending/orphaned/rejected uploads have a separately bounded cleanup policy; they are not included as accepted academic files in backups.

## 4. Audit, jobs, retention, and configuration

| Table | Principal columns | Constraints / purpose |
| --- | --- | --- |
| `audit_event` | `id`, `actor_user_id?`, `actor_reference`, `action`, `target_type`, `target_id`, `scope_reference`, `occurred_at`, `outcome`, `correlation_id`, `details_minimized` | Append-only for app/worker identities; restricted retention identity expires rows; no secrets/PII body dumps |
| `outbox_event` | `id`, `kind`, `aggregate_id`, `payload_minimized`, `created_at`, `dispatched_at?`, `attempts`, `deduplication_key` | Same transaction as relevant mutation; unique dedup key; transient secrets only separately encrypted/expiring |
| `audit_export_batch` | `id`, `first_event_id`, `last_event_id`, `content_digest`, `previous_digest?`, `exported_at`, `destination_reference` | Bounded batch integrity; independently retained checkpoint, not merely a self-authenticating same-host hash chain |
| `deletion_tombstone` | `id`, `subject_reference`, `action`, `occurred_at`, `expires_at`, `manifest_version` | Minimal restore-safety deletion/suspension record with independently protected export; related revocation records cover roles/memberships/factors; retention covers oldest restorable backup |
| `pgboss.*` | Library-managed queue schema | Worker/dispatcher grants reviewed separately; do not pretend ORM owns this schema [S06] |
| `system_setting` | `key`, `value_nonsecret`, `changed_by`, `changed_at` | Allowlisted settings only; no encryption keys or SMTP credentials |

Failed unauthenticated events may have no known `actor_user_id`; avoid inventing an actor from the submitted email. Minimized audit identifiers may still be personal data. Deleting a profile must not cascade away mandatory history: remove identifying account fields through the approved retention workflow, retain only justified references, and expire retained data under the separate policy.

## Transaction / race-condition requirements

1. **Privilege request approval:** lock request, check pending/version/expiry, re-evaluate requester/approver/delegation and person independence, create scoped assignment, audit, and commit once.
2. **MFA/recovery:** consume a code or step under an atomic condition; concurrent replay permits at most one success. Restricted MFA sessions cannot call normal endpoints.
3. **Enrollment/teaching changes:** lock affected membership, update role/membership state, increment relevant authorization state, audit; subsequent requests cannot use stale authority.
4. **Submission receipt:** stream/limit to a private temporary file, hash and finalize trusted receipt, insert file/submission and outbox atomically; reconcile orphan files on DB failure. Never acknowledge an accepted record whose bytes were not stored.
5. **Scan completion:** verify expected hash/current file state; move bytes safely and update status with a recoverable state transition. Repeated jobs do not create duplicate submissions or permit quarantined downloads.
6. **Grade drafting/publication:** lock grade and assignment/enrollment eligibility state; deadline/extension and max-score writes acquire the same applicable locks and increment the expected eligibility version. Reject ordinary deadline changes affecting published grades. Freeze assignment max score permanently once any result is published; denominator-wide reassessment is out of scope. Before first publication, max-score changes invalidate all existing drafts for explicit revalidation, including score-range checks, before publication. Select latest eligible clean attempt, reject unresolved timely scans/stale drafts/self-marking, check score and authorization, create same-student/same-assignment revision and audit. Recheck eligibility/expected version at publication; post-publication exceptions require independent academic amendment/reassessment, never automatic attempt reassociation.
7. **Published amendment:** lock current grade version and applicable eligibility state; recheck both actors, conflict rules and expected revision; approve the immutable exact proposed attempt, score and feedback, validate same-student/same-assignment constraints and score range against the frozen maximum, then append that approved revision and audit. Changing a proposal requires a new request and approval; no attempt may be selected after approval. A rejected/stale request cannot alter a grade.
8. **Suspension/recovery:** atomically change account auth version and revoke sessions/tokens; request guard checks account status/current version. Do not claim this can retract an already-delivered response.
9. **Audit consistency:** sensitive mutation and mandatory event/outbox insertion share the business transaction; test rollback when event insertion fails.
10. **Cleanup/restore:** coordinate references/file deletion and retention; place restored real accounts into recovery hold, invalidate restored sessions/tokens/factors/codes/pending approvals, and apply tombstones/revocations/expiry before exposing access. Reconcile roles, scopes, enrollment and teaching against independently confirmed current authority; known-person password/MFA re-enrollment and privileged approvals precede release. Any missing current-state evidence keeps access held. Reconcile queues with idempotency keys.

## Proposed indices and integrity checks

- Unique canonical email; active scoped assignments and teaching duties; unique course/offering/enrollment keys.
- Offering/status and user/status enrollment indices; assignment/enrollment/receipt ordering for attempt selection.
- Session expiry; token purpose/hash/expiry; bounded authentication-attempt account/source/time queries.
- Pending queue/outbox/scan status and age; audit time/actor/target; export/deletion expiry.
- Explain/query-test representative scoped listing/reporting queries against 500 synthetic accounts.
- Test foreign-key failures, invalid scope shapes, duplicate approval races, cross-course joins, score bounds, non-PDF/oversize records, and forbidden mutation of published history.

Do not mark this model complete until actual migrations enforce the specified feasible database constraints and integration tests demonstrate the cross-table/transaction rules.
