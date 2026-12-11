/**
 * How a number off a Yeastar trunk is read into E.164.
 *
 * Imported from the pure leaf of the telephony package rather than its index:
 * the event mappers must stay free of the ingestion graph.
 */
import { normalizeToE164, stripExtension, toDigits } from '@alga-psa/telephony/lib/phoneNumbers';

/**
 * The PBX hands trunk numbers as bare digits, with no `+` and no country
 * context of its own.
 *
 * The tenant's own numbering plan is the right reading for a number dialled on
 * the handset, so it is tried first. It is not a safe *preference*, though:
 * libphonenumber reads "15552468135" as a possible German mobile
 * (+4915552468135), so a German tenant's PBX that reports the digits of a US
 * call would otherwise be filed on the wrong party. That case is settled
 * upstream by the dial memory (see dialMemory.ts), which knows the E.164
 * AlgaPSA actually dialled.
 *
 * Only when the tenant's plan cannot read the value at all — an unconfigured
 * tenant country, or digits no national plan accepts — are the digits taken as
 * already international, which beats dropping the number and losing the call
 * to manual attribution.
 */
export function readYeastarNumber(
  raw: string | null | undefined,
  defaultCountryCode: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;

  const national = normalizeToE164(raw, { defaultCountryCode });
  if (national) return national;

  const digits = toDigits(stripExtension(raw));
  return digits ? normalizeToE164(`+${digits}`) : null;
}
