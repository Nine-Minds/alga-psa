/**
 * In-memory QuickBooks Online simulator for sync-engine tests.
 *
 * Implements the subset of QBO behavior our integration actually depends on,
 * at the QboClientService seam, so tests can exercise real sequences (export →
 * edit → CDC poll → apply) against stateful QBO semantics instead of canned
 * one-shot mocks. Wire it in with:
 *
 *   vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
 *     QboClientService: { create: async () => sim.client },
 *     getDefaultQboRealmId: async () => 'realm-sim'
 *   }));
 *
 * Modeled semantics (each is something a test has caught or could catch):
 * - Ids and SyncTokens: tokens start at "0" and increment on every update;
 *   updates with a stale token are rejected (QBO error 5010).
 * - Customer DisplayName uniqueness across ACTIVE AND INACTIVE customers
 *   (QBO error 6240) — while name queries return active customers only,
 *   mirroring QBO's default query filter. This asymmetry is exactly what makes
 *   auto-provisioning against a 26-year-old company file dangerous.
 * - Invoice/CreditMemo totals are computed by "QBO" from the lines — the
 *   caller's header TotalAmt is ignored, like QBO itself does. An optional
 *   taxAdjustmentCents models Automated Sales Tax changing the total at
 *   create time. DiscountLineDetail lines carry a positive Amount that QBO
 *   subtracts (Intuit's Invoice reference sample), and tax is computed before
 *   the discount unless the invoice sets ApplyTaxAfterDiscount=true, matching
 *   the flag's documented default (false). With the flag on, DiscountLineDetail
 *   magnitudes reduce the taxable lines proportionally before tax. A negative
 *   SalesItemLineDetail line is simply a negative taxable line and nets
 *   against positive ones when its TaxCodeRef is taxable.
 * - Automated Sales Tax: with the automatedSalesTax option, invoices get a
 *   TxnTaxDetail computed from per-line TaxCodeRefs against seeded TaxCode and
 *   TaxRate entities. NON exempts a line; TAX and an *absent* code are both
 *   taxable (Intuit's 2018 change), which is the trap an exporter that omits
 *   the code for non-taxable lines falls into.
 * - Payments carry Line[].LinkedTxn allocations and reduce Invoice/CreditMemo
 *   balances; a zero-dollar payment linking CreditMemo → Invoice is the
 *   canonical credit application.
 * - autoApplyCredits models QBO's SalesFormsPrefs.AutoApplyCredit: when on,
 *   creating an invoice immediately consumes any open customer credit via an
 *   auto-created Payment (the race our credit applier must survive).
 * - JournalEntry debits and credits must balance, every account must exist,
 *   and a receivable line must name a customer. A Payment can link one, up to
 *   its receivable debit and only for that customer; deleting the entry leaves
 *   that part of the payment unapplied. JournalEntry is queried by TxnDate and
 *   is not part of the change feed the integration requests.
 * - Updating a Payment's lines moves the linked balances, atomically.
 * - The books' closing date (`bookCloseDate`) refuses any transaction write
 *   dated on or before it (QBO error 6210).
 * - Change Data Capture: every mutation is journaled with a deterministic
 *   logical clock; fetchChanges(since) replays entity state like QBO CDC.
 */

import { fromMinorUnits, toMinorUnits } from '@alga-psa/core';

export interface QboSimEntity {
  Id: string;
  SyncToken: string;
  [key: string]: any;
}

export interface QboSimulatorOptions {
  /** Model QBO's "Automatically apply credits" company preference. */
  autoApplyCredits?: boolean;
  /** Cents "QBO" adds to each created invoice total (models AST recalculating tax). */
  taxAdjustmentCents?: number;
  /**
   * Turns on Automated Sales Tax behavior: created invoices get a TxnTaxDetail
   * computed from each line's TaxCodeRef against the seeded TaxCode/TaxRate
   * entities, exactly as Intuit does for a US AST company file.
   *
   * `defaultTaxCodeId` is the code AST picks for a line marked with the TAX
   * pseudo code — the simulator's stand-in for Intuit resolving a jurisdiction
   * from the transaction's addresses. Lines marked NON are not taxed.
   */
  automatedSalesTax?: { defaultTaxCodeId: string };
  /** Realm id reported in change sets. */
  realmId?: string;
  /** Company display name served for CompanyInfo reads. */
  companyName?: string;
  /** Wire emulators use the host clock; pure tests retain the logical clock. */
  now?: () => Date;
  /** Company file home currency; transactions without a CurrencyRef are booked in it. */
  homeCurrency?: string;
  /** The books' closing date (YYYY-MM-DD), QBO's AccountingInfoPrefs.BookCloseDate. */
  bookCloseDate?: string;
}

interface ChangeJournalEntry {
  entityType: string;
  externalId: string;
  deleted: boolean;
  at: string;
}

export class QboSimError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'QboSimError';
  }
}

const SUPPORTED_ENTITIES = [
  'Customer',
  'Invoice',
  'CreditMemo',
  'Payment',
  'RefundReceipt',
  'JournalEntry',
  'Item',
  'TaxCode',
  'TaxRate',
  'Account',
  'Class',
  'Department',
  'Term'
] as const;
type SimEntityType = (typeof SUPPORTED_ENTITIES)[number];

const DEFAULT_HOME_CURRENCY = 'USD';

function toCents(amount: unknown, currency: string): number {
  const value = Number(amount);
  return Number.isFinite(value) ? toMinorUnits(value, 'en-US', currency) : 0;
}

function toAmount(cents: number, currency: string): number {
  return fromMinorUnits(Math.round(cents), 'en-US', currency);
}

export class QboSimulator {
  private readonly stores: Record<SimEntityType, Map<string, QboSimEntity>> = {
    Customer: new Map(),
    Invoice: new Map(),
    CreditMemo: new Map(),
    Payment: new Map(),
    RefundReceipt: new Map(),
    JournalEntry: new Map(),
    Item: new Map(),
    TaxCode: new Map(),
    TaxRate: new Map(),
    Account: new Map(),
    Class: new Map(),
    Department: new Map(),
    Term: new Map()
  };

  private journal: ChangeJournalEntry[] = [];
  private nextId = 1;
  /** Deterministic logical clock: every mutation advances one second. */
  private clockMs = Date.parse('2026-01-01T00:00:00.000Z');

  readonly options: QboSimulatorOptions;

