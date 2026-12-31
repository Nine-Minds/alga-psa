/**
 * Whether the charge is deliberately non-taxable by configuration.
 *
 * A service with no `tax_rate_id` is *unconfigured*, not exempt:
 * `getTaxInfoFromService` reports `isTaxable: false` for both, so that value
 * cannot tell them apart. The only deliberate exemption available on the
 * recurring/fixed/usage/bucket/time paths is the billing profile's (or, when
 * the profile inherits, the client's) tax-exempt setting. Under delegated tax
 * the invoice persists `tax_treatment = 'non_taxable'` only for charges that
 * carry `non_taxable_explicit: true`; every other no-rate charge stays taxable
 * so the accounting system calculates it.
 *
 * Returns a spread fragment so charges that are not exempt keep their shape.
 */
export function explicitNonTaxableFields(
  taxPorts: { isTaxExemptForProfile(billingProfileId: string | null | undefined): boolean },
  billingProfileId: string | null | undefined,
): { non_taxable_explicit?: true } {
  return taxPorts.isTaxExemptForProfile(billingProfileId) ? { non_taxable_explicit: true } : {};
}
