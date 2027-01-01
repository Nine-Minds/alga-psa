"use server";

import { createTenantKnex } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';

export type AppMenuItem = {
  id: string;    // registry_id
  label: string; // ui.hooks.appMenu.label
};

/**
 * Return enabled extension installs for the current tenant that expose an appMenu hook.
 * Uses Postgres JSON operators to filter on ev.ui.hooks.appMenu.label.
 * Login only, with no extension:read check: ordinary staff need this menu to open extensions.
 */
export const listAppMenuItemsForTenant = withAuth(async (user, { tenant }): Promise<AppMenuItem[]> => {
  const { knex } = await createTenantKnex(tenant);
  await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'extension_actions');

  // Query: enabled installs where extension_version.ui contains hooks.appMenu.label (non-empty)
  const rows = await tenantDb(knex, tenant).table('tenant_extension_install as ti')
    .join('extension_version as ev', 'ev.id', 'ti.version_id')
    .join('extension_registry as er', 'er.id', 'ti.registry_id')
    .where('ti.is_enabled', true)
    .whereNotNull('ev.ui')
    .andWhereRaw("(ev.ui::jsonb #> '{hooks,appMenu,label}') is not null")
    .andWhereRaw("(ev.ui::jsonb #>> '{hooks,appMenu,label}') <> ''")
    .select({ id: 'er.id' })
    .select(knex.raw("(ev.ui::jsonb #>> '{hooks,appMenu,label}') as label"));

  // Normalize/validate output types
  return (rows || [])
    .map((r: any) => ({ id: String(r.id), label: String(r.label || '') }))
    .filter((r) => r.label.length > 0);
});
