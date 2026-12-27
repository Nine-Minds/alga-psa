/**
 * Plan 2026-11-09-asset-checkout-parity — S36 (F022 / F023 / T012).
 *
 * The asset list (behind `asset-checkout`) shows Held by and Due columns, marks a past-due checkout as Overdue,
 * filters server-side by holder kind / overdue / acceptance, and replaces bulk Assign with bulk Check out and
 * bulk Check in. This spec seeds one past-due checkout (contact holder, acceptance pending) and two available
 * assets, then:
 *   1. checks the Held by / Due columns and that the Overdue badge is on the past-due row only,
 *   2. applies the Overdue filter and sees only the past-due asset,
 *   3. bulk checks the two available assets out to a client location and sees both held by that location,
 *   4. bulk checks all three in and sees every Held by cell empty (ledger rows closed).
 *
 * Because `asset-checkout` is off by default, enable it for the run:
 *   NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-list-held-by-bulk-checkout.playwright.test.ts
 * or against a running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=... PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID=<uuid>`),
 * exactly as asset-holder-field-chip.playwright.test.ts documents. Ephemeral rows are removed in `finally`
 * when an existing tenant is targeted.
 *
 * Run live against the card's development app in Prepare Human Review (see the review guide).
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
  setupAuthSession,
  type TenantTestData,
} from './helpers/testSetup';

applyTestEnvDefaults();

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REQUIRED_PERMISSIONS: ReadonlyArray<{ resource: string; action: string }> = [
  { resource: 'asset', action: 'create' },
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'user', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'contact', action: 'read' },
  { resource: 'ticket', action: 'read' },
];

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

function resolveTargetedTenantId(): string | undefined {
  const explicit = process.env.PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID?.trim();
  if (explicit) {
    if (!UUID_PATTERN.test(explicit)) {
      throw new Error(`PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID must be a valid UUID (received "${explicit}")`);
    }
    return explicit.toLowerCase();
  }
  const targetedList = process.env.FEATURE_FLAG_TENANTS__ASSET_CHECKOUT?.trim();
  if (!targetedList) return undefined;
  const first = targetedList
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .find(Boolean);
  return first && UUID_PATTERN.test(first) ? first : undefined;
}

/** Idempotently grants the minimal MSP permissions the spec needs to every role held by `userId`. */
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
        .insert({ tenant: tenantId, role_id: roleId, permission_id: permission.permission_id })
        .onConflict(['tenant', 'role_id', 'permission_id'])
        .ignore();
    }
  }
}

async function ensureAssetStatuses(db: Knex, tenantId: string): Promise<void> {
  await table(db, tenantId, 'asset_statuses')
    .insert(
      [
        { slug: 'active', label: 'Active', kind: 'deployable', display_order: 0 },
        { slug: 'maintenance', label: 'In maintenance', kind: 'pending', display_order: 2 },
        { slug: 'retired', label: 'Retired', kind: 'archived', display_order: 4 },
      ].map((status) => ({ tenant: tenantId, ...status, is_builtin: true, is_active: true }))
    )
    .onConflict(['tenant', 'slug'])
    .ignore();
}


interface SeededContext {
  tenantId: string;
  userId: string;
  clientId: string;
  clientName: string;
  contactId: string;
  contactName: string;
  locationId: string;
  locationName: string;
  overdueAssetId: string;
  freeAssetIds: string[];
  assetIds: string[];
  ephemeralRoleId?: string;
  reusedExistingTenant: boolean;
}

