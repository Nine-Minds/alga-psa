'use server';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import { isLicensedUserType, type IUserWithRoles } from '@alga-psa/types';
import { getProductPrincipal } from '@/lib/productAccess';
import { resolveProductRouteBehavior } from '@/lib/productSurfaceRegistry';
import { overview, type DashboardSnapshot, type ViewInput } from '@/lib/operationsDashboard/model';
import { deleteView, listViews, saveView } from '@/lib/operationsDashboard/views';
import { readMetrics } from '@/lib/operationsDashboard/metrics';

async function assertDashboardPermission(tenant: string, user: IUserWithRoles) {
  if (!isLicensedUserType(user.user_type) ||
    resolveProductRouteBehavior(await getProductPrincipal(tenant, user.user_id), '/msp/operations') !== 'allowed') {
    throw new Error('Dashboard access denied');
  }
}

export const loadDashboard = withAuth(async (user, { tenant }, viewId: string): Promise<DashboardSnapshot> => {
  await assertDashboardPermission(tenant, user);
  const { knex } = await createTenantKnex();
  const views = await listViews(knex, tenant, user.user_id);
  const selected = views.find(view => view.id === viewId);
  const now = new Date();
  const metrics = await readMetrics(knex, tenant, user, selected?.layout ?? overview, now);
  return { views, selectedId: selected?.id ?? '', ...metrics, asOf: now.toISOString() };
});

export const saveDashboardView = withAuth(async (user, { tenant }, input: ViewInput) => {
  await assertDashboardPermission(tenant, user);
  const { knex } = await createTenantKnex();
  return saveView(knex, tenant, user.user_id, input);
});

export const deleteDashboardView = withAuth(async (user, { tenant }, id: string) => {
  await assertDashboardPermission(tenant, user);
  const { knex } = await createTenantKnex();
  return deleteView(knex, tenant, user.user_id, id);
});
