/**
 * Plan 2026-11-09-asset-checkout-parity — S23 Loaners Are Checkouts With an Optional Contact
 * (F030, T002).
 *
 * Real-DB integration coverage against live Postgres:
 * 1. Pre-existing on-loan `stock_units` backfilled by `20261206120000_create_checkouts_ledger.cjs`
 *    (deterministic `md5('stock_units:' || unit_id)::uuid`) show up in `loanersOutReport` and
 *    `queryOverdueLoaners`, accept `updateLoanDueDate`, and return cleanly via `loanReturn`.
 * 2. `loanOut` without an asset (`asset_id = null`) to a client only and to a client + optional
 *    contact creates the expected `checkouts` row (`item_kind = 'product'`, `quantity = 1`,
 *    `holder_kind = 'client' | 'contact'`, `client_id = defaultCompanyId`), mirrors `stock_units`,
 *    writes `loan_out` movement linked to `checkout_id`, and agrees with `reconcileStockLevels`.
 * 3. `loanOut` rejects a contact belonging to a different client (`holder_client_mismatch`) and
 *    rejects a `shared_mailbox` contact (`shared_mailbox_contact`).
 * 4. `loanOut` with an MSP-owned asset (`asset_id != null`) creates an `item_kind = 'asset'`
 *    checkout, updates `assets` holder/contact columns + `asset_history`, mirrors `stock_units`,
 *    and refuses if the asset already has an open checkout (`already_checked_out`).
 * 5. Two simultaneously loaned serialized units of the same product (`asset_id = null`) track
 *    independent checkouts; updating or returning one does not affect the other.
 * 6. Repeat loan cycle (loan out -> return -> loan out again) creates a second checkout without
 *    colliding with the closed one.
 * 7. `updateLoanDueDate` updates `checkouts.expected_checkin_at` and mirrors
 *    `stock_units.loan_due_at` (including clearing to `null`) without inserting any stock movement.
 * 8. `loanReturn` closes the checkout, mirrors `stock_units` back to `in_stock` at the chosen
 *    location (`client_id = null`, `loan_due_at = null`), writes `loan_in` linked to `checkout_id`,
 *    restores `stock_levels` matching `reconcileStockLevels`, and clears asset holder/contact +
 *    applies check-in status for asset-backed units.
 * 9. `loanersOutReport` and `queryOverdueLoaners` read `checked_out_at`, `expected_checkin_at`,
 *    and holder (client + optional contact) directly from the `checkouts` ledger.
 * 10. `listLoanerClientContacts` returns only active, non-shared-mailbox contacts for the client.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const holder: { knex: Knex; tenant: string; userId: string } = {
  knex: undefined as never,
  tenant: '',
  userId: '',
};

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: (...args: any[]) => unknown) =>
    (...args: unknown[]) =>
      fn(
        { user_id: holder.userId, tenant: holder.tenant, user_type: 'internal', roles: [] },
        { tenant: holder.tenant },
        ...args,
      ),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
  reviveStoredWorkflowPayload: () => null,
}));

import { tenantDb } from '@alga-psa/db';
import {
  listLoanerClientContacts,
  loanOut,
  loanReturn,
  loanersOutReport,
  updateLoanDueDate,
} from '@alga-psa/inventory/actions/loanerActions';
import { queryOverdueLoaners } from '@alga-psa/inventory/lib/dashboardQueries';
import type { ReportClientScope } from '@alga-psa/reporting/lib/reports/clientScope';
import { computeOnHandFromTruth, reconcileStockLevels } from '@alga-psa/inventory/lib/reconcile';
import { recordStockMovement } from '@alga-psa/shared/lib/inventory/stockMovements';
import {
  backfilledLoanerCheckoutId,
  checkOut,
  findOpenLoanerCheckoutForUnit,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const checkoutsLedgerMigration = require('../../../migrations/20261206120000_create_checkouts_ledger.cjs') as {
  up: (knex: Knex) => Promise<void>;
};

const HOOK_TIMEOUT = 180_000;
const cleanupTenants = new Set<string>();
const UNRESTRICTED = { narrowed: false, narrowAnchors: () => undefined } as unknown as ReportClientScope;
let db: Knex;

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__loaner_checkout_fixture__').unscoped(
    name,
    'loaner checkout integration fixture',
  );
}

function expectOk<T>(value: T): Exclude<T, { actionError: string } | { permissionError: string }> {
  const err = (value as any)?.actionError ?? (value as any)?.permissionError;
  expect(err).toBeUndefined();
  return value as never;
}

type Fixture = {
  tenantId: string;
  actorUserId: string;
  mspClientId: string;
  clientAId: string;
  clientBId: string;
  contactAId: string;
  contactAInactiveId: string;
  contactASharedId: string;
  contactBId: string;
  serviceId: string;
  warehouseAId: string;
  warehouseBId: string;
};

async function seedFixture(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    client_name: `Loaner Test ${tenantId.slice(0, 8)}`,
    email: `loaner-${tenantId.slice(0, 8)}@example.com`,
  });

  const actorUserId = randomUUID();
  await table(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: actorUserId,
    username: `loaner-actor-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    first_name: 'Alex',
    last_name: 'Tech',
    email: `loaner-actor-${tenantId.slice(0, 8)}@example.com`,
    user_type: 'internal',
    is_inactive: false,
  });

  const mspClientId = randomUUID();
  const clientAId = randomUUID();
  const clientBId = randomUUID();
  for (const [id, name] of [
    [mspClientId, 'MSP Internal Co'],
    [clientAId, 'Acme Corp'],
    [clientBId, 'Beta LLC'],
  ] as const) {
    await table(tenantId, 'clients').insert({
      tenant: tenantId,
      client_id: id,
      client_name: name,
    });
  }

  await table(tenantId, 'tenant_companies').insert({
    tenant: tenantId,
    client_id: mspClientId,
    is_default: true,
    deleted_at: null,
  });

  const contactAId = randomUUID();
  const contactAInactiveId = randomUUID();
  const contactASharedId = randomUUID();
  const contactBId = randomUUID();
  await table(tenantId, 'contacts').insert([
    {
      tenant: tenantId,
      contact_name_id: contactAId,
      client_id: clientAId,
      full_name: 'Jane Acme',
      email: `jane.${tenantId.slice(0, 6)}@acme.example`,
      contact_kind: 'person',
      is_inactive: false,
    },
    {
      tenant: tenantId,
      contact_name_id: contactAInactiveId,
      client_id: clientAId,
      full_name: 'Former Acme',
      email: `former.${tenantId.slice(0, 6)}@acme.example`,
      contact_kind: 'person',
      is_inactive: true,
    },
    {
      tenant: tenantId,
      contact_name_id: contactASharedId,
      client_id: clientAId,
      full_name: 'Acme Support Desk',
      email: `support.${tenantId.slice(0, 6)}@acme.example`,
      contact_kind: 'shared_mailbox',
      is_inactive: false,
    },
    {
      tenant: tenantId,
      contact_name_id: contactBId,
      client_id: clientBId,
      full_name: 'Bob Beta',
      email: `bob.${tenantId.slice(0, 6)}@beta.example`,
      contact_kind: 'person',
      is_inactive: false,
    },
  ]);

  const serviceTypeId = randomUUID();
  const serviceId = randomUUID();
  await table(tenantId, 'service_types').insert({
    tenant: tenantId,
    id: serviceTypeId,
    name: `Loaners ${tenantId.slice(0, 6)}`,
    is_active: true,
    order_number: 1,
  });

  await table(tenantId, 'service_catalog').insert({
    tenant: tenantId,
    service_id: serviceId,
    service_name: 'ThinkPad T14 Loaner',
    sku: `TP14-${tenantId.slice(0, 4)}`,
    custom_service_type_id: serviceTypeId,
    billing_method: 'fixed',
    item_kind: 'product',
    default_rate: 120000,
  });

  const warehouseAId = randomUUID();
  const warehouseBId = randomUUID();
  await table(tenantId, 'stock_locations').insert([
    {
      tenant: tenantId,
      location_id: warehouseAId,
      name: 'Main Warehouse',
      location_type: 'warehouse',
      client_id: null,
      is_default: true,
      is_active: true,
    },
    {
      tenant: tenantId,
      location_id: warehouseBId,
      name: 'Secondary Bench',
      location_type: 'warehouse',
      client_id: null,
      is_default: false,
      is_active: true,
    },
  ]);

  await table(tenantId, 'product_inventory_settings').insert({
    tenant: tenantId,
    service_id: serviceId,
    track_stock: true,
    is_serialized: true,
    asset_role: 'none',
    requestable: false,
    default_location_id: warehouseAId,
  });

  await table(tenantId, 'asset_statuses').insert([
    {
      tenant: tenantId,
      slug: 'in_stock',
      label: 'In Stock',
      kind: 'deployable',
      is_active: true,
      display_order: 1,
      is_builtin: false,
    },
    {
      tenant: tenantId,
      slug: 'active',
      label: 'Deployed',
      kind: 'deployable',
      is_active: true,
      display_order: 2,
      is_builtin: false,
    },
  ]);

  holder.knex = db;
  holder.tenant = tenantId;
  holder.userId = actorUserId;

  return {
    tenantId,
    actorUserId,
    mspClientId,
    clientAId,
    clientBId,
    contactAId,
    contactAInactiveId,
    contactASharedId,
    contactBId,
    serviceId,
    warehouseAId,
    warehouseBId,
  };
}

async function seedInStockUnit(
  f: Fixture,
  opts: { serial: string; locationId?: string; assetId?: string | null; unitCost?: number } ,
): Promise<string> {
  const unitId = randomUUID();
  const locationId = opts.locationId ?? f.warehouseAId;
  await db.transaction(async (trx) => {
    await tenantDb(trx, f.tenantId).table('stock_units').insert({
      tenant: f.tenantId,
      unit_id: unitId,
      service_id: f.serviceId,
      serial_number: opts.serial,
      status: 'in_stock',
      location_id: locationId,
      client_id: null,
      asset_id: opts.assetId ?? null,
      unit_cost: opts.unitCost ?? 95000,
    });
    await recordStockMovement(trx, f.tenantId, {
      movement_type: 'receipt',
      service_id: f.serviceId,
      quantity: 1,
      unit_id: unitId,
      to_location_id: locationId,
      source_doc_type: 'manual',
      performed_by: f.actorUserId,
    });
  });
  return unitId;
}

async function seedMspAsset(f: Fixture, name: string, serial: string): Promise<string> {
  const assetId = randomUUID();
  await table(f.tenantId, 'assets').insert({
    tenant: f.tenantId,
    asset_id: assetId,
    asset_type: 'unknown',
    client_id: f.mspClientId,
    asset_tag: `TAG-${assetId.slice(0, 8)}`,
    name,
    serial_number: serial,
    ownership: 'msp',
    status: 'active',
  });
  return assetId;
}

async function getOnHand(tenant: string, serviceId: string, locationId: string): Promise<number> {
  const row = await table(tenant, 'stock_levels')
    .where({ service_id: serviceId, location_id: locationId })
    .first<{ quantity_on_hand: number | string }>();
  return row ? Number(row.quantity_on_hand) : 0;
}

async function assertLevelsMatchTruth(tenant: string, serviceId: string): Promise<void> {
  await db.transaction(async (trx) => {
    const truth = await computeOnHandFromTruth(trx, tenant, serviceId, true);
    const reconciled = await reconcileStockLevels(trx, tenant, serviceId, true);
    const truthMap = new Map(truth.map((r) => [r.location_id, r.quantity_on_hand]));
    for (const row of reconciled) {
      expect(row.quantity_on_hand).toBe(truthMap.get(row.location_id) ?? 0);
    }
  });
}

async function cleanupTenant(tenant: string): Promise<void> {
  await db
    .transaction(async (trx) => {
      await trx.raw("SET LOCAL session_replication_role = 'replica'");
      await tenantDb(trx, tenant).table('stock_movements').del();
    })
    .catch(() => undefined);

  for (const name of [
    'asset_history',
    'checkouts',
    'stock_units',
    'stock_levels',
    'product_inventory_settings',
    'stock_locations',
    'assets',
    'asset_statuses',
    'service_catalog',
    'service_types',
    'contacts',
    'tenant_companies',
    'clients',
    'users',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ recreate: false });
}, HOOK_TIMEOUT);

afterAll(async () => {
  for (const tenantId of cleanupTenants) {
    await cleanupTenant(tenantId);
  }
  await db?.destroy().catch(() => undefined);
}, HOOK_TIMEOUT);

describe('S23 T002 — Loaners routed through checkout engine with optional contact', () => {
  it('supports pre-S23 backfilled on-loan stock_units across report, overdue view, due-date update, and return', async () => {
    const f = await seedFixture();
    const unitId = randomUUID();
    const pastDue = new Date(Date.now() - 4 * 86_400_000).toISOString();

    // Insert a pre-S23 on-loan unit directly (no checkout row yet), then run the idempotent backfill migration.
    await table(f.tenantId, 'stock_units').insert({
      tenant: f.tenantId,
      unit_id: unitId,
      service_id: f.serviceId,
      serial_number: 'SN-BACKFILL-01',
      status: 'on_loan',
      location_id: null,
      client_id: f.clientAId,
      asset_id: null,
      loan_due_at: pastDue,
      unit_cost: 88000,
    });

    await checkoutsLedgerMigration.up(db);

    const expectedBackfillId = backfilledLoanerCheckoutId(unitId);
    const backfilledRow = await table(f.tenantId, 'checkouts')
      .where({ checkout_id: expectedBackfillId })
      .first();
    expect(backfilledRow).toMatchObject({
      checkout_id: expectedBackfillId,
      item_kind: 'product',
      item_id: f.serviceId,
      quantity: 1,
      holder_kind: 'client',
      holder_id: f.clientAId,
      client_id: f.mspClientId,
      state: 'open',
      source: 'system',
    });

    // Shows up in loanersOutReport and queryOverdueLoaners
    const report = expectOk(await loanersOutReport());
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({
      unit_id: unitId,
      checkout_id: expectedBackfillId,
      holder_kind: 'client',
      holder_id: f.clientAId,
      client_id: f.clientAId,
      client_name: 'Acme Corp',
      contact_name_id: null,
      contact_name: null,
    });

    const overdue = await queryOverdueLoaners(db, f.tenantId, UNRESTRICTED);
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toMatchObject({
      unit_id: unitId,
      checkout_id: expectedBackfillId,
      client_id: f.clientAId,
      client_name: 'Acme Corp',
      contact_name_id: null,
      contact_name: null,
      serial_number: 'SN-BACKFILL-01',
    });

    // Accepts updateLoanDueDate -> updates ledger + mirrors stock_units, removes from overdue
    const futureDue = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const updatedUnit = expectOk(await updateLoanDueDate(unitId, { loan_due_at: futureDue }));
    expect(new Date(updatedUnit.loan_due_at as any).toISOString()).toBe(`${futureDue}T00:00:00.000Z`);
    const updatedCheckout = await table(f.tenantId, 'checkouts')
      .where({ checkout_id: expectedBackfillId })
      .first();
    expect(new Date(updatedCheckout.expected_checkin_at).toISOString()).toBe(`${futureDue}T00:00:00.000Z`);
    expect(await queryOverdueLoaners(db, f.tenantId, UNRESTRICTED)).toHaveLength(0);

    // Returns cleanly via loanReturn
    const returnMove = expectOk(await loanReturn(unitId, { location_id: f.warehouseBId }));
    expect(returnMove).toMatchObject({
      movement_type: 'loan_in',
      unit_id: unitId,
      to_location_id: f.warehouseBId,
      source_doc_type: 'loan',
      source_doc_id: expectedBackfillId,
    });

    const closedCheckout = await table(f.tenantId, 'checkouts')
      .where({ checkout_id: expectedBackfillId })
      .first();
    expect(closedCheckout.state).toBe('closed');
    expect(closedCheckout.checked_in_at).not.toBeNull();
    expect(closedCheckout.checked_in_by).toBe(f.actorUserId);

    const returnedUnit = await table(f.tenantId, 'stock_units').where({ unit_id: unitId }).first();
    expect(returnedUnit).toMatchObject({
      status: 'in_stock',
      location_id: f.warehouseBId,
      client_id: null,
      loan_due_at: null,
    });
    expect(await getOnHand(f.tenantId, f.serviceId, f.warehouseBId)).toBe(1);
    await assertLevelsMatchTruth(f.tenantId, f.serviceId);
  });

  it('loans non-asset units (client-only and client + contact), validates errors, supports simultaneous units & repeat loans', async () => {
    const f = await seedFixture();
    const unit1 = await seedInStockUnit(f, { serial: 'SN-PROD-01' });
    const unit2 = await seedInStockUnit(f, { serial: 'SN-PROD-02' });
    expect(await getOnHand(f.tenantId, f.serviceId, f.warehouseAId)).toBe(2);

    // Rejects contact belonging to a different client
    const mismatchErr = await loanOut(unit1, {
      client_id: f.clientAId,
      contact_name_id: f.contactBId,
    });
    expect(mismatchErr).toMatchObject({
      messageKey: 'features/inventory:errors.loaners.holderClientMismatch',
    });

    // Rejects shared_mailbox contact
    const sharedErr = await loanOut(unit1, {
      client_id: f.clientAId,
      contact_name_id: f.contactASharedId,
    });
    expect(sharedErr).toMatchObject({
      messageKey: 'features/inventory:errors.loaners.sharedMailboxContact',
    });

    // Loan unit1 to clientA only (no contact)
    const move1 = expectOk(
      await loanOut(unit1, {
        client_id: f.clientAId,
        loan_due_at: '2027-06-01',
      }),
    );
    expect(move1.movement_type).toBe('loan_out');
    expect(move1.source_doc_type).toBe('loan');
    expect(move1.source_doc_id).toBeTruthy();

    const ck1 = await table(f.tenantId, 'checkouts').where({ checkout_id: move1.source_doc_id }).first();
    expect(ck1).toMatchObject({
      item_kind: 'product',
      item_id: f.serviceId,
      quantity: 1,
      holder_kind: 'client',
      holder_id: f.clientAId,
      client_id: f.mspClientId,
      origin_stock_location_id: f.warehouseAId,
      state: 'open',
      source: 'manual',
    });
    expect(new Date(ck1.expected_checkin_at).toISOString()).toBe('2027-06-01T00:00:00.000Z');

    // Loan unit2 simultaneously (same product!) to clientA + contactA
    const move2 = expectOk(
      await loanOut(unit2, {
        client_id: f.clientAId,
        contact_name_id: f.contactAId,
        loan_due_at: '2027-06-15',
      }),
    );
    expect(move2.source_doc_id).not.toBe(move1.source_doc_id);

    const ck2 = await table(f.tenantId, 'checkouts').where({ checkout_id: move2.source_doc_id }).first();
    expect(ck2).toMatchObject({
      item_kind: 'product',
      item_id: f.serviceId,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: f.contactAId,
      client_id: f.mspClientId,
      origin_stock_location_id: f.warehouseAId,
      state: 'open',
    });

    // Both stock_units mirrored cleanly and on-hand dropped to 0 matching truth
    expect(await table(f.tenantId, 'stock_units').where({ unit_id: unit1 }).first()).toMatchObject({
      status: 'on_loan',
      client_id: f.clientAId,
      location_id: null,
    });
    expect(await table(f.tenantId, 'stock_units').where({ unit_id: unit2 }).first()).toMatchObject({
      status: 'on_loan',
      client_id: f.clientAId,
      location_id: null,
    });
    expect(await getOnHand(f.tenantId, f.serviceId, f.warehouseAId)).toBe(0);
    await assertLevelsMatchTruth(f.tenantId, f.serviceId);

    // Updating unit1 due date (and clearing to null) does not affect unit2 and writes zero stock movements
    const moveCountBefore = Number(
      (await table(f.tenantId, 'stock_movements').count<{ c: string }>('* as c').first())?.c ?? 0,
    );
    expectOk(await updateLoanDueDate(unit1, { loan_due_at: '2027-07-01' }));
    expect(
      new Date((await table(f.tenantId, 'checkouts').where({ checkout_id: ck1.checkout_id }).first()).expected_checkin_at).toISOString(),
    ).toBe('2027-07-01T00:00:00.000Z');
    expect(
      new Date((await table(f.tenantId, 'checkouts').where({ checkout_id: ck2.checkout_id }).first()).expected_checkin_at).toISOString(),
    ).toBe('2027-06-15T00:00:00.000Z');

    // Clear due date to null
    const cleared = expectOk(await updateLoanDueDate(unit1, { loan_due_at: null }));
    expect(cleared.loan_due_at).toBeNull();
    expect(
      (await table(f.tenantId, 'checkouts').where({ checkout_id: ck1.checkout_id }).first()).expected_checkin_at,
    ).toBeNull();
    const moveCountAfter = Number(
      (await table(f.tenantId, 'stock_movements').count<{ c: string }>('* as c').first())?.c ?? 0,
    );
    expect(moveCountAfter).toBe(moveCountBefore);

    // Return unit1: unit2 stays untouched and open
    const ret1 = expectOk(await loanReturn(unit1, { location_id: f.warehouseBId }));
    expect(ret1).toMatchObject({
      movement_type: 'loan_in',
      unit_id: unit1,
      to_location_id: f.warehouseBId,
      source_doc_type: 'loan',
      source_doc_id: ck1.checkout_id,
    });
    expect((await table(f.tenantId, 'checkouts').where({ checkout_id: ck1.checkout_id }).first()).state).toBe('closed');
    expect((await table(f.tenantId, 'checkouts').where({ checkout_id: ck2.checkout_id }).first()).state).toBe('open');
    expect(await getOnHand(f.tenantId, f.serviceId, f.warehouseBId)).toBe(1);
    await assertLevelsMatchTruth(f.tenantId, f.serviceId);

    // Repeat loan cycle on unit1 creates a brand new checkout without colliding with closed ck1
    const repeatMove = expectOk(
      await loanOut(unit1, {
        client_id: f.clientBId,
        contact_name_id: f.contactBId,
        loan_due_at: '2027-08-01',
      }),
    );
    expect(repeatMove.source_doc_id).not.toBe(ck1.checkout_id);
    const resolvedRepeat = await findOpenLoanerCheckoutForUnit(db, f.tenantId, { unit_id: unit1, asset_id: null });
    expect(resolvedRepeat?.checkout_id).toBe(repeatMove.source_doc_id);
    expect(resolvedRepeat?.holder_kind).toBe('contact');
    expect(resolvedRepeat?.holder_id).toBe(f.contactBId);

    // listLoanerClientContacts returns only active, non-shared-mailbox contacts for clientA
    const contacts = expectOk(await listLoanerClientContacts(f.clientAId));
    expect(contacts.map((c) => c.contact_name_id)).toEqual([f.contactAId]);
  });

  it('loans and returns an MSP-owned asset-backed unit, updating assets + history and guarding duplicate open asset checkouts', async () => {
    const f = await seedFixture();
    const asset1 = await seedMspAsset(f, 'Loaner Asset 1', 'SN-AST-01');
    const unit1 = await seedInStockUnit(f, { serial: 'SN-AST-01', assetId: asset1 });

    // Loan out with contact -> item_kind='asset' checkout, asset columns + history updated
    const outMove = expectOk(
      await loanOut(unit1, {
        client_id: f.clientAId,
        contact_name_id: f.contactAId,
        loan_due_at: '2027-09-01',
      }),
    );

    const ck = await table(f.tenantId, 'checkouts').where({ checkout_id: outMove.source_doc_id }).first();
    expect(ck).toMatchObject({
      item_kind: 'asset',
      item_id: asset1,
      holder_kind: 'contact',
      holder_id: f.contactAId,
      client_id: f.mspClientId,
      origin_stock_location_id: f.warehouseAId,
      state: 'open',
    });

    const assetAfterOut = await table(f.tenantId, 'assets').where({ asset_id: asset1 }).first();
    expect(assetAfterOut).toMatchObject({
      holder_kind: 'contact',
      holder_id: f.contactAId,
      contact_name_id: f.contactAId,
    });

    const outHistory = await table(f.tenantId, 'asset_history')
      .where({ asset_id: asset1, change_type: 'checked_out' })
      .first();
    expect(outHistory).toBeDefined();

    // Return closes checkout, clears asset holder/contact, sets default deployable status ('in_stock'), restores unit
    const retMove = expectOk(await loanReturn(unit1, { location_id: f.warehouseAId }));
    expect(retMove.source_doc_id).toBe(ck.checkout_id);

    const assetAfterIn = await table(f.tenantId, 'assets').where({ asset_id: asset1 }).first();
    expect(assetAfterIn).toMatchObject({
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
      status: 'in_stock',
    });
    const inHistory = await table(f.tenantId, 'asset_history')
      .where({ asset_id: asset1, change_type: 'checked_in' })
      .first();
    expect(inHistory).toBeDefined();

    // Guard: if the linked asset already has an open checkout, loanOut refuses with alreadyCheckedOut
    await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: asset1 },
      { kind: 'contact', id: f.contactBId },
      { actorUserId: f.actorUserId, source: 'manual' },
    );
    const conflictErr = await loanOut(unit1, {
      client_id: f.clientAId,
      contact_name_id: f.contactAId,
    });
    expect(conflictErr).toMatchObject({
      messageKey: 'features/inventory:errors.loaners.alreadyCheckedOut',
    });
    // Stock unit stayed in_stock because the transaction rolled back
    expect((await table(f.tenantId, 'stock_units').where({ unit_id: unit1 }).first()).status).toBe('in_stock');
  });

  it('proves loanersOutReport and queryOverdueLoaners read checked_out_at, expected_checkin_at, and holder from the checkouts ledger', async () => {
    const f = await seedFixture();
    const unitId = await seedInStockUnit(f, { serial: 'SN-LEDGER-TRUTH', unitCost: 75000 });

    const outMove = expectOk(
      await loanOut(unitId, {
        client_id: f.clientAId,
        loan_due_at: '2029-01-01', // far future on stock_units mirror initially
      }),
    );

    // Mutate the checkouts ledger directly so it diverges from stock_units mirror:
    // set expected_checkin_at to 3 days ago, checked_out_at to 10 days ago, and holder to contactB (clientB).
    const ledgerCheckedOutAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const ledgerOverdueDueAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await table(f.tenantId, 'checkouts')
      .where({ checkout_id: outMove.source_doc_id })
      .update({
        checked_out_at: ledgerCheckedOutAt,
        expected_checkin_at: ledgerOverdueDueAt,
        holder_kind: 'contact',
        holder_id: f.contactBId,
      });

    // Both loanersOutReport and queryOverdueLoaners MUST reflect the ledger (not stale stock_units mirror!)
    const report = expectOk(await loanersOutReport());
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({
      unit_id: unitId,
      checkout_id: outMove.source_doc_id,
      holder_kind: 'contact',
      holder_id: f.contactBId,
      client_id: f.clientBId,
      client_name: 'Beta LLC',
      contact_name_id: f.contactBId,
      contact_name: 'Bob Beta',
    });
    expect(new Date(report[0].loaned_at as any).toISOString()).toBe(ledgerCheckedOutAt);
    expect(new Date(report[0].loan_due_at as any).toISOString()).toBe(ledgerOverdueDueAt);

    const overdue = await queryOverdueLoaners(db, f.tenantId, UNRESTRICTED);
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toMatchObject({
      unit_id: unitId,
      checkout_id: outMove.source_doc_id,
      client_id: f.clientBId,
      client_name: 'Beta LLC',
      contact_name_id: f.contactBId,
      contact_name: 'Bob Beta',
      due_at: ledgerOverdueDueAt,
      unit_cost: 75000,
    });
    expect(overdue[0].overdue_days).toBeGreaterThanOrEqual(2);
  });
});
