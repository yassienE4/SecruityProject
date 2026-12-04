import {
  bindingDigest,
  bindingVerdict,
  deviceFamily,
  networkPrefix,
  sessionContext,
} from '../../src/device-binding';

describe('session device binding (SRS M06-05)', () => {
  it('reduces a User-Agent to browser and OS family, ignoring versions', () => {
    const chrome130 =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
    const chrome131 = chrome130.replace('130.0.0.0', '131.0.0.0');
    expect(deviceFamily(chrome130)).toBe('chrome/windows');
    expect(deviceFamily(chrome131)).toBe(deviceFamily(chrome130));
    expect(
      deviceFamily(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
      ),
    ).toBe('edge/windows');
    expect(
      deviceFamily(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('safari/ios');
    expect(
      deviceFamily(
        'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
      ),
    ).toBe('firefox/linux');
    expect(deviceFamily(undefined)).toBe('other/other');
  });

  it('keeps the IPv4 /24 and the IPv6 /48', () => {
    expect(networkPrefix('203.0.113.7')).toBe('203.0.113.0/24');
    expect(networkPrefix('203.0.113.250')).toBe(networkPrefix('203.0.113.7'));
    expect(networkPrefix('203.0.114.7')).not.toBe(networkPrefix('203.0.113.7'));
    expect(networkPrefix('::ffff:203.0.113.7')).toBe('203.0.113.0/24');
    expect(networkPrefix('2001:db8:1234:5678::1')).toBe('2001:db8:1234::/48');
    expect(networkPrefix('2001:db8:1234:ffff::9')).toBe(
      networkPrefix('2001:db8:1234:5678::1'),
    );
    expect(networkPrefix('::1')).toBe('0:0:0::/48');
    expect(networkPrefix(undefined)).toBe('literal:');
  });

  it('stores per-user digests, never the raw values', () => {
    const digest = bindingDigest('network', 'user-a', '203.0.113.0/24');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain('203');
    expect(bindingDigest('network', 'user-b', '203.0.113.0/24')).not.toBe(
      digest,
    );
    expect(bindingDigest('device', 'user-a', '203.0.113.0/24')).not.toBe(
      digest,
    );
  });

  it('ranks device drift above network drift', () => {
    const chrome = 'Mozilla/5.0 (Macintosh) Chrome/130.0 Safari/537.36';
    const firefox = 'Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/140.0';
    const home = sessionContext('user', chrome, '198.51.100.4');
    expect(
      bindingVerdict(home, sessionContext('user', chrome, '198.51.100.99')),
    ).toBe('bound');
    expect(
      bindingVerdict(home, sessionContext('user', chrome, '192.0.2.4')),
    ).toBe('network-drift');
    expect(
      bindingVerdict(home, sessionContext('user', firefox, '198.51.100.4')),
    ).toBe('device-drift');
    expect(
      bindingVerdict(home, sessionContext('user', firefox, '192.0.2.4')),
    ).toBe('device-drift');
  });
});
