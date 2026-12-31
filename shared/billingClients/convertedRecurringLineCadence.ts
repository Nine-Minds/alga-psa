import {
  canonicalCadenceName,
  ClientCadenceFrequencyNotAllowedError,
  resolveClientCadenceFrequencyIntent,
} from './clientCadenceFrequencyRule';

/** Preserve each quote item's frequency without changing any sibling's schedule. */
export function resolveConvertedRecurringLineCadence(input: {
  quoteItemName?: string;
  quotedBillingFrequency: string | null | undefined;
  clientBillingCycle: string | null | undefined;
}): { cadence_owner: 'client' | 'contract'; billing_frequency: string } {
  const frequency = canonicalCadenceName(input.quotedBillingFrequency) ?? 'monthly';
  const intent = resolveClientCadenceFrequencyIntent({
    authoredFrequency: frequency,
    // getClientBillingCycleAnchor (used by the engine) defaults null to monthly.
    clientCycle: input.clientBillingCycle ?? 'monthly',
  });
  if (intent.status === 'unsupported') {
    throw new ClientCadenceFrequencyNotAllowedError({
      quoteItemName: input.quoteItemName,
      authoredFrequency: intent.authoredFrequency,
      clientBillingCycle: intent.clientCycle,
    });
  }
  return {
    cadence_owner: intent.status === 'choice-required' ? 'contract' : 'client',
    billing_frequency: frequency,
  };
}
