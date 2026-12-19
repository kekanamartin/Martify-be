import nodemailer from 'nodemailer';
import { env } from '../../config/env';
import { logger } from '../../lib/logger';
import { recordOutbox } from '../outbox';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailDriver {
  send(msg: EmailMessage): Promise<void>;
}

/** Prints emails to the log and keeps them in the dev outbox. */
export class ConsoleEmailDriver implements EmailDriver {
  async send(msg: EmailMessage) {
    recordOutbox({ channel: 'email', to: msg.to, subject: msg.subject, text: msg.text });
    logger.info({ to: msg.to, subject: msg.subject }, `[mail:console] ${msg.subject}\n${msg.text}`);
  }
}

/** Sends through any SMTP server (e.g. the email provider chosen for Martify). */
export class SmtpEmailDriver implements EmailDriver {
  private transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT ?? 587,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
  });
  async send(msg: EmailMessage) {
    await this.transport.sendMail({ from: env.MAIL_FROM, ...msg });
  }
}

export const email: EmailDriver = env.MAIL_DRIVER === 'smtp' ? new SmtpEmailDriver() : new ConsoleEmailDriver();

/** Plain, English-only templates. Module 2 moves these to admin-editable notification templates. */
export const templates = {
  otp: (name: string, code: string, purpose: string) => ({
    subject: `Your Martify code: ${code}`,
    text: `Hi ${name},\n\nYour Martify ${purpose} code is ${code}. It expires in 10 minutes.\n\nIf you did not ask for this code, you can ignore this email.\n\nMartify`,
  }),
  vendorReceived: (name: string, ref: string) => ({
    subject: `We received your Martify vendor application (${ref})`,
    text: `Hi ${name},\n\nThanks for applying to sell on Martify. Your reference is ${ref}. We check your details and documents and will email you when your store is approved.\n\nMartify Seller Team`,
  }),
  vendorApproved: (name: string) => ({
    subject: 'Your Martify store is approved',
    text: `Hi ${name},\n\nGood news: your Martify store is approved. Sign in to Vendor Central to add your products.\n\n${env.APP_URL}/vendor\n\nMartify Seller Team`,
  }),
  vendorRejected: (name: string, reason: string) => ({
    subject: 'Update on your Martify vendor application',
    text: `Hi ${name},\n\nWe could not approve your application at this time.\nReason: ${reason}\n\nReply to this email if you would like to send updated details.\n\nMartify Seller Team`,
  }),
  staffInvite: (name: string, roleName: string, tempPassword: string) => ({
    subject: 'Your Martify staff account',
    text: `Hi ${name},\n\nA Martify ${roleName} account was created for you.\nSign in at ${env.APP_URL}/staff/login with this email and the temporary password: ${tempPassword}\nYou will be asked to choose a new password, and every sign-in needs a code sent to this email.\n\nMartify`,
  }),
};
