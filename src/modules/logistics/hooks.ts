import { EventEmitter } from 'node:events';

/**
 * Hand-over points for Module 4. Logistics never refunds anything itself: when goods have really
 * come back it records refundStatus = PENDING_MODULE_4 and emits one of these events. Module 4's
 * refund and wallet work subscribes with `logisticsEvents.on('return.received', handler)`.
 */
export interface ReturnReceivedEvent {
  returnId: string;
  reference: string;
  orderId: string;
  vendorOrderId: string;
  kind: 'CUSTOMER' | 'UNCOLLECTED' | 'FAILED_DELIVERY';
  items: { orderItemId: string; quantity: number; outcome: 'RESTOCK' | 'DAMAGED' | null }[];
}

export interface ParcelDeliveredEvent {
  vendorOrderId: string;
  orderId: string;
  deliveredAt: Date;
}

interface Events {
  'return.received': [ReturnReceivedEvent];
  'parcel.delivered': [ParcelDeliveredEvent];
}

class TypedEmitter extends EventEmitter {
  emit<K extends keyof Events>(name: K, ...args: Events[K]) {
    return super.emit(name, ...args);
  }
  on<K extends keyof Events>(name: K, handler: (...args: Events[K]) => void) {
    return super.on(name, handler as (...a: unknown[]) => void);
  }
}

export const logisticsEvents = new TypedEmitter();
