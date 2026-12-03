import type { Knex } from 'knex';
import { resolveInvoiceBillingRecipient } from '../../services/invoiceBillingRecipientService';

/**
 * Every address an accounting export could attach to each invoice: the same
 * recipients the invoice itself is emailed to, resolved per billing profile (a
 * separately-billing site carries its own AP inbox) and falling through the
 * client's billing contact group, billing contact, billing email, and
 * locations. A billing contact group yields all its active members, in order;
 * every other source yields one address. One lookup per distinct
 * client/profile pair, keyed by invoice id.
 */
export async function resolveExportRecipientEmailLists(
  knex: Knex,
  tenantId: string,
  invoices: Iterable<{ invoice_id: string; client_id: string; billing_profile_id?: string | null }>,
): Promise<Map<string, string[]>> {
  const byTarget = new Map<string, Promise<string[]>>();
  const byInvoice = new Map<string, string[]>();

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
      }).then((recipient) => recipient.recipients.map((r) => r.email));
      byTarget.set(key, pending);
    }
    byInvoice.set(invoice.invoice_id, await pending);
  }

  return byInvoice;
}

/** First address of each list (or null), for single-address fields. */
export function firstExportRecipientEmails(lists: Map<string, string[]>): Map<string, string | null> {
  const byInvoice = new Map<string, string | null>();
  for (const [invoiceId, emails] of lists) byInvoice.set(invoiceId, emails[0] ?? null);
  return byInvoice;
}

/**
 * The single email an accounting export attaches to each invoice's customer.
 * Customer/contact email fields (QBO PrimaryEmailAddr, Xero contact
 * EmailAddress) hold exactly one address, so a billing contact group
 * contributes its first active member.
 */
export async function resolveExportRecipientEmails(
  knex: Knex,
  tenantId: string,
  invoices: Iterable<{ invoice_id: string; client_id: string; billing_profile_id?: string | null }>,
): Promise<Map<string, string | null>> {
  return firstExportRecipientEmails(await resolveExportRecipientEmailLists(knex, tenantId, invoices));
}

/**
 * The client-level address (no profile), for a parent customer record. A
 * customer record holds one email, so a billing contact group contributes its
 * first active member.
 */
export async function resolveClientExportEmail(
  knex: Knex,
  tenantId: string,
  clientId: string,
): Promise<string | null> {
  const recipient = await resolveInvoiceBillingRecipient({ knexOrTrx: knex, tenantId, clientId });
  return recipient.recipientEmail || null;
}
