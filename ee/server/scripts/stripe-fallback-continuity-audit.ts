/**
 * Pre-upgrade audit: which tenants depend on the removed platform Stripe fallback?
 *
 * Run with the application's own database and secret-provider environment (the same DB_* and
 * SECRET_READ_CHAIN / Vault / filesystem settings the server uses), from ee/server:
 *
 *   npx tsx scripts/stripe-fallback-continuity-audit.ts [--out=report.json]
 *
 * Read-only. Prints a JSON report (also written to --out, since secret providers may log to stdout) (tenant ids, credential state and activity counts; never secret
 * values) and exits 2 when any tenant is at risk, 0 when none are.
 */
import fs from 'node:fs';
import { getAdminConnection } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { auditStripeFallbackContinuity } from '../src/lib/payments/stripeFallbackContinuityAudit';

async function main(): Promise<void> {
  const knex = await getAdminConnection();
  try {
    const report = await auditStripeFallbackContinuity(knex, await getSecretProviderInstance());
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const out = process.argv.find((arg) => arg.startsWith('--out='))?.slice('--out='.length);
    if (out) fs.writeFileSync(out, json);
    process.stdout.write(json);
    process.exitCode = report.atRisk.length > 0 ? 2 : 0;
  } finally {
    await knex.destroy();
  }
}

main().catch((error) => {
  process.stderr.write(`stripe fallback continuity audit failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
