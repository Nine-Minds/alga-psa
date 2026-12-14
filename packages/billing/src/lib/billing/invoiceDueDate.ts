import type { Knex } from 'knex';
import type { ISO8601String } from '@alga-psa/types';
import { resolveEffectiveBillingIdentity } from '@alga-psa/shared/billingClients/billingProfileSettings';
import { dueDateForPaymentTerms } from '@alga-psa/shared/billingClients/paymentDueDate';
import { findPaymentTerm } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { builtInTerms, type PaymentTerm } from '@alga-psa/shared/billingClients/paymentTermRules';
import type { PaymentTermsSource, EffectiveBillingIdentity } from '@alga-psa/shared/billingClients/billingProfileSettings';
import type { PreferredPaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';

export { dueDateForPaymentTerms };

/**
 * Invoice due dates follow the payment terms of the billing profile that the
 * invoice bills. The terms resolve field by field: the profile, then the
 * client, then the tenant default (Billing Settings), then Net 30. A client
 * with no profile overrides and a tenant with no default gets exactly the due
 * date it always got.
 */

/** Terms an invoice header carries, taken from the effective billing identity. */
export interface InvoiceBillingTerms {
  /** The profile actually resolved: the one passed in, else the client default. */
  billingProfileId: string;
  dueDate: ISO8601String;
  term: PaymentTerm;
  source: PaymentTermsSource | 'invoice';
  paymentMethod: PreferredPaymentMethod | null;
}

/**
 * Header terms (profile, due date, payment method) for an invoice billed under
 * `billingProfileId`, or under the client's default profile when none is given.
 * Fields resolve profile first, then client. Runs on the caller's transaction;
 * resolving the default profile may write (lazy provision) inside it.
 *
 * `invoiceDate` may be an ISO date or a full ISO timestamp; a timestamp is
 * reduced to its UTC calendar date before the term days are added.
 */
export async function resolveInvoiceBillingTerms(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  invoiceDate: ISO8601String,
  billingProfileId?: string | null,
  selection?: string | null,
): Promise<InvoiceBillingTerms> {
  const identity = await resolveEffectiveBillingIdentity(trx, tenant, clientId, billingProfileId);
  const selected = selection ? await findPaymentTerm(trx, tenant, selection) : null;
  if (selection && !selected?.active) throw new Error('Invalid payment term');
  return invoiceTermsFromIdentity(identity, invoiceDate, selected);
}

export function invoiceTermsFromIdentity(
  identity: EffectiveBillingIdentity,
  invoiceDate: ISO8601String,
  selected?: PaymentTerm | null,
): InvoiceBillingTerms {
  const term = selected ?? identity.paymentTerm ?? builtInTerms.find(item => item.id === identity.paymentTerms) ?? builtInTerms[0];
  return {
    billingProfileId: identity.billingProfileId,
    term,
    source: selected ? 'invoice' : identity.paymentTermsSource,
    dueDate: dueDateForPaymentTerms(invoiceDate, term.rule),
    paymentMethod: identity.preferredPaymentMethod,
  };
}

/**
 * Due date for an invoice billed under `billingProfileId`, or under the
 * client's default profile when no profile is given (manual, hour-block, and
 * sales-order invoices, which bill the client as a whole).
 */
export async function resolveInvoiceDueDate(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  invoiceDate: ISO8601String,
  billingProfileId?: string | null,
): Promise<ISO8601String> {
  return (await resolveInvoiceBillingTerms(knex, tenant, clientId, invoiceDate, billingProfileId)).dueDate;
}
