/**
 * Read-only audit of tenant Stripe credentials and account identity.
 * Run from ee/server with the application's database and secret-provider environment.
 * stdout contains aggregates. --out writes a new private file with per-tenant exceptions.
 */
import fs from 'node:fs';
import { getAdminConnection } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createStripeClient } from '../src/lib/payments/stripeClient';
import { platformStripeAccountId } from '../src/lib/payments/stripeTenantAccount';
import { isPlatformStripeAccountIdRequired } from '../src/lib/payments/platformStripeRequirement';
import { auditStripeFallbackContinuity } from '../src/lib/payments/stripeFallbackContinuityAudit';

async function main(): Promise<void> {
  const knex = await getAdminConnection();
  try {
    const secrets = await getSecretProviderInstance();
    const trx = await knex.transaction();
    let report: Awaited<ReturnType<typeof auditStripeFallbackContinuity>>;
    try {
      await trx.raw('SET TRANSACTION READ ONLY');
      report = await auditStripeFallbackContinuity(trx, secrets, new Date(), {
        platformAccountId: platformStripeAccountId(),
        platformAccountRequired: await isPlatformStripeAccountIdRequired(),
        lookupAccount: async (secret) => (await createStripeClient(secret).accounts.retrieve()).id,
      });
    } finally {
      await trx.rollback();
    }
    const { atRisk, accountVerification, ...summary } = report;
    const out = process.argv.find((arg) => arg.startsWith('--out='))?.slice('--out='.length);
    if (out) fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    process.stdout.write(`${JSON.stringify({
      ...summary, atRisk: atRisk.length,
      accountVerification: { ...accountVerification, exceptions: undefined },
    }, null, 2)}\n`);
    process.exitCode = atRisk.length > 0 || accountVerification?.exceptions.length ? 2 : 0;
  } finally {
    await knex.destroy();
  }
}

main().catch(() => {
  process.stderr.write(`stripe fallback continuity audit failed\n`);
  process.exitCode = 1;
});
