'use server'

import { tenantDb } from '@alga-psa/db';
import { hasPermission, withAuth } from '@alga-psa/auth';
import { getAdminConnection } from '@alga-psa/db/admin';
import type { Knex } from 'knex';
import { computeDomain, enqueueProvisioningWorkflow } from '@ee/lib/extensions/runtime/provision';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';

const EXTENSION_REGISTRY_GLOBAL_TENANT = '__extension_registry_global__';

export interface InstallInfo {
  install_id: string;
  runner_domain: string | null;
  runner_status: any;
  tenant_id: string;
  content_hash?: string | null;
  version_id?: string | null;
}

// Accepts only registryId (v2). Classic extension id is not supported.
// Login only, with no extension:read check: ordinary staff and client-portal users need this to open extensions.
export const getInstallInfo = withAuth(async (user, { tenant }, registryId: string): Promise<InstallInfo | null> => {
  await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'extension_actions');
  const adminDb: Knex = await getAdminConnection();
  const reg = await tenantDb(adminDb, EXTENSION_REGISTRY_GLOBAL_TENANT).table('extension_registry')
    .where({ id: registryId })
    .first(['id']);
  if (!reg) return null;

  // Join with extension_bundle to get content_hash for Docker backend
  const result = await tenantDb(adminDb, tenant).table('tenant_extension_install as ti')
    .leftJoin('extension_bundle as eb', 'eb.version_id', 'ti.version_id')
    .where({ 'ti.registry_id': registryId })
    .orderBy('eb.created_at', 'desc')
    .first([
      'ti.id as install_id',
      'ti.runner_domain',
      'ti.runner_status',
      'ti.version_id',
      'eb.content_hash'
    ]);

  if (!result) return null;
  return {
    install_id: (result as any).install_id,
    runner_domain: (result as any).runner_domain || null,
    runner_status: (result as any).runner_status || { state: 'pending' },
    tenant_id: tenant,
    content_hash: (result as any).content_hash || null,
    version_id: (result as any).version_id || null,
  };
});

// Accepts only registryId (v2). Classic extension id is not supported.
export const reprovisionExtension = withAuth(async (user, { tenant }, registryId: string): Promise<{ domain: string }> => {
  if (user.user_type === 'client' || !(await hasPermission(user, 'extension', 'write'))) {
    throw new Error('Insufficient permissions');
  }
  await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'extension_actions');
  const adminDb: Knex = await getAdminConnection();
  const reg = await tenantDb(adminDb, EXTENSION_REGISTRY_GLOBAL_TENANT).table('extension_registry')
    .where({ id: registryId })
    .first(['id']);
  if (!reg) throw new Error('Registry not found');
  const install = await tenantDb(adminDb, tenant).table('tenant_extension_install')
    .where({ registry_id: registryId })
    .first(['id', 'runner_domain']);
  if (!install) throw new Error('Install not found');
  const domain = computeDomain(tenant, registryId);
  await tenantDb(adminDb, tenant).table('tenant_extension_install')
    .where({ id: install.id })
    .update({
      runner_domain: domain,
      runner_status: JSON.stringify({ state: 'provisioning', message: 'Enqueued domain provisioning' }),
      updated_at: adminDb.fn.now(),
    });
  await enqueueProvisioningWorkflow({ tenantId: tenant, extensionId: registryId, installId: install.id }).catch(() => {});
  return { domain };
});
