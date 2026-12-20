import type { ShipmentKind } from '@prisma/client';

/** What Martify tells a delivery provider about one leg of a parcel's journey. */
export interface TaskInput {
  shipmentId: string;
  /** Martify tracking number, sent as the provider's own order number so either side can find the job. */
  trackingNumber: string;
  kind: ShipmentKind;
  pickup: { name: string; address: string; phone?: string | null };
  dropoff: { name: string; address: string; phone?: string | null; email?: string | null };
  weightKg: number;
  note?: string | null;
}

export interface TaskResult {
  providerOrderId: string;
  trackingUrl?: string | null;
}

/** The only door to a delivery provider. Everything else in Martify talks to this interface. */
export interface DeliveryProvider {
  readonly name: 'MOCK' | 'SHIPDAY';
  createTask(input: TaskInput): Promise<TaskResult>;
  cancelTask(providerOrderId: string): Promise<void>;
}

/** Events Shipday sends (documented spelling, including ORDER_PIKEDUP). */
export const SHIPDAY_EVENTS = [
  'ORDER_INSERTED', 'ORDER_ASSIGNED', 'ORDER_UNASSIGNED', 'ORDER_ACCEPTED_AND_STARTED', 'ORDER_PIKEDUP', 'ORDER_PIKEDUP_REMOVED',
  'ORDER_ONTHEWAY', 'ORDER_ONTHEWAY_REMOVED', 'ORDER_COMPLETED', 'ORDER_FAILED', 'ORDER_INCOMPLETE', 'ORDER_DELETE', 'ORDER_POD_UPLOAD',
] as const;
export type ShipdayEvent = (typeof SHIPDAY_EVENTS)[number];
