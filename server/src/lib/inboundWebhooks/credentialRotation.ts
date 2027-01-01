import { randomUUID } from 'node:crypto';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { auditLog, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { buildSecretName, buildSecretVaultPath, generateWebhookSecret } from './secrets';

export async function rotateExposedInboundWebhookCredential(
  knex: Knex,
  tenant: string,
  webhookId: string,
  userId?: string,
): Promise<string | null> {
  return knex.transaction(async trx => {
    const webhooks = () => tenantDb(trx, tenant).table('inbound_webhooks')
      .where({ inbound_webhook_id: webhookId });
    const webhook = await webhooks().select('auth_type', 'auth_config').forUpdate().first();
    const config = webhook?.auth_config ?? {};
    const pathToken = webhook?.auth_type === 'path_token' && config.credential_rotation_required === true;
    const exposedHmac = webhook?.auth_type === 'hmac_sha256' && config.hmac_exposure_confirmed === true;
    if (!pathToken && !exposedHmac) return null;

    const value = generateWebhookSecret();
    const secretName = buildSecretName(webhookId, randomUUID());
    const provider = await getSecretProviderInstance();
    await provider.setTenantSecret(tenant, secretName, value);
    // Stage the new value separately. Switching the active pointer, clearing
    // the flag and recording the audit event commit as one database operation.
    if (pathToken) {
      config.token_vault_path = buildSecretVaultPath(secretName);
      delete config.tokenVaultPath;
      delete config.credential_rotation_required;
    } else {
      config.secret_vault_path = buildSecretVaultPath(secretName);
      delete config.secretVaultPath;
      delete config.hmac_exposure_confirmed;
    }
    await webhooks().update({ auth_config: config, updated_at: trx.fn.now() });
    await auditLog(trx, {
      tenant,
      userId,
      operation: 'rotate_exposed_inbound_webhook_credential',
      tableName: 'inbound_webhooks',
      recordId: webhookId,
      changedData: {},
      details: { authType: webhook.auth_type, source: userId ? 'admin_action' : 'operator' },
    });
    return value;
  });
}
