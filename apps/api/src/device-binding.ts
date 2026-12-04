import { createHash } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

/**
 * Session context binding (SRS M06-05).
 *
 * An authenticated session remembers two coarse facts about the client that
 * completed MFA, each stored only as a salted digest:
 *
 * - the **device family**: browser engine family plus operating-system family,
 *   deliberately ignoring versions so an automatic browser update is not a
 *   drift; and
 * - the **network**: the IPv4 /24 or IPv6 /48 the client came from.
 *
 * A different device family on a live session is treated as a stolen cookie and
 * ends the session. A different network is ordinary (Wi-Fi to mobile data, a
 * VPN) but still suspicious, so it suspends the session until the person proves
 * possession of their second factor again. Neither fact is a security boundary
 * on its own: the User-Agent is attacker-controlled, so binding only raises the
 * cost of replaying a stolen cookie and never replaces `HttpOnly`, `Secure`,
 * `SameSite=Strict` and server-side revocation.
 */

export type BindingVerdict = 'bound' | 'device-drift' | 'network-drift';

const browsers: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, 'edge'],
  [/\bOPR\/|\bOpera\b/, 'opera'],
  [/\bFirefox\/|\bFxiOS\//, 'firefox'],
  [/\bChrome\/|\bCriOS\/|\bChromium\//, 'chrome'],
  [/\bSafari\//, 'safari'],
];
const systems: [RegExp, string][] = [
  [/\bAndroid\b/, 'android'],
  [/\biPhone\b|\biPad\b|\biPod\b/, 'ios'],
  [/\bWindows\b/, 'windows'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macos'],
  [/\bCrOS\b/, 'chromeos'],
  [/\bLinux\b/, 'linux'],
];

/** Browser family and OS family, never versions. Unknown clients share one bucket. */
export function deviceFamily(userAgent: string | undefined): string {
  const value = (userAgent ?? '').slice(0, 512);
  const browser = browsers.find(([pattern]) => pattern.test(value))?.[1];
  const system = systems.find(([pattern]) => pattern.test(value))?.[1];
  return `${browser ?? 'other'}/${system ?? 'other'}`;
}

function expandIPv6(address: string): number[] | undefined {
  const [head = '', tail] = address.split('::');
  if (address.split('::').length > 2) return undefined;
  const parse = (part: string) =>
    part === '' ? [] : part.split(':').map((group) => parseInt(group, 16));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (tail === undefined && missing !== 0)) return undefined;
  const groups = [...left, ...Array<number>(missing).fill(0), ...right];
  return groups.every((group) => Number.isInteger(group) && group >= 0)
    ? groups
    : undefined;
}

/** IPv4 /24 or IPv6 /48. Anything unparseable is its own literal network. */
export function networkPrefix(address: string | undefined): string {
  const value = (address ?? '').replace(/^::ffff:/i, '');
  if (isIPv4(value)) return `${value.split('.').slice(0, 3).join('.')}.0/24`;
  if (isIPv6(value)) {
    const groups = expandIPv6(value.split('%')[0]!);
    if (groups)
      return `${groups
        .slice(0, 3)
        .map((group) => group.toString(16))
        .join(':')}::/48`;
  }
  return `literal:${value.slice(0, 64)}`;
}

/** Per-user salted digest, so the stored value is neither the address nor comparable across users. */
export function bindingDigest(
  kind: 'device' | 'network',
  userId: string,
  value: string,
): string {
  return createHash('sha256')
    .update(`aegis-session-binding:${kind}:${userId}:${value}`)
    .digest('hex');
}

export type SessionContext = { device: string; network: string };

export function sessionContext(
  userId: string,
  userAgent: string | undefined,
  address: string | undefined,
): SessionContext {
  return {
    device: bindingDigest('device', userId, deviceFamily(userAgent)),
    network: bindingDigest('network', userId, networkPrefix(address)),
  };
}

/** Device drift outranks network drift: a different browser is never just a new network. */
export function bindingVerdict(
  stored: { device: string; network: string },
  current: SessionContext,
): BindingVerdict {
  if (stored.device !== current.device) return 'device-drift';
  if (stored.network !== current.network) return 'network-drift';
  return 'bound';
}
