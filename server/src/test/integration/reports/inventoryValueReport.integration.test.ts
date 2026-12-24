/**
 * Inventory value at cost, against the real database.
 *
 * Checks the valuation the accountant would redo by hand: non-serialized
 * quantity × average cost, serialized units at their own costs, a missing
 * average cost counted as zero rather than skipped, stock filed at no
 * location still counted (the older by-location query dropped it), and
 * currencies totalled separately.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

let currentUser: any = null;
let mockDb: Knex;
let mockTenant: string;
let grantedPermissions = new Set<string>(['reports.read', 'inventory.read']);
let tenantTier = 'pro';

vi.mock('@alga-psa/auth', () => {
  const withAuth = (action: any) => async (...args: any[]) => {
    if (!currentUser) throw new Error('User not authenticated');
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(currentUser.tenant, () =>
      action(currentUser, { tenant: currentUser.tenant }, ...args));
  };
  return {
    withAuth,
    withOptionalAuth: withAuth,
    getSession: async () => ({ user: currentUser }),
    hasPermission: async (_user: any, resource: string, action: string) =>
      grantedPermissions.has(`${resource}.${action}`),
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) =>
    grantedPermissions.has(`${resource}.${action}`)),
}));

// The report's access rule is the catalog entry, asserted by `assertReportAccess`. Two of its inputs are
// not this suite's subject: the product principal (a lookup this seed has no row for) and the edition
// flag, which is what decides whether the plan floor is enforced at all. Both are supplied so the rule
// under test here is the real one — permissions, internal-only, tier and client scope — against real rows.
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: vi.fn(async () => ({ rawProductCode: 'psa' })),
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isEnterprise: true,
}));

vi.mock('@alga-psa/licensing', () => ({
  resolveTenantTier: vi.fn(async () => tenantTier),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: mockDb, tenant: mockTenant })),
  };
});

describe('inventory value report (real DB)', () => {
  let db: Knex;
  let tenantId: string;
  let userId: string;
  let warehouse: string;
  let van: string;
  let widgetId: string;
  let laptopId: string;
  let noCostId: string;
  /** A non-serialized product whose average cost is kept in euros. */
  let euroPartId: string;
  /** A user a published bundle limits to one client, so no per-row limit exists for them. */
  let restrictedUserId: string;
  let inventoryValueDetailReport: any;
  let inventoryValueReport: any;
  let getInventoryDashboardData: any;
  let UNASSIGNED_LOCATION_ID: string;

  beforeAll(async () => {
    db = await createTestDbConnection();
    mockDb = db;
    tenantId = await createTenant(db, 'Inventory value report tenant');
    mockTenant = tenantId;
    userId = await createUser(db, tenantId, {
      email: `inv-value-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Ivan',
      last_name: 'Value',
      user_type: 'internal',
    });
    currentUser = { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] };

    const scopedDb = tenantDb(db, tenantId);

    let serviceTypeId = (await scopedDb.table('service_types').first('id'))?.id;
    if (!serviceTypeId) {
      serviceTypeId = randomUUID();
      await scopedDb.table('service_types').insert({
        id: serviceTypeId,
        tenant: tenantId,
        name: `Inventory value type ${randomUUID().slice(0, 6)}`,
        is_active: true,
      });
    }

    widgetId = randomUUID();
    laptopId = randomUUID();
    noCostId = randomUUID();
    euroPartId = randomUUID();
    await scopedDb.table('service_catalog').insert([
      { tenant: tenantId, service_id: widgetId, service_name: 'Widget', sku: 'WDG-1', billing_method: 'fixed', custom_service_type_id: serviceTypeId },
      { tenant: tenantId, service_id: laptopId, service_name: 'Laptop', sku: 'LAP-1', billing_method: 'fixed', custom_service_type_id: serviceTypeId },
      { tenant: tenantId, service_id: noCostId, service_name: 'Cable', sku: 'CBL-1', billing_method: 'fixed', custom_service_type_id: serviceTypeId },
      { tenant: tenantId, service_id: euroPartId, service_name: 'Euro part', sku: 'EUR-1', billing_method: 'fixed', custom_service_type_id: serviceTypeId, cost_currency: 'EUR' },
    ]);
    await scopedDb.table('product_inventory_settings').insert([
      { tenant: tenantId, service_id: widgetId, track_stock: true, is_serialized: false, average_cost: 1500, cost_currency: 'USD' },
      { tenant: tenantId, service_id: laptopId, track_stock: true, is_serialized: true, average_cost: null, cost_currency: 'USD' },
      // A tracked product with no average cost yet: counted at zero, not dropped.
      { tenant: tenantId, service_id: noCostId, track_stock: true, is_serialized: false, average_cost: null, cost_currency: 'USD' },
      // A non-serialized product bought in euros: receive.ts refuses a receipt in
      // any other currency and writes the moving average in this one, so its
      // average_cost is euros and must never be totalled with the tenant's USD.
      { tenant: tenantId, service_id: euroPartId, track_stock: true, is_serialized: false, average_cost: 2000, cost_currency: 'EUR' },
    ]);

    warehouse = randomUUID();
    van = randomUUID();
    await scopedDb.table('stock_locations').insert([
      { tenant: tenantId, location_id: warehouse, name: 'Warehouse', location_type: 'warehouse' },
      { tenant: tenantId, location_id: van, name: 'Van 1', location_type: 'van' },
    ]);

    await scopedDb.table('stock_levels').insert([
      { tenant: tenantId, service_id: widgetId, location_id: warehouse, quantity_on_hand: 10 },
      { tenant: tenantId, service_id: widgetId, location_id: van, quantity_on_hand: 3 },
      { tenant: tenantId, service_id: noCostId, location_id: warehouse, quantity_on_hand: 7 },
      { tenant: tenantId, service_id: euroPartId, location_id: warehouse, quantity_on_hand: 5 },
    ]);

    await scopedDb.table('stock_units').insert([
      { tenant: tenantId, unit_id: randomUUID(), service_id: laptopId, serial_number: `SN-${randomUUID().slice(0, 6)}`, status: 'in_stock', location_id: warehouse, unit_cost: 90000, cost_currency: 'USD' },
      { tenant: tenantId, unit_id: randomUUID(), service_id: laptopId, serial_number: `SN-${randomUUID().slice(0, 6)}`, status: 'in_stock', location_id: warehouse, unit_cost: 110000, cost_currency: 'USD' },
      // A unit bought in euros: its own currency total, never added to USD.
      { tenant: tenantId, unit_id: randomUUID(), service_id: laptopId, serial_number: `SN-${randomUUID().slice(0, 6)}`, status: 'in_stock', location_id: van, unit_cost: 80000, cost_currency: 'EUR' },
      // No location: still owned stock.
      { tenant: tenantId, unit_id: randomUUID(), service_id: laptopId, serial_number: `SN-${randomUUID().slice(0, 6)}`, status: 'in_stock', location_id: null, unit_cost: 50000, cost_currency: 'USD' },
      // Delivered / consumed units are not on hand.
      { tenant: tenantId, unit_id: randomUUID(), service_id: laptopId, serial_number: `SN-${randomUUID().slice(0, 6)}`, status: 'delivered', location_id: warehouse, unit_cost: 999999, cost_currency: 'USD' },
    ]);

    // A client-restricted reader. The rule is on the `client` resource, which is
    // what the report's client-scope probe resolves; stock itself has no client
    // column, which is exactly why this reader is refused rather than narrowed.
    const restrictedClient = randomUUID();
    await scopedDb.table('clients').insert({
      tenant: tenantId,
      client_id: restrictedClient,
      client_name: 'Inventory scope client',
    });
    restrictedUserId = await createUser(db, tenantId, {
      email: `inv-restricted-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Ivor',
      last_name: 'Restricted',
      user_type: 'internal',
    });
    const bundle = await createAuthorizationBundle(db, {
      tenant: tenantId,
      name: `inv-client-scope-${randomUUID().slice(0, 6)}`,
      actorUserId: userId,
    });
    await upsertBundleRule(db, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'client',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [restrictedClient] },
      actorUserId: userId,
    });
    await publishBundleRevision(db as any, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: userId,
    });
    await createBundleAssignment(db, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: restrictedUserId,
      actorUserId: userId,
    });

    ({ inventoryValueDetailReport, inventoryValueReport } =
      await import('@alga-psa/inventory/actions/inventoryReportingActions'));
    ({ getInventoryDashboardData } = await import('@alga-psa/inventory/actions/inventoryDashboardActions'));
    ({ UNASSIGNED_LOCATION_ID } = await import('@alga-psa/inventory/lib/stockLocationDisplay'));
  }, 240_000);

  beforeEach(() => {
    grantedPermissions = new Set(['reports.read', 'inventory.read']);
    tenantTier = 'pro';
    currentUser = { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] };
  });

  afterAll(async () => {
    await db?.destroy();
  });

  const findRow = (report: any, serviceId: string, locationId: string, currency = 'USD') =>
    report.rows.find((row: any) =>
      row.service_id === serviceId && row.location_id === locationId && row.currency_code === currency);

  it('values non-serialized stock at quantity × average cost, per location', async () => {
    const report = await inventoryValueDetailReport();

    expect(findRow(report, widgetId, warehouse)).toMatchObject({
      service_name: 'Widget',
      sku: 'WDG-1',
      is_serialized: false,
      quantity: 10,
      unit_cost: 1500,
      value_cents: 15000,
    });
    expect(findRow(report, widgetId, van)).toMatchObject({ quantity: 3, value_cents: 4500 });
    // No average cost yet: zero value, but the quantity is still reported.
    expect(findRow(report, noCostId, warehouse)).toMatchObject({ quantity: 7, value_cents: 0 });
  });

  it('values serialized units at their own costs, counts unlocated units, and ignores units that are not on hand', async () => {
    const report = await inventoryValueDetailReport();

    expect(findRow(report, laptopId, warehouse)).toMatchObject({
      is_serialized: true,
      quantity: 2,
      unit_cost: null,
      value_cents: 200000,
    });
    expect(findRow(report, laptopId, UNASSIGNED_LOCATION_ID)).toMatchObject({
      quantity: 1,
      value_cents: 50000,
    });
    // The delivered unit's 999999 appears nowhere.
    const allValues = report.rows.map((row: any) => row.value_cents);
    expect(allValues).not.toContain(999999);
  });

  /**
   * A moving average is denominated in the product's own cost currency, so a
   * EUR-cost product's value belongs in the EUR total — not under the tenant's
   * dollar sign and not added to the dollar figure.
   */
  it('values a non-serialized product in the currency its average cost is kept in', async () => {
    const report = await inventoryValueDetailReport();

    expect(findRow(report, euroPartId, warehouse, 'EUR')).toMatchObject({
      service_name: 'Euro part',
      is_serialized: false,
      quantity: 5,
      unit_cost: 2000,
      value_cents: 10000,
    });
    // The same row must not also appear as dollars.
    expect(findRow(report, euroPartId, warehouse, 'USD')).toBeUndefined();
  });

  it('totals per currency and never adds one currency to another', async () => {
    const report = await inventoryValueDetailReport();
    const byCurrency = Object.fromEntries(report.totals.map((total: any) => [total.currency_code, total]));

    // USD: widgets 15000 + 4500, cable 0, laptops 200000 + unlocated 50000
    expect(byCurrency.USD.value_cents).toBe(15000 + 4500 + 0 + 200000 + 50000);
    // EUR: the euro-bought serial 80000 plus the euro-cost part 5 × 2000
    expect(byCurrency.EUR.value_cents).toBe(80000 + 10000);
    expect(byCurrency.EUR.quantity).toBe(1 + 5);
    expect(report.totals).toHaveLength(2);
  });

  it('counts unlocated serialized units in the by-location summary too', async () => {
    const summary = await inventoryValueReport();
    const unassigned = summary.by_location.find((row: any) => row.location_id === UNASSIGNED_LOCATION_ID);
    expect(unassigned?.total_value).toBe(50000);
    expect(summary.grand_total).toBeNull();
    expect(summary.currency_code).toBeNull();
    for (const [currency, expected] of [['USD', 269500], ['EUR', 90000]] as const) {
      const rows = summary.by_location.filter((row: any) => row.currency_code === currency);
      expect(rows.reduce((sum: number, row: any) => sum + row.total_value, 0)).toBe(expected);
      expect(summary.totals.find((row: any) => row.currency_code === currency).value_cents).toBe(expected);
    }
  });

  it('shows the same value per currency on the inventory dashboard, unlocated units included', async () => {
    const { totals } = await inventoryValueDetailReport();
    const { footer } = await getInventoryDashboardData();

    const reportValues = Object.fromEntries(totals.map((row: any) => [row.currency_code, row.value_cents]));
    const dashboardValues = Object.fromEntries(
      footer.value_by_currency.map((row: any) => [row.currency_code, row.amount]),
    );
    expect(dashboardValues).toEqual({ USD: 269500, EUR: 90000 });
    expect(dashboardValues).toEqual(reportValues);
    expect(footer.serialized_units).toBe(4);
  });

  it('refuses a reader without reports:read, without inventory:read, or a portal user', async () => {
    grantedPermissions = new Set(['inventory.read']);
    expect(await inventoryValueReport()).toMatchObject({ permissionError: expect.any(String) });
    expect(await inventoryValueDetailReport()).toMatchObject({ permissionError: expect.any(String) });

    grantedPermissions = new Set(['reports.read']);
    expect(await inventoryValueDetailReport()).toMatchObject({ permissionError: expect.any(String) });

    grantedPermissions = new Set(['reports.read', 'inventory.read']);
    currentUser = { user_id: userId, tenant: tenantId, user_type: 'client', roles: [] };
    expect(await inventoryValueDetailReport()).toMatchObject({ permissionError: expect.any(String) });
  });

  it('refuses both actions below Solo', async () => {
    tenantTier = 'essentials';
    expect(await inventoryValueDetailReport()).toMatchObject({ permissionError: expect.any(String) });
    expect(await inventoryValueReport()).toMatchObject({ permissionError: expect.any(String) });
    tenantTier = 'solo';
    expect((await inventoryValueDetailReport()).rows.length).toBeGreaterThan(0);
    expect((await inventoryValueReport()).by_location.length).toBeGreaterThan(0);
  });

  /**
   * Tenant-wide stock has no per-client row to narrow to, so a client-restricted
   * reader is refused rather than shown every client's inventory. The refusal is
   * the catalogued unnarrowable-report error, not an empty report.
   */
  it('refuses a client-restricted reader instead of totalling every client together', async () => {
    currentUser = { user_id: restrictedUserId, tenant: tenantId, user_type: 'internal', roles: [] };
    const result = await inventoryValueDetailReport();
    expect(result).toMatchObject({ actionError: expect.stringContaining('cannot be limited to your clients') });
    expect(result.rows).toBeUndefined();
    expect(await inventoryValueReport()).toMatchObject({ actionError: expect.any(String) });

    // The unrestricted reader on the same tenant still gets the report.
    currentUser = { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] };
    expect((await inventoryValueDetailReport()).rows.length).toBeGreaterThan(0);
  });
});
