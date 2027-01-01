/* eslint-disable custom-rules/no-feature-to-feature-imports -- Accounting adjustment bridge lives with the adapter that owns the provider client */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { AppError, fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type {
  AccountingExternalChange,
  AdjustmentAccountingCreditApplicationEvidence,
  AdjustmentAccountingObservation,
  AdjustmentAccountingProvider,
  AdjustmentAccountingRemoteRecord,
  AdjustmentAccountingStepRequest,
} from '@alga-psa/types';
import { getDefaultQboRealmId, QboClientService } from '@alga-psa/integrations/lib/qbo/qboClientService';
import {
  getQboCompanyCountry,
  isUnitedStatesQboCountry,
} from '@alga-psa/integrations/lib/qbo/qboCompanyCountry';
import { isQboAutomatedSalesTaxEnabled } from '@alga-psa/integrations/lib/qbo/qboTaxSettings';
import { AccountingMappingResolver } from '../../services/accountingMappingResolver';
import { getAccountingSyncSettings } from '../../services/accountingSync/accountingSyncSettings';

/**
 * QuickBooks Online records for confirmed AlgaPay adjustments:
 *
 *   ordinary cash      one RefundReceipt from the clearing account
 *   spendable credit   one CreditMemo, left unapplied
 *   draw               one zero-total Payment linking the memo and an invoice
 *   draw reversal      that Payment, voided
 *   repayment          one JournalEntry (debit receivable, credit clearing), with
 *                      that amount of the original Payment relinked from the
 *                      invoice to it
 *
 * Every record carries its full step reference in PrivateNote. Lookups query by
 * CustomerRef (a filterable field) and match that text locally, so nothing
 * depends on PrivateNote being filterable or on DocNumber's 21-character limit.
 * Source documents are named as text only: a LinkedTxn on the CreditMemo would
 * consume the credit.
 *
 * A repayment is two writes in one step. The entry alone is a half-done step,
 * reported absent so that the next write finds and finishes it. JournalEntry
 * has no CustomerRef filter, so entries are searched by date.
 */

const QUERY_PAGE_SIZE = 1000;
const QBO_PAYMENT_REF_MAX = 21;
const CLEARING_ACCOUNT_TYPES = new Set(['Bank', 'Other Current Asset']);
// Lets an entry dated by hand just before the refund still be found.
const JOURNAL_SEARCH_LEAD_DAYS = 31;
const REFERENCE_MARKER = /\[alga-ref:([^\]\s]+)\]/;

type QboDocument = Record<string, any> & { Id: string; SyncToken: string };
type DocumentType = 'CreditMemo' | 'JournalEntry' | 'Payment' | 'RefundReceipt';
type ReadDocument = (entityType: string, id: string) => Promise<Record<string, any> | null | undefined>;

interface AdjustmentComponent {
  sourceItemId: string;
  discountedBaseMinor: number;
  taxMinor: number;
  taxComponents: { taxId: string }[];
  accountingDimensions: Record<string, unknown>;
}

interface AdjustmentSource {
  clientId: string;
  currency: string;
  source: { invoiceId: string };
  confirmedAmountMinor: number;
  priceReductionMinor: number;
  availableCreditCreatedMinor: number;
  components: AdjustmentComponent[];
  cash: { refundId?: string; transactionId?: string; occurredAt?: string } | null;
  postedAt?: string;
}

class Blocked extends Error {
  constructor(public readonly reason: string) {
    super(`QuickBooks adjustment is blocked: ${reason}`);
    this.name = 'Blocked';
  }
}

const marker = (reference: string) => `[alga-ref:${reference}]`;
const applicationMarker = (invoiceId: string, creditNoteId: string, amountMinor: number) =>
  `[alga-apply:${invoiceId}:${creditNoteId}:${amountMinor}]`;

function note(document: Record<string, any> | undefined): string {
  return typeof document?.PrivateNote === 'string' ? document.PrivateNote : '';
}

/** The AlgaPay step reference carried by a QuickBooks record, if it carries one. */
export function qboAdjustmentReference(payload: Record<string, any> | undefined): string | undefined {
  return note(payload).match(REFERENCE_MARKER)?.[1];
}

function operationKind(source: Readonly<Record<string, unknown>>): 'cash' | 'spendable' | 'repayment' | undefined {
  const { cash, priceReductionMinor, availableCreditCreatedMinor } = source as Partial<AdjustmentSource>;
  if (typeof availableCreditCreatedMinor === 'number' && availableCreditCreatedMinor > 0) return 'spendable';
  if (!cash) return;
  return priceReductionMinor === 0 ? 'repayment' : 'cash';
}

/** Every linked amount on a payment, which is empty once the payment is voided. */
function allocations(payment: Record<string, any>, currency: string) {
  const result: { type: string; id: string; amountMinor: number }[] = [];
  for (const line of Array.isArray(payment.Line) ? payment.Line : []) {
    const amountMinor = toMinorUnits(Number(line?.Amount ?? 0), 'en-US', currency);
    if (!amountMinor) continue;
    for (const linked of Array.isArray(line.LinkedTxn) ? line.LinkedTxn : []) {
      result.push({ type: String(linked.TxnType), id: String(linked.TxnId), amountMinor });
    }
  }
  return result;
}

/** What one payment applies to each linked record of a type. */
function linkedTotals(payment: Record<string, any>, currency: string, type: string) {
  const totals = new Map<string, number>();
  for (const item of allocations(payment, currency)) {
    if (item.type === type) totals.set(item.id, (totals.get(item.id) ?? 0) + item.amountMinor);
  }
  return totals;
}

/**
 * The only shape a repayment correction may take: one debit to a receivable
 * account for a customer and an equal credit to a balance-sheet clearing
 * account. Anything else, including an income account, is not a correction.
 */
