/**
 * Plan 2026-11-09-asset-checkout-parity — S25 (F092 / F093 / T042).
 *
 * End-to-end Playwright spec, with strict custody on for the tenant:
 * (a) A technician checks an MSP laptop out to themselves from the holder row. The checkout is
 *     recorded as `requested`: the holder row shows the Requested badge and the technician sees
 *     the pending state ("Requested, awaiting approval") with no approve controls.
 * (b) A manager holding `asset_checkout:approve` opens the same asset, approves from the
 *     Requested badge, and the holder row becomes an open checkout.
 * (c) An admin checks a second laptop out to a contractor contact of the MSP's own company through
 *     the picker's Internal group in one step; the holder resolves to kind `contact`.
 *
 * Because `asset-checkout` is off by default, enable it for this Playwright run via:
 * - Standard Playwright webServer:
 *     NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true npx playwright test src/test/e2e/asset-checkout-requests-internal.playwright.test.ts
 * - Against an already-running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true`):
 *     PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=http://<host>:3000 NEXTAUTH_URL=http://<host>:3000 \
 *     FEATURE_FLAG_TENANTS__ASSET_CHECKOUT=<tenant-uuid> npx playwright test <this file>
 *   (a fresh tenant is created per run, so the force-flag variant is the practical one).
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

type Permission = { resource: string; action: string };

const BASE_PERMISSIONS: Permission[] = [
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'user', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'contact', action: 'read' },
  // Real technicians read tickets. Without it the asset page's Timeline tile crashes on the
  // linked-tickets permission error (pre-existing AssetTimeline behaviour, outside S25).
  { resource: 'ticket', action: 'read' },
];

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function grantPermissions(
  db: Knex,
  tenantId: string,
  roleIds: string[],
  permissions: Permission[],
): Promise<void> {
  for (const { resource, action } of permissions) {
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

/** An internal user with a role holding exactly `permissions`. */
async function createMspUser(
  db: Knex,
  tenantId: string,
  label: string,
  permissions: Permission[],
): Promise<{ userId: string; email: string; name: string }> {
  const userId = uuidv4();
  const shortId = userId.slice(0, 6);
  const email = `${label}-s25-${shortId}@test.com`;
  const firstName = label[0].toUpperCase() + label.slice(1);
  const lastName = `S25 ${shortId}`;
  await table(db, tenantId, 'users').insert({
    user_id: userId,
    tenant: tenantId,
    username: `${label}-s25-${shortId}`,
    email,
    first_name: firstName,
    last_name: lastName,
    user_type: 'internal',
    is_inactive: false,
    hashed_password: 'not-a-real-hash',
  });
  const roleId = uuidv4();
  await table(db, tenantId, 'roles').insert({
    role_id: roleId,
    tenant: tenantId,
    role_name: `S25 ${label} ${shortId}`,
    description: `Ephemeral ${label} role for the S25 requests spec`,
    msp: true,
    client: false,
  });
  await table(db, tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  await grantPermissions(db, tenantId, [roleId], permissions);
  return { userId, email, name: `${firstName} ${lastName}` };
}

async function signInAs(
  page: Page,
  db: Knex,
  tenant: TenantTestData['tenant'],
  user: { userId: string; email: string },
): Promise<void> {
  // Leave the app first: an in-flight request from the previous user's page can otherwise
  // refresh that user's session cookie after it was cleared.
  await page.goto('about:blank');
  await page.context().clearCookies();
  await setupAuthSession(page, { tenant, adminUser: { userId: user.userId, email: user.email } }, getBaseUrl(), db);
}

async function seedMspLaptop(
  db: Knex,
  tenantId: string,
  ownClientId: string,
  name: string,
): Promise<string> {
  const assetId = uuidv4();
  await table(db, tenantId, 'assets').insert({
    asset_id: assetId,
    tenant: tenantId,
    client_id: ownClientId,
    asset_tag: `S25-${assetId.slice(0, 6)}`,
    name,
    asset_type: 'workstation',
    status: 'active',
    ownership: 'msp',
    created_at: new Date(),
    updated_at: new Date(),
  });
  return assetId;
}

async function openAsset(page: Page, assetId: string): Promise<void> {
  await page.goto(`${getBaseUrl()}/msp/assets/${assetId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await expect(page.locator('#asset-holder-row')).toBeVisible({ timeout: 30_000 });
}

test.describe('Technician equipment requests, approval and Internal custodians (T042)', () => {
  test('technician requests a laptop for themselves, a manager approves it, and an admin checks one out to a contractor contact via Internal', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();

    try {
      const admin = await createTenantAndLogin(db, page);
      const tenantId = admin.tenant.tenantId;

      // The tenant's own company, with the strict-custody setting on.
      const ownClientId = uuidv4();
      await table(db, tenantId, 'clients').insert({
        client_id: ownClientId,
        tenant: tenantId,
        client_name: `Own MSP Co ${ownClientId.slice(0, 6)}`,
        created_at: new Date(),
        updated_at: new Date(),
      });
      await table(db, tenantId, 'tenant_companies')
        .where({ is_default: true })
        .update({ is_default: false })
        .catch(() => undefined);
      await table(db, tenantId, 'tenant_companies').insert({
        tenant: tenantId,
        client_id: ownClientId,
        is_default: true,
      });
      await table(db, tenantId, 'asset_statuses')
        .insert({ tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true })
        .onConflict(['tenant', 'slug'])
        .ignore();
      await table(db, tenantId, 'asset_checkout_settings')
        .insert({ tenant: tenantId, strict_custody: true })
        .onConflict('tenant')
        .merge({ strict_custody: true });

      // The admin that createTenantAndLogin made needs the asset permissions of the existing specs.
      const adminRoles = await table(db, tenantId, 'user_roles')
        .where({ user_id: admin.adminUser.userId })
        .select<Array<{ role_id: string }>>('role_id');
      await grantPermissions(db, tenantId, adminRoles.map((r) => r.role_id), [
        ...BASE_PERMISSIONS,
        { resource: 'asset', action: 'create' },
      ]);

      const technician = await createMspUser(db, tenantId, 'tess', BASE_PERMISSIONS);
      const manager = await createMspUser(db, tenantId, 'mara', [
        ...BASE_PERMISSIONS,
        { resource: 'asset_checkout', action: 'approve' },
      ]);

      const contractorId = uuidv4();
      const contractorName = `Casey Contractor ${contractorId.slice(0, 6)}`;
      await table(db, tenantId, 'contacts').insert({
        contact_name_id: contractorId,
        tenant: tenantId,
        client_id: ownClientId,
        full_name: contractorName,
        email: `casey-${contractorId.slice(0, 6)}@test.com`,
        contact_kind: 'person',
        is_inactive: false,
      });

      const requestedLaptopId = await seedMspLaptop(db, tenantId, ownClientId, 'MSP Laptop S25 Request');
      const contractorLaptopId = await seedMspLaptop(db, tenantId, ownClientId, 'MSP Laptop S25 Contractor');

      // (a) The technician checks the laptop out to themselves: it is requested, not opened.
      await signInAs(page, db, admin.tenant, technician);
      await openAsset(page, requestedLaptopId);
      await page.locator('#asset-checkout-button').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeVisible();
      await page.locator('#asset-checkout-dialog-kind-user').click();
      await page.locator('#asset-checkout-dialog-user-picker').click();
      const technicianOption = page.locator(`[data-automation-id$="-option-${technician.userId}"]`);
      await expect(technicianOption).toBeVisible({ timeout: 20_000 });
      await technicianOption.click();
      await page.locator('#asset-checkout-dialog-submit').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });

      await expect(page.locator('#asset-holder-requested-badge')).toHaveText('Requested', { timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toContainText(technician.name);
      await expect(page.locator('#asset-holder-request-pending')).toHaveText('Requested, awaiting approval');
      await expect(page.locator('#asset-holder-approve-button')).toHaveCount(0);
      await expect(page.locator('#asset-holder-reject-button')).toHaveCount(0);
      await expect(page.locator('#asset-bento-checkouts')).toContainText('Requested');

      const requestedRow = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: requestedLaptopId })
        .first<{ state: string; holder_kind: string; holder_id: string; requested_by: string }>(
          'state',
          'holder_kind',
          'holder_id',
          'requested_by'
        );
      expect(requestedRow).toMatchObject({
        state: 'requested',
        holder_kind: 'user',
        holder_id: technician.userId,
        requested_by: technician.userId,
      });

      // (b) A manager approves from the Requested badge; the holder row becomes an open checkout.
      await signInAs(page, db, admin.tenant, manager);
      await openAsset(page, requestedLaptopId);
      await expect(page.locator('#asset-holder-requested-badge')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-request-pending')).toHaveCount(0);
      await expect(page.locator('#asset-holder-reject-button')).toBeVisible();
      await page.locator('#asset-holder-approve-button').click();

      await expect(page.locator('#asset-holder-requested-badge')).toBeHidden({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toContainText(technician.name);
      // Strict custody: the technician now holds it, so the manager (who may check it in) sees Check in.
      await expect(page.locator('#asset-checkin-button')).toBeVisible();

      const approvedRow = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: requestedLaptopId })
        .first<{ state: string; approved_by: string }>('state', 'approved_by');
      expect(approvedRow).toMatchObject({ state: 'open', approved_by: manager.userId });

      // (c) An admin checks a laptop out to a contractor contact of the MSP's own company via Internal.
      await signInAs(page, db, admin.tenant, admin.adminUser);
      await openAsset(page, contractorLaptopId);
      await page.locator('#asset-checkout-button').click();
      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeVisible();
      await page.locator('#asset-checkout-dialog-kind-internal').click();
      // One step: no client picker, the contractor sits in the Internal list.
      await expect(page.locator('#asset-checkout-dialog-target-client-picker')).toHaveCount(0);
      await page.locator('#asset-checkout-dialog-internal-picker').click();
      const contractorOption = page.getByText(contractorName, { exact: true }).first();
      await expect(contractorOption).toBeVisible({ timeout: 20_000 });
      await contractorOption.click();
      await page.locator('#asset-checkout-dialog-submit').click();

      await expect(page.locator('#asset-checkout-dialog-dialog')).toBeHidden({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toHaveAttribute('data-holder-kind', 'contact', { timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toContainText(contractorName);
      await expect(page.locator('#asset-holder-chip')).not.toContainText(contractorId);

      const contractorRow = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: contractorLaptopId })
        .first<{ state: string; holder_kind: string; holder_id: string }>('state', 'holder_kind', 'holder_id');
      expect(contractorRow).toEqual({ state: 'open', holder_kind: 'contact', holder_id: contractorId });
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });
});
