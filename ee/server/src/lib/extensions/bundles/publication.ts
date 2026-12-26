/**
 * Extension bundle publication: store a staged upload, finalize it into the registry, abort it.
 *
 * NOT a "use server" module, on purpose: nothing here authenticates. Every function takes a
 * principal the caller has already authorized (see the ext-bundles routes and extBundleActions),
 * takes the tenant only from it, and never resolves a tenant from the request.
 */

import { CopyObjectCommand, DeleteObjectCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import * as fzstd from "fzstd";
import * as tarStream from "tar-stream";
import { getAdminConnection } from "@alga-psa/db/admin";
import { createS3BundleStore } from "../../storage/bundles/s3-bundle-store";
import { isValidSha256Hash } from "../../storage/bundles/types";
import { getS3Client, getBundleBucket } from "../../storage/s3-client";
import { upsertVersionFromManifest } from "../registry-v2";
import { ensureRegistryV2KnexRepo } from "../registry-v2-repo-knex";
import { hashSha256Stream, loadTrustBundle, verifySignature } from "./verify";
import {
  parseManifestJson,
  extractEndpoints,
  getUiEntry,
  getUiHooks,
  getRuntime,
  getCapabilities,
  type ManifestV2,
} from "./manifest";
import { isOwnStagingKey, newStagingKey } from "./staging-key";

/** The most finalize will read back from the bundle bucket. */
export const MAX_BUNDLE_SIZE_BYTES = 200 * 1024 * 1024; // 200 MiB

/** An authorized publisher. `tenant` is the only tenant any operation here touches. */
export type BundlePrincipal = { tenant: string; userId: string };

/** Error with HTTP status and machine code for route mapping */
export class BundleError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type FinalizeBundleParams = {
  key: string;
  size?: number;
  declaredHash?: string;
  manifestJson?: string;
  signature?: { text?: string; algorithm?: "cosign" | "x509" | "pgp" };
};

export type FinalizeResult = {
  extension: { id: string; name: string; publisher?: string };
  version: { id: string; version: string };
  contentHash: string;
  canonicalKey: string;
};

export type AbortResult = { status: "deleted"; key: string; area: "staging" };

function log(event: string, data?: Record<string, unknown>) {
  try {
    console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...(data ?? {}) }));
  } catch {
    // ignore logging failures
  }
}

/** The same refusal whether or not the object exists, so it reveals nothing about storage. */
function assertOwnStagingKey(principal: BundlePrincipal, key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length === 0) {
    throw new BundleError(400, "BAD_REQUEST", "key is required");
  }
  if (!isOwnStagingKey(principal.tenant, key)) {
    log("ext_bundles.staging_key_refused", { tenant: principal.tenant, userId: principal.userId, key });
    throw new BundleError(403, "STAGING_KEY_FORBIDDEN", "Access to this upload key is not permitted");
  }
}

const NOT_CONFIGURED =
  "Extension bundle storage not configured (set STORAGE_S3_BUCKET and STORAGE_S3_REGION; optionally STORAGE_S3_BUNDLE_BUCKET)";

/** Streams a bundle into a new staging object of the principal's tenant. The caller validates size. */
export async function storeStagedBundle(
  principal: BundlePrincipal,
  upload: { body: () => NodeJS.ReadableStream; size: number; contentType: string },
): Promise<{ key: string; eTag?: string }> {
  // Preflight: verify bucket exists to avoid silent failures
  try {
    await getS3Client().send(new HeadBucketCommand({ Bucket: getBundleBucket() }));
  } catch (e: any) {
    const code = (e?.code || e?.name || "").toString();
    const message = typeof e?.message === "string" ? e.message : "";
    log("ext_bundles.upload.bucket_unavailable", { tenant: principal.tenant, message, code });
    if (code === "BUNDLE_CONFIG_MISSING" || /not configured|Missing required environment variable/i.test(message)) {
      throw new BundleError(500, "BUNDLE_CONFIG_MISSING", NOT_CONFIGURED);
    }
    throw new BundleError(500, "BUCKET_NOT_FOUND", "Storage bucket not found. Please contact an administrator to configure extension storage.");
  }

  const key = newStagingKey(principal.tenant);
  try {
    const out = await createS3BundleStore().putObject(key, upload.body(), {
      contentType: upload.contentType,
      ifNoneMatch: "*",
      contentLength: upload.size,
    });
    return { key, eTag: out?.eTag };
  } catch (e: any) {
    const status = e?.httpStatusCode ?? e?.statusCode;
    const code = (e?.code || e?.name || "").toString();
    log("ext_bundles.upload.s3_error", { tenant: principal.tenant, key, message: e?.message ?? String(e), status, code });
    if (code === "NoSuchBucket" || status === 404) {
      throw new BundleError(500, "BUCKET_NOT_FOUND", "Storage bucket not found. Please contact an administrator to configure extension storage.");
    }
    throw new BundleError(500, "S3_PUT_FAILED", "Failed to store upload. Please try again.");
  }
}

