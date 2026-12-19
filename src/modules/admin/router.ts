import { secureRouter } from '../../lib/router';

/** One router for every /admin endpoint; the feature files below add their routes to it. */
export const adminRouter = secureRouter('/admin');
