import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { S3ObjectStore } from '../../src/s3-object-store';

/**
 * A minimal path-style S3 endpoint for tests: PUT, GET, DELETE and
 * ListObjectsV2 over an in-memory map. It checks that every request carries a
 * SigV4 authorization header but does not verify the signature; the signer has
 * its own test against the published AWS vectors.
 */
export type FakeS3 = {
  store: S3ObjectStore;
  objects: Map<string, Buffer>;
  /** Fail the next `count` requests with `status`. */
  failNext(count: number, status?: number): void;
  /** Serve GET responses with one flipped byte. */
  corruptReads: boolean;
  requests: { method: string; key: string }[];
  close(): Promise<void>;
};

export async function startFakeS3(bucket = 'test-bucket'): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const requests: { method: string; key: string }[] = [];
  let failures = 0;
  let failureStatus = 500;
  const state = { corruptReads: false };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://fake');
      const [, bucketName, ...rest] = url.pathname.split('/');
      const key = rest.map(decodeURIComponent).join('/');
      requests.push({ method: request.method ?? '', key });
      if (
        bucketName !== bucket ||
        !/^AWS4-HMAC-SHA256 Credential=/.test(
          request.headers.authorization ?? '',
        )
      ) {
        response.writeHead(403).end();
        return;
      }
      if (failures > 0) {
        failures -= 1;
        response.writeHead(failureStatus).end('<Error>injected</Error>');
        return;
      }
      if (request.method === 'PUT') {
        objects.set(key, Buffer.concat(chunks));
        response.writeHead(200).end();
      } else if (request.method === 'DELETE') {
        objects.delete(key);
        response.writeHead(204).end();
      } else if (request.method === 'GET' && key === '') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const keys = [...objects.keys()]
          .filter((name) => name.startsWith(prefix))
          .sort();
        response
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${keys
              .map((name) => `<Contents><Key>${name}</Key></Contents>`)
              .join('')}</ListBucketResult>`,
          );
      } else if (request.method === 'GET') {
        const body = objects.get(key);
        if (!body) {
          response.writeHead(404).end();
          return;
        }
        const served = Buffer.from(body);
        if (state.corruptReads && served.length > 0) served[0]! ^= 0xff;
        response.writeHead(200).end(served);
      } else {
        response.writeHead(405).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const store = new S3ObjectStore({
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    region: 'eu-central-003',
    accessKeyId: 'synthetic-key-id',
    secretAccessKey: 'synthetic-application-key',
    timeoutMs: 5000,
  });
  return {
    store,
    objects,
    requests,
    failNext(count, status = 500) {
      failures = count;
      failureStatus = status;
    },
    get corruptReads() {
      return state.corruptReads;
    },
    set corruptReads(value: boolean) {
      state.corruptReads = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
