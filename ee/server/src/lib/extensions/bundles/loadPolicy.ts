/**
 * Load-time signature revalidation, shared by every path that hands out a bundle
 * content hash. Nothing stored is trusted as a verdict: the signature is
 * verified again against the current trust bundle on every call.
 *
 * Kept free of registry imports so installConfig and the CE app's gateway can
 * use it without a cycle.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

import { assertPublisherAuthorized, loadTrustPolicy, verifyBundleSignature, type TrustPolicy } from './verify';

export interface BundleRow {
  content_hash: string;
  signature: string | null;
}

/** The row whose hash is served is the row whose signature is checked. */
export async function latestBundleRow(db: Knex, tenantId: string, versionId: string): Promise<BundleRow | null> {
  const row = await tenantDb(db, tenantId).table('extension_bundle')
    .where({ version_id: versionId })
    .orderBy([
      { column: 'created_at', order: 'desc' },
      { column: 'content_hash', order: 'desc' },
      { column: 'id', order: 'desc' },
    ])
    .first(['content_hash', 'signature']);
  return (row as BundleRow | undefined) ?? null;
}

export async function registryIdentityForVersion(
  db: Knex,
  tenantId: string,
  versionId: string,
): Promise<{ registryId: string; publisher: string | null; name: string } | null> {
  const version = await tenantDb(db, tenantId).table('extension_version')
    .where({ id: versionId })
    .first(['registry_id']);
  if (!version) return null;
  const registry = await tenantDb(db, tenantId).table('extension_registry')
    .where({ id: version.registry_id })
    .first(['publisher', 'name']);
  if (!registry) return null;
  return { registryId: version.registry_id, publisher: registry.publisher, name: registry.name };
}

export const bundleHashHex = (contentHash: string) => contentHash.replace(/^sha256:/, '');

/**
 * Verify a bundle row's signature and publisher binding.
 * @throws BundlePolicyError on refusal.
 */
export async function verifyBundleRow(
  policy: TrustPolicy,
  db: Knex,
  tenantId: string,
  versionId: string,
  row: BundleRow,
): Promise<void> {
  const signer = verifyBundleSignature(policy, bundleHashHex(row.content_hash), row.signature);
  const identity = await registryIdentityForVersion(db, tenantId, versionId);
  assertPublisherAuthorized(signer, identity?.publisher);
}

/**
 * Whether this bundle row may be loaded. Always true with no policy configured.
 * With a policy, any failure (including a missing row or an unreadable trust
 * bundle) refuses.
 */
export async function isBundleRowTrusted(
  db: Knex,
  tenantId: string,
  versionId: string,
  row: BundleRow | null | undefined,
): Promise<boolean> {
  try {
    const policy = loadTrustPolicy(process.env);
    if (!policy) return true;
    if (!row) return false;
    await verifyBundleRow(policy, db, tenantId, versionId, row);
    return true;
  } catch (error: any) {
    console.warn('[ext-signature] refusing to load bundle', {
      tenantId,
      versionId,
      contentHash: row?.content_hash,
      code: error?.code,
      reason: error?.message,
    });
    return false;
  }
}
