/*
Adds:
- API key authorization scoped to the caller's tenant (see bundlePublisherRoute)
- Basic in-memory rate limiting per authenticated principal with env-configurable window/max
- Structured logs for key events

TODO: Replace in-process rate limiting with centralized (e.g., Redis) in production.
*/

import { NextResponse } from "next/server";
import { abortStagedBundle } from "../../../../lib/extensions/bundles/publication";
import { bundlePublisherRoute } from "../../../../lib/extensions/bundles/publisherRoute";

type AbortRequest = {
  key: string;
  reason?: string;
};

function jsonResponse(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status });
}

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
    // ignore log failures
  }
}

export const POST = bundlePublisherRoute(async (req, principal) => {
  const actor = `${principal.tenant}:${principal.userId}`;
  log("ext_bundles.abort.request_received", { actor });

  let payload: AbortRequest;
  try {
    payload = (await req.json()) as AbortRequest;
  } catch {
    log("ext_bundles.abort.validation_failed", { actor, reason: "invalid_json" });
    return jsonResponse({ error: "Invalid JSON body", code: "BAD_REQUEST" }, 400);
  }

  const { key, reason } = payload ?? {};

  // Basic validation
  if (!key || typeof key !== "string") {
    log("ext_bundles.abort.validation_failed", { actor, reason: "key_required" });
    return jsonResponse(
      { error: "Missing or invalid 'key' (string required)", code: "BAD_REQUEST" },
      400
    );
  }
  if (typeof reason === "string" && reason.length > 0) {
    log("ext_bundles.abort.reason", { actor, reason, key });
  }

  try {
    const result = await abortStagedBundle(principal, key);
    log("ext_bundles.abort.success", { actor, key, status: result.status });
    return jsonResponse(result);
  } catch (e: any) {
    const status = e?.status ?? 500;
    const code = e?.code ?? "INTERNAL_ERROR";
    const message = typeof e?.message === "string" ? e.message : "Unexpected error during delete";
    log("ext_bundles.abort.error", { actor, key, message, code, status });
    return jsonResponse({
      error: status >= 500 ? "Failed to abort extension bundle upload." : message,
      code,
    }, status);
  }
});