async function repaymentEntry(entry: Record<string, any>, currency: string, read: ReadDocument) {
  const lines: any[] = Array.isArray(entry.Line) ? entry.Line : [];
  const side = (posting: string) => lines.filter(line => line?.JournalEntryLineDetail?.PostingType === posting);
  const [debits, credits] = [side('Debit'), side('Credit')];
  if (lines.length !== 2 || debits.length !== 1 || credits.length !== 1) return;
  const [debit, credit] = [debits[0], credits[0]];
  const { Entity: entity, AccountRef: receivable } = debit.JournalEntryLineDetail;
  const clearing = credit.JournalEntryLineDetail.AccountRef;
  const amountMinor = toMinorUnits(Number(debit.Amount), 'en-US', currency);
  if (entity?.Type !== 'Customer' || !entity.EntityRef?.value || !receivable?.value || !clearing?.value ||
    !(amountMinor > 0) || toMinorUnits(Number(credit.Amount), 'en-US', currency) !== amountMinor) return;
  const [receivableAccount, clearingAccountRecord] = await Promise.all(
    [read('Account', String(receivable.value)), read('Account', String(clearing.value))]);
  if (receivableAccount?.AccountType !== 'Accounts Receivable' ||
    !CLEARING_ACCOUNT_TYPES.has(clearingAccountRecord?.AccountType)) return;
  return { customerId: String(entity.EntityRef.value), amountMinor };
}

/**
 * The amounts a payment links to verified AlgaPay repayment corrections. Each
 * must carry the reference of a repayment operation for this payment, have the
 * correction shape, and match the confirmed amount. Other links never count.
 */
async function verifiedCorrections(
  knex: Knex, tenantId: string, targetRealm: string, payment: Record<string, any>, currency: string, read: ReadDocument,
) {
  const links = [...linkedTotals(payment, currency, 'JournalEntry')];
  const verified: { entryId: string; reference: string; invoiceId: string; amountMinor: number }[] = [];
  if (!links.length) return verified;
  const db = tenantDb(knex, tenantId);
  const operations: { alga_entity_id: string; payload: Record<string, any> | null }[] = await db
    .table('accounting_sync_operations')
    .where({ adapter_type: 'quickbooks_online', target_realm: targetRealm, operation: 'algapay_repayment_reversal' })
    .select('alga_entity_id', 'payload');
  if (!operations.length) return verified;
  const mapped = async (type: string, id: string | undefined): Promise<string | undefined> => id
    ? (await db.table('tenant_external_entity_mappings').where({
      integration_type: 'quickbooks_online', external_realm_id: targetRealm, alga_entity_type: type, alga_entity_id: id,
    }).first('external_entity_id'))?.external_entity_id
    : undefined;
  for (const [entryId, amountMinor] of links) {
    const entry = await read('JournalEntry', entryId);
    const reference = qboAdjustmentReference(entry ?? undefined);
    const operation = operations.find(candidate => candidate.alga_entity_id === reference);
    if (!entry || !reference || !operation || verified.some(item => item.reference === reference)) continue;
    const source = operation.payload?.source as { invoiceId?: string; paymentId?: string } | undefined;
    const shape = await repaymentEntry(entry, currency, read);
    const invoiceId = await mapped('invoice', source?.invoiceId);
    if (!shape || shape.customerId !== payment.CustomerRef?.value || shape.amountMinor !== amountMinor ||
      operation.payload?.confirmedAmountMinor !== amountMinor || !invoiceId ||
      await mapped('invoice_payment', source?.paymentId) !== String(payment.Id)) continue;
    verified.push({ entryId, reference, invoiceId, amountMinor });
  }
  return verified;
}

/** QuickBooks prepends "Voided" to PrivateNote and zeroes every amount. */
function isVoided(payment: Record<string, any>, currency: string) {
  return /^\s*voided/i.test(note(payment)) && Number(payment.TotalAmt) === 0 && !allocations(payment, currency).length;
}

/** A live, zero-total payment moving exactly this amount from the memo to the invoice. */
function isApplication(
  payment: Record<string, any>, currency: string, invoiceId: string, creditNoteId: string, amountMinor: number,
) {
  const found = allocations(payment, currency).map(item => `${item.type}:${item.id}:${item.amountMinor}`).sort();
  return Number(payment.TotalAmt) === 0 && isDeepStrictEqual(found,
    [`CreditMemo:${creditNoteId}:${amountMinor}`, `Invoice:${invoiceId}:${amountMinor}`]);
}

function requestId(request: AdjustmentAccountingStepRequest) {
  const { tenantId, organisationId } = request.binding;
  const digest = createHash('sha256')
    .update(JSON.stringify([tenantId, organisationId, request.step, request.reference])).digest('hex');
  // Intuit allows 50 characters.
  return `ap${digest.slice(0, 48)}`;
}

function recordFor(
  request: AdjustmentAccountingStepRequest, entityType: DocumentType, document: QboDocument,
): AdjustmentAccountingRemoteRecord {
  const { binding, step, reference, effectId } = request;
  return {
    binding, step, reference, effectId, entityType, version: String(document.SyncToken),
    // A voided application keeps the Payment's ID, which the application step
    // already owns. The restoration is the voided state of that payment.
    remoteId: step === 'credit_restoration' ? `void:${document.Id}` : String(document.Id),
  };
}