async function prepareContext(db: Knex, page: Page): Promise<SeededContext> {
  const targetedTenantId = resolveTargetedTenantId();
  const existingTenant = targetedTenantId
    ? await table(db, targetedTenantId, 'tenants')
        .where({ tenant: targetedTenantId })
        .first<{ tenant: string; client_name?: string | null }>('tenant', 'client_name')
    : undefined;

  let tenantId: string;
  let userId: string;
  let ephemeralRoleId: string | undefined;
  let reusedExistingTenant = false;

  if (existingTenant && targetedTenantId) {
    reusedExistingTenant = true;
    tenantId = targetedTenantId;
    userId = uuidv4();
    ephemeralRoleId = uuidv4();
    const shortId = userId.slice(0, 6);
    const email = `asset-list-e2e-${shortId}@test.com`;
    await table(db, tenantId, 'users').insert({
      user_id: userId,
      tenant: tenantId,
      username: `asset-list-e2e-${shortId}`,
      email,
      first_name: 'List',
      last_name: `Tech ${shortId}`,
      user_type: 'internal',
      is_inactive: false,
      hashed_password: 'not-a-real-hash',
    });
    await table(db, tenantId, 'roles').insert({
      role_id: ephemeralRoleId,
      tenant: tenantId,
      role_name: `Asset List E2E Admin ${shortId}`,
      description: 'Ephemeral role for the asset list bulk checkout Playwright test',
      msp: true,
      client: false,
    });
    await table(db, tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: ephemeralRoleId });
    await grantPermissions(db, tenantId, userId);
    const tenantData: TenantTestData = {
      tenant: { tenantId, tenantName: existingTenant.client_name || 'Targeted Tenant' },
      adminUser: { userId, email },
    };
    await setupAuthSession(page, tenantData, getBaseUrl(), db);
  } else {
    const tenant = await createTenantAndLogin(db, page, {
      ...(targetedTenantId ? { tenantId: targetedTenantId } : {}),
    });
    tenantId = tenant.tenant.tenantId;
    userId = tenant.adminUser.userId;
    await grantPermissions(db, tenantId, userId);
  }
  await ensureAssetStatuses(db, tenantId);

  const clientId = uuidv4();
  const clientName = `Asset List Client ${clientId.slice(0, 6)}`;
  await table(db, tenantId, 'clients').insert({
    client_id: clientId, tenant: tenantId, client_name: clientName, created_at: new Date(), updated_at: new Date(),
  });
  const contactId = uuidv4();
  const contactName = `Pat Holder ${contactId.slice(0, 6)}`;
  await table(db, tenantId, 'contacts').insert({
    contact_name_id: contactId, tenant: tenantId, client_id: clientId, full_name: contactName,
    email: `pat-${contactId.slice(0, 6)}@test.com`, contact_kind: 'person', is_inactive: false,
  });
  const locationId = uuidv4();
  const locationName = `Server Room ${locationId.slice(0, 6)}`;
  await table(db, tenantId, 'client_locations').insert({
    location_id: locationId, tenant: tenantId, client_id: clientId, location_name: locationName,
    address_line1: '1 Main St', city: 'Springfield', country_code: 'US', country_name: 'United States', is_active: true,
  });

  const suffix = Date.now().toString().slice(-6);
  const mkAsset = async (name: string, extra: Record<string, unknown> = {}) => {
    const assetId = uuidv4();
    await table(db, tenantId, 'assets').insert({
      asset_id: assetId, tenant: tenantId, client_id: clientId, asset_tag: `${name.slice(0, 3).toUpperCase()}-${suffix}`,
      name, asset_type: 'workstation', status: 'active', created_at: new Date(), updated_at: new Date(), ...extra,
    });
    return assetId;
  };

  // A past-due checkout: Pat has held it since well before a date-only deadline that has passed in any timezone.
  const overdueAssetId = await mkAsset(`Overdue Laptop ${suffix}`, {
    holder_kind: 'contact', holder_id: contactId, contact_name_id: contactId,
  });
  await table(db, tenantId, 'checkouts').insert({
    checkout_id: uuidv4(), tenant: tenantId, item_kind: 'asset', item_id: overdueAssetId, quantity: 1,
    holder_kind: 'contact', holder_id: contactId, client_id: clientId, checked_out_by: userId,
    checked_out_at: new Date('2026-01-02T12:00:00Z'), expected_checkin_at: new Date('2026-01-05T00:00:00Z'),
    source: 'manual', state: 'open', acceptance_state: 'pending',
  });
  const freeA = await mkAsset(`Spare Monitor ${suffix}`);
  const freeB = await mkAsset(`Spare Dock ${suffix}`);

  return {
    tenantId, userId, clientId, clientName, contactId, contactName, locationId, locationName,
    overdueAssetId, freeAssetIds: [freeA, freeB], assetIds: [overdueAssetId, freeA, freeB],
    ephemeralRoleId, reusedExistingTenant,
  };
}

async function cleanupEphemeralFixtures(db: Knex, ctx: SeededContext): Promise<void> {
  if (!ctx.reusedExistingTenant) return;
  const { tenantId, clientId, contactId, locationId, userId, ephemeralRoleId, assetIds } = ctx;
  for (const assetId of assetIds) {
    await table(db, tenantId, 'checkouts').where({ item_kind: 'asset', item_id: assetId }).del();
    await table(db, tenantId, 'asset_assignments').where({ asset_id: assetId }).del();
    await table(db, tenantId, 'asset_history').where({ asset_id: assetId }).del();
    await table(db, tenantId, 'assets').where({ asset_id: assetId }).del();
  }
  await table(db, tenantId, 'client_locations').where({ location_id: locationId }).del();
  await table(db, tenantId, 'contacts').where({ contact_name_id: contactId }).del();
  await table(db, tenantId, 'clients').where({ client_id: clientId }).del();
  await table(db, tenantId, 'sessions').where({ user_id: userId }).del();
  await table(db, tenantId, 'user_preferences').where({ user_id: userId }).del();
  await table(db, tenantId, 'user_roles').where({ user_id: userId }).del();
  if (ephemeralRoleId) {
    await table(db, tenantId, 'role_permissions').where({ role_id: ephemeralRoleId }).del();
    await table(db, tenantId, 'roles').where({ role_id: ephemeralRoleId }).del();
  }
  await table(db, tenantId, 'users').where({ user_id: userId }).del();
}

