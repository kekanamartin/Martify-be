import { logger } from '../../lib/logger';
import { recordOutbox } from '../outbox';

export interface SmsDriver {
  /** True when messages really reach phones. While false, OTPs are also sent by email. */
  readonly delivers: boolean;
  send(to: string, text: string): Promise<void>;
}

/** Logs SMS messages. Used until Martify opens an SMS provider account. */
export class MockSmsDriver implements SmsDriver {
  readonly delivers = false;
  async send(to: string, text: string) {
    recordOutbox({ channel: 'sms', to, text });
    logger.info({ to }, `[sms:mock] ${text}`);
  }
}

export const sms: SmsDriver = new MockSmsDriver();
