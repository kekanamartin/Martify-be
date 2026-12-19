/** Error with an HTTP status that is safe to show to the user. */
export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'error',
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, message, 'bad_request', details);
export const unauthorized = (message = 'Please sign in to continue.') => new AppError(401, message, 'unauthorized');
export const forbidden = (message = 'You do not have permission to do that.') => new AppError(403, message, 'forbidden');
export const notFound = (what = 'Item') => new AppError(404, `${what} not found.`, 'not_found');
export const conflict = (message: string) => new AppError(409, message, 'conflict');
export const unprocessable = (message: string, details?: unknown) => new AppError(422, message, 'validation_error', details);
