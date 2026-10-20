import { csrfSync } from 'csrf-sync';
import type { RequestHandler } from 'express';

export const { generateToken, csrfSynchronisedProtection } = csrfSync({
  getTokenFromRequest: (request) => request.get('x-csrf-token'),
});

export function checkOrigin(expectedOrigin: string): RequestHandler {
  return (request, response, next) => {
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      request.get('origin') !== expectedOrigin
    ) {
      response.status(403).json({ status: 'forbidden' });
      return;
    }
    next();
  };
}
