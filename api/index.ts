/**
 * Vercel entry point. Vercel runs this file as a serverless function and hands every request to the Express app.
 * Vercel's rewrite (vercel.json) sends every path here, so the API addresses stay exactly as they are: /api/v1/...
 *
 * Differences from `npm run dev` / `npm start` (src/server.ts):
 *  - no listen(): Vercel calls the app for each request;
 *  - no background worker: pg-boss cannot run here, so Vercel Cron calls /api/v1/internal/cron/<job> instead (see src/jobs/registry.ts);
 *  - the database connection opens on the first query (Prisma connects lazily) and is reused while the instance stays warm.
 */
import { createApp } from '../src/app';

const app = createApp();

export default app;
