import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import pinoHttp from 'pino-http';
import crypto from 'node:crypto';
import { env, isProd } from './config/env';
import { logger } from './lib/logger';
import { localRoot, storage } from './services/storage';
import { cronRoutes } from './modules/internal/cron';
import { authenticate } from './middleware/authenticate';
import { apiLimiter } from './middleware/rate-limit';
import { originGuard } from './middleware/origin-guard';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { notFound } from './lib/errors';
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
import './modules/finance/admin-routes';
import './modules/reports/routes';
import './modules/admin/retention';
import './modules/admin/integrations';
import { integrationApiRoutes } from './modules/integrations/routes';
import './modules/finance/events';
import { vendorReportRoutes } from './modules/reports/routes';
import { walletRoutes, vendorFinanceRoutes, earningsRoutes, disputeRoutes } from './modules/finance/routes';

export const API_PREFIX = '/api/v1';

const MIME_BY_EXT: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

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
      autoLogging: { ignore: (req) => req.url === `${API_PREFIX}/health` || req.url === `${API_PREFIX}/health/live` },
    }),
  );
  const allowedOrigins = env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // The API only sends JSON and files: nothing on it may be framed, scripted or embedded.
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] } },
    referrerPolicy: { policy: 'no-referrer' },
    hsts: isProd ? { maxAge: 31_536_000, includeSubDomains: true } : false,
  }));
  app.use((_req, res, next) => { res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()'); next(); });
  // Only the configured websites may call the API from a browser.
  app.use(cors({ origin: (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin)), credentials: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], maxAge: 600 }));
  app.use(originGuard(allowedOrigins));
  app.use(express.json({ limit: '1mb' }));
  // Keep the raw form body: the PayFast ITN signature is checked against the fields exactly as sent.
  app.use(express.urlencoded({ extended: false, limit: '1mb', verify: (req, _res, buf) => { (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8'); } }));

  // Public files only (product images). Vendor documents live under private/ and are never served here.
  if (storage.name === 'local') {
    app.use('/files/public', express.static(`${localRoot}/public`, { fallthrough: false, maxAge: '7d', index: false }));
  } else {
    // Bucket storage: the API hands the file on, so PUBLIC_FILES_URL can simply be API_PUBLIC_URL/files. With a public bucket
    // or CDN address in PUBLIC_FILES_URL, browsers go there directly and never reach this route.
    app.get(/^\/files\/(public\/[a-z0-9/_-]+\/[0-9a-f-]{36}\.[a-z0-9]+)$/i, async (req, res, next) => {
      try {
        const key = String(req.params[0]);
        const data = await storage.get(key).catch(() => null);
        if (!data) return next(notFound('File'));
        const type = MIME_BY_EXT[key.slice(key.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
        res.set({ 'Content-Type': type, 'Cache-Control': 'public, max-age=604800', 'X-Content-Type-Options': 'nosniff' }).send(data);
      } catch (err) {
        next(err);
      }
    });
  }

  // Scheduler calls (Vercel Cron): own secret, no sign-in, answered before everything else on the API.
  app.use(`${API_PREFIX}/internal/cron`, cronRoutes.router);

  const api = express.Router();
  api.use(apiLimiter);
  api.use(authenticate);
  const routers = [
    publicRoutes, catalogueRoutes, authRoutes, applications, vendorRoutes, accountRoutes, opsRoutes, adminRouter,
    shopPublic, cartRoutes, wishlistRoutes, couponRoutes, checkoutRoutes, notificationRoutes, shopAccountRoutes, shopVendorRoutes,
    // Module 3: warehouses, logistics, Retail Points, returns, drivers, Shipday webhook, inventory reports
    warehouseRoutes, fulfilmentRoutes, warehouseReturnRoutes, vendorInboundRoutes, dcRoutes, retailPointRoutes, retailPointReturnRoutes,
    accountReturnRoutes, customerLogisticsRoutes, driverRoutes, webhookRoutes, inventoryReportRoutes,
    // Module 4A: wallets, commissions, payouts, refunds
    walletRoutes, vendorFinanceRoutes, earningsRoutes, disputeRoutes,
    // Module 4B
    vendorReportRoutes, integrationApiRoutes,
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
