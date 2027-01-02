/**
 * Plan 2026-11-12-client-portal-notices — S6 (T013).
 *
 * An MSP admin authors a notice aimed at client A through Settings → Client Portal → Notices.
 * A client-A portal user sees it in the notice bar on a portal page, dismisses it, and after a
 * reload it stays hidden. A client-B portal user never sees it.
 *
 * Run against a server with the test database:
 *   npx playwright test src/test/e2e/client-portal-notices.playwright.test.ts
 * or against a running server: PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=http://<host>:3000
 */
import { test, expect, type Page } from '@playwright/test';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import {
  applyTestEnvDefaults,
  createTenantAndLogin,
  createTestDbConnection,
  getBaseUrl,
  grantTestAdminPermissions,
  setupClientAuthSession,
} from './helpers/testSetup';

applyTestEnvDefaults();

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const table = (db: Knex, tenantId: string, name: string) => tenantDb(db, tenantId).table(name);

async function seedPortalUser(db: Knex, tenantId: string, clientId: string, name: string, roleId: string) {
  const contactId = uuidv4();
  const userId = uuidv4();
  const email = `${name.toLowerCase()}-${uuidv4().slice(0, 6)}@example.com`;
  await table(db, tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: `${name} Portal`,
    email,
    is_inactive: false,
  });
  await table(db, tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `${name.toLowerCase()}-${uuidv4().slice(0, 6)}`,
    email,
    first_name: name,
    last_name: 'Portal',
    user_type: 'client',
    is_inactive: false,
    hashed_password: 'not-a-real-hash',
    contact_id: contactId,
  });
  await table(db, tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  return { contactId, userId, email };
}

async function pickClientInAsyncPicker(page: Page, pickerId: string, clientId: string, clientName: string) {
  await page.locator(`#${pickerId}-trigger`).click();
  const searchInput = page.locator('[cmdk-input]').last();
  await expect(searchInput).toBeVisible({ timeout: 20_000 });
  await searchInput.fill(clientName);
  const option = page.locator(`#${pickerId}-option-${clientId}`);
  await expect(option).toBeVisible({ timeout: 20_000 });
  await option.click();
}

/** A portal page that renders the shared layout (and with it the notice bar). */
async function openPortal(page: Page, baseUrl: string) {
  await page.goto(`${baseUrl}/client-portal/dashboard`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/client-portal\/dashboard/, { timeout: 30_000 });
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
}

