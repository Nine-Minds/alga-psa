/** Any wizard line that carries its own billing frequency. */
type AlternateFrequencyLine = { billing_frequency?: string; cadence_owner?: 'client' | 'contract' };

/**
 * The Hourly and Usage steps offer ONE "Alternate Billing Frequency" control
 * for the whole family, but the frequency lives on each line: resume puts every
 * stored line frequency back on its services, and the submission writes THAT
 * value, using the group control only as a fallback.
 *
 * So the control has to show the stored line frequency, and write a choice back
 * onto the lines — otherwise a resumed quarterly line reads "Monthly" in the
 * control and the summary while the save keeps billing it quarterly.
 *
 * Returns undefined when the lines bill on the contract's own frequency, so the
 * control shows its "use the contract frequency" placeholder.
 */
export function alternateLineFrequency(input: {
  /** The explicit group-level choice, once made. */
  groupFrequency?: string;
  contractFrequency: string;
  lines: ReadonlyArray<AlternateFrequencyLine>;
}): string | undefined {
  if (input.groupFrequency !== undefined) return input.groupFrequency;
  const stored = input.lines.find((line) => line.cadence_owner !== 'client' && line.billing_frequency)?.billing_frequency;
  return stored && stored !== input.contractFrequency ? stored : undefined;
}

/**
 * This control is shown under contract cadence. Explicit client-cadence lines
 * keep their own frequency, including when the group choice is cleared. Other
 * lines inherit the contract frequency when the choice is undefined.
 */
export function applyAlternateLineFrequency<T extends AlternateFrequencyLine>(
  lines: readonly T[],
  frequency: string | undefined,
): T[] {
  return lines.map((line) => line.cadence_owner === 'client'
    ? line
    : { ...line, billing_frequency: frequency });
}
