# Runtime keyring provisioning and rotation

Operator-only procedure. The runtime keys are **not** database rows and **not**
repository files. They live in one owner-readable JSON file that the API and
worker read at startup:

```
AEGIS_KEYRING_FILE=/run/aegis/keys/keyring.json   # 0600, runtime identity only
```

The loader refuses a keyring that is group/world-readable, is not a regular
file, is not valid JSON, has duplicate IDs, repeats a purpose+version, reuses
one secret across purposes, or contains unexpected fields. Unknown purposes and
unknown key versions fail closed.

> **Status:** this procedure is written and reviewed, but has never been run
> against a real host, real `systemd` credential directory or real custodian. See
> `docs/security/encrypted-runtime-evidence.md` for exactly what _was_ exercised
> (a synthetic fixture) and what remains an open gate.

## Format

```json
{
  "formatVersion": 1,
  "keys": [
    {
      "purpose": "totp",
      "version": 1,
      "id": "totp-2026-10-a",
      "material": "<64 hex>"
    },
    {
      "purpose": "session",
      "version": 1,
      "id": "session-2026-10-a",
      "material": "<64 hex>"
    },
    {
      "purpose": "mail",
      "version": 1,
      "id": "mail-2026-10-a",
      "material": "<64 hex>"
    },
    {
      "purpose": "backup",
      "version": 1,
      "id": "backup-2026-10-a",
      "material": "<64 hex>"
    },
    {
      "purpose": "audit-checkpoint",
      "version": 1,
      "id": "audit-2026-10-a",
      "material": "<64 hex>"
    },
    {
      "purpose": "record",
      "version": 1,
      "id": "record-2026-12-a",
      "material": "<64 hex>"
    },
    {
      "purpose": "signing",
      "version": 1,
      "id": "signing-2026-12-a",
      "material": "<64 hex>"
    }
  ]
}
```

Rules:

- Seven purposes are separate: TOTP, session signing, invitation-mail, backup,
  audit-checkpoint, record and signing. `record` encrypts grade feedback and
  correction reasons (SRS M07-02) and wraps the per-student data keys used for
  crypto-shredding (SRS M07-05). `signing` is the Ed25519 seed that signs
  transcripts (SRS M04-02); its public half is published, older versions stay
  so earlier transcripts still verify. `aegis keyring-add record|signing`
  appends either to an existing keyring. Reusing one secret for two purposes is
  rejected outright.
- `version` is a positive integer. `id` is a stable operator label
  (`^[a-z0-9][a-z0-9._-]{0,63}$`) recorded beside each TOTP seed so rotation is
  auditable without storing key material.
- The **highest version per purpose is active**; older versions stay loaded so
  existing ciphertext remains readable after a rotation.
- The file itself is never committed, never logged and never copied into the
  database. `git grep` for a key material value must return nothing.

## Generating material

```sh
# Five independent 256-bit secrets, printed once to the terminal only.
for purpose in totp session mail backup audit-checkpoint record; do
  printf '%s ' "$purpose"; openssl rand -hex 32
done
```

Do not paste the output into a ticket, chat or commit. Enter it directly into the
protected file with an editor that does not write swap to disk
(`vim -n`), or pipe it through `install -m 0600 /dev/stdin`.

## Rotation

Rotation is additive and never destructive:

1. Append a new entry for the purpose with `version = previous + 1` and a new
   `id`; keep every earlier version.
2. Reload the API and worker. New TOTP enrollments are sealed with the new
   version; existing factors keep decrypting with the version recorded in
   `totp_factor.key_version`.
3. Re-enroll or migrate old factors at your own pace. `totp_factor.key_id`
   shows which named key sealed each unverified/verified seed.
4. Only remove an old version after no row references it:
   `SELECT DISTINCT key_version FROM totp_factor ORDER BY 1;`
5. Session rotation is immediate for new cookies; the previous session secret
   remains accepted for the rotation window so live sessions are not dropped.

A `backup` or `audit-checkpoint` key must **never** be removed before its
corresponding off-host artefacts are re-encrypted; the application refuses an
unknown version rather than returning a wrong-key result.

## Recovery copy

A separately stored, protected copy of the keyring is required, because losing
the only copy makes every encrypted TOTP seed and the invitation-mail ciphertext
unrecoverable.

- Take the copy **before** a rotation and label it with the highest version it
  contains.
- Store it on a medium that is not the encrypted data volume, so losing the
  volume does not lose the keys.
- The copy is itself a secret: protect it with a passphrase or hardware token,
  and record only the _identity_ of the holder in the operator register.
- Verify the copy by restoring it to a scratch directory and running the same
  loader the application uses — never by pasting material into a shell history.

`pnpm verify:key-custody` exercises exactly that restore-and-load loop with
**synthetic** keys in a temporary directory. It proves the loader and the
rotation/restore behaviour; it does _not_ prove that a second person holds the
copy. Actual independent human custody remains an open gate.
