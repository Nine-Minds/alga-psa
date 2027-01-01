"use server";

/**
 * Server actions for extension bundle upload flow.
 * - Business logic and IO live here.
 * - Every export is callable from the browser, so each action authenticates and authorizes its caller.
 * - API routes add API-key auth/rate-limiting/logging and delegate to these actions.
 */

import { randomUUID } from "node:crypto";
import { CopyObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { createS3BundleStore } from "../storage/bundles/s3-bundle-store";
import { isValidSha256Hash, objectKeyFor, normalizeBasePrefix } from "../storage/bundles/types";
import { Readable } from "node:stream";
import { effectiveBufferedCap, serverActionFileLimitBytes } from "@alga-psa/storage/ingest/bufferedCap";
import { UploadSizeLimitError } from "@alga-psa/storage/ingest/errors";
import * as fzstd from "fzstd";
import * as tarStream from "tar-stream";
import { getS3Client, getBundleBucket } from "../storage/s3-client";
import { createTenantKnex } from '@/lib/db/index';
import { isClientUserType } from '@alga-psa/types';
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import { BundlePolicyError, hashSha256Stream } from "../extensions/bundles/verify";
import {
  assertSameManifest,
  assertStagingUnchanged,
  checkPublishSignature,
  copyPrecondition,
  deriveManifestFields,
  readBundledManifest,
  registerBundleManifestExtractor,
} from "../extensions/bundles/publishPolicy";
import { stagingObjectChanged } from "../storage/bundles/pinned-etag";
import { parseManifestJson, type ManifestV2 } from "../extensions/bundles/manifest";
import {
  ExtensionEntryRefusedError,
  isDuplicateExtensionVersionError,
  upsertVersionFromManifest,
} from "../extensions/registry-v2";
import { ensureRegistryV2KnexRepo } from "../extensions/registry-v2-repo-knex";
import type { Knex } from "knex";
import { getAdminConnection } from '@alga-psa/db/admin';
import { hasPermission, withAuth } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
// import { createTenantKnex } from '@/lib/db/index';

//
// Prefer a global/admin knex since registry tables are global
async function getAdminKnex(): Promise<Knex> {
  try {
    return await getAdminConnection();
  } catch {}
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    // const { createTenantKnex } = require('@/lib/db');
    const out = await createTenantKnex();
    return out.knex as Knex;
  } catch (e) {
    throw new Error('RegistryV2: failed to resolve a Knex connection for repository registration');
  }
}

