'use server';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { dashboardExternalPagesSchema, readDashboardExternalPages, type DashboardExternalPage } from '../dashboard/externalPages';

const SETTING_NAME = 'dashboardExternalPages';

export const getDashboardExternalPages = withAuth(async (user, { tenant }): Promise<DashboardExternalPage[]> => {
  const { knex } = await createTenantKnex();
  const row = await tenantDb(knex, tenant).table('user_preferences')
    .where({ user_id: user.user_id, setting_name: SETTING_NAME }).first('setting_value');
  return readDashboardExternalPages(row?.setting_value);
});

export const saveDashboardExternalPages = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = dashboardExternalPagesSchema.safeParse(input);
  if (!parsed.success) return { success: false as const, error: 'Enter up to five pages with a title and an HTTPS URL without credentials.' };
  const { knex } = await createTenantKnex();
  const now = new Date();
  // Preferences are private to the authenticated user and tenant. Never fetch
  // the configured URLs on the server or attach integration credentials.
  await tenantDb(knex, tenant).table('user_preferences').insert({
    tenant, user_id: user.user_id, setting_name: SETTING_NAME,
    setting_value: JSON.stringify(parsed.data), updated_at: now,
  }).onConflict(['tenant', 'user_id', 'setting_name']).merge({ setting_value: JSON.stringify(parsed.data), updated_at: now });
  return { success: true as const, pages: parsed.data };
});
