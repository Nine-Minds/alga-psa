import type { Knex } from 'knex';
import { v5 as uuidv5 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { getSystemEmailService } from '@alga-psa/email';
import { PAYMENT_LINK_EXPIRATION_MAX_HOURS } from '@alga-psa/types';
import { runExternalPaymentPostCommitEffects, computeBalanceDue, type ExternalPaymentPostCommitEffects } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services/invoiceBillingRecipientService';
import { buildDurablePaymentUrl, buildPortalInvoiceUrl } from '@alga-psa/billing/lib/payments/invoicePaymentUrls';
import { buildExternalPaymentReversedPayload } from '@alga-psa/billing/lib/paymentRecordedEvent';
import { buildPaymentAppliedPayload, buildPaymentFailedPayload } from 'server/src/lib/api/services/paymentWorkflowEvents';
import { PaymentService } from './PaymentService';

type Effect =
  | { kind: 'settled'; occurredAt: string; payment: ExternalPaymentPostCommitEffects }
  | { kind: 'applied'; occurredAt: string; paymentId: string }
  | { kind: 'reversed'; occurredAt: string; paymentId: string; amount: number }
  | { kind: 'failed'; occurredAt: string }
  | { kind: 'notice'; returned: boolean; claimedAt?: string | null };
export type StripeAchEffects = Record<string, Effect>;

export function stripeAchFailureEffects(occurredAt: string, returned: boolean): StripeAchEffects {
  return returned
    ? { returned: { kind: 'failed', occurredAt }, returnNotice: { kind: 'notice', returned: true } }
    : { failed: { kind: 'failed', occurredAt }, failureNotice: { kind: 'notice', returned: false } };
}

export async function flushStripeAchEffects(knex: Knex, tenant: string, attemptId: string): Promise<void> {
  const filter = { attempt_id: attemptId, is_ach: true };
  const initial = await tenantDb(knex, tenant).table('invoice_autopay_attempts').where(filter).first('ach_effects');
  for (const key of ['settled', 'applied', 'reversed', 'failed', 'returned', 'failureNotice', 'returnNotice']) {
    if (!initial?.ach_effects?.[key]) continue;
    const eventId = uuidv5(`stripe-ach:${tenant}:${attemptId}:${key}`, uuidv5.URL);
    const withEffect = <T>(fn: (effect: Effect, attempt: any, trx: Knex.Transaction) => Promise<T>) =>
      knex.transaction(async (trx) => {
        const attempt = await tenantDb(trx, tenant).table('invoice_autopay_attempts').where(filter).forUpdate().first();
        const effect = (attempt?.ach_effects as StripeAchEffects | undefined)?.[key];
        return effect ? fn(effect, attempt, trx) : undefined;
      });
    const remove = (trx: Knex.Transaction) => tenantDb(trx, tenant).table('invoice_autopay_attempts')
      .where(filter).update({ ach_effects: trx.raw('ach_effects - ?::text', [key]) });
    const setClaim = (trx: Knex.Transaction, effect: Effect, claimedAt: string | null) => tenantDb(trx, tenant)
      .table('invoice_autopay_attempts').where(filter)
      .update({ ach_effects: trx.raw('jsonb_set(ach_effects, ARRAY[?::text], ?::jsonb)', [key, JSON.stringify({ ...effect, claimedAt })]) });

    try {
      const delivery = await withEffect(async (effect, attempt, trx) => {
        if (effect.kind !== 'notice') {
          // Also discard stale success effects left by returns processed before this change.
          if ((effect.kind === 'settled' || effect.kind === 'applied') && attempt.ach_returned_at) {
            await remove(trx);
            return;
          }
          if (effect.kind === 'applied' && attempt.ach_effects.settled) return;
          await publishEffect(knex, tenant, attempt, effect, eventId);
          await remove(trx);
          return;
        }
        const messageId = `<${eventId}@stripe-ach.alga.invalid>`;
        if (effect.claimedAt) {
          const log = await tenantDb(trx, tenant).table('email_sending_logs').where({ rfc_message_id: messageId }).where('sent_at', '>=', effect.claimedAt)
            .orderBy('sent_at', 'desc').first('status', 'metadata');
          if (log && ['sent', 'delivered', 'opened', 'clicked', 'bounced'].includes(log.status)) await remove(trx);
          else if (log?.metadata?.definitelyNotSent === true) await setClaim(trx, effect, null);
          else if (Date.now() - Date.parse(effect.claimedAt) >= 10 * 60 * 1000) {
            await tenantDb(trx, tenant).table('invoice_autopay_attempts').where(filter).whereNull('ach_review_at')
              .update({ ach_review_at: trx.fn.now() });
          }
          return;
        }
        const notice = await buildNotice(knex, tenant, attempt, effect.returned, messageId);
        if (!notice) {
          await remove(trx);
          return;
        }
        const email = await getSystemEmailService();
        // Commit the claim before calling the provider. An interrupted send
        // can be reconciled against the message log without sending twice.
        await setClaim(trx, effect, new Date().toISOString());
        return { notice, email };
      });
      if (delivery) {
        const result = await delivery.email.sendEmail(delivery.notice);
        await withEffect(async (effect, _attempt, trx) => {
          if (result.success || result.queued) await remove(trx);
          else if (result.metadata?.definitelyNotSent === true) await setClaim(trx, effect, null);
          else await tenantDb(trx, tenant).table('invoice_autopay_attempts').where(filter)
            .update({ ach_review_at: trx.fn.now() });
        });
      }
    } catch {
      logger.warn('[Stripe ACH] Outstanding payment effect will be reconciled', { tenant, attemptId, effect: key });
    }
  }
}

async function publishEffect(knex: Knex, tenant: string, attempt: any, effect: Exclude<Effect, { kind: 'notice' }>, eventId: string) {
  const invoiceId = String(attempt.invoice_id);
  const occurredAt = effect.occurredAt;
  const ctx = { tenantId: tenant, occurredAt, actor: { actorType: 'SYSTEM' as const } };
  const delivery = { strict: true, eventId };
  if (effect.kind === 'settled') {
    await runExternalPaymentPostCommitEffects(knex, tenant, effect.payment, { eventId, occurredAt });
  } else if (effect.kind === 'applied') {
    await publishWorkflowEvent({ eventType: 'PAYMENT_APPLIED', payload: buildPaymentAppliedPayload({
      paymentId: effect.paymentId, appliedAt: occurredAt, applications: [{ invoiceId, amountApplied: Number(attempt.amount) }],
    }), ctx, idempotencyKey: `payment_applied:${effect.paymentId}:${invoiceId}` }, delivery);
  } else if (effect.kind === 'reversed') {
    await publishWorkflowEvent({ eventType: 'PAYMENT_REVERSED', payload: buildExternalPaymentReversedPayload({
      paymentId: effect.paymentId, amount: effect.amount, invoiceId, currency: attempt.currency, reversedAt: occurredAt,
      reason: 'Stripe bank debit returned',
    }), ctx, idempotencyKey: `stripe_ach_return:${attempt.payment_intent_id}` }, delivery);
  } else {
    const invoice = await tenantDb(knex, tenant).table('invoices').where({ invoice_id: invoiceId }).first('client_id');
    await publishWorkflowEvent({ eventType: 'PAYMENT_FAILED', payload: buildPaymentFailedPayload({
      invoiceId, clientId: invoice?.client_id, failedAt: occurredAt, amount: Number(attempt.amount), currency: attempt.currency,
      method: 'stripe', failureCode: attempt.failure_code, failureMessage: attempt.failure_message, retryable: false,
    }), ctx, idempotencyKey: `stripe_ach_failure:${eventId}` }, delivery);
  }
}

async function buildNotice(knex: Knex, tenantId: string, attempt: any, returned: boolean, messageId: string) {
  const db = tenantDb(knex, tenantId);
  const invoiceId = String(attempt.invoice_id);
  const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).first();
  if (!invoice || !['sent', 'partially_applied'].includes(invoice.status)) return null;
  const paid = await db.table('invoice_payments').where({ invoice_id: invoiceId }).sum('amount as total').first();
  if (computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied ?? 0),
    totalPaid: Number(paid?.total ?? 0) }) <= 0) return null;
  const recipient = await resolveInvoiceBillingRecipient({
    knexOrTrx: knex,
    tenantId,
    clientId: invoice.client_id,
    billingProfileId: invoice.billing_profile_id,
  });
  if (!recipient.recipientEmail) return null;
  const service = await PaymentService.create(tenantId);
  const settings = await service.getPaymentSettings();
  const payUrl = await buildDurablePaymentUrl(tenantId, invoiceId, settings?.paymentLinkExpirationHours ?? PAYMENT_LINK_EXPIRATION_MAX_HOURS)
    ?? await buildPortalInvoiceUrl(tenantId, invoiceId);
  if (!payUrl) throw new Error('Configure the public application URL to send an ACH notice');
  const safeUrl = payUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const notice = returned ? 'Your bank returned the auto-pay debit.' : 'Your bank auto-pay debit could not be completed.';
  return { mailClass: 'billing' as const, to: recipient.recipientEmail, tenantId, entityType: 'invoice', entityId: invoiceId,
    rateLimitBehavior: 'fail' as const, headers: { 'Message-ID': messageId },
    subject: `Payment needed for invoice ${invoice.invoice_number ?? ''}`.trim(),
    html: `<p>${notice}</p><p><a href="${safeUrl}">Pay invoice</a></p>`,
    text: `${notice} Pay here: ${payUrl}` };
}
