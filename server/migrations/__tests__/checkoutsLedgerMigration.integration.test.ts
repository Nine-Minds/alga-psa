import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(__dirname, '../20261206120000_create_checkouts_ledger.cjs'));
const validateMigration = require(path.resolve(__dirname, '../20261206120100_validate_assets_holder_kind_check.cjs'));

describe('checkouts ledger migration (T001)', () => {
  let db: Knex;
  const tenant = randomUUID();
  const clientId = randomUUID();
  const loanClientId = randomUUID();
  const tenant2 = randomUUID();
  const borrower2 = randomUUID();
  const service2 = randomUUID();
  const unit2 = randomUUID();
  const mspClientId = randomUUID();
  const contactId = randomUUID();
  const contactId2 = randomUUID();
  const actorA = randomUUID();
  const actorB = randomUUID();
  const serviceId = randomUUID();
  const locationId = randomUUID();
  const assetOpen = randomUUID();
  const assetClosed = randomUUID();
  const assetLoaned = randomUUID();
  const assetDup = randomUUID();
  const assetLoanedAndAssigned = randomUUID();
  const openAssignment = randomUUID();
  const closedAssignment = randomUUID();
  const dupOld = randomUUID();
  const dupNew = randomUUID();
  const unitWithAsset = randomUUID();
  const unitNoAsset = randomUUID();
  const unitCollides = randomUUID();
  const unitNoClient = randomUUID();
  const unitInStock = randomUUID();
  const t = (iso: string) => new Date(iso);

  const counts = async () => {
    const [c, h] = await Promise.all([
      db('checkouts').where({ tenant }).count<{ count: string }[]>('* as count'),
      db('assets').where({ tenant }).whereNotNull('holder_kind').count<{ count: string }[]>('* as count'),
    ]);
    return { checkouts: Number(c[0].count), holders: Number(h[0].count) };
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ databaseName: 'checkouts_ledger_migration_test', runSeeds: false });
    // The harness has already applied the migration; roll it back so the data below is backfilled by `up`.
    await migration.down(db);

    await db('tenants').insert({ tenant, client_name: 'Checkouts Test MSP', email: `msp-${tenant}@example.com` });
    await db('clients').insert([
      { tenant, client_id: clientId, client_name: 'Owner Client' },
      { tenant, client_id: loanClientId, client_name: 'Loan Client' },
      { tenant, client_id: mspClientId, client_name: 'MSP Own Client' },
    ]);
    await db('tenant_companies').insert({ tenant, client_id: mspClientId, is_default: true });
    await db('contacts').insert([
      { tenant, contact_name_id: contactId, full_name: 'Jane', client_id: clientId },
      { tenant, contact_name_id: contactId2, full_name: 'Joe', client_id: clientId },
    ]);
    const [{ id: serviceTypeId }] = await db('service_types').insert({ tenant, name: `Product ${tenant}` }).returning('id');
    await db('service_catalog').insert({
      tenant, service_id: serviceId, service_name: 'Loaner laptop', billing_method: 'fixed', custom_service_type_id: serviceTypeId,
    });
    await db('stock_locations').insert({ tenant, location_id: locationId, name: 'Warehouse' });

    const asset = (id: string, contact: string | null) => ({
      tenant, asset_id: id, asset_tag: `TAG-${id.slice(0, 8)}`, name: `Asset ${id.slice(0, 4)}`,
      status: 'active', client_id: clientId, contact_name_id: contact,
    });
    await db('assets').insert([
      asset(assetOpen, contactId),
      asset(assetClosed, null),
      asset(assetLoaned, null),
      asset(assetDup, contactId2),
      asset(assetLoanedAndAssigned, contactId),
    ]);

    await db('asset_assignments').insert([
      { tenant, assignment_id: openAssignment, asset_id: assetOpen, contact_name_id: contactId,
        assigned_at: t('2026-03-01T10:00:00Z'), assigned_by_user_id: actorA, source: 'rmm', note: 'open note' },
      { tenant, assignment_id: closedAssignment, asset_id: assetClosed, contact_name_id: contactId,
        assigned_at: t('2026-01-01T09:00:00Z'), assigned_by_user_id: actorA,
        unassigned_at: t('2026-02-01T09:00:00Z'), unassigned_by_user_id: actorB, source: 'manual', note: 'closed note' },
      // Two open rows for one asset: the app-only invariant can be broken in real data.
      { tenant, assignment_id: dupOld, asset_id: assetDup, contact_name_id: contactId,
        assigned_at: t('2026-04-01T00:00:00Z'), assigned_by_user_id: actorA, source: 'manual' },
      { tenant, assignment_id: dupNew, asset_id: assetDup, contact_name_id: contactId2,
        assigned_at: t('2026-05-01T00:00:00Z'), assigned_by_user_id: actorB, source: 'api' },
      { tenant, assignment_id: randomUUID(), asset_id: assetLoanedAndAssigned, contact_name_id: contactId,
        assigned_at: t('2026-06-01T00:00:00Z'), source: 'system' },
    ]);

    // Tenant without a default company: product loan falls back to the borrower.
    await db('tenants').insert({ tenant: tenant2, client_name: 'No Default MSP', email: `msp-${tenant2}@example.com` });
    await db('clients').insert({ tenant: tenant2, client_id: borrower2, client_name: 'Borrower 2' });
    const [{ id: type2 }] = await db('service_types').insert({ tenant: tenant2, name: `Product ${tenant2}` }).returning('id');
    await db('service_catalog').insert({ tenant: tenant2, service_id: service2, service_name: 'Loaner 2', billing_method: 'fixed', custom_service_type_id: type2 });
    await db('stock_units').insert({ tenant: tenant2, unit_id: unit2, service_id: service2, serial_number: 'SN-2', status: 'on_loan', client_id: borrower2 });

    const unit = (id: string, extra: Record<string, unknown>) => ({
      tenant, unit_id: id, service_id: serviceId, serial_number: `SN-${id}`, status: 'on_loan',
      client_id: loanClientId, location_id: locationId, loan_due_at: t('2026-12-31T00:00:00Z'), ...extra,
    });
    await db('stock_units').insert([
      unit(unitWithAsset, { asset_id: assetLoaned }),
      unit(unitNoAsset, {}),
      unit(unitCollides, { asset_id: assetLoanedAndAssigned }),
      unit(unitNoClient, { client_id: null }),
      unit(unitInStock, { status: 'in_stock', client_id: null }),
    ]);
  }, 600_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('creates the ledger, backfills, is idempotent, enforces the index and round-trips down/up', async () => {
    await migration.up(db);

    const rows = await db('checkouts').where({ tenant });
    // 5 assignments + 3 backfillable on-loan units (no-client unit is skipped, in-stock unit ignored).
    expect(rows).toHaveLength(8);

    const byId = (id: string) => rows.find((r) => r.checkout_id === id);

    const open = byId(openAssignment);
    expect(open).toMatchObject({
      item_kind: 'asset', item_id: assetOpen, quantity: 1, holder_kind: 'contact', holder_id: contactId,
      client_id: clientId, checked_out_by: actorA, checked_in_at: null, checked_in_by: null,
      source: 'rmm', checkout_note: 'open note', state: 'open', acceptance_state: 'not_required',
    });
    expect(open.checked_out_at.toISOString()).toBe('2026-03-01T10:00:00.000Z');

    const closed = byId(closedAssignment);
    expect(closed).toMatchObject({
      item_id: assetClosed, holder_kind: 'contact', holder_id: contactId, checked_out_by: actorA,
      checked_in_by: actorB, source: 'manual', checkout_note: 'closed note', state: 'closed',
    });
    expect(closed.checked_out_at.toISOString()).toBe('2026-01-01T09:00:00.000Z');
    expect(closed.checked_in_at.toISOString()).toBe('2026-02-01T09:00:00.000Z');

    // Rule 1: the older of two open rows is closed at the newer row's assigned_at.
    expect(byId(dupNew)).toMatchObject({ state: 'open', checked_in_at: null, holder_id: contactId2 });
    expect(byId(dupOld)).toMatchObject({ state: 'closed', checked_in_by: actorB });
    expect(byId(dupOld)!.checked_in_at.toISOString()).toBe('2026-05-01T00:00:00.000Z');

    // Stock units.
    const loanRows = rows.filter((r) => r.holder_kind === 'client');
    expect(loanRows).toHaveLength(3);
    expect(loanRows.find((r) => r.item_id === assetLoaned)).toBeDefined();
    const withAsset = loanRows.find((r) => r.item_id === assetLoaned);
    expect(withAsset).toMatchObject({
      item_kind: 'asset', quantity: 1, holder_id: loanClientId,
      origin_stock_location_id: locationId, state: 'open', checked_in_at: null,
    });
    expect(withAsset!.client_id).toBe(clientId); // item's owning client (assets.client_id), not the borrower
    expect(withAsset!.expected_checkin_at.toISOString()).toBe('2026-12-31T00:00:00.000Z');
    const noAsset = loanRows.filter((r) => r.item_kind === 'product');
    expect(noAsset).toHaveLength(2);
    expect(noAsset.every((r) => r.item_id === serviceId && r.quantity === 1 && r.holder_id === loanClientId)).toBe(true);
    // Product loans are MSP stock: client_id is the tenant's default company, not the borrower.
    expect(noAsset.every((r) => r.client_id === mspClientId)).toBe(true);
    // Rule 2: the colliding unit kept its row but not the asset slot.
    expect(noAsset.some((r) => String(r.checkout_note).includes(assetLoanedAndAssigned))).toBe(true);

    // Holder columns on assets.
    const holders = await db('assets').where({ tenant }).select('asset_id', 'holder_kind', 'holder_id', 'contact_name_id');
    for (const a of holders) {
      if (a.contact_name_id) expect(a).toMatchObject({ holder_kind: 'contact', holder_id: a.contact_name_id });
      else if (a.asset_id === assetLoaned) expect(a).toMatchObject({ holder_kind: 'client', holder_id: loanClientId });
      else expect(a.holder_kind).toBeNull();
    }

    const fallback = await db('checkouts').where({ tenant: tenant2 });
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({ item_kind: 'product', holder_id: borrower2, client_id: borrower2 });

    const before = await counts();
    expect(before).toEqual({ checkouts: 8, holders: 4 });
    const holderCheck = async () =>
      (await db.raw(
        "SELECT convalidated FROM pg_constraint WHERE conname = 'assets_holder_kind_check' AND conrelid = 'assets'::regclass",
      )).rows;
    expect(await holderCheck()).toEqual([{ convalidated: false }]);
    // The companion migration validates the check; re-running up() must keep it validated.
    await validateMigration.up(db);
    expect(await holderCheck()).toEqual([{ convalidated: true }]);
    await migration.up(db);
    expect(await holderCheck()).toEqual([{ convalidated: true }]);
    await migration.up(db);
    expect(await holderCheck()).toEqual([{ convalidated: true }]);
    expect(await counts()).toEqual(before);

    // The unique index rejects a second open asset checkout but allows requested and closed ones.
    const base = {
      tenant, item_kind: 'asset', item_id: assetOpen, holder_kind: 'user', holder_id: actorA, client_id: clientId,
    };
    await expect(db('checkouts').insert({ ...base })).rejects.toThrow(/idx_checkouts_one_open_asset/);
    await expect(db('checkouts').insert({ ...base, state: 'requested' })).resolves.toBeDefined();
    await expect(db('checkouts').insert({ ...base, state: 'closed', checked_in_at: new Date() })).resolves.toBeDefined();
    await expect(db('checkouts').insert({ ...base, item_id: randomUUID(), holder_kind: 'bogus' })).rejects.toThrow(/holder_kind_check/);

    // down then up restores the schema and the backfill (the two extra rows above go with the table).
    await migration.down(db);
    expect(await db.schema.hasTable('checkouts')).toBe(false);
    expect(await db.schema.hasColumn('assets', 'holder_kind')).toBe(false);
    expect(await db.schema.hasColumn('assets', 'holder_id')).toBe(false);
    await migration.up(db);
    expect(await db('checkouts').where({ tenant })).toHaveLength(8);
    expect((await db('assets').where({ tenant }).whereNotNull('holder_kind')).length).toBe(4);
  });

  it('does not block deleting a client that owns backfilled checkouts (matches main)', async () => {
    // Order-independent: build the ledger here (a no-op if already built) and
    // restore the deleted client at the end.
    await migration.up(db);
    const before = await counts();

    // An earlier draft added the key with no delete rule; a re-run replaces it.
    await db.raw('ALTER TABLE checkouts DROP CONSTRAINT checkouts_client_fk');
    await db.raw(
      'ALTER TABLE checkouts ADD CONSTRAINT checkouts_client_fk FOREIGN KEY (tenant, client_id) REFERENCES clients (tenant, client_id)',
    );
    await migration.up(db);
    const fk = await db.raw(
      "SELECT confdeltype FROM pg_constraint WHERE conname = 'checkouts_client_fk' AND conrelid = 'checkouts'::regclass",
    );
    expect(fk.rows).toEqual([{ confdeltype: 'c' }]);

    // The MSP's own client owns the product-loan checkouts. Once it stops being the
    // default company, main's deleteClient lets it go; the ledger must not refuse.
    expect(await db('checkouts').where({ tenant, client_id: mspClientId })).not.toHaveLength(0);
    await db('tenant_companies').where({ tenant, client_id: mspClientId }).delete();
    await db('clients').where({ tenant, client_id: mspClientId }).delete();
    expect(await db('checkouts').where({ tenant, client_id: mspClientId })).toHaveLength(0);

    await db('clients').insert({ tenant, client_id: mspClientId, client_name: 'MSP Own Client' });
    await db('tenant_companies').insert({ tenant, client_id: mspClientId, is_default: true });
    await migration.up(db);
    expect(await counts()).toEqual(before);
  });
});
