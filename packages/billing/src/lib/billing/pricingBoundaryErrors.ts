// Seat callers still receive the original string. Usage actions also need its translation key.
export const pricingBoundaryErrors = {
  dateBilled: 'That effective date falls inside an already-billed or finalizing service period. Choose the next unbilled service-period boundary instead.',
  dateInvalid: 'Choose a valid calendar date at a service-period boundary.',
  lineMissing: 'Contract line not found.',
  inactiveAssignment: 'The specified client contract assignment is not active for this contract line.',
  dateAssignment: 'The contract assignment is not effective at this boundary.',
  dateMidPeriod: 'Choose a service-period boundary; mid-period pricing changes are not supported.',
  dateCadence: 'Choose a canonical service-period boundary for this contract cadence.',
  materializeCadence: 'Materialize a service period before editing quantities for this cadence.',
  materializePeriod: 'Materialize a service period to establish the pricing boundary.',
  materializeFuture: 'Materialize the future service period before changing this billing cadence.',
} as const;

export function pricingBoundaryMessageKey(error: string) {
  const key = Object.entries(pricingBoundaryErrors).find(([, text]) => text === error)?.[0];
  return key ? 'msp/contracts:contractOverview.legacyTransition.errors.' + key : undefined;
}
