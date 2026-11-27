import pino, { type DestinationStream } from 'pino';

/**
 * Structured operational log. Fields that can carry a credential, seed, token,
 * request detail or body are removed, not masked, at any of the two top levels;
 * callers log event names, identifiers and counts instead.
 */
const sensitive = [
  'password',
  'token',
  'secret',
  'seed',
  'recoveryCode',
  'cookie',
  'authorization',
  'headers',
  'body',
  'err',
  'connectionString',
];

export function createLogger(destination?: DestinationStream) {
  return pino(
    {
      level: 'info',
      base: { service: 'aegis-local' },
      redact: {
        paths: [...sensitive, ...sensitive.map((name) => `*.${name}`)],
        remove: true,
      },
      hooks: {
        // pino copies an error's message into `msg` before redaction runs, and
        // a driver error message can quote a connection string or a value. Keep
        // only the error's class name.
        logMethod(args, method) {
          const [first, ...rest] = args as unknown[];
          if (first instanceof Error)
            return method.apply(this, [
              { errorName: first.name },
              ...rest,
            ] as Parameters<typeof method>);
          if (first && typeof first === 'object' && 'err' in first) {
            const { err, ...fields } = first as Record<string, unknown>;
            return method.apply(this, [
              {
                ...fields,
                ...(err instanceof Error ? { errorName: err.name } : {}),
              },
              ...rest,
            ] as Parameters<typeof method>);
          }
          return method.apply(this, args);
        },
      },
    },
    destination,
  );
}

export const logger = createLogger();