test.describe('Client portal notices (S6)', () => {
  test('T013: MSP authors a notice for client A; A sees, dismisses and stays dismissed; B never sees it', async ({ page, browser }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 1000 });
    const baseUrl = getBaseUrl();
    const db = createTestDbConnection();
    let tenantId: string | null = null;
    const message = `Planned maintenance ${uuidv4().slice(0, 8)}`;

    try {
      const tenantData = await createTenantAndLogin(db, page, {
        baseUrl,
        companyName: `S6 Notices ${uuidv4().slice(0, 6)}`,
      });
      tenantId = tenantData.tenant.tenantId;
      // Notice actions are gated on settings:read / settings:update.
      await grantTestAdminPermissions(db, tenantId, [
        { resource: 'settings', action: 'read' },
        { resource: 'settings', action: 'update' },
      ]);

      const clientA = { id: uuidv4(), name: `S6 Client Alpha ${uuidv4().slice(0, 4)}` };
      const clientB = { id: uuidv4(), name: `S6 Client Beta ${uuidv4().slice(0, 4)}` };
      for (const client of [clientA, clientB]) {
        await table(db, tenantId, 'clients').insert({ tenant: tenantId, client_id: client.id, client_name: client.name });
      }

      const roleId = uuidv4();
      await table(db, tenantId, 'roles').insert({ tenant: tenantId, role_id: roleId, role_name: 'User', msp: false, client: true });
      const userA = await seedPortalUser(db, tenantId, clientA.id, 'Alice', roleId);
      const userB = await seedPortalUser(db, tenantId, clientB.id, 'Bob', roleId);

      // --- MSP: author the notice through the settings UI ---
      await page.goto(`${baseUrl}/msp/settings/client-portal`, { waitUntil: 'domcontentloaded' });
      await page.locator('#client-portal-add-notice-button').click();
      // Dialog renders its element id as `${id}-dialog`.
      await expect(page.locator('#client-portal-notice-dialog-dialog')).toBeVisible({ timeout: 30_000 });

      await page.locator('#client-portal-notice-entry-default-message').fill(message);
      await page.getByRole('radio', { name: 'Specific clients' }).click();
      await pickClientInAsyncPicker(page, 'client-portal-notice-client-picker', clientA.id, clientA.name);
      // Close the multi-select list before saving: the open list covers the rest of the dialog,
      // and the trigger toggles it.
      await page.locator('#client-portal-notice-client-picker-trigger').click();
      await expect(page.locator(`#client-portal-notice-client-picker-option-${clientA.id}`)).toHaveCount(0);

      // The preview renders the unsaved notice through the portal bar.
      await expect(page.locator('#client-portal-notice-preview-frame')).toContainText(message);
      // The audience line names the client and never shows an id.
      await expect(page.locator('#client-portal-notice-audience')).toContainText(clientA.name, { timeout: 20_000 });

      await page.locator('#client-portal-notice-save').click();
      await expect(page.locator('#client-portal-notice-dialog-dialog')).toBeHidden({ timeout: 30_000 });

      // DataTable exposes its id as data-automation-id on the table root.
      const table_ = page.locator('[data-automation-id="client-portal-notices-table"]');
      await expect(table_).toContainText(message, { timeout: 20_000 });
      await expect(table_).toContainText(clientA.name);
      await expect(table_).toContainText('Live');
      await expect(table_).not.toContainText(UUID_PATTERN);

      const notice = await table(db, tenantId, 'client_portal_notices').whereRaw("content->'default'->>'message' = ?", [message]).first();
      expect(notice).toBeTruthy();

      // --- Client A: sees it, dismisses it, reload keeps it hidden ---
      const contextA = await browser.newContext();
      const pageA = await contextA.newPage();
      await setupClientAuthSession(pageA, userA.userId, userA.email, tenantId, baseUrl, db);
      await openPortal(pageA, baseUrl);
      const barA = pageA.getByTestId('client-portal-notice-bar');
      await expect(barA).toContainText(message, { timeout: 30_000 });
      await pageA.locator(`#client-portal-notice-dismiss-${notice.notice_id}`).click();
      await expect(pageA.getByTestId('client-portal-notice-bar')).toHaveCount(0);

      await expect.poll(async () => {
        const rows = await table(db, tenantId as string, 'client_portal_notice_dismissals')
          .where({ notice_id: notice.notice_id, user_id: userA.userId });
        return rows.length;
      }, { timeout: 20_000 }).toBe(1);

      await pageA.reload({ waitUntil: 'domcontentloaded' });
      await pageA.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
      await expect(pageA).toHaveURL(/\/client-portal\/dashboard/);
      await expect(pageA.getByTestId('client-portal-notice-bar')).toHaveCount(0);
      await expect(pageA.locator('body')).not.toContainText(message);
      await contextA.close();

      // --- Client B: never sees it ---
      const contextB = await browser.newContext();
      const pageB = await contextB.newPage();
      await setupClientAuthSession(pageB, userB.userId, userB.email, tenantId, baseUrl, db);
      await openPortal(pageB, baseUrl);
      await expect(pageB.getByTestId('client-portal-notice-bar')).toHaveCount(0);
      await expect(pageB.locator('body')).not.toContainText(message);
      await contextB.close();
    } finally {
      if (tenantId) {
        for (const name of [
          'client_portal_notice_dismissals', 'client_portal_notice_targets', 'client_portal_notices', 'user_roles',
        ]) {
          await table(db, tenantId, name).del().catch(() => undefined);
        }
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
