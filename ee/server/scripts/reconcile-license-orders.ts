#!/usr/bin/env tsx
/**
 * One-off correction (alga-2026-0003932) of license orders left in the wrong state.
 * Run after the migrations and new code are deployed.
 *
 * Reports only, unless --apply is given. Corrections go through the product's own
 * transitions and add a history entry naming the correction. Cancelled orders are
 * never touched, and no license is ever issued by this script.
 *
 * Usage (from repo root; DB_* and Stripe secrets as for the server):
 *   npx tsx --tsconfig server/tsconfig.json ee/server/scripts/reconcile-license-orders.ts [--tenant=<tenant-id>] [--apply]
 */
import { getAdminConnection, destroyAdminConnection } from '@alga-psa/db/admin';
import { createOperatorStripeClient } from '../src/lib/payments/operatorStripeConfig';
import { reconcileLicenseOrders } from './reconcileLicenseOrdersLogic';

async function main() {
  const argv = process.argv.slice(2);
  const unknown = argv.filter((arg) => arg !== '--apply' && !arg.startsWith('--tenant='));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(' ')}`);
  const apply = argv.includes('--apply');
  const tenant = argv.find((arg) => arg.startsWith('--tenant='))?.slice('--tenant='.length);

  const knex = await getAdminConnection();
  try {
    const findings = await reconcileLicenseOrders({
      knex,
      getStripe: createOperatorStripeClient,
      apply,
      tenant,
      log: (message) => console.warn(message),
    });
    console.log(`${apply ? 'APPLY' : 'REPORT ONLY'}: ${findings.length} license order(s) in the wrong state`);
    if (findings.length) console.table(findings);
    if (apply) console.log(`Corrected: ${findings.filter((finding) => finding.applied).length}`);
  } finally {
    await destroyAdminConnection();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
