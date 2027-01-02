/**
 * Xero provider for AlgaPay adjustment accounting.
 *
 * Cash portion: an authorised receivable credit note, then a refund payment
 * against it. Spendable portion: a separate credit note, allocated only when
 * credit is actually drawn. Nothing here moves money or posts processor fees.
 *
 * Duplicate prevention, per step (see packages/emulators/xero/README.md for
 * what has and has not been checked against real Xero):
 * - credit note: create-only PUT with a credit note number derived from the
 *   stable step reference (Xero documents receivable numbers as unique);
 * - refund payment: the note equals the payment, so Xero's refusal to pay more
 *   than the remaining credit rejects a second one;
 * - allocation: a deterministic Idempotency-Key (Xero keeps it six minutes),
 *   then attribution by lookup. Allocations carry no reference of their own;
 * - restoration: deletes one specific allocation ID.
 *
 * A repayment is never written. Xero payments can only be created or deleted,
 * so reopening the invoice means deleting the original payment and, for a part
 * repayment, recording a smaller one: two writes that can stop halfway and that
 * rewrite payment history. Staff make that correction in Xero, and `observe`
 * checks it before the exception closes.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { AppError, currencyFractionDigits, fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import {
  XeroClientService, getStoredXeroConnections, hasXeroScopeGrant,
} from '@alga-psa/integrations/lib/xero/xeroClientService';
import { AccountingMappingResolver } from '@alga-psa/billing/services/accountingMappingResolver';
import {
  mergeTrackingOptions, normalizeTrackingOptions, resolveXeroServiceTarget, safeString,
} from '@alga-psa/billing/adapters/accounting/xeroLineMapping';
import {
  parseXeroAdjustmentReference, xeroAdjustmentReference, xeroAllocationExternalId, xeroAllocationSyncToken,
} from '@alga-psa/billing/adapters/accounting/xeroAdjustmentIdentity';
import type {
  AdjustmentAccountingCreditApplicationEvidence, AdjustmentAccountingLookup, AdjustmentAccountingProvider,
  AdjustmentAccountingRemoteRecord, AdjustmentAccountingStepRequest,
} from '@alga-psa/types';

type Row = Record<string, any>;
type Found = Pick<AdjustmentAccountingRemoteRecord, 'remoteId' | 'entityType' | 'version'>;
type Seen = Found | 'absent' | 'ambiguous' | 'conflict';

const ADAPTER = 'xero';
const APPLICATION_ID = /^creditnote:([^:]+):alloc:([^:]+)$/;
const RESTORED = ':restored';
const REMOVED = ':removed';

class Refusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function refuse(reason: string): never {
  throw new Refusal(reason);
}

const text = (value: unknown) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const version = (record: Row) => text(record.UpdatedDateUTC);

function currencyOf(request: Pick<AdjustmentAccountingStepRequest, 'source'>): string {
  const currency = request.source.currency;
  if (typeof currency !== 'string' || !currency) refuse('xero_adjustment_currency_unavailable');
  return currency;
}

/** Xero returns major units. Anything it cannot hold exactly reads as null. */
function minorOf(value: unknown, currency: string): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? toMinorUnits(number, 'en-US', currency) : null;
}

const major = (value: number, currency: string) => fromMinorUnits(value, 'en-US', currency);

function isRepayment(source: AdjustmentAccountingStepRequest['source']) {
  return source.priceReductionMinor === 0;
}

type Component = {
  sourceItemId: string;
  grossMinor: number;
  discountedBaseMinor: number;
  taxMinor: number;
  taxComponents: { taxId: string; amount: number; rate?: string }[];
  accountingDimensions: Record<string, any>;
};

function componentsOf(request: AdjustmentAccountingStepRequest) {
  const components = request.source.components as Component[] | undefined;
  if (!Array.isArray(components) || !components.length) refuse('xero_adjustment_components_missing');
  const gross = components.reduce((sum, part) => sum + part.grossMinor, 0);
  const tax = components.reduce((sum, part) => sum + part.taxMinor, 0);
  if (gross !== request.source.confirmedAmountMinor) refuse('xero_adjustment_components_mismatch');
  return { components, gross, tax };
}

/** The credit note number Xero holds unique for one organisation and step. */
function noteNumber({ binding, reference }: AdjustmentAccountingStepRequest) {
  const digest = createHash('sha256')
    .update(JSON.stringify([binding.tenantId, binding.organisationId, reference])).digest('hex');
  return `APY-${digest.slice(0, 24).toUpperCase()}`;
}

