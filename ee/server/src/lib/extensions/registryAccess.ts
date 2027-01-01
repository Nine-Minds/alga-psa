import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createS3BundleStore } from '../storage/bundles/s3-bundle-store';
import { isValidSha256Hash } from '../storage/bundles/types';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * May the tenant see and install versions of this entry: it owns the entry, or the entry has no owner and
 * the tenant already has it installed. Callers answer a refusal exactly like an unknown id.
 */
export async function callerMayUseRegistryEntry(db: Knex, tenant: string, registryId: string): Promise<boolean> {
  if (!UUID_PATTERN.test(registryId)) return false;
  const scoped = tenantDb(db, tenant);
  const entry = await scoped.table('extension_registry').where({ id: registryId }).first(['owner_tenant_id']);
  if (!entry) return false;
  if (entry.owner_tenant_id !== null) return entry.owner_tenant_id === tenant;
  const install = await scoped.table('tenant_extension_install').where({ registry_id: registryId }).first(['id']);
  return Boolean(install);
}

/** Storage could not say whether the package is there; not the same as a missing package. */
export class ExtensionBundleCheckError extends Error {
  constructor(cause: unknown) {
    super('Could not check the extension package in storage', { cause });
    this.name = 'ExtensionBundleCheckError';
  }
}

/** Does the tenant hold its own copy of the package this version runs from? */
export async function hasOwnBundleCopy(db: Knex, tenant: string, registryId: string, versionId: string): Promise<boolean> {
  // The bundle the runtime would load: newest first.
  const bundle = await tenantDb(db, tenant).table('extension_bundle')
    .where({ version_id: versionId })
    .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'content_hash', order: 'desc' }])
    .first(['content_hash']);
  const hash = String(bundle?.content_hash ?? '').replace(/^sha256:/, '');
  if (!isValidSha256Hash(hash)) return false;
  try {
    const head = await createS3BundleStore()
      .headObject(`tenants/${tenant}/extensions/${registryId.toLowerCase()}/sha256/${hash}/bundle.tar.zst`);
    return head.exists;
  } catch (error) {
    throw new ExtensionBundleCheckError(error);
  }
}
