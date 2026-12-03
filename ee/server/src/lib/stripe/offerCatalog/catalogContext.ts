import logger from '@alga-psa/core/logger';
import type { BillingCatalogContext } from '@alga-psa/licensing';
import type { OfferCatalog } from './catalog';
import { CO_MANAGED_SEAT_OFFER_KEY, OfferUnavailableError } from './types';

// Keep log deduplication keys only. The catalog context itself has no process cache.
const loggedFailures = new Set<string>();

/** A stable, tenant-free label for a failure: its error code when it has a safe one, else its class. */
function failureCode(error: unknown): string {
  const candidate = (error as { code?: unknown } | null)?.code;
  const raw = typeof candidate === 'string' && candidate ? candidate : (error as Error | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(raw) ? raw : 'UNKNOWN';
}

/** Knex rewrites a failed query's message as "<sql> - <driver message>"; keep only the driver message. */
const KNEX_SQL_PREFIX = /^\s*(?:select|insert|update|delete|with)\b[\s\S]*? - /i;

function logContextLoadFailure(error: unknown, tenantId?: string): void {
  const code = failureCode(error);
  if (tenantId) {
    // A caller that names its tenant gets an operator-diagnostic line, once per tenant and code.
    const key = `${tenantId}:${code}`;
    if (loggedFailures.has(key)) return;
    loggedFailures.add(key);
    const raw = error instanceof Error ? error.message : String(error);
    logger.error(`[BillingCatalogProbe] purchase surface probe failed closed: tenant=${tenantId} code=${code} message=${raw.replace(KNEX_SQL_PREFIX, '')}`);
    return;
  }
  const unavailable = error instanceof OfferUnavailableError;
  const reason = unavailable ? `, reason ${error.reason}` : '';
  const key = `${code}${reason}`;
  if (loggedFailures.has(key)) return;
  loggedFailures.add(key);
  // Only the error code and known offer reason are safe to include in render logs.
  const message = `[offerCatalog] Billing catalog context load failed (code ${code}${reason}); co-managed purchase and trial surfaces are closed. Logged once per process per failure.`;
  // A handled unavailable offer can be reported during any page render. Next.js surfaces
  // console.error from server components in the development overlay.
  if (unavailable && process.env.NODE_ENV === 'development') {
    logger.warn(message);
  } else {
    logger.error(message);
  }
}

/** Test seam: forget which failures were already logged. */
export function resetLoggedContextLoadFailures(): void {
  loggedFailures.clear();
}

/**
 * Load request-current platform catalog settings through whichever catalog `getCatalog` provides; no
 * process cache. The server passes StripeService's catalog, the Temporal worker builds its own (see
 * workerRegistration.ts). Any failure, including obtaining the catalog, is logged and yields an
 * unsellable context.
 */
export async function loadBillingCatalogContextFrom(getCatalog: () => Promise<OfferCatalog>, tenantId?: string): Promise<BillingCatalogContext> {
  let livemode = /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY ?? process.env.STRIPE_SECRET_KEY_PLATFORM ?? '');
  let context: BillingCatalogContext = { mode: livemode ? 'live' : 'test', stripeAccount: null,
    priceId: null, source: 'unconfigured', sellable: false };
  try {
    const catalog = await getCatalog();
    livemode = await catalog.deploymentLivemode();
    const effective = await catalog.effectiveAccountSetting(livemode);
    context = {
      mode: livemode ? 'live' : 'test',
      stripeAccount: effective.stripeAccount,
      priceId: effective.priceId,
      source: effective.priceSource === 'database setting' || effective.priceSource === 'database catalog'
        ? 'database' : effective.priceSource === 'environment bootstrap' ? 'environment' : 'unconfigured',
      sellable: false,
    };
    if (!context.stripeAccount || !context.priceId) return context;
    const offer = await catalog.resolveCurrentOffer(CO_MANAGED_SEAT_OFFER_KEY, 'month');
    return { ...context, sellable: offer.scope.stripeAccount === context.stripeAccount &&
      offer.scope.livemode === livemode && offer.priceId === context.priceId };
  } catch (error) {
    logContextLoadFailure(error, tenantId);
    return context;
  }
}