function idempotencyKey({ binding, step, reference }: AdjustmentAccountingStepRequest) {
  return createHash('sha256')
    .update(JSON.stringify([binding.tenantId, binding.organisationId, step, reference])).digest('hex');
}

function liveAllocations(note: Row): Row[] {
  return (Array.isArray(note.Allocations) ? note.Allocations : [])
    .filter((allocation: Row) => allocation?.IsDeleted !== true);
}

function livePayments(note: Row): Row[] {
  return (Array.isArray(note.Payments) ? note.Payments : []).filter((payment: Row) => payment?.Status !== 'DELETED');
}

const noteIsLive = (note: Row) => note.Type === 'ACCRECCREDIT' && ['AUTHORISED', 'PAID'].includes(note.Status);

/** Whether a note is still exactly the adjustment it was created to be. */
function noteMatches(note: Row, request: AdjustmentAccountingStepRequest) {
  const currency = currencyOf(request);
  const { gross, tax } = componentsOf(request);
  return noteIsLive(note) && note.CurrencyCode === currency &&
    parseXeroAdjustmentReference(note.Reference) === request.reference &&
    note.Contact?.ContactID === request.prerequisiteIds.customer &&
    minorOf(note.Total, currency) === gross && minorOf(note.TotalTax, currency) === tax;
}

const noteRecord = (note: Row): Found => ({ remoteId: note.CreditNoteID, entityType: 'CreditMemo', version: version(note) });

/** A credit note refund names the note as `CreditNote` or, on GET, as `Invoice`. */
const paymentNoteId = (payment: Row) => payment.CreditNote?.CreditNoteID ?? payment.Invoice?.InvoiceID;

function paymentMatches(payment: Row, request: AdjustmentAccountingStepRequest) {
  const currency = currencyOf(request);
  return payment.Status === 'AUTHORISED' && paymentNoteId(payment) === request.prerequisiteIds.cashNote &&
    parseXeroAdjustmentReference(payment.Reference) === request.reference &&
    minorOf(payment.Amount, currency) === request.source.confirmedAmountMinor;
}

const paymentRecord = (payment: Row): Found => ({ remoteId: payment.PaymentID, entityType: 'Payment', version: version(payment) });

function allocationRecord(note: Row, allocation: Row, amountMinor: number): Found {
  return {
    remoteId: xeroAllocationExternalId(note.CreditNoteID, allocation.AllocationID),
    entityType: 'Payment', version: xeroAllocationSyncToken(note.UpdatedDateUTC, amountMinor),
  };
}

function allocationMatches(allocation: Row, invoiceId: string, amountMinor: number, currency: string) {
  return allocation.Invoice?.InvoiceID === invoiceId && minorOf(allocation.Amount, currency) === amountMinor;
}

class XeroAdjustmentProvider implements AdjustmentAccountingProvider {
  readonly cashNoteRefund = true;
  readonly exactRepaymentEvidence = true;
  private client?: Promise<XeroClientService>;

  constructor(private readonly tenantId: string, private readonly connectionId: string) {}

  private xero() {
    this.client ??= XeroClientService.create(this.tenantId, this.connectionId);
    return this.client;
  }

  private async db() {
    const { knex } = await createTenantKnex(this.tenantId);
    return tenantDb(knex, this.tenantId);
  }

  supportsStep() {
    return true;
  }

  /**
   * The payment the client's money arrived in. Correcting a repayment removes it
   * in Xero, which must not strand the other adjustments made against it: once
   * that correction is verified, the removed payment still states the amount,
   * invoice and account. Any other removal is unexplained.
   */
  private async originalPayment(paymentId: string, organisationId: string): Promise<Row | undefined> {
    const payment = await (await this.xero()).getPayment(paymentId);
    if (payment?.Status === 'AUTHORISED') return payment;
    if (payment?.Status !== 'DELETED') return;
    const db = await this.db();
    // A repayment has no step until a person's correction of it is verified.
    const query = db.table('algapay_accounting_steps as step')
      .where({ 'step.adapter_type': ADAPTER, 'step.organisation_id': organisationId })
      .whereRaw("step.prerequisite_ids->>'payment' = ?", [paymentId]);
    db.tenantJoin(query, 'accounting_sync_operations as owner', 'owner.op_id', 'step.op_id');
    const verified = await query.where({ 'owner.operation': 'algapay_repayment_reversal' }).first('step.op_id');
    return verified ? payment : undefined;
  }

  // --- Lookup ---

