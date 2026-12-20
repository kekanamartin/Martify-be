import type { DeliveryProvider, TaskInput, TaskResult } from './types';

type Fetch = typeof fetch;

/**
 * Real Shipday. The key comes from the environment (SHIPDAY_API_KEY) and is never logged.
 * Field names follow Shipday's "Insert order" documentation; see docs/shipday-api-check.md for
 * what still has to be confirmed on Martin's real account.
 */
export class LiveShipday implements DeliveryProvider {
  readonly name = 'SHIPDAY' as const;
  constructor(private apiKey: string, private baseUrl: string, private fetchImpl: Fetch = fetch) {}

  private headers() {
    return { Authorization: `Basic ${this.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' };
  }

  async createTask(i: TaskInput): Promise<TaskResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/orders`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        orderNumber: i.trackingNumber,
        customerName: i.dropoff.name,
        customerAddress: i.dropoff.address,
        customerEmail: i.dropoff.email ?? undefined,
        customerPhoneNumber: i.dropoff.phone ?? undefined,
        restaurantName: i.pickup.name,
        restaurantAddress: i.pickup.address,
        restaurantPhoneNumber: i.pickup.phone ?? undefined,
        deliveryInstruction: [`Martify ${i.kind.replace(/_/g, ' ').toLowerCase()}`, `${i.weightKg} kg`, i.note].filter(Boolean).join('. '),
        orderSource: 'Martify',
        additionalId: i.shipmentId,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { success?: boolean; orderId?: number | string; trackingLink?: string; response?: string };
    if (!res.ok || body.success === false || body.orderId == null) {
      throw new Error(`Shipday refused the task (${res.status}): ${body.response ?? 'no reason given'}`);
    }
    return { providerOrderId: String(body.orderId), trackingUrl: body.trackingLink ?? null };
  }

  async cancelTask(providerOrderId: string) {
    const res = await this.fetchImpl(`${this.baseUrl}/orders/${encodeURIComponent(providerOrderId)}`, { method: 'DELETE', headers: this.headers(), signal: AbortSignal.timeout(15_000) });
    if (!res.ok && res.status !== 404) throw new Error(`Shipday could not cancel the task (${res.status})`);
  }
}
