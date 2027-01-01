/**
 * Plan 2026-11-09-asset-checkout-parity — S39 (F062 / F063 / T029).
 *
 * Client-portal "My equipment" with `asset-checkout` forced on:
 * 1. Jane (contact scope) holds a laptop with a dock docked on it (effective holding), an MSP-owned loaner, and
 *    an asset checkout awaiting her acceptance. She sees all of them; the pending one is in the top section.
 * 2. She accepts inline by typing her name; the page shows the state as accepted and an `acceptance_decisions`
 *    row with `method = 'portal'` exists.
 * 3. Pat, a contact-scope peer outside Jane's reports-to subtree, sees none of it.
 * 4. Cleo (client scope) also sees the item held by a client location.
 *
 * Fixtures are written straight to the ledger tables (the engine publishes events that need Redis, which a
 * Playwright process does not have); the shape matches what `checkOut` writes.
 *
 * Run with the flag forced on:
 *   NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-checkout-portal-equipment.playwright.test.ts
 * or against a running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=http://<host>:3000`) that has the flag on.
 * A server that enables `asset-checkout` by tenant targeting (FEATURE_FLAG_TENANTS__ASSET_CHECKOUT) only sees the
 * flag for listed tenants: list a fresh UUID there and pass it as S39_E2E_TENANT_ID so the test creates that tenant.
 */
import { test, expect, type Page } from '@playwright/test';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import { setContactGroups } from '../../../test-utils/contactGroups';
import {
  applyTestEnvDefaults,
  createTenantAndLogin,
  createTestDbConnection,
  getBaseUrl,
  setupClientAuthSession,
} from './helpers/testSetup';

applyTestEnvDefaults();

const AGREEMENT = 'I accept responsibility for this equipment (S39 e2e).';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const table = (db: Knex, tenantId: string, name: string) => tenantDb(db, tenantId).table(name);

interface Seeded {
  tenantId: string;
  clientId: string;
  janeUser: { userId: string; email: string };
  patUser: { userId: string; email: string };
  cleoUser: { userId: string; email: string };
}

async function seedPortalUser(
  db: Knex,
  tenantId: string,
  clientId: string,
  name: string,
  roleId: string,
  extra: { groupId?: string; managerContactId?: string } = {},
) {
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
    ...(extra.managerContactId ? { manager_contact_id: extra.managerContactId } : {}),
  });
  if (extra.groupId) await setContactGroups(db, tenantId, contactId, extra.groupId);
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

async function seedAsset(db: Knex, tenantId: string, clientId: string, name: string, extra: Record<string, unknown> = {}) {
  const assetId = uuidv4();
  await table(db, tenantId, 'assets').insert({
    tenant: tenantId, asset_id: assetId, client_id: clientId, asset_type: 'unknown', asset_tag: `E2E-${assetId.slice(0, 6)}`, name, status: 'active', ...extra,
  });
  return assetId;
}

async function seedCheckout(
  db: Knex,
  tenantId: string,
  clientId: string,
  assetId: string,
  holder: { kind: 'contact' | 'location' | 'asset'; id: string },
  extra: Record<string, unknown> = {},
) {
  const checkoutId = uuidv4();
  await table(db, tenantId, 'checkouts').insert({
    tenant: tenantId,
    checkout_id: checkoutId,
    item_kind: 'asset',
    item_id: assetId,
    quantity: 1,
    holder_kind: holder.kind,
    holder_id: holder.id,
    client_id: clientId,
    source: 'manual',
    state: 'open',
    ...extra,
  });
  return checkoutId;
}

async function openEquipment(page: Page, baseUrl: string) {
  await page.goto(`${baseUrl}/client-portal/equipment`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('client-portal-equipment')).toBeVisible({ timeout: 30_000 });
}