  async lookup(request: AdjustmentAccountingStepRequest): Promise<AdjustmentAccountingLookup> {
    // Nothing is ever written for a repayment; writeRefusal states why.
    const seen: Seen = isRepayment(request.source) ? 'absent'
      : request.step === 'correction' ? await this.lookupNote(request)
      : request.step === 'cash_note_refund' ? await this.lookupRefund(request)
      : request.step === 'credit_application' ? await this.lookupApplication(request)
      : await this.lookupRestoration(request);
    const { binding, step, reference, effectId } = request;
    if (seen === 'absent') return { kind: 'absent', binding, step, reference, effectId };
    if (typeof seen === 'string') return { kind: seen };
    return { kind: 'found', record: { binding, step, reference, effectId, ...seen } };
  }

  private async findNote(request: AdjustmentAccountingStepRequest): Promise<Row | 'absent' | 'ambiguous'> {
    const xero = await this.xero();
    const number = noteNumber(request);
    const matches = (await xero.findCreditNotesByNumber(number)).filter(note => note.CreditNoteNumber === number);
    if (!matches.length) return 'absent';
    if (matches.length > 1) return 'ambiguous';
    // The list can omit allocations and payments; read the record itself.
    const note = await xero.getCreditNote(matches[0].CreditNoteID);
    if (!note) throw new AppError('XERO_LOOKUP_INCONSISTENT', 'Xero listed a credit note it could not return');
    return note;
  }

  private async lookupNote(request: AdjustmentAccountingStepRequest): Promise<Seen> {
    const note = await this.findNote(request);
    if (typeof note === 'string') return note;
    return noteMatches(note, request) ? noteRecord(note) : 'conflict';
  }

  private async lookupRefund(request: AdjustmentAccountingStepRequest): Promise<Seen> {
    const xero = await this.xero();
    const matches = (await xero.findPaymentsByReference(xeroAdjustmentReference(request.reference)))
      .filter(payment => parseXeroAdjustmentReference(payment.Reference) === request.reference);
    const live = matches.filter(payment => payment.Status !== 'DELETED');
    if (live.length > 1) return 'ambiguous';
    if (live.length === 1) {
      const payment = await xero.getPayment(live[0].PaymentID);
      if (!payment) throw new AppError('XERO_LOOKUP_INCONSISTENT', 'Xero listed a payment it could not return');
      return paymentMatches(payment, request) ? paymentRecord(payment) : 'conflict';
    }
    // A deleted refund was a person's decision. Never record it again.
    if (matches.length) return 'conflict';
    const note = await xero.getCreditNote(request.prerequisiteIds.cashNote);
    if (!note || !noteIsLive(note)) return 'conflict';
    // Someone else paid or allocated the note: this is not ours to complete.
    const currency = currencyOf(request);
    return !livePayments(note).length && !liveAllocations(note).length &&
      minorOf(note.RemainingCredit, currency) === request.source.confirmedAmountMinor ? 'absent' : 'ambiguous';
  }

  /** Allocation IDs other draws of this note have already been bound to. */
  private async boundApplications(noteId: string) {
    const rows = await (await this.db()).table('tenant_external_entity_mappings')
      .where({ integration_type: ADAPTER, alga_entity_type: 'algapay_credit_application' })
      .where('external_entity_id', 'like', `creditnote:${noteId}:alloc:%`)
      .select('alga_entity_id', 'external_entity_id');
    return new Map<string, string>(rows.map(row => [row.alga_entity_id, row.external_entity_id]));
  }

  private async writeWasStarted({ binding, step, reference }: AdjustmentAccountingStepRequest) {
    return Boolean(await (await this.db()).table('algapay_accounting_evidence')
      .where({ op_id: binding.operationId, kind: 'write_started' })
      .whereRaw("evidence->>'step' = ? AND evidence->>'reference' = ?", [step, reference])
      .first('event_id'));
  }

  private async lookupApplication(request: AdjustmentAccountingStepRequest): Promise<Seen> {
    const { creditNote, invoice } = request.prerequisiteIds;
    const amount = request.amountMinor;
    const currency = currencyOf(request);
    if (!creditNote || !invoice || amount === undefined) return 'conflict';
    const note = await (await this.xero()).getCreditNote(creditNote);
    if (!note || !noteIsLive(note)) return 'conflict';
    const allocations = liveAllocations(note);
    // Without an AllocationID a draw can be neither named nor reversed.
    if (allocations.some(allocation => !allocation.AllocationID)) return 'ambiguous';
    const bound = await this.boundApplications(creditNote);
    const own = bound.get(request.effectId);
    if (own) {
      const allocation = allocations.find(item => xeroAllocationExternalId(creditNote, item.AllocationID) === own);
      return allocation && allocationMatches(allocation, invoice, amount, currency)
        ? allocationRecord(note, allocation, amount) : 'ambiguous';
    }
    const claimed = new Set(bound.values());
    const unclaimed = allocations.filter(item => !claimed.has(xeroAllocationExternalId(creditNote, item.AllocationID)));
    if (!unclaimed.length) return 'absent';
    // Draws of one note are delivered one at a time, so a single unexplained
    // allocation is ours only if this draw's write was started and it has
    // exactly this draw's invoice, amount and date.
    if (unclaimed.length !== 1 || !allocationMatches(unclaimed[0], invoice, amount, currency) ||
      !await this.writeWasStarted(request) ||
      xeroDay(unclaimed[0].Date) !== await this.drawDate(request)) return 'ambiguous';
    return allocationRecord(note, unclaimed[0], amount);
  }

