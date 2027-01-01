/**
 * How a caller should react to a failed provider call:
 * - `retryable`: nothing happened; try again later.
 * - `needs_attention`: a person has to change something first.
 * - `unknown_outcome`: the work may have been done; repeat the same call.
 */
export type TaxProviderFailureKind = 'retryable' | 'needs_attention' | 'unknown_outcome';

export type TaxProviderFailureReason =
  /** The provider will not change the document, for example because its tax period is filed. */
  | 'locked'
  | 'invalid_address'
  | 'bad_credentials'
  | 'not_found'
  | 'rejected'
  | 'unavailable'
  /** A setting or record names a provider this build does not have. */
  | 'provider_unavailable';

export interface TaxProviderErrorOptions {
  reason: TaxProviderFailureReason;
  /** The same request may work later. */
  retryable?: boolean;
  /** A write went out and its outcome is unknown. Wins over `retryable`. */
  ambiguous?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

// A brand rather than instanceof: a bundler may load this module more than once.
const TAX_PROVIDER_ERROR = Symbol.for('alga.billing.taxProviderError');

export class TaxProviderError extends Error {
  readonly [TAX_PROVIDER_ERROR] = true;
  readonly kind: TaxProviderFailureKind;
  readonly reason: TaxProviderFailureReason;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options: TaxProviderErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'TaxProviderError';
    this.reason = options.reason;
    this.retryAfterMs = options.retryAfterMs;
    // A lock is a refusal: the provider answered, and repeating will not help.
    if (options.reason === 'locked') this.kind = 'needs_attention';
    else if (options.ambiguous) this.kind = 'unknown_outcome';
    else this.kind = options.retryable ? 'retryable' : 'needs_attention';
  }
}

export function isTaxProviderError(error: unknown): error is TaxProviderError {
  return typeof error === 'object' && error !== null && (error as Record<symbol, unknown>)[TAX_PROVIDER_ERROR] === true;
}

export function isTaxProviderLockedError(error: unknown): error is TaxProviderError {
  return isTaxProviderError(error) && error.reason === 'locked';
}

/**
 * Classifies anything a provider call threw. An error the provider did not
 * classify could have happened after a write, so its outcome is unknown.
 */
export function classifyTaxProviderFailure(error: unknown): TaxProviderFailureKind {
  return isTaxProviderError(error) ? error.kind : 'unknown_outcome';
}
