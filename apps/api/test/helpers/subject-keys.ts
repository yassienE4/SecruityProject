import type { Pool } from 'pg';
import { subjectKeyIdOf, type SubjectKeys } from '../../src/record-crypto';
import { unwrapSubjectKey } from '../../src/subject-keys';

/**
 * The per-student data keys (SRS M07-05) the given stored values name, read
 * through a plain pg pool and unwrapped with the test keyring, so a fixture can
 * open what the API sealed.
 */
export async function subjectKeysFor(
  admin: Pick<Pool, 'query'>,
  stored: Iterable<string | null | undefined>,
): Promise<SubjectKeys> {
  const ids = [
    ...new Set(
      [...stored]
        .map((value) => subjectKeyIdOf(value))
        .filter((id): id is string => id !== null),
    ),
  ];
  const keys = new Map<string, Buffer | null>();
  if (!ids.length) return keys;
  const rows = (
    await admin.query(
      `SELECT id, person_id AS "personId", wrapping_key_version AS version,
         wrapped_key AS wrapped FROM subject_key WHERE id = ANY($1::uuid[])`,
      [ids],
    )
  ).rows as {
    id: string;
    personId: string;
    version: number;
    wrapped: Buffer | null;
  }[];
  for (const row of rows)
    keys.set(
      row.id,
      row.wrapped
        ? unwrapSubjectKey(row.id, row.personId, row.version, row.wrapped)
        : null,
    );
  return keys;
}
