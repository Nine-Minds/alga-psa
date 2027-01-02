/**
 * The refusal raised by `bundledServiceRateRule`, kept apart from it so this file
 * imports nothing. Action error mappers run in client components (the contract
 * wizard's does); the rule itself imports `@alga-psa/db`, and one import of that
 * from the browser bundle fails `next build` for the whole app.
 */
export const BUNDLED_SERVICE_RATE_NOT_ALLOWED_CODE = 'BUNDLED_SERVICE_RATE_NOT_ALLOWED';

export const BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY =
  'msp/contract-lines:errors.line.bundledServiceRateNotAllowed';

export class BundledServiceRateNotAllowedError extends Error {
  readonly code = BUNDLED_SERVICE_RATE_NOT_ALLOWED_CODE;
  readonly statusCode = 400;

  constructor(readonly serviceName: string) {
    super(
      `"${serviceName}" is part of a fixed-fee bundle, so it cannot have its own custom rate. The price of a bundle is set on the contract line. On an existing line, enter it in the service's Unit rate field.`,
    );
    this.name = 'BundledServiceRateNotAllowedError';
  }
}

/** Cross-bundle safe check, as `isContractLineTimingNotAllowedError`. */
export function isBundledServiceRateNotAllowedError(
  error: unknown,
): error is BundledServiceRateNotAllowedError {
  return (
    error instanceof BundledServiceRateNotAllowedError
    || (
      typeof error === 'object'
      && error !== null
      && (error as { code?: unknown }).code === BUNDLED_SERVICE_RATE_NOT_ALLOWED_CODE
    )
  );
}

/**
 * A bundled member price that billing ignores, as listed by
 * `listIgnoredBundledServiceRates`. Screens send this list back when the user
 * asks to clear it, so a clear only happens while it is still accurate. Kept in
 * this import-free file so client components can use the type.
 */
export interface IgnoredBundledServiceRate {
  serviceId: string;
  serviceName: string;
  configId: string;
  /** `contract_line_service_configuration.custom_rate`, in cents. */
  configRateCents: number | null;
  /** `contract_line_services.custom_rate`, in cents. */
  membershipRateCents: number | null;
}
