/**
 * Plan 2026-11-09-asset-checkout-parity — S13 (F018 / F019 / F020 / F021 / T011).
 *
 * Technician checks an asset out to an MSP user with an expected check-in date and note
 * from the Identity tile holder row, verifies the holder chip and due date without a reload,
 * checks the asset back in with a condition note and status, and verifies the completed stay
 * in the Checkouts panel.
 *
 * Because `asset-checkout` is off by default (F088), enable it for this Playwright run in one of two ways:
 * - Standard Playwright webServer:
 *     NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-checkout-detail.playwright.test.ts
 *   (or `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT=<uuid>` to target a specific deterministic tenant UUID).
 * - Against an already-running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true`):
 *     PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=http://<host>:3000 NEXTAUTH_URL=http://<host>:3000 \
 *     PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID=<enabled-tenant-uuid> \
 *     npx playwright test src/test/e2e/asset-checkout-detail.playwright.test.ts
 *   When the targeted tenant already exists, the spec creates an isolated ephemeral admin user,
 *   client, and asset for the test run and deletes those ephemeral rows in `finally`.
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

const REQUIRED_ASSET_CHECKOUT_PERMISSIONS: ReadonlyArray<{ resource: string; action: string }> = [
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'user', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'ticket', action: 'read' },
];

interface SeededCheckoutContext {
  tenantId: string;
  userId: string;
  userName: string;
  clientId: string;
  assetId: string;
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
  if (first && UUID_PATTERN.test(first)) {
    return first;
  }
  return undefined;
}

/**
 * `createTenantAndLogin` only grants ticket/client/user permissions, whereas `/msp/assets/[id]`,
 * `getAssetCheckouts`, `checkOutAsset`, and `checkInAsset` enforce `asset:read` and `asset:update`.
 * Idempotently grants the minimal required MSP permissions to every role held by `userId`.
 */
