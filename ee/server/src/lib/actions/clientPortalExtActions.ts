"use server";

import { createTenantKnex } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';

export type ClientPortalMenuItem = {
  id: string;    // registry_id
  label: string; // ui.hooks.clientPortalMenu.label
};

/**
 * Return enabled extension installs for the current tenant that expose a clientPortalMenu hook.
 * Uses Postgres JSON operators to filter on ev.ui.hooks.clientPortalMenu.label.
 * Login only, with no extension:read check: client-portal users need this menu to open extensions.
 */
export const listClientPortalMenuItemsForTenant = withAuth(async (_user, { tenant }): Promise<ClientPortalMenuItem[]> => {
  const { knex } = await createTenantKnex(tenant);

  // Query: enabled installs where extension_version.ui contains hooks.clientPortalMenu.label (non-empty)
  const rows = await tenantDb(knex, tenant).table('tenant_extension_install as ti')
    .join('extension_version as ev', 'ev.id', 'ti.version_id')
    .join('extension_registry as er', 'er.id', 'ti.registry_id')
    .where('ti.is_enabled', true)
    .where('ti.status', 'enabled')
    .whereNotNull('ev.ui')
    .andWhereRaw("(ev.ui::jsonb #> '{hooks,clientPortalMenu,label}') is not null")
    .andWhereRaw("(ev.ui::jsonb #>> '{hooks,clientPortalMenu,label}') <> ''")
    .select({ id: 'er.id' })
    .select(knex.raw("(ev.ui::jsonb #>> '{hooks,clientPortalMenu,label}') as label"));

  // Normalize/validate output types
  return (rows || [])
    .map((r: any) => ({ id: String(r.id), label: String(r.label || '') }))
    .filter((r: any) => r.label.length > 0);
});
