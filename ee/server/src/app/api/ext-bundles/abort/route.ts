/*
Adds:
- API-key authentication, requiring extension:write
- Basic in-memory rate limiting per actor key (ip) with env-configurable window/max
- Structured logs for key events

TODO: Replace in-process rate limiting with centralized (e.g., Redis) in production.
*/

import { NextRequest, NextResponse } from "next/server";
import { withApiKeyAuth } from "@/lib/api/middleware/apiAuthMiddleware";
import { type ApiRequest, handleApiError, withPermission } from "@/lib/api/middleware/apiMiddleware";
import { extAbortUpload } from "../../../../lib/actions/extBundleActions";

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

// Actor key (best-effort IP) from headers
function getActorKey(req: Request): string {
  // LEVERAGE: pattern trusted-client-ip
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const xr = req.headers.get("x-real-ip");
  if (xr) return xr.trim();
  return "unknown";
}

// Lightweight in-memory rate limiter (sliding window)
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.EXT_BUNDLES_RATELIMIT_WINDOW_MS ?? "60000", 10);
const RATE_LIMIT_MAX = parseInt(process.env.EXT_BUNDLES_RATELIMIT_MAX ?? "30", 10);
const rlMap: Map<string, number[]> = new Map();

function checkRateLimit(key: string): boolean {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const arr = rlMap.get(key) ?? [];
  const pruned = arr.filter((t) => t >= windowStart);
  if (pruned.length >= RATE_LIMIT_MAX) {
    rlMap.set(key, pruned);
    return false;
  }
  pruned.push(now);
  rlMap.set(key, pruned);
  return true;
}

const abortHandler = withPermission("extension", "write")(async (req: ApiRequest): Promise<NextResponse> => {
  const { tenant, userId } = req.context!;
  const actor = getActorKey(req);
  log("ext_bundles.abort.request_received", { actor, tenant, userId });

  // Rate limit
  if (!checkRateLimit(actor)) {
    log("ext_bundles.abort.rate_limited", {
      actor,
      tenant,
      userId,
      windowMs: RATE_LIMIT_WINDOW_MS,
      max: RATE_LIMIT_MAX,
    });
    return jsonResponse({ error: "Too Many Requests", code: "RATE_LIMIT" }, 429);
  }

  let payload: AbortRequest;
  try {
    payload = (await req.json()) as AbortRequest;
  } catch {
    log("ext_bundles.abort.validation_failed", { actor, tenant, userId, reason: "invalid_json" });
    return jsonResponse({ error: "Invalid JSON body", code: "BAD_REQUEST" }, 400);
  }

  const { key, reason } = payload ?? {};

  // Basic validation
  if (!key || typeof key !== "string") {
    log("ext_bundles.abort.validation_failed", { actor, tenant, userId, reason: "key_required" });
    return jsonResponse(
      { error: "Missing or invalid 'key' (string required)", code: "BAD_REQUEST" },
      400
    );
  }

  if (typeof reason === "string" && reason.length > 0) {
    log("ext_bundles.abort.reason", { actor, tenant, userId, reason, key });
  }

  try {
    const result = await extAbortUpload({ key, reason });
    if (!result?.status) {
      throw new Error("Abort returned no status");
    }
    log("ext_bundles.abort.success", { actor, tenant, userId, key, status: result.status });
    return jsonResponse(result);
  } catch (e: any) {
    const status = e?.status ?? 500;
    const code = e?.code ?? "INTERNAL_ERROR";
    const message = typeof e?.message === "string" ? e.message : "Unexpected error during delete";
    log("ext_bundles.abort.error", { actor, tenant, userId, key, message, code, status });
    return jsonResponse({
      error: status >= 500 ? "Failed to abort extension bundle upload." : message,
      code,
    }, status);
  }
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const handler = await withApiKeyAuth(abortHandler);
    return await handler(request);
  } catch (error) {
    return handleApiError(error);
  }
}
