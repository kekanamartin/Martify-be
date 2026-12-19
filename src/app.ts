import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import pinoHttp from 'pino-http';
import crypto from 'node:crypto';
import { env } from './config/env';
import { logger } from './lib/logger';
import { localRoot } from './services/storage';
import { authenticate } from './middleware/authenticate';
import { apiLimiter } from './middleware/rate-limit';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import authRoutes from './modules/auth/routes';
import catalogueRoutes from './modules/catalogue/routes';
import publicRoutes from './modules/public/routes';
import vendorRoutes, { applications } from './modules/vendor/routes';
import accountRoutes from './modules/account/routes';
import opsRoutes from './modules/ops/routes';
import devRoutes from './modules/dev/routes';
import { adminRouter } from './modules/admin/router';
import './modules/admin/overview';
import './modules/admin/vendors';
import './modules/admin/catalogue';
import './modules/admin/people';
import './modules/admin/settings';

export const API_PREFIX = '/api/v1';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const id = (req.headers['x-request-id'] as string) || crypto.randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      autoLogging: { ignore: (req) => req.url === `${API_PREFIX}/health` },
    }),
  );
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: env.CORS_ORIGINS.split(',').map((o) => o.trim()), credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  // Public files only (product images). Vendor documents live under private/ and are never served here.
  app.use('/files/public', express.static(`${localRoot}/public`, { fallthrough: false, maxAge: '7d', index: false }));

  const api = express.Router();
  api.use(apiLimiter);
  api.use(authenticate);
  for (const r of [publicRoutes, catalogueRoutes, authRoutes, applications, vendorRoutes, accountRoutes, opsRoutes, adminRouter]) {
    api.use(r.prefix || '/', r.router);
  }
  if (env.DEV_OUTBOX) api.use(devRoutes.prefix, devRoutes.router);
  app.use(API_PREFIX, api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
