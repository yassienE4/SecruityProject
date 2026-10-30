import type { Request } from 'express';
import {
  resolveClientAddress,
  trustedClientAddress,
  trustedProxyList,
} from '../../src/client-address';

const token = 'a'.repeat(64);
const edge = { addresses: ['127.0.0.1'], token };

function request(
  remoteAddress: string,
  headers: Record<string, string>,
  ip: string | undefined = remoteAddress,
) {
  const value = { socket: { remoteAddress }, headers } as unknown as Request;
  Object.defineProperty(value, 'ip', {
    configurable: true,
    writable: true,
    value: ip,
  });
  return value;
}

describe('trusted client address', () => {
  it('trusts nobody when no address list is configured', () => {
    expect(trustedProxyList(undefined)).toEqual([]);
    expect(trustedProxyList('')).toEqual([]);
    expect(
      resolveClientAddress({
        peer: '127.0.0.1',
        address: '198.51.100.7',
        token,
        trusted: { addresses: [], token },
      }),
    ).toBe('127.0.0.1');
  });

  it('discards CIDR ranges so a whole network cannot be trusted by accident', () => {
    expect(trustedProxyList('0.0.0.0/0, ::/0, localhost')).toEqual([]);
    expect(trustedProxyList('127.0.0.1, 172.18.0.1')).toEqual([
      '127.0.0.1',
      '172.18.0.1',
    ]);
  });

  it('believes the edge only when the peer and the token both match', () => {
    expect(
      resolveClientAddress({
        peer: '127.0.0.1',
        address: '198.51.100.7',
        token,
        trusted: edge,
      }),
    ).toBe('198.51.100.7');
    // Correct token, wrong peer: a direct connection cannot claim to be the
    // edge.
    expect(
      resolveClientAddress({
        peer: '203.0.113.5',
        address: '198.51.100.7',
        token,
        trusted: edge,
      }),
    ).toBe('203.0.113.5');
    // Correct peer, no or wrong token: a local process is not the edge.
    for (const presented of [undefined, '', 'wrong', token.slice(0, -1)])
      expect(
        resolveClientAddress({
          peer: '127.0.0.1',
          address: '198.51.100.7',
          token: presented,
          trusted: edge,
        }),
      ).toBe('127.0.0.1');
  });

  it('fails closed when the deployment configured no edge token', () => {
    expect(
      resolveClientAddress({
        peer: '127.0.0.1',
        address: '198.51.100.7',
        token: '',
        trusted: { addresses: ['127.0.0.1'], token: undefined },
      }),
    ).toBe('127.0.0.1');
  });

  it('falls back to the peer for every unusable attested value', () => {
    for (const address of [
      undefined,
      '',
      'not-an-ip',
      '127.0.0.1, 203.0.113.9',
      '::1%eth0',
      'localhost',
      42,
    ])
      expect(
        resolveClientAddress({
          peer: '127.0.0.1',
          address,
          token,
          trusted: edge,
        }),
      ).toBe('127.0.0.1');
  });

  it('accepts one literal address even with surrounding whitespace', () => {
    // HTTP peers strip optional whitespace, so ` 198.51.100.7 ` is one value,
    // not a chain. The parser must agree rather than silently demoting a real
    // client to the edge address.
    expect(
      resolveClientAddress({
        peer: '172.18.0.1',
        address: ' 198.51.100.7 ',
        token,
        trusted: { addresses: ['172.18.0.1'], token },
      }),
    ).toBe('198.51.100.7');
  });

  it('resolves IPv6 peers without normalisation surprises', () => {
    expect(
      resolveClientAddress({
        peer: '::1',
        address: '2001:db8::1',
        token,
        trusted: { addresses: ['::1'], token },
      }),
    ).toBe('2001:db8::1');
  });

  it('normalises a Docker-mapped IPv4 peer before the trust comparison', () => {
    const middleware = trustedClientAddress(edge);
    const value = request('::ffff:127.0.0.1', {
      'x-aegis-client-address': '198.51.100.7',
      'x-aegis-edge-token': token,
    });
    middleware(value, {} as never, () => undefined);
    expect(value.ip).toBe('198.51.100.7');
  });

  it('deletes every client-address header an untrusted peer sent', () => {
    const middleware = trustedClientAddress(edge);
    const value = request('203.0.113.5', {
      'x-aegis-client-address': '203.0.113.9',
      'x-aegis-edge-token': token,
      'x-forwarded-for': '203.0.113.9',
      'x-real-ip': '203.0.113.9',
      forwarded: 'for=203.0.113.9',
      cookie: 'aegis.local-session=synthetic',
    });
    middleware(value, {} as never, () => undefined);
    expect(value.ip).toBe('203.0.113.5');
    expect(value.headers).toEqual({
      cookie: 'aegis.local-session=synthetic',
    });
  });

  it('keeps only the attested address and never the edge secret', () => {
    const middleware = trustedClientAddress(edge);
    const value = request('127.0.0.1', {
      'x-aegis-client-address': '198.51.100.7',
      'x-aegis-edge-token': token,
      'x-forwarded-for': '203.0.113.9',
      'x-real-ip': '203.0.113.9',
    });
    middleware(value, {} as never, () => undefined);
    expect(value.ip).toBe('198.51.100.7');
    expect(value.headers).toEqual({
      'x-aegis-client-address': '198.51.100.7',
    });
  });

  it('leaves an absent peer address alone rather than inventing one', () => {
    const middleware = trustedClientAddress(edge);
    const value = {
      socket: {},
      headers: {
        'x-aegis-client-address': '198.51.100.7',
        'x-aegis-edge-token': token,
      },
      ip: undefined,
    } as unknown as Request;
    middleware(value, {} as never, () => undefined);
    expect(value.ip).toBeUndefined();
    expect(value.headers).toEqual({});
  });
});
