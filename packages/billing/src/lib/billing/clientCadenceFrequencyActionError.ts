import { actionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import {
  clientCadenceFrequencyErrorTranslation,
  type ClientCadenceFrequencyNotAllowedError,
} from '@shared/billingClients/clientCadenceFrequencyRule';

/**
 * One localized action error for the client-cadence frequency refusal. The key
 * and interpolation come from the rule itself, so the clients package (which
 * may not depend on billing) surfaces the same translated sentence.
 */
export function clientCadenceFrequencyActionError(
  error: Pick<ClientCadenceFrequencyNotAllowedError,
    'message' | 'authoredFrequency' | 'clientBillingCycle' | 'contractCadenceSupported'>,
): ActionMessageError {
  const { key, params } = clientCadenceFrequencyErrorTranslation(error);
  return actionError(error.message, key, params);
}