export function createQboAdjustmentAccounting(tenantId: string, targetRealm: string): AdjustmentAccountingProvider {
  let pendingClient: Promise<QboClientService> | undefined;
  const qbo = () => pendingClient ??= QboClientService.create(tenantId, targetRealm).catch(error => {
    pendingClient = undefined;
    throw error;
  });
  const database = async (): Promise<Knex> => (await createTenantKnex(tenantId)).knex;

  function assertScope(binding: AdjustmentAccountingStepRequest['binding']) {
    if (binding.tenantId !== tenantId || binding.targetRealm !== targetRealm) {
      throw new AppError('QBO_ADJUSTMENT_SCOPE', 'Adjustment request belongs to another QuickBooks destination');
    }
  }

  async function read(entityType: string, id: string | undefined) {
    return id ? (await qbo()).read<QboDocument>(entityType, id) : null;
  }

  /** Every record of a type for one customer. A failed page throws; it never reads as absence. */
  async function customerDocuments(entityType: DocumentType, customerId: string): Promise<QboDocument[]> {
    const client = await qbo();
    const found = new Map<string, QboDocument>();
    const escaped = customerId.replace(/'/g, "''");
    for (let start = 1; ; start += QUERY_PAGE_SIZE) {
      const page = await client.query<QboDocument>(
        `SELECT * FROM ${entityType} WHERE CustomerRef = '${escaped}' STARTPOSITION ${start} MAXRESULTS ${QUERY_PAGE_SIZE}`,
      );
      for (const document of page) found.set(String(document.Id), document);
      if (page.length < QUERY_PAGE_SIZE) return [...found.values()];
    }
  }

  const referenced = (documents: QboDocument[], reference: string) =>
    documents.filter(document => note(document).includes(marker(reference)));

  let homeCurrency: Promise<string | undefined> | undefined;
  async function currencyOf(document: Record<string, any>) {
    if (typeof document.CurrencyRef?.value === 'string') return document.CurrencyRef.value as string;
    homeCurrency ??= qbo().then(async client =>
      (await client.getPreferences())?.CurrencyPrefs?.HomeCurrency?.value as string | undefined);
    return homeCurrency;
  }

  async function clearingAccount(request: AdjustmentAccountingStepRequest, knex: Knex) {
    const { depositAccountRef } = await getAccountingSyncSettings(knex, tenantId);
    let accountId = depositAccountRef?.value;
    if (!accountId) {
      const original = await read('Payment', request.prerequisiteIds.payment);
      accountId = original?.DepositToAccountRef?.value;
    }
    if (!accountId) throw new Blocked('missing_clearing_account');
    const account = await read('Account', accountId);
    if (!account || account.Active === false || !CLEARING_ACCOUNT_TYPES.has(account.AccountType)) {
      throw new Blocked('invalid_clearing_account');
    }
    return accountId;
  }

  /** Journal entries that can belong to this repayment, with those the original payment already links. */
  async function journalEntries(request: AdjustmentAccountingStepRequest, payment: QboDocument | null, currency: string) {
    const client = await qbo();
    const found = new Map<string, QboDocument>();
    const refunded = (request.source as unknown as AdjustmentSource).cash?.occurredAt;
    const since = new Date(refunded ? Date.parse(refunded) - JOURNAL_SEARCH_LEAD_DAYS * 86_400_000 : 0)
      .toISOString().slice(0, 10);
    for (let start = 1; ; start += QUERY_PAGE_SIZE) {
      const page = await client.query<QboDocument>(
        `SELECT * FROM JournalEntry WHERE TxnDate >= '${since}' STARTPOSITION ${start} MAXRESULTS ${QUERY_PAGE_SIZE}`,
      );
      for (const document of page) found.set(String(document.Id), document);
      if (page.length < QUERY_PAGE_SIZE) break;
    }
    for (const id of payment ? linkedTotals(payment, currency, 'JournalEntry').keys() : []) {
      if (found.has(id)) continue;
      const linked = await read('JournalEntry', id);
      if (linked) found.set(id, linked);
    }
    return referenced([...found.values()], request.reference);
  }

  async function lookupRepayment(request: AdjustmentAccountingStepRequest) {
    const { binding, step, reference, effectId, prerequisiteIds } = request;
    const absent = { kind: 'absent' as const, binding, step, reference, effectId };
    const source = request.source as unknown as AdjustmentSource;
    const payment = await read('Payment', prerequisiteIds.payment);
    const entries = await journalEntries(request, payment, source.currency);
    if (entries.length > 1) return { kind: 'ambiguous' as const };
    const [entry] = entries;
    if (!entry) return absent;
    const currency = await currencyOf(entry);
    const shape = currency ? await repaymentEntry(entry, currency, read) : undefined;
    if (!currency || currency !== source.currency || !shape || shape.customerId !== prerequisiteIds.customer ||
      shape.amountMinor !== source.confirmedAmountMinor) return { kind: 'conflict' as const };
    const linked = payment ? linkedTotals(payment, currency, 'JournalEntry').get(String(entry.Id)) ?? 0 : 0;
    // The entry without its relink is half done: the next write finishes it.
    if (!linked) return absent;
    if (linked !== shape.amountMinor) return { kind: 'conflict' as const };
    return { kind: 'found' as const, record: recordFor(request, 'JournalEntry', entry) };
  }

  async function receivableAccount(payment: QboDocument) {
    let accountId: string | undefined = payment.ARAccountRef?.value;
    if (!accountId) {
      const accounts = await (await qbo()).query<QboDocument>(
        "SELECT * FROM Account WHERE AccountType = 'Accounts Receivable'");
      if (accounts.length > 1) throw new Blocked('ambiguous_receivable_account');
      accountId = accounts[0]?.Id;
    }
    const account = await read('Account', accountId);
    if (!account || account.Active === false || account.AccountType !== 'Accounts Receivable') {
      throw new Blocked('missing_receivable_account');
    }
    return account.Id;
  }

  /**
   * Everything that must hold before either repayment write. A refusal is a
   * Blocked reason; anything QuickBooks cannot answer throws, which also blocks.
   */
  async function repaymentPlan(request: AdjustmentAccountingStepRequest) {
    const source = request.source as unknown as AdjustmentSource;
    const { customer, invoice: invoiceId, payment: paymentId } = request.prerequisiteIds;
    if (!customer) throw new Blocked('missing_original_customer_mapping');
    const amountMinor = source.confirmedAmountMinor;
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Blocked('missing_accounting_components');
    if (!source.cash?.occurredAt) throw new Blocked('missing_refund_date');

    const preferences = await (await qbo()).getPreferences();
    const homeCurrencyCode: string | undefined = preferences?.CurrencyPrefs?.HomeCurrency?.value;
    const accounting: { BookCloseDate?: string } | undefined = preferences?.AccountingInfoPrefs;
    if (!homeCurrencyCode || !accounting) throw new AppError('QBO_PREFERENCES_UNREADABLE', 'QuickBooks preferences are incomplete');

    const [sale, payment] = await Promise.all([read('Invoice', invoiceId), read('Payment', paymentId)]);
    if (!sale) throw new Blocked('original_invoice_not_found');
    if (Number(sale.TotalAmt) === 0 && /voided/i.test(note(sale))) throw new Blocked('original_invoice_voided');
    if (sale.CustomerRef?.value !== customer) throw new Blocked('original_invoice_customer_mismatch');
    if (!payment) throw new Blocked('original_payment_not_found');
    if (/^\s*voided/i.test(note(payment)) && Number(payment.TotalAmt) === 0) throw new Blocked('original_payment_voided');
    if (payment.CustomerRef?.value !== customer) throw new Blocked('original_payment_customer_mismatch');

    const [saleCurrency, paymentCurrency] = [await currencyOf(sale), await currencyOf(payment)];
    if (saleCurrency !== source.currency || paymentCurrency !== source.currency) throw new Blocked('currency_mismatch');
    // A foreign-currency relink can book an exchange gain or loss, which is income.
    if (source.currency !== homeCurrencyCode) throw new Blocked('unsupported_multicurrency');

    // Relinking rewrites the lines, so each must be one this code can preserve.
    if ((payment.Line ?? []).some((line: any) => (line?.LinkedTxn?.length ?? 0) > 1)) {
      throw new Blocked('unsupported_payment_allocation');
    }
    if ((linkedTotals(payment, source.currency, 'Invoice').get(String(sale.Id)) ?? 0) < amountMinor) {
      throw new Blocked('original_payment_insufficient_application');
    }

    const date = new Date(source.cash.occurredAt).toISOString().slice(0, 10);
    const closed = accounting.BookCloseDate;
    if (closed) {
      if (typeof payment.TxnDate !== 'string') throw new AppError('QBO_PAYMENT_DATE_UNREADABLE', 'QuickBooks payment has no date');
      if (date <= closed || payment.TxnDate <= closed) throw new Blocked('closed_accounting_period');
    }

    const knex = await database();
    const clearingId = await clearingAccount(request, knex);
    const receivableId = await receivableAccount(payment);
    return { payment, sale, customer, amountMinor, currency: source.currency, date, clearingId, receivableId };
  }

  /** Create the correcting entry unless it exists, then move that much of the payment onto it. */
  async function writeRepayment(request: AdjustmentAccountingStepRequest) {
    const plan = await repaymentPlan(request);
    const amount = fromMinorUnits(plan.amountMinor, 'en-US', plan.currency);
    const existing = await journalEntries(request, plan.payment, plan.currency);
    if (existing.length > 1) {
      throw new AppError('QBO_REPAYMENT_PRECONDITION', 'QuickBooks holds more than one correction for this repayment');
    }
    let [entry] = existing;
    if (!entry) {
      const source = request.source as unknown as AdjustmentSource;
      const invoice = await tenantDb(await database(), tenantId).table('invoices')
        .where({ invoice_id: source.source.invoiceId }).first('invoice_number');
      const description = `AlgaPay repayment due on invoice ${invoice?.invoice_number ?? ''}`;
      const line = (PostingType: 'Debit' | 'Credit', accountId: string, detail: Record<string, unknown> = {}) => ({
        Amount: amount, DetailType: 'JournalEntryLineDetail', Description: description,
        JournalEntryLineDetail: { PostingType, AccountRef: { value: accountId }, ...detail },
      });
      entry = await (await qbo()).create<QboDocument>('JournalEntry', {
        TxnDate: plan.date,
        CurrencyRef: { value: plan.currency },
        Line: [
          line('Debit', plan.receivableId, { Entity: { Type: 'Customer', EntityRef: { value: plan.customer } } }),
          line('Credit', plan.clearingId),
        ],
        PrivateNote: `AlgaPay repayment refund for invoice ${invoice?.invoice_number ?? ''} ` +
          `(Alga ${source.source.invoiceId}, QuickBooks ${plan.sale.Id}). ${marker(request.reference)}`,
      }, requestId(request));
      // A repeated requestid replays the original response, even for an entry a
      // person has since deleted. Leave that deletion for review: no relink, and
      // no replacement under another requestid. A failed read throws, so the
      // entry stays unjudged until a later cycle.
      if (!await read('JournalEntry', entry.Id)) {
        throw new AppError('QBO_REPAYMENT_ENTRY_REMOVED', 'The QuickBooks repayment entry was removed');
      }
    }

    // Re-read: an overlapping worker may have relinked since the checks.
    const payment = await read('Payment', plan.payment.Id);
    if (!payment) throw new AppError('QBO_REPAYMENT_PRECONDITION', 'QuickBooks payment disappeared before relinking');
    if (linkedTotals(payment, plan.currency, 'JournalEntry').has(String(entry.Id))) return;
    let remaining = plan.amountMinor;
    const lines = (payment.Line ?? []).flatMap((line: any) => {
      const linked = line?.LinkedTxn?.[0];
      if (!remaining || linked?.TxnType !== 'Invoice' || String(linked.TxnId) !== String(plan.sale.Id)) return [line];
      const current = toMinorUnits(Number(line.Amount), 'en-US', plan.currency);
      const moved = Math.min(current, remaining);
      remaining -= moved;
      return current === moved ? [] : [{ ...line, Amount: fromMinorUnits(current - moved, 'en-US', plan.currency) }];
    });
    if (remaining) {
      throw new AppError('QBO_REPAYMENT_PRECONDITION', 'QuickBooks payment changed before relinking');
    }
    // The SyncToken makes this conditional. Every other field is sent back as read.
    await (await qbo()).update('Payment', {
      ...payment, Id: payment.Id, SyncToken: String(payment.SyncToken),
      Line: [...lines, { Amount: amount, LinkedTxn: [{ TxnId: String(entry.Id), TxnType: 'JournalEntry' }] }],
    });
  }

  /** The RefundReceipt or CreditMemo body, built from the confirmed components. */
  async function correctionPayload(request: AdjustmentAccountingStepRequest) {
    const source = request.source as unknown as AdjustmentSource;
    const kind = operationKind(request.source);
    if (kind !== 'cash' && kind !== 'spendable') throw new Blocked('unsupported_accounting_step');
    const { customer, invoice: remoteInvoiceId } = request.prerequisiteIds;
    if (!customer) throw new Blocked('missing_original_customer_mapping');
    if (!source.components?.length) throw new Blocked('missing_accounting_components');

    const knex = await database();
    const db = tenantDb(knex, tenantId);
    const resolver = new AccountingMappingResolver(knex, undefined, tenantId);
    const settings = await getAccountingSyncSettings(knex, tenantId);
    const automatedSalesTax = await isQboAutomatedSalesTaxEnabled(knex, tenantId, targetRealm);
    let usPseudoCodes = false;
    if (automatedSalesTax) {
      // Same rule as invoice export: an unreadable country counts as US.
      const country = await getQboCompanyCountry(tenantId, targetRealm);
      usPseudoCodes = country === null || isUnitedStatesQboCountry(country);
    }

    const charges = await db.table('invoice_charges').where({ invoice_id: source.source.invoiceId })
      .whereIn('item_id', source.components.map(component => component.sourceItemId))
      .select('item_id', 'description', 'service_id', 'tax_region');
    const chargesById = new Map(charges.map(charge => [charge.item_id as string, charge]));
    const amount = (minorUnits: number) => fromMinorUnits(minorUnits, 'en-US', source.currency);

    const lines: Array<Record<string, unknown>> = [];
    let taxMinor = 0;
    for (const component of source.components) {
      const charge = chargesById.get(component.sourceItemId);
      if (!charge) throw new Blocked('missing_original_invoice_line');
      const dimensions = component.accountingDimensions ?? {};
      const serviceId = (dimensions.adjustmentItemId ?? dimensions.serviceId) as string | undefined;
      const item = serviceId ? await resolver.resolveServiceMapping({
        tenantId, adapterType: 'quickbooks_online', serviceId, targetRealm,
      }) : null;
      if (!item) throw new Blocked('missing_item_mapping');

      let taxCode: string | undefined;
      if (component.taxMinor === 0 && usPseudoCodes) {
        taxCode = 'NON';
      } else {
        // Internal tax identities are "internal:<region>:<rate>"; external
        // and custom identities fall back to the original line's region.
        const regions = new Set(component.taxComponents
          .flatMap(tax => tax.taxId.startsWith('internal:') ? [tax.taxId.split(':')[1]] : []));
        if (!regions.size && charge.tax_region) regions.add(charge.tax_region);
        const codes = new Set<string>();
        for (const taxRegionId of regions) {
          const mapping = await resolver.resolveTaxCodeMapping({
            tenantId, adapterType: 'quickbooks_online', taxRegionId, targetRealm,
          });
          if (mapping) codes.add(mapping.external_entity_id);
          else if (component.taxMinor > 0) throw new Blocked('missing_tax_code_mapping');
        }
        if (codes.size > 1) throw new Blocked('multiple_tax_codes_on_one_line');
        [taxCode] = codes;
        if (!taxCode && component.taxMinor > 0) {
          // Delegated (externally calculated) tax on a US AST company has no region.
          if (usPseudoCodes && component.taxComponents.every(tax => tax.taxId.startsWith('external:'))) taxCode = 'TAX';
          else throw new Blocked('missing_tax_code_mapping');
        }
      }

      const classId = (item.metadata as Record<string, any> | null | undefined)?.classId ||
        settings.defaultClassRef?.value;
      taxMinor += component.taxMinor;
      lines.push({
        Amount: amount(component.discountedBaseMinor),
        DetailType: 'SalesItemLineDetail',
        Description: charge.description ?? undefined,
        SalesItemLineDetail: {
          ItemRef: { value: item.external_entity_id },
          ...(classId ? { ClassRef: { value: classId } } : {}),
          ...(taxCode ? { TaxCodeRef: { value: taxCode } } : {}),
        },
      });
    }

    const invoice = await db.table('invoices').where({ invoice_id: source.source.invoiceId }).first('invoice_number');
    const date = kind === 'cash' ? source.cash?.occurredAt : source.postedAt;
    const payload: Record<string, unknown> = {
      CustomerRef: { value: customer },
      CurrencyRef: { value: source.currency },
      Line: lines,
      ...(date ? { TxnDate: new Date(date).toISOString().slice(0, 10) } : {}),
      ...(taxMinor > 0 ? { TxnTaxDetail: { TotalTax: amount(taxMinor) } } : {}),
      ...(settings.defaultDepartmentRef ? { DepartmentRef: { value: settings.defaultDepartmentRef.value } } : {}),
      PrivateNote: `AlgaPay ${kind === 'cash' ? 'refund' : 'credit'} for invoice ${invoice?.invoice_number ?? ''} ` +
        `(Alga ${source.source.invoiceId}, QuickBooks ${remoteInvoiceId}). ${marker(request.reference)}`,
    };
    if (kind === 'cash') {
      // The processor already returned the money. This records it and charges nothing.
      payload.DepositToAccountRef = { value: await clearingAccount(request, knex) };
      const refundReference = source.cash?.refundId ?? source.cash?.transactionId;
      if (refundReference) payload.PaymentRefNum = refundReference.slice(0, QBO_PAYMENT_REF_MAX);
    }
    return { entityType: kind === 'cash' ? 'RefundReceipt' as const : 'CreditMemo' as const, payload };
  }

  /** The customer whose records a step belongs to, read from QuickBooks when not already known. */
  async function customerFor(request: AdjustmentAccountingStepRequest): Promise<string | undefined> {
    const { customer, invoice, creditNote } = request.prerequisiteIds;
    if (customer) return customer;
    const document = await read('Invoice', invoice) ?? await read('CreditMemo', creditNote);
    return document?.CustomerRef?.value;
  }

  async function lookup(request: AdjustmentAccountingStepRequest) {
    assertScope(request.binding);
    const { binding, step, reference, effectId, prerequisiteIds, amountMinor } = request;
    const absent = { kind: 'absent' as const, binding, step, reference, effectId };
    const kind = operationKind(request.source);
    // Nothing is ever written for a note refund, so there is nothing to find.
    if (step === 'cash_note_refund') return absent;
    if (step === 'correction' && !kind) return { kind: 'unavailable' as const };
    if (step === 'correction' && kind === 'repayment') return lookupRepayment(request);

    const customerId = await customerFor(request);
    if (!customerId) return { kind: 'unavailable' as const };
    const entityType: DocumentType = step !== 'correction' ? 'Payment' : kind === 'cash' ? 'RefundReceipt' : 'CreditMemo';
    const documents = await customerDocuments(entityType, customerId);
    const matches = referenced(documents, step === 'credit_restoration' ? effectId : reference);
    if (matches.length > 1) return { kind: 'ambiguous' as const };
    const [match] = matches;
    if (!match) {
      // A restoration is a state of the application. If that payment was known
      // and is gone, the restoration cannot be judged.
      return step === 'credit_restoration' && prerequisiteIds.application ? { kind: 'conflict' as const } : absent;
    }
    const currency = await currencyOf(match);
    const source = request.source as unknown as AdjustmentSource;
    if (!currency || currency !== source.currency || match.CustomerRef?.value !== customerId) {
      return { kind: 'conflict' as const };
    }

    if (step === 'correction') {
      // Compare what this provider authored. Tax and totals are QuickBooks'
      // computation; observe reports them so a difference is reviewed with numbers.
      const net = (Array.isArray(match.Line) ? match.Line : [])
        .filter((line: any) => line.DetailType === 'SalesItemLineDetail')
        .reduce((total: number, line: any) => total + toMinorUnits(Number(line.Amount), 'en-US', currency), 0);
      const expected = source.components.reduce((total, component) => total + component.discountedBaseMinor, 0);
      if (net !== expected) return { kind: 'conflict' as const };
    } else {
      const { invoice, creditNote, application } = prerequisiteIds;
      const tagged = amountMinor !== undefined && Boolean(invoice && creditNote) &&
        note(match).includes(applicationMarker(invoice, creditNote, amountMinor));
      if (step === 'credit_application') {
        if (!tagged || (!isVoided(match, currency) && !isApplication(match, currency, invoice, creditNote, amountMinor!))) {
          return { kind: 'conflict' as const };
        }
      } else {
        if (!tagged || (application && match.Id !== application)) return { kind: 'conflict' as const };
        if (isApplication(match, currency, invoice, creditNote, amountMinor!)) return absent;
        if (!isVoided(match, currency)) return { kind: 'conflict' as const };
      }
    }
    return { kind: 'found' as const, record: recordFor(request, entityType, match) };
  }

  async function inspectCreditApplication(
    request: AdjustmentAccountingStepRequest,
  ): Promise<AdjustmentAccountingCreditApplicationEvidence | undefined> {
    assertScope(request.binding);
    const { binding, step, reference, effectId, amountMinor, prerequisiteIds: { creditNote, invoice } } = request;
    if (step !== 'credit_application' || amountMinor === undefined) return;
    const [memo, receivable] = await Promise.all([read('CreditMemo', creditNote), read('Invoice', invoice)]);
    const customerId = memo?.CustomerRef?.value;
    if (!memo || !receivable || !customerId) return;
    const currency = await currencyOf(memo);
    if (!currency) return;
    const toMinor = (value: unknown) => value === undefined || value === null || !Number.isFinite(Number(value))
      ? undefined : toMinorUnits(Number(value), 'en-US', currency);
    const total = toMinor(memo.TotalAmt);
    const available = toMinor(memo.RemainingCredit ?? memo.Balance);
    const open = toMinor(receivable.Balance);
    if (total === undefined || available === undefined || open === undefined) return;

    // Judge by the allocations that exist, not by the auto-apply preference:
    // every draw on this memo must be one this integration wrote.
    let ours = 0;
    let foreign = false;
    for (const payment of await customerDocuments('Payment', customerId)) {
      const onMemo = allocations(payment, currency).filter(item => item.type === 'CreditMemo' && item.id === creditNote);
      if (!onMemo.length) continue;
      const drawn = onMemo.reduce((sum, item) => sum + item.amountMinor, 0);
      const tag = note(payment).match(/\[alga-apply:([^:\]]+):([^:\]]+):(\d+)\]/);
      if (qboAdjustmentReference(payment) && tag && tag[2] === creditNote && Number(tag[3]) === drawn) ours += drawn;
      else foreign = true;
    }

    return {
      binding, step, reference, effectId,
      creditNoteId: creditNote, invoiceId: invoice, currency, amountMinor,
      availableCreditMinor: available, invoiceOpenMinor: open,
      creditNoteVersion: String(memo.SyncToken), invoiceVersion: String(receivable.SyncToken),
      compatible: !foreign && total - available === ours &&
        note(memo).includes(marker(binding.sourceEffectId)) &&
        receivable.CustomerRef?.value === customerId && (await currencyOf(receivable)) === currency,
    };
  }

  async function applyCredit(
    request: AdjustmentAccountingStepRequest, evidence: AdjustmentAccountingCreditApplicationEvidence | undefined,
  ) {
    // QuickBooks cannot condition a Payment on the memo's or invoice's
    // SyncToken. Re-reading here narrows that window but does not close it;
    // the read-back and economic comparison catch what slips through.
    const current = await inspectCreditApplication(request);
    if (!evidence || !current || !isDeepStrictEqual(current, evidence) || !current.compatible ||
      current.availableCreditMinor < current.amountMinor || current.invoiceOpenMinor < current.amountMinor) {
      throw new AppError('QBO_CREDIT_APPLICATION_PRECONDITION', 'QuickBooks credit or invoice changed before application');
    }
    const memo = await read('CreditMemo', current.creditNoteId);
    const amount = fromMinorUnits(current.amountMinor, 'en-US', current.currency);
    await (await qbo()).create('Payment', {
      CustomerRef: { value: memo?.CustomerRef?.value },
      CurrencyRef: { value: current.currency },
      TotalAmt: 0,
      Line: [
        { Amount: amount, LinkedTxn: [{ TxnId: current.invoiceId, TxnType: 'Invoice' }] },
        { Amount: amount, LinkedTxn: [{ TxnId: current.creditNoteId, TxnType: 'CreditMemo' }] },
      ],
      PrivateNote: `AlgaPay credit application. ${marker(request.reference)} ` +
        applicationMarker(current.invoiceId, current.creditNoteId, current.amountMinor),
    }, requestId(request));
  }

  async function restoreCredit(request: AdjustmentAccountingStepRequest) {
    const found = await lookup(request);
    // Already voided: the allocation is restored once, whoever voided it.
    if (found.kind === 'found') return;
    const payment = await read('Payment', request.prerequisiteIds.application);
    if (found.kind !== 'absent' || !payment) {
      throw new AppError('QBO_CREDIT_RESTORATION_PRECONDITION', 'QuickBooks application cannot be verified for reversal');
    }
    // The SyncToken makes this write conditional: overlapping voids cannot both succeed.
    await (await qbo()).voidPayment(payment.Id, String(payment.SyncToken));
  }

  async function observe({
    binding, source, steps, records, sourceIds, invoiceIds, manualReference,
  }: Parameters<AdjustmentAccountingProvider['observe']>[0]): Promise<AdjustmentAccountingObservation | undefined> {
    assertScope(binding);
    const kind = operationKind(source);
    const { customer, invoice, payment } = sourceIds;
    if (!kind || !customer || !invoice || !payment) return;
    const [sale, settlement] = await Promise.all([read('Invoice', invoice), read('Payment', payment)]);
    if (!sale || !settlement || sale.CustomerRef?.value !== customer || settlement.CustomerRef?.value !== customer) return;
    const currency = await currencyOf(sale);
    if (!currency || (await currencyOf(settlement)) !== currency) return;
    const toMinor = (value: unknown) => value === undefined || value === null || !Number.isFinite(Number(value))
      ? undefined : toMinorUnits(Number(value), 'en-US', currency);
    // What the payment was before AlgaPay's own corrections moved part of it.
    const corrections = await verifiedCorrections(
      await database(), tenantId, targetRealm, settlement, currency, read);
    const sourcePaymentMinor = (linkedTotals(settlement, currency, 'Invoice').get(invoice) ?? 0) +
      corrections.filter(item => item.invoiceId === invoice).reduce((total, item) => total + item.amountMinor, 0);
    if (!sourcePaymentMinor) return;

    const documents = new Map<DocumentType, Promise<QboDocument[]>>();
    const ofType = (type: DocumentType) => {
      if (!documents.has(type)) documents.set(type, customerDocuments(type, customer));
      return documents.get(type)!;
    };
    const correctionType: DocumentType = kind === 'cash' ? 'RefundReceipt'
      : kind === 'spendable' ? 'CreditMemo' : 'JournalEntry';
    const observed: AdjustmentAccountingRemoteRecord[] = [];
    let correction: QboDocument | undefined;
    let repaidMinor: number | undefined;

    for (const step of steps) {
      const type: DocumentType = step.step === 'correction' ? correctionType : 'Payment';
      if (step.step === 'cash_note_refund') return;
      const matches = type === 'JournalEntry'
        ? await journalEntries(step, settlement, currency)
        : referenced(await ofType(type), step.step === 'credit_restoration' ? step.effectId : step.reference);
      // Two records for one step are a duplicated economic effect.
      if (matches.length !== 1) return;
      const [document] = matches;
      if ((await currencyOf(document)) !== currency) return;
      if (type === 'JournalEntry') {
        // The entry counts only with the payment linked to it in full.
        const verified = corrections.find(item => item.entryId === String(document.Id));
        if (!verified || verified.reference !== step.reference || verified.invoiceId !== invoice) return;
        repaidMinor = verified.amountMinor;
      } else if (document.CustomerRef?.value !== customer) return;
      const record = recordFor(step, type, document);
      const saved = records.find(item => item.step === step.step && item.reference === step.reference);
      if (saved && (saved.remoteId !== record.remoteId || saved.entityType !== record.entityType)) return;

      if (step.step === 'correction') {
        if (kind === 'cash' && !document.DepositToAccountRef?.value) return;
        correction = document;
      } else {
        const { creditNote, invoice: target } = step.prerequisiteIds;
        const { amountMinor } = step;
        if (!creditNote || !target || amountMinor === undefined ||
          !note(document).includes(applicationMarker(target, creditNote, amountMinor))) return;
        // A voided application is acceptable only alongside its restoration.
        const restored = steps.some(other => other.step === 'credit_restoration' && other.effectId === step.effectId);
        if (restored ? !isVoided(document, currency)
          : !isApplication(document, currency, target, creditNote, amountMinor)) return;
      }
      observed.push(record);
    }
    if (!correction || (manualReference && !observed.some(record => record.remoteId === manualReference))) return;

    const repayment = kind === 'repayment';
    const effectMinor = repayment ? repaidMinor : toMinor(correction.TotalAmt);
    // A repayment restores a receivable: no sale, income or tax moves.
    const taxReductionMinor = repayment ? 0 : toMinor(correction.TxnTaxDetail?.TotalTax ?? 0);
    const remainingCreditMinor = kind === 'spendable'
      ? toMinor(correction.RemainingCredit ?? correction.Balance)
      : 0;
    const sourceInvoiceMinor = toMinor(sale.TotalAmt);
    if (effectMinor === undefined || taxReductionMinor === undefined || remainingCreditMinor === undefined ||
      sourceInvoiceMinor === undefined) return;

    const receivables: [string, number][] = [];
    for (const invoiceId of invoiceIds) {
      const receivable = await read('Invoice', invoiceId);
      const open = toMinor(receivable?.Balance);
      if (!receivable || receivable.CustomerRef?.value !== customer || open === undefined ||
        (await currencyOf(receivable)) !== currency) return;
      receivables.push([invoiceId, open]);
    }

    return {
      binding, sourceIds, records: observed,
      economics: {
        currency, sourceInvoiceMinor, sourcePaymentMinor, effectMinor,
        cashMovementMinor: kind === 'spendable' ? 0 : -effectMinor,
        taxReductionMinor, revenueReductionMinor: repayment ? 0 : effectMinor - taxReductionMinor,
        remainingCreditMinor, openReceivablesMinor: Object.fromEntries(receivables),
      },
    };
  }

  return {
    cashNoteRefund: false,
    supportsStep: (step, request) => step === 'credit_application' || step === 'credit_restoration' ||
      (step === 'correction' && Boolean(request)),
    lookup,
    inspectCreditApplication,
    async writeRefusal(request) {
      assertScope(request.binding);
      if (request.step !== 'correction') return;
      try {
        await (operationKind(request.source) === 'repayment' ? repaymentPlan(request) : correctionPayload(request));
      } catch (error) {
        if (error instanceof Blocked) return error.reason;
        throw error;
      }
    },
    async write(request, creditEvidence) {
      assertScope(request.binding);
      if (request.step === 'credit_application') return applyCredit(request, creditEvidence);
      if (request.step === 'credit_restoration') return restoreCredit(request);
      if (request.step !== 'correction') {
        throw new AppError('QBO_ADJUSTMENT_UNSUPPORTED', `QuickBooks does not support the ${request.step} step`);
      }
      if (operationKind(request.source) === 'repayment') return writeRepayment(request);
      const { entityType, payload } = await correctionPayload(request);
      await (await qbo()).create(entityType, payload, requestId(request));
    },
    observe,
  };
}

