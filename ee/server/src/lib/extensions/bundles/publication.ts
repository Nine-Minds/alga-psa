import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { createS3BundleStore } from '../../storage/bundles/s3-bundle-store';
import { getBundleBucket, getS3Client } from '../../storage/s3-client';
import { isValidSha256Hash } from '../../storage/bundles/types';
import { createRegistryV2KnexRepo } from '../registry-v2-repo-knex';
import { upsertVersionFromManifest } from '../registry-v2';
import { bundleLimits } from './limits';
import { extractBundleManifest } from './extractManifest';
import { getUiEntry, getUiHooks, getRuntime, getCapabilities, extractEndpoints, parseManifestJson } from './manifest';
import { BundleHttpError, type Publisher } from './publisherAuth';
import { hashSha256Stream, loadTrustBundle, verifySignature } from './verify';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const STAGING_TTL_MS = 60 * 60 * 1000;
const STAGING = 'extension_bundle_staging';

type StagedBundle = { id: string; size_bytes: string; digest: string | null; etag: string | null };
export type FinalizeParams = {
  stagingId: string;
  size?: number;
  declaredHash?: string;
  manifestJson?: string;
  signature?: { text?: string; algorithm?: string };
};

function stagingKey(tenant: string, id: string) {
  return `tenants/${tenant}/_staging/${id}/bundle.tar.zst`;
}

async function removeObject(key: string) {
  await getS3Client().send(new DeleteObjectCommand({ Bucket: getBundleBucket(), Key: key }));
}

async function removeOrReport(key: string) {
  try {
    await removeObject(key);
  } catch {
    console.error('[extension publishing] Storage compensation failed');
  }
}

export async function cleanupExpiredStaging(knex: Knex, tenant: string) {
  await knex.transaction(async trx => {
    const table = () => tenantDb(trx, tenant).table(STAGING);
    const expired = await table().where('expires_at', '<=', new Date())
      .orderBy('expires_at').limit(20).forUpdate().skipLocked().pluck('id');
    for (const id of expired) {
      await removeObject(stagingKey(tenant, id));
      await table().where({ id }).delete();
    }
  });
}

export async function stageBundle(
  { tenant, principalId, knex }: Publisher,
  input: { filename: string; size: number; declaredHash?: string; contentType?: string; stream: ReadableStream<Uint8Array> },
) {
  const { filename, size, declaredHash } = input;
  if (!filename?.trim() || !Number.isSafeInteger(size) || size <= 0 || !input.stream ||
      (declaredHash !== undefined && !isValidSha256Hash(declaredHash))) {
    throw new BundleHttpError(400, 'BAD_REQUEST', 'Invalid bundle upload metadata');
  }
  if (size > bundleLimits.compressed) throw new BundleHttpError(413, 'BUNDLE_LIMIT', 'Bundle is too large');

  await cleanupExpiredStaging(knex, tenant);
  const id = randomUUID();
  const key = stagingKey(tenant, id);
  const table = () => tenantDb(knex, tenant).table(STAGING);
  const now = new Date();
  // Record the storage location before writing, so cleanup can recover from a process exit.
  await table().insert({ tenant, id, principal_id: principalId, size_bytes: size, created_at: now, expires_at: new Date(now.valueOf() + STAGING_TTL_MS) });

  const hash = createHash('sha256');
  let received = 0;
  const source = Readable.fromWeb(input.stream as Parameters<typeof Readable.fromWeb>[0]);
  const measured = new Transform({
    transform(chunk, _, callback) {
      received += chunk.length;
      if (received > size) return callback(new BundleHttpError(413, 'BUNDLE_LIMIT', 'Upload exceeds declared size'));
      hash.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      callback(received === size ? null : new BundleHttpError(400, 'SIZE_MISMATCH', 'Upload size does not match'));
    },
  });
  source.on('error', error => measured.destroy(error));
  measured.on('error', () => source.destroy());
  try {
    const { eTag } = await createS3BundleStore().putObject(key, source.pipe(measured), {
      contentLength: size, contentType: input.contentType || 'application/octet-stream',
    });
    const digest = hash.digest('hex');
    if (declaredHash && digest !== declaredHash) throw new BundleHttpError(400, 'HASH_MISMATCH', 'Bundle digest does not match');
    if (!eTag) throw new Error('Bundle object has no ETag');
    const updated = await table().where({ id }).where('expires_at', '>', new Date()).update({ digest, etag: eTag });
    if (!updated) throw new BundleHttpError(404, 'STAGING_NOT_FOUND', 'Staged upload not found');
  } catch (error) {
    // Keep the pending record for TTL cleanup when the storage delete fails.
    try {
      await removeObject(key);
      await table().where({ id }).delete();
    } catch {
      console.error('[extension publishing] Staging cleanup failed');
    }
    throw error;
  } finally {
    source.destroy();
    measured.destroy();
  }
  return { upload: { stagingId: id, strategy: 'staging' as const }, filename, size, declaredHash };
}

