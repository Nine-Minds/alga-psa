import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { isClientUserType, TIER_FEATURES } from '@alga-psa/types';
import { assertTenantTierAccess, TierAccessError } from '@alga-psa/licensing';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { ServiceSummaryReport } from '@alga-psa/client-portal/components';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.reports.title', { defaultValue: 'Reports' }),
  };
}

/**
 * The client portal Reports section. Three independent gates, all enforced
 * here as well as inside the action: a client-portal user, the portal-only
 * `client_report:read` grant together with a report the MSP switched on
 * (`hasReportAccess`), and a tenant tier that includes the feature.
 */
export default async function ClientPortalServiceSummaryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getCurrentUser();
  if (!user || !isClientUserType(user.user_type)) {
    redirect('/client-portal/dashboard');
  }

  const permissions = await checkClientPortalPermissions();
  if (!permissions.hasServiceSummaryReportAccess) {
    redirect('/client-portal/dashboard');
  }

  try {
    await assertTenantTierAccess(user.tenant, TIER_FEATURES.CLIENT_SERVICE_SUMMARY);
  } catch (error) {
    if (error instanceof TierAccessError) {
      redirect('/client-portal/dashboard');
    }
    throw error;
  }

  const query = await searchParams;
  const day = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const days = Number(query.days);
  const range = day(query.from) && day(query.to) ? { from: query.from, to: query.to } : days === 7 || days === 30 ? days : 90;
  return <ServiceSummaryReport hasServiceSummaryReportAccess={permissions.hasServiceSummaryReportAccess} initialRange={range} />;
}
