"use server";

/**
 * Server actions for extension bundle upload flow.
 *
 * Every export is callable from the network, so every export goes through `withAuth` and
 * `authorizePublisher`. Storage and registry work lives in ../extensions/bundles/publication.
 */

import { Readable } from "node:stream";
import { withAuth, hasPermission } from "@alga-psa/auth";
import { permissionError } from "@alga-psa/ui/lib/errorHandling";
import { effectiveBufferedCap, serverActionFileLimitBytes } from "@alga-psa/storage/ingest/bufferedCap";
import { UploadSizeLimitError } from "@alga-psa/storage/ingest/errors";
import { TIER_FEATURES, type IUserWithRoles } from "@alga-psa/types";
import { assertProductAccess, getTenantProduct, ProductAccessError } from "@/lib/productAccess";
import { assertTenantTierAccess } from "server/src/lib/tier-gating/assertTierAccess";
import { isValidSha256Hash } from "../storage/bundles/types";
import {
  abortStagedBundle,
  BundleError,
  finalizeStagedBundle,
  MAX_BUNDLE_SIZE_BYTES,
  storeStagedBundle,
  type AbortResult,
  type BundlePrincipal,
  type FinalizeBundleParams,
  type FinalizeResult as PublishedBundle,
} from "../extensions/bundles/publication";

/** Who may publish: an internal user with `extension:write`, on a product and tier with extensions. */
async function authorizePublisher(
  user: IUserWithRoles,
  tenant: string,
): Promise<{ principal: BundlePrincipal } | { refusal: string }> {
  if (user.user_type === "client" || !(await hasPermission(user, "extension", "write"))) {
    return { refusal: "Permission denied: Cannot write extension" };
  }
  try {
    assertProductAccess({
      capability: "extension bundle publishing",
      productCode: await getTenantProduct(tenant),
      allowedProducts: ["psa"],
    });
    await assertTenantTierAccess(tenant, TIER_FEATURES.EXTENSIONS);
  } catch (error) {
    if (error instanceof ProductAccessError || (error as Error)?.name === "TierAccessError") {
      return { refusal: (error as Error).message };
    }
    throw error;
  }
  return { principal: { tenant, userId: user.user_id } };
}

/** Largest bundle the browser may send through extUploadProxy. It buffers because the bundle arrives inside a server-action FormData that Next holds in memory, so it is also bounded by SERVER_ACTIONS_BODY_LIMIT. */
const EXT_BUNDLE_UPLOAD_CAP_BYTES = MAX_BUNDLE_SIZE_BYTES;

function extBundleUploadLimit(): number {
  return effectiveBufferedCap(EXT_BUNDLE_UPLOAD_CAP_BYTES, serverActionFileLimitBytes(), 'EXT_BUNDLE_UPLOAD_CAP_BYTES');
}

/** The largest bundle extUploadProxy accepts, so the installer can refuse an oversized file before sending it. */
export const extGetUploadLimit = withAuth(async (user, { tenant }): Promise<{ maxBytes: number }> => {
  const access = await authorizePublisher(user, tenant);
  if ("refusal" in access) return permissionError(access.refusal);
  return { maxBytes: extBundleUploadLimit() };
});

// Initiate/presign flow removed; uploads now use server-proxied streaming.
export const extUploadProxy = withAuth(async (
  user,
  { tenant },
  formData: FormData,
): Promise<{ upload: { key: string; strategy: "staging" }; filename: string; size: number; declaredHash?: string }> => {
  const access = await authorizePublisher(user, tenant);
  if ("refusal" in access) return permissionError(access.refusal);

  const filename = String(formData.get("filename") ?? "").trim();
  const sizeRaw = String(formData.get("size") ?? "").trim();
  const declaredHashRaw = formData.get("declaredHash");
  const file = formData.get("file") as unknown as File | null;

  try { console.log(JSON.stringify({ ts: new Date().toISOString(), event: "ext_bundles.upload_proxy.action.entry", filenamePresent: filename.length > 0, sizeRaw, hasFile: Boolean(file) })); } catch {}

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

  const started = Date.now();
  const { key } = await storeStagedBundle(access.principal, {
    body: () => Readable.fromWeb((file as any).stream()),
    size,
    contentType: (file as any).type || "application/octet-stream",
  });

  try { console.log(JSON.stringify({ ts: new Date().toISOString(), event: "ext_bundles.upload_proxy.action.success", key, filename, size, durationMs: Date.now() - started })); } catch {}

  return { upload: { key, strategy: "staging" }, filename, size, ...(declaredHash ? { declaredHash } : {}) };
});

export type FinalizeParams = FinalizeBundleParams & { responseMode?: "throw" | "result" };

export type FinalizeResult = PublishedBundle;

export type FinalizeUploadResponse =
  | { success: true; data: FinalizeResult }
  | { success: false; error: { message: string; code?: string; details?: unknown } };

function formatFinalizeError(err: unknown): { message: string; code?: string; details?: unknown } {
  if (err instanceof BundleError) {
    const payload: { message: string; code?: string; details?: unknown } = {
      message: err.message,
    };
    if (err.code) payload.code = err.code;
    if (typeof err.details !== "undefined") payload.details = err.details;
    return payload;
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

export const extFinalizeUpload = withAuth(async (
  user,
  { tenant },
  params: FinalizeParams,
): Promise<FinalizeResult | FinalizeUploadResponse> => {
  const { responseMode = "throw", ...rest } = (params ?? {}) as FinalizeParams;
  const access = await authorizePublisher(user, tenant);
  try {
    // Thrown here so `responseMode: "result"` reports a refusal the same way as any other failure.
    if ("refusal" in access) throw new BundleError(403, "RBAC_FORBIDDEN", access.refusal);
    const result = await finalizeStagedBundle(access.principal, rest);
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
}) as {
  (params: FinalizeParams & { responseMode: "result" }): Promise<FinalizeUploadResponse>;
  (params: FinalizeParams & { responseMode?: "throw" }): Promise<FinalizeResult>;
};

export type AbortParams = { key: string; reason?: string };

export const extAbortUpload = withAuth(async (user, { tenant }, params: AbortParams): Promise<AbortResult> => {
  const access = await authorizePublisher(user, tenant);
  if ("refusal" in access) return permissionError(access.refusal);
  return abortStagedBundle(access.principal, params?.key);
});
