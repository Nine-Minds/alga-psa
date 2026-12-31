/**
 * Plan 2026-11-09-asset-checkout-parity — S45 (F096 / T044), Playwright half.
 *
 * Seeds one asset with:
 *   - a closed manual checkout (checked out 90 min ago, checked in 60 min ago, check-in note),
 *   - a custody episode opened 30 min ago with a `received` event at a named stock location (note),
 *   - an approval-opened checkout (requested and approved by the test user 20 min ago, so
 *     `approved_at = checked_out_at`), checked in 10 min ago,
 * then opens the asset detail page and expects the "Chain of custody" tile to list those steps
 * newest first, with names (never ids). The approved checkout also proves the same-instant
 * tie-break: `checkout_approved` sorts before its `checked_out` in time order, so it appears
 * just below it in the newest-first tile.
 *
 * `asset-checkout` is off by default (F088). Enable it for the run in one of two ways:
 * - Standard Playwright webServer (fresh tenant):
 *     NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-custody-timeline.playwright.test.ts
 * - Against an already-running server whose tenant is targeted by `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT`:
 *     PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=http://<host>:3000 NEXTAUTH_URL=http://<host>:3000 \
 *     NEXTAUTH_SECRET=<server secret> PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID=<enabled-tenant-uuid> \
 *     npx playwright test src/test/e2e/asset-custody-timeline.playwright.test.ts
 *   The spec then creates an ephemeral admin user, role, client, stock location and asset in that
 *   tenant and deletes them (with the seeded history) in `finally`.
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
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const table = (db: Knex, tenant: string, name: string) => tenantDb(db, tenant).table(name);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

interface TimelineContext {
  tenantId: string;
  userId: string;
  userName: string;
  clientId: string;
  assetId: string;
  locationId: string;
  custodyId: string;
  ephemeralRoleId?: string;
  reusedExistingTenant: boolean;
}

function resolveTargetedTenantId(): string | undefined {
  const explicit = process.env.PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID?.trim();
  if (explicit) {
    if (!UUID_PATTERN.test(explicit)) {
      throw new Error(`PLAYWRIGHT_ASSET_CHECKOUT_TENANT_ID must be a valid UUID (received "${explicit}")`);
    }
    return explicit.toLowerCase();
  }
  const first = process.env.FEATURE_FLAG_TENANTS__ASSET_CHECKOUT?.split(',')
    .map((entry) => entry.trim().toLowerCase())
    .find(Boolean);
  return first && UUID_PATTERN.test(first) ? first : undefined;
}

/** `createTenantAndLogin` does not grant asset permissions; the asset page, its tiles and the timeline read need these. */
async function grantAssetPermissions(db: Knex, tenant: string, userId: string) {
  const roles = await table(db, tenant, 'user_roles').where({ user_id: userId }).select<Array<{ role_id: string }>>('role_id');
  for (const { resource, action } of [
    { resource: 'asset', action: 'read' },
    { resource: 'asset', action: 'update' },
    { resource: 'client', action: 'read' },
    { resource: 'user', action: 'read' },
    // The neighbouring Timeline tile reads the asset's tickets and needs this to render.
    { resource: 'ticket', action: 'read' },
  ]) {
    let permission = await table(db, tenant, 'permissions').where({ resource, action, msp: true }).first<{ permission_id: string }>('permission_id');
    if (!permission) {
      permission = { permission_id: uuidv4() };
      await table(db, tenant, 'permissions').insert({ permission_id: permission.permission_id, tenant, resource, action, msp: true, client: false });
    }
    for (const { role_id } of roles) {
      await table(db, tenant, 'role_permissions')
        .insert({ tenant, role_id, permission_id: permission.permission_id })
        .onConflict(['tenant', 'role_id', 'permission_id'])
        .ignore();
    }
  }
}

