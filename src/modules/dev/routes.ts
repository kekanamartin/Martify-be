import { secureRouter } from '../../lib/router';
import { readOutbox } from '../../services/outbox';

/**
 * Development only (DEV_OUTBOX=true, refused in production by config/env.ts).
 * Shows recent mock emails and SMS so OTP codes can be read locally.
 */
const r = secureRouter('/dev');

r.get('/outbox', 'public', (req, res) => {
  res.json({ items: readOutbox(typeof req.query.to === 'string' ? req.query.to : undefined) });
});

export default r;
