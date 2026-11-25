import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import connectPgSimple from 'connect-pg-simple';
import session from 'express-session';
import { json, type ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import { Pool } from 'pg';
import { AppModule } from './app.module';
import { readApiEnvironment } from './environment';
import { databaseTimeouts } from './database-timeouts';
import { SafeErrorFilter } from './error.filter';
import { logger } from './logger';
import { checkOrigin, csrfSynchronisedProtection } from './security';
import { sessionCookie } from './session-policy';
import { InvitationService } from './invitation.service';
import { assertStartupStorage } from './environment';
import { trustedClientAddress, trustedProxyList } from './client-address';
import { readKeyring, sessionSecrets } from './keyring';
import { AccessLogRecorder } from './access-log';
import {
  accessLogMethods,
  routeClass,
  type RouteClass,
} from './privacy-policy';

export async function createApplication() {
  const environment = readApiEnvironment();
  const release = environment.APP_MODE === 'synthetic-release';
  // Fail closed before any database, session or file work: a missing, unmounted
  // or mis-mounted encrypted volume must not degrade to an ordinary directory.
  const storage = assertStartupStorage(environment);
  const keyring = readKeyring({ ...process.env, ...environment });
  const sessionSecret = sessionSecrets(keyring);
  if (sessionSecret.length === 0)
    throw new Error('No session-signing key is configured');
  const pool = new Pool({
    connectionString: environment.DATABASE_URL,
    max: 3,
    ...databaseTimeouts,
  });
  pool.on('error', () => logger.error({ event: 'session.database.failed' }));
  const Store = connectPgSimple(session);
  const store = new Store({
    pool,
    tableName: 'session',
    createTableIfMissing: false,
    pruneSessionInterval: false,
    errorLog: () => logger.error({ event: 'session.store.failed' }),
  });
  let application: NestExpressApplication | undefined;
  let flushAccessLog: (() => Promise<void>) | undefined;
  const close = async () => {
    try {
      // Flush before ending the pool: the last few requests must reach the log,
      // and a pending write must not be cut off by `pool.end()`.
      await flushAccessLog?.().catch(() => undefined);
      await application?.close();
    } finally {
      store.close();
      await pool.end();
    }
  };
  try {
    application = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: false,
      bodyParser: false,
      abortOnError: false,
    });
    application.set('trust proxy', false);
    application.disable('x-powered-by');
    application.setGlobalPrefix('api');
    application.useGlobalFilters(new SafeErrorFilter());
    // Before helmet, session and the throttles: the client address must be
    // settled once, from the edge's attestation only.
    application.use(
      trustedClientAddress({
        addresses: trustedProxyList(environment.TRUSTED_PROXY_ADDRESSES),
        token: environment.AEGIS_EDGE_TOKEN,
      }),
    );
    if (release)
      application.use(
        (
          request: import('express').Request,
          _response: import('express').Response,
          next: import('express').NextFunction,
        ) => {
          // The public edge speaks only HTTPS. Express-session needs that fact to
          // issue a Secure cookie; it is asserted only for a request carrying a
          // surviving edge attestation, after every client copy was deleted.
          if (request.headers['x-aegis-client-address'])
            request.headers['x-forwarded-proto'] = 'https';
          next();
        },
      );
    application.use(helmet({ strictTransportSecurity: false }));
    application.use(
      (
        _request: import('express').Request,
        response: import('express').Response,
        next: import('express').NextFunction,
      ) => {
        response.set('Cache-Control', 'private, no-store');
        next();
      },
    );
    application.use(json({ limit: '16kb', strict: true }));
    // The local access log: method, route class and instant, written in bounded
    // batches. It is installed before the session middleware so an unauthenticated
    // or oversized request is still counted, and it records no address, account,
    // session, query or body — `routeClass` maps the path to one of eight closed
    // classes, so the log cannot become a second copy of the data it ages out.
    const accessLog = new AccessLogRecorder(pool);
    const recordAccess = accessLog.record.bind(accessLog);
    application.use(
      (
        request: import('express').Request,
        _response: import('express').Response,
        next: import('express').NextFunction,
      ) => {
        const method = request.method.toUpperCase();
        if ((accessLogMethods as readonly string[]).includes(method))
          recordAccess({
            method,
            routeClass: routeClass(request.path) as RouteClass,
          });
        next();
      },
    );
    accessLog.start();
    const closeAccessLog = async () => {
      await accessLog.close();
    };
    application.use(
      session({
        store,
        ...sessionCookie(release),
        ...(release ? { proxy: true } : {}),
        secret: sessionSecret,
        resave: false,
        saveUninitialized: false,
        rolling: true,
      }),
    );
    application.use(checkOrigin(environment.APP_ORIGIN));
    application.use(csrfSynchronisedProtection);
    const safeMiddlewareError: ErrorRequestHandler = async (
      error: unknown,
      _request,
      response,
      _next,
    ) => {
      let status =
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        typeof error.status === 'number' &&
        [400, 403, 413].includes(error.status)
          ? error.status
          : 500;
      if (status === 403) {
        try {
          await application!.get(InvitationService).denied('browser.request');
        } catch {
          status = 500;
        }
      }
      if (status === 500) logger.error({ event: 'middleware.failed' });
      response
        .status(status)
        .json({ status: status === 500 ? 'unavailable' : 'request-rejected' });
    };
    application.use(safeMiddlewareError);
    await application.init();
    flushAccessLog = closeAccessLog;
    return {
      application,
      close,
      storage,
      accessLog,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
