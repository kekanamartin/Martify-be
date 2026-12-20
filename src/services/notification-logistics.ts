import type { TemplateDef } from './notification-defaults';

/** Module 3 templates: parcel movements, Retail Point collection, failed deliveries, inbound stock and returns. */
export const LOGISTICS_TEMPLATES: TemplateDef[] = [
  {
    key: 'parcel.update', name: 'Parcel update', description: 'Sent to the customer at the main steps of a parcel’s journey (packed, dispatched, out for delivery, delivered).',
    subject: 'Update on order {{orderNumber}}',
    body: 'Hi {{firstName}},\n\n{{message}}\n\nTracking number: {{trackingNumber}}\nFollow your order at {{orderLink}}.\n\nMartify',
    sms: 'Martify: {{message}} Tracking {{trackingNumber}}.',
    variables: ['firstName', 'orderNumber', 'trackingNumber', 'message', 'orderLink'],
  },
  {
    key: 'retailpoint.ready', name: 'Parcel ready for collection', description: 'Sent when a parcel is on the shelf at the Retail Point, with the one-time collection code.',
    subject: 'Your parcel is ready to collect at {{retailPointName}}',
    body: 'Hi {{firstName}},\n\nYour parcel {{trackingNumber}} is ready for collection at {{retailPointName}}, {{retailPointAddress}}.\nOpening hours: {{openingHours}}\n\nYour collection code is {{code}}. Show this code (or the QR code in your account) to the operator. QR text: {{qrText}}\nThe code works until {{holdUntil}}. After that the parcel is sent back.\n\nMartify',
    sms: 'Martify: parcel {{trackingNumber}} is ready at {{retailPointName}}. Collection code {{code}}. Collect by {{holdUntil}}.',
    variables: ['firstName', 'trackingNumber', 'retailPointName', 'retailPointAddress', 'openingHours', 'code', 'qrText', 'holdUntil'],
  },
  {
    key: 'retailpoint.reminder', name: 'Collection reminder', description: 'Reminder while a parcel waits at a Retail Point (days set in Settings).',
    subject: 'Reminder: collect your parcel at {{retailPointName}}',
    body: 'Hi {{firstName}},\n\nYour parcel {{trackingNumber}} is still waiting at {{retailPointName}}. You have {{daysLeft}} day(s) left to collect it, until {{holdUntil}}.\nBring your collection code. If you lost it, you can ask for a new one in your account.\n\nMartify',
    sms: 'Martify: parcel {{trackingNumber}} is still at {{retailPointName}}. {{daysLeft}} day(s) left, until {{holdUntil}}.',
    variables: ['firstName', 'trackingNumber', 'retailPointName', 'daysLeft', 'holdUntil'],
  },
  {
    key: 'retailpoint.returned', name: 'Uncollected parcel sent back', description: 'Sent when the holding time ended and the parcel left the Retail Point.',
    subject: 'Your parcel {{trackingNumber}} was sent back',
    body: 'Hi {{firstName}},\n\nYour parcel {{trackingNumber}} was not collected from {{retailPointName}} within the holding time, so it has been sent back to Martify.\nPlease contact support if you still want it.\n\nMartify',
    sms: 'Martify: parcel {{trackingNumber}} was not collected from {{retailPointName}} and has been sent back.',
    variables: ['firstName', 'trackingNumber', 'retailPointName'],
  },
  {
    key: 'delivery.failed', name: 'Delivery failed', description: 'Sent when the driver could not deliver a parcel.',
    subject: 'We could not deliver order {{orderNumber}}',
    body: 'Hi {{firstName}},\n\nThe driver could not deliver parcel {{trackingNumber}}. Reason: {{reason}}.\n{{nextStep}}\n\nMartify',
    sms: 'Martify: we could not deliver parcel {{trackingNumber}} ({{reason}}). {{nextStep}}',
    variables: ['firstName', 'orderNumber', 'trackingNumber', 'reason', 'nextStep'],
  },
  {
    key: 'inbound.received', name: 'Vendor delivery received', description: 'Sent to the vendor when the warehouse finishes receiving a delivery.',
    subject: 'Delivery {{reference}} received at {{warehouseName}}',
    body: 'Hi {{vendorName}},\n\nYour delivery {{reference}} was received at {{warehouseName}}.\n{{summary}}\n\nMartify',
    variables: ['vendorName', 'reference', 'warehouseName', 'summary'],
  },
  {
    key: 'return.requested', name: 'Return request received', description: 'Confirmation to the customer that a return request was received.',
    subject: 'We received your return request {{reference}}',
    body: 'Hi {{firstName}},\n\nWe received your return request {{reference}} for order {{orderNumber}}. We will let you know once it is approved.\n\nMartify',
    variables: ['firstName', 'reference', 'orderNumber'],
  },
  {
    key: 'return.decision', name: 'Return approved or declined', description: 'Sent when staff decide on a return request.',
    subject: 'Your return {{reference}} was {{decision}}',
    body: 'Hi {{firstName}},\n\nYour return {{reference}} was {{decision}}.\n{{nextStep}}\n\nMartify',
    variables: ['firstName', 'reference', 'decision', 'nextStep'],
  },
  {
    key: 'return.received', name: 'Return received at the warehouse', description: 'Sent when the warehouse has checked a returned parcel.',
    subject: 'We received your return {{reference}}',
    body: 'Hi {{firstName}},\n\nYour return {{reference}} reached our warehouse and has been checked. Your refund will be handled as the next step.\n\nMartify',
    variables: ['firstName', 'reference'],
  },
];
