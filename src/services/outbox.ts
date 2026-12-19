/**
 * Development outbox: the mock email and SMS drivers keep the last 100 messages in
 * memory so developers (and the end-to-end check) can read OTP codes without a real
 * provider. Exposed on GET /api/v1/dev/outbox only when DEV_OUTBOX=true (never in production).
 */
export interface OutboxMessage {
  id: number;
  channel: 'email' | 'sms';
  to: string;
  subject?: string;
  text: string;
  at: string;
}

const messages: OutboxMessage[] = [];
let seq = 0;

export function recordOutbox(msg: Omit<OutboxMessage, 'id' | 'at'>) {
  messages.unshift({ ...msg, id: ++seq, at: new Date().toISOString() });
  messages.length = Math.min(messages.length, 100);
}

export const readOutbox = (to?: string) => (to ? messages.filter((m) => m.to.toLowerCase() === to.toLowerCase()) : [...messages]);
export const clearOutbox = () => { messages.length = 0; };