  private async lookupRestoration(request: AdjustmentAccountingStepRequest): Promise<Seen> {
    const { creditNote, application } = request.prerequisiteIds;
    const [, noteId, allocationId] = APPLICATION_ID.exec(application ?? '') ?? [];
    if (!allocationId || noteId !== creditNote) return 'conflict';
    const note = await (await this.xero()).getCreditNote(noteId);
    if (!note || !noteIsLive(note)) return 'conflict';
    if (liveAllocations(note).some(item => item.AllocationID === allocationId)) return 'absent';
    // Gone without our asking: someone removed it in Xero.
    if (!await this.writeWasStarted(request)) return 'ambiguous';
    return restorationRecord(application, allocationId);
  }

  // --- Prerequisites ---

  private async requireScopes(...scopes: string[]) {
    const granted = (await this.xero()).grantedScope;
    for (const scope of scopes) {
      if (!hasXeroScopeGrant(granted, scope)) {
        refuse(scope === 'accounting.payments' ? 'xero_payment_permission_missing' : 'xero_credit_note_permission_missing');
      }
    }
  }

  /**
   * The refund leaves the account the original payment was received into, read
   * live. Alga has no setting for one and never guesses.
   */
  private async refundAccountId(request: AdjustmentAccountingStepRequest) {
    const xero = await this.xero();
    const currency = currencyOf(request);
    const { payment: paymentId } = request.prerequisiteIds;
    const original = paymentId ? await this.originalPayment(paymentId, request.binding.organisationId) : undefined;
    if (!original?.Account?.AccountID) {
      refuse('xero_refund_account_unavailable');
    }
    const account = await xero.getAccountRecord(original.Account.AccountID);
    if (!account || account.Status !== 'ACTIVE' ||
      (account.Type !== 'BANK' && account.EnablePaymentsToAccount !== true)) refuse('xero_refund_account_not_payable');
    // Only bank accounts carry a currency; others are in the base currency.
    if ((account.CurrencyCode || await xero.getBaseCurrency()) !== currency) refuse('xero_refund_account_currency_mismatch');
    return account.AccountID as string;
  }