  /** Drop-in facade matching QboClientService's public surface. */
  readonly client: {
    create: <T = any>(entityType: string, data: any, requestId?: string) => Promise<T>;
    read: <T = any>(entityType: string, id: string) => Promise<T | null>;
    update: <T = any>(entityType: string, data: { Id: string; SyncToken: string; [key: string]: any }) => Promise<T>;
    query: <T = any>(selectQuery: string) => Promise<T[]>;
    fetchChanges: (since: string) => Promise<{
      changes: Array<{ entityType: string; externalId: string; syncToken?: string; deleted: boolean; payload: any }>;
      truncated: boolean;
      fetchedAt: string;
    }>;
    getPreferences: <T = any>() => Promise<T>;
    findCustomerByDisplayName: (displayName: string) => Promise<{ externalId: string; name: string; syncToken: string } | null>;
    createOrUpdateCustomer: (payload: { name: string; primaryEmail?: string | null }) => Promise<{ externalId: string; name: string }>;
    voidInvoice: (id: string, syncToken: string) => Promise<any>;
    deleteCreditMemo: (id: string, syncToken: string) => Promise<any>;
    voidPayment: (id: string, syncToken: string) => Promise<any>;
    deleteJournalEntry: (id: string, syncToken: string) => Promise<any>;
  };

  /** Intuit replays the original response for a repeated requestid. */
  private readonly requests = new Map<string, QboSimEntity>();

  constructor(options: QboSimulatorOptions = {}) {
    this.options = { realmId: 'realm-sim', companyName: 'Alga Emulated Co', ...options };

    this.client = {
      create: async (entityType, data, requestId) => {
        if (!requestId) return this.createEntity(entityType, data) as any;
        if (requestId.length > 50) throw new QboSimError('2050', 'requestid exceeds 50 characters');
        const previous = this.requests.get(requestId);
        if (previous) return structuredClone(previous) as any;
        const created = this.createEntity(entityType, data);
        this.requests.set(requestId, structuredClone(created));
        return created as any;
      },
      // Intuit answers a deleted record with fault 610, which QboClientService.read reports as null.
      read: async (entityType, id) => {
        const entity = this.getStore(entityType).get(id);
        return (entity && !entity.deleted ? entity : null) as any;
      },
      update: async (entityType, data) => this.updateEntity(entityType, data) as any,
      query: async (selectQuery) => this.runQuery(selectQuery) as any,
      fetchChanges: async (since) => this.fetchChanges(since),
      getPreferences: async () =>
        ({
          SalesFormsPrefs: {
            AutoApplyCredit: Boolean(this.options.autoApplyCredits),
            CustomTxnNumbers: true
          },
          CurrencyPrefs: {
            HomeCurrency: { value: this.options.homeCurrency ?? DEFAULT_HOME_CURRENCY }
          },
          AccountingInfoPrefs: this.options.bookCloseDate ? { BookCloseDate: this.options.bookCloseDate } : {}
        }) as any,
      findCustomerByDisplayName: async (displayName) => {
        const found = this.findActiveCustomerByName(displayName);
        return found ? { externalId: found.Id, name: found.DisplayName, syncToken: found.SyncToken } : null;
      },
      createOrUpdateCustomer: async (payload) => {
        const existing = this.findActiveCustomerByName(payload.name);
        if (existing) {
          return { externalId: existing.Id, name: existing.DisplayName };
        }
        const created = this.createEntity('Customer', {
          DisplayName: payload.name,
          PrimaryEmailAddr: payload.primaryEmail ? { Address: payload.primaryEmail } : undefined
        });
        return { externalId: created.Id, name: created.DisplayName };
      },
      voidInvoice: async (id, syncToken) => this.voidInvoice(id, syncToken),
      deleteCreditMemo: async (id, syncToken) => this.deleteEntity('CreditMemo', id, syncToken),
      voidPayment: async (id, syncToken) => this.voidPayment(id, syncToken),
      deleteJournalEntry: async (id, syncToken) => this.deleteEntity('JournalEntry', id, syncToken)
    };
  }

  // ── Time & journal ────────────────────────────────────────────────────────

  /** Current simulator time; use as the `since` cursor between test phases. */
  now(): string {
    return (this.options.now?.() ?? new Date(this.clockMs)).toISOString();
  }

  private tick(): string {
    if (!this.options.now) this.clockMs += 1000;
    return this.now();
  }

  private journalChange(entityType: string, externalId: string, deleted = false): void {
    this.journal.push({ entityType, externalId, deleted, at: this.tick() });
  }

  // ── Entity CRUD with QBO semantics ────────────────────────────────────────

  private getStore(entityType: string): Map<string, QboSimEntity> {
    const store = this.stores[entityType as SimEntityType];
    if (!store) {
      throw new QboSimError('SIM_UNSUPPORTED', `QboSimulator does not model entity type ${entityType}`);
    }
    return store;
  }

  private allocateId(entityType: SimEntityType): string {
    return `${entityType.toLowerCase()}-${this.nextId++}`;
  }

  private assertFreshToken(entity: QboSimEntity, syncToken: string): void {
    if (entity.SyncToken !== String(syncToken)) {
      throw new QboSimError(
        '5010',
        `Stale Object Error: You and ${entity.Id} were working on this at the same time — supplied SyncToken ${syncToken}, current ${entity.SyncToken}`
      );
    }
  }

  private createEntity(entityType: string, data: any): QboSimEntity {
    const type = entityType as SimEntityType;
    switch (type) {
      case 'Customer':
        return this.createCustomer(data);
      case 'Invoice':
        return this.createTransactionDocument('Invoice', data);
      case 'CreditMemo':
        return this.createTransactionDocument('CreditMemo', data);
      case 'RefundReceipt':
        // A refund needs the account the money left from.
        if (!data.DepositToAccountRef?.value) {
          throw new QboSimError('2020', 'Required parameter DepositToAccountRef is missing');
        }
        return this.createTransactionDocument('RefundReceipt', data);
      case 'Payment':
        return this.createPayment(data);
      case 'JournalEntry':
        return this.createJournalEntry(data);
      default:
        throw new QboSimError('SIM_UNSUPPORTED', `QboSimulator cannot create entity type ${entityType}`);
    }
  }

  private createCustomer(data: any): QboSimEntity {
    const displayName = String(data.DisplayName ?? '').trim();
    if (!displayName) {
      throw new QboSimError('2020', 'Required parameter DisplayName is missing');
    }
    // QBO enforces name uniqueness across active AND inactive customers.
    for (const customer of this.stores.Customer.values()) {
      if (customer.DisplayName === displayName) {
        throw new QboSimError(
          '6240',
          `Duplicate Name Exists Error: The name supplied (${displayName}) already exists`
        );
      }
    }
    const entity: QboSimEntity = {
      Id: this.allocateId('Customer'),
      SyncToken: '0',
      DisplayName: displayName,
      Active: data.Active !== false,
      ...(data.PrimaryEmailAddr ? { PrimaryEmailAddr: data.PrimaryEmailAddr } : {})
    };
    this.stores.Customer.set(entity.Id, entity);
    this.journalChange('Customer', entity.Id);
    return entity;
  }

