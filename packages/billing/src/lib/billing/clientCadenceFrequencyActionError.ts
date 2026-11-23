import { actionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import type { ClientCadenceFrequencyNotAllowedError } from '@shared/billingClients/clientCadenceFrequencyRule';

/**
 * One localized action error for the client-cadence frequency refusal.
 *
 * The refusal has two shapes: contract cadence can schedule the authored
 * frequency (the user picks), or it cannot (monthly/quarterly/semi-annually/
 * annually only). Each has its own key so the translated sentence can say the
 * right thing, and both carry the client's cycle and the authored frequency so
 * every locale names them.
 */
export function clientCadenceFrequencyActionError(
  error: Pick<ClientCadenceFrequencyNotAllowedError,
    'message' | 'authoredFrequency' | 'clientBillingCycle' | 'contractCadenceSupported'>,
): ActionMessageError {
  return actionError(
    error.message,
    error.contractCadenceSupported
      ? 'msp/contract-lines:errors.line.clientCadenceFrequencyNotAllowed'
      : 'msp/contract-lines:errors.line.clientCadenceFrequencyUnsupported',
    { frequency: error.authoredFrequency, cycle: error.clientBillingCycle },
  );
}
