import Reports, { type ReportPermissionGrants } from '@alga-psa/msp-composition/reports/Reports';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getSession } from '@alga-psa/auth';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions/permissionActions';
import { resolveTier } from '@alga-psa/types';
import { getCurrentTenantProduct } from '@/lib/productAccess';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.reports.title', { defaultValue: 'Reports' }),
  };
}

/**
 * Permissions the catalog's per-report rules are drawn from. Checked in one
 * batch so adding a report costs no extra round trip; a report whose rules are
 * not all granted is not listed.
 */
const CATALOG_PERMISSIONS = [
  { resource: 'reports', action: 'read' },
  { resource: 'billing', action: 'read' },
  { resource: 'ticket', action: 'read' },
  { resource: 'inventory', action: 'read' },
];

export default async function ReportsPage() {
  const [session, productCode, permissionResults] = await Promise.all([
    getSession(),
    getCurrentTenantProduct(),
    checkCurrentUserPermissions(CATALOG_PERMISSIONS),
  ]);
  const { tier } = resolveTier(session?.user?.effectiveTier ?? session?.user?.plan);

  // `resource.action` is the catalog's grant key; Reports.tsx is a client
  // boundary, so its own helper cannot be called from here.
  const permissions: ReportPermissionGrants = {};
  for (const result of permissionResults) {
    permissions[`${result.resource}.${result.action}`] = result.granted;
  }

  return <Reports productCode={productCode} tier={tier} permissions={permissions} />;
}