  /** The currency a transaction is booked in: its CurrencyRef, else the company home currency. */
  private currencyOf(entity: Record<string, any> | undefined): string {
    const value = entity?.CurrencyRef?.value;
    return typeof value === 'string' && value.length > 0 ? value : this.options.homeCurrency ?? DEFAULT_HOME_CURRENCY;
  }

  private sumSalesLines(lines: any[], currency: string): number {
    return (Array.isArray(lines) ? lines : [])
      .filter((line) => line?.DetailType !== 'SubTotalLineDetail')
      // QBO discount lines carry a positive magnitude that reduces the total.
      .reduce(
        (sum, line) =>
          line?.DetailType === 'DiscountLineDetail'
            ? sum - Math.abs(toCents(line?.Amount, currency))
            : sum + toCents(line?.Amount, currency),
        0
      );
  }

  /**
   * Computes the tax an Automated Sales Tax company would apply, from the
   * per-line TaxCodeRefs the exporter sent.
   *
   * Mirrors Intuit's stated behavior: a line marked NON is exempt, a line
   * marked TAX is taxed at whatever jurisdiction AST resolves, and any other
   * code is used as sent. A line with no TaxCodeRef at all is taxable — since
   * Intuit's 2018 change an absent code means "taxable", not "exempt", which is
   * the trap this simulator exists to catch.
   */
  private computeAutomatedSalesTax(lines: any[], currency: string, applyTaxAfterDiscount = false): { totalCents: number; detail: any } | null {
    const ast = this.options.automatedSalesTax;
    if (!ast) return null;

    const componentCentsByRateId = new Map<string, number>();
    let totalCents = 0;

    // ApplyTaxAfterDiscount: DiscountLineDetail magnitudes come off the
    // positive taxable lines pro rata before the rate is applied.
    const isTaxableSalesLine = (line: any) =>
      line?.DetailType === 'SalesItemLineDetail' && line?.SalesItemLineDetail?.TaxCodeRef?.value !== 'NON';
    const discountCents = applyTaxAfterDiscount
      ? lines
          .filter((line) => line?.DetailType === 'DiscountLineDetail')
          .reduce((sum, line) => sum + Math.abs(toCents(line?.Amount, currency)), 0)
      : 0;
    const positiveTaxableCents = lines
      .filter((line) => isTaxableSalesLine(line) && toCents(line?.Amount, currency) > 0)
      .reduce((sum, line) => sum + toCents(line?.Amount, currency), 0);
    const appliedDiscountCents = Math.min(discountCents, positiveTaxableCents);

    for (const line of lines) {
      if (line?.DetailType !== 'SalesItemLineDetail') continue;
      const requested = line?.SalesItemLineDetail?.TaxCodeRef?.value;
      if (requested === 'NON') continue;

      const codeId = !requested || requested === 'TAX' ? ast.defaultTaxCodeId : String(requested);
      const taxCode = this.stores.TaxCode.get(codeId);
      if (!taxCode) continue;

      let lineCents = toCents(line?.Amount, currency);
      if (appliedDiscountCents > 0 && lineCents > 0) {
        lineCents -= Math.round((lineCents * appliedDiscountCents) / positiveTaxableCents);
      }
      for (const detail of taxCode.SalesTaxRateList?.TaxRateDetail ?? []) {
        const rateId = detail?.TaxRateRef?.value;
        const rate = rateId ? this.stores.TaxRate.get(String(rateId)) : undefined;
        if (!rate) continue;
        // RateValue is a percentage; this /100 is the percent scale, not a minor-unit conversion.
        const componentCents = Math.round((lineCents * Number(rate.RateValue)) / 100);
        componentCentsByRateId.set(
          String(rateId),
          (componentCentsByRateId.get(String(rateId)) ?? 0) + componentCents
        );
        totalCents += componentCents;
      }
    }

    const taxLines = Array.from(componentCentsByRateId.entries()).map(([rateId, cents]) => {
      const rate = this.stores.TaxRate.get(rateId)!;
      return {
        DetailType: 'TaxLineDetail',
        Amount: toAmount(cents, currency),
        TaxLineDetail: { TaxRateRef: { value: rateId, name: rate.Name }, TaxPercent: rate.RateValue },
        TaxRateRef: { value: rateId, name: rate.Name },
        TaxPercent: rate.RateValue
      };
    });

    return {
      totalCents,
      detail: {
        TotalTax: toAmount(totalCents, currency),
        // AST overwrites whatever transaction-level code was sent with its own.
        TxnTaxCodeRef: { value: ast.defaultTaxCodeId },
        TaxLine: taxLines
      }
    };
  }

  /**
   * Intuit rejects a sales line whose Qty × UnitPrice does not round to its
   * Amount (error 6070). Alga stores hours rounded while the amount comes from
   * whole minutes, which is exactly the trap this check exists to catch.
   */
  private assertLineAmountsReconcile(lines: any[], currency: string): void {
    for (const line of lines) {
      if (line?.DetailType !== 'SalesItemLineDetail') continue;
      const detail = line.SalesItemLineDetail ?? {};
      if (detail.Qty == null || detail.UnitPrice == null) continue;
      const qty = Number(detail.Qty);
      const unitPrice = Number(detail.UnitPrice);
      if (!Number.isFinite(qty) || !Number.isFinite(unitPrice)) continue;
      if (toMinorUnits(qty * unitPrice, 'en-US', currency) !== toCents(line.Amount, currency)) {
        throw new QboSimError(
          '6070',
          `Amount calculation incorrect in the request. Amount is not equal to UnitPrice * Qty. Supplied value:${line.Amount}`
        );
      }
    }
  }

  private createTransactionDocument(type: 'Invoice' | 'CreditMemo' | 'RefundReceipt', data: any): QboSimEntity {
    this.assertOpenPeriod(data.TxnDate);
    const lines = Array.isArray(data.Line) ? data.Line : [];
    const currency = this.currencyOf(data);
    this.assertLineAmountsReconcile(lines, currency);
    const astTax = this.computeAutomatedSalesTax(lines, currency, data.ApplyTaxAfterDiscount === true);
    // Without AST, refund and credit documents book the tax total the caller
    // supplies. Invoice totals are left as the existing export tests model them.
    const suppliedTaxCents =
      astTax || type === 'Invoice' ? 0 : toCents(data.TxnTaxDetail?.TotalTax ?? 0, currency);
    // QBO computes the total from lines; the caller's TotalAmt is not trusted.
    const totalCents =
      this.sumSalesLines(lines, currency) +
      (type === 'Invoice' ? (this.options.taxAdjustmentCents ?? 0) : 0) +
      (astTax?.totalCents ?? 0) +
      suppliedTaxCents;
    const entity: QboSimEntity = {
      Id: this.allocateId(type),
      SyncToken: '0',
      ...data,
      Line: lines,
      ...(astTax ? { TxnTaxDetail: astTax.detail } : {}),
      TotalAmt: toAmount(totalCents, currency),
      // A refund receipt is settled when written and holds no open balance.
      Balance: toAmount(type === 'RefundReceipt' ? 0 : totalCents, currency),
      TxnDate: data.TxnDate ?? this.now().slice(0, 10)
    };
    this.getStore(type).set(entity.Id, entity);
    this.journalChange(type, entity.Id);

    if (type === 'Invoice' && this.options.autoApplyCredits) {
      this.autoApplyOpenCredits(entity);
    }
    return entity;
  }

