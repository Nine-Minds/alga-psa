/**
 * Publish, install and update checks for the extension bundle signature policy.
 * Load-time revalidation lives in loadPolicy.ts.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { isDeepStrictEqual } from 'node:util';

import { createS3BundleStore } from '../../storage/bundles/s3-bundle-store';
import { stagingObjectChanged, withPinnedETag } from '../../storage/bundles/pinned-etag';
import { normalizeCapabilities, normalizeEndpoints } from '../registry-v2';
import { bundleHashHex, latestBundleRow, registryIdentityForVersion, verifyBundleRow } from './loadPolicy';
import {
  extractEndpoints,
  getCapabilities,
  getRuntime,
  getUiEntry,
  getUiHooks,
  isWildcardVersion,
  parseManifestJson,
  type ManifestV2,
} from './manifest';
import {
  assertPublisherAuthorized,
  BundlePolicyError,
  hashSha256Stream,
  loadTrustPolicy,
  MAX_SIGNATURE_BYTES,
  verifyBundleSignature,
  type SignatureVerificationResult,
} from './verify';

type ManifestExtractor = (key: string) => Promise<string | null>;

let extractManifest: ManifestExtractor | null = null;

/**
 * The bundle manifest reader belongs to extBundleActions, a "use server" module
 * that must not export it (that would publish it as a server action), so it
 * registers it here for install and update.
 */
export function registerBundleManifestExtractor(extractor: ManifestExtractor): void {
  extractManifest = extractor;
}

/** The version-row fields a manifest determines; finalize writes these and install compares them. */
export function deriveManifestFields(manifest: ManifestV2) {
  const uiEntry = getUiEntry(manifest);
  // Sanitized UI object (type/entry/known hooks only) for persistence
  const ui = (() => {
    try {
      const declared = (manifest as any).ui;
      if (!declared || declared.type !== 'iframe') return undefined;
      const entry = uiEntry ?? (typeof declared.entry === 'string' ? declared.entry : undefined);
      if (!entry) return undefined;
      const hooks = getUiHooks(manifest);
      return hooks ? { type: 'iframe' as const, entry, hooks } : { type: 'iframe' as const, entry };
    } catch {
      return undefined;
    }
  })();
  return {
    ui,
    uiEntry,
    endpoints: extractEndpoints(manifest),
    runtime: getRuntime(manifest) ?? manifest.runtime,
    capabilities: getCapabilities(manifest),
  };
}

export interface PublishSignatureCheck {
  enforced: boolean;
  signature: SignatureVerificationResult;
  /** Run once the bundled manifest is known. Does nothing without a policy. */
  authorizeManifest(manifest: ManifestV2): void;
}

/**
 * Verify the signature over the computed hash, before anything is decompressed.
 * @throws BundlePolicyError when a policy is set and the signature fails it.
 */
export function checkPublishSignature(contentHash: string, signatureText: unknown): PublishSignatureCheck {
  const policy = loadTrustPolicy(process.env);
  if (!policy) {
    const storable =
      typeof signatureText === 'string' && Buffer.byteLength(signatureText, 'utf8') <= MAX_SIGNATURE_BYTES;
    return {
      enforced: false,
      signature: {
        required: false,
        verified: false,
        reason: 'trust bundle not configured',
        text: storable && signatureText ? signatureText : undefined,
      },
      authorizeManifest: () => undefined,
    };
  }

  const signer = verifyBundleSignature(policy, contentHash, signatureText);
  return {
    enforced: true,
    signature: {
      required: true,
      verified: true,
      algorithm: 'ed25519',
      subject: signer.keyId,
      text: signatureText as string,
    },
    authorizeManifest(manifest) {
      assertPublisherAuthorized(signer, manifest.publisher);
      if (isWildcardVersion(manifest.version)) {
        // One signed bundle could otherwise be republished as ever newer versions.
        throw new BundlePolicyError(
          400,
          'WILDCARD_VERSION_NOT_ALLOWED',
          'Signed bundles must declare an exact version, not a wildcard',
        );
      }
    },
  };
}

/**
 * Read the manifest inside the object that was hashed: the read must return the
 * same ETag. With a policy, an object without an ETag cannot be tied down.
 */
export async function readBundledManifest(params: {
  key: string;
  eTag: string | undefined;
  enforced: boolean;
  extract: ManifestExtractor;
}): Promise<string | null> {
  const { key, eTag, enforced, extract } = params;
  if (eTag) return withPinnedETag(key, eTag, () => extract(key));
  if (enforced) {
    throw new BundlePolicyError(500, 'BUNDLE_NOT_VERIFIABLE', 'Bundle storage returned no ETag to verify against');
  }
  return extract(key);
}

/** A caller may repeat the bundled manifest byte for byte, never replace it. */
export function assertSameManifest(bundled: string, supplied: unknown): void {
  if (supplied === undefined || supplied === null) return;
  if (typeof supplied === 'string') {
    if (supplied.trim() === '') return;
    if (Buffer.from(supplied, 'utf8').equals(Buffer.from(bundled, 'utf8'))) return;
  }
  throw new BundlePolicyError(400, 'MANIFEST_MISMATCH', 'manifestJson does not match the manifest inside the bundle');
}

