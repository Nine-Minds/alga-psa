/**
 * Plan 2026-11-09-asset-checkout-parity — S20 (F054 / F059 / T027).
 *
 * Admin creates a client-owned (`client_site`) stock location, creates an accessory
 * product (`asset_role = 'accessory'`), receives 5 units into the client location,
 * opens the client's Assets tab, checks 2 units out to a client contact from the
 * spare-stock pools section using the shared holder dialog, and verifies on-hand
 * and checked-out counts update live (3 on hand / 2 checked out) and persist.
 *
 * S20 ships `complete` with no feature flag required.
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

const REQUIRED_PERMISSIONS: ReadonlyArray<{ resource: string; action: string }> = [
  { resource: 'stock_location', action: 'create' },
  { resource: 'stock_location', action: 'read' },
  { resource: 'stock_location', action: 'update' },
  { resource: 'inventory', action: 'create' },
  { resource: 'inventory', action: 'read' },
  { resource: 'inventory', action: 'update' },
  { resource: 'asset', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'contact', action: 'read' },
  { resource: 'service', action: 'create' },
  { resource: 'service', action: 'read' },
  { resource: 'service', action: 'update' },
  { resource: 'billing', action: 'read' },
  { resource: 'billing', action: 'update' },
  { resource: 'settings', action: 'read' },
  { resource: 'user', action: 'read' },
];

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function grantPermissions(db: Knex, tenantId: string, userId: string): Promise<void> {
  const roleRows = await table(db, tenantId, 'user_roles')
    .where({ user_id: userId })
    .select<Array<{ role_id: string }>>('role_id');
  const roleIds = roleRows.map((row) => row.role_id);

  for (const { resource, action } of REQUIRED_PERMISSIONS) {
    let permission = await table(db, tenantId, 'permissions')
      .where({ resource, action, msp: true })
      .first<{ permission_id: string }>('permission_id');
    if (!permission) {
      permission = { permission_id: uuidv4() };
      await table(db, tenantId, 'permissions').insert({
        permission_id: permission.permission_id,
        tenant: tenantId,
        resource,
        action,
        msp: true,
        client: false,
      });
    }

    for (const roleId of roleIds) {
      await table(db, tenantId, 'role_permissions')
        .insert({
          tenant: tenantId,
          role_id: roleId,
          permission_id: permission.permission_id,
        })
        .onConflict(['tenant', 'role_id', 'permission_id'])
        .ignore();
    }
  }
}

test.describe('Client spare-stock pools end-to-end flow (T027)', () => {
  test('admin creates a client stock location and accessory product, receives stock, and checks 2 out to a contact on the client Assets tab', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();

    try {
      const tenant = await createTenantAndLogin(db, page);
      const tenantId = tenant.tenant.tenantId;
      const userId = tenant.adminUser.userId;
      await grantPermissions(db, tenantId, userId);

      // Seed a client, a client contact, and an active service type for the product form.
      const suffix = uuidv4().slice(0, 6);
      const clientId = uuidv4();
      const clientName = `Spare Pool Client ${suffix}`;
      await table(db, tenantId, 'clients').insert({
        client_id: clientId,
        tenant: tenantId,
        client_name: clientName,
        is_inactive: false,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const contactId = uuidv4();
      const contactName = `Casey Holder ${suffix}`;
      await table(db, tenantId, 'contacts').insert({
        contact_name_id: contactId,
        tenant: tenantId,
        client_id: clientId,
        full_name: contactName,
        email: `casey-${suffix}@example.invalid`,
        contact_kind: 'person',
      });

      const existingType = await table(db, tenantId, 'service_types')
        .where({ is_active: true })
        .first<{ id: string; name: string }>('id', 'name');
      let serviceTypeName = existingType?.name ?? '';
      if (!existingType) {
        serviceTypeName = 'Hardware Accessories';
        await table(db, tenantId, 'service_types').insert({
          id: uuidv4(),
          tenant: tenantId,
          name: serviceTypeName,
          is_active: true,
          order_number: 1,
        });
      }

      const locationName = `Acme Spare Closet ${suffix}`;
      const productName = `USB-C Travel Dock ${suffix}`;

      // 1. Create a client-owned stock location in Inventory → Locations
      await page.goto(`${getBaseUrl()}/msp/inventory/locations`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });

      await expect(page.locator('#add-stock-location-button')).toBeVisible({ timeout: 20_000 });
      await page.locator('#add-stock-location-button').click();
      await expect(page.locator('#stock-location-name')).toBeVisible();

      await page.locator('#stock-location-name').fill(locationName);
      await page.locator('#stock-location-type').click();
      await page.getByRole('option', { name: /Client site/i }).click();

      // Default checkbox is hidden for client_site locations; ClientPicker appears.
      await expect(page.locator('#stock-location-default')).toHaveCount(0);
      await page.locator('#stock-location-client').click();
      const clientOption = page.getByRole('option', { name: new RegExp(clientName) });
      await expect(clientOption).toBeVisible({ timeout: 20_000 });
      await clientOption.click();

      await page.locator('#stock-location-save').click();

      // Verify the new client stock location displays its owning client name (not UUID)
      await expect(page.locator('#stock-locations-table')).toContainText(locationName, { timeout: 20_000 });
      await expect(page.locator('#stock-locations-table')).toContainText(clientName);

      // 2. Create a tracked accessory product with asset_role = 'accessory'
      await page.goto(`${getBaseUrl()}/msp/create-product`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });

      await expect(page.locator('#quick-add-product-name')).toBeVisible({ timeout: 20_000 });
      await page.locator('#quick-add-product-name').fill(productName);

      // Pick product type
      await page.getByRole('combobox').first().click();
      await page.getByRole('option', { name: serviceTypeName }).first().click();

      // Set primary rate
      const rateInput = page.locator('#quick-add-product-price-rate-0');
      await rateInput.fill('49.00');
      await rateInput.blur();

      // Expand Inventory section, enable Track inventory, and set Asset role = Accessory
      await page.locator('#quick-add-product-inventory-toggle-section').click();
      await page.locator('#quick-add-product-track-inventory').check();
      await expect(page.locator('#quick-add-product-asset-role')).toBeVisible();
      await page.locator('#quick-add-product-asset-role').click();
      await page.getByRole('option', { name: 'Accessory' }).click();

      await page.locator('#quick-add-product-submit-button').click();

      // Wait until the product row and settings are persisted in Postgres
      let createdProduct: { service_id: string } | undefined;
      await expect
        .poll(
          async () => {
            createdProduct = await table(db, tenantId, 'service_catalog')
              .where({ service_name: productName })
              .first<{ service_id: string }>('service_id');
            return createdProduct?.service_id ?? null;
          },
          { timeout: 20_000 },
        )
        .not.toBeNull();

      const serviceId = createdProduct!.service_id;
      const createdLocation = await table(db, tenantId, 'stock_locations')
        .where({ name: locationName, client_id: clientId })
        .first<{ location_id: string }>('location_id');
      expect(createdLocation).toBeDefined();
      const locationId = createdLocation!.location_id;

      // 3. Receive 5 units into the client stock location via Inventory → Stock
      await page.goto(`${getBaseUrl()}/msp/inventory/stock`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });

      await expect(page.locator(`#receive-stock-${serviceId}`)).toBeVisible({ timeout: 20_000 });
      await page.locator(`#receive-stock-${serviceId}`).click();
      await expect(page.locator('#receive-stock-location')).toBeVisible();

      await page.locator('#receive-stock-location').click();
      await page.getByRole('option', { name: new RegExp(locationName) }).click();
      await page.locator('#receive-stock-quantity').fill('5');
      await page.locator('#receive-stock-save').click();
      await expect(page.locator('#receive-stock-quantity')).toBeHidden({ timeout: 20_000 });

      // 4. Open the client's Assets tab and verify the accessory spare-stock pool
      await page.goto(`${getBaseUrl()}/msp/clients/${clientId}?tab=assets`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });

      const poolSection = page.locator('#client-stock-pools-section');
      await expect(poolSection).toBeVisible({ timeout: 20_000 });
      const accessoriesTable = page.locator('#client-stock-pool-table-accessory');
      await expect(accessoriesTable).toContainText(productName);
      await expect(accessoriesTable).toContainText(locationName);

      const poolRow = accessoriesTable.locator('tbody tr', { hasText: productName });
      await expect(poolRow.locator('td').nth(2)).toHaveText('5');
      await expect(poolRow.locator('td').nth(3)).toHaveText('0');

      // 5. Check out quantity 2 to the client contact using the S13 holder dialog
      await page.locator(`#client-stock-pool-action-${locationId}-${serviceId}`).click();
      await expect(page.locator('#client-stock-pool-checkout-dialog-dialog')).toBeVisible({
        timeout: 20_000,
      });

      await page.locator('#client-stock-pool-checkout-dialog-contact-picker').click();
      const contactOption = page.getByRole('option', { name: new RegExp(contactName) });
      await expect(contactOption).toBeVisible({ timeout: 20_000 });
      await contactOption.click();

      await page.locator('#client-stock-pool-quantity').fill('2');
      await page.locator('#client-stock-pool-checkout-dialog-submit').click();

      await expect(page.locator('#client-stock-pool-checkout-dialog-dialog')).toBeHidden({
        timeout: 20_000,
      });

      // 6. Verify live counts update to 3 on hand / 2 checked out without page reload
      await expect(poolRow.locator('td').nth(2)).toHaveText('3', { timeout: 20_000 });
      await expect(poolRow.locator('td').nth(3)).toHaveText('2');

      // 7. Reload and confirm counts persist
      await page.reload({ waitUntil: 'domcontentloaded' });
      const reloadedRow = page
        .locator('#client-stock-pool-table-accessory tbody tr', { hasText: productName });
      await expect(reloadedRow.locator('td').nth(2)).toHaveText('3', { timeout: 20_000 });
      await expect(reloadedRow.locator('td').nth(3)).toHaveText('2');

      // Verify persisted checkout ledger row and stock level in Postgres
      const checkoutRow = await table(db, tenantId, 'checkouts')
        .where({
          item_kind: 'product',
          item_id: serviceId,
          origin_stock_location_id: locationId,
          state: 'open',
        })
        .first<{ holder_kind: string; holder_id: string; quantity: number }>(
          'holder_kind',
          'holder_id',
          'quantity',
        );
      expect(checkoutRow).toMatchObject({
        holder_kind: 'contact',
        holder_id: contactId,
        quantity: 2,
      });
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });
});
