import { destroyTenantConnection } from '@alga-psa/db';
import { destroyAdminConnection } from '@alga-psa/db/admin';
import { listLegacyStripeWebhookTenants } from '../src/lib/payments/stripeWebhookEvents';

async function main() {
  try {
    const tenants = await listLegacyStripeWebhookTenants();
    console.log(JSON.stringify({ unresolvedTenants: tenants }));
    if (tenants.length) process.exitCode = 1;
  } finally {
    await Promise.all([destroyTenantConnection(), destroyAdminConnection()]);
  }
}
void main().catch(() => {
  console.error('Stripe webhook retirement readiness could not be verified');
  process.exitCode = 1;
});