test.describe('Portal My equipment (S39)', () => {
  test('T029: contact sees effective, loaner and pending items, accepts inline; peers and scopes behave', async ({ page, browser }) => {
    test.setTimeout(240_000);
    const baseUrl = getBaseUrl();
    const db = createTestDbConnection();
    let tenantId: string | null = null;

    try {
      const tenantData = await createTenantAndLogin(db, page, {
        baseUrl,
        companyName: `S39 Equipment ${uuidv4().slice(0, 6)}`,
        tenantId: process.env.S39_E2E_TENANT_ID || undefined,
      });
      tenantId = tenantData.tenant.tenantId;
      // createTestTenant links its client as the tenant's default company, i.e. the MSP's own company.
      const mspClientId = tenantData.client!.clientId;
      const clientId = uuidv4();
      await table(db, tenantId, 'clients').insert({ tenant: tenantId, client_id: clientId, client_name: 'S39 Portal Client' });

      // Portal equipment requires the client-facing asset_checkout:read permission, which migration
      // 20261214140000 grants to the client Admin, Finance and User roles; mirror the User grant here.
      const userRoleId = uuidv4();
      const permissionId = uuidv4();
      await table(db, tenantId, 'roles').insert({ tenant: tenantId, role_id: userRoleId, role_name: 'User', msp: false, client: true });
      await table(db, tenantId, 'permissions').insert({
        tenant: tenantId, permission_id: permissionId, resource: 'asset_checkout', action: 'read', msp: false, client: true,
      });
      await table(db, tenantId, 'role_permissions').insert({ tenant: tenantId, role_id: userRoleId, permission_id: permissionId });

      const groupId = uuidv4();
      await table(db, tenantId, 'client_portal_visibility_groups').insert({
        tenant: tenantId, group_id: groupId, client_id: clientId, name: 'S39 contact scope', ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'contact',
      });
      const jane = await seedPortalUser(db, tenantId, clientId, 'Jane', userRoleId, { groupId });
      const pat = await seedPortalUser(db, tenantId, clientId, 'Pat', userRoleId, { groupId });
      const cleo = await seedPortalUser(db, tenantId, clientId, 'Cleo', userRoleId); // no group => client scope

      const locationId = uuidv4();
      await table(db, tenantId, 'client_locations').insert({
        tenant: tenantId, location_id: locationId, client_id: clientId, location_name: 'S39 Board Room', address_line1: '1 Main St', city: 'Austin',
        country_code: 'US', country_name: 'United States', is_active: true,
      });

      // Effective holding: a dock out to Jane's laptop; assets.contact_name_id keeps the effective contact (A5).
      const laptop = await seedAsset(db, tenantId, clientId, 'S39 Jane Laptop', { contact_name_id: jane.contactId });
      const dock = await seedAsset(db, tenantId, clientId, 'S39 Jane Dock', { contact_name_id: jane.contactId });
      await seedCheckout(db, tenantId, clientId, laptop, { kind: 'contact', id: jane.contactId }, { expected_checkin_at: new Date(Date.now() + 7 * 86_400_000) });
      await seedCheckout(db, tenantId, clientId, dock, { kind: 'asset', id: laptop });

      // MSP-owned loaner: client_id stays the MSP's own company.
      const loaner = await seedAsset(db, tenantId, mspClientId, 'S39 Loaner Tablet', { ownership: 'msp', contact_name_id: jane.contactId });
      await seedCheckout(db, tenantId, mspClientId, loaner, { kind: 'contact', id: jane.contactId });

      // Pending acceptance for Jane.
      const pendingAsset = await seedAsset(db, tenantId, clientId, 'S39 Pending Monitor', { contact_name_id: jane.contactId });
      const requestId = uuidv4();
      await table(db, tenantId, 'acceptance_requests').insert({
        tenant: tenantId, request_id: requestId, subject_kind: 'checkout', subject_id: uuidv4(), contact_id: jane.contactId,
        recipient_email: jane.email, agreement_text: AGREEMENT, agreement_version: '1',
        agreement_hash: createHash('sha256').update(AGREEMENT, 'utf8').digest('hex'), state: 'pending',
        expires_at: new Date(Date.now() + 14 * 86_400_000),
      });
      const pendingCheckoutId = await seedCheckout(db, tenantId, clientId, pendingAsset, { kind: 'contact', id: jane.contactId }, {
        acceptance_state: 'pending', acceptance_request_id: requestId,
      });
      await table(db, tenantId, 'acceptance_requests').where({ request_id: requestId }).update({ subject_id: pendingCheckoutId });

      // Location-held item: client scope only.
      const roomTv = await seedAsset(db, tenantId, clientId, 'S39 Board Room TV');
      await seedCheckout(db, tenantId, clientId, roomTv, { kind: 'location', id: locationId });

      // --- Jane ---
      await setupClientAuthSession(page, jane.userId, jane.email, tenantId, baseUrl, db);
      await openEquipment(page, baseUrl);

      const pendingSection = page.locator('#client-portal-equipment-pending');
      await expect(pendingSection).toContainText('S39 Pending Monitor');
      await expect(pendingSection).toContainText('Waiting for your response');
      const assetsSection = page.locator('#client-portal-equipment-assets');
      for (const name of ['S39 Jane Laptop', 'S39 Jane Dock', 'S39 Loaner Tablet', 'S39 Pending Monitor']) {
        await expect(assetsSection).toContainText(name);
      }
      await expect(assetsSection).toContainText('Loaner');
      await expect(assetsSection).not.toContainText('S39 Board Room TV');
      await expect(page.getByTestId('client-portal-equipment')).not.toContainText(UUID_PATTERN);

      // Accept inline.
      await pendingSection.getByRole('button', { name: 'Accept' }).click();
      await expect(page.getByTestId('client-portal-equipment-agreement')).toContainText(AGREEMENT);
      await page.locator('#client-portal-equipment-signer').fill('Jane Q. Portal');
      await page.locator('#client-portal-equipment-confirm').click();
      await expect(page.locator('#client-portal-equipment-pending')).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator('#client-portal-equipment-assets')).toContainText('Accepted');

      const decision = await table(db, tenantId, 'acceptance_decisions').where({ request_id: requestId }).first();
      expect(decision).toMatchObject({ method: 'portal', decision: 'accepted', contact_id: jane.contactId, signer_name: 'Jane Q. Portal' });
      const checkoutRow = await table(db, tenantId, 'checkouts').where({ acceptance_request_id: requestId }).first();
      expect(checkoutRow.acceptance_state).toBe('accepted');

      // --- Pat: contact-scope peer, not in Jane's subtree ---
      const patContext = await browser.newContext();
      const patPage = await patContext.newPage();
      await setupClientAuthSession(patPage, pat.userId, pat.email, tenantId, baseUrl, db);
      await openEquipment(patPage, baseUrl);
      await expect(patPage.locator('#client-portal-equipment-empty')).toBeVisible();
      await expect(patPage.getByTestId('client-portal-equipment')).not.toContainText('S39 Jane Laptop');
      await patContext.close();

      // --- Cleo: client scope also sees the location-held item ---
      const cleoContext = await browser.newContext();
      const cleoPage = await cleoContext.newPage();
      await setupClientAuthSession(cleoPage, cleo.userId, cleo.email, tenantId, baseUrl, db);
      await openEquipment(cleoPage, baseUrl);
      await expect(cleoPage.locator('#client-portal-equipment-assets')).toContainText('S39 Board Room TV');
      await expect(cleoPage.locator('#client-portal-equipment-assets')).toContainText('S39 Jane Laptop');
      await cleoContext.close();
    } finally {
      if (tenantId) {
        for (const name of [
          'acceptance_decisions', 'acceptance_requests', 'checkouts', 'asset_history', 'assets', 'client_locations',
          'client_portal_visibility_groups',
        ]) {
          await table(db, tenantId, name).del().catch(() => undefined);
        }
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
