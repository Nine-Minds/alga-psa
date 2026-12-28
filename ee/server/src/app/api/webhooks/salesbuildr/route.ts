/**
 * Salesbuildr webhook: `POST /api/webhooks/salesbuildr?tenant=<id>`.
 *
 * Salesbuildr signs nothing; the only proof of the sender is a static header
 * the admin adds to the webhook, so a delivery with the wrong secret is
 * refused before its body is looked at. A valid one is only a hint: the event
 * name and the record's id are kept, the worker reads the record itself, and
 * nothing else of the body is stored or trusted.
 *
 * Salesbuildr repeats any answer but 2xx three times, so everything AlgaPSA
 * does not act on is acknowledged.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createTenantKnex, isTenantSuspended, runWithTenant } from '@alga-psa/db';
import {
  SALESBUILDR_SYNC_JOB,
  SALESBUILDR_WEBHOOK_EVENTS,
  SALESBUILDR_WEBHOOK_HEADER,
  SALESBUILDR_WEBHOOK_SECRET,
} from '@alga-psa/ee-salesbuildr/lib/contracts';
import { saveInboundHint } from '@alga-psa/ee-salesbuildr/lib/inbound';
import {
  getSalesbuildrIntegration,
  isRunLive,
  recordSalesbuildrWebhook,
  recordSalesbuildrWebhookRefused,
  type SalesbuildrIntegration,
} from '@alga-psa/ee-salesbuildr/lib/repository';

export const runtime = 'nodejs';

const MAX_BODY_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
const ignored = (reason: string) => NextResponse.json({ ok: true, recorded: false, reason }, { status: 200 });

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { Allow: 'POST, OPTIONS' } });
}

export async function POST(req: Request) {
  const tenant = new URL(req.url).searchParams.get('tenant') ?? '';
  if (!UUID.test(tenant)) return NextResponse.json({ error: 'Missing tenant' }, { status: 400 });
  try {
    return await runWithTenant(tenant, () => receive(req, tenant));
  } catch (error) {
    logger.error('[salesbuildr] webhook failed', { tenant, error: error instanceof Error ? error.message : String(error) });
    // Salesbuildr tries again, and the next scheduled sync finds the order anyway.
    return NextResponse.json({ error: 'Webhook could not be processed.' }, { status: 500 });
  }
}

async function receive(req: Request, tenant: string): Promise<NextResponse> {
  const secrets = await getSecretProviderInstance();
  const expected = await secrets.getTenantSecret(tenant, SALESBUILDR_WEBHOOK_SECRET);
  const provided = req.headers.get(SALESBUILDR_WEBHOOK_HEADER);
  if (!expected || !provided || !timingSafeEqual(digest(provided), digest(expected))) {
    // Without a secret there is no such webhook, and nothing to show on screen.
    if (expected) await recordSalesbuildrWebhookRefused((await createTenantKnex(tenant)).knex, tenant);
    return NextResponse.json({ error: 'Unauthorized: invalid webhook secret' }, { status: 401 });
  }

  const raw = await readBody(req);
  if (raw === null) return NextResponse.json({ error: 'Webhook body is too large' }, { status: 413 });
  const hint = readHint(raw);
  if (!hint) return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });

  const { knex } = await createTenantKnex(tenant);
  if (await isTenantSuspended(knex, tenant)) {
    return NextResponse.json({ ok: true, recorded: false, reason: 'tenant_suspended' }, { status: 200 });
  }
  const integration = await getSalesbuildrIntegration(knex, tenant);
  if (!integration?.is_active) return ignored('integration_not_active');
  await recordSalesbuildrWebhook(knex, tenant, hint.event);

  const { intake, opportunities } = integration.settings;
  const known = (SALESBUILDR_WEBHOOK_EVENTS as readonly string[]).includes(hint.event);
  if (!known || !hint.kind || !hint.externalId) return ignored('event_type_ignored');
  if (!(hint.kind === 'quote' ? intake.enabled : opportunities.enabled)) return ignored('not_enabled');

  await saveInboundHint(knex, { tenant, realm: integration.host }, {
    kind: hint.kind, externalId: hint.externalId, source: 'webhook', event: hint.event, eventId: hint.eventId,
  });
  await queueSync(integration, await getSalesbuildrIntegration(knex, tenant));
  return NextResponse.json({ ok: true, recorded: true }, { status: 200 });
}

/** A run in progress looks for new hints when it ends, so a burst of deliveries starts one run. */
async function queueSync(integration: SalesbuildrIntegration, current: SalesbuildrIntegration | null): Promise<void> {
  if (!integration.setup_completed_at || (current && isRunLive(current))) return;
  const { tenant, integration_id: integrationId } = integration;
  try {
    const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
    const runner = await initializeJobRunner();
    await runner.scheduleJob(SALESBUILDR_SYNC_JOB, { tenantId: tenant, integrationId, trigger: 'webhook' }, { singletonKey: `salesbuildr-webhook:${tenant}` });
  } catch (error) {
    // The hint is stored; the scheduled sync picks it up.
    logger.warn('[salesbuildr] webhook sync not queued', { tenant, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Null when the body is larger than the limit; reading stops there. */
async function readBody(req: Request): Promise<string | null> {
  if (Number(req.headers.get('content-length')) > MAX_BODY_BYTES) return null;
  const reader = req.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

interface Hint {
  event: string;
  eventId: string | null;
  kind: 'quote' | 'opportunity' | null;
  externalId: string | null;
}

function readHint(raw: string): Hint | null {
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const id = (value: unknown) => (typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.startsWith('unlinked:') ? value : null);
  const event = typeof body.event === 'string' ? body.event : '';
  const kind = event.startsWith('quote.') ? 'quote' : event.startsWith('opportunity.') ? 'opportunity' : null;
  return { event, eventId: id(body.eventId), kind, externalId: kind ? id(body.metadata?.[`${kind}Id`]) : null };
}
