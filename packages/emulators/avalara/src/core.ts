import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import { calculate, type CalculatedLine, type Jurisdiction, type TaxRules } from './calculate';

export const AVATAX_API_PATH = '/api/v2';
export const AVATAX_DEFAULT_ACCOUNT_ID = '2000000001';
export const AVATAX_DEFAULT_LICENSE_KEY = 'algasim-avalara-key';
export const AVATAX_DEFAULT_COMPANY_CODE = 'DEFAULT';
/** "The maximum number of records per page is 1,000." */
export const AVATAX_MAX_PAGE_SIZE = 1000;

export type Json = Record<string, unknown>;

/** AvaTax's error envelope: `{ error: { code, message, target, details: [...] } }`. */
export class AvataxWireError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly refersTo?: string,
  ) {
    super(message);
    this.name = 'AvataxWireError';
  }

  toEnvelope(): Json {
    return {
      error: {
        code: this.code,
        message: this.message,
        target: this.status >= 500 ? 'Unknown' : 'HttpRequest',
        details: [{
          code: this.code, message: this.message, description: this.message, faultCode: this.status >= 500 ? 'Server' : 'Client',
          helpLink: `https://developer.avalara.com/avatax/errors/${this.code}`, severity: 'Error',
          ...(this.refersTo ? { refersTo: this.refersTo } : {}),
        }],
      },
    };
  }
}

export interface AvataxCompany {
  id: number;
  companyCode: string;
  name: string;
  isActive: boolean;
  isDefault: boolean;
  isTest: boolean;
  defaultCountry: string;
}

export interface AvataxTaxCode {
  id: number;
  taxCode: string;
  taxCodeTypeId: string;
  description: string;
  isActive: boolean;
  isPhysical: boolean;
}

export interface AvataxEntityUseCode {
  code: string;
  name: string;
  description: string;
  validCountries: string[];
}

/** A region the company collects in. Rates are invented; they are not real tax. */
export interface AvataxRate {
  country: string;
  region: string;
  /** Applies to tax dates on or after this day. */
  effectiveDate: string;
  jurisdictions: Jurisdiction[];
  /** Tax codes that are not taxable here. */
  nontaxableTaxCodes: string[];
}

export type AvataxStatus = 'Temporary' | 'Saved' | 'Posted' | 'Committed' | 'Cancelled' | 'Adjusted';

export interface AvataxTransaction {
  id: number;
  code: string;
  companyId: number;
  date: string;
  taxDate: string;
  status: AvataxStatus;
  type: string;
  currencyCode: string;
  customerCode: string;
  entityUseCode: string;
  exemptNo: string;
  purchaseOrderNo: string;
  referenceCode: string;
  description: string;
  taxOverrideType: string;
  taxOverrideAmount: number;
  taxOverrideReason: string;
  totalAmount: number;
  totalExempt: number;
  totalDiscount: number;
  totalTax: number;
  totalTaxable: number;
  totalTaxCalculated: number;
  adjustmentReason: string;
  adjustmentDescription: string;
  locked: boolean;
  version: number;
  modifiedDate: string;
  lines: CalculatedLine[];
  addresses: Json[];
  /** What the caller sent, kept to calculate refunds from. */
  request: Json;
}

export interface AvataxConfig {
  accountId: string;
  licenseKey: string;
  /** Postal codes `addresses/resolve` answers with an error message for. */
  unresolvablePostalCodes: string[];
}

export interface AvataxRequestLog {
  at: string;
  method: string;
  path: string;
  /** The X-Avalara-Client header; null when a caller forgets it. */
  client: string | null;
  body?: unknown;
}

export interface AvataxFault {
  /** `POST /transactions/create`, a trailing-`*` prefix, or `*`. */
  operation: string;
  status: number;
  code: string;
  message: string;
  /** Do the work, then drop the connection, so the caller never learns the outcome. */
  loseResponse: boolean;
  remaining: number;
}

