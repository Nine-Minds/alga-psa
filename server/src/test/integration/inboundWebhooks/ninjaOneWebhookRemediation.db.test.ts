/** @vitest-environment node */
import { getWebhookAuthHeaderName } from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookRegistration';
import { NinjaOneClient } from '../../../../../ee/server/src/lib/integrations/ninjaone/ninjaOneClient';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { remediateNinjaOneWebhookSecrets } from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/remediateWebhookSecrets';
import { getNinjaOneWebhookSecret } from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookSettings';

const mocks = vi.hoisted(() => ({ tier: vi.fn(), publish: vi.fn(), workflow: vi.fn() }));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: trx }) }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTenantTierAccess: mocks.tier }));
vi.mock('@shared/events/publisher', () => ({ publishEvent: mocks.publish }));
vi.mock('server/src/lib/eventBus/publishers', () => ({ publishWorkflowEvent: mocks.workflow }));
vi.mock('@alga-psa/core/rateLimit', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/core/rateLimit')>(),
  limitPublicIngress: async () => null,
}));

import { POST } from '../../../../../ee/server/src/app/api/webhooks/ninjaone/route';
import {
  findActiveNinjaOneWebhookSecret, findIntegrationForWebhook,
} from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler';

let knex: Knex;
let trx: Knex.Transaction;
let tenant: string;
let otherTenant: string;
let integration: string;
let otherIntegration: string;

beforeAll(async () => { knex = await createTestDbConnection({ recreate: false }); }, 600_000);
afterAll(async () => { await knex?.destroy(); });
beforeEach(async () => {
  trx = await knex.transaction();
  tenant = randomUUID();
  otherTenant = randomUUID();
  integration = randomUUID();
  otherIntegration = randomUUID();
  for (const id of [tenant, otherTenant]) {
    await trx('tenants').insert({ tenant: id, client_name: 'NinjaOne fixture', email: `${id}@example.test` });
  }
  await trx('rmm_integrations').insert([
    { tenant, integration_id: integration, provider: 'ninjaone', is_active: true, instance_url: 'app.ninjarmm.com', settings: { retained: true } },
    { tenant: otherTenant, integration_id: otherIntegration, provider: 'ninjaone', is_active: true, instance_url: 'app.ninjarmm.com', settings: { webhookSecret: 'existing-fixture-secret' } },
  ]);
});
afterEach(async () => { vi.restoreAllMocks(); await trx?.rollback(); });

it('T023/T028 registers only affected active integrations and can retry with the same staged secret', async () => {
  const register = vi.spyOn(NinjaOneClient.prototype, 'configureWebhook').mockResolvedValue(undefined);
  register.mockRejectedValueOnce(new Error('Provider retry fixture'));
  expect(await remediateNinjaOneWebhookSecrets(trx, tenant)).toEqual({ repaired: [], retry: [integration] });
  const pending = await trx('rmm_integrations').where({ tenant, integration_id: integration }).first();
  const staged = getNinjaOneWebhookSecret(pending.settings);
  expect(staged).toEqual(expect.any(String));
  expect(pending.settings).toMatchObject({ retained: true, webhookSecretRegistrationPending: true });

  expect(await remediateNinjaOneWebhookSecrets(trx, tenant)).toEqual({ repaired: [integration], retry: [] });
  expect(register).toHaveBeenNthCalledWith(2, expect.objectContaining({
    headers: expect.arrayContaining([expect.objectContaining({ name: getWebhookAuthHeaderName(), value: staged })]),
  }));
  expect(await remediateNinjaOneWebhookSecrets(trx, tenant)).toEqual({ repaired: [], retry: [] });
  expect(await remediateNinjaOneWebhookSecrets(trx, otherTenant)).toEqual({ repaired: [], retry: [] });
  expect(register).toHaveBeenCalledTimes(2);
  const unchanged = await trx('rmm_integrations').where({ tenant: otherTenant, integration_id: otherIntegration }).first();
  expect(getNinjaOneWebhookSecret(unchanged.settings)).toBe('existing-fixture-secret');
});

