/**
 * Plan 2026-11-09-asset-checkout-parity — S13 (F018 / F019 / F020 / F021 / T011).
 *
 * Technician checks an asset out to an MSP user with an expected check-in date and note
 * from the Identity tile holder row, verifies the holder chip and due date without a reload,
 * checks the asset back in with a condition note and status, and verifies the completed stay
 * in the Checkouts panel.
 *
 * Written against the app server with `asset-checkout` enabled; NOT executed live during the
 * S13 draft step because the app server is intentionally stopped. Component and DB action
 * coverage is executed via Vitest in `packages/assets/src/components/checkouts/*.test.tsx`
 * and `server/src/test/integration/authorization/assetCheckoutRead.db.test.ts`.
 */
import { test, expect } from '@playwright/test';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import {
  applyTestEnvDefaults,
  createTenantAndLogin,
  createTestDbConnection,
  getBaseUrl,
} from './helpers/testSetup';

applyTestEnvDefaults();

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function seedCheckoutAsset(db: Knex, tenantId: string): Promise<{ assetId: string; userName: string }> {
  const clientId = uuidv4();
  await table(db, tenantId, 'clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: 'Checkout Detail Client',
    created_at: new Date(),
    updated_at: new Date(),
  });

  const user = await table(db, tenantId, 'users')
    .where({ tenant: tenantId })
    .first<{ user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null }>();

  const userName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || user?.username || 'Admin';

  const assetId = uuidv4();
  await table(db, tenantId, 'assets').insert({
    asset_id: assetId,
    tenant: tenantId,
    client_id: clientId,
    asset_tag: `CHK-${Date.now().toString().slice(-6)}`,
    name: 'ThinkPad X1 Loaner',
    asset_type: 'workstation',
    status: 'active',
    created_at: new Date(),
    updated_at: new Date(),
  });

  return { assetId, userName };
}

test.describe('Asset detail checkout & check-in flow (T011)', () => {
  test('checks an asset out to a user with due date and note, then checks it in and shows the stay in Checkouts', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();
    try {
      const tenant = await createTenantAndLogin(db, page);
      const { assetId, userName } = await seedCheckoutAsset(db, tenant.tenant.tenantId);

      await page.goto(`${getBaseUrl()}/msp/assets/${assetId}`, { waitUntil: 'domcontentloaded' });

      // Identity tile starts available with Check out action
      await expect(page.locator('#asset-holder-row')).toBeVisible();
      await page.locator('#asset-checkout-button').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeVisible();

      // Switch holder kind to User and select the active MSP user
      await page.locator('#asset-checkout-dialog-kind-user').click();
      await page.locator('#asset-checkout-dialog-user-picker').click();
      await page.getByText(userName, { exact: false }).first().click();

      // Fill expected check-in date and note, then submit
      const dueDateInput = page.locator('#asset-checkout-dialog-expected-checkin');
      await dueDateInput.fill('2026-12-31');
      await dueDateInput.press('Tab');
      await page.locator('#asset-checkout-dialog-note').fill('Loaned for client onboarding');
      await page.locator('#asset-checkout-dialog-submit').click();

      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden();

      // Holder row and Checkouts panel update immediately without reload
      await expect(page.locator('#asset-holder-chip')).toContainText(userName);
      await expect(page.locator('#asset-holder-expected-checkin')).toBeVisible();
      await expect(page.locator('#asset-bento-checkouts')).toContainText(userName);
      await expect(page.locator('#asset-bento-checkouts')).toContainText('Loaned for client onboarding');

      // Check the asset back in with a condition note
      await page.locator('#asset-checkin-button').click();
      await expect(page.locator('#asset-checkin-dialog-dialog')).toBeVisible();
      await page.locator('#asset-checkin-dialog-note').fill('Returned in good condition');
      await page.locator('#asset-checkin-dialog-submit').click();

      await expect(page.locator('#asset-checkin-dialog-dialog')).toBeHidden();

      // Holder row returns to available and Checkouts panel displays the completed stay
      await expect(page.locator('#asset-holder-unassigned')).toBeVisible();
      await expect(page.locator('#asset-bento-checkouts')).toContainText('Returned in good condition');
      await expect(page.locator('#asset-bento-checkouts')).toContainText(userName);
    } finally {
      await db.destroy();
    }
  });
});
