import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { AmpManifest } from '@alga-psa/migration-spec';
import { migrationTargetPolicies, tenantImportScope } from './types';

export async function workspacePackageDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** The installation admission owns this digest. Preparation must not replace
 * it with the digest of whatever file a later delivery happens to contain.
 * Uploaded capabilities and configuration never confer target authority.
 */
export function assertWorkspacePackageBinding(
  job: { created_target?: unknown; target_policies?: unknown; package_sha256?: unknown; manifest?: unknown },
  targetTenant: string,
  digest: string,
  manifest: AmpManifest,
): void {
  const policies = migrationTargetPolicies(job);
  const admitted = tenantImportScope(policies);
  if (job.created_target !== true && !admitted) return; // Ordinary partial imports retain their upload contract.
  if (!policies) throw new Error('Fresh workspace target safety policies are missing');
  if (admitted && (admitted.target !== targetTenant || admitted.packageId !== manifest.package_id)) {
    throw new Error('Workspace package or tenant differs from the admission');
  }
  const expected = admitted ? admitted.digest : job.package_sha256;
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected) || !/^[a-f0-9]{64}$/i.test(digest)
    || !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(digest, 'hex'))) {
    throw new Error('Workspace package does not match the admitted target. Resume with the original downloaded AMP package; provision a different fresh target for another package.');
  }
  if (manifest.source_instance_id?.toLowerCase() === targetTenant.toLowerCase()) {
    throw new Error('Source and target tenants must differ');
  }
  const prior = typeof job.manifest === 'string' ? JSON.parse(job.manifest) : job.manifest;
  if (prior && typeof prior === 'object' && 'package_id' in prior && prior.package_id !== manifest.package_id) {
    throw new Error('Workspace package ID differs from the target admission');
  }
}
