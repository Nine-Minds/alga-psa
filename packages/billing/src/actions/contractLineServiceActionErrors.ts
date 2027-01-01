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
import { TEMPLATE_RATE_TIERS_UNSUPPORTED } from '../lib/billing/contractLineMembership';
import { FixedServiceBasisError } from '../lib/fixedServiceBasis';
import { isRecurringUnitRevisionError } from '../lib/billing/recurringUnitRevisionError';
import { fixedServiceBasisActionError } from './fixedServiceBasisActionError';
import { isTaxConfigurationError, taxConfigurationMessageKey } from '../errors/manualInvoiceErrors';

export type ContractLineServiceActionError = ActionMessageError | ActionPermissionError;

export function contractLineServiceActionErrorFrom(error: unknown): ContractLineServiceActionError | null {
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

  if (isRecurringUnitRevisionError(error)) {
    return actionError(error.message);
  }

  if (error instanceof FixedServiceBasisError) {
    return fixedServiceBasisActionError(error);
  }

  if (error instanceof Error) {
    if (
      error.message === 'System-managed default contracts are attribution-only; contract-line service configuration authoring is disabled.' ||
      error.message === 'Products can only be added to fixed-fee contract lines.' ||
      error.message === TEMPLATE_RATE_TIERS_UNSUPPORTED ||
      error.message.startsWith('This item has scheduled recurring quantity/price revisions.') ||
      error.message.startsWith('This item appears on an issued invoice.') ||
      error.message.includes('cannot be attached to contract lines') ||
      error.message.includes('does not have') ||
      error.message.includes('requires an hourly rate') ||
      error.message.includes('must be a numeric value') ||
      error.message.includes('Configuration type')
    ) {
      return actionError(error.message);
    }
    if (error.message.includes('not found')) {
      return actionError('The selected contract line service is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.service.unavailable');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected service values is invalid. Please refresh and try again.', 'msp/service-catalog:errors.service.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required service field: ${dbError.column}.`,
          'msp/service-catalog:errors.service.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required service field.', 'msp/service-catalog:errors.service.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected contract line or service no longer exists. Please refresh and try again.', 'msp/contract-lines:errors.service.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This service is already associated with the selected contract line.', 'msp/contract-lines:errors.service.duplicate');
  }
  if (
    dbError?.code === '23514' ||
    error instanceof FixedMemberRatePairError ||
    (error as { name?: string } | null)?.name === 'FixedMemberRatePairError'
  ) {
    return actionError('One of the service values is not allowed. Please review the form and try again.', 'msp/contract-lines:errors.service.notAllowed');
  }

  return null;
}
