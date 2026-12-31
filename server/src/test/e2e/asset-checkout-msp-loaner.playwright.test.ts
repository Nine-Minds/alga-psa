/**
 * Plan 2026-11-09-asset-checkout-parity — S22 (F086 / F087 / T040).
 *
 * End-to-end Playwright spec:
 * 1. Create an MSP-owned asset via `/msp/assets/new` and verify it binds/locks to the tenant's
 *    own default client (`tenant_companies.is_default = true`) with `ownership = 'msp'`.
 * 2. Check the MSP-owned asset out to an MSP staff user from the Identity tile holder row.
 * 3. Transfer the asset atomically (`#asset-transfer-button`) as a loaner to another client's
 *    contact via the cross-client picker, and verify both stays (closed MSP user + open
 *    customer contact) appear in the Checkouts panel with resolved holder chips (no UUIDs).
 * 4. Transfer the asset to a `client` holder and verify the client holder chip renders cleanly
 *    with `data-holder-kind="client"` and the client's display name.
 *
 * Because `asset-checkout` is off by default (F088), enable it for this Playwright run via:
 * - Standard Playwright webServer:
 *     NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-checkout-msp-loaner.playwright.test.ts
 * - Against an already-running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true`):
 *     PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=http://<host>:3000 NEXTAUTH_URL=http://<host>:3000 \
 *     PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID=<enabled-tenant-uuid> \
 *     npx playwright test src/test/e2e/asset-checkout-msp-loaner.playwright.test.ts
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

const REQUIRED_MSP_LOANER_PERMISSIONS: ReadonlyArray<{ resource: string; action: string }> = [
  { resource: 'asset', action: 'create' },
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'user', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'contact', action: 'read' },
  { resource: 'ticket', action: 'read' },
];

interface SeededMspLoanerContext {
  tenantId: string;
  userId: string;
  userName: string;
  ownClientId: string;
  ownClientName: string;
  customerClientId: string;
  customerClientName: string;
  customerContactId: string;
  customerContactName: string;
  createdAssetId: string | null;
  ephemeralRoleId?: string;
  createdOwnCompanyRow: boolean;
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

async function grantMspLoanerPermissions(db: Knex, tenantId: string, userId: string): Promise<void> {
  const roleRows = await table(db, tenantId, 'user_roles')
    .where({ user_id: userId })
    .select<Array<{ role_id: string }>>('role_id');
  const roleIds = roleRows.map((row) => row.role_id);

  for (const { resource, action } of REQUIRED_MSP_LOANER_PERMISSIONS) {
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

async function prepareMspLoanerContext(db: Knex, page: Page): Promise<SeededMspLoanerContext> {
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
    const firstName = 'Loaner';
    const lastName = `Tech ${shortId}`;
    const email = `loaner-e2e-${shortId}@test.com`;
    userName = `${firstName} ${lastName}`;

    await table(db, tenantId, 'users').insert({
      user_id: userId,
      tenant: tenantId,
      username: `loaner-e2e-${shortId}`,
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
      role_name: `Loaner E2E Admin ${shortId}`,
      description: 'Ephemeral role for MSP loaner checkout Playwright test',
      msp: true,
      client: false,
    });

    await table(db, tenantId, 'user_roles').insert({
      tenant: tenantId,
      user_id: userId,
      role_id: ephemeralRoleId,
    });

    await grantMspLoanerPermissions(db, tenantId, userId);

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

    await grantMspLoanerPermissions(db, tenantId, userId);

    const user = await table(db, tenantId, 'users')
      .where({ user_id: userId })
      .first<{ user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null }>();
    userName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || user?.username || 'Admin';
  }

  await ensureAssetStatuses(db, tenantId);

  // Resolve or seed the tenant's own default client (tenant_companies.is_default = true)
  let ownClientId: string;
  let ownClientName: string;
  let createdOwnCompanyRow = false;

  const existingDefaultCompany = await table(db, tenantId, 'tenant_companies')
    .where({ is_default: true })
    .whereNull('deleted_at')
    .first<{ client_id: string }>('client_id');

  if (existingDefaultCompany?.client_id) {
    ownClientId = existingDefaultCompany.client_id;
    const ownClientRow = await table(db, tenantId, 'clients')
      .where({ client_id: ownClientId })
      .first<{ client_name?: string | null }>('client_name');
    ownClientName = ownClientRow?.client_name?.trim() || 'Own MSP Company';
  } else {
    ownClientId = uuidv4();
    ownClientName = `Own MSP Co ${ownClientId.slice(0, 6)}`;
    createdOwnCompanyRow = true;
    await table(db, tenantId, 'clients').insert({
      client_id: ownClientId,
      tenant: tenantId,
      client_name: ownClientName,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await table(db, tenantId, 'tenant_companies').insert({
      tenant: tenantId,
      client_id: ownClientId,
      is_default: true,
    });
  }

  // Seed a distinct customer client and contact to lend the MSP-owned asset to
  const customerClientId = uuidv4();
  const customerClientName = `Loaner Borrower Corp ${customerClientId.slice(0, 6)}`;
  await table(db, tenantId, 'clients').insert({
    client_id: customerClientId,
    tenant: tenantId,
    client_name: customerClientName,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const customerContactId = uuidv4();
  const customerContactName = `Taylor Borrower ${customerContactId.slice(0, 6)}`;
  await table(db, tenantId, 'contacts').insert({
    contact_name_id: customerContactId,
    tenant: tenantId,
    client_id: customerClientId,
    full_name: customerContactName,
    email: `borrower-${customerContactId.slice(0, 6)}@test.com`,
    contact_kind: 'person',
    is_inactive: false,
  });

  return {
    tenantId,
    userId,
    userName,
    ownClientId,
    ownClientName,
    customerClientId,
    customerClientName,
    customerContactId,
    customerContactName,
    createdAssetId: null,
    ephemeralRoleId,
    createdOwnCompanyRow,
    reusedExistingTenant,
  };
}

async function cleanupEphemeralFixtures(db: Knex, ctx: SeededMspLoanerContext): Promise<void> {
  if (!ctx.reusedExistingTenant) return;

  const {
    tenantId,
    createdAssetId,
    customerContactId,
    customerClientId,
    ownClientId,
    createdOwnCompanyRow,
    userId,
    ephemeralRoleId,
  } = ctx;

  if (createdAssetId) {
    await table(db, tenantId, 'checkouts').where({ item_kind: 'asset', item_id: createdAssetId }).del();
    await table(db, tenantId, 'asset_assignments').where({ asset_id: createdAssetId }).del();
    await table(db, tenantId, 'asset_history').where({ asset_id: createdAssetId }).del();
    await table(db, tenantId, 'assets').where({ asset_id: createdAssetId }).del();
  }
  await table(db, tenantId, 'contacts').where({ contact_name_id: customerContactId }).del();
  await table(db, tenantId, 'clients').where({ client_id: customerClientId }).del();
  if (createdOwnCompanyRow) {
    await table(db, tenantId, 'tenant_companies').where({ client_id: ownClientId }).del();
    await table(db, tenantId, 'clients').where({ client_id: ownClientId }).del();
  }
  await table(db, tenantId, 'sessions').where({ user_id: userId }).del();
  await table(db, tenantId, 'user_preferences').where({ user_id: userId }).del();
  await table(db, tenantId, 'user_roles').where({ user_id: userId }).del();
  if (ephemeralRoleId) {
    await table(db, tenantId, 'role_permissions').where({ role_id: ephemeralRoleId }).del();
    await table(db, tenantId, 'roles').where({ role_id: ephemeralRoleId }).del();
  }
  await table(db, tenantId, 'users').where({ user_id: userId }).del();
}

async function pickClientInAsyncPicker(
  page: Page,
  pickerId: string,
  clientId: string,
  clientName: string,
): Promise<void> {
  await page.locator(`#${pickerId}-trigger`).click();
  const searchInput = page.locator('[cmdk-input]').last();
  await expect(searchInput).toBeVisible({ timeout: 20_000 });
  await searchInput.fill(clientName);
  const option = page.locator(`#${pickerId}-option-${clientId}`);
  await expect(option).toBeVisible({ timeout: 20_000 });
  await option.click();
}

test.describe('MSP-owned equipment loaner checkout & transfer flow (T040)', () => {
  test('creates an MSP-owned asset under tenant own client, checks out to MSP user, transfers to customer contact, and checks out to client holder', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();
    let ctx: SeededMspLoanerContext | null = null;

    try {
      ctx = await prepareMspLoanerContext(db, page);
      const {
        tenantId,
        userId,
        userName,
        ownClientId,
        ownClientName,
        customerClientId,
        customerClientName,
        customerContactId,
        customerContactName,
      } = ctx;

      // 1. Create an MSP-owned asset via /msp/assets/new
      await page.goto(`${getBaseUrl()}/msp/assets/new`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });

      await expect(page.locator('#ownership-select')).toBeVisible({ timeout: 20_000 });
      await page.locator('#ownership-select').click();
      await page.getByRole('option', { name: 'MSP-owned' }).click();

      // Client selector locks to the tenant's own default client
      await expect(page.locator('#asset-msp-client-hint')).toContainText(ownClientName, { timeout: 20_000 });
      await expect(page.locator('#asset-client-select-trigger')).toBeDisabled();

      const assetName = `MSP Loaner T040 ${Date.now().toString().slice(-6)}`;
      await page.locator('#name').fill(assetName);
      await page.locator('#save-button').click();

      await page.waitForURL(/\/msp\/assets\/[0-9a-f-]{36}$/i, { timeout: 30_000 });
      const assetId = page.url().split('/').pop()!;
      ctx.createdAssetId = assetId;

      // Verify persisted asset is MSP-owned and bound to tenant_companies.is_default
      const createdAssetRow = await table(db, tenantId, 'assets')
        .where({ asset_id: assetId })
        .first<{ client_id: string; ownership: string }>('client_id', 'ownership');
      expect(createdAssetRow).toEqual({ client_id: ownClientId, ownership: 'msp' });

      // 2. Check the MSP-owned asset out to an MSP staff user
      await expect(page.locator('#asset-holder-row')).toBeVisible({ timeout: 20_000 });
      await page.locator('#asset-checkout-button').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeVisible();

      await page.locator('#asset-checkout-dialog-kind-user').click();
      await page.locator('#asset-checkout-dialog-user-picker').click();
      const userOption = page.locator(`[data-automation-id$="-option-${userId}"]`);
      await expect(userOption).toBeVisible({ timeout: 20_000 });
      await userOption.click();
      await page.locator('#asset-checkout-dialog-note').fill('Checked out to MSP tech');
      await page.locator('#asset-checkout-dialog-submit').click();

      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toContainText(userName);
      await expect(page.locator('#asset-transfer-button')).toBeVisible();

      // 3. Transfer atomically to another client's contact via cross-client picker
      await page.locator('#asset-transfer-button').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeVisible();

      await pickClientInAsyncPicker(
        page,
        'asset-checkout-dialog-target-client-picker',
        customerClientId,
        customerClientName,
      );
      await page.locator('#asset-checkout-dialog-contact-picker').click();
      const contactOption = page.locator(`[data-automation-id$="-option-${customerContactId}"]`)
        .or(page.getByText(customerContactName, { exact: true }));
      await expect(contactOption.first()).toBeVisible({ timeout: 20_000 });
      await contactOption.first().click();

      await page.locator('#asset-checkout-dialog-note').fill('Loaner lent to customer contact');
      await page.locator('#asset-checkout-dialog-submit').click();

      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });

      // Holder row and Checkouts panel reflect both stays (closed MSP user + open customer contact)
      await expect(page.locator('#asset-holder-chip')).toHaveAttribute('data-holder-kind', 'contact');
      await expect(page.locator('#asset-holder-chip')).toContainText(customerContactName);
      await expect(page.locator('#asset-bento-checkouts')).toContainText(customerContactName);
      await expect(page.locator('#asset-bento-checkouts')).toContainText(userName);
      await expect(page.locator('#asset-bento-checkouts')).toContainText('Loaner lent to customer contact');
      await expect(page.locator('#asset-bento-checkouts')).toContainText('Checked out to MSP tech');

      // 4. Transfer to a `client` holder and verify the client holder chip renders cleanly
      await page.locator('#asset-transfer-button').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeVisible();
      await page.locator('#asset-checkout-dialog-kind-client').click();
      await pickClientInAsyncPicker(
        page,
        'asset-checkout-dialog-client-picker',
        customerClientId,
        customerClientName,
      );
      await page.locator('#asset-checkout-dialog-note').fill('Loaner assigned to client company');
      await page.locator('#asset-checkout-dialog-submit').click();

      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toHaveAttribute('data-holder-kind', 'client');
      await expect(page.locator('#asset-holder-chip')).toContainText(customerClientName);
      await expect(page.locator('#asset-holder-chip')).not.toContainText(customerClientId);
      await expect(page.locator('#asset-bento-checkouts')).toContainText(customerClientName);

      // Verify all 3 stays persisted in Postgres with asset still owned by ownClientId
      const checkoutRows = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: assetId })
        .orderBy('checked_out_at', 'asc')
        .select<Array<{ holder_kind: string; holder_id: string; state: string; client_id: string }>>(
          'holder_kind',
          'holder_id',
          'state',
          'client_id'
        );
      expect(checkoutRows).toHaveLength(3);
      expect(checkoutRows[0]).toMatchObject({ holder_kind: 'user', holder_id: userId, state: 'closed', client_id: ownClientId });
      expect(checkoutRows[1]).toMatchObject({ holder_kind: 'contact', holder_id: customerContactId, state: 'closed', client_id: ownClientId });
      expect(checkoutRows[2]).toMatchObject({ holder_kind: 'client', holder_id: customerClientId, state: 'open', client_id: ownClientId });
    } finally {
      if (ctx) {
        await cleanupEphemeralFixtures(db, ctx).catch((error) => {
          console.error('[asset-checkout-msp-loaner] Ephemeral fixture cleanup failed:', error);
        });
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
