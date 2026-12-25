import type { Knex } from 'knex';
import {
  buildInvoiceCc,
  resolveInvoiceCopyRecipients,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { resolveInvoiceBillingRecipient } from '../../services/invoiceBillingRecipientService';

/**
 * The email an accounting export should attach to each invoice's customer:
 * the same address the invoice itself is emailed to, resolved per billing
 * profile (a separately-billing site carries its own AP inbox) and falling
 * through the client's billing contact, billing email, and locations. One
 * lookup per distinct client/profile pair, keyed by invoice id.
 */
export async function resolveExportRecipientEmails(
  knex: Knex,
  tenantId: string,
  invoices: Iterable<{ invoice_id: string; client_id: string; billing_profile_id?: string | null }>,
): Promise<Map<string, string | null>> {
  const byTarget = new Map<string, Promise<string | null>>();
  const byInvoice = new Map<string, string | null>();

  for (const invoice of invoices) {
    const billingProfileId = invoice.billing_profile_id ?? null;
    const key = `${invoice.client_id}:${billingProfileId ?? ''}`;
    let pending = byTarget.get(key);
    if (!pending) {
      pending = resolveInvoiceBillingRecipient({
        knexOrTrx: knex,
        tenantId,
        clientId: invoice.client_id,
        billingProfileId,
      }).then((recipient) => recipient.recipientEmail || null);
      byTarget.set(key, pending);
    }
    byInvoice.set(invoice.invoice_id, await pending);
  }

  return byInvoice;
}

/**
 * Who gets a copy of each invoice, in list order and without the invoice's own recipient. Takes the
 * addresses `resolveExportRecipientEmails` found: an invoice addressed to nobody has no copies.
 */
export async function resolveExportCopyEmails(
  knex: Knex,
  tenantId: string,
  invoices: Iterable<{ invoice_id: string; client_id: string; billing_profile_id?: string | null }>,
  recipientEmails: Map<string, string | null>,
): Promise<Map<string, string[]>> {
  const byTarget = new Map<string, Promise<string[]>>();
  const byInvoice = new Map<string, string[]>();

  for (const invoice of invoices) {
    const toEmail = recipientEmails.get(invoice.invoice_id);
    if (!toEmail) continue;
    const billingProfileId = invoice.billing_profile_id ?? null;
    const key = `${invoice.client_id}:${billingProfileId ?? ''}`;
    let pending = byTarget.get(key);
    if (!pending) {
      pending = resolveInvoiceCopyRecipients({
        knexOrTrx: knex,
        tenantId,
        clientId: invoice.client_id,
        billingProfileId,
        toEmail,
      }).then(({ copies }) => buildInvoiceCc(copies, undefined, toEmail).map((copy) => copy.email));
      byTarget.set(key, pending);
    }
    byInvoice.set(invoice.invoice_id, await pending);
  }

  return byInvoice;
}

/** QuickBooks joins several addresses in one text field, so an address may not hold a separator itself. */
export const isSingleQboAddress = (email: string): boolean => !/[,;]/.test(email);

/** Intuit documents 200 characters for BillEmailBcc; BillEmailCc is taken to have the same limit. */
export const QBO_BILL_EMAIL_CC_MAX = 200;

/** Whole addresses in list order until the next one would not fit; never half an address. */
export function fitBillEmailCc(
  addresses: readonly string[],
  max = QBO_BILL_EMAIL_CC_MAX,
): { value: string; omitted: string[] } {
  const usable = addresses.filter(isSingleQboAddress);
  let value = '';
  let sent = 0;
  for (const address of usable) {
    const next = value ? `${value}, ${address}` : address;
    if (next.length > max) break;
    value = next;
    sent += 1;
  }
  const kept = new Set(usable.slice(0, sent));
  return { value, omitted: addresses.filter((address) => !kept.has(address)) };
}

/** The client-level address (no profile), for a parent customer record. */
export async function resolveClientExportEmail(
  knex: Knex,
  tenantId: string,
  clientId: string,
): Promise<string | null> {
  const recipient = await resolveInvoiceBillingRecipient({ knexOrTrx: knex, tenantId, clientId });
  return recipient.recipientEmail || null;
}