async function signIn(db: Knex, page: Page): Promise<Pick<TimelineContext, 'tenantId' | 'userId' | 'userName' | 'ephemeralRoleId' | 'reusedExistingTenant'>> {
  const targetedTenantId = resolveTargetedTenantId();
  const existingTenant = targetedTenantId
    ? await table(db, targetedTenantId, 'tenants').where({ tenant: targetedTenantId }).first<{ client_name?: string | null }>('client_name')
    : undefined;

  if (existingTenant && targetedTenantId) {
    const userId = uuidv4();
    const ephemeralRoleId = uuidv4();
    const shortId = userId.slice(0, 6);
    const email = `custody-timeline-e2e-${shortId}@test.com`;
    await table(db, targetedTenantId, 'users').insert({
      user_id: userId, tenant: targetedTenantId, username: `custody-timeline-e2e-${shortId}`, email,
      first_name: 'Timeline', last_name: `Tech ${shortId}`, user_type: 'internal', is_inactive: false, hashed_password: 'not-a-real-hash',
    });
    await table(db, targetedTenantId, 'roles').insert({
      role_id: ephemeralRoleId, tenant: targetedTenantId, role_name: `Custody Timeline E2E ${shortId}`,
      description: 'Ephemeral role for the chain-of-custody Playwright test', msp: true, client: false,
    });
    await table(db, targetedTenantId, 'user_roles').insert({ tenant: targetedTenantId, user_id: userId, role_id: ephemeralRoleId });
    await grantAssetPermissions(db, targetedTenantId, userId);
    const tenantData: TenantTestData = {
      tenant: { tenantId: targetedTenantId, tenantName: existingTenant.client_name || 'Targeted Tenant' },
      adminUser: { userId, email },
    };
    await setupAuthSession(page, tenantData, getBaseUrl(), db);
    return { tenantId: targetedTenantId, userId, userName: `Timeline Tech ${shortId}`, ephemeralRoleId, reusedExistingTenant: true };
  }

  const login = await createTenantAndLogin(db, page, targetedTenantId ? { tenantId: targetedTenantId } : {});
  const tenantId = login.tenant.tenantId;
  const userId = login.adminUser.userId;
  await grantAssetPermissions(db, tenantId, userId);
  const user = await table(db, tenantId, 'users').where({ user_id: userId }).first<{ first_name?: string; last_name?: string; username?: string }>('first_name', 'last_name', 'username');
  const userName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || user?.username || 'Admin';
  return { tenantId, userId, userName, reusedExistingTenant: false };
}

async function seedHistory(db: Knex, base: Awaited<ReturnType<typeof signIn>>): Promise<TimelineContext> {
  const { tenantId: tenant, userId } = base;
  const clientId = uuidv4();
  await table(db, tenant, 'clients').insert({ client_id: clientId, tenant, client_name: `Timeline Client ${clientId.slice(0, 6)}`, created_at: new Date(), updated_at: new Date() });
  const assetId = uuidv4();
  await table(db, tenant, 'assets').insert({
    asset_id: assetId, tenant, client_id: clientId, asset_tag: `TL-${Date.now().toString().slice(-6)}`, name: 'Bench Laptop',
    asset_type: 'workstation', status: 'active', created_at: new Date(), updated_at: new Date(),
  });
  const locationId = uuidv4();
  await table(db, tenant, 'stock_locations').insert({ tenant, location_id: locationId, name: `Bench Bin ${locationId.slice(0, 4)}`, location_type: 'office', is_default: false, is_active: true });

  // 1. closed manual checkout: out 90 min ago, in 60 min ago.
  await table(db, tenant, 'checkouts').insert({
    tenant, checkout_id: uuidv4(), item_kind: 'asset', item_id: assetId, holder_kind: 'user', holder_id: userId, client_id: clientId,
    checked_out_at: minutesAgo(90), checked_out_by: userId, checked_in_at: minutesAgo(60), checked_in_by: userId,
    checkin_note: 'Returned for repair', source: 'manual', state: 'closed',
  });
  // 2. custody episode with a received event 30 min ago (the event replaces the episode's own "opened" step).
  const custodyId = uuidv4();
  await table(db, tenant, 'asset_custody').insert({
    tenant, custody_id: custodyId, asset_id: assetId, client_id: clientId, state: 'in_office', purpose: 'repair',
    holder_user_id: userId, location_id: locationId, opened_at: minutesAgo(30), opened_by: userId,
  });
  await table(db, tenant, 'asset_custody_events').insert({
    tenant, event_id: uuidv4(), custody_id: custodyId, asset_id: assetId, event_type: 'received', occurred_at: minutesAgo(30),
    actor_user_id: userId, to_location_id: locationId, to_holder_user_id: userId, note: 'Screen cracked',
  });
  // 3. approval-opened checkout: approval stamps checked_out_at = approved_at (20 min ago); checked in 10 min ago.
  await table(db, tenant, 'checkouts').insert({
    tenant, checkout_id: uuidv4(), item_kind: 'asset', item_id: assetId, holder_kind: 'user', holder_id: userId, client_id: clientId,
    checked_out_at: minutesAgo(20), checked_out_by: userId, requested_by: userId, approved_by: userId, approved_at: minutesAgo(20),
    checked_in_at: minutesAgo(10), checked_in_by: userId, checkin_note: 'Back after the site visit', source: 'request', state: 'closed',
  });

  return { ...base, clientId, assetId, locationId, custodyId };
}

