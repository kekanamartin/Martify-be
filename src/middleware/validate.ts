import type { RequestHandler } from 'express';
import type { ZodTypeAny, z } from 'zod';
import { unprocessable } from '../lib/errors';

/** Validates and replaces req.body / req.query with the parsed value. */
export function validate<T extends ZodTypeAny>(schema: T, where: 'body' | 'query' | 'params' = 'body'): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req[where]);
    if (!result.success) {
      const fields: Record<string, string> = {};
      for (const issue of result.error.issues) fields[issue.path.join('.') || '_'] ??= issue.message;
      return next(unprocessable('Please check the highlighted fields.', { fields }));
    }
    if (where === 'query') {
      // Express 5 makes req.query a getter, so store the parsed copy separately.
      Object.defineProperty(req, 'query', { value: result.data, writable: true, configurable: true });
    } else {
      (req as unknown as Record<string, unknown>)[where] = result.data;
    }
    return next();
  };
}

export type Infer<T extends ZodTypeAny> = z.infer<T>;