async function lockStaging(trx: Knex.Transaction, publisher: Publisher, id: string): Promise<StagedBundle> {
  if (!UUID.test(id ?? '')) throw new BundleHttpError(400, 'BAD_REQUEST', 'Invalid staging ID');
  const row = await tenantDb(trx, publisher.tenant).table(STAGING)
    .where({ id, principal_id: publisher.principalId }).where('expires_at', '>', new Date())
    .whereNotNull('digest').forUpdate().first();
  if (!row) throw new BundleHttpError(404, 'STAGING_NOT_FOUND', 'Staged upload not found');
  return row;
}

export async function abortBundle(publisher: Publisher, id: string) {
  await publisher.knex.transaction(async trx => {
    await lockStaging(trx, publisher, id);
    await removeObject(stagingKey(publisher.tenant, id));
    await tenantDb(trx, publisher.tenant).table(STAGING).where({ id }).delete();
  });
  return { status: 'deleted' as const, stagingId: id };
}

export async function finalizeBundle(publisher: Publisher, params: FinalizeParams) {
  const { tenant } = publisher;
  const { stagingId, declaredHash, signature } = params;
  const db = await getAdminConnection();
  const created: string[] = [];
  let storageCheck: { namespaceLock: string; extensionId: string; contentHash: string } | undefined;
  try {
    return await db.transaction(async trx => {
      const staging = await lockStaging(trx, publisher, stagingId);
      const size = Number(staging.size_bytes);
      if (size > bundleLimits.compressed) throw new BundleHttpError(413, 'BUNDLE_LIMIT', 'Bundle is too large');
      if ((params.size !== undefined && params.size !== size) || (declaredHash !== undefined && declaredHash !== staging.digest)) {
        throw new BundleHttpError(400, 'BUNDLE_MISMATCH', 'Bundle metadata does not match upload');
      }

      const store = createS3BundleStore();
      const key = stagingKey(tenant, staging.id);
      const read = async () => {
        const object = await store.getObjectStream(key);
        const stream = object.stream as Readable;
        if (object.contentLength !== size || object.eTag !== staging.etag) {
          stream.destroy();
          throw new BundleHttpError(400, 'BUNDLE_MISMATCH', 'Staged bundle was modified');
        }
        return stream;
      };
      const computed = await hashSha256Stream(await read(), { maxBytes: size });
      if (computed.hashHex !== staging.digest || computed.bytesProcessed !== size) {
        throw new BundleHttpError(400, 'HASH_MISMATCH', 'Staged bundle digest does not match');
      }
      let extracted: string | undefined;
      try {
        extracted = await extractBundleManifest(await read(), size);
      } catch {
        throw new BundleHttpError(400, 'MANIFEST_EXTRACTION_FAILED', 'Could not safely extract bundle manifest');
      }

      const trustBundle = loadTrustBundle({ SIGNING_TRUST_BUNDLE: process.env.SIGNING_TRUST_BUNDLE });
      const sig = await verifySignature({
        digestHex: computed.hashHex, algorithm: signature?.algorithm, signatureText: signature?.text, trustBundle,
      });
      if (!sig.verified && sig.reason !== 'trust bundle not configured') {
        throw new BundleHttpError(400, 'INVALID_SIGNATURE', sig.reason ?? 'Signature verification failed');
      }
      const manifestJson = !trustBundle && params.manifestJson?.trim() ? params.manifestJson : extracted;
      if (!manifestJson) throw new BundleHttpError(400, 'MANIFEST_NOT_FOUND', 'manifest.json not found in bundle');
      if (Buffer.byteLength(manifestJson) > bundleLimits.manifest) {
        throw new BundleHttpError(413, 'MANIFEST_LIMIT', 'Manifest is too large');
      }
      const { manifest, issues } = parseManifestJson(manifestJson);
      if (!manifest) throw new BundleHttpError(400, 'INVALID_MANIFEST', 'Invalid manifest', { issues });

      const registry = () => tenantDb(trx, tenant).table('extension_registry');
      const publisherName = manifest.publisher?.trim() || 'local-dev';
      const namespace = { name: manifest.name.trim(), publisher: publisherName };
      // Serialize first publication and wildcard allocation even on schemas with
      // the upstream per-owner partial indexes. The plan keeps the namespace global.
      const namespaceLock = JSON.stringify([publisherName.toLowerCase(), namespace.name.toLowerCase()]);
      await trx.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', [namespaceLock]);
      const entries = await registry()
        .whereRaw('lower(publisher) = lower(?) and lower(name) = lower(?)', [publisherName, namespace.name])
        .orderBy('id').limit(2).forUpdate();
      if (entries.length > 1 || (entries[0]?.owner_tenant_id && entries[0].owner_tenant_id !== tenant)) {
        throw new BundleHttpError(409, 'EXTENSION_NAMESPACE_OWNED', 'Extension namespace is unavailable');
      }
      const [entry] = entries.length ? entries : await registry()
        .insert({ ...namespace, id: randomUUID(), owner_tenant_id: tenant }).returning('*');
      if (!entry.owner_tenant_id) {
        const installers = await tenantDb(trx, tenant)
          .unscoped('tenant_extension_install', 'Check all installation owners before claiming a legacy namespace')
          .where({ registry_id: entry.id }).distinct('tenant_id');
        if (installers.length !== 1 || installers[0].tenant_id !== tenant) {
          throw new BundleHttpError(409, 'EXTENSION_ENTRY_UNASSIGNED', 'Extension namespace requires operator assignment');
        }
        await registry().where({ id: entry.id }).update({ owner_tenant_id: tenant });
      }

      const uiEntry = getUiEntry(manifest);
      const result = await upsertVersionFromManifest({
        manifest, contentHash: computed.hashHex, signature: sig,
        parsed: {
          uiEntry, ui: uiEntry ? { type: 'iframe', entry: uiEntry, hooks: getUiHooks(manifest) } : undefined,
          endpoints: extractEndpoints(manifest), runtime: getRuntime(manifest) ?? manifest.runtime,
          capabilities: getCapabilities(manifest),
        },
      }, { extension: { name: entry.name, publisher: entry.publisher, id: entry.id, createdAt: entry.created_at }, repo: createRegistryV2KnexRepo(trx) });
      storageCheck = { namespaceLock, extensionId: entry.id, contentHash: computed.hashHex };
      const root = `tenants/${tenant}/extensions/${entry.id}/sha256/${computed.hashHex}`;
      const canonicalKey = `${root}/bundle.tar.zst`;
      const manifestKey = `${root}/manifest.json`;
      try {
        if (!(await store.headObject(canonicalKey)).exists) {
          created.push(canonicalKey);
          const bucket = getBundleBucket();
          await getS3Client().send(new CopyObjectCommand({
            Bucket: bucket, Key: canonicalKey, CopySource: `${bucket}/${key}`, CopySourceIfMatch: `"${staging.etag}"`,
          }));
        }
        if (!(await store.headObject(manifestKey)).exists) {
          created.push(manifestKey);
          await store.putObject(manifestKey, Buffer.from(manifestJson), { contentType: 'application/json' });
        }
        // Expire the staged record atomically. Cleanup runs after commit, or on the next upload.
        await tenantDb(trx, tenant).table(STAGING).where({ id: stagingId }).update({ expires_at: new Date() });
      } catch (error) {
        for (const object of created.splice(0).reverse()) await removeOrReport(object);
        throw error;
      }
      return {
        extension: { id: entry.id as string, name: entry.name as string, publisher: entry.publisher as string },
        version: { id: result.version.id, version: result.version.version, signatureStatus: sig.verified ? 'verified' as const : 'unverified' as const },
        canonicalKey, contentHash: computed.hashHex,
      };
    });
  } catch (error) {
    // A broken connection during COMMIT may hide the outcome. Never remove objects
    // referenced by committed metadata. Keep the objects if the outcome is unknown.
    if (created.length && storageCheck) {
      const { namespaceLock, extensionId, contentHash } = storageCheck;
      try {
        await db.transaction(async trx => {
          await trx.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', [namespaceLock]);
          // A concurrent publisher may have already committed a reference to these objects.
          const referenced = await trx('extension_bundle as bundle')
            .join('extension_version as version', 'version.id', 'bundle.version_id')
            .where({ 'version.registry_id': extensionId, 'bundle.content_hash': `sha256:${contentHash}` })
            .first('bundle.id');
          if (!referenced) {
            for (const object of created.reverse()) await removeOrReport(object);
          }
        });
      } catch {
        console.error('[extension publishing] Could not reconcile storage after transaction failure');
      }
    }
    throw error;
  }
}