async function grantAssetCheckoutPermissions(db: Knex, tenantId: string, userId: string): Promise<void> {
  const roleRows = await table(db, tenantId, 'user_roles')
    .where({ user_id: userId })
    .select<Array<{ role_id: string }>>('role_id');
  const roleIds = roleRows.map((row) => row.role_id);

  for (const { resource, action } of REQUIRED_ASSET_CHECKOUT_PERMISSIONS) {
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

async function ensureAssetStatuses(db: Knex, tenantId: string): Promise<void> {
  await table(db, tenantId, 'asset_statuses')
    .insert(
      [
        { slug: 'active', label: 'Active', kind: 'deployable', display_order: 0 },
        { slug: 'maintenance', label: 'In maintenance', kind: 'pending', display_order: 2 },
        { slug: 'retired', label: 'Retired', kind: 'archived', display_order: 4 },
      ].map((status) => ({
        tenant: tenantId,
        ...status,
        is_builtin: true,
        is_active: true,
      }))
    )
    .onConflict(['tenant', 'slug'])
    .ignore();
}

async function prepareCheckoutContext(db: Knex, page: Page): Promise<SeededCheckoutContext> {
  const targetedTenantId = resolveTargetedTenantId();
  const existingTenant = targetedTenantId
    ? await table(db, targetedTenantId, 'tenants')
        .where({ tenant: targetedTenantId })
        .first<{ tenant: string; client_name?: string | null }>('tenant', 'client_name')
    : undefined;

  let tenantId: string;
  let userId: string;
  let userName: string;
  let ephemeralRoleId: string | undefined;
  let reusedExistingTenant = false;

  if (existingTenant && targetedTenantId) {
    reusedExistingTenant = true;
    tenantId = targetedTenantId;
    userId = uuidv4();
    ephemeralRoleId = uuidv4();
    const shortId = userId.slice(0, 6);
    const firstName = 'Checkout';
    const lastName = `Tech ${shortId}`;
    const email = `checkout-e2e-${shortId}@test.com`;
    userName = `${firstName} ${lastName}`;

    await table(db, tenantId, 'users').insert({
      user_id: userId,
      tenant: tenantId,
      username: `checkout-e2e-${shortId}`,
      email,
      first_name: firstName,
      last_name: lastName,
      user_type: 'internal',
      is_inactive: false,
      hashed_password: 'not-a-real-hash',
    });

    await table(db, tenantId, 'roles').insert({
      role_id: ephemeralRoleId,
      tenant: tenantId,
      role_name: `Checkout E2E Admin ${shortId}`,
      description: 'Ephemeral role for asset checkout Playwright test',
      msp: true,
      client: false,
    });

    await table(db, tenantId, 'user_roles').insert({
      tenant: tenantId,
      user_id: userId,
      role_id: ephemeralRoleId,
    });

    await grantAssetCheckoutPermissions(db, tenantId, userId);

    const tenantData: TenantTestData = {
      tenant: {
        tenantId,
        tenantName: existingTenant.client_name || 'Targeted Tenant',
      },
      adminUser: {
        userId,
        email,
      },
    };
    await setupAuthSession(page, tenantData, getBaseUrl(), db);
  } else {
    const tenant = await createTenantAndLogin(db, page, {
      ...(targetedTenantId ? { tenantId: targetedTenantId } : {}),
    });
    tenantId = tenant.tenant.tenantId;
    userId = tenant.adminUser.userId;

    await grantAssetCheckoutPermissions(db, tenantId, userId);

    const user = await table(db, tenantId, 'users')
      .where({ user_id: userId })
      .first<{ user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null }>();
    userName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || user?.username || 'Admin';
  }

  await ensureAssetStatuses(db, tenantId);

  const clientId = uuidv4();
  await table(db, tenantId, 'clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: `Checkout Detail Client ${clientId.slice(0, 6)}`,
    created_at: new Date(),
    updated_at: new Date(),
  });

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

  return {
    tenantId,
    userId,
    userName,
    clientId,
    assetId,
    ephemeralRoleId,
    reusedExistingTenant,
  };
}

async function cleanupEphemeralFixtures(db: Knex, ctx: SeededCheckoutContext): Promise<void> {
  if (!ctx.reusedExistingTenant) return;

  const { tenantId, assetId, clientId, userId, ephemeralRoleId } = ctx;
  await table(db, tenantId, 'checkouts').where({ item_kind: 'asset', item_id: assetId }).del();
  await table(db, tenantId, 'asset_assignments').where({ asset_id: assetId }).del();
  await table(db, tenantId, 'asset_history').where({ asset_id: assetId }).del();
  await table(db, tenantId, 'assets').where({ asset_id: assetId }).del();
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

test.describe('Asset detail checkout & check-in flow (T011)', () => {
  test('checks an asset out to a user with due date and note, then checks it in and shows the stay in Checkouts', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();
    let ctx: SeededCheckoutContext | null = null;
    try {
      ctx = await prepareCheckoutContext(db, page);
      const { assetId, userId, userName } = ctx;

      await page.goto(`${getBaseUrl()}/msp/assets/${assetId}`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });

      // Identity tile starts available with Check out action
      await expect(page.locator('#asset-holder-row')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-unassigned')).toBeVisible();
      await page.locator('#asset-checkout-button').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeVisible();

      // Switch holder kind to User and select the active MSP user
      await page.locator('#asset-checkout-dialog-kind-user').click();
      await page.locator('#asset-checkout-dialog-user-picker').click();
      const userOption = page.locator(`[data-automation-id$="-option-${userId}"]`);
      await expect(userOption).toBeVisible({ timeout: 20_000 });
      await userOption.click();

      // Fill expected check-in date and note, then submit
      const dueDateInput = page.locator('#asset-checkout-dialog-expected-checkin');
      await dueDateInput.fill('2026-12-31');
      await dueDateInput.press('Enter');
      await page.locator('#asset-checkout-dialog-note').fill('Loaned for client onboarding');
      await page.locator('#asset-checkout-dialog-submit').click();

      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });

      // Holder row and Checkouts panel update immediately without reload
      await expect(page.locator('#asset-holder-chip')).toContainText(userName);
      await expect(page.locator('#asset-holder-expected-checkin')).toBeVisible();
      await expect(page.locator('#asset-bento-checkouts')).toContainText(userName);
      await expect(page.locator('#asset-bento-checkouts')).toContainText('Loaned for client onboarding');

      // Check the asset back in with a condition note and status
      await page.locator('#asset-checkin-button').click();
      await expect(page.locator('#asset-checkin-dialog-dialog')).toBeVisible();
      await expect(page.locator('#asset-checkin-dialog-status')).toContainText('Active');
      await page.locator('#asset-checkin-dialog-note').fill('Returned in good condition');
      await page.locator('#asset-checkin-dialog-submit').click();

      await expect(page.locator('#asset-checkin-dialog-dialog')).toBeHidden({ timeout: 20_000 });

      // Holder row returns to available and Checkouts panel displays the completed stay
      await expect(page.locator('#asset-holder-unassigned')).toBeVisible();
      await expect(page.locator('#asset-bento-checkouts')).toContainText('Returned in good condition');
      await expect(page.locator('#asset-bento-checkouts')).toContainText(userName);

      // Verify persisted checkout ledger row and cleared asset holder in Postgres
      const checkoutRow = await table(db, ctx.tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: assetId })
        .first<{
          state: string;
          holder_kind: string;
          holder_id: string;
          checkout_note: string | null;
          checkin_note: string | null;
          expected_checkin_at: Date | string | null;
          checked_in_at: Date | string | null;
        }>();
      expect(checkoutRow).toBeDefined();
      expect(checkoutRow?.state).toBe('closed');
      expect(checkoutRow?.holder_kind).toBe('user');
      expect(checkoutRow?.holder_id).toBe(userId);
      expect(checkoutRow?.checkout_note).toBe('Loaned for client onboarding');
      expect(checkoutRow?.checkin_note).toBe('Returned in good condition');
      expect(checkoutRow?.expected_checkin_at).not.toBeNull();
      expect(checkoutRow?.checked_in_at).not.toBeNull();

      const assetRow = await table(db, ctx.tenantId, 'assets')
        .where({ asset_id: assetId })
        .first<{ status: string; holder_kind: string | null; holder_id: string | null }>(
          'status',
          'holder_kind',
          'holder_id'
        );
      expect(assetRow).toMatchObject({ status: 'active', holder_kind: null, holder_id: null });
    } finally {
      if (ctx) {
        await cleanupEphemeralFixtures(db, ctx).catch((error) => {
          console.error('[asset-checkout-detail] Ephemeral fixture cleanup failed:', error);
        });
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
