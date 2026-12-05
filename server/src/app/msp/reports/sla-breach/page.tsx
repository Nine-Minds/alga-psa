import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getCurrentUser, hasPermission } from '@alga-psa/auth';
import { resolveTenantTier } from '@alga-psa/licensing';
import { tierAtLeast } from '@alga-psa/types';
import SlaBreachRateReport from '@alga-psa/sla/components/reports/SlaBreachRateReport';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.reports.slaBreach.title', { defaultValue: 'SLA breach rate' }),
  };
}

/**
 * SLA breach rate by technician and by client. Internal users holding both
 * `reports.read` and `ticket.read` on a Pro-or-better tenant; the actions
 * enforce the same rule for anyone calling them directly.
 */
export default async function SlaBreachReportPage() {
  const currentUser = await getCurrentUser();
  if (!currentUser || currentUser.user_type !== 'internal') {
    notFound();
  }

  const [canReadReports, canReadTickets, tier] = await Promise.all([
    hasPermission(currentUser, 'reports', 'read'),
    hasPermission(currentUser, 'ticket', 'read'),
    resolveTenantTier(currentUser.tenant),
  ]);

  if (!canReadReports || !canReadTickets || !tierAtLeast(tier, 'pro')) {
    notFound();
  }

  return <SlaBreachRateReport />;
}