describe('T020–T022 NinjaOne route authentication with PostgreSQL lookup', () => {
  let organizationId: number;
  let assetId: string;
  const deviceId = 27;
  const secret = randomUUID();
  const custom = { [getWebhookAuthHeaderName()]: secret };

  beforeEach(async () => {
    vi.resetAllMocks();
    organizationId = randomInt(1, 2 ** 31 - 2);
    assetId = randomUUID();
    const clientId = randomUUID();
    await trx('clients').insert({ tenant, client_id: clientId, client_name: 'NinjaOne fixture client' });
    await trx('rmm_organization_mappings').insert({
      tenant, integration_id: integration, external_organization_id: String(organizationId), client_id: clientId,
    });
    await trx('assets').insert({
      tenant, asset_id: assetId, client_id: clientId, asset_tag: assetId, name: 'Fixture device',
      status: 'active', asset_type: 'unknown', agent_status: 'offline',
    });
    await trx('tenant_external_entity_mappings').insert({
      tenant, integration_type: 'ninjaone', alga_entity_type: 'asset', alga_entity_id: assetId,
      external_entity_id: String(deviceId), external_realm_id: String(organizationId),
    });
  });

  async function setSettings(settings: unknown) {
    await trx('rmm_integrations').where({ tenant, integration_id: integration }).update({
      settings: settings === null ? null : trx.raw('?::jsonb', [JSON.stringify(settings)]),
    });
    return (await trx('rmm_integrations').where({ tenant, integration_id: integration }).first('settings')).settings;
  }

  function send(hinted: boolean, headers: Record<string, string>, options?: { unmapped?: boolean; condition?: boolean }) {
    const url = new URL('https://ninjaone.example.test/api/webhooks/ninjaone');
    if (hinted) url.searchParams.set('tenant', tenant);
    const body = JSON.stringify({
      organizationId: organizationId + Number(Boolean(options?.unmapped)),
      deviceId,
      type: options?.condition ? 'CONDITION' : 'ACTIVITY',
      activityType: options?.condition ? 'CONDITION' : 'USER_LOGGED_IN',
      status: options?.condition ? 'TRIGGERED' : undefined,
    }, null, 2);
    return POST(new NextRequest(url, { method: 'POST', body, headers }));
  }

  async function expectNoProcessing() {
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(await trx('assets').where({ tenant, asset_id: assetId }).first('agent_status', 'last_seen_at'))
      .toEqual({ agent_status: 'offline', last_seen_at: null });
    expect(await trx('tickets').where({ tenant }).first('ticket_id')).toBeUndefined();
    expect(await trx('rmm_alerts').where({ tenant }).first('alert_id')).toBeUndefined();
  }

  describe.each([{ name: 'legacy URL', hinted: false }, { name: 'registered URL', hinted: true }])(
    '$name', ({ hinted }) => {
      it.each(['object', 'string'] as const)('accepts custom and raw-body HMAC proof for JSONB %s settings', async format => {
        const config = { webhookSecret: secret };
        const stored = await setSettings(format === 'object' ? config : JSON.stringify(config));
        expect(typeof stored).toBe(format);
        expect(stored).toEqual(format === 'object' ? config : JSON.stringify(config));
        const context = await findIntegrationForWebhook(organizationId, hinted ? tenant : undefined);
        expect(context).toMatchObject({ tenantId: tenant, integration: { integration_id: integration } });
        expect(getNinjaOneWebhookSecret(context?.integration.settings)).toBe(secret);
        expect(await findActiveNinjaOneWebhookSecret(tenant)).toBe(secret);

        const body = JSON.stringify({ organizationId, deviceId, type: 'ACTIVITY', activityType: 'USER_LOGGED_IN' }, null, 2);
        const hmac = createHmac('sha256', secret).update(body).digest('hex');
        for (const headers of [{}, { [getWebhookAuthHeaderName()]: randomUUID() }, { 'x-ninja-signature': '0'.repeat(64) }]) {
          expect((await send(hinted, headers as Record<string, string>)).status).toBe(401);
          expect((await send(hinted, headers as Record<string, string>, { condition: true })).status).toBe(401);
        }
        await expectNoProcessing();

        for (const headers of [custom, { 'x-ninja-signature': hmac }]) {
          const response = await send(hinted, headers);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ processed: true, action: 'status_updated' });
        }
        expect(mocks.publish).toHaveBeenCalledTimes(4);
        expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({ tenant, eventType: 'RMM_WEBHOOK_RECEIVED' }));
        expect(mocks.workflow).toHaveBeenCalledTimes(2);
        expect(mocks.workflow).toHaveBeenCalledWith(expect.objectContaining({ ctx: expect.objectContaining({ tenantId: tenant }) }));
        expect(await trx('assets').where({ tenant, asset_id: assetId }).first('agent_status')).toEqual({ agent_status: 'online' });
      });

      it.each([
        { condition: 'missing secret', settings: {} },
        { condition: 'empty secret', settings: { webhookSecret: '' } },
        { condition: 'non-string secret', settings: { webhookSecret: 123 } },
        { condition: 'null settings', settings: null },
        { condition: 'malformed string', settings: '{' },
        { condition: 'JSONB array', settings: [] },
        { condition: 'serialized non-object setting', settings: '[]' },
      ])('fails closed for $condition', async ({ settings }) => {
        expect(await setSettings(settings)).toEqual(settings);
        expect(await findActiveNinjaOneWebhookSecret(tenant)).toBeNull();
        expect((await send(hinted, custom)).status).toBe(401);
        expect((await send(hinted, custom, { condition: true })).status).toBe(401);
        await expectNoProcessing();
      });

      it('preserves mapping privacy and authenticated no-processing decisions', async () => {
        await setSettings({ webhookSecret: secret });
        const wrong = { [getWebhookAuthHeaderName()]: randomUUID() };
        const mapped = await send(hinted, wrong);
        const unmapped = await send(hinted, wrong, { unmapped: true });
        expect(mapped.status).toBe(401);
        expect(unmapped.status).toBe(mapped.status);
        expect(await unmapped.json()).toEqual(await mapped.json());
        const authenticatedUnmapped = await send(hinted, custom, { unmapped: true });
        expect(authenticatedUnmapped.status).toBe(hinted ? 200 : 401);
        if (hinted) expect(await authenticatedUnmapped.json()).toMatchObject({ processed: false, reason: 'Organization not mapped' });

        mocks.tier.mockRejectedValueOnce(new Error('Tier denied'));
        const denied = await send(hinted, custom);
        expect(denied.status).toBe(200);
        expect(await denied.json()).toMatchObject({ processed: false, reason: 'Tier access denied' });

        await trx('tenants').where({ tenant }).update({ suspended_at: trx.fn.now(), suspended_reason: 'tenant_cancelled' });
        const suspended = await send(hinted, custom);
        expect(suspended.status).toBe(200);
        expect(await suspended.json()).toMatchObject({ processed: false });
        await expectNoProcessing();
      });
    },
  );
});
