import type { Knex } from 'knex';
import { SharedNumberingService } from '@alga-psa/shared/services/numberingService';
import { tenantDb, resolveTenantToday } from '@alga-psa/db';
import { enqueueImmediateJob } from '@alga-psa/core';
import { createPrepaymentInvoiceInternal } from '../actions/creditActions';
import { createHourBlockPurchaseInvoiceInternal } from '../actions/hourBlockActions';
import { createPrepaidBlockFollowOnInvoice } from '../services/prepaidBlockFollowOnInvoice';

export type PrepaidReplenishmentSubject = 'credit' | 'bucket' | 'prepaid_block';

function nowForUpdate(knex: Knex | Knex.Transaction): unknown {
  const candidate = (knex as Knex & { fn?: { now?: () => unknown } }).fn?.now;
  return typeof candidate === 'function' ? candidate.call((knex as Knex & { fn?: unknown }).fn) : new Date();
}

/**
 * Release the episode-level replenishment lock when its invoice is no longer
 * open. The alert can remain below threshold and be acted on again by the
 * next scan, but an invoice that was paid, voided, or deleted must not keep
 * the old invoice id attached forever.
 */
export async function clearPrepaidReplenishmentForInvoice(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<number> {
  const db = tenantDb(knex, tenant);
  return db.table('prepaid_balance_alerts')
    .where({ replenishment_invoice_id: invoiceId })
    .update({
      replenishment_status: null,
      replenishment_invoice_id: null,
      replenishment_credit_amount: null,
      replenishment_bucket_minutes: null,
      replenishment_attempted_at: null,
      replenishment_attempt_count: 0,
      replenishment_error: null,
      updated_at: nowForUpdate(knex),
    });
}

/**
 * Keep a voided invoice attached to its open alert. Voiding is a terminal
 * outcome for this replenishment episode, not a request to start over: the
 * invoice row remains available and the next scan must stay suppressed while
 * the balance is still below threshold. Hard deletion and settlement use the
 * full clear above because those paths explicitly remove or complete the
 * invoice lifecycle.
 */
export async function suppressPrepaidReplenishmentForVoidedInvoice(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<number> {
  const db = tenantDb(knex, tenant);
  return db.table('prepaid_balance_alerts')
    .where({ replenishment_invoice_id: invoiceId })
    .update({
      replenishment_status: 'skipped',
      replenishment_error: 'Replenishment invoice was voided',
      updated_at: nowForUpdate(knex),
    });
}

export interface CreatePrepaidReplenishmentInvoiceInput {
  tenant: string;
  clientId: string;
  subject: PrepaidReplenishmentSubject;
  amount: number;
  currencyCode: string;
  serviceId?: string | null;
  serviceName?: string | null;
  hourlyRate?: number | null;
  bucketUsageId?: string | null;
  /** prepaid_block only: the `scheduled` usage-triggered issuance this invoice fulfils. */
  issuanceId?: string | null;
}

/**
 * Create the draft side of an automatic prepaid replenishment.
 *
 * This deliberately mirrors the existing hour-block purchase lifecycle:
 * invoice-backed blocks are inserted as pending and invoice finalization is
 * the only path that activates them. Credit-backed replenishment is similarly
 * an ordinary prepayment invoice, so its credit ledger is minted by the
 * canonical finalization hook. `null` is the system actor convention for the
 * nullable created_by columns used by these ledgers.
 */
export async function createPrepaidReplenishmentInvoice(
  trx: Knex.Transaction,
  input: CreatePrepaidReplenishmentInvoiceInput,
): Promise<{ invoiceId: string; invoiceNumber: string }> {
  const serviceId = input.serviceId;
  const hourlyRate = input.hourlyRate;
  // prepaid_block is priced entirely from the line config (minutes, price,
  // currency), so `amount` is informational there.
  if (input.subject !== 'prepaid_block' && (!Number.isSafeInteger(input.amount) || input.amount <= 0)) {
    throw new Error('Replenishment amount must be a positive integer');
  }
  if (input.subject === 'bucket' && (!serviceId || !Number.isFinite(hourlyRate ?? NaN))) {
    throw new Error('Bucket replenishment requires a service and hourly rate');
  }

  const db = tenantDb(trx, input.tenant);
  const client = await db.table('clients')
    .where({ client_id: input.clientId })
    .first();
  if (!client) throw new Error('Client not found');

  const invoiceNumber = await SharedNumberingService.getNextNumber('INVOICE', {
    knex: trx,
    tenant: input.tenant,
  });
  if (input.subject === 'credit') {
    const invoice = await createPrepaymentInvoiceInternal(
      trx,
      input.tenant,
      input.clientId,
      client,
      input.amount,
      invoiceNumber,
    );
    return { invoiceId: invoice.invoice_id, invoiceNumber };
  }

  if (input.subject === 'prepaid_block') {
    if (!input.issuanceId) throw new Error('Prepaid block replenishment requires an issuance');
    const created = await createPrepaidBlockFollowOnInvoice({
      trx,
      tenant: input.tenant,
      client,
      issuanceId: input.issuanceId,
      invoiceNumber,
      createdBy: null,
    });
    return { invoiceId: created.invoiceId, invoiceNumber };
  }

  if (!serviceId || hourlyRate == null) {
    throw new Error('Bucket replenishment requires a service and hourly rate');
  }
  const service = await db.table('service_catalog')
    .where({ service_id: serviceId })
    .first();
  if (!service) throw new Error('Bucket replenishment service not found');
  const invoiceDate = (await resolveTenantToday(trx, input.tenant)).toString();
  const created = await createHourBlockPurchaseInvoiceInternal({
    trx,
    tenant: input.tenant,
    clientId: input.clientId,
    serviceId,
    hours: input.amount / 60,
    hourlyRate,
    client,
    service,
    currencyCode: input.currencyCode,
    invoiceDate,
    dueDate: invoiceDate,
    taxSource: 'internal',
    invoiceNumber,
    createdBy: null,
    // Automatic replenishment is deliberately consumable only by the bucket
    // service that triggered the alert. Human purchases may remain unscoped,
    // but top-ups must not silently become cross-service labor credit.
    scopeServiceIds: [serviceId],
    replenishmentBucketUsageId: input.bucketUsageId ?? null,
    notes: 'Automatic prepaid balance replenishment',
  });
  return { invoiceId: created.invoiceId, invoiceNumber };
}

export async function enqueueReplenishmentInvoiceEmail(tenant: string, invoiceId: string): Promise<void> {
  await enqueueImmediateJob('invoice_email', {
    invoiceIds: [invoiceId],
    tenantId: tenant,
    user_id: 'system',
    steps: [
      { stepName: `PDF Generation for replenishment invoice ${invoiceId}`, type: 'pdf_generation', metadata: { invoiceId, tenantId: tenant } },
      { stepName: `Email Sending for replenishment invoice ${invoiceId}`, type: 'email_sending', metadata: { invoiceId, tenantId: tenant } },
    ],
    metadata: { user_id: 'system', invoice_count: 1, tenantId: tenant },
  });
}

/**
 * Sends the auto-issue email that was held back while a replenishment invoice
 * waited for its Xero number (alga-2026-0002746). Only the system auto-issue
 * path finalizes with the alert still `pending` (a manager finalize marks it
 * `issued`), so "alert pending + invoice finalized and numbered" means the
 * email is owed. The alert is claimed before enqueueing so a redelivered event
 * cannot send twice.
 */
export async function issueReplenishmentAwaitingInvoiceNumber(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<boolean> {
  const db = tenantDb(knex, tenant);
  const invoice = await db.table('invoices')
    .where({ invoice_id: invoiceId })
    .first('finalized_at', 'invoice_number_source');
  if (!invoice?.finalized_at || invoice.invoice_number_source === 'pending_external') {
    return false;
  }

  const claimed = await db.table('prepaid_balance_alerts')
    .where({ replenishment_invoice_id: invoiceId, replenishment_status: 'pending' })
    .update({ replenishment_status: 'issued', updated_at: knex.fn.now() });
  if (!claimed) {
    return false;
  }

  try {
    await enqueueReplenishmentInvoiceEmail(tenant, invoiceId);
  } catch (error) {
    await db.table('prepaid_balance_alerts')
      .where({ replenishment_invoice_id: invoiceId })
      .update({
        replenishment_status: 'failed',
        replenishment_attempt_count: knex.raw('LEAST(COALESCE(replenishment_attempt_count, 0) + 1, 100)'),
        replenishment_error: String(error instanceof Error ? error.message : error).slice(0, 1000),
        updated_at: knex.fn.now(),
      });
    throw error;
  }
  return true;
}
