import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getCurrentUser, hasPermission } from '@alga-psa/auth';
import { resolveTenantTier } from '@alga-psa/licensing';
import { tierAtLeast } from '@alga-psa/types';
import ArAgingReport from '@alga-psa/billing/components/reports/ArAgingReport';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.reports.arAging.title', { defaultValue: 'AR aging' }),
  };
}

/**
 * AR aging per client. Internal users holding both `reports.read` and
 * `billing.read` on a Pro-or-better tenant; anything else is a 404, and the
 * action enforces the same rule for anyone calling it directly.
 */
export default async function ArAgingReportPage() {
  const currentUser = await getCurrentUser();
  if (!currentUser || currentUser.user_type !== 'internal') {
    notFound();
  }

  const [canReadReports, canReadBilling, tier] = await Promise.all([
    hasPermission(currentUser, 'reports', 'read'),
    hasPermission(currentUser, 'billing', 'read'),
    resolveTenantTier(currentUser.tenant),
  ]);

  if (!canReadReports || !canReadBilling || !tierAtLeast(tier, 'pro')) {
    notFound();
  }

  return <ArAgingReport />;
}
