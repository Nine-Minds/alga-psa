/** Resolve a wizard line without applying a contract group override to client cadence. */
export function wizardLineBillingFrequency(
  line: { cadence_owner?: string | null; billing_frequency?: string | null },
  defaults: {
    cadenceOwner?: string | null;
    clientBillingCycle?: string | null;
    groupFrequency?: string | null;
    contractFrequency?: string | null;
  },
): string | null | undefined {
  if (line.billing_frequency != null) return line.billing_frequency;
  return (line.cadence_owner ?? defaults.cadenceOwner ?? 'client') === 'client'
    ? defaults.clientBillingCycle ?? defaults.contractFrequency
    : defaults.groupFrequency ?? defaults.contractFrequency;
}
