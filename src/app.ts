import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import pinoHttp from 'pino-http';
import crypto from 'node:crypto';
import { env, isProd } from './config/env';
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
import devPayfastRoutes from './modules/dev/payfast';
import { cartRoutes, checkoutRoutes, couponRoutes, notificationRoutes, shopPublic, wishlistRoutes } from './modules/commerce/shop-routes';
import shopAccountRoutes from './modules/commerce/account-routes';
import shopVendorRoutes from './modules/commerce/vendor-routes';
import { adminRouter } from './modules/admin/router';
import { warehouseRoutes } from './modules/logistics/warehouse-routes';
import { fulfilmentRoutes } from './modules/logistics/fulfilment-routes';
import { vendorInboundRoutes } from './modules/logistics/vendor-inbound-routes';
import { dcRoutes } from './modules/logistics/dc-routes';
import { retailPointRoutes } from './modules/logistics/retailpoint-routes';
import { accountReturnRoutes, retailPointReturnRoutes, warehouseReturnRoutes } from './modules/logistics/returns-routes';
import { customerLogisticsRoutes } from './modules/logistics/customer-routes';
import { driverRoutes } from './modules/logistics/driver-routes';
import { webhookRoutes } from './modules/logistics/webhook-routes';
import { inventoryReportRoutes } from './modules/logistics/reports';
import './modules/logistics/admin-routes';
import './modules/admin/overview';
import './modules/admin/vendors';
import './modules/admin/catalogue';
import './modules/admin/people';
import './modules/admin/settings';
import './modules/admin/commerce';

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
  // Keep the raw form body: the PayFast ITN signature is checked against the fields exactly as sent.
  app.use(express.urlencoded({ extended: false, limit: '1mb', verify: (req, _res, buf) => { (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8'); } }));

  // Public files only (product images). Vendor documents live under private/ and are never served here.
  app.use('/files/public', express.static(`${localRoot}/public`, { fallthrough: false, maxAge: '7d', index: false }));

  const api = express.Router();
  api.use(apiLimiter);
  api.use(authenticate);
  const routers = [
    publicRoutes, catalogueRoutes, authRoutes, applications, vendorRoutes, accountRoutes, opsRoutes, adminRouter,
    shopPublic, cartRoutes, wishlistRoutes, couponRoutes, checkoutRoutes, notificationRoutes, shopAccountRoutes, shopVendorRoutes,
    // Module 3: warehouses, logistics, Retail Points, returns, drivers, Shipday webhook, inventory reports
    warehouseRoutes, fulfilmentRoutes, warehouseReturnRoutes, vendorInboundRoutes, dcRoutes, retailPointRoutes, retailPointReturnRoutes,
    accountReturnRoutes, customerLogisticsRoutes, driverRoutes, webhookRoutes, inventoryReportRoutes,
  ];
  for (const r of routers) {
    api.use(r.prefix || '/', r.router);
  }
  if (env.DEV_OUTBOX) api.use(devRoutes.prefix, devRoutes.router);
  // Mock PayFast page and ITN simulator: never in production.
  if (!isProd && (env.PAYFAST_SIMULATOR || env.PAYFAST_MODE === 'mock')) api.use(devPayfastRoutes.prefix, devPayfastRoutes.router);
  // API answers are personal and change often: never let a browser or proxy keep or re-check them (a 304 has no body).
  app.use(API_PREFIX, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(API_PREFIX, api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
