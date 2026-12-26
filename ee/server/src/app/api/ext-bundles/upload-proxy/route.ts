/**
 * Upload Proxy: Streams browser upload to S3 via server.
 *
 * Flow:
 *  - Authorize the API key (see bundlePublisherRoute) before the request stream is read
 *  - Validate query params (filename, size, optional declaredHash)
 *  - Stream req.body into a staging object of the caller's tenant
 *  - Respond with { upload: { key, strategy: 'staging' }, filename, size }
 */

import { NextResponse } from "next/server";
import { isValidSha256Hash } from "../../../../lib/storage/bundles/types";
import { BundleError, MAX_BUNDLE_SIZE_BYTES, storeStagedBundle } from "../../../../lib/extensions/bundles/publication";
import { bundlePublisherRoute } from "../../../../lib/extensions/bundles/publisherRoute";
import { Readable } from "node:stream";

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

// Structured log helper
function log(event: string, data?: Record<string, unknown>) {
  try {
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), event, ...(data ?? {}) })
    );
  } catch {
    // ignore logging failures
  }
}

function json(status: number, body: unknown): NextResponse {
  return NextResponse.json(body, { status });
}

const WHY_BY_CODE: Record<string, string> = {
  BUNDLE_CONFIG_MISSING: "bundle_config_missing",
  BUCKET_NOT_FOUND: "bucket_missing",
  S3_PUT_FAILED: "s3_put_failed",
};

export const POST = bundlePublisherRoute(async (req, principal) => {
  const actor = `${principal.tenant}:${principal.userId}`;
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  // Entry log with context headers
  log("ext_bundles.upload_proxy.entry", {
    requestId,
    actor,
    method: "POST",
    url: req.url,
    userAgent: req.headers.get("user-agent") ?? undefined,
    contentType: req.headers.get("content-type") ?? undefined,
    contentLength: req.headers.get("content-length") ?? undefined,
  });

  try {
    const url = new URL(req.url);
    const filename = url.searchParams.get("filename");
    const sizeRaw = url.searchParams.get("size");
    const declaredHash = url.searchParams.get("declaredHash") ?? undefined;

    log("ext_bundles.upload_proxy.request", {
      requestId,
      actor,
      filename: filename ?? undefined,
      size: sizeRaw ?? undefined,
      hasBody: Boolean(req.body),
    });

    if (!filename || filename.trim().length === 0) {
      const r = json(400, { error: "filename is required", code: "BAD_REQUEST" });
      r.headers.set("x-request-id", requestId);
      r.headers.set("x-upload-proxy-why", "filename_required");
      return r;
    }
    if (!sizeRaw) {
      const r = json(400, { error: "size is required", code: "BAD_REQUEST" });
      r.headers.set("x-request-id", requestId);
      r.headers.set("x-upload-proxy-why", "size_required");
      return r;
    }
    const size = Number(sizeRaw);
    if (!Number.isFinite(size) || size <= 0) {
      const r = json(400, { error: "size must be a positive number", code: "BAD_REQUEST" });
      r.headers.set("x-request-id", requestId);
      r.headers.set("x-upload-proxy-why", "size_invalid");
      return r;
    }
    if (size > MAX_BUNDLE_SIZE_BYTES) {
      const r = json(400, {
        error: `size exceeds maximum of ${MAX_BUNDLE_SIZE_BYTES} bytes`,
        code: "BAD_REQUEST",
      });
      r.headers.set("x-request-id", requestId);
      r.headers.set("x-upload-proxy-why", "size_exceeds_cap");
      return r;
    }
    if (typeof declaredHash !== "undefined") {
      if (!isValidSha256Hash(declaredHash)) {
        const r = json(400, {
          error: "declaredHash must be 64-char lowercase hex sha256",
          code: "BAD_REQUEST",
        });
        r.headers.set("x-request-id", requestId);
        r.headers.set("x-upload-proxy-why", "declared_hash_invalid");
        return r;
      }
    }

    const contentType = req.headers.get("content-type") || DEFAULT_CONTENT_TYPE;
    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const cl = Number(contentLengthHeader);
      if (!Number.isNaN(cl) && cl !== size) {
        const r = json(400, {
          error: "content-length header does not match size param",
          code: "BAD_REQUEST",
        });
        r.headers.set("x-request-id", requestId);
        r.headers.set("x-upload-proxy-why", "content_length_mismatch");
        return r;
      }
    }

    if (!req.body) {
      const r = json(400, { error: "Missing request body", code: "BAD_REQUEST" });
      r.headers.set("x-request-id", requestId);
      r.headers.set("x-upload-proxy-why", "missing_body");
      return r;
    }

    const started = Date.now();
    const { key, eTag } = await storeStagedBundle(principal, {
      // Convert to Node stream and stream to S3; the body is never buffered.
      body: () => Readable.fromWeb(req.body as any),
      size,
      contentType,
    });

    const durationMs = Date.now() - started;
    log("ext_bundles.upload_proxy.success", { requestId, actor, key, filename, size, durationMs, eTag });

    const r = json(200, {
      upload: { key, strategy: "staging" as const },
      filename,
      size,
      ...(declaredHash ? { declaredHash } : {}),
    });
    r.headers.set("x-request-id", requestId);
    return r;
  } catch (err: any) {
    const known = err instanceof BundleError;
    const message = typeof err?.message === "string" ? err.message : "Unexpected error";
    log("ext_bundles.upload_proxy.error", { requestId, actor, message, code: known ? err.code : undefined, stack: err?.stack });
    const r = known
      ? json(err.status, { error: err.message, code: err.code })
      : json(500, { error: "Failed to prepare extension bundle upload.", code: "INTERNAL_ERROR" });
    r.headers.set("x-request-id", requestId);
    r.headers.set("x-upload-proxy-why", (known && WHY_BY_CODE[err.code]) || "unhandled_exception");
    return r;
  }
});
