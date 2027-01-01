/**
 * Plan 2026-11-09-asset-checkout-parity — S37 (F024 / F025 / T013).
 *
 * The full asset form and quick-add offer a holder field for all five holder kinds and save it
 * through the checkout engine. This spec checks two new assets out to an ASSET holder (a laptop
 * that Jane Holder holds): one from the full form (`/msp/assets/new`) and one from quick-add on the
 * client's Assets tab. It then confirms that the asset drawer, the client Assets tab and the contact
 * page all render the shared holder chip (`data-holder-kind="asset"`, resolved name, no UUIDs), and
 * that the contact page lists the docks through the laptop (A5: the chain resolves to Jane).
 *
 * Because `asset-checkout` is off by default (F088), enable it for this Playwright run in one of two ways:
 * - Standard Playwright webServer:
 *     NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-holder-field-chip.playwright.test.ts
 *   (or `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT=<uuid>` to target a specific deterministic tenant UUID).
 * - Against an already-running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true`):
 *     PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=http://<host>:3000 NEXTAUTH_URL=http://<host>:3000 \
 *     PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID=<enabled-tenant-uuid> \
 *     npx playwright test src/test/e2e/asset-holder-field-chip.playwright.test.ts
 *   When the targeted tenant already exists, the spec creates an isolated ephemeral admin user,
 *   client, contact and assets for the test run and deletes those ephemeral rows in `finally`.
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
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const REQUIRED_PERMISSIONS: ReadonlyArray<{ resource: string; action: string }> = [
  { resource: 'asset', action: 'create' },
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'user', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'contact', action: 'read' },
  { resource: 'ticket', action: 'read' },
];

interface SeededContext {
  tenantId: string;
  userId: string;
  clientId: string;
  clientName: string;
  contactId: string;
  contactName: string;
  laptopId: string;
  laptopName: string;
  createdAssetIds: string[];
  ephemeralRoleId?: string;
  reusedExistingTenant: boolean;
}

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
    const email = `holder-field-e2e-${shortId}@test.com`;

    await table(db, tenantId, 'users').insert({
      user_id: userId,
      tenant: tenantId,
      username: `holder-field-e2e-${shortId}`,
      email,
      first_name: 'Holder',
      last_name: `Tech ${shortId}`,
      user_type: 'internal',
      is_inactive: false,
      hashed_password: 'not-a-real-hash',
    });
    await table(db, tenantId, 'roles').insert({
      role_id: ephemeralRoleId,
      tenant: tenantId,
      role_name: `Holder Field E2E Admin ${shortId}`,
      description: 'Ephemeral role for the asset holder field Playwright test',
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
  const clientName = `Holder Field Client ${clientId.slice(0, 6)}`;
  await table(db, tenantId, 'clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: clientName,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const contactId = uuidv4();
  const contactName = `Jane Holder ${contactId.slice(0, 6)}`;
  await table(db, tenantId, 'contacts').insert({
    contact_name_id: contactId,
    tenant: tenantId,
    client_id: clientId,
    full_name: contactName,
    email: `jane-${contactId.slice(0, 6)}@test.com`,
    contact_kind: 'person',
    is_inactive: false,
  });

  const laptopId = uuidv4();
  const laptopName = `Jane Laptop ${laptopId.slice(0, 6)}`;
  await table(db, tenantId, 'assets').insert({
    asset_id: laptopId,
    tenant: tenantId,
    client_id: clientId,
    asset_tag: `LAP-${Date.now().toString().slice(-6)}`,
    name: laptopName,
    asset_type: 'workstation',
    status: 'active',
    created_at: new Date(),
    updated_at: new Date(),
  });

  return {
    tenantId,
    userId,
    clientId,
    clientName,
    contactId,
    contactName,
    laptopId,
    laptopName,
    createdAssetIds: [],
    ephemeralRoleId,
    reusedExistingTenant,
  };
}

async function cleanupEphemeralFixtures(db: Knex, ctx: SeededContext): Promise<void> {
  if (!ctx.reusedExistingTenant) return;
  const { tenantId, clientId, contactId, laptopId, userId, ephemeralRoleId, createdAssetIds } = ctx;

  for (const assetId of [...createdAssetIds, laptopId]) {
    await table(db, tenantId, 'checkouts').where({ item_kind: 'asset', item_id: assetId }).del();
    await table(db, tenantId, 'asset_assignments').where({ asset_id: assetId }).del();
    await table(db, tenantId, 'asset_history').where({ asset_id: assetId }).del();
    await table(db, tenantId, 'assets').where({ asset_id: assetId }).del();
  }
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

async function pickClientInAsyncPicker(page: Page, pickerId: string, clientId: string, clientName: string): Promise<void> {
  const trigger = page.locator(`#${pickerId}-trigger`);
  await expect(trigger).toBeVisible({ timeout: 60_000 });
  await trigger.click();
  const searchInput = page.locator('[cmdk-input]').last();
  await expect(searchInput).toBeVisible({ timeout: 20_000 });
  await searchInput.fill(clientName);
  const option = page.locator(`#${pickerId}-option-${clientId}`);
  await expect(option).toBeVisible({ timeout: 20_000 });
  await option.click();
}

/** Selects the "Asset" holder kind in a holder field and picks `assetId` in its asset picker. */
async function pickAssetHolder(page: Page, fieldId: string, assetId: string, assetName: string): Promise<void> {
  await page.locator(`#${fieldId}-kind-asset`).click();
  // AsyncSearchableSelect puts the same id on its root and its trigger button, so target the trigger.
  await page.locator(`button[data-automation-id="${fieldId}-asset-picker"]`).click();
  const searchInput = page.locator('[cmdk-input]').last();
  await expect(searchInput).toBeVisible({ timeout: 20_000 });
  await searchInput.fill(assetName);
  const option = page.locator(`#${fieldId}-asset-picker-option-${assetId}`);
  await expect(option).toBeVisible({ timeout: 20_000 });
  await option.click();
}

