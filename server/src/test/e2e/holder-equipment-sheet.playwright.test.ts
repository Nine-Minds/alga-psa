/**
 * Plan 2026-11-09-asset-checkout-parity — S18 (F060 / F061 / T028).
 *
 * Seeds a contact with:
 * - an open directly held asset checkout (laptop) and a transitively held child asset (dock -> laptop),
 * - an open direct software license seat checkout (plus an asset-held seat on the laptop),
 * - an open accessory product checkout (quantity 2),
 * - an open component product checkout installed into the held laptop.
 *
 * Visits the contact page's Equipment section, opens the printable equipment-held sheet
 * (`/msp/assets/equipment-sheet/contact/[id]`), and asserts that the sheet displays:
 * - the contact's display name,
 * - held assets (direct + transitive),
 * - license seats,
 * - accessories with quantity,
 * - components installed in held assets,
 * - the Print button, and
 * - zero raw UUIDs in the printable region.
 *
 * Supports both standard Playwright `webServer` mode and `PLAYWRIGHT_SKIP_WEB_SERVER=true`
 * against an already-running server (with optional `PLAYWRIGHT_HOLDER_EQUIPMENT_TENANT_ID`).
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
const UUID_IN_TEXT_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const REQUIRED_PERMISSIONS: ReadonlyArray<{ resource: string; action: string }> = [
  { resource: 'asset', action: 'read' },
  { resource: 'contact', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'user', action: 'read' },
  { resource: 'ticket', action: 'read' },
];

interface SeededHolderEquipmentContext {
  tenantId: string;
  userId: string;
  clientId: string;
  contactId: string;
  contactName: string;
  laptopId: string;
  dockId: string;
  licenseDirectId: string;
  licenseViaAssetId: string;
  stockLocationId: string;
  accessoryServiceId: string;
  componentServiceId: string;
  serviceTypeId: string | null;
  checkoutIds: string[];
  ephemeralRoleId?: string;
  reusedExistingTenant: boolean;
}

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

function resolveTargetedTenantId(): string | undefined {
  const explicit = process.env.PLAYWRIGHT_HOLDER_EQUIPMENT_TENANT_ID?.trim();
  if (!explicit) return undefined;
  if (!UUID_PATTERN.test(explicit)) {
    throw new Error(`PLAYWRIGHT_HOLDER_EQUIPMENT_TENANT_ID must be a valid UUID (received "${explicit}")`);
  }
  return explicit.toLowerCase();
}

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
      })),
    )
    .onConflict(['tenant', 'slug'])
    .ignore();
}

async function prepareContext(db: Knex, page: Page): Promise<SeededHolderEquipmentContext> {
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
    const email = `equipment-sheet-e2e-${shortId}@test.com`;

    await table(db, tenantId, 'users').insert({
      user_id: userId,
      tenant: tenantId,
      username: `equipment-sheet-e2e-${shortId}`,
      email,
      first_name: 'Equipment',
      last_name: `Tester ${shortId}`,
      user_type: 'internal',
      is_inactive: false,
      hashed_password: 'not-a-real-hash',
    });

    await table(db, tenantId, 'roles').insert({
      role_id: ephemeralRoleId,
      tenant: tenantId,
      role_name: `Equipment Sheet E2E ${shortId}`,
      description: 'Ephemeral role for T028 Playwright test',
      msp: true,
      client: false,
    });

    await table(db, tenantId, 'user_roles').insert({
      tenant: tenantId,
      user_id: userId,
      role_id: ephemeralRoleId,
    });

    await grantPermissions(db, tenantId, userId);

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
    await grantPermissions(db, tenantId, userId);
  }

  await ensureAssetStatuses(db, tenantId);

  const clientId = uuidv4();
  const shortTag = clientId.slice(0, 6).toUpperCase();
  await table(db, tenantId, 'clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: `Northwind Equipment ${shortTag}`,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const contactId = uuidv4();
  const contactName = `Clara Custodian ${shortTag}`;
  await table(db, tenantId, 'contacts').insert({
    contact_name_id: contactId,
    tenant: tenantId,
    client_id: clientId,
    full_name: contactName,
    contact_kind: 'person',
    email: `clara-${shortTag.toLowerCase()}@northwind.test`,
  });

  const laptopId = uuidv4();
  const dockId = uuidv4();
  await table(db, tenantId, 'assets').insert([
    {
      asset_id: laptopId,
      tenant: tenantId,
      client_id: clientId,
      asset_tag: `LAP-${shortTag}`,
      name: 'ThinkPad X1 Carbon Gen 12',
      asset_type: 'workstation',
      serial_number: `SN-LAP-${shortTag}`,
      status: 'active',
      holder_kind: 'contact',
      holder_id: contactId,
      contact_name_id: contactId,
      created_at: new Date(),
      updated_at: new Date(),
    },
    {
      asset_id: dockId,
      tenant: tenantId,
      client_id: clientId,
      asset_tag: `DCK-${shortTag}`,
      name: 'Thunderbolt 4 Workstation Dock',
      asset_type: 'peripheral',
      serial_number: `SN-DCK-${shortTag}`,
      status: 'active',
      holder_kind: 'asset',
      holder_id: laptopId,
      contact_name_id: contactId,
      created_at: new Date(),
      updated_at: new Date(),
    },
  ]);

  const licenseDirectId = uuidv4();
  const licenseViaAssetId = uuidv4();
  await table(db, tenantId, 'software_licenses').insert([
    {
      license_id: licenseDirectId,
      tenant: tenantId,
      client_id: clientId,
      name: 'Microsoft 365 Business Premium',
      manufacturer: 'Microsoft',
      seats: 25,
      expiration_date: '2027-06-30T00:00:00.000Z',
    },
    {
      license_id: licenseViaAssetId,
      tenant: tenantId,
      client_id: clientId,
      name: 'Adobe Acrobat Pro',
      manufacturer: 'Adobe',
      seats: 10,
      expiration_date: '2027-09-15T00:00:00.000Z',
    },
  ]);

  const stockLocationId = uuidv4();
  await table(db, tenantId, 'stock_locations').insert({
    location_id: stockLocationId,
    tenant: tenantId,
    name: `HQ Spare Cage ${shortTag}`,
    location_type: 'warehouse',
    is_default: false,
    is_active: true,
  });

  const existingServiceType = await table(db, tenantId, 'service_types').first<{ id: string }>('id');
  const createdServiceType = !existingServiceType;
  const serviceTypeId = existingServiceType?.id ?? uuidv4();
  if (createdServiceType) {
    const maxOrder = await table(db, tenantId, 'service_types')
      .max<{ max: number | string | null }>('order_number as max')
      .first();
    await table(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: `Equipment Product Type ${shortTag}`,
      is_active: true,
      order_number: Number(maxOrder?.max ?? 0) + 1,
    });
  }

  const accessoryServiceId = uuidv4();
  const componentServiceId = uuidv4();
  await table(db, tenantId, 'service_catalog').insert([
    {
      service_id: accessoryServiceId,
      tenant: tenantId,
      service_name: 'USB-C Mechanical Keyboard',
      description: 'T028 accessory product',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      default_rate: 9900,
      unit_of_measure: 'each',
    },
    {
      service_id: componentServiceId,
      tenant: tenantId,
      service_name: '32GB DDR5 RAM Module',
      description: 'T028 component product',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      default_rate: 12900,
      unit_of_measure: 'each',
    },
  ]);

  await table(db, tenantId, 'product_inventory_settings').insert([
    {
      tenant: tenantId,
      service_id: accessoryServiceId,
      track_stock: true,
      is_serialized: false,
      asset_role: 'accessory',
    },
    {
      tenant: tenantId,
      service_id: componentServiceId,
      track_stock: true,
      is_serialized: false,
      asset_role: 'component',
    },
  ]);

  const checkoutIds = [uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4()];
  await table(db, tenantId, 'checkouts').insert([
    {
      tenant: tenantId,
      checkout_id: checkoutIds[0],
      item_kind: 'asset',
      item_id: laptopId,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: contactId,
      client_id: clientId,
      checked_out_by: userId,
      checkout_note: 'Issued at onboarding',
      source: 'manual',
      state: 'open',
    },
    {
      tenant: tenantId,
      checkout_id: checkoutIds[1],
      item_kind: 'asset',
      item_id: dockId,
      quantity: 1,
      holder_kind: 'asset',
      holder_id: laptopId,
      client_id: clientId,
      checked_out_by: userId,
      source: 'manual',
      state: 'open',
    },
    {
      tenant: tenantId,
      checkout_id: checkoutIds[2],
      item_kind: 'license',
      item_id: licenseDirectId,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: contactId,
      client_id: clientId,
      checked_out_by: userId,
      source: 'manual',
      state: 'open',
    },
    {
      tenant: tenantId,
      checkout_id: checkoutIds[3],
      item_kind: 'license',
      item_id: licenseViaAssetId,
      quantity: 1,
      holder_kind: 'asset',
      holder_id: laptopId,
      client_id: clientId,
      checked_out_by: userId,
      source: 'manual',
      state: 'open',
    },
    {
      tenant: tenantId,
      checkout_id: checkoutIds[4],
      item_kind: 'product',
      item_id: accessoryServiceId,
      quantity: 2,
      holder_kind: 'contact',
      holder_id: contactId,
      client_id: clientId,
      origin_stock_location_id: stockLocationId,
      checked_out_by: userId,
      source: 'manual',
      state: 'open',
    },
    {
      tenant: tenantId,
      checkout_id: checkoutIds[5],
      item_kind: 'product',
      item_id: componentServiceId,
      quantity: 2,
      holder_kind: 'asset',
      holder_id: laptopId,
      client_id: clientId,
      origin_stock_location_id: stockLocationId,
      checked_out_by: userId,
      source: 'manual',
      state: 'open',
    },
  ]);

  return {
    tenantId,
    userId,
    clientId,
    contactId,
    contactName,
    laptopId,
    dockId,
    licenseDirectId,
    licenseViaAssetId,
    stockLocationId,
    accessoryServiceId,
    componentServiceId,
    serviceTypeId: createdServiceType ? serviceTypeId : null,
    checkoutIds,
    ephemeralRoleId,
    reusedExistingTenant,
  };
}

async function cleanupEphemeralFixtures(db: Knex, ctx: SeededHolderEquipmentContext): Promise<void> {
  if (!ctx.reusedExistingTenant) return;

  const {
    tenantId,
    checkoutIds,
    laptopId,
    dockId,
    licenseDirectId,
    licenseViaAssetId,
    accessoryServiceId,
    componentServiceId,
    serviceTypeId,
    stockLocationId,
    contactId,
    clientId,
    userId,
    ephemeralRoleId,
  } = ctx;

  await table(db, tenantId, 'checkouts').whereIn('checkout_id', checkoutIds).del();
  await table(db, tenantId, 'product_inventory_settings')
    .whereIn('service_id', [accessoryServiceId, componentServiceId])
    .del();
  await table(db, tenantId, 'service_catalog')
    .whereIn('service_id', [accessoryServiceId, componentServiceId])
    .del();
  if (serviceTypeId) {
    await table(db, tenantId, 'service_types').where({ id: serviceTypeId }).del();
  }
  await table(db, tenantId, 'stock_locations').where({ location_id: stockLocationId }).del();
  await table(db, tenantId, 'software_licenses')
    .whereIn('license_id', [licenseDirectId, licenseViaAssetId])
    .del();
  await table(db, tenantId, 'assets').whereIn('asset_id', [laptopId, dockId]).del();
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

test.describe('Contact Equipment section & printable equipment-held sheet (T028)', () => {
  test('lists held assets, license seats, accessories, and components on the contact page and printable sheet with zero raw UUIDs', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();
    let ctx: SeededHolderEquipmentContext | null = null;

    try {
      ctx = await prepareContext(db, page);
      const { contactId, contactName } = ctx;

      // 1. Visit contact page and verify the Equipment tile lists all four holding categories
      await page.goto(`${getBaseUrl()}/msp/contacts/${contactId}`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });

      const equipmentTile = page.locator('#contact-assets-tile');
      await expect(equipmentTile).toBeVisible({ timeout: 20_000 });
      await expect(equipmentTile).toContainText('Equipment');
      await expect(equipmentTile).toContainText('ThinkPad X1 Carbon Gen 12');
      await expect(equipmentTile).toContainText('Thunderbolt 4 Workstation Dock');
      await expect(equipmentTile).toContainText('Microsoft 365 Business Premium');
      await expect(equipmentTile).toContainText('Adobe Acrobat Pro');
      await expect(equipmentTile).toContainText('USB-C Mechanical Keyboard');
      await expect(equipmentTile).toContainText('32GB DDR5 RAM Module');

      // 2. Open the printable equipment-held sheet from the Equipment tile
      const printSheetLink = page.locator('#contact-assets-print-sheet-link');
      await expect(printSheetLink).toBeVisible();
      await printSheetLink.click();

      await page.waitForURL(`**/msp/assets/equipment-sheet/contact/${contactId}`, { timeout: 30_000 });

      // 3. Verify printable sheet content, Print button, and zero raw UUIDs
      const sheetRegion = page.locator('#holder-equipment-sheet-region');
      await expect(sheetRegion).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('#print-equipment-sheet-button')).toBeVisible();

      await expect(sheetRegion).toContainText(contactName);
      await expect(sheetRegion).toContainText('ThinkPad X1 Carbon Gen 12');
      await expect(sheetRegion).toContainText('Thunderbolt 4 Workstation Dock');
      await expect(sheetRegion).toContainText('Microsoft 365 Business Premium');
      await expect(sheetRegion).toContainText('Adobe Acrobat Pro');
      await expect(sheetRegion).toContainText('USB-C Mechanical Keyboard');
      await expect(sheetRegion).toContainText('2');
      await expect(sheetRegion).toContainText('32GB DDR5 RAM Module');

      const sheetText = await sheetRegion.innerText();
      expect(sheetText).not.toMatch(UUID_IN_TEXT_REGEX);
    } finally {
      await page.close().catch(() => undefined);
      if (ctx) {
        await cleanupEphemeralFixtures(db, ctx).catch((error) => {
          console.error('[holder-equipment-sheet] Ephemeral fixture cleanup failed:', error);
        });
      }
      await db.destroy().catch(() => undefined);
    }
  });
});
