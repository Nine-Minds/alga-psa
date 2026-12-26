/**
 * Finalize an uploaded extension bundle.
 *
 * Flow:
 *  - Authorize the API key (see bundlePublisherRoute)
 *  - Validate inputs; the key must be a staging key of the caller's tenant
 *  - Stream and hash uploaded bundle.tar.zst (sha256)
 *  - If declaredHash provided, ensure it matches computed hash
 *  - Server-side COPY staging → tenant canonical key with immutability (If-None-Match: "*")
 *  - Optionally accept manifest JSON (temporary) → validate and duplicate to canonical manifest.json
 *  - Verify signature via policy-aware stubs
 *  - Registry write via upsertVersionFromManifest
 *
 * Notes:
 *  - Route runs in app server (Node runtime)
 *  - TODO: Replace in-process rate limiting with centralized (e.g., Redis) in production.
 */
import { isValidSha256Hash } from "../../../../lib/storage/bundles/types";
import { NextResponse } from "next/server";
import { finalizeStagedBundle, MAX_BUNDLE_SIZE_BYTES } from "../../../../lib/extensions/bundles/publication";
import { bundlePublisherRoute } from "../../../../lib/extensions/bundles/publisherRoute";
import { DUPLICATE_EXTENSION_VERSION_CODE } from "../../../../lib/extensions/registry-v2";

// Structured log helper
function log(event: string, data?: Record<string, unknown>) {
  try {
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        event,
        ...(data ?? {}),
      })
    );
  } catch {
    // ignore logging failures
  }
}

// Small helper for consistent JSON responses
function json(status: number, body: unknown): NextResponse {
  return NextResponse.json(body, { status });
}

type FinalizeBody = {
  key: unknown;
  size?: unknown;
  declaredHash?: unknown;
  manifestJson?: unknown;
  signature?: unknown;
};

type SignatureInput = {
  text?: string;
  algorithm?: "cosign" | "x509" | "pgp";
};

export const POST = bundlePublisherRoute(async (req, principal) => {
  const actor = `${principal.tenant}:${principal.userId}`;

  try {
    // Parse JSON body
    let bodyRaw: unknown;
    try {
      bodyRaw = await req.json();
    } catch {
      log("ext_bundles.finalize.validation_failed", { actor, reason: "invalid_json" });
      return json(400, { error: "Invalid JSON body", code: "BAD_REQUEST" });
    }

    if (typeof bodyRaw !== "object" || bodyRaw === null) {
      log("ext_bundles.finalize.validation_failed", { actor, reason: "body_not_object" });
      return json(400, { error: "Body must be a JSON object", code: "BAD_REQUEST" });
    }
    const { key, size, declaredHash, manifestJson, signature } = bodyRaw as FinalizeBody;

    log("ext_bundles.finalize.request", {
      actor,
      key: typeof key === "string" ? key : undefined,
      declaredHash: typeof declaredHash === "string" ? declaredHash : undefined,
    });

    // Validate key
    if (typeof key !== "string" || key.trim().length === 0) {
      log("ext_bundles.finalize.validation_failed", { actor, reason: "key_required" });
      return json(400, { error: "key is required", code: "BAD_REQUEST" });
    }
    // Validate size (optional)
    if (typeof size !== "undefined") {
      if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
        log("ext_bundles.finalize.validation_failed", { actor, reason: "size_invalid" });
        return json(400, { error: "size must be a positive number", code: "BAD_REQUEST" });
      }
      if (size > MAX_BUNDLE_SIZE_BYTES) {
        log("ext_bundles.finalize.validation_failed", {
          actor,
          reason: "size_exceeds_cap",
          size,
          max: MAX_BUNDLE_SIZE_BYTES,
        });
        return json(400, {
          error: `size exceeds maximum of ${MAX_BUNDLE_SIZE_BYTES} bytes`,
          code: "BAD_REQUEST",
        });
      }
    }

    // Validate declaredHash (optional)
    let declared: string | undefined;
    if (typeof declaredHash !== "undefined") {
      if (typeof declaredHash !== "string" || !isValidSha256Hash(declaredHash)) {
        log("ext_bundles.finalize.validation_failed", { actor, reason: "declaredHash_invalid" });
        return json(400, {
          error: "declaredHash must be 64-char lowercase hex sha256",
          code: "BAD_REQUEST",
        });
      }
      declared = declaredHash;
    }

    // IO and business logic
    const sig = (signature ?? {}) as SignatureInput;
    const result = await finalizeStagedBundle(principal, {
      key,
      size: size as number | undefined,
      declaredHash: declared,
      manifestJson: manifestJson as string | undefined,
      signature: { text: sig.text, algorithm: sig.algorithm },
    });
 
    log("ext_bundles.finalize.success", {
      actor,
      contentHash: result.contentHash,
      canonicalKey: result.canonicalKey,
      extensionId: result.extension.id,
      versionId: result.version.id,
    });
 
    return json(200, result);
  } catch (err: any) {
    const status = err?.status;
    const code = err?.code ?? (status ? "ERROR" : "INTERNAL_ERROR");
    const message = typeof err?.message === "string" ? err.message : "Unexpected error";
    log("ext_bundles.finalize.error", { message, code, status });
    const httpStatus = typeof status === "number" ? status : 500;
    if (code === DUPLICATE_EXTENSION_VERSION_CODE) {
      return json(httpStatus, {
        success: false,
        error: {
          message,
          code,
          ...(err?.details ? { details: err.details } : {}),
        },
      });
    }
    const publicMessage = httpStatus >= 500 ? "Failed to finalize extension bundle." : message;
    return json(httpStatus, {
      error: publicMessage,
      code,
      ...(httpStatus < 500 && err?.details ? { details: err.details } : {}),
    });
  }
});
