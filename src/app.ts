import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';

import type { BffDeps } from './auth/guards.js';
import type { SessionStore } from './auth/session-store.js';
import type { BffEnv } from './config/env.js';
import { KsmClient } from './ksm/client.js';
import { apiFail, BffHttpError } from './lib/errors.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerSsoRoutes } from './routes/sso.routes.js';
import { registerFilesRoutes } from './routes/files.routes.js';
import { registerPayrollRoutes } from './routes/payroll.routes.js';

export type BuildAppOptions = {
  env: BffEnv;
  store: SessionStore;
  fetchImpl?: typeof fetch;
  enableLogger?: boolean;
};

export function buildMobileBffApp(opts: BuildAppOptions) {
  const app = Fastify({
    logger:
      opts.enableLogger === false
        ? false
        : {
            level: opts.env.LOG_LEVEL,
            redact: [
              'req.headers.authorization',
              'req.headers["x-api-key"]',
              'req.headers["x-client-id"]',
              'req.body.password',
              'req.body.newPassword',
              'req.body.currentPassword',
              'req.body.refreshToken',
            ],
          },
  });

  const allowedOrigins = opts.env.CORS_ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  void app.register(cors, {
    origin: allowedOrigins.includes('*') ? true : allowedOrigins,
    credentials: false,
  });

  void app.register(multipart, {
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  });

  void app.register(rateLimit, {
    global: false,
    max: 30,
    timeWindow: '1 minute',
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof BffHttpError) {
      return reply
        .status(error.status)
        .send(apiFail(error.status, error.errorCode, error.message, error.details));
    }
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    const message =
      status === 500
        ? 'Internal server error'
        : error instanceof Error
          ? error.message
          : 'Unexpected error';
    return reply.status(status).send(apiFail(status, 'INTERNAL_ERROR', message));
  });

  const deps: BffDeps = {
    env: opts.env,
    store: opts.store,
    ksm: new KsmClient(opts.env, opts.fetchImpl),
  };

  // Avant les routes de connexion : son contrôle s'applique à elles.
  registerSsoRoutes(app, deps);
  registerAuthRoutes(app, deps);
  registerFilesRoutes(app, deps);
  registerPayrollRoutes(app, deps);

  return app;
}