  private async creditNotePayload(request: AdjustmentAccountingStepRequest) {
    const { tenantId, targetRealm } = request.binding;
    const currency = currencyOf(request);
    const { components } = componentsOf(request);
    if (!request.prerequisiteIds.customer) refuse('xero_customer_mapping_missing');
    const { knex } = await createTenantKnex(tenantId);
    const db = tenantDb(knex, tenantId);
    const resolver = new AccountingMappingResolver(knex, undefined, tenantId);
    const source = request.source.source as { invoiceId: string };
    const charges = await db.table('invoice_charges').whereIn('item_id', components.map(part => part.sourceItemId))
      .select('item_id', 'description', 'service_id');
    const invoice = await db.table('invoices').where({ invoice_id: source.invoiceId }).first('invoice_number');
    const xero = await this.xero();
    const [accounts, items, taxRates, tracking] = await Promise.all([
      xero.listAccounts(), xero.listItems(), xero.listTaxRates(), xero.listTrackingCategories(),
    ]);
    const inclusive = components.every(part => part.accountingDimensions.pricing === 'inclusive');

    const lines = [];
    for (const part of components) {
      const charge = charges.find(row => row.item_id === part.sourceItemId);
      const dimensions = part.accountingDimensions;
      const serviceId = dimensions.adjustmentItemId ?? dimensions.serviceId ?? charge?.service_id;
      const service = serviceId && await resolver.resolveServiceMapping({
        tenantId, adapterType: ADAPTER, serviceId, targetRealm,
      });
      if (!charge || !service) refuse('xero_service_mapping_missing');
      // An approved adjustment mapping names the revenue account explicitly.
      let target;
      try {
        target = resolveXeroServiceTarget(serviceId, service, {
          accountCode: safeString(dimensions.revenueAccountId) !== dimensions.originalRevenueAccountId
            ? dimensions.revenueAccountId : undefined,
        });
      } catch {
        refuse('xero_service_mapping_invalid');
      }
      const { itemCode, accountCode } = target;
      if (itemCode && !items.some(item => item.code === itemCode)) refuse('xero_item_unavailable');
      if (accountCode && !accounts.some(account => account.code === accountCode && account.status === 'ACTIVE')) {
        refuse('xero_revenue_account_unavailable');
      }

      const taxTypes = new Set<string>();
      for (const tax of part.taxComponents) {
        const [kind, code, rate] = tax.taxId.split(':');
        let taxType: string | undefined;
        if (kind === 'external') taxType = code;
        else if (kind === 'internal') {
          const region = await resolver.resolveTaxCodeMapping({
            tenantId, adapterType: ADAPTER, taxRegionId: code, targetRealm,
          });
          taxType = safeString(region?.external_entity_id) ?? safeString(service.metadata?.taxType);
        }
        const configured = taxRates.find(item => item.taxType === taxType && item.status === 'ACTIVE');
        if (!taxType || !configured) refuse('xero_tax_mapping_missing');
        if (kind === 'internal' && rate && configured.effectiveRate != null &&
          Math.abs(configured.effectiveRate - Number(rate)) > 0.0001) refuse('xero_tax_rate_mismatch');
        taxTypes.add(taxType);
      }
      // A line carries one tax type; its base cannot be split between several.
      if (taxTypes.size > 1) refuse('xero_mixed_tax_line_unsupported');
      const [taxType = 'NONE'] = taxTypes;
      if (part.taxMinor > 0 && taxType === 'NONE') refuse('xero_tax_mapping_missing');

      const options = mergeTrackingOptions(normalizeTrackingOptions(service.metadata?.tracking)) ?? [];
      if (options.some(({ name, option }) => !tracking.some(category =>
        category.name === name && category.options.some(item => item.name === option)))) {
        refuse('xero_tracking_unavailable');
      }

      const amount = major(inclusive ? part.grossMinor : part.discountedBaseMinor, currency);
      lines.push({
        Description: charge.description, Quantity: 1, UnitAmount: amount, LineAmount: amount,
        ...(itemCode ? { ItemCode: itemCode } : {}), ...(accountCode ? { AccountCode: accountCode } : {}),
        TaxType: taxType, TaxAmount: major(part.taxMinor, currency),
        ...(options.length ? { Tracking: options.map(({ name, option }) => ({ Name: name, Option: option })) } : {}),
      });
    }
    return {
      Type: 'ACCRECCREDIT', Status: 'AUTHORISED', CreditNoteNumber: noteNumber(request),
      Reference: xeroAdjustmentReference(request.reference, invoice?.invoice_number),
      Contact: { ContactID: request.prerequisiteIds.customer }, Date: day(request.source.postedAt),
      CurrencyCode: currency,
      LineAmountTypes: lines.every(line => line.TaxType === 'NONE') ? 'NoTax' : inclusive ? 'Inclusive' : 'Exclusive',
      LineItems: lines,
    };
  }

  private async drawDate({ effectId }: AdjustmentAccountingStepRequest) {
    const effect = await (await this.db()).table('algapay_adjustment_effects')
      .where({ effect_id: effectId }).first('posted_at');
    return day(effect?.posted_at);
  }

  private async assertWritable(request: AdjustmentAccountingStepRequest) {
    if (isRepayment(request.source)) refuse('xero_repayment_reversal_unsupported');
    // Xero holds two decimals. Say so before any account or mapping reason.
    if (currencyFractionDigits(currencyOf(request)) > 2) refuse('xero_currency_precision_unsupported');
    if (request.step === 'correction') {
      await this.requireScopes('accounting.invoices');
      // An authorised note nobody can refund looks like spendable credit.
      // The posting stores a consumed correction only for the cash portion.
      if (request.source.consumedCorrection) {
        await this.requireScopes('accounting.payments');
        await this.refundAccountId(request);
      }
      await this.creditNotePayload(request);
    } else if (request.step === 'cash_note_refund') {
      await this.requireScopes('accounting.payments');
      await this.refundAccountId(request);
    } else {
      await this.requireScopes('accounting.invoices');
    }
  }

  async writeRefusal(request: AdjustmentAccountingStepRequest) {
    try {
      await this.assertWritable(request);
    } catch (error) {
      return error instanceof Refusal ? error.reason : 'xero_prerequisites_unavailable';
    }
  }