export const DOCUMENT_TYPES = [
  'SalesOrder', 'SalesInvoice', 'PurchaseOrder', 'PurchaseInvoice', 'ReturnOrder', 'ReturnInvoice',
  'InventoryTransferOrder', 'InventoryTransferInvoice', 'ReverseChargeOrder', 'ReverseChargeInvoice',
] as const;
const ADJUSTMENT_REASONS = [
  'NotAdjusted', 'SourcingIssue', 'ReconciledWithGeneralLedger', 'ExemptCertApplied', 'PriceAdjusted',
  'ProductReturned', 'ProductExchanged', 'BadDebt', 'Other', 'Offline',
];
const VOID_REASONS = ['Unspecified', 'PostFailed', 'DocDeleted', 'DocVoided', 'AdjustmentCancelled'];
const ADDRESS_FIELDS = ['line1', 'line2', 'line3', 'city', 'region', 'country', 'postalCode'] as const;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const day = (value: unknown): string | null => {
  const match = /^(\d{4}-\d{2}-\d{2})(T.*)?$/.exec(text(value));
  return match && !Number.isNaN(Date.parse(match[1])) ? match[1] : null;
};

/** Codes in a URL replace the characters a path cannot carry. */
export function decodeCode(value: string): string {
  return value.replace(/_-ava(2f|2b|3f|25|23)-_/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

const jurisdiction = (jurisType: string, jurisCode: string, jurisName: string, rate: number): Jurisdiction =>
  ({ jurisType, jurisCode, jurisName, rate });

export class AvataxEmulatorCore implements EmulatorCore {
  config!: AvataxConfig;
  companies: AvataxCompany[] = [];
  taxCodes: AvataxTaxCode[] = [];
  entityUseCodes: AvataxEntityUseCode[] = [];
  rates: AvataxRate[] = [];
  transactions: AvataxTransaction[] = [];
  readonly requests: AvataxRequestLog[] = [];
  readonly faults: AvataxFault[] = [];
  private nextId = 1;

  constructor(private readonly env: HostEnv) {
    this.reset();
  }

  reset(): void {
    this.nextId = 1;
    this.config = { accountId: AVATAX_DEFAULT_ACCOUNT_ID, licenseKey: AVATAX_DEFAULT_LICENSE_KEY, unresolvablePostalCodes: ['00000'] };
    this.companies = [];
    this.taxCodes = [];
    this.rates = [];
    this.transactions = [];
    this.requests.length = 0;
    this.faults.length = 0;
    this.addCompany({ companyCode: AVATAX_DEFAULT_COMPANY_CODE, name: 'Wonderland IT', isDefault: true });
    this.addTaxCode({ taxCode: 'P0000000', description: 'Tangible personal property (TPP)', taxCodeTypeId: 'P', isPhysical: true });
    this.addTaxCode({ taxCode: 'FR020100', description: 'Shipping only, common carrier, FOB destination', taxCodeTypeId: 'F' });
    this.addTaxCode({ taxCode: 'NT', description: 'Non-taxable product', taxCodeTypeId: 'O' });
    this.entityUseCodes = [
      ['A', 'FEDERAL GOV'], ['B', 'STATE GOV'], ['E', 'CHARITABLE/EXEMPT ORG'], ['G', 'RESALE'], ['J', 'DIRECT PAY'],
    ].map(([code, name]) => ({ code, name, description: name, validCountries: ['US'] }));
    // DC at 6% matches the totals in Avalara's worked examples. The rest is made up.
    this.setRate({ country: 'US', region: 'DC', jurisdictions: [jurisdiction('State', '11', 'DISTRICT OF COLUMBIA', 0.06)] });
    this.setRate({
      country: 'US', region: 'WA', jurisdictions: [
        jurisdiction('State', '53', 'WASHINGTON', 0.065), jurisdiction('County', '035', 'KITSAP', 0.005), jurisdiction('City', '03736', 'BAINBRIDGE ISLAND', 0.02),
      ],
    });
  }

  snapshot(): unknown {
    const { config, companies, taxCodes, entityUseCodes, rates, transactions, nextId } = this;
    return { config, companies, taxCodes, entityUseCodes, rates, transactions, nextId };
  }

  restore(state: unknown): void {
    Object.assign(this, structuredClone(state));
  }

  // ── Setup ───────────────────────────────────────────────────────────────

  addCompany(input: Partial<AvataxCompany> & { companyCode: string }): AvataxCompany {
    const company: AvataxCompany = {
      name: input.companyCode, isActive: true, isDefault: false, isTest: true, defaultCountry: 'US', ...input, id: 7_000_000 + this.nextId++,
    };
    if (company.isDefault) for (const other of this.companies) other.isDefault = false;
    this.companies = [...this.companies.filter((other) => other.companyCode !== company.companyCode), company];
    return company;
  }

  addTaxCode(input: Partial<AvataxTaxCode> & { taxCode: string }): AvataxTaxCode {
    const taxCode: AvataxTaxCode = { taxCodeTypeId: 'S', description: input.taxCode, isActive: true, isPhysical: false, ...input, id: 8_000 + this.nextId++ };
    this.taxCodes = [...this.taxCodes.filter((other) => other.taxCode !== taxCode.taxCode), taxCode];
    return taxCode;
  }

  setRate(input: Partial<AvataxRate> & { region: string; jurisdictions: Jurisdiction[] }): AvataxRate {
    const rate: AvataxRate = { effectiveDate: '1900-01-01', nontaxableTaxCodes: [], ...input, country: (input.country ?? 'US').toUpperCase(), region: input.region.toUpperCase() };
    this.rates = [
      ...this.rates.filter((other) => !(other.country === rate.country && other.region === rate.region && other.effectiveDate === rate.effectiveDate)),
      rate,
    ];
    return rate;
  }

  armFault(fault: AvataxFault): void {
    this.faults.push(fault);
  }

  consumeFault(operation: string): AvataxFault | undefined {
    const index = this.faults.findIndex((fault) =>
      fault.operation === '*' || fault.operation === operation
      || (fault.operation.endsWith('*') && operation.startsWith(fault.operation.slice(0, -1))));
    if (index < 0) return undefined;
    const fault = this.faults[index];
    fault.remaining -= 1;
    if (fault.remaining <= 0) this.faults.splice(index, 1);
    return fault;
  }

  now(): string {
    return this.env.clock.now().toISOString();
  }

  // ── Sign-in ─────────────────────────────────────────────────────────────

  isAuthenticated(authorization: string | undefined): boolean {
    const [scheme, encoded] = (authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'basic' || !encoded) return false;
    return Buffer.from(encoded, 'base64').toString('utf8') === `${this.config.accountId}:${this.config.licenseKey}`;
  }

  authenticate(authorization: string | undefined): void {
    if (!authorization) throw new AvataxWireError(401, 'AuthenticationIncomplete', 'Authentication Incomplete.');
    if (!this.isAuthenticated(authorization)) throw new AvataxWireError(401, 'AuthenticationException', 'Authentication failed.');
  }

  ping(authorization: string | undefined): Json {
    const authenticated = this.isAuthenticated(authorization);
    return {
      version: 'algasim', authenticated, authenticationType: authenticated ? 'LicenseKey' : 'None',
      ...(authenticated ? { authenticatedAccountId: Number(this.config.accountId), authenticatedUserId: 1, authenticatedUserName: this.config.accountId } : {}),
    };
  }

  // ── Transactions ────────────────────────────────────────────────────────

  companyByCode(code: string): AvataxCompany {
    const company = this.companies.find((candidate) => candidate.companyCode.toLowerCase() === code.toLowerCase());
    if (!company) throw new AvataxWireError(404, 'EntityNotFoundError', 'Company not found.', code);
    if (!company.isActive) throw new AvataxWireError(400, 'CompanyInvalidException', 'The company is not active.', code);
    return company;
  }

  private companyFor(model: Json): AvataxCompany {
    const code = text(model.companyCode);
    if (code) return this.companyByCode(code);
    const company = this.companies.find((candidate) => candidate.isDefault);
    if (!company) throw new AvataxWireError(400, 'ValueRequiredError', 'Field companyCode is required.', 'companyCode');
    return company;
  }

  private current(companyId: number, type: string, code: string): AvataxTransaction | undefined {
    return this.transactions.filter((doc) => doc.companyId === companyId && doc.type === type && doc.code === code).at(-1);
  }

  get(companyCode: string, code: string, documentType?: string): AvataxTransaction {
    const doc = this.current(this.companyByCode(companyCode).id, this.documentType(documentType, 'SalesInvoice'), code);
    if (!doc) throw new AvataxWireError(404, 'EntityNotFoundError', 'Document not found.', code);
    return doc;
  }

  private documentType(value: unknown, fallback: string): string {
    const type = text(value) || fallback;
    if (type === 'Any' || !(DOCUMENT_TYPES as readonly string[]).includes(type)) {
      throw new AvataxWireError(400, 'InvalidDocumentType', `Document type ${type} is not one the emulator accepts.`, 'type');
    }
    return type;
  }

  create(model: Json): AvataxTransaction {
    const doc = this.build(model);
    if (doc.status === 'Temporary') return doc;
    const existing = this.current(doc.companyId, doc.type, doc.code);
    if (existing?.locked) throw this.lockedError(existing);
    if (existing?.status === 'Committed') {
      throw new AvataxWireError(400, 'DocumentCodeConflict', 'The document code is already used by a committed document.', doc.code);
    }
    return this.store(doc, existing);
  }

  createOrAdjust(input: Json): AvataxTransaction {
    if (!isObject(input.createTransactionModel)) {
      throw new AvataxWireError(400, 'ValueRequiredError', 'Field createTransactionModel is required.', 'createTransactionModel');
    }
    const doc = this.build(input.createTransactionModel);
    if (doc.status === 'Temporary') return doc;
    const existing = this.current(doc.companyId, doc.type, doc.code);
    return this.replace(existing, doc, text(input.adjustmentReason) || (existing ? 'Other' : 'NotAdjusted'), text(input.adjustmentDescription) || 'Create or adjust transaction');
  }

  adjust(existing: AvataxTransaction, input: Json): AvataxTransaction {
    if (!isObject(input.newTransaction)) throw new AvataxWireError(400, 'ValueRequiredError', 'Field newTransaction is required.', 'newTransaction');
    if (!text(input.adjustmentReason)) throw new AvataxWireError(400, 'ValueRequiredError', 'Field adjustmentReason is required.', 'adjustmentReason');
    if (existing.status === 'Cancelled') throw this.cancelledError(existing);
    const company = this.companies.find((candidate) => candidate.id === existing.companyId)!;
    const doc = this.build({ ...input.newTransaction, companyCode: company.companyCode, code: existing.code, type: existing.type });
    return this.replace(existing, doc, text(input.adjustmentReason), text(input.adjustmentDescription));
  }

  private replace(existing: AvataxTransaction | undefined, doc: AvataxTransaction, reason: string, description: string): AvataxTransaction {
    if (!ADJUSTMENT_REASONS.includes(reason)) throw new AvataxWireError(400, 'InvalidAdjustmentReason', `Adjustment reason ${reason} is not valid.`, 'adjustmentReason');
    if (reason === 'Other' && !description) {
      throw new AvataxWireError(400, 'ValueRequiredError', 'Field adjustmentDescription is required when the reason is Other.', 'adjustmentDescription');
    }
    if (existing?.locked) throw this.lockedError(existing);
    if (existing) Object.assign(doc, { adjustmentReason: reason, adjustmentDescription: description });
    return this.store(doc, existing);
  }

  /** A committed document is kept as `Adjusted`; an uncommitted one is overwritten. */
  private store(doc: AvataxTransaction, existing?: AvataxTransaction): AvataxTransaction {
    doc.id = 85_000_000_000 + this.nextId++;
    doc.version = (existing?.version ?? 0) + 1;
    if (existing?.status === 'Committed') existing.status = 'Adjusted';
    else if (existing && existing.status !== 'Cancelled') this.transactions.splice(this.transactions.indexOf(existing), 1);
    this.transactions.push(doc);
    return doc;
  }

  commit(doc: AvataxTransaction, input: Json): AvataxTransaction {
    if (input.commit !== true) throw new AvataxWireError(400, 'ValueRequiredError', 'Field commit must be true.', 'commit');
    if (doc.status === 'Cancelled') throw this.cancelledError(doc);
    return this.touch(doc, 'Committed');
  }

  uncommit(doc: AvataxTransaction): AvataxTransaction {
    if (doc.locked) throw this.lockedError(doc);
    if (doc.status === 'Cancelled') throw this.cancelledError(doc);
    if (doc.status !== 'Committed') throw new AvataxWireError(400, 'DocumentNotCommitted', 'The document is not committed.', doc.code);
    return this.touch(doc, 'Saved');
  }

  void(doc: AvataxTransaction, input: Json): AvataxTransaction {
    if (!VOID_REASONS.includes(text(input.code))) throw new AvataxWireError(400, 'ValueRequiredError', 'Field code must be a void reason.', 'code');
    if (doc.locked) throw this.lockedError(doc);
    if (doc.status === 'Cancelled') throw this.cancelledError(doc);
    return this.touch(doc, 'Cancelled');
  }

  /** Avalara filed a return that includes the document. */
  lock(doc: AvataxTransaction): AvataxTransaction {
    if (doc.status !== 'Committed') throw new AvataxWireError(400, 'DocumentNotCommitted', 'Only a committed document can be reported on a return.', doc.code);
    doc.locked = true;
    return doc;
  }

  refund(original: AvataxTransaction, input: Json): AvataxTransaction {
    if (original.type !== 'SalesInvoice') throw new AvataxWireError(400, 'InvalidDocumentTypeForRefund', 'Only a sales invoice can be refunded.', original.type);
    if (original.status !== 'Committed') throw new AvataxWireError(400, 'DocumentNotCommitted', 'Only a committed document can be refunded.', original.code);
    const refundDate = day(input.refundDate);
    if (!refundDate) throw new AvataxWireError(400, 'ValueRequiredError', 'Field refundDate is required.', 'refundDate');
    const type = text(input.refundType) || 'Full';
    let factor = 1;
    let lines = original.request.lines as Json[];
    if (type === 'Percentage') {
      const percentage = Number(input.refundPercentage);
      if (!(percentage > 0 && percentage <= 100)) throw new AvataxWireError(400, 'RefundPercentageMissing', 'A percentage above 0 and up to 100 is required.', 'refundPercentage');
      factor = percentage / 100;
    } else if (type === 'Partial') {
      const wanted = Array.isArray(input.refundLines) ? input.refundLines.map(String) : [];
      if (wanted.length === 0) throw new AvataxWireError(400, 'RefundLinesRequired', 'refundLines is required for a partial refund.', 'refundLines');
      const missing = wanted.find((number) => !original.lines.some((line) => line.lineNumber === number));
      if (missing) throw new AvataxWireError(400, 'RefundLinesRequired', `Line ${missing} is not on the original document.`, 'refundLines');
      lines = lines.filter((line, index) => wanted.includes(text(String(line.number ?? '')) || String(index + 1)));
    } else if (type !== 'Full') {
      throw new AvataxWireError(501, 'NotImplemented', `Refund type ${type} is not implemented by the emulator.`, 'refundType');
    }
    if (Number(original.request.discount ?? 0) !== 0 || original.taxOverrideType === 'TaxAmount') {
      throw new AvataxWireError(501, 'NotImplemented', 'Refunding a document with a discount or a tax amount override is not implemented by the emulator.');
    }
    const company = this.companies.find((candidate) => candidate.id === original.companyId)!;
    return this.create({
      ...original.request, companyCode: company.companyCode, type: 'ReturnInvoice', date: refundDate, commit: true,
      code: text(input.refundTransactionCode) || undefined, referenceCode: text(input.referenceCode) || original.code,
      lines: lines.map((line) => ({ ...line, amount: -Math.round(Number(line.amount) * factor * 100) / 100 })),
      taxOverride: { type: 'TaxDate', taxDate: original.taxDate, reason: 'Refund' },
    });
  }

  private touch(doc: AvataxTransaction, status: AvataxStatus): AvataxTransaction {
    doc.status = status;
    doc.modifiedDate = this.now();
    return doc;
  }

  private lockedError(doc: AvataxTransaction): AvataxWireError {
    return new AvataxWireError(400, 'CannotModifyLockedTransaction', 'The document was reported on a tax return and cannot be changed.', doc.code);
  }

  private cancelledError(doc: AvataxTransaction): AvataxWireError {
    return new AvataxWireError(400, 'TransactionAlreadyCancelled', 'The document is voided.', doc.code);
  }

  // ── Calculation ─────────────────────────────────────────────────────────

  private address(raw: unknown, field: string): Json {
    if (!isObject(raw)) throw new AvataxWireError(400, 'InvalidAddress', `Address ${field} is not valid.`, field);
    const address = Object.fromEntries(ADDRESS_FIELDS.map((name) => [name, text(raw[name])])) as Record<(typeof ADDRESS_FIELDS)[number], string>;
    // The documentation's own example sends the region as "Washington, DC".
    address.region = (address.region.split(',').at(-1) ?? '').trim().toUpperCase();
    address.country = address.country.toUpperCase() || 'US';
    if (!address.region && !address.postalCode) {
      throw new AvataxWireError(400, 'InvalidAddress', `Address ${field} is incomplete: a region or a postal code is needed.`, field);
    }
    return address;
  }

  private destination(addresses: unknown): Json | null {
    if (!isObject(addresses)) return null;
    for (const name of ['shipTo', 'singleLocation']) if (addresses[name]) return this.address(addresses[name], name);
    return null;
  }

  private rulesFor(destination: Json, taxDate: string): TaxRules {
    const rate = this.rates
      .filter((candidate) => candidate.country === destination.country && candidate.region === destination.region && candidate.effectiveDate <= taxDate)
      .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate)).at(-1);
    return {
      country: String(destination.country), region: String(destination.region), jurisdictions: rate?.jurisdictions ?? [],
      nontaxableTaxCodes: ['NT', ...(rate?.nontaxableTaxCodes ?? [])],
    };
  }

  private isExempt(source: Json): boolean {
    const useCode = text(source.entityUseCode) || text(source.customerUsageType);
    return this.entityUseCodes.some((candidate) => candidate.code === useCode);
  }

  private build(model: Json): AvataxTransaction {
    const company = this.companyFor(model);
    const type = this.documentType(model.type, 'SalesOrder');
    const date = day(model.date);
    if (!date) throw new AvataxWireError(400, 'ValueRequiredError', 'Field date is required.', 'date');
    const customerCode = text(model.customerCode);
    if (!customerCode) throw new AvataxWireError(400, 'ValueRequiredError', 'Field customerCode is required.', 'customerCode');
    for (const [field, value] of [['customerCode', customerCode], ['code', text(model.code)]]) {
      if (value.length > 50) throw new AvataxWireError(400, 'StringLengthError', `Field ${field} must be 50 characters or fewer.`, field);
    }
    if (!Array.isArray(model.lines) || model.lines.length === 0) throw new AvataxWireError(400, 'MissingLine', 'At least one line is required.', 'lines');

    const override = isObject(model.taxOverride) ? model.taxOverride : {};
    const overrideType = text(override.type) || 'None';
    if (!['None', 'TaxAmount', 'TaxDate'].includes(overrideType)) {
      throw new AvataxWireError(501, 'NotImplemented', `Tax override ${overrideType} is not implemented by the emulator.`, 'taxOverride');
    }
    if (overrideType !== 'None' && !text(override.reason)) throw new AvataxWireError(400, 'ValueRequiredError', 'Field taxOverride.reason is required.', 'taxOverride');
    const taxDate = overrideType === 'TaxDate' ? day(override.taxDate) : date;
    if (!taxDate) throw new AvataxWireError(400, 'ValueRequiredError', 'Field taxOverride.taxDate is required.', 'taxOverride');

    const headerDestination = this.destination(model.addresses);
    const headerExempt = this.isExempt(model) || text(model.exemptionNo) !== '';
    const seen = new Set<string>();
    const lines = model.lines.map((raw: unknown, index) => {
      const line = isObject(raw) ? raw : {};
      const number = String(line.number ?? '').trim() || String(index + 1);
      if (seen.has(number)) throw new AvataxWireError(400, 'DuplicateLineNumber', `Line number ${number} is used twice.`, number);
      seen.add(number);
      const amount = Number(line.amount);
      if (line.amount === undefined || !Number.isFinite(amount)) throw new AvataxWireError(400, 'ValueRequiredError', 'Field amount is required.', `lines[${index}].amount`);
      if (text(line.itemCode).length > 50) throw new AvataxWireError(400, 'StringLengthError', 'Field itemCode must be 50 characters or fewer.', `lines[${index}].itemCode`);
      if (line.taxIncluded === true || line.taxOverride) {
        throw new AvataxWireError(501, 'NotImplemented', 'Tax-included lines and line overrides are not implemented by the emulator.', number);
      }
      const destination = this.destination(line.addresses) ?? headerDestination;
      if (!destination) throw new AvataxWireError(400, 'MissingAddress', 'A line has no address: send shipTo or singleLocation.', number);
      return {
        number, amount, quantity: line.quantity === undefined ? 1 : Number(line.quantity), taxCode: text(line.taxCode) || 'P0000000',
        itemCode: text(line.itemCode), description: text(line.description), ref1: text(line.ref1), ref2: text(line.ref2),
        entityUseCode: text(line.entityUseCode) || text(line.customerUsageType) || text(model.entityUseCode) || text(model.customerUsageType),
        discounted: line.discounted === true, exempt: headerExempt || this.isExempt(line) || text(line.exemptionCode) !== '',
        rules: this.rulesFor(destination, taxDate),
      };
    });
    const result = calculate(lines, Number(model.discount ?? 0), overrideType === 'TaxAmount' ? Number(override.taxAmount) : null);

    const temporary = type.endsWith('Order');
    const addresses = isObject(model.addresses) ? Object.entries(model.addresses).filter(([, value]) => value) : [];
    return {
      id: 0, code: text(model.code) || this.generatedCode(), companyId: company.id, date, taxDate,
      status: temporary ? 'Temporary' : model.commit === true ? 'Committed' : 'Saved', type,
      currencyCode: text(model.currencyCode) || 'USD', customerCode,
      entityUseCode: text(model.entityUseCode) || text(model.customerUsageType), exemptNo: text(model.exemptionNo),
      purchaseOrderNo: text(model.purchaseOrderNo), referenceCode: text(model.referenceCode), description: text(model.description),
      taxOverrideType: overrideType, taxOverrideAmount: overrideType === 'TaxAmount' ? Number(override.taxAmount) : 0, taxOverrideReason: text(override.reason),
      ...result, adjustmentReason: 'NotAdjusted', adjustmentDescription: '', locked: false, version: 1, modifiedDate: this.now(),
      addresses: addresses.map(([name, value]) => this.address(value, name)), request: structuredClone(model),
    };
  }

  private generatedCode(): string {
    return `algasim-${String(this.nextId++).padStart(8, '0')}`;
  }

  // ── Addresses ───────────────────────────────────────────────────────────

  resolveAddress(raw: Json): Json {
    const address = Object.fromEntries(ADDRESS_FIELDS.map((name) => [name, text(raw[name])])) as Record<(typeof ADDRESS_FIELDS)[number], string>;
    const country = address.country.toUpperCase() || 'US';
    const refuse = (summary: string, refersTo: string) => ({
      address, validatedAddresses: [], resolutionQuality: 'NotCoded', messages: [{ summary, details: summary, refersTo, severity: 'Error', source: 'Avalara.AvaTax.Services.Address' }],
    });
    if (!['US', 'CA'].includes(country)) return refuse('Address validation is available for the United States and Canada only.', 'Address.Country');
    if (!address.line1) return refuse('The address is incomplete: a street line is needed.', 'Address.Line1');
    if (!address.postalCode && !(address.city && address.region)) return refuse('The address is incomplete: send a postal code, or a city and a region.', 'Address');
    if (this.config.unresolvablePostalCodes.includes(address.postalCode)) return refuse('The address could not be found.', 'Address');
    return {
      address, resolutionQuality: 'Intersection', messages: [],
      validatedAddresses: [{ addressType: 'StreetOrResidentialAddress', ...Object.fromEntries(Object.entries(address).map(([name, value]) => [name, value.toUpperCase()])), country }],
    };
  }
}