  private assertOpenPeriod(txnDate: string | undefined): void {
    const closed = this.options.bookCloseDate;
    if (closed && String(txnDate ?? this.now()).slice(0, 10) <= closed) {
      throw new QboSimError('6210', `Account Period Closed: the books are closed through ${closed}`);
    }
  }

  private createJournalEntry(data: any): QboSimEntity {
    this.assertOpenPeriod(data.TxnDate);
    const lines: any[] = Array.isArray(data.Line) ? data.Line : [];
    const currency = this.currencyOf(data);
    let balance = 0;
    for (const line of lines) {
      const detail = line?.JournalEntryLineDetail;
      const account = this.stores.Account.get(String(detail?.AccountRef?.value));
      if (!account || account.Active === false) {
        throw new QboSimError('610', `Object Not Found: Account ${detail?.AccountRef?.value}`);
      }
      if (detail.PostingType !== 'Debit' && detail.PostingType !== 'Credit') {
        throw new QboSimError('2020', 'Required parameter PostingType is missing');
      }
      if (account.AccountType === 'Accounts Receivable' &&
        (detail.Entity?.Type !== 'Customer' || !this.stores.Customer.has(String(detail.Entity.EntityRef?.value)))) {
        throw new QboSimError('6000',
          'Business Validation Error: When you use Accounts Receivable, you must choose a customer in the Name field.');
      }
      balance += (detail.PostingType === 'Debit' ? 1 : -1) * toCents(line.Amount, currency);
    }
    if (lines.length < 2 || balance !== 0) {
      throw new QboSimError('6000', 'Business Validation Error: Please balance your debits and credits.');
    }
    const entity: QboSimEntity = {
      Id: this.allocateId('JournalEntry'),
      SyncToken: '0',
      ...data,
      Line: lines,
      TxnDate: data.TxnDate ?? this.now().slice(0, 10)
    };
    this.stores.JournalEntry.set(entity.Id, entity);
    this.journalChange('JournalEntry', entity.Id);
    return entity;
  }

  /** What a customer can still pay against a journal entry: its receivable debit less live links. */
  private journalEntryOpenCents(entry: QboSimEntity, customerId: unknown, excludedPaymentId?: string): number {
    const currency = this.currencyOf(entry);
    let open = 0;
    for (const line of entry.Line ?? []) {
      const detail = line.JournalEntryLineDetail;
      if (detail?.PostingType === 'Debit' && detail.Entity?.EntityRef?.value === customerId &&
        this.stores.Account.get(String(detail.AccountRef?.value))?.AccountType === 'Accounts Receivable') {
        open += toCents(line.Amount, currency);
      }
    }
    for (const payment of this.stores.Payment.values()) {
      if (payment.deleted || payment.Id === excludedPaymentId) continue;
      open -= this.linkedCents(payment.Line, currency).get(`JournalEntry:${entry.Id}`) ?? 0;
    }
    return open;
  }

  private linkedCents(lines: any[] | undefined, currency: string): Map<string, number> {
    const totals = new Map<string, number>();
    for (const line of lines ?? []) {
      for (const txn of line?.LinkedTxn ?? []) {
        const key = `${txn.TxnType}:${txn.TxnId}`;
        totals.set(key, (totals.get(key) ?? 0) + toCents(line.Amount, currency));
      }
    }
    return totals;
  }

  /** Checks every journal entry link before anything moves. */
  private assertJournalLinks(lines: any[], currency: string, customerId: unknown, paymentId?: string): void {
    for (const [key, cents] of this.linkedCents(lines, currency)) {
      const [type, id] = key.split(/:(.*)/);
      if (type !== 'JournalEntry') continue;
      const entry = this.stores.JournalEntry.get(id);
      if (!entry || entry.deleted) throw new QboSimError('610', `Object Not Found: JournalEntry ${id}`);
      if (cents > this.journalEntryOpenCents(entry, customerId, paymentId)) {
        throw new QboSimError('6540', `JournalEntry ${id} has no open receivable of that size for this customer`);
      }
    }
  }

  private createPayment(data: any): QboSimEntity {
    this.assertOpenPeriod(data.TxnDate);
    const lines = Array.isArray(data.Line) ? data.Line : [];
    const currency = this.currencyOf(data);
    this.assertJournalLinks(lines, currency, data.CustomerRef?.value);
    for (const line of lines) {
      const linked = Array.isArray(line?.LinkedTxn) ? line.LinkedTxn : [];
      for (const txn of linked) {
        this.applyPaymentAllocation(String(txn?.TxnType), String(txn?.TxnId), toCents(line?.Amount, currency));
      }
    }
    const entity: QboSimEntity = {
      Id: this.allocateId('Payment'),
      SyncToken: '0',
      ...data,
      Line: lines,
      TotalAmt: Number(data.TotalAmt ?? 0),
      TxnDate: data.TxnDate ?? this.now().slice(0, 10)
    };
    this.stores.Payment.set(entity.Id, entity);
    this.journalChange('Payment', entity.Id);
    return entity;
  }

  private applyPaymentAllocation(txnType: string, txnId: string, amountCents: number): void {
    if (txnType !== 'Invoice' && txnType !== 'CreditMemo') {
      return;
    }
    const target = this.getStore(txnType).get(txnId);
    if (!target) {
      throw new QboSimError('610', `Object Not Found: ${txnType} ${txnId}`);
    }
    const currency = this.currencyOf(target);
    const remaining = toCents(target.Balance, currency) - amountCents;
    if (remaining < 0) {
      throw new QboSimError(
        '6210',
        `Amount received (${toAmount(amountCents, currency)}) exceeds open balance on ${txnType} ${txnId}`
      );
    }
    // Releasing an allocation cannot reopen a voided invoice: it has no total left to owe.
    const voidedInvoice = txnType === 'Invoice' && /\bVoided\b/.test(target.PrivateNote ?? '') && Number(target.TotalAmt) === 0;
    target.Balance = toAmount(voidedInvoice ? 0 : remaining, currency);
    // Balance movement bumps the token and journals a change, like real QBO.
    target.SyncToken = String(Number(target.SyncToken) + 1);
    this.journalChange(txnType, target.Id);
  }

