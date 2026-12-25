import type { TFunction } from 'i18next';

// `t` must be bound to msp/billing-settings. Stored codes stay untouched; an unknown code is shown as it is.
export function costSourceLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'provider_api':
      return t('marketplace.costSources.provider_api', { defaultValue: 'Provider API' });
    case 'csv_import':
      return t('marketplace.costSources.csv_import', { defaultValue: 'CSV import' });
    case 'statement':
      return t('marketplace.costSources.statement', { defaultValue: 'Statement' });
    case 'manual':
      return t('marketplace.costSources.manual', { defaultValue: 'Manual' });
    default:
      return value;
  }
}
