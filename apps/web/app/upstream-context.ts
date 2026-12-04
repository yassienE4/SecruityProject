/**
 * The client facts the API binds a session to (SRS M06-05), forwarded from an
 * incoming browser request to Nest.
 *
 * The edge's client-address attestation is passed on only when the presented
 * token matches this deployment's secret, and the configured secret (not the
 * client-supplied string) is what goes upstream. Next is not a trust boundary:
 * without the token the pair is dropped and Nest falls back to the TCP peer.
 * The User-Agent is forwarded as-is; it is a coarse, attacker-controlled
 * signal, so the API only ever compares its browser/OS family.
 */
export function upstreamContext(incoming: Headers): Record<string, string> {
  const forwarded: Record<string, string> = {};
  const userAgent = incoming.get('user-agent');
  if (userAgent) forwarded['user-agent'] = userAgent;
  const secret = process.env.AEGIS_EDGE_TOKEN;
  const presented = incoming.get('x-aegis-edge-token');
  const address = incoming.get('x-aegis-client-address');
  if (secret && presented && presented === secret && address) {
    forwarded['x-aegis-edge-token'] = secret;
    forwarded['x-aegis-client-address'] = address;
  }
  return forwarded;
}
