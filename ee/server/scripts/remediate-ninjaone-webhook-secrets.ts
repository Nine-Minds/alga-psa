import { getAdminConnection } from '@alga-psa/db/admin';
import { remediateNinjaOneWebhookSecrets } from '../src/lib/integrations/ninjaone/webhooks/remediateWebhookSecrets';

async function main() {
  const tenants = process.argv.slice(2);
  if (!tenants.length || tenants.some(tenant => !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(tenant))) {
    throw new Error('Provide the tenant UUIDs to repair');
  }
  const knex = await getAdminConnection();
  try {
    for (const tenant of new Set(tenants)) {
      const result = await remediateNinjaOneWebhookSecrets(knex, tenant);
      console.log(JSON.stringify({ tenant, ...result }));
      if (result.retry.length) process.exitCode = 1;
    }
  } finally {
    await knex.destroy();
  }
}
void main().catch(() => {
  console.error('NinjaOne webhook remediation failed');
  process.exitCode = 1;
});
