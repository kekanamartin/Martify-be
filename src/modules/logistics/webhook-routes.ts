import crypto from 'node:crypto';
import { secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { env } from '../../config/env';
import { handleShipdayEvent, webhookSchema } from './provider-events';

/** Shipday calls this URL for every delivery update. Public, but only with the secret token Martin sets in the Shipday dashboard. */
export const webhookRoutes = secureRouter('/webhooks');

const same = (a: string, b: string) => {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

webhookRoutes.post('/shipday', 'public', asyncHandler(async (req, res) => {
  const secret = env.SHIPDAY_WEBHOOK_SECRET;
  if (!secret) throw new AppError(503, 'The Shipday webhook is not set up on this server.', 'not_configured');
  const token = req.get('token') ?? req.get('x-shipday-token') ?? '';
  if (!token || !same(token, secret)) {
    logger.warn({ ip: req.ip }, 'shipday webhook refused: wrong or missing token');
    throw new AppError(401, 'Invalid webhook token.', 'unauthorized');
  }
  const parsed = webhookSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(422, 'Unrecognised webhook body.', 'validation_error');
  const result = await handleShipdayEvent(parsed.data, 'SHIPDAY');
  logger.info({ event: parsed.data.event, status: result.status }, 'shipday webhook handled');
  // Always 200 for a well-formed, authenticated call so Shipday does not keep retrying an event we cannot use.
  res.status(200).json(result);
}));
