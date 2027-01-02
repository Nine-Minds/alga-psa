export type ManualInvoiceErrorCode =
  | 'BILLING_PROFILE_MISMATCH'
  | 'NO_BILLING_EMAIL'
  | 'TIME_APPROVAL_REQUIRED'
  | 'USAGE_RECORDS_MISSING'
  | 'USAGE_RECORDS_MISSING_ACK_REQUIRED'
  | 'USAGE_PERIOD_TOTAL_STALE'
  | 'RECURRING_PRICING_STALE'
  | 'USAGE_CALCULATION_ERROR'
  | 'RECURRING_PERIODS_NOT_MATERIALIZED'
  | 'NO_ACTIVE_CONTRACT_LINES'
  | 'NOTHING_TO_BILL'
  | 'FIXED_LINE_RATE_UNRESOLVED'
  | 'FIXED_LINE_NO_SERVICES'
  | 'CLIENT_NOT_FOUND'
  | 'CLIENT_CONTRACT_NOT_FOUND'
  | 'SERVICE_NOT_FOUND'
  | 'SERVICE_REQUIRED'
  | 'INVALID_PAYMENT_TERM'
  | 'INVALID_QUANTITY'
  | 'NO_TAX_RATE'
  | 'TAX_RATE_COVERAGE_GAP'
  | 'INVALID_DEFAULT_TAX_RATE'
  | 'DISCOUNT_TARGET_NOT_FOUND'
  | 'LOCATION_NOT_FOUND'
  | 'BILLING_PROFILE_NOT_FOUND'
  | 'TAX_RATE_NOT_FOUND'
  | 'STALE_ADJUSTMENT_REVISION'
  | 'INVOICE_NUMBER_CONFLICT'
  | 'SOURCE_ALREADY_BILLED'
  | 'SOURCE_CHANGED'
  | 'SOURCE_NOT_ELIGIBLE'
  | 'SOURCE_CURRENCY_MISMATCH'
  | 'PERMISSION_DENIED'
  | 'UNAUTHENTICATED'
  | 'UNEXPECTED';

export type HandledManualInvoiceErrorCode = Exclude<ManualInvoiceErrorCode, 'UNEXPECTED'>;

export interface ManualInvoiceFailure {
  success: false;
  code: ManualInvoiceErrorCode;
  params?: Record<string, string>;
  message: string;
  /** @deprecated Kept for one release for consumers of the previous result shape. */
  error: string;
  ref?: string;
}

export class ManualInvoiceError extends Error {
  constructor(
    public readonly code: HandledManualInvoiceErrorCode,
    message: string,
    public readonly params: Record<string, string> = {},
    /**
     * Structured per-service usage-period diagnoses backing a usage failure
     * (USAGE_RECORDS_MISSING / USAGE_CALCULATION_ERROR). Lets a failed
     * preview keep full remediation context — client, line, service,
     * configuration, and canonical period — instead of flattening it into
     * string params.
     */
    public readonly usageStatuses?: import('@alga-psa/types').IUsageServicePeriodStatus[],
  ) {
    super(message);
    this.name = 'ManualInvoiceError';
  }
}

const TAX_CONFIGURATION_ERROR_CODES: ReadonlySet<string> = new Set<HandledManualInvoiceErrorCode>([
  'NO_TAX_RATE',
  'TAX_RATE_COVERAGE_GAP',
  'INVALID_DEFAULT_TAX_RATE',
]);

/**
 * Tax could not be calculated because of how tax is configured. The message
 * says what to fix, so action boundaries return it instead of throwing.
 */
export function isTaxConfigurationError(error: unknown): error is ManualInvoiceError {
  return error instanceof ManualInvoiceError && TAX_CONFIGURATION_ERROR_CODES.has(error.code);
}

/** Reasons that have their own locale string, per code. */
const DEFAULT_RATE_REASON_KEYS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  INVALID_DEFAULT_TAX_RATE: {
    ended: 'INVALID_DEFAULT_TAX_RATE_ENDED',
    not_started: 'INVALID_DEFAULT_TAX_RATE_NOT_STARTED',
    inactive: 'INVALID_DEFAULT_TAX_RATE_INACTIVE',
    region_inactive: 'INVALID_DEFAULT_TAX_RATE_REGION_INACTIVE',
    currency: 'INVALID_DEFAULT_TAX_RATE_CURRENCY',
    location_only: 'INVALID_DEFAULT_TAX_RATE_LOCATION_ONLY',
  },
  NO_TAX_RATE: {
    ended: 'NO_TAX_RATE_DEFAULT_ENDED',
    inactive: 'NO_TAX_RATE_DEFAULT_INACTIVE',
  },
};

/**
 * The `manualInvoices.errors` string that says why: a translation cannot take the
 * English reason as a parameter, so each reason has its own. Falls back to the
 * code's own string when no rate is named.
 */
export function taxConfigurationStringKey(code: string, params?: Record<string, unknown>): string {
  const problem = typeof params?.rateProblem === 'string' ? params.rateProblem : '';
  return (params?.rate ? DEFAULT_RATE_REASON_KEYS[code]?.[problem] : undefined) ?? code;
}

/**
 * Translation key for a tax configuration error, or undefined when the locale
 * string cannot be filled: a period-based NO_TAX_RATE carries no single date.
 */
export function taxConfigurationMessageKey(error: ManualInvoiceError): string | undefined {
  if (error.code === 'INVALID_DEFAULT_TAX_RATE' || (error.code === 'NO_TAX_RATE' && error.params.date)) {
    return `msp/invoicing:manualInvoices.errors.${taxConfigurationStringKey(error.code, error.params)}`;
  }
  return undefined;
}
