import { z } from 'zod';

export type AvataxEnvironment = 'sandbox' | 'production';

const HOSTS: Record<AvataxEnvironment, string> = {
  sandbox: 'https://sandbox-rest.avatax.com',
  production: 'https://rest.avatax.com',
};

/**
 * The host comes from the environment a tenant picks, never from tenant input.
 * `AVATAX_API_BASE_URL` points a whole deployment at the emulator instead.
 */
export function resolveAvataxBaseUrl(environment: AvataxEnvironment, override = process.env.AVATAX_API_BASE_URL): string {
  return (override?.trim() || HOSTS[environment]).replace(/\/+$/, '');
}

/**
 * The tenant secret holding a tenant's Avalara account: one JSON value, so a
 * change of account and key is never read half done.
 */
export const AVALARA_CREDENTIALS_SECRET = 'avalara_credentials';

export const avalaraCredentialsSchema = z.object({
  accountId: z.string().trim().min(1),
  licenseKey: z.string().trim().min(1),
  companyCode: z.string().trim().min(1),
  environment: z.enum(['sandbox', 'production']),
});
export type AvalaraCredentials = z.infer<typeof avalaraCredentialsSchema>;

/** The value to store under `AVALARA_CREDENTIALS_SECRET`. */
export function serializeAvalaraCredentials(credentials: AvalaraCredentials): string {
  return JSON.stringify(avalaraCredentialsSchema.parse(credentials));
}

export type AvataxErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'company_not_found'
  | 'not_found'
  | 'invalid_address'
  | 'conflict'
  | 'locked'
  | 'already_voided'
  | 'rejected'
  | 'rate_limited'
  | 'timeout'
  | 'unavailable'
  | 'bad_response';

export class AvataxError extends Error {
  constructor(
    public readonly code: AvataxErrorCode,
    message: string,
    public readonly options: {
      status?: number;
      /** The same request may work later. */
      retryable?: boolean;
      /** A write went out and its outcome is unknown: look the document up, or repeat it with `createOrAdjust`. */
      ambiguous?: boolean;
      retryAfterMs?: number;
      /** Avalara's own error code, such as `DocumentCodeConflict`. */
      vendorCode?: string;
    } = {},
  ) {
    super(message);
    this.name = 'AvataxError';
  }
  get status(): number | undefined { return this.options.status; }
  get retryable(): boolean { return this.options.retryable === true; }
  get ambiguous(): boolean { return this.options.ambiguous === true; }
}

export type AvataxDocumentType = 'SalesOrder' | 'SalesInvoice' | 'ReturnOrder' | 'ReturnInvoice';
export type AvataxVoidReason = 'Unspecified' | 'PostFailed' | 'DocDeleted' | 'DocVoided' | 'AdjustmentCancelled';
export type AvataxAdjustmentReason =
  | 'SourcingIssue' | 'ReconciledWithGeneralLedger' | 'ExemptCertApplied' | 'PriceAdjusted' | 'ProductReturned'
  | 'ProductExchanged' | 'BadDebt' | 'Other' | 'Offline';

export interface AvataxAddress {
  line1?: string;
  line2?: string;
  line3?: string;
  city?: string;
  region?: string;
  /** Two-letter ISO code. */
  country?: string;
  postalCode?: string;
}

/** `singleLocation` stands for every role; otherwise send `shipFrom` and `shipTo`. */
export interface AvataxAddresses {
  singleLocation?: AvataxAddress;
  shipFrom?: AvataxAddress;
  shipTo?: AvataxAddress;
  billTo?: AvataxAddress;
}

export interface AvataxLineInput {
  number: string;
  /** Extended amount of the line in major units, negative on a return. */
  amount: number;
  quantity?: number;
  taxCode?: string;
  itemCode?: string;
  description?: string;
  entityUseCode?: string;
  /** An exemption number for this line alone; any value exempts it. */
  exemptionCode?: string;
  discounted?: boolean;
  ref1?: string;
  ref2?: string;
  /** When one line carries its own addresses, every line should. */
  addresses?: AvataxAddresses;
}

