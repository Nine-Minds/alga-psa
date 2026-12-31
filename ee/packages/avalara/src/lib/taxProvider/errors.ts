import { TaxProviderError, isTaxProviderError, type TaxProviderFailureReason } from '@alga-psa/billing/lib/tax-provider/errors';
import { AvataxError, type AvataxErrorCode } from '../contracts';

const REASONS: Record<AvataxErrorCode, TaxProviderFailureReason> = {
  unauthorized: 'bad_credentials',
  forbidden: 'bad_credentials',
  // The company code is one of the tenant's credentials.
  company_not_found: 'bad_credentials',
  not_found: 'not_found',
  invalid_address: 'invalid_address',
  conflict: 'rejected',
  locked: 'locked',
  already_voided: 'rejected',
  rejected: 'rejected',
  rate_limited: 'unavailable',
  timeout: 'unavailable',
  unavailable: 'unavailable',
  bad_response: 'unavailable',
};

/** Runs one operation so that whatever it throws is a `TaxProviderError`. */
export async function classified<T>(write: boolean, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isTaxProviderError(error)) throw error;
    if (error instanceof AvataxError) {
      throw new TaxProviderError(error.message, {
        reason: REASONS[error.code],
        retryable: error.retryable,
        ambiguous: error.ambiguous,
        retryAfterMs: error.options.retryAfterMs,
        cause: error,
      });
    }
    throw new TaxProviderError('The Avalara request failed unexpectedly.', {
      reason: 'unavailable',
      ambiguous: write,
      cause: error,
    });
  }
}
