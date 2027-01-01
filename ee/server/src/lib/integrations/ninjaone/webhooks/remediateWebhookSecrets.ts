import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { NinjaOneClient } from '../ninjaOneClient';
import { generateWebhookSecret, registerNinjaOneWebhook } from './webhookRegistration';
import { getNinjaOneWebhookSecret, normalizeNinjaOneSettings } from './webhookSettings';

export async function remediateNinjaOneWebhookSecrets(
  knex: Knex,
  tenant: string,
): Promise<{ repaired: string[]; retry: string[] }> {
  const integrations = await tenantDb(knex, tenant).table('rmm_integrations')
    .where({ provider: 'ninjaone', is_active: true })
    .select('integration_id');
  const repaired: string[] = [];
  const retry: string[] = [];

  for (const { integration_id } of integrations) {
    const selectIntegration = (trx: Knex) => tenantDb(trx, tenant).table('rmm_integrations')
      .where({ integration_id, provider: 'ninjaone', is_active: true });
    // Commit the pending secret before registration. Retries reuse it even if the
    // provider accepted a request whose response never arrived.
    await knex.transaction(async (trx) => {
      const integration = await selectIntegration(trx).forUpdate().first();
      if (!integration || getNinjaOneWebhookSecret(integration.settings)) return;
      await selectIntegration(trx).update({
        settings: {
          ...normalizeNinjaOneSettings(integration.settings),
          webhookSecret: generateWebhookSecret(),
          webhookSecretRegistrationPending: true,
        },
        updated_at: trx.fn.now(),
      });
    });

    const result = await knex.transaction(async (trx) => {
      const integration = await selectIntegration(trx).forUpdate().first();
      const settings = normalizeNinjaOneSettings(integration?.settings);
      if (settings.webhookSecretRegistrationPending !== true) return null;
      const secret = getNinjaOneWebhookSecret(settings);
      if (!secret || !integration?.instance_url) return false;
      const client = new NinjaOneClient({ tenantId: tenant, instanceUrl: integration.instance_url });
      if (!(await registerNinjaOneWebhook(client, tenant, secret)).success) return false;
      delete settings.webhookSecretRegistrationPending;
      await selectIntegration(trx).update({
        settings: { ...settings, webhookRegisteredAt: new Date().toISOString() },
        updated_at: trx.fn.now(),
      });
      return true;
    });
    if (result === true) repaired.push(integration_id);
    if (result === false) retry.push(integration_id);
  }
  return { repaired, retry };
}
