import { getAdminConnection } from '@alga-psa/db/admin';
import type { TenantDb } from '@alga-psa/db';
import { cleanupExpiredStaging } from './publication';

export async function tenantsWithExpiredExtensionStaging(db: TenantDb): Promise<{ tenant: string }[]> {
  return db
    .unscoped<{ tenant: string }>('extension_bundle_staging', 'Find tenants with expired extension uploads')
    .where('expires_at', '<=', new Date())
    .distinct('tenant');
}

export async function cleanupExtensionStaging(tenant: string): Promise<void> {
  await cleanupExpiredStaging(await getAdminConnection(), tenant);
}
