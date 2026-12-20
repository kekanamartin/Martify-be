import { env } from '../../../config/env';
import { LiveShipday } from './live';
import { MockShipday } from './mock';
import type { DeliveryProvider } from './types';

/** Mock unless SHIPDAY_MODE=live (which needs SHIPDAY_API_KEY and SHIPDAY_WEBHOOK_SECRET; checked at start-up). */
export function createProvider(): DeliveryProvider {
  return env.SHIPDAY_MODE === 'live' ? new LiveShipday(env.SHIPDAY_API_KEY!, env.SHIPDAY_API_URL) : new MockShipday();
}

let current: DeliveryProvider = createProvider();
export const provider = () => current;
/** Tests swap the provider to check what Martify sends. */
export function setProvider(p: DeliveryProvider) {
  current = p;
}
export { LiveShipday, MockShipday };
export type { DeliveryProvider, TaskInput, TaskResult } from './types';
