import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { Prisma } from '@prisma/client';
import multer from 'multer';
import { AppError } from '../lib/errors';
import { logger } from '../lib/logger';

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: 'That page or endpoint does not exist.' } });
};

/** The id that ties an answer to the server log (also sent as the x-request-id header). */
export const requestIdOf = (req: Request): string | null => {
  const id = (req as Request & { id?: unknown }).id;
  return typeof id === 'string' ? id : null;
};

/** Always logs through the request's own logger, so the line carries the request id. */
function report(req: Request, level: 'error' | 'warn', err: unknown, what: string) {
  const log = (req as Request & { log?: typeof logger }).log ?? logger;
  log[level]({ err, requestId: requestIdOf(req), method: req.method, path: req.path, userId: req.user?.id ?? null }, what);
}

/**
 * Maps every error to { error: { code, message, details? } } without leaking internals (no stack, no SQL, no column or table names).
 * Every unexpected error is logged with the request id, and the answer carries the same id so support can find it.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (res.headersSent) {
    report(req, 'error', err, 'error after the response was started');
    return;
  }
  if (err instanceof AppError) {
    if (err.status >= 500) report(req, 'error', err, 'server error');
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'Files must be 10 MB or smaller.' : 'The upload could not be read.';
    res.status(422).json({ error: { code: 'upload_error', message } });
    return;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      report(req, 'warn', err, 'duplicate value refused');
      res.status(409).json({ error: { code: 'conflict', message: 'That value is already in use.' } });
      return;
    }
    if (err.code === 'P2025') {
      res.status(404).json({ error: { code: 'not_found', message: 'Item not found.' } });
      return;
    }
    if (err.code === 'P2023') {
      // A value that is not a valid id (for example a made-up id in the address).
      res.status(404).json({ error: { code: 'not_found', message: 'Item not found.' } });
      return;
    }
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'bad_request', message: 'The request body is not valid JSON.' } });
    return;
  }
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'too_large', message: 'The request is too large.' } });
    return;
  }
  report(req, 'error', err, 'unhandled error');
  res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong on our side. Please try again.', requestId: requestIdOf(req) } });
};
