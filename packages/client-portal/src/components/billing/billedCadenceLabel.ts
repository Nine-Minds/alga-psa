/** The `t` of the component that renders the label; namespace `features/billing`. */
type TranslateCadence = (key: string, options: { defaultValue: string }) => string;

/**
 * The cadence a customer is billed on, in the customer's language.
 *
 * Reads `features/billing`'s `enums.billingFrequency`, the only group that
 * carries a label for every client billing cycle. The legacy `frequency.*`
 * group has monthly, quarterly, annual, weekly and biweekly only, so a line on
 * a bi-weekly, semi-annual or annual client printed the raw token.
 */
export function formatBilledCadence(t: TranslateCadence, cadence: string): string {
  return t(`enums.billingFrequency.${cadence}`, {
    defaultValue: cadence
      .split('-')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join('-'),
  });
}
