import type { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type TranslateFn = ReturnType<typeof useTranslation>['t'];

/** Stored subscription status codes, shown in the reader's language ('msp/account'). */
export function subscriptionStatusLabel(t: TranslateFn, status: string): string {
  const labels: Record<string, string> = {
    none: t('aiUsage.status.none', { defaultValue: 'None' }),
    active: t('aiUsage.status.active', { defaultValue: 'Active' }),
    trialing: t('aiUsage.status.trialing', { defaultValue: 'Trialing' }),
    past_due: t('aiUsage.status.pastDue', { defaultValue: 'Past due' }),
    canceled: t('aiUsage.status.canceled', { defaultValue: 'Canceled' }),
    unpaid: t('aiUsage.status.unpaid', { defaultValue: 'Unpaid' }),
  };
  return labels[status] ?? status;
}
