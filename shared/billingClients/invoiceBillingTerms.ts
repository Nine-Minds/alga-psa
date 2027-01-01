import type { Knex } from 'knex';
import type { ISO8601String } from '@alga-psa/types';
import { toISODate, toPlainDate } from '@alga-psa/core';
import {
  localDateForInstant,
  resolveEffectiveTimeZone,
  resolveTenantToday,
  toTemporalInstant,
} from '@alga-psa/db';
import { resolveEffectiveBillingIdentity } from './billingProfileSettings';
import { dueDateForPaymentTerms } from './paymentDueDate';
import { InvalidPaymentTermError } from './paymentTermValidation';
import { findPaymentTerm } from './tenantPaymentTerms';
import { builtInTerms, type PaymentTerm } from './paymentTermRules';
import type { PaymentTermsSource, EffectiveBillingIdentity } from './billingProfileSettings';
import type { PreferredPaymentMethod } from './paymentPreferences';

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

export interface ResolveInvoiceDatesOptions {
  invoiceDate?: string | null;
  dueDate?: string | null;
  clientId?: string | null;
  billingProfileId?: string | null;
  paymentTermId?: string | null;
  billingTerms?: InvoiceBillingTerms | null;
  /** Pre-resolved billing identity (avoids an extra DB lookup on hot paths such as recurring generation). */
  billingIdentity?: EffectiveBillingIdentity | null;
}

export interface ResolvedInvoiceDates {
  invoiceDate: string;
  dueDate: string;
  billingTerms?: InvoiceBillingTerms;
}

function normalizePlainDate(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must be a non-empty ISO date string`);
  }
  return toISODate(toPlainDate(trimmed));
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
  if (selection != null && selection !== '' && !selected?.active) throw new InvalidPaymentTermError();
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
 * The `invoiceDate` a quote conversion passes to `resolveInvoiceDates`:
 * `accepted_at` is an instant, so it takes its calendar day in the tenant's
 * timezone; `quote_date` already names a calendar day and is not shifted.
 * Undefined when the quote has neither, which means the tenant's today.
 */
export async function resolveQuoteConversionInvoiceDate(
  trx: Knex | Knex.Transaction,
  tenant: string,
  quote: { accepted_at?: string | Date | null; quote_date?: string | Date | null },
): Promise<string | undefined> {
  if (quote.accepted_at) {
    const timeZone = await resolveEffectiveTimeZone(trx, tenant);
    return localDateForInstant(toTemporalInstant(quote.accepted_at), timeZone).toString();
  }
  if (quote.quote_date) {
    return quote.quote_date instanceof Date ? quote.quote_date.toISOString() : quote.quote_date;
  }
  return undefined;
}

/**
 * Resolve plain YYYY-MM-DD `invoiceDate` and `dueDate` for a new invoice.
 *
 * - `invoiceDate` respects an explicit caller date (normalized to plain YYYY-MM-DD),
 *   otherwise defaults to the tenant's local calendar date via `resolveTenantToday`.
 * - `billingTerms` is reused when supplied, derived from `billingIdentity` when supplied,
 *   or resolved via `resolveInvoiceBillingTerms` when `clientId` is provided.
 * - `dueDate` respects an explicit caller date (normalized to plain YYYY-MM-DD),
 *   otherwise takes `billingTerms.dueDate`.
 * - Never falls back to due-on-receipt: throws if neither explicit `dueDate`,
 *   `billingTerms`, `billingIdentity`, nor `clientId` is supplied.
 */
export async function resolveInvoiceDates(
  trx: Knex | Knex.Transaction,
  tenant: string,
  options: ResolveInvoiceDatesOptions = {},
): Promise<ResolvedInvoiceDates> {
  const explicitInvoiceDate = options.invoiceDate?.trim();
  const invoiceDate = explicitInvoiceDate
    ? normalizePlainDate(explicitInvoiceDate, 'invoiceDate')
    : (await resolveTenantToday(trx, tenant)).toString();

  const explicitDueDate = options.dueDate?.trim();
  let billingTerms: InvoiceBillingTerms | undefined = options.billingTerms ?? undefined;
  if (!billingTerms && options.billingIdentity) {
    const selected = options.paymentTermId
      ? await findPaymentTerm(trx, tenant, options.paymentTermId)
      : null;
    if (options.paymentTermId != null && options.paymentTermId !== '' && !selected?.active) {
      throw new InvalidPaymentTermError();
    }
    billingTerms = invoiceTermsFromIdentity(options.billingIdentity, invoiceDate, selected);
  } else if (!billingTerms && options.clientId) {
    billingTerms = await resolveInvoiceBillingTerms(
      trx,
      tenant,
      options.clientId,
      invoiceDate,
      options.billingProfileId,
      options.paymentTermId,
    );
  }

  if (explicitDueDate) {
    return {
      invoiceDate,
      dueDate: normalizePlainDate(explicitDueDate, 'dueDate'),
      ...(billingTerms ? { billingTerms } : {}),
    };
  }

  if (!billingTerms) {
    throw new Error(
      'resolveInvoiceDates requires an explicit dueDate, billingTerms, billingIdentity, or clientId to compute dueDate',
    );
  }

  return {
    invoiceDate,
    dueDate: normalizePlainDate(billingTerms.dueDate, 'dueDate'),
    billingTerms,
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
