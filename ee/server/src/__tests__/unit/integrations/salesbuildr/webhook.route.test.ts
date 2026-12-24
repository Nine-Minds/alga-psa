import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = '11111111-1111-4111-8111-111111111111';
const h = vi.hoisted(() => ({
  secret: 'right' as string | null,
  suspended: false,
  integration: null as any,
  live: false,
  hint: vi.fn(async () => undefined),
  received: vi.fn(async () => undefined),
  refused: vi.fn(async () => undefined),
  scheduleJob: vi.fn(async () => ({ jobId: 'j' })),
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: async () => h.secret }) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }), isTenantSuspended: async () => h.suspended, runWithTenant: async (_tenant: string, work: () => unknown) => work(),
}));
vi.mock('@alga-psa/ee-salesbuildr/lib/inbound', () => ({ saveInboundHint: h.hint }));
vi.mock('@alga-psa/ee-salesbuildr/lib/repository', () => ({
  getSalesbuildrIntegration: async () => h.integration, isRunLive: () => h.live, recordSalesbuildrWebhook: h.received, recordSalesbuildrWebhookRefused: h.refused,
}));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: async () => ({ scheduleJob: h.scheduleJob }) }));

import { POST } from '../../../../app/api/webhooks/salesbuildr/route';
import { POST as STUB } from '../../../../../../../packages/ee/src/app/api/webhooks/salesbuildr/route';

const ordered = { event: 'quote.ordered', eventId: 'evt_1', timestamp: 'T', data: { price: 999 }, metadata: { quoteId: 'quo_1' } };
const deliver = async (body: unknown, options: { secret?: string | null; tenant?: string } = {}) => {
  const { secret = 'right', tenant = TENANT } = options;
  const response = await POST(new Request(`https://psa.example.com/api/webhooks/salesbuildr?tenant=${tenant}`, {
    method: 'POST', headers: secret === null ? {} : { 'x-alga-webhook-secret': secret }, body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { secret: 'right', suspended: false, live: false });
  h.integration = {
    tenant: TENANT, integration_id: 'i1', host: 'https://acme.salesbuildr.com', is_active: true, setup_completed_at: new Date(),
    settings: { intake: { enabled: true }, opportunities: { enabled: true } },
  };
});

describe('who may deliver', () => {
  it.each([['wrong', 'wrong'], ['missing', null], ['longer', 'right-and-more']])('refuses a %s secret before reading the body, and remembers it', async (_name, secret) => {
    expect((await deliver('not json', { secret })).status).toBe(401);
    expect(h.refused).toHaveBeenCalledWith({}, TENANT);
    expect([h.received, h.hint, h.scheduleJob].some((mock) => mock.mock.calls.length > 0)).toBe(false);
  });

  it('refuses everything while no secret exists, and records nothing', async () => {
    h.secret = null;
    expect((await deliver(ordered)).status).toBe(401);
    expect(h.refused).not.toHaveBeenCalled();
  });

  it('refuses an address without a tenant', async () => {
    expect((await deliver(ordered, { tenant: 'x' })).status).toBe(400);
  });
});

it('keeps the id and event of a delivery, nothing of its data, and starts one run', async () => {
  expect(await deliver(ordered)).toEqual({ status: 200, body: { ok: true, recorded: true } });
  expect(h.hint).toHaveBeenCalledWith({}, { tenant: TENANT, realm: 'https://acme.salesbuildr.com' }, { kind: 'quote', externalId: 'quo_1', source: 'webhook', event: 'quote.ordered', eventId: 'evt_1' });
  expect(h.scheduleJob).toHaveBeenCalledWith('salesbuildr-sync', { tenantId: TENANT, integrationId: 'i1', trigger: 'webhook' }, { singletonKey: `salesbuildr-webhook:${TENANT}` });
});

it('leaves the hint to a run in progress, to finished setup, or to the schedule when nothing can be queued', async () => {
  h.live = true;
  await deliver(ordered);
  h.live = false;
  h.integration.setup_completed_at = null;
  await deliver(ordered);
  expect(h.scheduleJob).not.toHaveBeenCalled();
  h.integration.setup_completed_at = new Date();
  h.scheduleJob.mockRejectedValueOnce(new Error('no runner'));
  expect((await deliver(ordered)).status).toBe(200);
  expect(h.hint).toHaveBeenCalledTimes(3);
});

it.each([
  ['tenant_suspended', () => { h.suspended = true; }, ordered],
  ['integration_not_active', () => { h.integration.is_active = false; }, ordered],
  ['event_type_ignored', () => undefined, { ...ordered, event: 'quote.viewed' }],
  ['event_type_ignored', () => undefined, { ...ordered, metadata: {} }],
  ['not_enabled', () => { h.integration.settings.intake.enabled = false; }, ordered],
  ['not_enabled', () => { h.integration.settings.opportunities.enabled = false; }, { event: 'opportunity.updated', metadata: { opportunityId: 'o1' } }],
])('acknowledges what it does not act on: %s', async (reason, arrange, body) => {
  arrange();
  expect(await deliver(body)).toEqual({ status: 200, body: { ok: true, recorded: false, reason } });
  expect(h.hint).not.toHaveBeenCalled();
});

it('refuses a body that is not JSON or is too large', async () => {
  expect((await deliver('{')).status).toBe(400);
  expect((await deliver('[]')).status).toBe(400);
  expect((await deliver(JSON.stringify({ ...ordered, data: 'x'.repeat(1024 * 1024) }))).status).toBe(413);
  expect(h.hint).not.toHaveBeenCalled();
});

it('asks for another try when the hint cannot be stored', async () => {
  h.hint.mockRejectedValueOnce(new Error('database away'));
  expect((await deliver(ordered)).status).toBe(500);
});

it('does not exist in Community Edition', async () => {
  expect((await (STUB as any)(new Request('https://psa.example.com/api/webhooks/salesbuildr', { method: 'POST' }))).status).toBe(404);
});
