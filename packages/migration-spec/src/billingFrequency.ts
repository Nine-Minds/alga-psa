/** The contract cadences Alga can store and offer in the contract wizard. */
export type AmpContractBillingFrequency = 'weekly' | 'monthly' | 'quarterly' | 'annually';

const SOURCE_FREQUENCIES: ReadonlyMap<string, AmpContractBillingFrequency> = new Map([
  ['week', 'weekly'], ['weekly', 'weekly'], ['1 week', 'weekly'],
  ['month', 'monthly'], ['monthly', 'monthly'], ['1 month', 'monthly'],
  ['quarter', 'quarterly'], ['quarterly', 'quarterly'], ['1 quarter', 'quarterly'], ['3 months', 'quarterly'],
  ['year', 'annually'], ['yearly', 'annually'], ['1 year', 'annually'], ['12 months', 'annually'],
  ['annual', 'annually'], ['annually', 'annually'],
]);

/**
 * Map a source cadence ("Yearly", "Every 3 months") to a supported one. Returns
 * undefined for cadences Alga contracts cannot hold, such as semi-annual.
 */
export function normalizeContractBillingFrequency(
  value: string | null | undefined,
): AmpContractBillingFrequency | undefined {
  const words = (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return SOURCE_FREQUENCIES.get(words.replace(/^(?:every|each|per) /, ''));
}
