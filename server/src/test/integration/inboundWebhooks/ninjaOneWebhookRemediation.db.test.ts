/** @vitest-environment node */
import { getWebhookAuthHeaderName } from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookRegistration';
import { NinjaOneClient } from '../../../../../ee/server/src/lib/integrations/ninjaone/ninjaOneClient';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { remediateNinjaOneWebhookSecrets } from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/remediateWebhookSecrets';
import { getNinjaOneWebhookSecret } from '../../../../../ee/server/src/lib/integrations/ninjaone/webhooks/webhookSettings';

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