/** Error with HTTP status and machine code for route mapping */
class HttpError extends Error {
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

const MAX_BUNDLE_SIZE_BYTES = 200 * 1024 * 1024; // 200 MiB: the most finalize will read back from the bundle bucket
/** Largest bundle the browser may send through extUploadProxy. It buffers because the bundle arrives inside a server-action FormData that Next holds in memory, so it is also bounded by SERVER_ACTIONS_BODY_LIMIT. */
const EXT_BUNDLE_UPLOAD_CAP_BYTES = MAX_BUNDLE_SIZE_BYTES;

function extBundleUploadLimit(): number {
  return effectiveBufferedCap(EXT_BUNDLE_UPLOAD_CAP_BYTES, serverActionFileLimitBytes(), 'EXT_BUNDLE_UPLOAD_CAP_BYTES');
}

/** The largest bundle extUploadProxy accepts, so the installer can refuse an oversized file before sending it. */
export async function extGetUploadLimit(): Promise<{ maxBytes: number }> {
  return { maxBytes: extBundleUploadLimit() };
}
const BASE_PREFIX = "sha256/";

/** Bundles are published by staff holding extension:write, never by client-portal users. */
async function assertCanPublish(user: IUserWithRoles, tenant: string): Promise<void> {
  if (!isClientUserType(user.user_type)) {
    const { knex } = await createTenantKnex(tenant);
    if (await hasPermission(user, 'extension', 'write', knex)) return;
  }
  throw new HttpError(403, 'FORBIDDEN', 'Insufficient permissions');
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Which of the tenant's own storage areas a bundle key names; null for any other key. */
function bundleKeyArea(key: string, tenant: string): "staging" | "canonical" | null {
  const [root, owner, area, id, ...rest] = key.split('/');
  if (root !== 'tenants' || owner !== tenant || !UUID_PATTERN.test(id ?? '')) return null;
  if (area === '_staging') {
    return rest.length === 1 && rest[0] === 'bundle.tar.zst' ? 'staging' : null;
  }
  if (area === 'extensions') {
    const [algorithm, hash, file] = rest;
    return rest.length === 3 && algorithm === 'sha256' && isValidSha256Hash(hash) && file === 'bundle.tar.zst'
      ? 'canonical'
      : null;
  }
  return null;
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

registerBundleManifestExtractor(extractManifestFromBundle);

// Types
// Initiate/presign flow removed; uploads now use server-proxied streaming.
export const extUploadProxy = withAuth(async (user, { tenant }, formData: FormData): Promise<{ upload: { key: string; strategy: "staging" }; filename: string; size: number; declaredHash?: string; }> => {
  await assertCanPublish(user, tenant);

  const filename = String(formData.get("filename") ?? "").trim();
  const sizeRaw = String(formData.get("size") ?? "").trim();
  const declaredHashRaw = formData.get("declaredHash");
  const file = formData.get("file") as unknown as File | null;

  try { console.log(JSON.stringify({ ts: new Date().toISOString(), event: "ext_bundles.upload_proxy.action.entry", tenant, userId: user.user_id, filenamePresent: filename.length > 0, sizeRaw, hasFile: Boolean(file) })); } catch {}

  if (!filename) throw new Error("filename is required");
  if (!sizeRaw) throw new Error("size is required");
  const size = Number(sizeRaw);
  if (!Number.isFinite(size) || size <= 0) throw new Error("size must be a positive number");
  const uploadLimit = extBundleUploadLimit();
  if (size > uploadLimit) throw new UploadSizeLimitError(uploadLimit);

  let declaredHash: string | undefined;
  if (typeof declaredHashRaw === "string" && declaredHashRaw.length > 0) {
    if (!isValidSha256Hash(declaredHashRaw)) throw new Error("declaredHash must be 64-char lowercase hex sha256");
    declaredHash = declaredHashRaw;
  }

  if (!file || typeof (file as any).stream !== "function") throw new Error("file is required and must be a File");
  if ((file as any).size > uploadLimit) throw new UploadSizeLimitError(uploadLimit);

  const key = `tenants/${tenant}/_staging/${randomUUID()}/bundle.tar.zst`;

  const contentType: string = (file as any).type || "application/octet-stream";

  const started = Date.now();
  // Preflight: verify bucket exists; surface clear error if not
  try {
    const s3 = getS3Client();
    const Bucket = getBundleBucket();
    await s3.send(new HeadBucketCommand({ Bucket } as any));
  } catch (e: any) {
    const code = (e?.code || e?.name || '').toString();
    const message = typeof e?.message === 'string' ? e.message : '';
    if (code === 'BUNDLE_CONFIG_MISSING') {
      throw new HttpError(500, 'BUNDLE_CONFIG_MISSING', 'Extension bundle storage not configured (set STORAGE_S3_BUCKET and STORAGE_S3_REGION; optionally STORAGE_S3_BUNDLE_BUCKET)');
    }
    if (/Missing required environment variable/i.test(message)) {
      throw new HttpError(500, 'BUNDLE_CONFIG_MISSING', 'Extension bundle storage not configured (set STORAGE_S3_BUCKET and STORAGE_S3_REGION; optionally STORAGE_S3_BUNDLE_BUCKET)');
    }
    throw new HttpError(500, "BUCKET_NOT_FOUND", "Storage bucket not found. Please contact an administrator to configure extension storage.");
  }
  const store = createS3BundleStore();
  try {
    const webStream = (file as any).stream() as unknown as ReadableStream;
    const nodeStream = Readable.fromWeb(webStream as any);

    await store.putObject(
      key,
      nodeStream as unknown as NodeJS.ReadableStream,
      { contentType, ifNoneMatch: "*", contentLength: size }
    );
  } catch (e: any) {
    const status = e?.httpStatusCode ?? e?.statusCode;
    const code = (e?.code || e?.name || '').toString();
    try { console.log(JSON.stringify({ ts: new Date().toISOString(), event: "ext_bundles.upload_proxy.action.s3_error", tenant, userId: user.user_id, message: typeof e?.message === "string" ? e.message : String(e), status, code })); } catch {}
    if (code === 'NoSuchBucket' || status === 404) {
      throw new HttpError(500, 'BUCKET_NOT_FOUND', 'Storage bucket not found. Please contact an administrator to configure extension storage.');
    }
    throw new HttpError(500, 'S3_PUT_FAILED', 'Failed to store upload. Please try again.');
  }

  try { console.log(JSON.stringify({ ts: new Date().toISOString(), event: "ext_bundles.upload_proxy.action.success", tenant, userId: user.user_id, key, filename, size, durationMs: Date.now() - started })); } catch {}

  return { upload: { key, strategy: "staging" }, filename, size, ...(declaredHash ? { declaredHash } : {}) };
});

export type FinalizeParams = {
  key: string;
  size?: number;
  declaredHash?: string;
  manifestJson?: string;
  signature?: { text?: string; algorithm?: "cosign" | "x509" | "pgp" };
  responseMode?: "throw" | "result";
};

export type FinalizeResult = {
  extension: { id: string; name: string; publisher?: string };
  version: { id: string; version: string };
  contentHash: string;
  canonicalKey: string;
};

export type FinalizeUploadResponse =
  | { success: true; data: FinalizeResult }
  | { success: false; error: { message: string; code?: string; details?: unknown } };

type FinalizeParamsInternal = Omit<FinalizeParams, "responseMode">;

function formatFinalizeError(err: unknown): { message: string; code?: string; details?: unknown } {
  if (err instanceof HttpError || err instanceof BundlePolicyError) {
    const payload: { message: string; code?: string; details?: unknown } = {
      message: err.message,
    };
    if (err.code) payload.code = err.code;
    if (err instanceof HttpError && typeof err.details !== "undefined") payload.details = err.details;
    return payload;
  }

  if (err instanceof ExtensionEntryRefusedError) {
    return { message: err.message, code: err.code };
  }

  if (isDuplicateExtensionVersionError(err)) {
    return { message: err.message, code: err.code, details: { version: err.version } };
  }

  if (err && typeof err === "object") {
    const maybe = err as { message?: unknown; code?: unknown; details?: unknown };
    const payload: { message: string; code?: string; details?: unknown } = {
      message: "Unexpected error finalizing upload",
    };
    if (typeof maybe.code === "string" && maybe.code.length > 0) {
      payload.code = maybe.code;
    }
    if (typeof maybe.details !== "undefined") {
      payload.details = maybe.details;
    }
    return payload;
  }

  return { message: "Unexpected error finalizing upload" };
}

async function finalizeUploadInternal(params: FinalizeParamsInternal, tenant: string): Promise<FinalizeResult> {
  // Ensure Registry v2 repository is wired before any DB writes
  await ensureRegistryV2KnexRepo(getAdminKnex);
  const { key, size, declaredHash, manifestJson, signature } = params ?? ({} as any);

  // Require bundle storage configuration
  try {
    void getBundleBucket();
  } catch (e: any) {
    throw new HttpError(500, 'BUNDLE_CONFIG_MISSING', 'Extension bundle storage not configured (set STORAGE_S3_BUCKET and STORAGE_S3_REGION; optionally STORAGE_S3_BUNDLE_BUCKET)');
  }

  // Validate key
  if (typeof key !== "string" || key.trim().length === 0) {
    throw new HttpError(400, "BAD_REQUEST", "key is required");
  }
  if (bundleKeyArea(key, tenant) !== 'staging') {
    throw new HttpError(400, "BAD_REQUEST", 'invalid staging key (expected tenants/<tenant>/_staging/<id>/bundle.tar.zst)');
  }

  // Validate size (optional)
  if (typeof size !== "undefined") {
    if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
      throw new HttpError(400, "BAD_REQUEST", "size must be a positive number");
    }
    if (size > MAX_BUNDLE_SIZE_BYTES) {
      throw new HttpError(
        400,
        "BAD_REQUEST",
        `size exceeds maximum of ${MAX_BUNDLE_SIZE_BYTES} bytes`
      );
    }
  }

  // Validate declaredHash (optional)
  let declared: string | undefined;
  if (typeof declaredHash !== "undefined") {
    if (typeof declaredHash !== "string" || !isValidSha256Hash(declaredHash)) {
      throw new HttpError(
        400,
        "BAD_REQUEST",
        "declaredHash must be 64-char lowercase hex sha256"
      );
    }
    declared = declaredHash;
  }

  // Verify staging object exists before we proceed
  const store = createS3BundleStore();
  try {
    const h = await store.headObject(key);
    try { console.info("ext.finalize.debug.staging_head", { key, exists: h.exists, contentLength: h.contentLength, eTag: h.eTag }); } catch {}
    if (!h.exists) {
      throw new HttpError(400, "STAGING_NOT_FOUND", "Uploaded staging object not found in storage");
    }
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(500, "S3_HEAD_FAILED", e?.message || "Failed to head staging object");
  }

  // Stream and hash the bundle
  let got: { stream: NodeJS.ReadableStream | ReadableStream; contentType?: string; contentLength?: number; eTag?: string; lastModified?: Date };
  try {
    got = await store.getObjectStream(key);
  } catch (e: any) {
    const status = e?.httpStatusCode ?? e?.statusCode;
    const code = (e?.code || e?.name || '').toString();
    if (code === 'NoSuchBucket' || status === 404) {
      throw new HttpError(500, 'OBJECT_NOT_FOUND', 'Uploaded bundle was not found in storage. The bucket may be missing or misconfigured.');
    }
    throw new HttpError(500, 'S3_GET_FAILED', e?.message || 'Failed to read uploaded object');
  }
  const nodeStream = got.stream as NodeJS.ReadableStream;
  const hashResult = await hashSha256Stream(nodeStream, { maxBytes: MAX_BUNDLE_SIZE_BYTES });
  const computedHash = hashResult.hashHex;

  if (declared && declared !== computedHash) {
    throw new HttpError(400, "HASH_MISMATCH", "Declared hash does not match computed content hash", {
      declared,
      computed: computedHash,
    });
  }

  // canonical copy moved below after registry upsert to know tenant/extension

  // Signature policy, over the computed hash and before anything is decompressed
  const signatureCheck = checkPublishSignature(computedHash, signature?.text);

  // The manifest always comes from the hashed bytes
  let resolvedManifestJson: string;
  try {
    console.info("ext.finalize.extracting_manifest", { key });
    const extracted = await readBundledManifest({
      key,
      eTag: got.eTag,
      enforced: signatureCheck.enforced,
      extract: extractManifestFromBundle,
    });
    if (!extracted) {
      throw new HttpError(400, "MANIFEST_NOT_FOUND", "manifest.json not found in bundle");
    }
    resolvedManifestJson = extracted;
    console.info("ext.finalize.manifest_extracted", { key, length: extracted.length });
  } catch (e: any) {
    if (e instanceof HttpError || e instanceof BundlePolicyError) throw e;
    throw new HttpError(500, "MANIFEST_EXTRACTION_FAILED", `Failed to extract manifest from bundle: ${e?.message || 'unknown error'}`);
  }
  assertSameManifest(resolvedManifestJson, manifestJson);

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
    throw new HttpError(400, "INVALID_MANIFEST", "Invalid manifest", { issues: parsed.issues });
  }

  const manifest = parsed.manifest as ManifestV2;
  signatureCheck.authorizeManifest(manifest);
  const {
    ui: parsedUi,
    uiEntry: parsedUiEntry,
    endpoints: parsedEndpoints,
    runtime,
    capabilities: parsedCapabilities,
  } = deriveManifestFields(manifest);

  // manifest write moved below after canonical copy

  // Registry upsert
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

  await assertStagingUnchanged(key, got.eTag);

  const upsertResult = await upsertVersionFromManifest({
    tenantId: tenant,
    manifest,
    contentHash: computedHash,
    parsed: {
      ui: parsedUi,
      uiEntry: parsedUiEntry,
      endpoints: parsedEndpoints,
      runtime,
      capabilities: parsedCapabilities,
    },
    signature: signatureCheck.signature,
  });

  try { console.info("ext.finalize.debug.upsert_ok", { extensionId: upsertResult.extension.id, versionId: upsertResult.version.id }); } catch {}

  // Compute tenant-local canonical key and copy staging → canonical
  const canonicalKey = `tenants/${tenant}/extensions/${upsertResult.extension.id}/sha256/${computedHash}/bundle.tar.zst`;
  if (key !== canonicalKey) {
    const s3 = getS3Client();
    const bucket = getBundleBucket();
    // Pass CopySource without encoding slashes to avoid invalid source path
    const cmd = new CopyObjectCommand({ Bucket: bucket, Key: canonicalKey, CopySource: `${bucket}/${key}`, ...copyPrecondition(got.eTag) } as any);
    const mwName = `copy-if-none-match-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    s3.middlewareStack.addRelativeTo((next: any) => async (args: any) => { const req = args.request as any; req.headers = { ...(req.headers ?? {}), 'if-none-match': '*' }; return next(args); }, { name: mwName, relation: 'after', toMiddleware: 'contentLengthMiddleware' });
    try {
      await s3.send(cmd);
    } catch (e: any) {
      // 412 covers both preconditions; report the one about the source.
      if (e?.$metadata?.httpStatusCode === 412) {
        const source = await store.headObject(key);
        if (got.eTag && source.eTag !== got.eTag) throw stagingObjectChanged();
      }
      throw e;
    } finally { s3.middlewareStack.remove(mwName); }
    // Verify
    try { const h2 = await store.headObject(canonicalKey); try { console.info("ext.finalize.debug.canonical_head", { key: canonicalKey, exists: h2.exists, contentLength: h2.contentLength, eTag: h2.eTag }); } catch {}; if (!h2.exists) throw new Error('canonical missing'); }
    catch (e: any) { throw new HttpError(500, 'CANONICAL_MISSING', e?.message || 'Canonical object missing'); }
  }

  // Write manifest duplicate alongside canonical
  const manifestKey = `tenants/${tenant}/extensions/${upsertResult.extension.id}/sha256/${computedHash}/manifest.json`;
  try {
    const store2 = createS3BundleStore();
    await store2.putObject(manifestKey, Buffer.from(resolvedManifestJson, 'utf-8'), { contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable', ifNoneMatch: '*' });
  } catch (e: any) {
    const status = e?.httpStatusCode ?? e?.statusCode;
    if (status === 412 || status === 409) { try { console.info('ext.finalize.debug.manifest_exists', { key: manifestKey, status }); } catch {} }
    else { throw new HttpError(500, 'MANIFEST_STORE_FAILED', 'Failed to store manifest duplicate'); }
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

const finalizeAsCaller = withAuth(async (user, { tenant }, params: FinalizeParamsInternal): Promise<FinalizeResult> => {
  await assertCanPublish(user, tenant);
  try { console.info("ext.finalize.request", { tenant, userId: user.user_id }); } catch {}
  return finalizeUploadInternal(params, tenant);
});

export async function extFinalizeUpload(params: FinalizeParams & { responseMode: "result" }): Promise<FinalizeUploadResponse>;
export async function extFinalizeUpload(params: FinalizeParams & { responseMode?: "throw" }): Promise<FinalizeResult>;
export async function extFinalizeUpload(params: FinalizeParams): Promise<FinalizeResult | FinalizeUploadResponse> {
  const { responseMode = "throw", ...rest } = (params ?? {}) as FinalizeParams;
  try {
    const result = await finalizeAsCaller(rest as FinalizeParamsInternal);
    // withAuth returns, rather than throws, a refused write in a co-managed workspace.
    const refusal = (result as { actionError?: unknown }).actionError;
    if (typeof refusal === "string") throw new HttpError(403, "FORBIDDEN", refusal);
    if (responseMode === "result") {
      return { success: true, data: result };
    }
    return result;
  } catch (err) {
    if (responseMode === "result") {
      return { success: false, error: formatFinalizeError(err) };
    }
    throw err;
  }
}

export type AbortParams = { key: string; reason?: string };
export type AbortResult = { status: "deleted" | "noop"; key: string; area: "staging" | "canonical" };

export const extAbortUpload = withAuth(async (user, { tenant }, params: AbortParams): Promise<AbortResult> => {
  await assertCanPublish(user, tenant);
  const { key } = params ?? ({} as any);

  if (!key || typeof key !== "string") {
    throw new HttpError(400, "BAD_REQUEST", "Missing or invalid 'key' (string required)");
  }
  const area = bundleKeyArea(key, tenant);
  if (area === "canonical") {
    return { status: "noop", key, area };
  }
  if (area !== "staging") {
    throw new HttpError(400, "BAD_REQUEST", "Invalid key");
  }
  try { console.info("ext.abort.request", { tenant, userId: user.user_id, key }); } catch {}

  const client = getS3Client();
  // Ensure deletion targets the bundle bucket (not the docs bucket)
  const Bucket = getBundleBucket();
  const Key = key;

  try {
    await client.send(new DeleteObjectCommand({ Bucket, Key }));
    return { status: "deleted", key, area: "staging" };
  } catch (e: any) {
    const status = e?.$metadata?.httpStatusCode;
    const code = e?.name ?? e?.Code ?? e?.code;
    if (status === 404 || code === "NotFound") {
      return { status: "deleted", key, area: "staging" };
    }
    throw new HttpError(500, "INTERNAL_ERROR", "Failed to clean up the staged upload. Please try again.");
  }
});
