import logger from '@alga-psa/core/logger';
import { createTenantKnex } from '@alga-psa/db';
import { resolveTenantPhoneCountryCode } from '@alga-psa/telephony';
import { applyYeastarDialedNumber } from '../dialMemory';
import {
  claimYeastarExtensionRefresh,
  releaseYeastarExtensionRefresh,
} from '../extensionRefresh';
import { resolveYeastarWebhookSecret } from '../pbx/connection';
import {
  getYeastarProviderConfig,
  isYeastarExtensionSyncDue,
  markYeastarWebhookVerified,
} from '../providerState';
import {
  mapYeastarCallEnd,
  mapYeastarCallState,
  parseYeastarEnvelope,
  verifyYeastarSignature,
  YEASTAR_EVENT_CALL_END,
  YEASTAR_EVENT_CALL_STATUS,
} from '../events';
import { YEASTAR_SIGNATURE_HEADER } from '../routeConstants';
import type { YeastarRouteDeps } from './deps';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const accepted = () => jsonResponse(200, { ok: true });
const unknownTenant = () => jsonResponse(404, { error: 'unknown_tenant' });
const rateLimited = () => jsonResponse(429, { error: 'rate_limited' });
const unauthorized = () => jsonResponse(401, { error: 'invalid_signature' });
const forbidden = () => jsonResponse(403, { error: 'forbidden' });
const invalidRequest = () => jsonResponse(400, { error: 'invalid_request' });

/**
 * Webhook Event Push receiver. The PBX gives us 3–10 seconds before it treats
 * the delivery as failed, so everything past verification is enqueued and the
 * answer goes out immediately.
 *
 * Order matters: unknown slug (404) before any crypto, then the rate limit
 * (429), then the signature (401) — the signature is checked before the
 * edition/tier gate so an unentitled tenant cannot be used to probe which
 * slugs exist, and the test ping is answered before the gate so an admin can
 * verify the webhook while finishing the rest of the setup.
 */
export async function handleYeastarEvents(
  request: Request,
  tenantSlug: string,
  deps: YeastarRouteDeps,
): Promise<Response> {
  // The signature covers the bytes as delivered: read the raw body first and
  // never re-serialize it.
  const rawBody = await request.text();

  const tenantId = await deps.resolveTenantSlug(tenantSlug);
  if (!tenantId) {
    return unknownTenant();
  }

  if (!(await deps.checkRateLimit(tenantId))) {
    return rateLimited();
  }

  const { knex } = await createTenantKnex(tenantId);
  const loaded = await getYeastarProviderConfig(tenantId, knex);

  // A tenant with no yeastar row has no signing secret either, so it answers
  // exactly like a bad signature: nothing here tells an unauthenticated caller
  // whether a slug has Yeastar configured.
  const signingSecret = loaded
    ? await resolveYeastarWebhookSecret(tenantId, loaded.config.webhookSecretRef)
    : null;
  const signature = request.headers.get(YEASTAR_SIGNATURE_HEADER);
  if (!loaded || !verifyYeastarSignature(rawBody, signature, signingSecret)) {
    logger.warn('[Yeastar] Rejected a webhook delivery with an invalid signature', {
      tenantId,
      configured: Boolean(loaded),
      hasSignature: Boolean(signature),
      hasSecret: Boolean(signingSecret),
    });
    return unauthorized();
  }

  const envelope = parseYeastarEnvelope(rawBody);
  if (!envelope) {
    return invalidRequest();
  }

  if (envelope.isTest) {
    await markYeastarWebhookVerified(tenantId, knex);
    return accepted();
  }

  const availability = await deps.getProviderAvailability(tenantId);
  if (!availability.enabled || loaded.row.status !== 'active') {
    return forbidden();
  }

  if (envelope.type === YEASTAR_EVENT_CALL_END) {
    const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenantId);
    const record = mapYeastarCallEnd(envelope.msg, { config: loaded.config, defaultCountryCode });
    if (record) {
      // The PBX echoes the bare digits we dialled, which the tenant's numbering
      // plan can read as a different country's number; when this user dialled
      // them from AlgaPSA, the number we dialled is the answer.
      await deps.enqueueCanonicalCall({
        tenantId,
        record: await applyYeastarDialedNumber(tenantId, record),
      });
    }
  } else if (envelope.type === YEASTAR_EVENT_CALL_STATUS) {
    const events = mapYeastarCallState(envelope.msg, loaded.config);
    for (const event of events) {
      await deps.enqueueCallEvent({ tenantId, event });
    }
  }

  // The PBX pushes often enough that a delivery is a free daily trigger for
  // the extension map; nothing here waits on the refresh. A PBX connection we
  // have never verified would only fail the job on every delivery.
  if (loaded.config.pbx.status === 'connected' && isYeastarExtensionSyncDue(loaded.config)) {
    // One refresh per tenant per interval, claimed before the enqueue: the
    // stored stamp only moves on success, so without the claim a PBX that has
    // stopped answering would be asked again by every delivery (four per call)
    // for as long as it keeps pushing.
    if (await claimYeastarExtensionRefresh(tenantId)) {
      try {
        await deps.enqueueExtensionRefresh({ tenantId });
      } catch (error) {
        // Nothing was queued, so hand the claim back instead of letting the
        // tenant wait a day for it to lapse.
        await releaseYeastarExtensionRefresh(tenantId);
        logger.warn('[Yeastar] Could not enqueue the extension refresh', {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return accepted();
}