async function openClientAssetsTab(page: Page, clientId: string): Promise<void> {
  await page.goto(`${getBaseUrl()}/msp/clients/${clientId}?tab=assets`, {
    waitUntil: 'domcontentloaded',
    timeout: 90_000,
  });
}

test.describe('Asset form and quick-add holder field, chip on every surface (T013)', () => {
  test('checks assets out to an asset holder from the form and quick-add, then shows the chip on the drawer, client tab and contact page', async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const db = createTestDbConnection();
    let ctx: SeededContext | null = null;

    try {
      ctx = await prepareContext(db, page);
      const { tenantId, clientId, clientName, contactId, contactName, laptopId, laptopName } = ctx;

      // 0. Jane holds the laptop (checked out through the S13 holder row, so the ledger and chain are real).
      await page.goto(`${getBaseUrl()}/msp/assets/${laptopId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await expect(page.locator('#asset-holder-row')).toBeVisible({ timeout: 30_000 });
      await page.locator('#asset-checkout-button').click();
      await page.locator('#asset-checkout-dialog-kind-contact').click();
      await page.locator('#asset-checkout-dialog-contact-picker').click();
      const contactOption = page.locator(`[data-automation-id$="-option-${contactId}"]`);
      await expect(contactOption).toBeVisible({ timeout: 30_000 });
      await contactOption.click();
      await page.locator('#asset-checkout-dialog-submit').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toContainText(contactName);

      // 1. Full form: create a dock held by the laptop (holder kind "asset").
      await page.goto(`${getBaseUrl()}/msp/assets/new`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await pickClientInAsyncPicker(page, 'asset-client-select', clientId, clientName);
      const formDockName = `Dock via Form ${Date.now().toString().slice(-6)}`;
      await page.locator('#name').fill(formDockName);
      // With the flag on the contact picker is replaced by the holder field.
      await expect(page.locator('#asset-contact-select')).toHaveCount(0);
      await expect(page.locator('#asset-holder-field')).toBeVisible();
      await pickAssetHolder(page, 'asset-holder-field', laptopId, laptopName);
      await page.locator('#save-button').click();
      await page.waitForURL(/\/msp\/assets\/[0-9a-f-]{36}$/i, { timeout: 30_000 });
      const formDockId = page.url().split('/').pop()!;
      ctx.createdAssetIds.push(formDockId);

      const formCheckout = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: formDockId, state: 'open' })
        .first<{ holder_kind: string; holder_id: string; source: string }>('holder_kind', 'holder_id', 'source');
      expect(formCheckout).toEqual({ holder_kind: 'asset', holder_id: laptopId, source: 'manual' });

      // 2. Quick-add on the client's Assets tab: create a second dock held by the laptop.
      await openClientAssetsTab(page, clientId);
      // The client page queues many server actions; the Assets tab renders its controls only after its data loads.
      const quickAddButton = page.locator('#quick-add-asset-button');
      await expect(quickAddButton).toBeVisible({ timeout: 60_000 });
      await quickAddButton.click();
      await expect(page.locator('#quick-add-asset-holder')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('#asset-contact-picker')).toHaveCount(0);
      const quickDockName = `Dock via Quick Add ${Date.now().toString().slice(-6)}`;
      await page.locator('#asset-name-input').fill(quickDockName);
      await page.locator('#asset-type-select').click();
      await page.getByRole('option', { name: 'Workstation' }).first().click();
      await pickAssetHolder(page, 'quick-add-asset-holder', laptopId, laptopName);
      await page.locator('#submit-button').click();
      await expect(page.locator('#quick-add-asset-form')).toBeHidden({ timeout: 30_000 });

      const quickDock = await table(db, tenantId, 'assets')
        .where({ name: quickDockName })
        .first<{ asset_id: string; contact_name_id: string | null }>('asset_id', 'contact_name_id');
      expect(quickDock).toBeDefined();
      const quickDockId = quickDock!.asset_id;
      ctx.createdAssetIds.push(quickDockId);
      const quickCheckout = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: quickDockId, state: 'open' })
        .first<{ holder_kind: string; holder_id: string; source: string }>('holder_kind', 'holder_id', 'source');
      expect(quickCheckout).toEqual({ holder_kind: 'asset', holder_id: laptopId, source: 'manual' });

      // 3. Client Assets tab: the holder column renders the chip for both docks, names not ids.
      await openClientAssetsTab(page, clientId);
      for (const dockId of [formDockId, quickDockId]) {
        const chip = page.locator(`#client-asset-holder-${dockId}`);
        await expect(chip).toBeVisible({ timeout: 60_000 });
        await expect(chip).toHaveAttribute('data-holder-kind', 'asset');
        await expect(chip).toContainText(laptopName);
        await expect(chip).toHaveAttribute('href', `/msp/assets/${laptopId}`);
      }
      await expect(page.locator(`#client-asset-holder-${laptopId}`)).toHaveAttribute('data-holder-kind', 'contact');
      // Scoped to the assets table: the app header shows the tenant id badge on every page.
      const assetsTable = page.locator('table', { has: page.locator(`#client-asset-holder-${formDockId}`) });
      expect(await assetsTable.innerText()).not.toMatch(UUID_ANYWHERE);

      // 4. Asset drawer: open a dock from the client tab and read its holder chip.
      await page.getByText(formDockName).first().click();
      const drawerChip = page.locator('#asset-drawer-holder-chip');
      await expect(drawerChip).toBeVisible({ timeout: 30_000 });
      await expect(drawerChip).toHaveAttribute('data-holder-kind', 'asset');
      await expect(drawerChip).toContainText(laptopName);

      // 5. Contact page: Jane's equipment lists the laptop (contact chip) and both docks through it (asset chip).
      await page.goto(`${getBaseUrl()}/msp/contacts/${contactId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const laptopChip = page.locator(`#contact-assets-asset-${laptopId}-holder`);
      await expect(laptopChip).toBeVisible({ timeout: 30_000 });
      await expect(laptopChip).toHaveAttribute('data-holder-kind', 'contact');
      await expect(laptopChip).toContainText(contactName);
      for (const dockId of [formDockId, quickDockId]) {
        const chip = page.locator(`#contact-assets-asset-${dockId}-holder`);
        await expect(chip).toBeVisible();
        await expect(chip).toHaveAttribute('data-holder-kind', 'asset');
        await expect(chip).toContainText(laptopName);
      }
      expect(await page.locator('#contact-assets-assets-group').innerText()).not.toMatch(UUID_ANYWHERE);
    } finally {
      if (ctx) {
        await cleanupEphemeralFixtures(db, ctx).catch((error) => {
          console.error('[asset-holder-field-chip] Ephemeral fixture cleanup failed:', error);
        });
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
