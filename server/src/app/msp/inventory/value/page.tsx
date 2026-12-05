import { InventoryValueReport } from '@alga-psa/inventory/components';
import { getCurrentUser, hasPermission } from '@alga-psa/auth';
import { resolveTenantTier } from '@alga-psa/licensing';
import { tierAtLeast } from '@alga-psa/types';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.inventory.value.title', { defaultValue: 'Inventory Value' }),
  };
}

/**
 * Inventory value at cost. Internal users holding both `reports.read` and
 * `inventory.read`; the action enforces the same rule for anyone calling it
 * directly.
 */
export default async function InventoryValueReportPage() {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/inventory/value', scope: 'msp' });
  if (boundary) {
    return boundary;
  }

  const currentUser = await getCurrentUser();
  if (!currentUser) {
    redirect('/auth/msp/signin');
  }
  if (currentUser.user_type !== 'internal') {
    notFound();
  }

  const [canReadReports, canReadInventory, tier] = await Promise.all([
    hasPermission(currentUser, 'reports', 'read'),
    hasPermission(currentUser, 'inventory', 'read'),
    resolveTenantTier(currentUser.tenant),
  ]);

  if (!canReadReports || !canReadInventory || !tierAtLeast(tier, 'solo')) {
    notFound();
  }

  return <InventoryValueReport />;
}

export const dynamic = 'force-dynamic';
