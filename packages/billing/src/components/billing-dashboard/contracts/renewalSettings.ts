import { getDefaultBillingSettings } from '@alga-psa/billing/actions/billingSettingsActions';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ContractWizardData } from './ContractWizard';

/**
 * Renewal mode and notice period as the contract wizard shows them, validates
 * them and saves them. All three go through `resolveRenewalSettings`, so what is
 * on screen is what gets stored.
 */

export type RenewalField = 'renewal_mode' | 'notice_period_days';

export interface RenewalDefaults {
  renewal_mode: NonNullable<ContractWizardData['renewal_mode']>;
  notice_period_days: number;
}

export const FALLBACK_RENEWAL_DEFAULTS: RenewalDefaults = {
  renewal_mode: 'manual',
  notice_period_days: 30,
};

export async function loadTenantRenewalDefaults(): Promise<RenewalDefaults> {
  try {
    const settings = await getDefaultBillingSettings();
    if (!isActionMessageError(settings) && !isActionPermissionError(settings)) {
      return {
        renewal_mode: settings.defaultRenewalMode ?? FALLBACK_RENEWAL_DEFAULTS.renewal_mode,
        notice_period_days:
          settings.defaultNoticePeriodDays ?? FALLBACK_RENEWAL_DEFAULTS.notice_period_days,
      };
    }
  } catch (error) {
    console.warn('Failed to load tenant renewal defaults for the contract wizard', error);
  }
  return FALLBACK_RENEWAL_DEFAULTS;
}

/**
 * `notice_period_days` is undefined only when the contract overrides the
 * defaults and its notice field is empty.
 */
export function resolveRenewalSettings(
  data: ContractWizardData,
  defaults: RenewalDefaults,
): { renewal_mode: RenewalDefaults['renewal_mode']; notice_period_days?: number } {
  if (data.use_tenant_renewal_defaults ?? true) {
    return defaults;
  }
  const inherited = data.renewal_inherited_fields ?? [];
  return {
    renewal_mode: inherited.includes('renewal_mode')
      ? defaults.renewal_mode
      : data.renewal_mode ?? defaults.renewal_mode,
    notice_period_days: inherited.includes('notice_period_days')
      ? defaults.notice_period_days
      : data.notice_period_days,
  };
}

/**
 * The update that turns tenant defaults off for this contract, applying
 * `change`. Fields the user has not set keep following the tenant default, also
 * when the defaults finish loading after the edit.
 */
export function overrideRenewalDefaults(
  data: ContractWizardData,
  change: Partial<Pick<ContractWizardData, RenewalField>> = {},
): Partial<ContractWizardData> {
  const inherited: RenewalField[] = (data.use_tenant_renewal_defaults ?? true)
    ? ['renewal_mode', 'notice_period_days']
    : data.renewal_inherited_fields ?? [];
  return {
    ...change,
    use_tenant_renewal_defaults: false,
    renewal_inherited_fields: inherited.filter((field) => !(field in change)),
  };
}
