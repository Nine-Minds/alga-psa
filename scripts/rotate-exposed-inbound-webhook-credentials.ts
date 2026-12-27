import { open } from 'node:fs/promises';
import { getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb } from '@alga-psa/db';
import { rotateExposedInboundWebhookCredential } from '../server/src/lib/inboundWebhooks/credentialRotation';

async function main() {
  const [tenant, outputPath] = process.argv.slice(2);
  if (!tenant || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(tenant) || !outputPath) {
    throw new Error('Expected a tenant UUID and a new credential output path');
  }
  const output = await open(outputPath, 'wx', 0o600);
  const knex = await getAdminConnection();
  try {
    const rows = await tenantDb(knex, tenant).table('inbound_webhooks')
      .whereIn('auth_type', ['path_token', 'hmac_sha256']).select('inbound_webhook_id');
    for (const { inbound_webhook_id } of rows) {
      const secret = await rotateExposedInboundWebhookCredential(knex, tenant, inbound_webhook_id);
      if (!secret) continue;
      await output.appendFile(JSON.stringify({ webhookId: inbound_webhook_id, secret }) + '\n');
      await output.sync();
    }
  } finally {
    await output.close();
    await knex.destroy();
  }
}
void main().catch(() => {
  console.error('Credential rotation failed. Review audit records and the protected output before retrying.');
  process.exitCode = 1;
});
