# Local bootstrap and independent privilege approval

Issue #9 / B08; specification section 4; permission predicates P00–P04 and independent-governance rules P27–P29. This is a local synthetic-data implementation, not an institutional appointment, independent human approval or production clearance.

## Authority boundaries

Nest is the only business, permission and database authority. `/privileges` renders the current catalog, submits immutable requests, displays request status and lets an independently eligible actor approve or deny the exact displayed payload. Next forwards only allowlisted same-origin requests and the originating session. It neither decides eligibility nor exposes bootstrap. Every mutation requires session-bound CSRF, an allowed origin and fresh MFA; sensitive eligibility is rechecked in the database transaction.

Governance delegation is separate from an ordinary role assignment. Academic authority is bounded to the academic family; designated security authority to registry/support/security/auditor/recovery-authority roles; platform authority to platform administration. A granted role does not create another governance delegation. An approved role bundle supplies only its catalog actions and exact requested scope; academic resource access still requires the current relationships and conflict checks implemented for #8. A job title is not a universal grant.

Requester, approver and target must have distinct stable person identities where required: no requesting a grant for oneself, deciding one's own request, granting oneself authority as approver, or substituting a linked account. Relevant enrollment conflicts, lost delegation, revoked/expired authority and inactive accounts deny. A request cannot expand a delegation's scope or cross its grant family. Restoring a revoked assignment requires another independently approved request, not clearing its revocation.

## Browser procedure

1. Use synthetic `@example.invalid` actors with managed activation and MFA. Initial authority must come from the one-time signed bootstrap procedure or explicitly marked disposable test fixtures, not the invitation operator capability.
2. Sign in as a currently delegated requester and visit `/privileges`. Refresh to fetch the current policy/catalog and visible requests.
3. Enter the exact known target account ID from the approved synthetic setup; a scoped delegation does not expose a university-wide account directory. Select the role and scope. Choose a future request deadline within 24 hours. The browser converts the entered local time to an explicit UTC timestamp; the server enforces its own clock and policy version.
4. Submit the immutable request. There is no edit endpoint. If the payload is wrong, do not approve it; let an eligible independent reviewer deny it and create a new request.
5. In a separate authenticated browser context, an independently eligible reviewer refreshes the list and inspects the target, requester, role, scope, deadline and versions before choosing **Approve exact request** or **Deny exact request**.
6. Nest rechecks current requester/approver eligibility and target status under transaction locks. Both requester and approver must have current MFA within five minutes at decision time; sign in again if freshness has expired. Approval commits the exact assignment, permissions, request decision and mandatory audit together. The target's existing authentication is invalidated at the privilege transition. A replay, changed policy, expired request or lost authorization is not success; refresh and inspect the recorded status.

The list and buttons are presentation, not authority. Direct API calls face the same checks. A denial or refresh failure clears the displayed catalog/request data rather than continuing to offer stale authority. Already delivered data cannot be retracted.

There is no account-directory endpoint in this flow, even for university delegates: enter a known approved target UUID. University delegation exposes bounded organization/offering scope choices, not unrelated account profiles. Expired or partially revoked role bundles can be restored only by a new independent approval. That transaction retires and audits the old assignment/remaining permissions and creates a new exact bundle; it does not clear a revocation or silently restore a governance designation tied to the retired assignment.

## One-time bootstrap and provenance

Bootstrap has no HTTP endpoint and is not available to the API or worker as a maintenance operation. Its operator procedure must establish at least two separately named synthetic person identities, validate a signed manifest, record its exact provenance and complete the permanent database latch atomically. A failed mandatory audit must leave neither completed bootstrap nor partial authority. A successful ceremony cannot be rerun or reset through application credentials.

The operator must keep signing private keys outside source control and outside the manifest. Retain the signed manifest, public-key identity/fingerprint, signature, ceremony identifier, operator identity and completion evidence with the local demonstration records. A self-signed synthetic manifest demonstrates provenance mechanics only; it does not prove real appointment, independence, custody or approval. See the accompanying bootstrap CLI for its exact input contract.

Use the pinned toolchain and the local environment, with the migration database available:

```sh
pnpm --filter @aegis/api exec tsx scripts/bootstrap-governance.ts \
  --manifest /private/manifest.json \
  --signature /private/manifest.sig \
  --trusted-public-key /private/operator.pub \
  --synthetic-only
```

The trusted public key is an externally selected Ed25519 SPKI PEM. Verify its fingerprint through the ceremony's approved custody process, not a value supplied inside the manifest. The detached signature is the raw 64-byte Ed25519 signature over the **exact manifest file bytes**, including any whitespace/newline; signing a reserialized object is not equivalent. The private signing key is never passed to the bootstrap command.

The strict manifest contains `ceremonyId` (UUID), `operatorName`, `syntheticOnly: true`, `issuedAt`, `expiresAt` and `approvers`. It must be issued already, still valid and expire within one hour of issue. Include 2–20 distinct accounts **and** person identities, each with exact `userId`, `personId`, database `displayName` and a nonempty `delegations` array. Each delegation contains `family` (`ACADEMIC`, `SECURITY` or `PLATFORM`), `scopeType` (`UNIVERSITY`, `ORG_UNIT` or `OFFERING`) and `scopeId` (empty for university scope; the exact local scope UUID otherwise). Accounts must be active and MFA-enrolled. Do not put passwords, TOTP material, recovery codes or signing secrets in the manifest.

Bootstrap installs only the designated family-authority roles, action permissions and exact delegations described by the manifest. It invalidates the initial approvers' existing authentication, so sign in again before using the browser workflow. Bootstrap's completed signed provenance and mandatory audit are one transaction. Do not delete the completed row or disable its protection to repeat a failed operator process; a failure before commit remains retryable, whereas a completed ceremony stays consumed.

Host, migration-owner, database-owner and provider control remain disclosed bypass capabilities. An attacker with those capabilities can replace application code or database protections; the implementation does not claim to prevent that. Runtime credentials cannot erase the bootstrap provenance or manufacture a governance delegation through the browser/API.

## Verification and real-operation hold

Use `pnpm test:integration` and `pnpm test:e2e` with the repository's pinned toolchain. Both runners own the same exclusive disposable PostgreSQL/Mailpit fixture; do not run them concurrently. Synthetic fixture helpers are guarded by test mode and the disposable-database marker. They are test setup, not an operator bypass or evidence of two independent humans.

The current local transaction strategy deliberately serializes governance operations against writes to their authorization tables, including sessions, action grants and relationships. This prevents the tested revoke/decision races but is coarse-grained: it is not a throughput or capacity claim. The catalog limits organization/offering choices to bounded batches and request status to the latest 200 scope-filtered rows; full administrative search/pagination remains future domain/UI work.

Real grants and privileged recovery remain held until actual eligible independent people, appointment and authority, conflicts, availability, signing/recovery custody and offline arrangements are established under O09 and the related human gates. Two author-controlled accounts, a synthetic signature, a successful test, a role label or a closed implementation ticket cannot clear that hold. There is no solo fallback. Provider provisioning, external deployment, real-user access and persistent schedules still require their own explicit authorization.

Recorded results and limitations belong in `privilege-evidence.md`; this procedure itself is not a test result or a passed E06/E12/E22/E24 checkpoint.
