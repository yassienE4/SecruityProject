# Simpsons University synthetic demo dataset

Issue #37 adds an operator command separate from `pnpm db:seed`. It is for the
**demo environment**, screenshots, the presentation and the later #32 capacity
test. It is not a model of Simpsons University's scenario production population.
The two bootstrap identities from `db:seed` remain neutral and cannot log in as
learning users. No existing test fixture is renamed.

From the repository root, after `pnpm local:setup`, local PostgreSQL startup,
`pnpm db:generate` and `pnpm db:migrate`:

```sh
AEGIS_SYNTHETIC_DEMO=1 pnpm db:seed:demo
```

The configured real ClamAV daemon must be running with fresh signatures, and
`AEGIS_PRIVATE_FILES_DIR` must exist under the configured storage guard. The
command checks the scanner before creating identities. For the existing local
scanner (when no integration run owns it):

```sh
docker compose --env-file .env -f compose.local.yml --profile test up -d --wait clamav-test
```

The seed accepts only the repository's existing local environment contract:
`APP_MODE=local`, `NODE_ENV=development` or `test`, a dedicated loopback
`aegis_local` database, and the explicit synthetic opt-in above. Production flags
are refused, including with the opt-in: this repository does not yet have a
production application adapter. This command does not authorize a VPS deployment
or weaken that gate. A future synthetic demo VPS adapter must retain the opt-in
and storage, database and scanner guards.

The target must be empty apart from the exact bootstrap identities. A session
advisory lock prevents concurrent seeds. An occupied target, an existing
credential file, or a partial prior run is refused; no academic history is erased,
no receipt time or scan verdict is invented, and no SQL guard is disabled. After
failure, inspect the partial dataset and the owner-only credential checkpoint.
Use a fresh, separately prepared disposable demo database and a new ignored local
credential file for a new run. Do not rerun against a real database.

Credentials are generated per account at execution time. Passwords and TOTP seeds
are saved only in `.local/demo-credentials.json`, created exclusively with mode
`0600` under the git-ignored `.local/` directory. The file records progress and
becomes `complete` only after every workflow succeeds. It contains role/scope and
fixture identifiers for selecting actors; it contains no real identity or contact.
Do not commit, copy into screenshots, or publish it. Normal command output contains
only status and the relative file path. PostgreSQL holds Argon2id password hashes
and authenticated encrypted TOTP seeds, using the existing keyring.

The dataset contains 500 generated accounts (440 students and 60 staff), all
`@example.invalid`. Staff cover instructor, teaching assistant, course coordinator,
academic manager, registrar, content officer, student support, platform
administrator, security officer, auditor and designated authority. There is one
university registry director and ordinary department registrars; instructors,
assistants and coordinators have explicit offering grants and teaching assignments.
Content officers have scoped role eligibility; publishing still requires a live
content duty, which this seed does not fabricate. Students have a self role and
one explicit enrollment each. Two labelled synthetic bootstrap actors exercise
local governance for all three privilege families. Their synthetic signatures and
decisions are not human appointments, legal clearance or evidence of actual
independent people.

The academic catalog contains two faculties, four departments, two terms and eight
courses/offerings. Both terms use UTC as a neutral display timezone; this does not
locate Simpsons University or choose a jurisdiction (scenario-baseline assumption
A09). Each offering has a published, genuinely scanned synthetic PDF,
a published announcement, a current assignment with an extension, and a completed
assignment with retained attempts and both draft and published results. One
published result has an independently decided **synthetic** amendment. PDFs contain
plain synthetic teaching text and are generated as valid single-page documents.

Catalog, membership, teaching, learning, scanning, marking, publication and amendment
state are created through the API's domain services and transactions, including
mandatory audit. Only generated identities and baseline student roles use the
explicit local bootstrap; student grants share the API's grant persistence
transaction but record `demo.student-role.bootstrapped`, a null system actor and
`synthetic-only` outcome, targeting the exact SELF assignment. These events identify
seed provenance rather than claiming a registrar's privilege decision. Enrollment
is separately performed and audited by the synthetic registrar through the ordinary
membership service. Staff roles use the signed synthetic bootstrap and normal privilege
request/decision services. Completed assignment deadlines are changed through the
ordinary versioned assignment edit after real receipts and scans complete. Nothing
backdates a submission or inserts an already published grade.

`pnpm test:integration --demo-only` runs the focused PostgreSQL/API acceptance test.
The full `pnpm test:integration` runs the neutral suites and queue checks, recreates
its disposable PostgreSQL container, then tests the demo against that clean target.
It removes test credentials and private-file bytes on completion. Local synthetic
checks do not establish capacity measurements, scenario production security,
human approval, regulatory compliance, or deployment readiness; those remain
separate obligations.
