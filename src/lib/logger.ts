import pino from 'pino';
import { env, isProd, isTest } from '../config/env';

/** Structured JSON logger. Pretty output in development, JSON lines in production. */
export const logger = pino({
  level: isTest ? 'silent' : env.LOG_LEVEL,
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.passwordHash', '*.accountNumber', '*.code', 'SHIPDAY_API_KEY'],
    censor: '[redacted]',
  },
  transport: !isProd && !isTest ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } } : undefined,
});
