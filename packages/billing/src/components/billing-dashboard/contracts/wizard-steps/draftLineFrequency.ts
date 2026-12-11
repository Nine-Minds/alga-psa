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

/** Any line kind that carries its own schedule on wizard state. */
type DraftFrequencyLine = { billing_frequency?: string; cadence_owner?: string };

type DraftFrequencyState = {
  cadence_owner?: 'client' | 'contract' | null;
  client_billing_cycle?: string | null;
  /** Template mode asks the same question per template line, in its own step. */
  template_id?: string;
  fixed_lines?: ReadonlyArray<DraftFrequencyLine>;
  /**
   * Prepaid Block lines carry their own schedule too, and their editor has no
   * cadence or frequency control, so a resumed divergent block can only be
   * answered here.
   */
  prepaid_block_drafts?: ReadonlyArray<DraftFrequencyLine>;
  /**
   * Hourly and Usage services carry the frequency of the line they came from,
   * and the submission writes THAT value (the group selects below are only its
   * fallback), so a resumed divergent one has to be answered here too.
   */
  hourly_services?: ReadonlyArray<DraftFrequencyLine>;
  usage_services?: ReadonlyArray<DraftFrequencyLine>;
  hourly_billing_frequency?: string;
  usage_billing_frequency?: string;
};

export function draftClientCadenceFrequencyDivergence(
  data: DraftFrequencyState,
): DraftClientCadenceFrequencyDivergence | null {
  if (data.template_id) return null;
  const clientCycle = canonicalCadenceName(data.client_billing_cycle);
  if (clientCycle === null) return null;

  const clientCadenceFrequencies = (lines: ReadonlyArray<DraftFrequencyLine> | undefined) =>
    (lines ?? [])
      .filter((line) => (line.cadence_owner ?? data.cadence_owner ?? 'client') === 'client')
      .map((line) => line.billing_frequency);

  const authored = [
    ...clientCadenceFrequencies(data.fixed_lines),
    ...clientCadenceFrequencies(data.prepaid_block_drafts),
    ...clientCadenceFrequencies(data.hourly_services),
    ...clientCadenceFrequencies(data.usage_services),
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

type OwnedDraftLine = { billing_frequency?: string; cadence_owner?: 'client' | 'contract' };

/** Apply the explicit draft choice to line owners as well as the default. */
export function keepDraftLineFrequenciesOnContractCadence<
  T extends OwnedDraftLine,
  B extends OwnedDraftLine,
  H extends OwnedDraftLine,
  U extends OwnedDraftLine,
>(data: Omit<DraftFrequencyState, 'fixed_lines' | 'prepaid_block_drafts' | 'hourly_services' | 'usage_services'> & {
  fixed_lines?: readonly T[];
  prepaid_block_drafts?: readonly B[];
  hourly_services?: readonly H[];
  usage_services?: readonly U[];
}): {
  cadence_owner: 'contract';
  fixed_lines: T[];
  prepaid_block_drafts?: B[];
  hourly_services?: H[];
  usage_services?: U[];
} {
  const cycle = canonicalCadenceName(data.client_billing_cycle);
  // Pin matching client lines to their existing owner when the default changes.
  // Only the divergent lines in the prompt move to contract.
  const moveDivergentLineToContractCadence = <L extends OwnedDraftLine>(line: L): L => {
    const owner = line.cadence_owner ?? data.cadence_owner ?? 'client';
    const frequency = canonicalCadenceName(line.billing_frequency);
    return {
      ...line,
      cadence_owner: owner === 'client' && frequency !== null && frequency !== cycle
        ? 'contract' : owner,
    };
  };
  return {
    cadence_owner: 'contract',
    fixed_lines: (data.fixed_lines ?? []).map(moveDivergentLineToContractCadence),
    // A Prepaid Block entry states its own schedule, so the contract-wide answer
    // alone would leave it on the client's schedule at its authored frequency.
    ...(data.prepaid_block_drafts
      ? { prepaid_block_drafts: data.prepaid_block_drafts.map(moveDivergentLineToContractCadence) }
      : {}),
    // Resumed Hourly and Usage services carry their line's own owner and
    // frequency, and the submission reads those first.
    ...(data.hourly_services
      ? { hourly_services: data.hourly_services.map(moveDivergentLineToContractCadence) }
      : {}),
    ...(data.usage_services
      ? { usage_services: data.usage_services.map(moveDivergentLineToContractCadence) }
      : {}),
  };
}

/**
 * The other answer: dropping the authored frequencies leaves the submission
 * with nothing to request, so each line is written with the cycle the engine
 * actually bills on. Lines already on the contract's own schedule keep theirs.
 */
export function clearDraftLineFrequencies<
  T extends OwnedDraftLine,
  B extends OwnedDraftLine,
  H extends OwnedDraftLine,
  U extends OwnedDraftLine,
>(data: {
  fixed_lines?: readonly T[];
  prepaid_block_drafts?: readonly B[];
  hourly_services?: readonly H[];
  usage_services?: readonly U[];
}): {
  hourly_billing_frequency: undefined;
  usage_billing_frequency: undefined;
  fixed_lines: T[];
  prepaid_block_drafts?: B[];
  hourly_services?: H[];
  usage_services?: U[];
} {
  const clearClientCadenceFrequency = <L extends OwnedDraftLine>(line: L): L =>
    line.cadence_owner === 'contract' || line.billing_frequency === undefined
      ? line
      : { ...line, billing_frequency: undefined };
  return {
    hourly_billing_frequency: undefined,
    usage_billing_frequency: undefined,
    fixed_lines: (data.fixed_lines ?? []).map(clearClientCadenceFrequency),
    // A Prepaid Block entry states its own frequency and its editor offers no
    // control for it, so the answer has to reach it from here too.
    ...(data.prepaid_block_drafts
      ? { prepaid_block_drafts: data.prepaid_block_drafts.map(clearClientCadenceFrequency) }
      : {}),
    // Hourly and Usage services carry their line's stored frequency, which the
    // submission writes ahead of the group selects cleared above.
    ...(data.hourly_services
      ? { hourly_services: data.hourly_services.map(clearClientCadenceFrequency) }
      : {}),
    ...(data.usage_services
      ? { usage_services: data.usage_services.map(clearClientCadenceFrequency) }
      : {}),
  };
}