  // --- Writes ---

  async write(request: AdjustmentAccountingStepRequest, evidence?: AdjustmentAccountingCreditApplicationEvidence) {
    await this.assertWritable(request);
    const xero = await this.xero();
    const currency = currencyOf(request);
    if (request.step === 'correction') {
      await xero.createCreditNote(await this.creditNotePayload(request), idempotencyKey(request));
    } else if (request.step === 'cash_note_refund') {
      await xero.createPayment({
        CreditNote: { CreditNoteID: request.prerequisiteIds.cashNote },
        Account: { AccountID: await this.refundAccountId(request) },
        Date: day(request.source.postedAt),
        Amount: major(request.source.confirmedAmountMinor as number, currency),
        Reference: xeroAdjustmentReference(request.reference),
      }, idempotencyKey(request));
    } else if (request.step === 'credit_application') {
      const date = await this.drawDate(request);
      // Xero has no version precondition. Read again immediately before the
      // write; its over-allocation refusal bounds what can change in between.
      const current = await this.inspectCreditApplication(request);
      if (!evidence || !current || !current.compatible || !isDeepStrictEqual(current, evidence)) {
        throw new AppError('XERO_CREDIT_EVIDENCE_CHANGED', 'Xero credit evidence changed before allocation');
      }
      await xero.createCreditNoteAllocation(evidence.creditNoteId, {
        invoiceId: evidence.invoiceId, amount: major(evidence.amountMinor, currency), date,
      }, idempotencyKey(request));
    } else {
      const [, noteId, allocationId] = APPLICATION_ID.exec(request.prerequisiteIds.application ?? '') ?? [];
      if (!allocationId) throw new AppError('XERO_ALLOCATION_UNKNOWN', 'No Xero allocation to restore');
      await xero.deleteCreditNoteAllocation(noteId, allocationId);
    }
  }

  async inspectCreditApplication(
    request: AdjustmentAccountingStepRequest,
  ): Promise<AdjustmentAccountingCreditApplicationEvidence | undefined> {
    const { creditNote, invoice } = request.prerequisiteIds;
    const currency = currencyOf(request);
    const xero = await this.xero();
    const [note, target] = await Promise.all([xero.getCreditNote(creditNote), xero.getInvoiceRecord(invoice)]);
    if (!note || !target || request.amountMinor === undefined) return;
    const available = minorOf(note.RemainingCredit, currency);
    const open = minorOf(target.AmountDue, currency);
    if (available === null || open === null) return;
    const { binding, step, reference, effectId, amountMinor } = request;
    return {
      binding, step, reference, effectId, creditNoteId: creditNote, invoiceId: invoice,
      currency: note.CurrencyCode, amountMinor, availableCreditMinor: available, invoiceOpenMinor: open,
      creditNoteVersion: version(note), invoiceVersion: version(target),
      compatible: noteIsLive(note) && target.Type === 'ACCREC' && target.Status === 'AUTHORISED' &&
        target.CurrencyCode === note.CurrencyCode && target.Contact?.ContactID === note.Contact?.ContactID &&
        parseXeroAdjustmentReference(note.Reference) === binding.sourceEffectId,
    };
  }

  // --- Observation ---

  /** Verify one step against live Xero; undefined when it cannot be proven. */
  private async observeStep(
    step: AdjustmentAccountingStepRequest, saved: AdjustmentAccountingRemoteRecord | undefined,
    steps: readonly AdjustmentAccountingStepRequest[], manualReference: string | undefined,
  ): Promise<{ record: Found; note?: Row } | undefined> {
    const xero = await this.xero();
    const currency = currencyOf(step);
    if (step.step === 'correction') {
      let note: Row | null = null;
      if (saved) note = await xero.getCreditNote(saved.remoteId);
      else if (manualReference) {
        const found = await this.findNote(step);
        note = typeof found === 'string' ? await xero.getCreditNote(manualReference) : found;
      }
      return note && noteMatches(note, step) ? { record: noteRecord(note), note } : undefined;
    }
    if (step.step === 'cash_note_refund') {
      let id = saved?.remoteId;
      if (!id && manualReference) {
        const found = await this.lookupRefund(step);
        id = typeof found === 'string' ? manualReference : found.remoteId;
      }
      const payment = id ? await xero.getPayment(id) : null;
      return payment && paymentMatches(payment, step) ? { record: paymentRecord(payment) } : undefined;
    }
    // An allocation carries no provenance, so a manual one cannot be adopted.
    const restoration = step.step === 'credit_restoration';
    const application = restoration ? step.prerequisiteIds.application : saved?.remoteId;
    const [, noteId, allocationId] = APPLICATION_ID.exec(application ?? '') ?? [];
    if (!saved || !application || !allocationId || noteId !== step.prerequisiteIds.creditNote) return;
    const note = await xero.getCreditNote(noteId);
    if (!note || !noteIsLive(note)) return;
    const allocation = liveAllocations(note).find(item => item.AllocationID === allocationId);
    if (restoration) {
      return allocation ? undefined : { record: restorationRecord(application, allocationId) };
    }
    if (steps.some(other => other.step === 'credit_restoration' && other.effectId === step.effectId)) {
      return allocation ? undefined
        : { record: { remoteId: application, entityType: 'Payment', version: `deleted:${allocationId}` } };
    }
    return allocation && step.amountMinor !== undefined &&
      allocationMatches(allocation, step.prerequisiteIds.invoice, step.amountMinor, currency)
      ? { record: allocationRecord(note, allocation, step.amountMinor) } : undefined;
  }