/** Ticks a row's selection checkbox (`#asset-select-<asset_id>` in the select column). */
async function selectRow(page: Page, assetName: string): Promise<void> {
  const row = page.locator('tr', { hasText: assetName }).first();
  await expect(row).toBeVisible({ timeout: 60_000 });
  const checkbox = row.locator('input[type="checkbox"][id^="asset-select-"]').first();
  // The input is pointer-events-none; its wrapper takes the click, so click at the checkbox position.
  await checkbox.click({ force: true });
  await expect(checkbox).toBeChecked();
}

test.describe('Asset list Held by / Due columns, overdue filter and bulk check out / check in (T012)', () => {
  test('shows a past-due checkout, filters to it, bulk checks out to a location and bulk checks in', async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1600, height: 900 });
    const db = createTestDbConnection();
    let ctx: SeededContext | null = null;

    try {
      ctx = await prepareContext(db, page);
      const { tenantId, overdueAssetId, freeAssetIds, contactName, locationName, clientId } = ctx;

      await page.goto(`${getBaseUrl()}/msp/assets`, { waitUntil: 'domcontentloaded', timeout: 90_000 });

      // 1. Held by / Due columns: Pat holds the overdue laptop, flagged Overdue; nothing else is overdue.
      const heldBy = page.locator(`[data-testid="asset-held-by-${overdueAssetId}"]`);
      await expect(heldBy).toBeVisible({ timeout: 60_000 });
      await expect(heldBy).toContainText(contactName);
      await expect(heldBy).toContainText('Acceptance pending');
      await expect(page.locator(`#asset-overdue-badge-${overdueAssetId}`)).toBeVisible();
      await expect(page.locator('[id^="asset-overdue-badge-"]')).toHaveCount(1);
      const listText = await page.locator('table').first().innerText();
      expect(listText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

      // 2. Overdue filter (server-side): only the past-due asset remains.
      await page.locator('#overdue-filter-select').click();
      await page.getByRole('option', { name: 'Overdue' }).click();
      await expect(page.locator('tr', { hasText: 'Spare Monitor' })).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator(`[data-testid="asset-held-by-${overdueAssetId}"]`)).toBeVisible();
      // Back to every asset.
      await page.locator('#overdue-filter-select').click();
      await page.getByRole('option', { name: 'Any due date' }).click();
      await expect(page.locator('tr', { hasText: 'Spare Monitor' })).toBeVisible({ timeout: 30_000 });

      // 3. Bulk check out the two available assets to a client location
      //    (both belong to one client, as bulk Check out requires, as bulk Assign did).
      await selectRow(page, 'Spare Monitor');
      await selectRow(page, 'Spare Dock');
      await expect(page.locator('#asset-bulk-action-bar-assign-button')).toHaveCount(0);
      await page.locator('#asset-bulk-action-bar-check-out-button').click();
      await expect(page.locator('#bulk-check-out-assets-kind-location')).toBeVisible({ timeout: 20_000 });
      await page.locator('#bulk-check-out-assets-kind-location').click();
      await page.locator('#bulk-check-out-assets-location-picker').click();
      await page.getByRole('option', { name: new RegExp(locationName) }).first().click();
      await page.locator('#bulk-check-out-assets-submit').click();
      await expect(page.locator('#bulk-check-out-assets-dialog')).toBeHidden({ timeout: 30_000 });

      for (const assetId of freeAssetIds) {
        const cell = page.locator(`[data-testid="asset-held-by-${assetId}"]`);
        await expect(cell).toBeVisible({ timeout: 30_000 });
        await expect(cell).toContainText(locationName);
        await expect(cell.locator('[data-holder-kind="location"]')).toHaveCount(1);
        const open = await table(db, tenantId, 'checkouts')
          .where({ item_kind: 'asset', item_id: assetId, state: 'open' })
          .first<{ holder_kind: string; client_id: string }>('holder_kind', 'client_id');
        expect(open).toEqual({ holder_kind: 'location', client_id: clientId });
      }

      // 4. Bulk check in all three: every open ledger row closes and Held by empties.
      for (const name of ['Overdue Laptop', 'Spare Monitor', 'Spare Dock']) {
        await selectRow(page, name);
      }
      await page.locator('#asset-bulk-action-bar-check-in-button').click();
      await page.locator('#bulk-check-in-confirm-dialog-confirm').click();
      for (const assetId of ctx.assetIds) {
        await expect(page.locator(`[data-testid="asset-held-by-${assetId}"]`)).toHaveCount(0, { timeout: 30_000 });
        const stillOpen = await table(db, tenantId, 'checkouts')
          .where({ item_kind: 'asset', item_id: assetId, state: 'open' })
          .first('checkout_id');
        expect(stillOpen).toBeUndefined();
      }
    } finally {
      if (ctx) {
        await cleanupEphemeralFixtures(db, ctx).catch((error) => {
          console.error('[asset-list-held-by-bulk-checkout] Ephemeral fixture cleanup failed:', error);
        });
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
