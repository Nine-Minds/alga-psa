import 'server-only';

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';
import { isBundleRowTrusted, latestBundleRow } from '../extensions/bundles/loadPolicy';

function normalizeHost(input?: string | null): string | null {
  if (!input) return null;
  const host = input.split(':')[0].trim().toLowerCase();
  return host || null;
}

function normalizeHash(input?: string | null): string | null {
  if (!input) return null;
  const v = input.trim();
  if (!v) return null;
  if (v.startsWith('sha256:')) return v;
  if (/^[0-9a-f]{64}$/i.test(v)) return `sha256:${v.toLowerCase()}`;
  return null;
}

/** installs.lookupByHost: returns tenant, extension (registry_id), and current content_hash */
export async function lookupByHost(hostRaw: string): Promise<{ tenant_id: string; extension_id: string; content_hash: string } | null> {
  console.log('lookup by host called');
  const host = normalizeHost(hostRaw);
  if (!host) throw new Error('missing host');

  const db: Knex = await getAdminConnection();

  // Explicit unscoped lookup: runner host resolution discovers the tenant from
  // tenant_extension_install.runner_domain before a tenant facade can exist.
  const install = await tenantDb(db, 'tenant-discovery')
    .unscoped<{ tenant_id: string; extension_id: string; version_id: string }>(
      'tenant_extension_install',
      'discover tenant for extension runner host'
    )
    .where('runner_domain', host)
    .first(['tenant_id', 'registry_id as extension_id', 'version_id']);
  if (!install) return null;

  const bundle = await latestBundleRow(db, (install as any).tenant_id, (install as any).version_id);
  if (!bundle) return null;
  if (!(await isBundleRowTrusted(db, (install as any).tenant_id, (install as any).version_id, bundle))) return null;

  return {
    tenant_id: (install as any).tenant_id,
    extension_id: (install as any).extension_id,
    content_hash: bundle.content_hash,
  };
}

/** installs.validate: validates tenant+extension can serve given content_hash */
export async function validate(params: { tenant: string; extension: string; hash: string }): Promise<{ valid: boolean }>{
  const tenant = (params?.tenant || '').trim();
  const extension = (params?.extension || '').trim();
  const hash = normalizeHash(params?.hash);
  if (!tenant || !extension || !hash) return { valid: false };
  // LEVERAGE: friction tenant-only-product-guard — runner-internal call keyed by a tenant argument; no user is in play, so the guard answers for the tenant alone.
  await assertPsaOnlyTenantAccess(tenant, 'extension_actions');

  const db: Knex = await getAdminConnection();
  const install = await tenantDb(db, tenant).table('tenant_extension_install')
    .where({ registry_id: extension })
    .first(['version_id']);
  if (!install) return { valid: false };

  const bundle = await tenantDb(db, tenant).table('extension_bundle')
    .where({ version_id: (install as any).version_id, content_hash: hash })
    .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
    .first(['content_hash', 'signature']);
  if (!bundle) return { valid: false };
  return { valid: await isBundleRowTrusted(db, tenant, (install as any).version_id, bundle) };
}