  /** QBO's AutoApplyCredit: consume open customer credit against a new invoice. */
  private autoApplyOpenCredits(invoice: QboSimEntity): void {
    const customerId = invoice.CustomerRef?.value;
    if (!customerId) {
      return;
    }
    for (const cm of this.stores.CreditMemo.values()) {
      if (cm.deleted || cm.CustomerRef?.value !== customerId) {
        continue;
      }
      const currency = this.currencyOf(invoice);
      if (this.currencyOf(cm) !== currency) {
        continue;
      }
      const cmBalance = toCents(cm.Balance, currency);
      const invoiceBalance = toCents(invoice.Balance, currency);
      if (cmBalance <= 0 || invoiceBalance <= 0) {
        continue;
      }
      const applied = Math.min(cmBalance, invoiceBalance);
      this.createPayment({
        CustomerRef: { value: customerId },
        ...(invoice.CurrencyRef ? { CurrencyRef: invoice.CurrencyRef } : {}),
        TotalAmt: 0,
        PrivateNote: 'Automatically applied credit',
        Line: [
          { Amount: toAmount(applied, currency), LinkedTxn: [{ TxnType: 'Invoice', TxnId: invoice.Id }] },
          { Amount: toAmount(applied, currency), LinkedTxn: [{ TxnType: 'CreditMemo', TxnId: cm.Id }] }
        ]
      });
    }
  }

  private updateEntity(entityType: string, data: { Id: string; SyncToken: string; [key: string]: any }): QboSimEntity {
    const store = this.getStore(entityType);
    const entity = store.get(String(data.Id));
    if (!entity || entity.deleted) {
      throw new QboSimError('610', `Object Not Found: ${entityType} ${data.Id}`);
    }
    this.assertFreshToken(entity, data.SyncToken);

    const { Id: _id, SyncToken: _token, ...sparse } = data;
    if (['Invoice', 'CreditMemo', 'RefundReceipt', 'Payment', 'JournalEntry'].includes(entityType)) {
      this.assertOpenPeriod(entity.TxnDate);
      this.assertOpenPeriod(sparse.TxnDate ?? entity.TxnDate);
    }
    if (entityType === 'Payment' && sparse.Line) this.moveAllocations(entity, { ...entity, ...sparse });
    Object.assign(entity, sparse);
    if (sparse.Line && (entityType === 'Invoice' || entityType === 'CreditMemo')) {
      const currency = this.currencyOf(entity);
      const totalCents = this.sumSalesLines(sparse.Line, currency);
      entity.TotalAmt = toAmount(totalCents, currency);
      // Sparse updates reset the open balance like QBO recalculating the doc.
      entity.Balance = toAmount(totalCents, currency);
    }
    entity.SyncToken = String(Number(entity.SyncToken) + 1);
    this.journalChange(entityType, entity.Id);
    return entity;
  }

  /** Apply the difference between a payment's old and new lines to the linked balances. */
  private moveAllocations(before: Record<string, any>, after: Record<string, any>): void {
    const currency = this.currencyOf(after);
    const previous = this.linkedCents(before.Line, currency);
    const next = this.linkedCents(after.Line, currency);
    const total = toCents(after.TotalAmt, currency);
    const cashLinked = [...next].filter(([key]) => !key.startsWith('CreditMemo:'))
      .reduce((sum, [, cents]) => sum + cents, 0);
    if (total > 0 && cashLinked > total) {
      throw new QboSimError('6070', 'Amounts applied exceed the amount received');
    }
    this.assertJournalLinks(after.Line, currency, after.CustomerRef?.value, String(before.Id));
    const moves = [...new Set([...previous.keys(), ...next.keys()])].flatMap((key) => {
      const [type, id] = key.split(/:(.*)/);
      const delta = (next.get(key) ?? 0) - (previous.get(key) ?? 0);
      return delta && (type === 'Invoice' || type === 'CreditMemo') ? [{ type, id, delta }] : [];
    });
    for (const { type, id, delta } of moves) {
      const target = this.getStore(type).get(id);
      if (!target) throw new QboSimError('610', `Object Not Found: ${type} ${id}`);
      if (delta > toCents(target.Balance, this.currencyOf(target))) {
        throw new QboSimError('6210', `Amount received exceeds open balance on ${type} ${id}`);
      }
    }
    for (const { type, id, delta } of moves) this.applyPaymentAllocation(type, id, delta);
  }

  private voidInvoice(id: string, syncToken: string): QboSimEntity {
    const entity = this.stores.Invoice.get(id);
    if (!entity || entity.deleted) {
      throw new QboSimError('610', `Object Not Found: Invoice ${id}`);
    }
    this.assertFreshToken(entity, syncToken);
    this.assertOpenPeriod(entity.TxnDate);
    // QBO voids keep the document with zeroed amounts and a "Voided" note.
    entity.TotalAmt = 0;
    entity.Balance = 0;
    entity.PrivateNote = entity.PrivateNote ? `${entity.PrivateNote} Voided` : 'Voided';
    entity.SyncToken = String(Number(entity.SyncToken) + 1);
    this.journalChange('Invoice', entity.Id);
    return entity;
  }

  /** QBO keeps a voided payment: amounts zeroed, allocations released, note prefixed. */
  private voidPayment(id: string, syncToken: string): QboSimEntity {
    const entity = this.stores.Payment.get(id);
    if (!entity || entity.deleted) {
      throw new QboSimError('610', `Object Not Found: Payment ${id}`);
    }
    this.assertFreshToken(entity, syncToken);
    this.assertOpenPeriod(entity.TxnDate);
    for (const line of entity.Line ?? []) {
      for (const txn of line?.LinkedTxn ?? []) {
        this.applyPaymentAllocation(String(txn.TxnType), String(txn.TxnId), -toCents(line.Amount, this.currencyOf(entity)));
      }
    }
    entity.Line = [];
    entity.TotalAmt = 0;
    entity.PrivateNote = entity.PrivateNote ? `Voided - ${entity.PrivateNote}` : 'Voided';
    entity.SyncToken = String(Number(entity.SyncToken) + 1);
    this.journalChange('Payment', entity.Id);
    return entity;
  }

  private deleteEntity(entityType: string, id: string, syncToken: string): { Id: string; status: string } {
    const store = this.getStore(entityType);
    const entity = store.get(id);
    if (!entity || entity.deleted) {
      throw new QboSimError('610', `Object Not Found: ${entityType} ${id}`);
    }
    this.assertFreshToken(entity, syncToken);
    if (entityType === 'JournalEntry' || entityType === 'CreditMemo') this.assertOpenPeriod(entity.TxnDate);
    if (entityType === 'JournalEntry') this.unlinkJournalEntry(id);
    entity.deleted = true;
    this.journalChange(entityType, entity.Id, true);
    return { Id: id, status: 'Deleted' };
  }