async function cleanup(db: Knex, ctx: TimelineContext): Promise<void> {
  if (!ctx.reusedExistingTenant) return;
  const { tenantId: tenant, assetId, clientId, userId, ephemeralRoleId, locationId } = ctx;
  await db.transaction(async (trx) => {
    // asset_custody_events is append-only by trigger; lift user triggers for this transaction only.
    await trx.raw('SET LOCAL session_replication_role = replica');
    await table(trx, tenant, 'checkouts').where({ item_kind: 'asset', item_id: assetId }).del();
    await table(trx, tenant, 'asset_custody_events').where({ asset_id: assetId }).del();
    await table(trx, tenant, 'asset_custody').where({ asset_id: assetId }).del();
    await table(trx, tenant, 'asset_history').where({ asset_id: assetId }).del();
    await table(trx, tenant, 'assets').where({ asset_id: assetId }).del();
    await table(trx, tenant, 'stock_locations').where({ location_id: locationId }).del();
    await table(trx, tenant, 'clients').where({ client_id: clientId }).del();
    await table(trx, tenant, 'sessions').where({ user_id: userId }).del();
    await table(trx, tenant, 'user_preferences').where({ user_id: userId }).del();
    await table(trx, tenant, 'user_roles').where({ user_id: userId }).del();
    if (ephemeralRoleId) {
      await table(trx, tenant, 'role_permissions').where({ role_id: ephemeralRoleId }).del();
      await table(trx, tenant, 'roles').where({ role_id: ephemeralRoleId }).del();
    }
    await table(trx, tenant, 'users').where({ user_id: userId }).del();
  });
}

test.describe('Asset detail chain-of-custody timeline (T044)', () => {
  test('lists checkout, approval and custody steps for the asset, newest first, with names', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();
    let ctx: TimelineContext | null = null;
    try {
      ctx = await seedHistory(db, await signIn(db, page));

      await page.goto(`${getBaseUrl()}/msp/assets/${ctx.assetId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const tile = page.locator('#asset-bento-custody-timeline');
      await expect(tile).toBeVisible({ timeout: 30_000 });
      await expect(tile.locator('#asset-custody-timeline-list > li')).toHaveCount(6, { timeout: 30_000 });

      const kinds = await tile.locator('#asset-custody-timeline-list > li').evaluateAll((els) => els.map((el) => el.getAttribute('data-kind')));
      // Newest first. The approval shares its checkout's instant and ranks before it in time order.
      expect(kinds).toEqual(['checked_in', 'checked_out', 'checkout_approved', 'received', 'checked_in', 'checked_out']);
      const sources = await tile.locator('#asset-custody-timeline-list > li').evaluateAll((els) => els.map((el) => el.getAttribute('data-source')));
      expect(sources).toEqual(['checkout', 'checkout', 'approval', 'custody', 'checkout', 'checkout']);

      await expect(tile).toContainText('Checkout approved');
      await expect(tile).toContainText(`Requested by ${ctx.userName}`);
      await expect(tile).toContainText('Bench Bin');
      await expect(tile).toContainText(ctx.userName);
      await expect(tile).toContainText('Screen cracked');
      await expect(tile).toContainText('Returned for repair');
      await expect(tile).toContainText('Back after the site visit');
      expect(await tile.innerText()).not.toMatch(UUID_IN_TEXT);

      await tile.screenshot({ path: test.info().outputPath('chain-of-custody-tile.png') });
    } finally {
      if (ctx) {
        await cleanup(db, ctx).catch((error) => console.error('[asset-custody-timeline] Ephemeral fixture cleanup failed:', error));
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
