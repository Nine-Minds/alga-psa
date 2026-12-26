/**
 * The entry gate shared by the ext-bundles HTTP routes: a validated API key (no session cookies),
 * `extension:write`, the Extensions tier, then a per-principal rate limit. The tenant and user a
 * handler receives come only from the validated key.
 */
import { NextRequest, NextResponse } from 'next/server';
import { TIER_FEATURES } from '@alga-psa/types';
import { withApiKeyAuth } from '@/lib/api/middleware/apiAuthMiddleware';
import { ApiRequest, handleApiError, withPermission } from '@/lib/api/middleware/apiMiddleware';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import type { BundlePrincipal } from './publication';

const RATE_LIMIT_WINDOW_MS = parseInt(process.env.EXT_BUNDLES_RATELIMIT_WINDOW_MS ?? '60000', 10);
const RATE_LIMIT_MAX = parseInt(process.env.EXT_BUNDLES_RATELIMIT_MAX ?? '30', 10);

/** Lightweight in-memory rate limiter (sliding window). One per route. */
function createRateLimiter() {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => t >= now - RATE_LIMIT_WINDOW_MS);
    const allowed = recent.length < RATE_LIMIT_MAX;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    return allowed;
  };
}

export function bundlePublisherRoute(
  handle: (req: Request, principal: BundlePrincipal) => Promise<NextResponse>,
): (request: Request) => Promise<Response> {
  const checkRateLimit = createRateLimiter();

  const authorized = withPermission('extension', 'write')(async (req: ApiRequest) => {
    const { tenant, userId } = req.context!;
    await assertTenantTierAccess(tenant, TIER_FEATURES.EXTENSIONS);
    if (!checkRateLimit(`${tenant}:${userId}`)) {
      return NextResponse.json({ error: 'Too Many Requests', code: 'RATE_LIMIT' }, { status: 429 });
    }
    return handle(req, { tenant, userId });
  });

  return async (request) => {
    try {
      const handler = await withApiKeyAuth(authorized);
      return await handler(request as NextRequest);
    } catch (error) {
      return handleApiError(error);
    }
  };
}
