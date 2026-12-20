/**
 * Default notification templates. The seed inserts any that are missing; after that the
 * admin edits them (Admin → Notification templates) and the code only reads the table.
 * Placeholders: {{name}}. Unknown placeholders are left empty.
 */
export interface TemplateDef {
  key: string;
  name: string;
  description: string;
  subject: string;
  body: string;
  sendEmail?: boolean;
  sendInApp?: boolean;
  variables: string[];
  /** Text message copy. When set, the template is also sent by SMS (to the dev outbox while SMS is mocked). */
  sms?: string;
  /** Variables that may legitimately be empty (for example a refund sentence that only applies to paid orders). */
  optional?: string[];
}

import { LOGISTICS_TEMPLATES } from './notification-logistics';

const BASE_TEMPLATES: TemplateDef[] = [
  {
    key: 'order.placed', name: 'Order placed (awaiting payment)', description: 'Sent to the customer when checkout creates the order.',
    subject: 'Your Martify order {{orderNumber}}', sendEmail: false,
    body: 'Hi {{firstName}},\n\nWe have your order {{orderNumber}} for {{total}}. Complete the PayFast payment within {{holdMinutes}} minutes to keep your items.\n\nMartify',
    variables: ['firstName', 'orderNumber', 'total', 'holdMinutes'],
  },
  {
    key: 'order.paid', name: 'Order confirmation (payment received)', description: 'Sent to the customer once PayFast confirms payment on the server.',
    subject: 'Order confirmed: {{orderNumber}}',
    body: 'Hi {{firstName}},\n\nThank you. We received your payment of {{total}} for order {{orderNumber}}.\n\n{{items}}\n\nDelivery: {{deliveryMethod}}\nYou can follow your order at {{orderLink}}. Your tax invoices are in your account.\n\nYou may cancel until packing starts. You also have a {{coolingOffDays}}-day cooling-off period on delivery.\n\nMartify',
    variables: ['firstName', 'orderNumber', 'total', 'items', 'deliveryMethod', 'orderLink', 'coolingOffDays'],
  },
  {
    key: 'order.payment_failed', name: 'Payment failed', description: 'Sent when PayFast reports a failed or cancelled payment.',
    subject: 'Payment not completed for {{orderNumber}}',
    body: 'Hi {{firstName}},\n\nYour payment for order {{orderNumber}} was not completed, so your items have been released. You can place the order again from your cart.\n\nMartify',
    variables: ['firstName', 'orderNumber'],
  },
  {
    key: 'order.expired', name: 'Unpaid order cancelled', description: 'Sent when an unpaid order passes the stock hold time.',
    subject: 'Order {{orderNumber}} was cancelled',
    body: 'Hi {{firstName}},\n\nWe did not receive payment for order {{orderNumber}} in time, so it was cancelled and the items went back on sale.\n\nMartify',
    variables: ['firstName', 'orderNumber'],
  },
  {
    key: 'order.status_changed', name: 'Order status update', description: 'Sent to the customer when a parcel moves to a new status.',
    subject: '{{orderNumber}}: {{status}}',
    body: 'Hi {{firstName}},\n\nYour parcel {{subOrderNumber}} from {{vendorName}} is now: {{status}}.\nTracking number: {{trackingNumber}}\n\n{{orderLink}}\n\nMartify',
    variables: ['firstName', 'orderNumber', 'subOrderNumber', 'vendorName', 'status', 'trackingNumber', 'orderLink'],
  },
  {
    key: 'order.cancelled', name: 'Order cancelled', description: 'Sent to the customer when an order or parcel is cancelled.',
    subject: 'Cancelled: {{orderNumber}}',
    body: 'Hi {{firstName}},\n\n{{what}} from order {{orderNumber}} has been cancelled. Reason: {{reason}}.\n{{refundText}}\n\nMartify',
    variables: ['firstName', 'orderNumber', 'what', 'reason', 'refundText'], optional: ['refundText'],
  },
  {
    key: 'order.item_out_of_stock', name: 'Item cancelled: out of stock', description: 'Sent to the customer when a vendor cancels an item it cannot supply.',
    subject: 'An item in {{orderNumber}} is out of stock',
    body: 'Hi {{firstName}},\n\n{{vendorName}} cannot supply {{quantity}} × {{itemName}}, so it was removed from order {{orderNumber}}. {{refundText}}\n\nSorry for the trouble.\n\nMartify',
    variables: ['firstName', 'orderNumber', 'vendorName', 'quantity', 'itemName', 'refundText'], optional: ['refundText'],
  },
  {
    key: 'refund.processed', name: 'Refund sent', description: 'Sent when a refund is sent to PayFast.',
    subject: 'Refund of {{amount}} for {{orderNumber}}',
    body: 'Hi {{firstName}},\n\nWe refunded {{amount}} for order {{orderNumber}} {{destination}}. If it went back to your card or bank, it usually shows within 3 to 10 business days.\n\nMartify',
    variables: ['firstName', 'orderNumber', 'amount', 'destination'],
  },
  {
    key: 'vendor.refund_issued', name: 'Refund on a vendor order', description: 'Sent to the vendor when goods are returned and refunded.',
    subject: 'Refund on order {{subOrderNumber}}',
    body: 'Hi {{vendorName}},\n\nA customer was refunded {{amount}} for parcel {{subOrderNumber}} ({{reason}}). Your share of the refund, {{vendorShare}}, is taken from your Martify balance. Commission on the refunded items is given back to you.\n\nSee it in Vendor Central: {{vendorLink}}\n\nMartify Seller Team',
    variables: ['vendorName', 'subOrderNumber', 'amount', 'reason', 'vendorShare', 'vendorLink'],
  },
  {
    key: 'wallet.topup_done', name: 'Wallet top-up received', description: 'Sent when a wallet top-up is paid.',
    subject: 'R{{amount}} added to your Martify wallet',
    body: 'Hi {{firstName}},\n\nWe added {{amount}} to your Martify wallet. Your new balance is {{balance}}. Top-ups can only be used to pay for Martify orders. They cannot be sent to other accounts or paid out as cash.\n\nMartify',
    variables: ['firstName', 'amount', 'balance'],
  },
  {
    key: 'payout.paid', name: 'Payout paid', description: 'Sent to the vendor when a payout is marked as paid.',
    subject: 'Your Martify payout of {{amount}}',
    body: 'Hi {{vendorName}},\n\nWe paid {{amount}} to your bank account (reference {{reference}}). The statement is in Vendor Central: {{vendorLink}}\n\nMartify Finance',
    variables: ['vendorName', 'amount', 'reference', 'vendorLink'],
  },
  {
    key: 'vendor.new_order', name: 'New order for a vendor', description: 'Sent to the vendor when a paid sub-order arrives.',
    subject: 'New Martify order {{subOrderNumber}}',
    body: 'Hi {{vendorName}},\n\nYou have a new paid order {{subOrderNumber}} ({{itemCount}} item(s), {{total}}). Fulfilment: {{fulfilment}}.\nOpen Vendor Central to process it: {{vendorLink}}\n\nMartify Seller Team',
    variables: ['vendorName', 'subOrderNumber', 'itemCount', 'total', 'fulfilment', 'vendorLink'],
  },
  {
    key: 'vendor.order_cancelled', name: 'Order cancelled (vendor)', description: 'Sent to the vendor when the customer or Martify cancels its sub-order.',
    subject: 'Order {{subOrderNumber}} was cancelled',
    body: 'Hi {{vendorName}},\n\nOrder {{subOrderNumber}} was cancelled. Reason: {{reason}}. Please do not send it.\n\nMartify Seller Team',
    variables: ['vendorName', 'subOrderNumber', 'reason'],
  },
  {
    key: 'support.reply', name: 'Support reply', description: 'Sent to the customer when Martify replies to a ticket.',
    subject: 'Reply to your ticket {{reference}}',
    body: 'Hi {{firstName}},\n\nMartify Support replied to your ticket {{reference}} ({{subject}}):\n\n{{message}}\n\nReply in your account: {{ticketLink}}\n\nMartify Support',
    variables: ['firstName', 'reference', 'subject', 'message', 'ticketLink'],
  },
  {
    key: 'support.closed', name: 'Support ticket closed', description: 'Sent when a ticket is closed.',
    subject: 'Ticket {{reference}} closed',
    body: 'Hi {{firstName}},\n\nYour ticket {{reference}} ({{subject}}) is closed. Open a new ticket if you need more help.\n\nMartify Support',
    variables: ['firstName', 'reference', 'subject'],
  },
  {
    key: 'review.published', name: 'Review published', description: 'Sent when a review is approved.',
    subject: 'Your review is live', sendEmail: false,
    body: 'Thanks {{firstName}}, your review of {{productName}} is now published.',
    variables: ['firstName', 'productName'],
  },
  {
    key: 'review.rejected', name: 'Review not published', description: 'Sent when a review is rejected.',
    subject: 'Your review was not published', sendEmail: false,
    body: 'Hi {{firstName}}, your review of {{productName}} was not published. Reason: {{reason}}.',
    variables: ['firstName', 'productName', 'reason'],
  },
  {
    key: 'account.deletion_requested', name: 'Account deletion requested', description: 'Sent when a customer asks to delete their account.',
    subject: 'We received your request to delete your Martify account',
    body: 'Hi {{firstName}},\n\nYour account will be deleted on {{processAfter}}. You can cancel the request in your account before then.\nOrder and financial records are kept for {{retentionYears}} years as the law requires, without your contact details.\n\nMartify',
    variables: ['firstName', 'processAfter', 'retentionYears'],
  },
];

export const TEMPLATE_DEFAULTS: TemplateDef[] = [...BASE_TEMPLATES, ...LOGISTICS_TEMPLATES];
