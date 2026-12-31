import { actionError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import type { FixedServiceBasisError } from '../lib/fixedServiceBasis';

/** The translated action error for a refused pricing-basis write. */
export function fixedServiceBasisActionError(error: FixedServiceBasisError): ActionMessageError {
  const key = {
    quantity_invalid: 'unitQuantityInvalid',
    unit_quantity_not_whole: 'unitQuantityNotWhole',
    unit_rate_required: 'unitRateInvalid',
    pricing_basis_invalid: 'pricingBasisInvalid',
    unit_rate_zero: 'unitRateZero',
  }[error.issue];
  return actionError(error.message, `msp/contract-lines:errors.service.${key}`, { service: error.serviceName });
}