/**
 * The subset of memo IDs that AlgaPay wrote, decided from local records for
 * this tenant and realm. QuickBooks is read only while a spendable-credit
 * operation has no saved mapping (its memo may exist before the mapping does),
 * so a tenant without AlgaPay adjustments adds no remote call to its poll.
 */
async function algaPayMemoIds(
  ids: string[],
  memosInChangeSet: Map<string, Record<string, any> | undefined>,
  { tenantId, targetRealm, read }: AttributionContext,
): Promise<Set<string>> {
  const found = new Set(ids.filter(id => qboAdjustmentReference(memosInChangeSet.get(id))));
  const unresolved = () => ids.filter(id => !found.has(id));
  if (!unresolved().length) return found;

  const realm = targetRealm || await getDefaultQboRealmId(tenantId);
  if (!realm) return found;
  const db = tenantDb((await createTenantKnex(tenantId)).knex, tenantId);
  // Operations are read before mappings, so a mapping saved in between is seen.
  const operations: { alga_entity_id: string }[] = await db.table('accounting_sync_operations')
    .where({ adapter_type: 'quickbooks_online', target_realm: realm, operation: 'algapay_spendable_credit' })
    .select('alga_entity_id');
  if (!operations.length) return found;
  const mappings: { alga_entity_id: string; external_entity_id: string }[] = await db
    .table('tenant_external_entity_mappings')
    .where({
      integration_type: 'quickbooks_online', external_realm_id: realm, alga_entity_type: 'algapay_adjustment_effect',
    })
    .whereIn('alga_entity_id', operations.map(operation => operation.alga_entity_id))
    .select('alga_entity_id', 'external_entity_id');
  for (const id of unresolved()) {
    if (mappings.some(mapping => mapping.external_entity_id === id)) found.add(id);
  }

  const mapped = new Set(mappings.map(mapping => mapping.alga_entity_id));
  if (operations.every(operation => mapped.has(operation.alga_entity_id))) return found;
  // A memo already in the change set has been judged by its own note above.
  for (const id of unresolved().filter(id => !memosInChangeSet.has(id))) {
    // A failed read fails the poll: the payment must not be imported unjudged.
    if (qboAdjustmentReference(await read('CreditMemo', id) ?? undefined)) found.add(id);
  }
  return found;
}

