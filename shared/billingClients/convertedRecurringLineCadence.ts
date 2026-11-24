import type { CadenceOwner } from '@alga-psa/types';

import {
  canonicalCadenceName,
  ClientCadenceFrequencyNotAllowedError,
  isSupportedContractCadenceFrequency,
  unsupportedContractCadenceFrequencyMessage,
} from './clientCadenceFrequencyRule';

export type ConvertedRecurringLineIntent = {
  quotedBillingFrequency: string | null | undefined;
  /**
   * True when the quoted price is a price PER PERIOD (a fixed or product
   * recurring item). An hourly or usage item is priced per hour or per unit, so
   * its frequency says only how often the arrears charge is invoiced and never
   * decides where the contract bills.
   */
  pricedPerPeriod: boolean;
};

export type ConvertedContractCadence = {
  cadenceOwner: CadenceOwner;
  /** The frequency to store per input line, in input order. */
  billingFrequencies: string[];
  /** The frequency the contract header records. */
  headerBillingFrequency: string;
};

/**
 * One cadence decision for the WHOLE converted contract.
 *
 * Per-line decisions produced contracts with mixed cadence owners, and the
 * wizard cannot hold that: it has a single cadence owner, so re-projecting such
 * a draft differs from what is stored and resume refuses it. A quote that mixes
 * matching and divergent items (monthly services plus an annual licence for a
 * monthly client) must still be editable, so the whole contract takes one owner.
 *
 * - Every per-period price already on the client's cycle: bill on the client's
 *   schedule, every line stored with that cycle.
 * - A per-period price on another cadence: the quote priced a period, so the
 *   whole contract bills on its OWN schedule, each per-period line at its quoted
 *   frequency and the hourly/usage lines invoicing on the client's cycle length.
 *
 * @throws ClientCadenceFrequencyNotAllowedError when that move would need a
 * frequency the contract's own schedule cannot bill (weekly, bi-weekly). The
 * conversion fails cleanly and the quote stays unconverted.
 */
export function resolveConvertedContractCadence(input: {
  lines: readonly ConvertedRecurringLineIntent[];
  clientBillingCycle: string | null | undefined;
}): ConvertedContractCadence {
  const clientCycle = canonicalCadenceName(input.clientBillingCycle);
  const quotedFrequencies = input.lines.map(
    (line) => canonicalCadenceName(line.quotedBillingFrequency) ?? 'monthly',
  );

  // No known client cycle: keep the quoted frequencies on the storage default,
  // exactly as conversion behaved before.
  if (clientCycle === null) {
    return {
      cadenceOwner: 'client',
      billingFrequencies: quotedFrequencies,
      headerBillingFrequency: quotedFrequencies[0] ?? 'monthly',
    };
  }

  const divergentPricedFrequencies = input.lines
    .map((line, index) => ({ line, frequency: quotedFrequencies[index] }))
    .filter(({ line, frequency }) => line.pricedPerPeriod && frequency !== clientCycle)
    .map(({ frequency }) => frequency);

  if (divergentPricedFrequencies.length === 0) {
    return {
      cadenceOwner: 'client',
      billingFrequencies: input.lines.map(() => clientCycle),
      headerBillingFrequency: clientCycle,
    };
  }

  const billingFrequencies = input.lines.map((line, index) =>
    line.pricedPerPeriod ? quotedFrequencies[index] : clientCycle,
  );
  // Nothing is written on a cadence that cannot schedule one of these: a
  // weekly quoted price, or a weekly client whose usage lines would move with it.
  const unschedulable = billingFrequencies.find(
    (frequency) => !isSupportedContractCadenceFrequency(frequency),
  );
  if (unschedulable) {
    throw new ClientCadenceFrequencyNotAllowedError({
      authoredFrequency: unschedulable,
      clientBillingCycle: clientCycle,
      message: unsupportedContractCadenceFrequencyMessage(unschedulable, clientCycle),
    });
  }

  return {
    cadenceOwner: 'contract',
    billingFrequencies,
    headerBillingFrequency: billingFrequencies[0] ?? divergentPricedFrequencies[0],
  };
}
