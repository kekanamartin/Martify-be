import crypto from 'node:crypto';
import type { DeliveryProvider, TaskInput, TaskResult } from './types';

/** Development provider: no network, no account. Jobs get a MOCK- id and are moved along by the simulator. */
export class MockShipday implements DeliveryProvider {
  readonly name = 'MOCK' as const;
  async createTask(input: TaskInput): Promise<TaskResult> {
    void input;
    const id = `MOCK-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    return { providerOrderId: id, trackingUrl: null };
  }
  async cancelTask() {}
}