  /** Deleting a linked entry leaves that part of each payment unapplied. */
  private unlinkJournalEntry(id: string): void {
    for (const payment of this.stores.Payment.values()) {
      const lines: any[] = payment.Line ?? [];
      const kept = lines.filter((line) => !(line?.LinkedTxn ?? [])
        .some((txn: any) => txn.TxnType === 'JournalEntry' && String(txn.TxnId) === id));
      if (kept.length === lines.length) continue;
      payment.Line = kept;
      payment.SyncToken = String(Number(payment.SyncToken) + 1);
      this.journalChange('Payment', payment.Id);
    }
  }

  // ── Query & CDC ───────────────────────────────────────────────────────────

  private findActiveCustomerByName(displayName: string): QboSimEntity | null {
    for (const customer of this.stores.Customer.values()) {
      if (customer.Active && customer.DisplayName === displayName) {
        return customer;
      }
    }
    return null;
  }

  private runQuery(selectQuery: string): any[] {
    // Support the query shapes the integration issues. Anything else is a
    // loud failure so a new query gets modeled deliberately, not silently.
    const customerByName = selectQuery.match(/FROM\s+Customer\s+WHERE\s+DisplayName\s*=\s*'((?:[^']|'')*)'/i);
    if (customerByName) {
      const name = customerByName[1].replace(/''/g, "'");
      // QBO queries return ACTIVE rows only unless Active is filtered explicitly.
      const found = this.findActiveCustomerByName(name);
      return found ? [{ ...found }] : [];
    }
    // Item paged fetch (products & services import): Type IN (...) with an
    // optional explicit Active IN (true, false) filter and pagination.
    const itemByType = selectQuery.match(
      /FROM\s+Item\s+WHERE\s+Type\s+IN\s+\(([^)]*)\)(\s+AND\s+Active\s+IN\s+\(\s*true\s*,\s*false\s*\))?\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+)/i
    );
    if (itemByType) {
      const types = new Set(
        itemByType[1].split(',').map((t) => t.trim().replace(/^'|'$/g, ''))
      );
      const includeInactive = Boolean(itemByType[2]);
      const startPosition = Number(itemByType[3]);
      const maxResults = Number(itemByType[4]);
      const rows = Array.from(this.stores.Item.values())
        .filter((item) => types.has(String(item.Type)))
        // QBO returns ACTIVE rows only unless Active is filtered explicitly.
        .filter((item) => includeInactive || item.Active !== false);
      return rows.slice(startPosition - 1, startPosition - 1 + maxResults).map((item) => ({ ...item }));
    }
    // Bulk mapping existence check: one Id-only lookup for a list of items.
    const itemById = selectQuery.match(
      /^SELECT\s+Id\s+FROM\s+Item\s+WHERE\s+Id\s+IN\s+\(([^)]*)\)(\s+AND\s+Active\s+IN\s+\(\s*true\s*,\s*false\s*\))?\s+MAXRESULTS\s+(\d+)\s*$/i
    );
    if (itemById) {
      const ids = new Set(itemById[1].split(',').map((id) => id.trim().replace(/^'|'$/g, '')));
      const includeInactive = Boolean(itemById[2]);
      return Array.from(this.stores.Item.values())
        .filter((item) => !item.deleted && ids.has(String(item.Id)))
        // QBO returns ACTIVE rows only unless Active is filtered explicitly.
        .filter((item) => includeInactive || item.Active !== false)
        .slice(0, Number(itemById[3]))
        .map((item) => ({ Id: item.Id }));
    }
    // Tax-code catalog. SELECT * because the nested SalesTaxRateList is the
    // only place the rate components appear.
    const taxCodePage = selectQuery.match(
      /SELECT\s+\*\s+FROM\s+TaxCode\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+)/i
    );
    if (taxCodePage) {
      return this.page(Array.from(this.stores.TaxCode.values()), taxCodePage[1], taxCodePage[2]);
    }

    const taxRatePage = selectQuery.match(
      /SELECT\s+Id,\s*RateValue\s+FROM\s+TaxRate\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+)/i
    );
    if (taxRatePage) {
      const rows = Array.from(this.stores.TaxRate.values()).map((rate) => ({
        Id: rate.Id,
        RateValue: rate.RateValue
      }));
      return this.page(rows, taxRatePage[1], taxRatePage[2]);
    }

    // ── Allowlisted catalog projections (mapping & onboarding screens) ─────
    // These mirror the exact field lists the integration's catalog actions
    // issue; anything wider still fails loud below.

    // Item now pages like the other catalogs (STARTPOSITION/MAXRESULTS);
    // Class/Department/Term still issue the bare form, so the suffix stays optional.
    const namedCatalog = selectQuery.match(
      /^SELECT\s+Id,\s*Name\s+FROM\s+(Class|Department|Term|Item)(?:\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+))?\s*$/i
    );
    if (namedCatalog) {
      const entityType = this.normalizeEntityType(namedCatalog[1]);
      // QBO returns ACTIVE rows only unless Active is filtered explicitly.
      const rows = this.activeRows(entityType).map((row) => ({ Id: row.Id, Name: row.Name }));
      return namedCatalog[2] && namedCatalog[3] ? this.page(rows, namedCatalog[2], namedCatalog[3]) : rows;
    }

    const accountCatalog = selectQuery.match(/^SELECT\s+Id,\s*Name,\s*AccountType\s+FROM\s+Account\s*$/i);
    if (accountCatalog) {
      return this.activeRows('Account').map((row) => ({
        Id: row.Id,
        Name: row.Name,
        AccountType: row.AccountType
      }));
    }

    const companyInfo = selectQuery.match(/^SELECT\s+CompanyName\s+FROM\s+CompanyInfo\s*$/i);
    if (companyInfo) {
      return [{ CompanyName: this.options.companyName }];
    }

    const customerPage = selectQuery.match(
      /^SELECT\s+Id,\s*DisplayName,\s*Active\s+FROM\s+Customer\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+)$/i
    );
    if (customerPage) {
      const rows = this.activeRows('Customer').map((row) => ({
        Id: row.Id,
        DisplayName: row.DisplayName,
        Active: row.Active
      }));
      return this.page(rows, customerPage[1], customerPage[2]);
    }

    const invoicePage = selectQuery.match(
      /^SELECT\s+Id,\s*DocNumber,\s*TotalAmt,\s*SyncToken,\s*CustomerRef(,\s*CurrencyRef)?\s+FROM\s+Invoice(?:\s+WHERE\s+TxnDate\s*>=\s*'([^']*)')?\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+)$/i
    );
    if (invoicePage) {
      const [, currencyProjection, windowStart, startPosition, maxResults] = invoicePage;
      const rows = Array.from(this.stores.Invoice.values())
        .filter((invoice) => !invoice.deleted)
        .filter((invoice) => !windowStart || String(invoice.TxnDate ?? '') >= windowStart)
        .map((invoice) => ({
          Id: invoice.Id,
          DocNumber: invoice.DocNumber,
          TotalAmt: invoice.TotalAmt,
          SyncToken: invoice.SyncToken,
          CustomerRef: invoice.CustomerRef ? { ...invoice.CustomerRef } : invoice.CustomerRef,
          ...(currencyProjection ? {
            CurrencyRef: invoice.CurrencyRef ? { ...invoice.CurrencyRef } : invoice.CurrencyRef
          } : {})
        }));
      return this.page(rows, startPosition, maxResults);
    }

    const journalByDate = selectQuery.match(
      /^SELECT\s+\*\s+FROM\s+JournalEntry\s+WHERE\s+TxnDate\s*>=\s*'([^']*)'\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+)$/i
    );
    if (journalByDate) {
      const rows = Array.from(this.stores.JournalEntry.values())
        .filter((row) => !row.deleted && String(row.TxnDate) >= journalByDate[1]);
      return this.page(rows, journalByDate[2], journalByDate[3]);
    }

    const accountsByType = selectQuery.match(/^SELECT\s+\*\s+FROM\s+Account\s+WHERE\s+AccountType\s*=\s*'([^']*)'$/i);
    if (accountsByType) {
      return this.activeRows('Account').filter((row) => row.AccountType === accountsByType[1]).map((row) => ({ ...row }));
    }

    const byCustomer = selectQuery.match(
      /^SELECT\s+\*\s+FROM\s+(Payment|CreditMemo|RefundReceipt)\s+WHERE\s+CustomerRef\s*=\s*'((?:[^']|'')*)'\s+STARTPOSITION\s+(\d+)\s+MAXRESULTS\s+(\d+)$/i
    );
    if (byCustomer) {
      const customerId = byCustomer[2].replace(/''/g, "'");
      const store = this.getStore(['Payment', 'CreditMemo', 'RefundReceipt']
        .find((type) => type.toLowerCase() === byCustomer[1].toLowerCase())!);
      const rows = Array.from(store.values())
        .filter((row) => !row.deleted)
        .filter((row) => String(row.CustomerRef?.value ?? '') === customerId);
      return this.page(rows, byCustomer[3], byCustomer[4]);
    }

    throw new QboSimError('SIM_UNSUPPORTED', `QboSimulator does not model query: ${selectQuery}`);
  }

  /** Case-normalize a regex-captured entity name to its store key. */
  private normalizeEntityType(raw: string): SimEntityType {
    const normalized = raw[0].toUpperCase() + raw.slice(1).toLowerCase();
    return normalized as SimEntityType;
  }

  private activeRows(entityType: SimEntityType): QboSimEntity[] {
    return Array.from(this.stores[entityType].values()).filter(
      (row) => !row.deleted && row.Active !== false
    );
  }

  private page<T>(rows: T[], startPosition: string, maxResults: string): T[] {
    const start = Number(startPosition) - 1;
    return rows.slice(start, start + Number(maxResults)).map((row) => ({ ...(row as any) }));
  }

  private fetchChanges(since: string) {
    const sinceMs = Date.parse(since);
    // Latest journal entry per entity wins, replayed in change order.
    const latest = new Map<string, ChangeJournalEntry>();
    for (const entry of this.journal) {
      // The integration does not request JournalEntry in change data capture.
      if (entry.entityType !== 'JournalEntry' && Date.parse(entry.at) > sinceMs) {
        latest.set(`${entry.entityType}:${entry.externalId}`, entry);
      }
    }
    const changes = Array.from(latest.values())
      .sort((a, b) => a.at.localeCompare(b.at))
      .map((entry) => {
        const entity = this.getStore(entry.entityType).get(entry.externalId);
        return {
          entityType: entry.entityType,
          externalId: entry.externalId,
          syncToken: entity?.SyncToken,
          deleted: entry.deleted,
          payload: entry.deleted ? {} : { ...entity }
        };
      });
    return { changes, truncated: false, fetchedAt: this.tick() };
  }

  // ── Test seeding helpers ──────────────────────────────────────────────────

  seedCustomer(params: { name: string; active?: boolean }): QboSimEntity {
    const entity = this.createCustomer({ DisplayName: params.name, Active: params.active !== false });
    if (params.active === false) {
      entity.Active = false;
    }
    return entity;
  }

  seedInvoice(params: {
    customerId: string;
    amountCents: number;
    docNumber?: string;
    txnDate?: string;
    currency?: string;
  }): QboSimEntity {
    const currency = params.currency ?? this.currencyOf(undefined);
    return this.createEntity('Invoice', {
      CustomerRef: { value: params.customerId },
      ...(params.currency ? { CurrencyRef: { value: params.currency } } : {}),
      DocNumber: params.docNumber,
      ...(params.txnDate ? { TxnDate: params.txnDate } : {}),
      Line: [
        {
          DetailType: 'SalesItemLineDetail',
          Amount: toAmount(params.amountCents, currency),
          SalesItemLineDetail: { ItemRef: { value: 'item-sim' } }
        }
      ]
    });
  }

  /**
   * Seeds a TaxRate component. `ratePercent` is a percentage, matching QBO's
   * RateValue (8 means 8%, not 800%).
   */
  seedTaxRate(params: { name: string; ratePercent: number; id?: string }): QboSimEntity {
    const at = this.tick();
    const entity: QboSimEntity = {
      Id: params.id ?? this.allocateId('TaxRate'),
      SyncToken: '0',
      Name: params.name,
      RateValue: params.ratePercent,
      Active: true,
      MetaData: { CreateTime: at, LastUpdatedTime: at }
    };
    this.stores.TaxRate.set(entity.Id, entity);
    this.journalChange('TaxRate', entity.Id);
    return entity;
  }

  /**
   * Seeds a TaxCode. Pass `taxRateIds` to build the nested SalesTaxRateList a
   * real tax group carries; omit it for the TAX/NON pseudo codes, which Intuit
   * returns with no rate list and — notably — no Active field at all.
   */
  seedTaxCode(params: {
    name: string;
    id?: string;
    description?: string;
    taxRateIds?: string[];
    /** Pseudo codes (TAX/NON) are returned without Active or SyncToken. */
    pseudo?: boolean;
    active?: boolean;
  }): QboSimEntity {
    const at = this.tick();
    const id = params.id ?? this.allocateId('TaxCode');
    const entity: QboSimEntity = params.pseudo
      ? { Id: id, SyncToken: '0', Name: params.name, Taxable: params.name !== 'NON' }
      : {
          Id: id,
          SyncToken: '0',
          Name: params.name,
          Description: params.description ?? params.name,
          Active: params.active !== false,
          Taxable: true,
          TaxGroup: true,
          SalesTaxRateList: {
            TaxRateDetail: (params.taxRateIds ?? []).map((rateId, order) => ({
              TaxTypeApplicable: 'TaxOnAmount',
              TaxRateRef: { value: rateId, name: this.stores.TaxRate.get(rateId)?.Name },
              TaxOrder: order
            }))
          },
          MetaData: { CreateTime: at, LastUpdatedTime: at }
        };
    if (params.pseudo) {
      // Intuit omits Active on the pseudo codes; keep the shape faithful so a
      // consumer that filters on it is tested honestly.
      delete entity.Active;
    }
    this.stores.TaxCode.set(entity.Id, entity);
    this.journalChange('TaxCode', entity.Id);
    return entity;
  }

  seedItem(params: {
    /** Real QBO ids are numeric strings; pass one when the caller checks that. */
    id?: string;
    name: string;
    type: 'Service' | 'NonInventory' | 'Inventory' | 'Category';
    sku?: string;
    description?: string;
    /** Dollars, like QBO's UnitPrice. */
    unitPrice?: number;
    /** Dollars, like QBO's PurchaseCost. */
    purchaseCost?: number;
    active?: boolean;
    /** QBO SalesTaxCodeRef value (e.g. 'TAX', 'NON', or a TaxCode id). */
    taxCodeId?: string;
    /** "Parent:Child" marks a sub-item; Name stays the leaf. */
    fullyQualifiedName?: string;
  }): QboSimEntity {
    const at = this.tick();
    const entity: QboSimEntity = {
      Id: params.id ?? this.allocateId('Item'),
      SyncToken: '0',
      Name: params.name,
      Type: params.type,
      Active: params.active !== false,
      FullyQualifiedName: params.fullyQualifiedName ?? params.name,
      SubItem: Boolean(params.fullyQualifiedName && params.fullyQualifiedName.includes(':')),
      ...(params.sku !== undefined ? { Sku: params.sku } : {}),
      ...(params.description !== undefined ? { Description: params.description } : {}),
      ...(params.unitPrice !== undefined ? { UnitPrice: params.unitPrice } : {}),
      ...(params.purchaseCost !== undefined ? { PurchaseCost: params.purchaseCost } : {}),
      ...(params.taxCodeId ? { SalesTaxCodeRef: { value: params.taxCodeId } } : {}),
      MetaData: { CreateTime: at, LastUpdatedTime: at }
    };
    this.stores.Item.set(entity.Id, entity);
    this.journalChange('Item', entity.Id);
    return entity;
  }

  seedAccount(params: { name: string; accountType: string; id?: string; active?: boolean }): QboSimEntity {
    return this.seedNamedEntity('Account', {
      name: params.name,
      id: params.id,
      active: params.active,
      extra: { AccountType: params.accountType }
    });
  }

  seedClass(params: { name: string; id?: string; active?: boolean }): QboSimEntity {
    return this.seedNamedEntity('Class', params);
  }

  seedDepartment(params: { name: string; id?: string; active?: boolean }): QboSimEntity {
    return this.seedNamedEntity('Department', params);
  }

  seedTerm(params: { name: string; id?: string; active?: boolean }): QboSimEntity {
    return this.seedNamedEntity('Term', params);
  }

  private seedNamedEntity(
    entityType: SimEntityType,
    params: { name: string; id?: string; active?: boolean; extra?: Record<string, unknown> }
  ): QboSimEntity {
    const at = this.tick();
    const entity: QboSimEntity = {
      Id: params.id ?? this.allocateId(entityType),
      SyncToken: '0',
      Name: params.name,
      Active: params.active !== false,
      ...(params.extra ?? {}),
      MetaData: { CreateTime: at, LastUpdatedTime: at }
    };
    this.stores[entityType].set(entity.Id, entity);
    this.journalChange(entityType, entity.Id);
    return entity;
  }

  seedCreditMemo(params: { customerId: string; amountCents: number; docNumber?: string; currency?: string }): QboSimEntity {
    const currency = params.currency ?? this.currencyOf(undefined);
    return this.createEntity('CreditMemo', {
      CustomerRef: { value: params.customerId },
      ...(params.currency ? { CurrencyRef: { value: params.currency } } : {}),
      DocNumber: params.docNumber,
      Line: [
        {
          DetailType: 'SalesItemLineDetail',
          Amount: toAmount(params.amountCents, currency),
          SalesItemLineDetail: { ItemRef: { value: 'item-sim' } }
        }
      ]
    });
  }

  /** A bookkeeper (or QBO auto-apply) applying credit to an invoice inside QBO. */
  applyCreditInQbo(params: { creditMemoId: string; invoiceId: string; amountCents: number }): QboSimEntity {
    const cm = this.stores.CreditMemo.get(params.creditMemoId);
    const invoice = this.stores.Invoice.get(params.invoiceId);
    if (!cm || !invoice) {
      throw new QboSimError('610', 'Object Not Found: credit application target');
    }
    const currency = this.currencyOf(invoice);
    return this.createPayment({
      CustomerRef: invoice.CustomerRef,
      ...(invoice.CurrencyRef ? { CurrencyRef: invoice.CurrencyRef } : {}),
      TotalAmt: 0,
      Line: [
        { Amount: toAmount(params.amountCents, currency), LinkedTxn: [{ TxnType: 'Invoice', TxnId: params.invoiceId }] },
        { Amount: toAmount(params.amountCents, currency), LinkedTxn: [{ TxnType: 'CreditMemo', TxnId: params.creditMemoId }] }
      ]
    });
  }

  /** A customer payment (check, card) received against an invoice inside QBO. */
  receivePaymentInQbo(params: {
    invoiceId: string;
    amountCents: number;
    referenceNumber?: string;
    txnDate?: string;
  }): QboSimEntity {
    const invoice = this.stores.Invoice.get(params.invoiceId);
    if (!invoice) {
      throw new QboSimError('610', `Object Not Found: Invoice ${params.invoiceId}`);
    }
    const currency = this.currencyOf(invoice);
    return this.createPayment({
      CustomerRef: invoice.CustomerRef,
      ...(invoice.CurrencyRef ? { CurrencyRef: invoice.CurrencyRef } : {}),
      TotalAmt: toAmount(params.amountCents, currency),
      PaymentRefNum: params.referenceNumber,
      TxnDate: params.txnDate,
      Line: [
        { Amount: toAmount(params.amountCents, currency), LinkedTxn: [{ TxnType: 'Invoice', TxnId: params.invoiceId }] }
      ]
    });
  }

  entities(entityType: string): QboSimEntity[] {
    return Array.from(this.getStore(entityType).values());
  }
}
