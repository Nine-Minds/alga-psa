'use server'

import { createTenantKnex } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import { getSession } from '@alga-psa/auth';
import { getAdminConnection } from '@alga-psa/db/admin';
import type { Knex } from 'knex';
import { computeDomain, enqueueProvisioningWorkflow } from '@ee/lib/extensions/runtime/provision';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';
import { isBundleRowTrusted, latestBundleRow } from '../extensions/bundles/loadPolicy';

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
export async function getInstallInfo(registryId: string): Promise<InstallInfo | null> {
  const { tenant } = await createTenantKnex();
  if (!tenant) throw new Error('Tenant not found');
  await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: (await getSession())?.user?.id }, 'extension_actions');
  const adminDb: Knex = await getAdminConnection();
  const reg = await tenantDb(adminDb, EXTENSION_REGISTRY_GLOBAL_TENANT).table('extension_registry')
    .where({ id: registryId })
    .first(['id']);
  if (!reg) return null;

  const result = await tenantDb(adminDb, tenant).table('tenant_extension_install as ti')
    .where({ 'ti.registry_id': registryId })
    .first([
      'ti.id as install_id',
      'ti.runner_domain',
      'ti.runner_status',
      'ti.version_id',
    ]);

  if (!result) return null;

  // content_hash feeds the extension iframe for the Docker backend
  const versionId = (result as any).version_id;
  const bundle = await latestBundleRow(adminDb, tenant, versionId);
  const trusted = await isBundleRowTrusted(adminDb, tenant, versionId, bundle);
  return {
    install_id: (result as any).install_id,
    runner_domain: (result as any).runner_domain || null,
    runner_status: (result as any).runner_status || { state: 'pending' },
    tenant_id: tenant,
    content_hash: (trusted && bundle?.content_hash) || null,
    version_id: (result as any).version_id || null,
  };
}

// Accepts only registryId (v2). Classic extension id is not supported.
export async function reprovisionExtension(registryId: string): Promise<{ domain: string }> {
  const { tenant } = await createTenantKnex();
  if (!tenant) throw new Error('Tenant not found');
  await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: (await getSession())?.user?.id }, 'extension_actions');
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
}
