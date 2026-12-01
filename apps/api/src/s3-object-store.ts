import { createHash, createHmac } from 'node:crypto';

/**
 * A deliberately small S3-compatible client for the off-host audit export
 * (Backblaze B2's S3 API). Four operations, AWS Signature Version 4, no SDK.
 * Credentials are held in memory only and never appear in an error message.
 */

export interface ObjectStore {
  put(key: string, body: Buffer): Promise<void>;
  /** The object's bytes, or null when it does not exist. */
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export class ObjectStoreError extends Error {
  constructor(
    readonly operation: 'put' | 'get' | 'delete' | 'list',
    readonly status: number | 'network' | 'too-many-pages',
  ) {
    // The key and the response body are left out on purpose: a body can echo
    // request details, and the message ends up in logs and alert payloads.
    super(`Object store ${operation} failed (${status})`);
    this.name = 'ObjectStoreError';
  }
}

const emptySha256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const hash = (value: Buffer | string) =>
  createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string) =>
  createHmac('sha256', key).update(value).digest();

/** RFC 3986 unreserved characters stay; everything else is percent-encoded. */
function encode(value: string) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function signS3Request(input: {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  payloadSha256: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
}): Record<string, string> {
  const amzDate = input.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: input.url.host,
    'x-amz-content-sha256': input.payloadSha256,
    'x-amz-date': amzDate,
  };
  for (const [name, value] of Object.entries(input.headers ?? {}))
    headers[name.toLowerCase()] = value.trim();
  const names = Object.keys(headers).sort();
  const canonicalPath = input.url.pathname
    .split('/')
    .map((segment) => encode(decodeURIComponent(segment)))
    .join('/');
  const canonicalQuery = [...input.url.searchParams.entries()]
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  const canonicalRequest = [
    input.method,
    canonicalPath,
    canonicalQuery,
    names.map((name) => `${name}:${headers[name]}\n`).join(''),
    names.join(';'),
    input.payloadSha256,
  ].join('\n');
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    hash(canonicalRequest),
  ].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), 's3'),
    'aws4_request',
  );
  const signature = hmac(signingKey, stringToSign).toString('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}`,
  };
}

export type S3Configuration = {
  /** e.g. https://s3.eu-central-003.backblazeb2.com */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Per-request timeout. */
  timeoutMs?: number;
};

/** Path-style S3 client: `<endpoint>/<bucket>/<key>`. */
export class S3ObjectStore implements ObjectStore {
  constructor(
    private readonly configuration: S3Configuration,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private url(key: string, query?: Record<string, string>) {
    const url = new URL(this.configuration.endpoint);
    url.pathname = `/${this.configuration.bucket}/${key.split('/').map(encode).join('/')}`;
    for (const [name, value] of Object.entries(query ?? {}))
      url.searchParams.set(name, value);
    return url;
  }

  private async request(
    operation: ObjectStoreError['operation'],
    method: string,
    url: URL,
    body?: Buffer,
  ) {
    const headers = signS3Request({
      method,
      url,
      payloadSha256: body ? hash(body) : emptySha256,
      region: this.configuration.region,
      accessKeyId: this.configuration.accessKeyId,
      secretAccessKey: this.configuration.secretAccessKey,
      now: this.clock(),
      headers: body ? { 'content-type': 'application/octet-stream' } : {},
    });
    delete headers.host;
    try {
      return await fetch(url, {
        method,
        headers,
        body: body ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(this.configuration.timeoutMs ?? 30_000),
        redirect: 'error',
      });
    } catch {
      throw new ObjectStoreError(operation, 'network');
    }
  }

  async put(key: string, body: Buffer) {
    const response = await this.request('put', 'PUT', this.url(key), body);
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) throw new ObjectStoreError('put', response.status);
  }

  async get(key: string) {
    const response = await this.request('get', 'GET', this.url(key));
    if (response.status === 404) {
      await response.arrayBuffer().catch(() => undefined);
      return null;
    }
    if (!response.ok) throw new ObjectStoreError('get', response.status);
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(key: string) {
    const response = await this.request('delete', 'DELETE', this.url(key));
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok && response.status !== 404)
      throw new ObjectStoreError('delete', response.status);
  }

  async list(prefix: string) {
    const keys: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 1000; page += 1) {
      const query: Record<string, string> = { 'list-type': '2', prefix };
      if (token) query['continuation-token'] = token;
      const url = this.url('', query);
      url.pathname = `/${this.configuration.bucket}`;
      const response = await this.request('list', 'GET', url);
      if (!response.ok) throw new ObjectStoreError('list', response.status);
      const xml = await response.text();
      for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g))
        keys.push(unescapeXml(match[1]!));
      const next =
        /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
      if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !next) return keys;
      token = unescapeXml(next[1]!);
    }
    throw new ObjectStoreError('list', 'too-many-pages');
  }
}

function unescapeXml(value: string) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
