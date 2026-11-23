import type { CadenceOwner } from '@alga-psa/types';

import {
  canonicalCadenceName,
  ClientCadenceFrequencyNotAllowedError,
  isSupportedContractCadenceFrequency,
  unsupportedContractCadenceFrequencyMessage,
} from './clientCadenceFrequencyRule';

export type ConvertedRecurringLineCadence = {
  cadence_owner: CadenceOwner;
  billing_frequency: string;
};

/**
 * The cadence a quote item becomes when a quote is converted to a contract.
 *
 * A quoted price is a price PER QUOTED PERIOD, so the converted line must bill
 * on that period. Under client cadence the engine ignores the line frequency and
 * bills every client period, which would turn a quarterly 900.00 item into
 * 900.00 a month — so a divergent quoted frequency routes to the contract's own
 * cadence instead of being silently normalized.
 *
 * Deliberately standalone (no DB, no logger) and called from BOTH conversion
 * implementations — `quoteConversionService` and the workflow copy in
 * `crmWorkerDal` — so the rule exists exactly once, and so the shared
 * conversion builder can adopt it unchanged.
 *
 * @throws ClientCadenceFrequencyNotAllowedError when the quoted frequency is
 * neither the client's cycle nor schedulable on contract cadence (weekly,
 * bi-weekly). The conversion fails cleanly and the quote stays unconverted.
 */
export function resolveConvertedRecurringLineCadence(input: {
  quotedBillingFrequency: string | null | undefined;
  clientBillingCycle: string | null | undefined;
}): ConvertedRecurringLineCadence {
  const quoted = canonicalCadenceName(input.quotedBillingFrequency) ?? 'monthly';
  const clientCycle = canonicalCadenceName(input.clientBillingCycle);

  // No known client cycle: keep the quoted frequency and leave the line on the
  // storage default (client cadence), exactly as conversion behaved before.
  if (clientCycle === null || quoted === clientCycle) {
    return { cadence_owner: 'client', billing_frequency: clientCycle ?? quoted };
  }

  if (!isSupportedContractCadenceFrequency(quoted)) {
    throw new ClientCadenceFrequencyNotAllowedError({
      authoredFrequency: quoted,
      clientBillingCycle: clientCycle,
      message: unsupportedContractCadenceFrequencyMessage(quoted, clientCycle),
    });
  }

  // The quoted price is per quoted period: bill it on the contract's own
  // schedule so the customer is charged what the quote said.
  return { cadence_owner: 'contract', billing_frequency: quoted };
}
