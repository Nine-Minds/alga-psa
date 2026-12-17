/**
 * Child-process entry point for the T017 Playwright spec. Playwright's TS loader cannot import server model
 * code (`@alga-psa/db`, `@alga-psa/billing/services` are ESM and fail with "exports is not defined"), so the spec
 * runs these two real engine calls here, under vite-node (server vitest aliases), and reads the JSON result from stdout.
 *
 *   npx vite-node -c server/vitest.config.ts acceptanceServerOps.mts checkout '<json>'   -> { checkoutId, acceptanceState }
 *   npx vite-node -c server/vitest.config.ts acceptanceServerOps.mts settings '<json>'   -> { ok: true } (agreement text)
 *   npx vite-node -c server/vitest.config.ts acceptanceServerOps.mts receipt  '<json>'   -> StoreReceiptResult
 *
 * It uses the Playwright test database (createTestDbConnection) and the harness Redis / MinIO env it inherits.
 */
import { updateAssetCheckoutSettings } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { runWithTenant } from '@alga-psa/db';
import { checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import * as receiptService from '../../../../../../packages/billing/src/services/checkoutAcceptanceReceiptService';
import * as dbTestUtils from '../../../lib/testing/db-test-utils';

// CJS-interop: the named export is only reachable through `default` when tsx runs this file as ESM.
const storeCheckoutAcceptanceReceipt: typeof receiptService.storeCheckoutAcceptanceReceipt =
  (receiptService as any).storeCheckoutAcceptanceReceipt ?? (receiptService as any).default.storeCheckoutAcceptanceReceipt;
const createTestDbConnection: () => any = (dbTestUtils as any).createTestDbConnection ?? (dbTestUtils as any).default.createTestDbConnection;

async function main(): Promise<unknown> {
  const [command, raw] = process.argv.slice(2);
  const args = JSON.parse(raw ?? '{}');
  const db = createTestDbConnection();
  try {
    if (command === 'checkout') {
      const { checkout } = await checkOut(
        db, args.tenant, { kind: 'asset', id: args.assetId }, { kind: 'contact', id: args.contactId },
        { actorUserId: args.userId, source: 'manual', requiresAcceptance: true } as any,
      );
      return { checkoutId: checkout.checkout_id, acceptanceState: (checkout as any).acceptance_state };
    }
    if (command === 'settings') {
      await updateAssetCheckoutSettings(db, args.tenant, { agreement_text: args.agreementText } as any, args.userId);
      return { ok: true };
    }
    if (command === 'receipt') {
      // The blob store / file-store model read the tenant from the async context, as the job runner provides it.
      return await runWithTenant(args.tenant, () => storeCheckoutAcceptanceReceipt(args.tenant, args.decisionId, { knex: db }));
    }
    throw new Error(`unknown command ${command}`);
  } finally {
    await db.destroy();
  }
}

main()
  .then((result) => {
    process.stdout.write(`\n@@RESULT@@${JSON.stringify(result)}\n`);
    // After-commit event publishes are fire-and-forget; give them time to reach Redis, then drop the open clients.
    setTimeout(() => process.exit(0), 4000);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
