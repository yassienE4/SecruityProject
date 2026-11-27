import { parseKeyring } from '../../src/keyring';
import {
  encodeBatch,
  genesisMac,
  sealCheckpoint,
  verifyExport,
  type AuditExportRow,
  type ExportedObject,
} from '../../src/audit-export-integrity';

const material = (seed: number) =>
  seed.toString(16).padStart(2, '0').repeat(32);

const keyring = parseKeyring({
  formatVersion: 1,
  keys: [
    {
      purpose: 'audit-checkpoint',
      version: 1,
      id: 'audit-checkpoint-a',
      material: material(7),
    },
  ],
});
const key = keyring.active('audit-checkpoint');

const otherKeyring = parseKeyring({
  formatVersion: 1,
  keys: [
    {
      purpose: 'audit-checkpoint',
      version: 1,
      id: 'audit-checkpoint-a',
      material: material(9),
    },
  ],
});

const row = (n: number): AuditExportRow => ({
  id: `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`,
  action: 'synthetic.person.created',
  actorId: null,
  targetId: `10000000-0000-4000-8000-${n.toString().padStart(12, '0')}`,
  correlationId: `20000000-0000-4000-8000-${n.toString().padStart(12, '0')}`,
  outcome: 'success',
  createdAt: new Date(Date.UTC(2026, 10, 27, 12, 0, n)),
});

/** Three chained batches of two rows each, as an exporter would produce them. */
function chain(count = 3): ExportedObject[] {
  const objects: ExportedObject[] = [];
  let previousMac = genesisMac;
  for (let sequence = 1; sequence <= count; sequence += 1) {
    const rows = [row(sequence * 2 - 1), row(sequence * 2)];
    const batch = encodeBatch(rows);
    const checkpoint = sealCheckpoint(
      {
        sequence,
        rows,
        batch,
        previousMac,
        sealedAt: new Date(Date.UTC(2026, 10, 27, 12, 5 * sequence)),
      },
      key,
    );
    previousMac = checkpoint.mac;
    objects.push({
      sequence,
      batch,
      checkpoint: Buffer.from(JSON.stringify(checkpoint)),
    });
  }
  return objects;
}

const problems = (objects: ExportedObject[], ring = keyring) =>
  verifyExport(objects, ring).findings.map(
    (finding) => `${finding.sequence}:${finding.problem}`,
  );

describe('audit export integrity', () => {
  it('accepts an untouched chain', () => {
    const result = verifyExport(chain(), keyring);
    expect(result).toEqual({
      ok: true,
      findings: [],
      batches: 3,
      rows: 6,
      head: { sequence: 3, mac: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
  });

  it('encodes a batch as one JSON object per line with no extra fields', () => {
    expect(encodeBatch([row(1)]).toString('utf8')).toBe(
      '{"id":"00000000-0000-4000-8000-000000000001","action":"synthetic.person.created","actorId":null,"targetId":"10000000-0000-4000-8000-000000000001","correlationId":"20000000-0000-4000-8000-000000000001","outcome":"success","createdAt":"2026-11-27T12:00:01.000Z"}\n',
    );
  });

  it('detects an edited audit row', () => {
    const objects = chain();
    objects[1]!.batch = Buffer.from(
      objects[1]!.batch!.toString('utf8').replace('success', 'failure'),
    );
    expect(problems(objects)).toEqual(['2:content-mismatch']);
  });

  it('detects a checkpoint rewritten without the key', () => {
    const objects = chain();
    const forged = JSON.parse(objects[1]!.checkpoint!.toString('utf8'));
    forged.sealedAt = '2026-01-01T00:00:00.000Z';
    objects[1]!.checkpoint = Buffer.from(JSON.stringify(forged));
    expect(problems(objects)).toEqual(['2:mac-invalid']);
  });

  it('detects a whole chain re-sealed with a different key', () => {
    expect(problems(chain(), otherKeyring)).toEqual([
      '1:mac-invalid',
      '2:mac-invalid',
      '3:mac-invalid',
    ]);
  });

  it('detects a deleted middle batch and checkpoint', () => {
    const objects = chain();
    objects.splice(1, 1);
    expect(problems(objects)).toEqual(['2:missing', '3:chain-break']);
  });

  it('detects a batch whose checkpoint is missing', () => {
    const objects = chain();
    delete objects[2]!.checkpoint;
    expect(problems(objects)).toEqual(['3:checkpoint-missing']);
  });

  it('detects batches swapped between sequences', () => {
    const objects = chain();
    const first = objects[0]!.batch;
    objects[0]!.batch = objects[1]!.batch;
    objects[1]!.batch = first;
    expect(problems(objects)).toEqual([
      '1:content-mismatch',
      '2:content-mismatch',
    ]);
  });

  it('requires sequence 1 to start from the genesis value', () => {
    const objects = chain();
    const tampered = JSON.parse(objects[0]!.checkpoint!.toString('utf8'));
    tampered.previousMac = 'f'.repeat(64);
    objects[0]!.checkpoint = Buffer.from(JSON.stringify(tampered));
    expect(problems(objects)).toContain('1:chain-break');
  });

  /** The local checkpoint copy for sequences `from..to`, as the table holds it. */
  const localCopy = (objects: ExportedObject[], from: number, to: number) =>
    objects
      .filter((item) => item.sequence >= from && item.sequence <= to)
      .map((item) => ({
        sequence: item.sequence,
        mac: (JSON.parse(item.checkpoint!.toString('utf8')) as { mac: string })
          .mac,
        confirmed: true,
      }));

  it('accepts a chain whose oldest batches expired, but not a missing tail', () => {
    const objects = chain();
    expect(
      verifyExport(objects.slice(1), keyring, {
        local: localCopy(objects, 2, 3),
      }).ok,
    ).toBe(true);
    expect(
      verifyExport(objects.slice(0, 2), keyring, {
        local: localCopy(objects, 1, 3),
      }).findings,
    ).toEqual([{ sequence: 3, problem: 'missing-tail' }]);
  });

  it('detects deletion of the oldest batches that are not yet due to expire', () => {
    const objects = chain();
    expect(
      verifyExport(objects.slice(1), keyring, {
        local: localCopy(objects, 1, 3),
      }).findings,
    ).toEqual([{ sequence: 1, problem: 'missing' }]);
  });

  it('detects a remote checkpoint that differs from the local copy', () => {
    const objects = chain();
    const local = localCopy(objects, 1, 3);
    local[1]!.mac = 'a'.repeat(64);
    expect(verifyExport(objects, keyring, { local }).findings).toEqual([
      { sequence: 2, problem: 'differs-from-local' },
    ]);
  });

  it('detects remote batches the local copy does not know', () => {
    const objects = chain();
    expect(
      verifyExport(objects, keyring, { local: localCopy(objects, 1, 2) })
        .findings,
    ).toEqual([{ sequence: 3, problem: 'unknown-to-local' }]);
  });

  it('allows a sealed but unconfirmed batch to be absent remotely', () => {
    const objects = chain();
    const local = localCopy(objects, 1, 3);
    local[2]!.confirmed = false;
    expect(verifyExport(objects.slice(0, 2), keyring, { local }).ok).toBe(true);
  });

  it('reports a malformed checkpoint instead of throwing', () => {
    const objects = chain();
    objects[0]!.checkpoint = Buffer.from('{not json');
    expect(problems(objects)).toEqual([
      '1:checkpoint-malformed',
      '2:chain-break',
    ]);
  });
});
