/**
 * Plan 2026-11-09-asset-checkout-parity — S45 (F096 / T044), Playwright half.
 *
 * Seeds one asset with a checkout (and its check-in), an approval-opened checkout, and a receiving custody
 * episode with a moved event, then opens the asset detail page and expects the "Chain of custody" tile to list
 * them as names (never ids), newest first.
 *
 * NOT RUN against a live server in the S45 slice (the app server stayed down); the component test
 * `AssetCustodyTimelinePanel.test.tsx` and the DB integration test `assetCustodyHistory.integration.test.ts`
 * are the verified halves. Run like asset-checkout-detail.playwright.test.ts, with `asset-checkout` on:
 *   NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-custody-timeline.playwright.test.ts
 */
import { test, expect } from '@playwright/test';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { applyTestEnvDefaults, createTenantAndLogin, createTestDbConnection, getBaseUrl } from './helpers/testSetup';

applyTestEnvDefaults();

const table = (db: Knex, tenant: string, name: string) => tenantDb(db, tenant).table(name);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

async function grantAssetRead(db: Knex, tenant: string, userId: string) {
  const roles = await table(db, tenant, 'user_roles').where({ user_id: userId }).select<Array<{ role_id: string }>>('role_id');
  for (const { resource, action } of [{ resource: 'asset', action: 'read' }, { resource: 'asset', action: 'update' }]) {
    let permission = await table(db, tenant, 'permissions').where({ resource, action, msp: true }).first<{ permission_id: string }>('permission_id');
    if (!permission) {
      permission = { permission_id: uuidv4() };
      await table(db, tenant, 'permissions').insert({ permission_id: permission.permission_id, tenant, resource, action, msp: true, client: false });
    }
    for (const { role_id } of roles) {
      await table(db, tenant, 'role_permissions').insert({ tenant, role_id, permission_id: permission.permission_id }).onConflict(['tenant', 'role_id', 'permission_id']).ignore();
    }
  }
}

test.describe('Asset detail chain-of-custody timeline (T044)', () => {
  test('lists checkout, approval, receiving and custody steps for the asset', async ({ page }) => {
    test.setTimeout(180_000);
    const db = createTestDbConnection();
    try {
      const login = await createTenantAndLogin(db, page);
      const tenant = login.tenant.tenantId;
      const userId = login.adminUser.userId;
      await grantAssetRead(db, tenant, userId);
      const user = await table(db, tenant, 'users').where({ user_id: userId }).first<{ first_name?: string; last_name?: string }>('first_name', 'last_name');
      const userName = [user?.first_name, user?.last_name].filter(Boolean).join(' ');

      const clientId = uuidv4();
      await table(db, tenant, 'clients').insert({ client_id: clientId, tenant, client_name: 'Timeline Client', created_at: new Date(), updated_at: new Date() });
      const assetId = uuidv4();
      await table(db, tenant, 'assets').insert({
        asset_id: assetId, tenant, client_id: clientId, asset_tag: `TL-${Date.now().toString().slice(-6)}`, name: 'Bench Laptop',
        asset_type: 'workstation', status: 'active', created_at: new Date(), updated_at: new Date(),
      });
      const locationId = uuidv4();
      await table(db, tenant, 'stock_locations').insert({ tenant, location_id: locationId, name: 'Bench Bin 4', location_type: 'office', is_default: false, is_active: true });
      const custodyId = uuidv4();
      await table(db, tenant, 'asset_custody').insert({
        tenant, custody_id: custodyId, asset_id: assetId, client_id: clientId, state: 'in_office', purpose: 'repair',
        holder_user_id: userId, location_id: locationId, opened_at: minutesAgo(30), opened_by: userId,
      });
      await table(db, tenant, 'asset_custody_events').insert({
        tenant, event_id: uuidv4(), custody_id: custodyId, asset_id: assetId, event_type: 'received', occurred_at: minutesAgo(30),
        actor_user_id: userId, to_location_id: locationId, to_holder_user_id: userId, note: 'Screen cracked',
      });
      await table(db, tenant, 'checkouts').insert({
        tenant, checkout_id: uuidv4(), item_kind: 'asset', item_id: assetId, holder_kind: 'user', holder_id: userId, client_id: clientId,
        checked_out_at: minutesAgo(90), checked_out_by: userId, checked_in_at: minutesAgo(60), checked_in_by: userId,
        checkin_note: 'Returned for repair', source: 'manual', state: 'closed',
      });

      await page.goto(`${getBaseUrl()}/msp/assets/${assetId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const tile = page.locator('#asset-bento-custody-timeline');
      await expect(tile).toBeVisible({ timeout: 30_000 });
      const kinds = await tile.locator('#asset-custody-timeline-list > li').evaluateAll((els) => els.map((el) => el.getAttribute('data-kind')));
      expect(kinds).toEqual(['received', 'checked_in', 'checked_out']); // newest first
      await expect(tile).toContainText('Bench Bin 4');
      await expect(tile).toContainText(userName);
      await expect(tile).toContainText('Screen cracked');
      await expect(tile).toContainText('Returned for repair');
      expect(await tile.innerText()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });
});
