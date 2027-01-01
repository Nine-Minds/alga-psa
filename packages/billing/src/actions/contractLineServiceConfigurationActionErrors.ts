import {
  BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY,
  isBundledServiceRateNotAllowedError,
} from '@alga-psa/shared/billingClients/bundledServiceRateError';
import {
  actionError,
  permissionError,
  getActionErrorMessageKey,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { FixedMemberRatePairError } from '@alga-psa/shared/billingClients/fixedMemberRate';
import { isRecurringUnitRevisionError } from '../lib/billing/recurringUnitRevisionError';
import { isTaxConfigurationError, taxConfigurationMessageKey } from '../errors/manualInvoiceErrors';

export type ContractLineServiceConfigActionError = ActionMessageError | ActionPermissionError;

export function contractLineServiceConfigActionErrorFrom(error: unknown): ContractLineServiceConfigActionError | null {
  if (isBundledServiceRateNotAllowedError(error)) {
    return actionError(error.message, BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY, { service: error.serviceName });
  }

  if (error instanceof Error && error.message.startsWith('Permission denied:')) {
    return permissionError(error.message, getActionErrorMessageKey(error));
  }

  // A repriced draft could not be taxed; the message says what to configure.
  if (isTaxConfigurationError(error)) {
    const key = taxConfigurationMessageKey(error);
    return actionError(error.message, key, key ? error.params : undefined);
  }

  const key = getActionErrorMessageKey(error);
  if (error instanceof Error && key?.startsWith('msp/contracts:contractOverview.legacyTransition.errors.')) {
    return actionError(error.message, key);
  }

  if (isRecurringUnitRevisionError(error)) {
    return actionError(error.message);
  }

  if (error instanceof Error) {
    if (error.message === 'System-managed default contracts are attribution-only; contract-line service configuration authoring is disabled.') {
      return actionError(error.message);
    }
    if (
      error.message.startsWith('This item has scheduled recurring quantity/price revisions.') ||
      error.message.startsWith('This item appears on an issued invoice.') ||
      error.message.startsWith('Configuration type ') ||
      error.message.includes('is inactive and cannot be attached to contract lines.') ||
      error.message === 'Products can only be added to fixed-fee contract lines.'
    ) {
      return actionError(error.message);
    }
    if (error.message.includes('not found')) {
      return actionError('The selected service configuration is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.configuration.unavailable');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected service configuration values is invalid. Please refresh and try again.', 'msp/contract-lines:errors.configuration.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required service configuration field: ${dbError.column}.`,
          'msp/contract-lines:errors.configuration.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required service configuration field.', 'msp/contract-lines:errors.configuration.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected contract line or service no longer exists. Please refresh and try again.', 'msp/contract-lines:errors.service.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This service configuration already exists for the selected contract line.', 'msp/contract-lines:errors.configuration.duplicate');
  }
  // The fixed-config model refuses a split rate/basis pair before the DB
  // CHECK does; to the operator both are the same "value not allowed". Matched
  // by name too, since a bundled copy of the class defeats instanceof.
  if (
    dbError?.code === '23514' ||
    error instanceof FixedMemberRatePairError ||
    (error as { name?: string } | null)?.name === 'FixedMemberRatePairError'
  ) {
    return actionError('One of the service configuration values is not allowed. Please review the form and try again.', 'msp/contract-lines:errors.configuration.notAllowed');
  }

  return null;
}