/** Credit memos consumed by a zero-total Payment, the shape of an application. */
function appliedMemoIds(change: AccountingExternalChange): string[] {
  const payload = change.payload as Record<string, any> | undefined;
  if (change.entityType !== 'Payment' || change.deleted || !change.normalized || Number(payload?.TotalAmt) !== 0) return [];
  return (Array.isArray(payload?.Line) ? payload.Line : [])
    .flatMap((line: any) => line?.LinkedTxn ?? [])
    .filter((txn: any) => txn?.TxnType === 'CreditMemo').map((txn: any) => String(txn.TxnId));
}

interface AttributionContext {
  tenantId: string;
  targetRealm?: string | null;
  read: ReadDocument;
}

/**
 * Report what a payment's verified repayment corrections moved off its invoice,
 * so the importer can tell AlgaPay's own relink from a person's edit. The
 * payment's real allocations are left as QuickBooks holds them.
 */
async function attributeRelinkedPayment(
  change: AccountingExternalChange, { tenantId, targetRealm, read }: AttributionContext,
): Promise<AccountingExternalChange> {
  const payment = change.payload as Record<string, any> | undefined;
  if (change.entityType !== 'Payment' || change.deleted || !change.normalized || !payment) return change;
  const currency = typeof payment.CurrencyRef?.value === 'string' ? payment.CurrencyRef.value as string : 'USD';
  if (!linkedTotals(payment, currency, 'JournalEntry').size) return change;
  const realm = targetRealm || await getDefaultQboRealmId(tenantId);
  if (!realm) return change;
  const verified = await verifiedCorrections((await createTenantKnex(tenantId)).knex, tenantId, realm, payment, currency, read);
  if (!verified.length) return change;
  return { ...change, normalized: {
    ...change.normalized as object,
    correctionAllocations: verified.map(item => ({ externalInvoiceId: item.invoiceId, amountCents: item.amountMinor })),
  } as any };
}

