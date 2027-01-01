/**
 * Plan 2026-11-09-asset-checkout-parity — S38 (F068 / F069 / T032).
 *
 * Assets → Checkouts (behind `asset-checkout`) is a filterable ledger DataTable with a CSV export. This spec seeds
 * one open, one overdue and one closed checkout across two holder kinds (a contact and an MSP user), then:
 *   1. opens Assets → Checkouts and sees all three rows with display names only,
 *   2. filters Status to Overdue and sees only the overdue row (S28 / S35 overdue semantics),
 *   3. exports the CSV and asserts it holds the item, holder and client display names, a human-readable header
 *      and no UUID anywhere, and that it honours the Overdue filter (only the overdue item).
 *
 * Because `asset-checkout` is off by default, enable it for the run:
 *   NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/checkout-ledger-overdue-export.playwright.test.ts
 * or against a running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=... PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID=<uuid>`),
 * exactly as asset-list-held-by-bulk-checkout.playwright.test.ts documents. Ephemeral rows are removed in `finally`
 * when an existing tenant is targeted.
 */
import { test, expect, type Download, type Page } from '@playwright/test';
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

const UUID_FRAGMENT = /[0-9a-f]{8}-[0-9a-f]{4}-/i;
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
  userName: string;
  clientId: string;
  clientName: string;
  contactId: string;
  contactName: string;
  names: { overdue: string; open: string; closed: string };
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
  let userName: string;
  let ephemeralRoleId: string | undefined;
  let reusedExistingTenant = false;

  if (existingTenant && targetedTenantId) {
    reusedExistingTenant = true;
    tenantId = targetedTenantId;
    userId = uuidv4();
    ephemeralRoleId = uuidv4();
    const shortId = userId.slice(0, 6);
    const email = `checkout-ledger-e2e-${shortId}@test.com`;
    userName = `Ledger Tech ${shortId}`;
    await table(db, tenantId, 'users').insert({
      user_id: userId, tenant: tenantId, username: `checkout-ledger-e2e-${shortId}`, email,
      first_name: 'Ledger', last_name: `Tech ${shortId}`, user_type: 'internal', is_inactive: false,
      hashed_password: 'not-a-real-hash',
    });
    await table(db, tenantId, 'roles').insert({
      role_id: ephemeralRoleId, tenant: tenantId, role_name: `Checkout Ledger E2E Admin ${shortId}`,
      description: 'Ephemeral role for the checkout ledger Playwright test', msp: true, client: false,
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
    const admin = await table(db, tenantId, 'users')
      .where({ user_id: userId })
      .first<{ first_name?: string | null; last_name?: string | null; username?: string | null }>('first_name', 'last_name', 'username');
    userName = [admin?.first_name, admin?.last_name].filter(Boolean).join(' ') || admin?.username || '';
  }
  await ensureAssetStatuses(db, tenantId);

  const suffix = Date.now().toString().slice(-6);
  const clientId = uuidv4();
  const clientName = `Ledger Client ${suffix}`;
  await table(db, tenantId, 'clients').insert({
    client_id: clientId, tenant: tenantId, client_name: clientName, created_at: new Date(), updated_at: new Date(),
  });
  const contactId = uuidv4();
  const contactName = `Pat Holder ${suffix}`;
  await table(db, tenantId, 'contacts').insert({
    contact_name_id: contactId, tenant: tenantId, client_id: clientId, full_name: contactName,
    email: `pat-${suffix}@test.com`, contact_kind: 'person', is_inactive: false,
  });

  const names = {
    overdue: `Overdue Laptop ${suffix}`,
    open: `Current Monitor ${suffix}`,
    closed: `Returned Dock ${suffix}`,
  };
  const assetIds: string[] = [];
  const mkAsset = async (name: string) => {
    const assetId = uuidv4();
    await table(db, tenantId, 'assets').insert({
      asset_id: assetId, tenant: tenantId, client_id: clientId, asset_tag: `${name.slice(0, 3).toUpperCase()}-${suffix}`,
      name, asset_type: 'workstation', status: 'active', created_at: new Date(), updated_at: new Date(),
    });
    assetIds.push(assetId);
    return assetId;
  };
  const base = { tenant: tenantId, quantity: 1, client_id: clientId, checked_out_by: userId, source: 'manual' };

  // Overdue: held by the contact, date-only deadline long past in any timezone.
  const overdueAsset = await mkAsset(names.overdue);
  await table(db, tenantId, 'checkouts').insert({
    ...base, checkout_id: uuidv4(), item_kind: 'asset', item_id: overdueAsset, holder_kind: 'contact', holder_id: contactId,
    checked_out_at: new Date('2026-01-02T12:00:00Z'), expected_checkin_at: new Date('2026-01-05T00:00:00Z'),
    state: 'open', acceptance_state: 'pending',
  });
  // Open, not overdue: held by the MSP user, due far in the future.
  const openAsset = await mkAsset(names.open);
  await table(db, tenantId, 'checkouts').insert({
    ...base, checkout_id: uuidv4(), item_kind: 'asset', item_id: openAsset, holder_kind: 'user', holder_id: userId,
    checked_out_at: new Date('2026-02-03T12:00:00Z'), expected_checkin_at: new Date('2099-01-01T00:00:00Z'),
    state: 'open', acceptance_state: 'not_required',
  });
  // Closed: returned by the contact.
  const closedAsset = await mkAsset(names.closed);
  await table(db, tenantId, 'checkouts').insert({
    ...base, checkout_id: uuidv4(), item_kind: 'asset', item_id: closedAsset, holder_kind: 'contact', holder_id: contactId,
    checked_out_at: new Date('2026-03-04T12:00:00Z'), expected_checkin_at: new Date('2026-03-10T00:00:00Z'),
    checked_in_at: new Date('2026-03-09T12:00:00Z'), checked_in_by: userId, state: 'closed', acceptance_state: 'not_required',
  });

  return {
    tenantId, userId, userName, clientId, clientName, contactId, contactName, names, assetIds, ephemeralRoleId,
    reusedExistingTenant,
  };
}

async function cleanupEphemeralFixtures(db: Knex, ctx: SeededContext): Promise<void> {
  if (!ctx.reusedExistingTenant) return;
  const { tenantId, clientId, contactId, userId, ephemeralRoleId, assetIds } = ctx;
  for (const assetId of assetIds) {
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

/** Reads a Playwright download fully as UTF-8 text (without the BOM Excel needs). */
async function readDownload(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
}

test.describe('Checkouts ledger filters to overdue and exports CSV with display names only (T032)', () => {
  test('lists open, overdue and closed checkouts, filters to overdue and exports a names-only CSV', async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1600, height: 900 });
    const db = createTestDbConnection();
    let ctx: SeededContext | null = null;

    try {
      ctx = await prepareContext(db, page);
      const { names, contactName, clientName, userName } = ctx;

      await page.goto(`${getBaseUrl()}/msp/assets/checkouts`, { waitUntil: 'domcontentloaded', timeout: 90_000 });

      // 1. All three seeded checkouts show, with display names and no UUID in the table.
      await expect(page.locator('#checkout-ledger-table')).toBeVisible({ timeout: 60_000 });
      for (const name of Object.values(names)) {
        await expect(page.locator('tr', { hasText: name })).toBeVisible({ timeout: 60_000 });
      }
      await expect(page.locator('tr', { hasText: names.overdue })).toContainText(contactName);
      await expect(page.locator('tr', { hasText: names.overdue })).toContainText(clientName);
      if (userName) await expect(page.locator('tr', { hasText: names.open })).toContainText(userName);
      const tableText = await page.locator('#checkout-ledger-table').innerText();
      expect(tableText).not.toMatch(UUID_FRAGMENT);

      // 2. Status filter → Overdue: only the overdue row remains.
      await page.locator('#checkout-ledger-filters-toggle').click();
      await page.locator('#checkout-ledger-filter-status').click();
      await page.getByRole('option', { name: 'Overdue' }).click();
      await expect(page.locator('tr', { hasText: names.open })).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator('tr', { hasText: names.closed })).toHaveCount(0);
      await expect(page.locator('tr', { hasText: names.overdue })).toBeVisible();
      await expect(page.locator(`[id^="checkout-ledger-overdue-"]`)).toHaveCount(1);

      // 3. Export the filtered set: display names and a readable header only, no UUID, only the overdue item.
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 60_000 }),
        page.locator('#checkout-ledger-export').click(),
      ]);
      expect(download.suggestedFilename()).toMatch(/^checkouts-\d{4}-\d{2}-\d{2}\.csv$/);
      const csv = await readDownload(download);
      const [header] = csv.split('\n');
      expect(header).toBe(
        'Item,Item kind,Quantity,Holder,Holder kind,Client,Checked out,Checked out by,Due,Checked in,Status,Acceptance,Source,Note',
      );
      expect(csv).toContain(names.overdue);
      expect(csv).toContain(contactName);
      expect(csv).toContain(clientName);
      expect(csv).not.toContain(names.open);
      expect(csv).not.toContain(names.closed);
      expect(csv).not.toMatch(UUID_FRAGMENT);
    } finally {
      if (ctx) {
        await cleanupEphemeralFixtures(db, ctx).catch((error) => {
          console.error('[checkout-ledger-overdue-export] Ephemeral fixture cleanup failed:', error);
        });
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
