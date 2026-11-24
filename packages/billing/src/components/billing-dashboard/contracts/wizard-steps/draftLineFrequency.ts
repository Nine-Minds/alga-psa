import {
  canonicalCadenceName,
  isSupportedContractCadenceFrequency,
} from '@shared/billingClients/clientCadenceFrequencyRule';

/**
 * A resumed draft whose stored line frequencies are not the client's billing
 * cycle, while the contract still follows that cycle.
 *
 * Resume puts each line's stored frequency back on wizard state and the
 * submission sends it unchanged, so the authoring policy reads it as a
 * requested frequency and refuses the save. The frequency selects are hidden
 * under client cadence, so without this the draft was refused with no control
 * to fix it. The wizard asks instead: bill per client period, or keep the
 * authored frequency on the contract's own schedule.
 */
export type DraftClientCadenceFrequencyDivergence = {
  clientCycle: string;
  /** Distinct canonical frequencies stored on the draft that are not that cycle. */
  authoredFrequencies: string[];
  /** True when contract cadence can schedule every one of them. */
  contractCadenceSupported: boolean;
};

type DraftFrequencyState = {
  cadence_owner?: 'client' | 'contract' | null;
  client_billing_cycle?: string | null;
  /** Template mode asks the same question per template line, in its own step. */
  template_id?: string;
  fixed_lines?: ReadonlyArray<{ billing_frequency?: string; cadence_owner?: string }>;
  hourly_billing_frequency?: string;
  usage_billing_frequency?: string;
};

export function draftClientCadenceFrequencyDivergence(
  data: DraftFrequencyState,
): DraftClientCadenceFrequencyDivergence | null {
  if (data.template_id) return null;
  const clientCycle = canonicalCadenceName(data.client_billing_cycle);
  if (clientCycle === null) return null;

  const authored = [
    ...(data.fixed_lines ?? []).filter((line) => (line.cadence_owner ?? data.cadence_owner ?? 'client') === 'client').map((line) => line.billing_frequency),
    ...(data.cadence_owner === 'contract' ? [] : [data.hourly_billing_frequency, data.usage_billing_frequency]),
  ]
    .map((value) => canonicalCadenceName(value))
    .filter((value): value is string => value !== null && value !== clientCycle);

  const authoredFrequencies = Array.from(new Set(authored));
  if (authoredFrequencies.length === 0) return null;

  return {
    clientCycle,
    authoredFrequencies,
    // Weekly or bi-weekly lines cannot move to the contract's own schedule, so
    // only the per-client-period answer is offered for them.
    contractCadenceSupported: authoredFrequencies.every((frequency) =>
      isSupportedContractCadenceFrequency(frequency),
    ),
  };
}

/** Apply the explicit draft choice to line owners as well as the default. */
export function keepDraftLineFrequenciesOnContractCadence<T extends {
  billing_frequency?: string;
  cadence_owner?: 'client' | 'contract';
}>(data: Omit<DraftFrequencyState, 'fixed_lines'> & { fixed_lines?: readonly T[] }): {
  cadence_owner: 'contract';
  fixed_lines: T[];
} {
  const cycle = canonicalCadenceName(data.client_billing_cycle);
  return {
    cadence_owner: 'contract',
    fixed_lines: (data.fixed_lines ?? []).map((line) => {
      const owner = line.cadence_owner ?? data.cadence_owner ?? 'client';
      const frequency = canonicalCadenceName(line.billing_frequency);
      return {
        ...line,
        // Pin matching client lines to their existing owner when the default
        // changes. Only the divergent lines in the prompt move to contract.
        cadence_owner: owner === 'client' && frequency !== null && frequency !== cycle
          ? 'contract' : owner,
      };
    }),
  };
}