export interface AvataxTransactionInput {
  code?: string;
  companyCode: string;
  /** `YYYY-MM-DD`. */
  date: string;
  customerCode: string;
  lines: AvataxLineInput[];
  addresses?: AvataxAddresses;
  currencyCode?: string;
  entityUseCode?: string;
  exemptionNo?: string;
  discount?: number;
  purchaseOrderNo?: string;
  referenceCode?: string;
  description?: string;
  taxOverride?: { type: 'TaxDate'; taxDate: string; reason: string } | { type: 'TaxAmount'; taxAmount: number; reason: string };
}

export interface AvataxRefundInput {
  refundTransactionCode: string;
  /** `YYYY-MM-DD`. */
  refundDate: string;
  refundType: 'Full' | 'Partial' | 'Percentage' | 'TaxOnly';
  refundPercentage?: number;
  refundLines?: string[];
  referenceCode?: string;
}

const maybeText = z.string().nullish();

export const avataxTaxDetailSchema = z.looseObject({
  jurisType: maybeText,
  jurisCode: maybeText,
  jurisName: maybeText,
  region: maybeText,
  country: maybeText,
  taxName: maybeText,
  rate: z.number().nullish(),
  tax: z.number(),
  taxableAmount: z.number().nullish(),
});

export const avataxTransactionLineSchema = z.looseObject({
  lineNumber: z.string(),
  lineAmount: z.number(),
  tax: z.number(),
  taxableAmount: z.number().nullish(),
  exemptAmount: z.number().nullish(),
  discountAmount: z.number().nullish(),
  isItemTaxable: z.boolean().nullish(),
  taxCode: maybeText,
  details: z.array(avataxTaxDetailSchema).nullish(),
});

/** The numbers end up on invoices, so a response without them is refused. */
export const avataxTransactionSchema = z.looseObject({
  id: z.number().nullish(),
  code: z.string(),
  type: z.string(),
  status: z.string(),
  date: maybeText,
  taxDate: maybeText,
  currencyCode: maybeText,
  version: z.number().nullish(),
  locked: z.boolean().nullish(),
  totalAmount: z.number(),
  totalExempt: z.number().nullish(),
  totalDiscount: z.number().nullish(),
  totalTaxable: z.number().nullish(),
  totalTax: z.number(),
  lines: z.array(avataxTransactionLineSchema).nullish(),
});
export type AvataxTransaction = z.infer<typeof avataxTransactionSchema>;

export const avataxPingSchema = z.looseObject({ authenticated: z.boolean(), version: maybeText, authenticationType: maybeText });

export const avataxCompanySchema = z.looseObject({
  id: z.number(), companyCode: z.string(), name: maybeText, isActive: z.boolean().nullish(), isDefault: z.boolean().nullish(),
});
export type AvataxCompany = z.infer<typeof avataxCompanySchema>;

export const avataxTaxCodeSchema = z.looseObject({ taxCode: z.string(), description: maybeText, taxCodeTypeId: maybeText, isActive: z.boolean().nullish() });
export type AvataxTaxCode = z.infer<typeof avataxTaxCodeSchema>;

export const avataxEntityUseCodeSchema = z.looseObject({ code: z.string(), name: maybeText, description: maybeText, validCountries: z.array(z.string()).nullish() });
export type AvataxEntityUseCode = z.infer<typeof avataxEntityUseCodeSchema>;

export const avataxAddressResolutionSchema = z.looseObject({
  validatedAddresses: z.array(z.looseObject({
    line1: maybeText, line2: maybeText, line3: maybeText, city: maybeText, region: maybeText, country: maybeText, postalCode: maybeText,
  })).nullish(),
  messages: z.array(z.looseObject({ summary: maybeText, details: maybeText, severity: maybeText })).nullish(),
});
export type AvataxAddressResolution = z.infer<typeof avataxAddressResolutionSchema>;