/**
 * Attribute polled records to the AlgaPay step that wrote them.
 *
 * QuickBooks can also apply a customer's open credit by itself. Importing that
 * zero-total payment as an invoice payment would spend an AlgaPay credit twice
 * locally, so its allocations are withheld from the payment importer. The
 * credit's own reconciliation reports the shortfall.
 */
export async function attributeQboAdjustmentChanges(
  changes: AccountingExternalChange[],
  context: AttributionContext,
): Promise<AccountingExternalChange[]> {
  const memos = new Map(changes.filter(change => change.entityType === 'CreditMemo' && !change.deleted)
    .map(change => [change.externalId, change.payload as Record<string, any> | undefined]));
  const referenceOf = (change: AccountingExternalChange) =>
    ['Payment', 'CreditMemo', 'RefundReceipt'].includes(change.entityType)
      ? qboAdjustmentReference(change.payload as Record<string, any> | undefined) : undefined;
  const candidates = [...new Set(changes.filter(change => !referenceOf(change)).flatMap(appliedMemoIds))];
  const ours = candidates.length ? await algaPayMemoIds(candidates, memos, context) : new Set<string>();
  return Promise.all(changes.map(async change => {
    const reference = referenceOf(change);
    if (reference) return { ...change, adjustmentReference: reference };
    return appliedMemoIds(change).some(id => ours.has(id))
      ? { ...change, normalized: { ...change.normalized as object, allocations: [] } as any }
      : attributeRelinkedPayment(change, context);
  }));
}
