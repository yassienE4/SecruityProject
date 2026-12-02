import type { NextConfig } from 'next';

const configuration: NextConfig = {
  poweredByHeader: false,
  // The dev server is reached through the edge, so the browser's Host is the
  // intended origin rather than the Next listener address.
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
          // ASVS v5.0.0-3.4.8 (#31). Aegis opens no cross-origin windows.
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          { key: 'Cache-Control', value: 'private, no-store' },
          // The Content-Security-Policy for documents is emitted per request
          // by proxy.ts, because only it knows the nonce Next's own bootstrap
          // scripts carry. It is deliberately not set here: a static value
          // would either duplicate the dynamic one or weaken it.
        ],
      },
    ];
  },
};

export default configuration;
