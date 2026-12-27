/** @vitest-environment node */
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  fallback: vi.fn(),
  process: vi.fn(),
  tier: vi.fn(),
  publish: vi.fn(),
  workflow: vi.fn(),
}));
vi.mock('@alga-psa/core/rateLimit', async original => ({
  ...(await original<typeof import('@alga-psa/core/rateLimit')>()),
  limitPublicIngress: async () => null,
}));
vi.mock('../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler', async original => ({
  ...(await original<typeof import('../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler')>()),
  findIntegrationForWebhook: mocks.lookup,
  findActiveNinjaOneWebhookSecret: mocks.fallback,
  handleNinjaOneWebhook: mocks.process,
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTenantTierAccess: mocks.tier,
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: {} }) }));
vi.mock('@alga-psa/db', async original => ({
  ...(await original<typeof import('@alga-psa/db')>()),
  isTenantSuspended: async () => true,
}));
vi.mock('@shared/events/publisher', () => ({ publishEvent: mocks.publish }));
vi.mock('server/src/lib/eventBus/publishers', () => ({ publishWorkflowEvent: mocks.workflow }));

import { POST } from '../../../../../ee/server/src/app/api/webhooks/ninjaone/route';
import { getNinjaOneWebhookSecret } from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookSettings';

const secret = 'ninjaone-fixture-signing-material';
const body = JSON.stringify({ organizationId: 7, type: 'ACTIVITY' });
const signature = createHmac('sha256', secret).update(body).digest('hex');

function send(headers: Record<string, string> = {}, tenant?: string) {
  const url = new URL('https://example.test/api/webhooks/ninjaone');
  if (tenant) url.searchParams.set('tenant', tenant);
  return POST(new NextRequest(url, { method: 'POST', body, headers }));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.process.mockResolvedValue({ success: true, processed: true });
});
it.each([null, '', 'bad-json', [], { webhookSecret: true }, { webhookSecret: '  ' }])(
  'T020/T021 rejects missing or invalid settings %j', async settings => {
    expect(getNinjaOneWebhookSecret(settings)).toBeNull();
    mocks.lookup.mockResolvedValue({ tenantId: 'fixture', integration: { settings } });
    expect((await send({ 'x-alga-webhook-secret': secret })).status).toBe(401);
    expect(mocks.tier).not.toHaveBeenCalled();
    expect(mocks.process).not.toHaveBeenCalled();
  }
);
it.each([{ webhookSecret: secret }, JSON.stringify({ webhookSecret: secret })])(
  'T020–T022 authenticates both settings formats only with valid proof', async settings => {
    expect(getNinjaOneWebhookSecret(settings)).toBe(secret);
    mocks.lookup.mockResolvedValue({ tenantId: 'fixture', integration: { settings } });
    for (const headers of [{}, { 'x-alga-webhook-secret': 'bad' }, { 'x-ninja-signature': 'bad' }]) {
      expect((await send(headers as Record<string, string>)).status).toBe(401);
    }
    expect(mocks.process).not.toHaveBeenCalled();
    expect(await (await send({ 'x-ninja-signature': signature })).json()).toMatchObject({ processed: true });
    expect(await (await send({ 'x-alga-webhook-secret': secret })).json()).toMatchObject({ processed: true });
    expect(mocks.process).toHaveBeenCalledTimes(2);
  }
);
it('T022 hides mapping state from invalid requests and preserves authenticated skips', async () => {
  const context = { tenantId: 'fixture', integration: { settings: { webhookSecret: secret } } };
  mocks.lookup.mockResolvedValueOnce(context).mockResolvedValueOnce(null);
  const wrong = { 'x-alga-webhook-secret': 'bad' };
  const mapped = await send(wrong);
  const unmapped = await send(wrong);
  expect(unmapped.status).toBe(mapped.status);
  expect(await unmapped.json()).toEqual(await mapped.json());
  mocks.lookup.mockResolvedValueOnce(null);
  mocks.fallback.mockResolvedValue(secret);
  const lookupCount = mocks.lookup.mock.calls.length;
  expect((await send(wrong, 'fixture')).status).toBe(401);
  expect(mocks.lookup).toHaveBeenCalledTimes(lookupCount);
  expect(await (await send({ 'x-alga-webhook-secret': secret }, 'fixture')).json()).toMatchObject({ processed: false });
  mocks.lookup.mockResolvedValueOnce(context);
  mocks.tier.mockRejectedValueOnce(new Error('Denied'));
  expect(await (await send({ 'x-alga-webhook-secret': secret })).json()).toMatchObject({ processed: false });
  expect(mocks.process).not.toHaveBeenCalled();
});

it('T022 acknowledges an authenticated suspended tenant without publishing', async () => {
  const actual = await vi.importActual<typeof import('../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler')>(
    '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler',
  );
  mocks.lookup.mockResolvedValue({ tenantId: 'fixture', integration: { settings: { webhookSecret: secret } } });
  mocks.process.mockImplementation(actual.handleNinjaOneWebhook);
  const response = await send({ 'x-alga-webhook-secret': secret });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ processed: false });
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(mocks.workflow).not.toHaveBeenCalled();
});
