import pino from 'pino';

export const logger = pino({
  level: 'info',
  base: { service: 'aegis-local' },
  redact: {
    paths: [
      'password',
      'token',
      'secret',
      'cookie',
      'authorization',
      'headers',
      'body',
      'err',
      '*.password',
      '*.token',
      '*.secret',
      '*.cookie',
      '*.authorization',
      '*.connectionString',
    ],
    remove: true,
  },
});
