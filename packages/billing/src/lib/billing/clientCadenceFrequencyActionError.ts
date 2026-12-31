import { actionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionMessageErrorShape } from '@alga-psa/ui/lib/errorHandling';
import {
  CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED_CODE,
  clientCadenceFrequencyErrorTranslation,
  type ClientCadenceFrequencyNotAllowedError,
} from '@shared/billingClients/clientCadenceFrequencyRule';

export type ClientCadenceFrequencyActionErrorShape = ActionMessageErrorShape &
  ClientCadenceFrequencyNotAllowedError['details'] & {
    code: typeof CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED_CODE;
    status: 'choice-required' | 'unsupported' | 'not-allowed';
  };

export function isClientCadenceFrequencyActionError(value: unknown): value is ClientCadenceFrequencyActionErrorShape {
  return typeof value === 'object' && value !== null
    && 'code' in value && value.code === CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED_CODE;
}

/** Keep the copy decision serializable alongside the localized action message. */
export function clientCadenceFrequencyActionError(
  error: ClientCadenceFrequencyNotAllowedError,
): ActionMessageError {
  const { key, params } = clientCadenceFrequencyErrorTranslation(error);
  const result: ClientCadenceFrequencyActionErrorShape = {
    ...(actionError(error.message, key, params) as ActionMessageErrorShape),
    ...error.details,
    code: error.code,
    status: !error.contractCadenceSupported ? 'unsupported' : error.choiceRequired ? 'choice-required' : 'not-allowed',
  };
  // Match the shared action-error transport convention; consumers narrow the
  // serializable payload with isClientCadenceFrequencyActionError.
  return result as ActionMessageError;
}