/**
 * Extract manifest.json from a .tar.zst bundle stored in S3.
 * Returns the manifest JSON string, or null if not found.
 */
async function extractManifestFromBundle(key: string): Promise<string | null> {
  const store = createS3BundleStore();

  // Get the bundle stream from S3
  const got = await store.getObjectStream(key);
  const nodeStream = got.stream as NodeJS.ReadableStream;

  // Collect the entire bundle into memory for zstd decompression
  // (fzstd requires the full buffer, not streaming)
  const chunks: Buffer[] = [];
  for await (const chunk of nodeStream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const compressedData = Buffer.concat(chunks);

  // Decompress with fzstd (pure JS, no system dependency)
  const decompressed = fzstd.decompress(new Uint8Array(compressedData));
  const tarData = Buffer.from(decompressed);

  // Parse tar and find manifest.json (at root or nested one level)
  return new Promise<string | null>((resolve, reject) => {
    const extract = tarStream.extract();
    let manifestContent: string | null = null;
    let resolved = false;

    extract.on('entry', (header, stream, next) => {
      // Normalize path: remove leading ./ and trailing slashes
      const name = header.name.replace(/^\.\//, '').replace(/\/$/, '');
      // Match manifest.json at root or one level deep (e.g., "package/manifest.json")
      const isManifest = name === 'manifest.json' || /^[^/]+\/manifest\.json$/.test(name);

      if (isManifest && !manifestContent) {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => {
          manifestContent = Buffer.concat(chunks).toString('utf-8');
          resolved = true;
          // Stop processing further entries
          extract.destroy();
          resolve(manifestContent);
        });
        stream.on('error', next);
      } else {
        // Drain the stream and move to next entry
        stream.on('end', next);
        stream.resume();
      }
    });

    extract.on('finish', () => {
      if (!resolved) resolve(manifestContent);
    });
    extract.on('error', (err) => {
      // Ignore errors after we've resolved (from destroy())
      if (!resolved) reject(err);
    });

    // Feed tar data to extractor
    const readable = Readable.from(tarData);
    readable.pipe(extract);
  });
}

/** Verifies a staged bundle of the principal's tenant, registers it and copies it to its canonical key. */
export async function finalizeStagedBundle(
  principal: BundlePrincipal,
  params: FinalizeBundleParams,
): Promise<FinalizeResult> {
  const { key, size, declaredHash, manifestJson, signature } = params ?? ({} as FinalizeBundleParams);
  const { tenant } = principal;

  // Ownership comes first: nothing below may run for a key the principal does not own.
  assertOwnStagingKey(principal, key);

  // Require bundle storage configuration
  try {
    void getBundleBucket();
  } catch {
    throw new BundleError(500, 'BUNDLE_CONFIG_MISSING', NOT_CONFIGURED);
  }

  // Validate size (optional)
  if (typeof size !== "undefined") {
    if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
      throw new BundleError(400, "BAD_REQUEST", "size must be a positive number");
    }
    if (size > MAX_BUNDLE_SIZE_BYTES) {
      throw new BundleError(400, "BAD_REQUEST", `size exceeds maximum of ${MAX_BUNDLE_SIZE_BYTES} bytes`);
    }
  }

  // Validate declaredHash (optional)
  let declared: string | undefined;
  if (typeof declaredHash !== "undefined") {
    if (typeof declaredHash !== "string" || !isValidSha256Hash(declaredHash)) {
      throw new BundleError(400, "BAD_REQUEST", "declaredHash must be 64-char lowercase hex sha256");
    }
    declared = declaredHash;
  }

  // Registry tables are global, so they are written through the admin connection.
  await ensureRegistryV2KnexRepo(getAdminConnection);

  // Verify staging object exists before we proceed
  const store = createS3BundleStore();
  try {
    const h = await store.headObject(key);
    try { console.info("ext.finalize.debug.staging_head", { key, exists: h.exists, contentLength: h.contentLength, eTag: h.eTag }); } catch {}
    if (!h.exists) {
      throw new BundleError(400, "STAGING_NOT_FOUND", "Uploaded staging object not found in storage");
    }
  } catch (e: any) {
    if (e instanceof BundleError) throw e;
    log("ext_bundles.finalize.storage_error", { key, code: "S3_HEAD_FAILED", message: e?.message });
    throw new BundleError(500, "S3_HEAD_FAILED", "Failed to head staging object");
  }

  // Stream and hash the bundle
  let got: { stream: NodeJS.ReadableStream | ReadableStream; contentType?: string; contentLength?: number; eTag?: string; lastModified?: Date };
  try {
    got = await store.getObjectStream(key);
  } catch (e: any) {
    const status = e?.httpStatusCode ?? e?.statusCode;
    const code = (e?.code || e?.name || '').toString();
    if (code === 'NoSuchBucket' || status === 404) {
      throw new BundleError(500, 'OBJECT_NOT_FOUND', 'Uploaded bundle was not found in storage. The bucket may be missing or misconfigured.');
    }
    log('ext_bundles.finalize.storage_error', { key, code: 'S3_GET_FAILED', message: e?.message });
    throw new BundleError(500, 'S3_GET_FAILED', 'Failed to read uploaded object');
  }
  const nodeStream = got.stream as NodeJS.ReadableStream;
  const hashResult = await hashSha256Stream(nodeStream, { maxBytes: MAX_BUNDLE_SIZE_BYTES });
  const computedHash = hashResult.hashHex;

  if (declared && declared !== computedHash) {
    throw new BundleError(400, "HASH_MISMATCH", "Declared hash does not match computed content hash", {
      declared,
      computed: computedHash,
    });
  }

  // canonical copy moved below after registry upsert to know tenant/extension

  // Extract manifest from bundle if not provided
  let resolvedManifestJson = manifestJson;
  if (typeof resolvedManifestJson === "undefined" || (typeof resolvedManifestJson === "string" && resolvedManifestJson.trim().length === 0)) {
    try {
      console.info("ext.finalize.extracting_manifest", { key });
      const extracted = await extractManifestFromBundle(key);
      if (!extracted) {
        throw new BundleError(400, "MANIFEST_NOT_FOUND", "manifest.json not found in bundle");
      }
      resolvedManifestJson = extracted;
      console.info("ext.finalize.manifest_extracted", { key, length: extracted.length });
    } catch (e: any) {
      if (e instanceof BundleError) throw e;
      log('ext_bundles.finalize.storage_error', { key, code: 'MANIFEST_EXTRACTION_FAILED', message: e?.message });
      throw new BundleError(500, "MANIFEST_EXTRACTION_FAILED", 'Failed to extract manifest from bundle');
    }
  }

  // Temporary debug logging to disambiguate flows and surface parse issues
  try {
    // eslint-disable-next-line no-console
    console.info("ext.finalize.debug.input", {
      hasManifestJson: typeof resolvedManifestJson === "string",
      manifestLength: typeof resolvedManifestJson === "string" ? resolvedManifestJson.length : 0,
      key,
      hasSignature: Boolean(signature?.text),
      sigAlg: signature?.algorithm,
    });
  } catch {
    // ignore logging errors
  }

  const parsed = parseManifestJson(resolvedManifestJson);
  if (!parsed.manifest) {
    try {
      // eslint-disable-next-line no-console
      console.info("ext.finalize.debug.invalid_manifest", {
        issues: parsed.issues,
        key,
      });
    } catch {
      // ignore
    }
    throw new BundleError(400, "INVALID_MANIFEST", "Invalid manifest", { issues: parsed.issues });
  }

  const manifest = parsed.manifest as ManifestV2;
  const parsedEndpoints = extractEndpoints(manifest);
  const parsedUiEntry = getUiEntry(manifest);
  // Build a sanitized UI object (type/entry/known hooks only) for persistence
  const parsedUi = (() => {
    try {
      const ui = (manifest as any).ui;
      if (!ui || ui.type !== 'iframe') return undefined;
      const entry = parsedUiEntry ?? (typeof ui.entry === 'string' ? ui.entry : undefined);
      if (!entry) return undefined;
      const hooks = getUiHooks(manifest);
      return hooks ? { type: 'iframe' as const, entry, hooks } : { type: 'iframe' as const, entry };
    } catch {
      return undefined;
    }
  })();
  const parsedRuntime = getRuntime(manifest);
  const parsedCapabilities = getCapabilities(manifest);

  // manifest write moved below after canonical copy

  // Signature policy
  const trustBundle = loadTrustBundle(process.env as any);
  const sigResult = await verifySignature({
    bundleBytes: undefined,
    signatureText: signature?.text,
    algorithm: signature?.algorithm,
    trustBundle,
  });

  // Registry upsert
  const runtime = parsedRuntime ?? manifest.runtime;

  try {
    // eslint-disable-next-line no-console
    console.info("ext.finalize.debug.upsert_start", {
      name: manifest.name,
      version: manifest.version,
      publisher: manifest.publisher,
      runtime,
      hasUi: Boolean(parsedUiEntry),
      endpointsCount: parsedEndpoints.length,
      contentHash: computedHash,
    });
  } catch {
    // ignore
  }

  const upsertResult = await upsertVersionFromManifest({
    manifest,
    contentHash: computedHash,
    parsed: {
      ui: parsedUi,
      uiEntry: parsedUiEntry,
      endpoints: parsedEndpoints,
      runtime,
      capabilities: parsedCapabilities,
    },
    signature: sigResult,
  });

  try { console.info("ext.finalize.debug.upsert_ok", { extensionId: upsertResult.extension.id, versionId: upsertResult.version.id }); } catch {}

  // Compute tenant-local canonical key and copy staging → canonical
  const canonicalKey = `tenants/${tenant}/extensions/${upsertResult.extension.id}/sha256/${computedHash}/bundle.tar.zst`;
  if (key !== canonicalKey) {
    const s3 = getS3Client();
    const bucket = getBundleBucket();
    // Pass CopySource without encoding slashes to avoid invalid source path
    const cmd = new CopyObjectCommand({ Bucket: bucket, Key: canonicalKey, CopySource: `${bucket}/${key}` } as any);
    const mwName = `copy-if-none-match-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    s3.middlewareStack.addRelativeTo((next: any) => async (args: any) => { const req = args.request as any; req.headers = { ...(req.headers ?? {}), 'if-none-match': '*' }; return next(args); }, { name: mwName, relation: 'after', toMiddleware: 'contentLengthMiddleware' });
    try { await s3.send(cmd); } finally { s3.middlewareStack.remove(mwName); }
    // Verify
    try { const h2 = await store.headObject(canonicalKey); try { console.info("ext.finalize.debug.canonical_head", { key: canonicalKey, exists: h2.exists, contentLength: h2.contentLength, eTag: h2.eTag }); } catch {}; if (!h2.exists) throw new Error('canonical missing'); }
    catch (e: any) {
      log('ext_bundles.finalize.storage_error', { key: canonicalKey, code: 'CANONICAL_MISSING', message: e?.message });
      throw new BundleError(500, 'CANONICAL_MISSING', 'Canonical object missing');
    }
  }

  // Write manifest duplicate alongside canonical
  const manifestKey = `tenants/${tenant}/extensions/${upsertResult.extension.id}/sha256/${computedHash}/manifest.json`;
  try {
    const store2 = createS3BundleStore();
    await store2.putObject(manifestKey, Buffer.from(resolvedManifestJson, 'utf-8'), { contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable', ifNoneMatch: '*' });
  } catch (e: any) {
    const status = e?.httpStatusCode ?? e?.statusCode;
    if (status === 412 || status === 409) { try { console.info('ext.finalize.debug.manifest_exists', { key: manifestKey, status }); } catch {} }
    else { throw new BundleError(500, 'MANIFEST_STORE_FAILED', 'Failed to store manifest duplicate'); }
  }

  return {
    extension: {
      id: upsertResult.extension.id,
      name: upsertResult.extension.name,
      publisher: upsertResult.extension.publisher,
    },
    version: {
      id: upsertResult.version.id,
      version: upsertResult.version.version,
    },
    contentHash: computedHash,
    canonicalKey,
  };
}

/** Deletes a staged upload of the principal's tenant. */
export async function abortStagedBundle(principal: BundlePrincipal, key: unknown): Promise<AbortResult> {
  assertOwnStagingKey(principal, key);
  try {
    await getS3Client().send(new DeleteObjectCommand({ Bucket: getBundleBucket(), Key: key }));
  } catch (e: any) {
    const status = e?.$metadata?.httpStatusCode;
    const code = e?.name ?? e?.Code ?? e?.code;
    if (status !== 404 && code !== "NotFound") {
      log("ext_bundles.abort.s3_error", { tenant: principal.tenant, key, message: e?.message, code, status });
      throw new BundleError(500, "INTERNAL_ERROR", "Failed to clean up the staged upload. Please try again.");
    }
  }
  return { status: "deleted", key, area: "staging" };
}
