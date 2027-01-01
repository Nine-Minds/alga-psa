/**
 * Plan 2026-11-09-asset-checkout-parity — S19 (F048 / F049 / T023).
 *
 * Drives Assets → Licenses end to end:
 * 1. creates a license with N seats through the Create License form (client picker, seats),
 * 2. opens the license detail screen and checks a seat out to a contact with the S13 holder dialog,
 * 3. asserts `1 / N` on the detail screen and on the list,
 * 4. asserts the seat appears on that contact's Equipment section, linked to the license.
 *
 * Supports both standard Playwright `webServer` mode and `PLAYWRIGHT_SKIP_WEB_SERVER=true`
 * against an already-running server.
 */
import { test, expect, type Page } from '@playwright/test';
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

const SEAT_COUNT = 3;

const REQUIRED_PERMISSIONS: ReadonlyArray<{ resource: string; action: string }> = [
  { resource: 'asset', action: 'read' },
  { resource: 'contact', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'user', action: 'read' },
  { resource: 'license', action: 'read' },
  { resource: 'license', action: 'create' },
  { resource: 'license', action: 'update' },
  { resource: 'license', action: 'delete' },
];

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function grantPermissions(db: Knex, tenantId: string, userId: string): Promise<void> {
  const roleRows = await table(db, tenantId, 'user_roles')
    .where({ user_id: userId })
    .select<Array<{ role_id: string }>>('role_id');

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
    for (const { role_id: roleId } of roleRows) {
      await table(db, tenantId, 'role_permissions')
        .insert({ tenant: tenantId, role_id: roleId, permission_id: permission.permission_id })
        .onConflict(['tenant', 'role_id', 'permission_id'])
        .ignore();
    }
  }
}

async function seedFixtures(db: Knex, page: Page) {
  const tenant = await createTenantAndLogin(db, page);
  const tenantId = tenant.tenant.tenantId;
  await grantPermissions(db, tenantId, tenant.adminUser.userId);

  const clientId = uuidv4();
  const shortTag = clientId.slice(0, 6).toUpperCase();
  const clientName = `Seat Client ${shortTag}`;
  await table(db, tenantId, 'clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: clientName,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const contactId = uuidv4();
  const contactName = `Sam Seatholder ${shortTag}`;
  await table(db, tenantId, 'contacts').insert({
    contact_name_id: contactId,
    tenant: tenantId,
    client_id: clientId,
    full_name: contactName,
    contact_kind: 'person',
    email: `sam-${shortTag.toLowerCase()}@seat.test`,
  });

  return { tenantId, clientId, clientName, contactId, contactName, shortTag };
}

test.describe('Licenses: seat usage and seat holders (T023)', () => {
  test('creates a license, checks a seat out to a contact, and shows 1 / N on list, detail and the contact Equipment section', async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();

    try {
      const { tenantId, clientId, contactId, contactName, shortTag } = await seedFixtures(db, page);
      const licenseName = `Seat Suite ${shortTag}`;

      // 1. Create the license from the list screen.
      await page.goto(`${getBaseUrl()}/msp/assets/licenses`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await expect(page.locator('#licenses-create-button')).toBeVisible({ timeout: 30_000 });
      await page.locator('#licenses-create-button').click();

      await page.locator('#license-form-dialog-name').fill(licenseName);
      await page.locator('#license-form-dialog-client-trigger').click();
      await page.locator(`#license-form-dialog-client-option-${clientId}`).click();
      await page.locator('#license-form-dialog-seats').fill(String(SEAT_COUNT));
      await page.locator('#license-form-dialog-submit').click();
      await expect(page.locator('#license-form-dialog-submit')).toBeHidden({ timeout: 20_000 });

      // The new license is listed with 0 / N seats in use.
      const listRow = page.locator('[data-automation-id="licenses-table"] tbody tr', { hasText: licenseName });
      await expect(listRow).toBeVisible({ timeout: 20_000 });
      await expect(listRow).toContainText(`0 / ${SEAT_COUNT}`);

      // 2. Open the detail screen and check a seat out to the contact.
      await listRow.click();
      await page.waitForURL('**/msp/assets/licenses/*', { timeout: 30_000 });
      await expect(page.locator('#license-detail-name')).toHaveText(licenseName, { timeout: 20_000 });

      await page.locator('#license-checkout-seat-button').click();
      await expect(page.locator('#license-checkout-dialog-dialog')).toBeVisible({ timeout: 20_000 });
      await page.locator('#license-checkout-dialog-contact-picker').click();
      const contactOption = page.getByRole('option', { name: new RegExp(contactName) });
      await expect(contactOption).toBeVisible({ timeout: 20_000 });
      await contactOption.click();
      await page.locator('#license-checkout-dialog-submit').click();
      await expect(page.locator('#license-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });

      // 3a. Detail shows 1 / N and the holder by name.
      await expect(page.locator('#license-detail-seat-usage')).toContainText(`1 / ${SEAT_COUNT}`, { timeout: 20_000 });
      await expect(page.locator('[data-automation-id="license-seats-table"]')).toContainText(contactName);

      // 3b. The list shows 1 / N too.
      await page.goto(`${getBaseUrl()}/msp/assets/licenses`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await expect(page.locator('[data-automation-id="licenses-table"] tbody tr', { hasText: licenseName }))
        .toContainText(`1 / ${SEAT_COUNT}`, { timeout: 20_000 });

      // 4. The seat appears on the contact's Equipment section and links back to the license.
      await page.goto(`${getBaseUrl()}/msp/contacts/${contactId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const equipmentTile = page.locator('#contact-assets-tile');
      await expect(equipmentTile).toBeVisible({ timeout: 20_000 });
      await expect(equipmentTile).toContainText(licenseName, { timeout: 20_000 });
      await expect(equipmentTile.getByRole('link', { name: licenseName })).toHaveAttribute(
        'href',
        /\/msp\/assets\/licenses\/[0-9a-f-]{36}$/i,
      );

      // Persisted ledger row.
      const seat = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'license', holder_kind: 'contact', holder_id: contactId, state: 'open' })
        .first<{ quantity: number }>('quantity');
      expect(seat?.quantity).toBe(1);
    } finally {
      await page.close().catch(() => undefined);
      await db.destroy().catch(() => undefined);
    }
  });
});