  /** What earlier repayments of the same payment already returned to the client. */
  private async repaidBefore(effectId: string, paymentId: string): Promise<number | undefined> {
    const db = await this.db();
    const effect = await db.table('algapay_adjustment_effects').where({ effect_id: effectId }).first('posted_at');
    if (!effect) return;
    const query = db.table('algapay_adjustment_effects as effect')
      .where({ 'effect.effect_kind': 'cash_reversal' }).whereNot('effect.effect_id', effectId)
      .where('effect.posted_at', '<=', effect.posted_at);
    db.tenantJoin(query, 'algapay_adjustments as adjustment', 'adjustment.adjustment_id', 'effect.adjustment_id');
    const rows = await query.where({ 'adjustment.mode': 'repayment', 'adjustment.source_payment_id': paymentId })
      .select('effect.amount_minor');
    return rows.reduce((sum, row) => sum + Number(row.amount_minor), 0);
  }

  /**
   * Proof of a correction a person made in Xero. The original payment must be
   * removed. What the client did not get back must be recorded again, as one
   * payment into the same account whose Reference names this repayment. When
   * nothing is left to record, the proof is the removed payment itself, named
   * `<PaymentID>:removed` so that it is not mistaken for a live record.
   */
  private async observeRepayment(
    { binding, source, records, steps, sourceIds, manualReference }:
    Parameters<AdjustmentAccountingProvider['observe']>[0],
  ) {
    const [step] = steps;
    const saved = records.find(record => record.step === step.step && record.reference === step.reference);
    const reference = saved?.remoteId ?? manualReference;
    const localPayment = (source.source as { paymentId?: string } | undefined)?.paymentId;
    if (steps.length !== 1 || step.step !== 'correction' || !reference || !localPayment) return;
    const xero = await this.xero();
    const currency = currencyOf({ source });

    const original = await xero.getInvoiceRecord(sourceIds.invoice);
    const removed = await xero.getPayment(sourceIds.payment);
    if (!original || original.Type !== 'ACCREC' || !['AUTHORISED', 'PAID'].includes(original.Status) ||
      original.Contact?.ContactID !== sourceIds.customer || original.CurrencyCode !== currency ||
      !removed || removed.Status !== 'DELETED' || removed.Invoice?.InvoiceID !== sourceIds.invoice) return;

    const removedId = `${sourceIds.payment}${REMOVED}`;
    let record: Found;
    let retained: number | null = 0;
    if (reference === removedId) {
      record = { remoteId: removedId, entityType: 'Payment', version: `deleted:${sourceIds.payment}` };
    } else {
      const replacement = await xero.getPayment(reference);
      if (!replacement || replacement.Status !== 'AUTHORISED' ||
        replacement.Invoice?.InvoiceID !== sourceIds.invoice ||
        parseXeroAdjustmentReference(replacement.Reference) !== step.reference ||
        !removed.Account?.AccountID || replacement.Account?.AccountID !== removed.Account.AccountID) return;
      record = paymentRecord(replacement);
      retained = minorOf(replacement.Amount, currency);
    }

    const local = await (await this.db()).table('invoices')
      .where({ invoice_id: (source.source as { invoiceId: string }).invoiceId }).first('tax');
    const repaid = await this.repaidBefore(step.effectId, localPayment);
    const values = {
      sourceInvoiceMinor: minorOf(original.Total, currency),
      sourcePaymentMinor: minorOf(removed.Amount, currency),
      invoiceTaxMinor: minorOf(original.TotalTax, currency),
      dueMinor: minorOf(original.AmountDue, currency),
    };
    if (Object.values(values).includes(null) || retained === null || repaid === undefined || !local) return;
    const effectMinor = values.sourcePaymentMinor! - repaid - retained;
    const taxReductionMinor = Number(local.tax) - values.invoiceTaxMinor!;
    return {
      binding, sourceIds,
      records: [{ binding, step: step.step, reference: step.reference, effectId: step.effectId, ...record }],
      economics: {
        currency: original.CurrencyCode,
        sourceInvoiceMinor: values.sourceInvoiceMinor!, sourcePaymentMinor: values.sourcePaymentMinor!,
        effectMinor, cashMovementMinor: 0 - effectMinor,
        // The sale is unchanged only if its total (above) and tax are. A credit
        // note would show as a smaller amount due.
        taxReductionMinor, revenueReductionMinor: 0, remainingCreditMinor: 0,
        openReceivablesMinor: { [sourceIds.invoice]: values.dueMinor! },
      },
    };
  }