export async function assertStagingUnchanged(key: string, eTag: string | undefined): Promise<void> {
  if (!eTag) return;
  const head = await createS3BundleStore().headObject(key);
  if (!head.exists || head.eTag !== eTag) throw stagingObjectChanged();
}

/** CopyObject parameters that make the copy fail unless the source is still the hashed object. */
export function copyPrecondition(eTag: string | undefined): { CopySourceIfMatch?: string } {
  return eTag ? { CopySourceIfMatch: `"${eTag}"` } : {};
}

function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function assertVersionRowMatches(
  manifest: ManifestV2,
  row: Record<string, unknown>,
  identity: { publisher: string | null; name: string },
): void {
  const derived = deriveManifestFields(manifest);
  const uiEntry = derived.uiEntry ? String(derived.uiEntry).trim() || undefined : undefined;
  const ui = derived.ui
    ? { type: derived.ui.type, entry: String(derived.ui.entry).trim(), hooks: (derived.ui as any).hooks }
    : uiEntry
      ? { entry: uiEntry }
      : null;

  const expected = {
    publisher: manifest.publisher?.trim(),
    name: manifest.name.trim(),
    version: manifest.version.trim(),
    runtime: derived.runtime.trim(),
    main_entry: uiEntry || 'main',
    ui,
    api_endpoints: normalizeEndpoints(derived.endpoints),
    capabilities: normalizeCapabilities(derived.capabilities),
  };
  const actual = {
    publisher: identity.publisher,
    name: identity.name,
    version: row.version,
    runtime: row.runtime,
    main_entry: row.main_entry,
    ui: parseJson(row.ui) ?? null,
    api_endpoints: parseJson(row.api_endpoints),
    capabilities: parseJson(row.capabilities),
  };

  for (const field of Object.keys(expected) as Array<keyof typeof expected>) {
    // Round-trip drops undefined members, as jsonb storage does.
    const wanted = JSON.parse(JSON.stringify(expected[field] ?? null));
    if (!isDeepStrictEqual(wanted, actual[field] ?? null)) {
      throw new BundlePolicyError(
        400,
        'MANIFEST_MISMATCH',
        `The registered version does not match the signed bundle manifest (${field})`,
      );
    }
  }
}

/**
 * Before a tenant installs or updates to a version: the tenant's canonical bundle
 * must be the signed bytes, and the version row must say what their manifest says.
 * Does nothing with no policy configured.
 */
export async function assertVersionInstallable(
  db: Knex,
  params: { tenantId: string; registryId: string; versionId: string },
): Promise<void> {
  const policy = loadTrustPolicy(process.env);
  if (!policy) return;

  const { tenantId, registryId, versionId } = params;
  const bundle = await latestBundleRow(db, tenantId, versionId);
  if (!bundle) {
    throw new BundlePolicyError(400, 'SIGNATURE_REQUIRED', 'This version has no signed bundle');
  }
  await verifyBundleRow(policy, db, tenantId, versionId, bundle);

  const identity = await registryIdentityForVersion(db, tenantId, versionId);
  const version = await tenantDb(db, tenantId).table('extension_version')
    .where({ id: versionId, registry_id: registryId })
    .first(['version', 'runtime', 'main_entry', 'ui', 'api_endpoints', 'capabilities']);
  if (!identity || !version) {
    throw new BundlePolicyError(400, 'MANIFEST_MISMATCH', 'The registered version cannot be resolved');
  }

  const hash = bundleHashHex(bundle.content_hash);
  const key = `tenants/${tenantId}/extensions/${registryId}/sha256/${hash}/bundle.tar.zst`;
  const store = createS3BundleStore();
  const head = await store.headObject(key);
  if (!head.exists) {
    throw new BundlePolicyError(400, 'CANONICAL_MISSING', 'The signed bundle is not in storage for this tenant');
  }
  const object = await store.getObjectStream(key);
  const stored = await hashSha256Stream(object.stream as NodeJS.ReadableStream, { maxBytes: 200 * 1024 * 1024 });
  if (stored.hashHex !== hash) {
    throw new BundlePolicyError(400, 'HASH_MISMATCH', 'The stored bundle does not match its signed content hash');
  }

  if (!extractManifest) {
    throw new BundlePolicyError(500, 'BUNDLE_NOT_VERIFIABLE', 'The bundle manifest reader is not available');
  }
  const manifestJson = await readBundledManifest({ key, eTag: object.eTag, enforced: true, extract: extractManifest });
  const manifest = manifestJson ? parseManifestJson(manifestJson).manifest : undefined;
  if (!manifest) {
    throw new BundlePolicyError(400, 'MANIFEST_MISMATCH', 'The signed bundle has no valid manifest');
  }
  assertVersionRowMatches(manifest as ManifestV2, version as Record<string, unknown>, identity);
}
