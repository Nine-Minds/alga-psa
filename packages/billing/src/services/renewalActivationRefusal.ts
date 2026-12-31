/**
 * The refusals of a renewal activation, with no database dependency, so the error mappers
 * that run in client bundles (`contractWizardActionErrors`, imported by ContractWizard)
 * can read them without dragging `@alga-psa/db` — and knex — into the browser.
 *
 * The behaviour lives in `renewalActivationService`, which throws these.
 */

export type RenewalActivationRefusalCode =
  | 'successor_starts_before_source_start'
  | 'source_invoiced_past_boundary'
  | 'ambiguous_source_assignment'
  | 'conflicting_successor';

/**
 * A refusal the operator has to act on (adjust the draft's dates), not a bug: it carries a
 * code, the i18n key of its message and that message's parameters, so every caller — the
 * two UI actions, the wizard and both REST endpoints — can report it in the place the user
 * acted, translated, instead of leaking a raw English string or a 500.
 */
export class RenewalActivationError extends Error {
  readonly code: RenewalActivationRefusalCode;
  readonly translationKey: string;
  readonly params: Record<string, string>;

  constructor(
    code: RenewalActivationRefusalCode,
    message: string,
    translationKey: string,
    params: Record<string, string>,
  ) {
    super(message);
    this.name = 'RenewalActivationError';
    this.code = code;
    this.translationKey = translationKey;
    this.params = params;
  }
}

/** The action-error shape of a renewal-activation refusal; null for anything else. */
export function describeRenewalActivationRefusal(
  error: unknown,
): { message: string; translationKey: string; params: Record<string, string> } | null {
  if (!(error instanceof RenewalActivationError)) return null;
  return { message: error.message, translationKey: error.translationKey, params: error.params };
}
