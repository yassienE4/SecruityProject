import { ConflictException } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { Prisma } from './generated/prisma/client';
import { readKeyring, type Keyring } from './keyring';
import {
  subjectKeyIdOf,
  type SubjectKey,
  type SubjectKeys,
} from './record-crypto';

type Transaction = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;

/**
 * Per-student data keys for crypto-shredding (SRS M07-05).
 *
 * A data key is 32 random bytes generated in the API. The database stores it
 * only wrapped with AES-256-GCM under the keyring's `record` key, with the key
 * id, the student and the wrapping version as associated data, so a wrapped key
 * cannot be moved to another student. The unwrapped key lives only in memory for
 * the request that needs it.
 *
 * Destruction is `subject_key_shred(user)`, a SQL function the erasure
 * completion calls; the API has no UPDATE or DELETE on the table, and a guard
 * refuses any change other than live → destroyed.
 *
 * Limit: a backup taken before the erasure still holds the wrapped key until it
 * ages out of retention. A restore replays the audited destruction (restore.ts)
 * so the key does not come back to life in the restored database.
 */

function wrappingData(id: string, personId: string, version: number) {
  return Buffer.from(`aegis:subject-key:${id}:${personId}:v${version}`);
}

export function wrapSubjectKey(
  id: string,
  personId: string,
  material: Buffer,
  registry: Keyring = readKeyring(),
) {
  const key = registry.active('record');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.material, nonce);
  cipher.setAAD(wrappingData(id, personId, key.version));
  const ciphertext = Buffer.concat([cipher.update(material), cipher.final()]);
  return {
    version: key.version,
    wrapped: Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]),
  };
}

export function unwrapSubjectKey(
  id: string,
  personId: string,
  version: number,
  wrapped: Buffer,
  registry: Keyring = readKeyring(),
) {
  const key = registry.byVersion('record', version);
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key.material,
    wrapped.subarray(0, 12),
    { authTagLength: 16 },
  );
  decipher.setAAD(wrappingData(id, personId, version));
  decipher.setAuthTag(wrapped.subarray(12, 28));
  return Buffer.concat([
    decipher.update(wrapped.subarray(28)),
    decipher.final(),
  ]);
}

type Row = {
  id: string;
  personId: string;
  version: number;
  wrapped: Buffer | null;
};

/**
 * The student's live data key, created on first use. Refused once the key was
 * destroyed: new free text about an erased student is not written at all.
 */
export async function subjectKeyFor(
  transaction: Transaction,
  personId: string,
): Promise<SubjectKey> {
  const read = async () =>
    (
      await transaction.$queryRaw<Row[]>`
        SELECT id, person_id AS "personId", wrapping_key_version AS version,
          wrapped_key AS wrapped
        FROM subject_key WHERE person_id = ${personId}::uuid`
    )[0];
  let row = await read();
  if (!row) {
    const id = randomUUID();
    const material = randomBytes(32);
    const { version, wrapped } = wrapSubjectKey(id, personId, material);
    await transaction.$executeRaw`
      INSERT INTO subject_key(id, person_id, wrapping_key_version, wrapped_key)
      VALUES (${id}::uuid, ${personId}::uuid, ${version}, ${wrapped})
      ON CONFLICT (person_id) DO NOTHING`;
    row = await read();
  }
  if (!row?.wrapped)
    throw new ConflictException({
      status: 'request-rejected',
      description:
        'This student’s personal data was erased; no new free text can be recorded about them.',
    });
  return {
    id: row.id,
    material: unwrapSubjectKey(
      row.id,
      row.personId,
      row.version,
      Buffer.from(row.wrapped),
    ),
  };
}

/** Load and unwrap every data key the given stored values name. */
export async function loadSubjectKeys(
  transaction: Pick<Prisma.TransactionClient, '$queryRaw'>,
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
  const rows = await transaction.$queryRaw<Row[]>(
    Prisma.sql`SELECT id, person_id AS "personId",
        wrapping_key_version AS version, wrapped_key AS wrapped
      FROM subject_key WHERE id IN (${Prisma.join(
        ids.map((id) => Prisma.sql`${id}::uuid`),
      )})`,
  );
  for (const row of rows)
    keys.set(
      row.id,
      row.wrapped
        ? unwrapSubjectKey(
            row.id,
            row.personId,
            row.version,
            Buffer.from(row.wrapped),
          )
        : null,
    );
  return keys;
}
