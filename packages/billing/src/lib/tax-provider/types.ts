/**
 * The vendor-neutral contract for an outside service that calculates invoice tax
 * (a "tax provider"; "tax engine" means Alga's own calculator).
 *
 * A provider is obtained per tenant (see `TaxProviderDefinition.forTenant`), so
 * one tenant's credentials and client are never used for another.
 *
 * All amounts are integer minor units; a provider converts to whatever its
 * service wants. All dates are `YYYY-MM-DD`.
 *
 * Every method rejects with a `TaxProviderError`. An unknown outcome is resolved
 * by repeating the same call, so every method that records something must be
 * safe to repeat for the same document code.
 */

export interface TaxProviderAddress {
  line1: string | null;
  line2: string | null;
  line3: string | null;
  city: string | null;
  /** State or province. */
  region: string | null;
  postalCode: string | null;
  /** Two-letter ISO code. */
  countryCode: string | null;
}

export interface TaxProviderCustomer {
  clientId: string;
  name: string;
}

export interface TaxProviderExemption {
  isExempt: boolean;
  certificateNumber: string | null;
  /** The reason category for the exemption, where the customer has one. */
  usageCode: string | null;
}

export interface TaxProviderLine {
  /** Unique within the document; results come back keyed by it. */
  lineId: string;
  /** The invoice or quote line this came from. Several lines may share it (bundle details). */
  itemId: string;
  /** Extended amount after discounts. Discounts are never sent as their own lines. */
  amount: number;
  quantity: number;
  /** The provider's tax code; null leaves it to the provider's default. */
  taxCode: string | null;
  /** True when no tax may be charged: an exempt customer or line, or reverse charge. */
  isExempt: boolean;
  /** The customer accounts for the tax itself (reverse charge); `isExempt` is then true. */
  isReverseCharge: boolean;
  /** Alga's region for the line (a bundle component's own), else the client's default. */
  taxRegion: string | null;
  description: string | null;
  /** Where the line is delivered: its own location, else the customer's address. */
  address: TaxProviderAddress | null;
}

export interface TaxProviderDocumentInput {
  /** The identity of the document at the provider. */
  documentCode: string;
  currencyCode: string;
  /** The invoice date, which is also the tax date unless a refund says otherwise. */
  documentDate: string;
  customer: TaxProviderCustomer;
  exemption: TaxProviderExemption;
  sellerAddress: TaxProviderAddress | null;
  customerAddress: TaxProviderAddress | null;
  lines: readonly TaxProviderLine[];
}

export interface TaxProviderRefundInput extends TaxProviderDocumentInput {
  /** The credited invoice's document, when the credit links to one. */
  originalDocumentCode: string | null;
  /** The original invoice's date when known, else the credit note's own. */
  taxDate: string;
  taxDateSource: 'original_invoice' | 'credit_note';
}

/**
 * Names a document already held by the provider. It deliberately needs nothing
 * from the invoice row, which may be gone by the time the document is voided.
 */
export interface TaxProviderDocumentRef {
  documentCode: string;
}

export interface TaxProviderVoidInput extends TaxProviderDocumentRef {
  reason: 'voided' | 'deleted';
}

export interface TaxProviderJurisdictionTax {
  jurisdictionType: string | null;
  jurisdictionCode: string | null;
  jurisdictionName: string | null;
  taxName: string | null;
  ratePercent: number | null;
  taxableAmount: number | null;
  taxAmount: number;
}

export interface TaxProviderLineResult {
  lineId: string;
  taxableAmount: number;
  taxAmount: number;
  jurisdictions: readonly TaxProviderJurisdictionTax[];
}

export interface TaxProviderCalculation {
  documentCode: string;
  currencyCode: string;
  /** Before tax. */
  totalAmount: number;
  taxableAmount: number;
  taxAmount: number;
  lines: readonly TaxProviderLineResult[];
}

export interface TaxProviderTaxCode {
  code: string;
  description: string | null;
}

export interface TaxProviderTaxCodeQuery {
  /** Matched anywhere in the description or the code. */
  text: string;
  by: 'description' | 'code';
  limit: number;
}

export interface TaxProviderAddressMessage {
  severity: string | null;
  summary: string | null;
  details: string | null;
}

/** An address the provider cannot resolve is a result with messages, not an error. */
export interface TaxProviderAddressCheck {
  suggestions: readonly TaxProviderAddress[];
  messages: readonly TaxProviderAddressMessage[];
}

export interface TaxProvider {
  /** Setup helpers that not every provider offers. Neither records anything. */
  searchTaxCodes?(query: TaxProviderTaxCodeQuery): Promise<readonly TaxProviderTaxCode[]>;
  checkAddress?(address: TaxProviderAddress): Promise<TaxProviderAddressCheck>;
  /** No side effects. */
  testConnection(): Promise<void>;
  /** For previews and quotes: records nothing at the provider. */
  estimate(input: TaxProviderDocumentInput): Promise<TaxProviderCalculation>;
  /** Draft saved or edited. Safe to repeat; replaces the draft document of the same code. */
  calculate(input: TaxProviderDocumentInput): Promise<TaxProviderCalculation>;
  /** Invoice finalized. Safe to repeat. */
  commit(ref: TaxProviderDocumentRef): Promise<void>;
  /**
   * Read-only preflight check before unfinalizing: verifies the document exists,
   * is not voided, and is not locked (tax period filed), and that the provider
   * is reachable with valid credentials. Must never mutate provider state.
   */
  checkReopen(ref: TaxProviderDocumentRef): Promise<void>;
  /** Invoice unfinalized. May fail as locked. */
  reopen(ref: TaxProviderDocumentRef): Promise<void>;
  /**
   * Invoice voided or deleted. Safe to repeat, and succeeds when the provider
   * never received the document. May fail as locked.
   */
  void(input: TaxProviderVoidInput): Promise<void>;
  /**
   * Credit note finalized. Line amounts are the positive amounts being credited;
   * the provider records them as a return. Safe to repeat.
   */
  refund(input: TaxProviderRefundInput): Promise<TaxProviderCalculation>;
}

export interface TaxProviderConnectionStatus {
  /** Usable credentials are stored. Says nothing about whether the service accepts them. */
  connected: boolean;
  /** This deployment sends every call to one address, whatever environment was chosen. */
  endpointOverridden: boolean;
}

/**
 * A tenant's stored credentials for a provider. Nothing here ever hands any
 * part of them back. Methods reject with a `TaxProviderError` when the secret
 * store cannot be read or written.
 */
export interface TaxProviderConnection {
  /** A fact about the deployment, not the tenant: it needs no credential read. */
  endpointOverridden(): boolean;
  status(tenant: string): Promise<TaxProviderConnectionStatus>;
  /** Saves nothing and names the fields when the input is not acceptable. */
  save(tenant: string, credentials: unknown): Promise<{ invalidFields: string[] }>;
  clear(tenant: string): Promise<void>;
}

export interface TaxProviderDefinition {
  /** Absent for a provider that needs no credentials. */
  readonly connection?: TaxProviderConnection;
  /** The value stored in the `tax_provider` settings and columns. Never `'none'`. */
  readonly id: string;
  /** The provider bound to one tenant's configuration. */
  forTenant(tenant: string): TaxProvider | Promise<TaxProvider>;
}