  async observe(params: Parameters<AdjustmentAccountingProvider['observe']>[0]) {
    if (isRepayment(params.source)) return this.observeRepayment(params);
    const { binding, source, records, steps, sourceIds, invoiceIds, manualReference } = params;
    const xero = await this.xero();
    const currency = currencyOf({ source });
    const observed: AdjustmentAccountingRemoteRecord[] = [];
    let note: Row | undefined;
    for (const step of steps) {
      const saved = records.find(record => record.step === step.step && record.reference === step.reference);
      const proof = await this.observeStep(step, saved, steps, manualReference);
      if (!proof) return;
      note = proof.note ?? note;
      observed.push({ binding, step: step.step, reference: step.reference, effectId: step.effectId, ...proof.record });
    }
    if (!note) return;

    const original = await xero.getInvoiceRecord(sourceIds.invoice);
    const payment = await this.originalPayment(sourceIds.payment, binding.organisationId);
    if (!original || ['VOIDED', 'DELETED'].includes(original.Status) ||
      original.Contact?.ContactID !== sourceIds.customer || original.CurrencyCode !== currency ||
      !payment || payment.Invoice?.InvoiceID !== sourceIds.invoice) return;

    const openReceivablesMinor: Record<string, number> = {};
    for (const invoiceId of invoiceIds) {
      const invoice = invoiceId === sourceIds.invoice ? original : await xero.getInvoiceRecord(invoiceId);
      const due = invoice && invoice.CurrencyCode === currency ? minorOf(invoice.AmountDue, currency) : null;
      if (due === null) return;
      openReceivablesMinor[invoiceId] = due;
    }
    const paid = livePayments(note).map(item => minorOf(item.Amount, currency));
    const values = {
      sourceInvoiceMinor: minorOf(original.Total, currency),
      sourcePaymentMinor: minorOf(payment.Amount, currency),
      effectMinor: minorOf(note.Total, currency),
      taxReductionMinor: minorOf(note.TotalTax, currency),
      remainingCreditMinor: minorOf(note.RemainingCredit, currency),
    };
    if (Object.values(values).includes(null) || paid.includes(null)) return;
    const economics = values as Record<keyof typeof values, number>;
    return {
      binding, records: observed, sourceIds,
      economics: {
        currency: note.CurrencyCode, ...economics,
        cashMovementMinor: 0 - (paid as number[]).reduce((sum, value) => sum + value, 0),
        revenueReductionMinor: economics.effectMinor - economics.taxReductionMinor,
        openReceivablesMinor,
      },
    };
  }
}

function restorationRecord(application: string, allocationId: string): Found {
  // A distinct remote identity: the application keeps the allocation's own.
  return { remoteId: `${application}${RESTORED}`, entityType: 'Payment', version: `deleted:${allocationId}` };
}

function day(value: unknown): string {
  const date = new Date(value as string);
  if (value == null || Number.isNaN(date.getTime())) refuse('xero_adjustment_date_unavailable');
  return date.toISOString().slice(0, 10);
}

/** Xero dates arrive as `/Date(ms+0000)/` or ISO text. */
function xeroDay(value: unknown): string | undefined {
  const wrapped = /^\/Date\((-?\d+)/.exec(text(value));
  const date = new Date(wrapped ? Number(wrapped[1]) : text(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

export async function createXeroAdjustmentProvider(
  tenantId: string, targetRealm: string,
): Promise<AdjustmentAccountingProvider | undefined> {
  const connections = await getStoredXeroConnections(tenantId);
  return connections[targetRealm] ? new XeroAdjustmentProvider(tenantId, targetRealm) : undefined;
}
