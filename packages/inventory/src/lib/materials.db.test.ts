/**
 * Canonical materials service + negative-stock guard (F014/F015/F048, T003/T004/T005).
 * Real server DB; rolled-back transactions except the concurrency case, which must
 * commit to exercise the FOR UPDATE race and cleans up its own fixtures.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { Knex } from 'knex';
import type { CatalogPrincipal } from '@alga-psa/authorization/catalogQuery';
import { setTimeout as delay } from 'node:timers/promises';
import { recordStockMovement } from './movements';
import { recordStockConsumption, InsufficientStockError } from './consume';
import { addMaterial, deleteMaterial, isProjectMaterialEligible, listMaterials, MaterialValidationError, queryCatalogPickerItems, type MaterialRow } from './materials';
import { queryProductAvailability } from './availability';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let TENANT: string;
let LOCATION: string;
let CLIENT: string;
let TICKET: string;
let catalogUser: CatalogPrincipal;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 6 } });
  TENANT = await createInventoryTestTenant(knex);
  LOCATION = (await knex('stock_locations').where({ tenant: TENANT, is_default: true }).first()).location_id;
  CLIENT = (await knex('clients').where({ tenant: TENANT }).first()).client_id;
  TICKET = (await knex('tickets').where({ tenant: TENANT }).whereNotNull('client_id').first()).ticket_id;
  const { user_id } = await knex('users').where({ tenant: TENANT }).first('user_id');
  catalogUser = { user_id, user_type: 'internal' };
  const role_id = randomUUID();
  await knex('roles').insert({ tenant: TENANT, role_id, role_name: 'Material catalog reader', msp: true, client: false });
  await knex('user_roles').insert({ tenant: TENANT, user_id, role_id });
  for (const resource of ['service', 'inventory']) {
    const permission_id = randomUUID();
    await knex('permissions').insert({ tenant: TENANT, permission_id, resource, action: 'read', msp: true, client: false });
    await knex('role_permissions').insert({ tenant: TENANT, role_id, permission_id });
  }

});

afterAll(async () => { await knex?.destroy(); });

async function inTx(fn: (trx: Knex.Transaction) => Promise<void>) {
  const trx = await knex.transaction();
  try { await fn(trx); } finally { await trx.rollback(); }
}

/** New tracked non-serialized product with `qty` on hand at the default location. */
async function makeTrackedProduct(trx: Knex.Transaction, label: string, qty: number, extras: Record<string, unknown> = {}): Promise<string> {
  const typeRow = await trx('service_catalog').where({ tenant: TENANT }).whereNotNull('custom_service_type_id').first('custom_service_type_id');
  const [svc] = await trx('service_catalog')
    .insert({ tenant: TENANT, service_name: `ZZ Test ${label}`, sku: label, item_kind: 'product', billing_method: 'per_unit', default_rate: 1000, is_active: true, custom_service_type_id: typeRow.custom_service_type_id })
    .returning('service_id');
  await trx('product_inventory_settings')
    .insert({ tenant: TENANT, service_id: svc.service_id, track_stock: true, is_serialized: false, cost_currency: 'USD', default_location_id: LOCATION, average_cost: 500, ...extras });
  if (qty > 0) {
    await recordStockMovement(trx, TENANT, { movement_type: 'receipt', service_id: svc.service_id, quantity: qty, to_location_id: LOCATION });
  }
  return svc.service_id;
}

async function onHand(trx: Knex.Transaction, serviceId: string): Promise<number> {
  const r = await trx('stock_levels').where({ tenant: TENANT, service_id: serviceId, location_id: LOCATION }).first();
  return r ? Number(r.quantity_on_hand) : 0;
}

describe('project product invoice eligibility', () => {
  const material = (billing_destination: Parameters<typeof isProjectMaterialEligible>[0]['billing_destination'], billing_schedule_entry_id: string | null = null) => ({
    billing_destination,
    billing_schedule_entry_id,
  });

  it('routes each destination only to its explicit invoice path', () => {
    expect(isProjectMaterialEligible(material('next_project_invoice'), { mode: 'project_invoice' })).toBe(true);
    expect(isProjectMaterialEligible(material('separate'), { mode: 'project_invoice' })).toBe(false);
    expect(isProjectMaterialEligible(material('separate'), { mode: 'separate_invoice' })).toBe(true);
    expect(isProjectMaterialEligible(material('on_hold'), { mode: 'project_invoice' })).toBe(false);
    expect(isProjectMaterialEligible(material('on_hold'), { mode: 'separate_invoice' })).toBe(false);
  });

  it('requires the assigned schedule entry to be selected', () => {
    const scheduled = material('schedule_entry', 'entry-a');
    expect(isProjectMaterialEligible(scheduled, {
      mode: 'project_invoice',
      selectedScheduleEntryIds: new Set(['entry-b']),
    })).toBe(false);
    expect(isProjectMaterialEligible(scheduled, {
      mode: 'project_invoice',
      selectedScheduleEntryIds: new Set(['entry-a']),
    })).toBe(true);
  });

  it('makes completion-routed products eligible only after project closure', () => {
    const completion = material('project_completion');
    expect(isProjectMaterialEligible(completion, { mode: 'project_invoice', projectClosed: false })).toBe(false);
    expect(isProjectMaterialEligible(completion, { mode: 'project_invoice', projectClosed: true })).toBe(true);
  });
});

describe('F014/F015 negative-stock guard (T003)', () => {
  it('blocks insufficient consumption naming the available quantity; exact-to-zero succeeds', async () => {
    await inTx(async (trx) => {
      const svc = await makeTrackedProduct(trx, `vitest-t003-${randomUUID().slice(0, 8)}`, 2);

      await expect(
        recordStockConsumption(trx, TENANT, { service_id: svc, quantity: 3, source_doc_type: 'ticket_material', source_doc_id: randomUUID() }),
      ).rejects.toSatisfy((e: unknown) => e instanceof InsufficientStockError && (e as InsufficientStockError).available === 2 && /2 available, 3 requested/.test((e as Error).message));
      expect(await onHand(trx, svc)).toBe(2); // nothing written

      const r = await recordStockConsumption(trx, TENANT, { service_id: svc, quantity: 2, source_doc_type: 'ticket_material', source_doc_id: randomUUID() });
      expect(r.consumed).toBe(true);
      expect(await onHand(trx, svc)).toBe(0);
    });
  });

  it('adjustment path is unguarded (F015) — corrections can move levels freely', async () => {
    await inTx(async (trx) => {
      const svc = await makeTrackedProduct(trx, `vitest-t003b-${randomUUID().slice(0, 8)}`, 0);
      await recordStockMovement(trx, TENANT, { movement_type: 'adjust', service_id: svc, quantity: 5, from_location_id: LOCATION });
      expect(await onHand(trx, svc)).toBe(-5);
    });
  });

  it('throws when a tracked product has no resolvable stock location', async () => {
    await inTx(async (trx) => {
      const typeRow = await trx('service_catalog').where({ tenant: TENANT }).whereNotNull('custom_service_type_id').first('custom_service_type_id');
      const [svcRow] = await trx('service_catalog')
        .insert({ tenant: TENANT, service_name: `ZZ Test noloc-${randomUUID().slice(0, 8)}`, sku: `noloc-${randomUUID().slice(0, 8)}`, item_kind: 'product', billing_method: 'per_unit', default_rate: 1000, is_active: true, custom_service_type_id: typeRow.custom_service_type_id })
        .returning('service_id');
      await trx('stock_locations').where({ tenant: TENANT }).update({ is_default: false });
      await trx('product_inventory_settings')
        .insert({ tenant: TENANT, service_id: svcRow.service_id, track_stock: true, is_serialized: false, cost_currency: 'USD', default_location_id: null });
      await expect(
        recordStockConsumption(trx, TENANT, { service_id: svcRow.service_id, quantity: 1, source_doc_type: 'ticket_material', source_doc_id: randomUUID() }),
      ).rejects.toThrow(/No stock location is configured/);
    });
  });
});

// Only ticket rows carry quantity_locked; project rows never do.
async function listTicketMaterials(trx: Knex.Transaction) {
  return (await listMaterials(trx, TENANT, 'ticket', TICKET)) as Array<MaterialRow & { quantity_locked?: boolean }>;
}

describe('F048 canonical materials service (T005)', () => {
  it('marks serialized ticket materials as quantity-locked for the edit UI', async () => {
    await inTx(async (trx) => {
      const serialized = await makeTrackedProduct(trx, `vitest-lock-${randomUUID().slice(0, 8)}`, 0, { is_serialized: true });
      const ordinary = await makeTrackedProduct(trx, `vitest-unlocked-${randomUUID().slice(0, 8)}`, 0);
      const formerlySerialized = await makeTrackedProduct(trx, `vitest-linked-${randomUUID().slice(0, 8)}`, 0);
      const rows = await trx('ticket_materials').insert([
        {
          tenant: TENANT, ticket_id: TICKET, client_id: CLIENT, service_id: serialized,
          quantity: 1, rate: 100, currency_code: 'USD', is_billed: false,
        },
        {
          tenant: TENANT, ticket_id: TICKET, client_id: CLIENT, service_id: ordinary,
          quantity: 2, rate: 100, currency_code: 'USD', is_billed: false,
        },
        {
          tenant: TENANT, ticket_id: TICKET, client_id: CLIENT, service_id: formerlySerialized,
          quantity: 1, rate: 100, currency_code: 'USD', is_billed: false,
        },
      ]).returning(['ticket_material_id', 'service_id']);
      const linkedMaterial = rows.find((row) => row.service_id === formerlySerialized);
      if (!linkedMaterial) throw new Error('Expected the formerly serialized ticket material');
      const [unit] = await trx('stock_units').insert({
        tenant: TENANT, service_id: formerlySerialized, serial_number: `vitest-${randomUUID()}`, status: 'delivered',
      }).returning('unit_id');
      await trx('stock_movements').insert({
        tenant: TENANT, movement_type: 'consume', service_id: formerlySerialized, quantity: 1,
        unit_id: unit.unit_id, source_doc_type: 'ticket_material', source_doc_id: linkedMaterial.ticket_material_id,
      });

      const materials = await listMaterials(trx, TENANT, 'ticket', TICKET);
      expect(materials.find((row) => row.service_id === serialized)).toMatchObject({ quantity_locked: true });
      expect(materials.find((row) => row.service_id === ordinary)).toMatchObject({ quantity_locked: false });
      expect(materials.find((row) => row.service_id === formerlySerialized)).toMatchObject({ quantity_locked: true });
    });
  });

  it('marks a non-serialized ticket material linked to a stock unit as quantity-locked', async () => {
    await inTx(async (trx) => {
      const product = await makeTrackedProduct(trx, `vitest-unitlink-${randomUUID().slice(0, 8)}`, 0);
      const [material] = await trx('ticket_materials').insert({
        tenant: TENANT, ticket_id: TICKET, client_id: CLIENT, service_id: product,
        quantity: 1, rate: 100, currency_code: 'USD', is_billed: false,
      }).returning('ticket_material_id');
      const [unit] = await trx('stock_units').insert({
        tenant: TENANT, service_id: product, serial_number: `SN-LINK-${randomUUID().slice(0, 8)}`,
        status: 'delivered', client_id: CLIENT, location_id: null,
      }).returning('unit_id');
      await recordStockMovement(trx, TENANT, {
        movement_type: 'consume', service_id: product, quantity: 1, unit_id: unit.unit_id,
        from_location_id: LOCATION, source_doc_type: 'ticket_material', source_doc_id: material.ticket_material_id,
      });

      const materials = await listTicketMaterials(trx);
      const linked = materials.find((row) => 'ticket_material_id' in row && row.ticket_material_id === material.ticket_material_id);
      expect(linked?.quantity_locked).toBe(true);
    });
  });

  it('addMaterial writes the row, consumes stock, derives client from the ticket; deleteMaterial reverses', async () => {
    await inTx(async (trx) => {
      const svc = await makeTrackedProduct(trx, `vitest-t005-${randomUUID().slice(0, 8)}`, 3);

      const row: any = await addMaterial(trx as unknown as Knex, TENANT, {
        parent_type: 'ticket', parent_id: TICKET, service_id: svc,
        quantity: 2, rate: 12345, currency_code: 'USD',
      }, null);

      expect(row.ticket_material_id).toBeTruthy();
      expect(row.client_id).toBeTruthy(); // derived from the ticket, not passed
      expect(row.is_billed).toBe(false);
      expect(await onHand(trx, svc)).toBe(1);
      const mv = await trx('stock_movements').where({ tenant: TENANT, source_doc_type: 'ticket_material', source_doc_id: row.ticket_material_id, movement_type: 'consume' }).first();
      expect(mv).toBeTruthy();
      expect(Number(mv.quantity)).toBe(2);

      const deleted = await deleteMaterial(trx as unknown as Knex, TENANT, 'ticket', row.ticket_material_id, null);
      expect(deleted).toBe(true);
      expect(await onHand(trx, svc)).toBe(3);
    });
  });

  it('validates: bad quantity, non-product service, serialized without a unit, billed delete refused', async () => {
    await inTx(async (trx) => {
      const svc = await makeTrackedProduct(trx, `vitest-t005b-${randomUUID().slice(0, 8)}`, 1);

      await expect(
        addMaterial(trx as unknown as Knex, TENANT, { parent_type: 'ticket', parent_id: TICKET, service_id: svc, quantity: 0, rate: 100 }, null),
      ).rejects.toSatisfy((e: unknown) => e instanceof MaterialValidationError && (e as MaterialValidationError).path === 'quantity');

      const nonProduct = (await trx('service_catalog').where({ tenant: TENANT, item_kind: 'service' }).first()).service_id;
      await expect(
        addMaterial(trx as unknown as Knex, TENANT, { parent_type: 'ticket', parent_id: TICKET, service_id: nonProduct, quantity: 1, rate: 100 }, null),
      ).rejects.toSatisfy((e: unknown) => e instanceof MaterialValidationError && (e as MaterialValidationError).path === 'service_id');

      const serialized = await makeTrackedProduct(trx, `vitest-t005c-${randomUUID().slice(0, 8)}`, 0, { is_serialized: true });
      await expect(
        addMaterial(trx as unknown as Knex, TENANT, { parent_type: 'ticket', parent_id: TICKET, service_id: serialized, quantity: 1, rate: 100 }, null),
      ).rejects.toSatisfy((e: unknown) => e instanceof MaterialValidationError && (e as MaterialValidationError).path === 'unit_id');

      const row: any = await addMaterial(trx as unknown as Knex, TENANT, { parent_type: 'ticket', parent_id: TICKET, service_id: svc, quantity: 1, rate: 100 }, null);
      await trx('ticket_materials').where({ tenant: TENANT, ticket_material_id: row.ticket_material_id }).update({ is_billed: true });
      await expect(
        deleteMaterial(trx as unknown as Knex, TENANT, 'ticket', row.ticket_material_id, null),
      ).rejects.toThrow(/billed material/);
    });
  });
});

describe('catalog picker Label search', () => {
  it('matches a product by its Label (product_category) and returns the field', async () => {
    await inTx(async (trx) => {
      const label = `GRP2614-${randomUUID().slice(0, 8)}`;
      const typeRow = await trx('service_catalog').where({ tenant: TENANT }).whereNotNull('custom_service_type_id').first('custom_service_type_id');
      const [svc] = await trx('service_catalog')
        .insert({
          tenant: TENANT,
          service_name: `ZZ Label ${randomUUID().slice(0, 8)}`,
          sku: `zz-label-${randomUUID().slice(0, 8)}`,
          product_category: `Grandstream ${label}`,
          item_kind: 'product',
          billing_method: 'per_unit',
          default_rate: 1000,
          is_active: true,
          custom_service_type_id: typeRow.custom_service_type_id,
        })
        .returning('service_id');

      const result = await queryCatalogPickerItems(trx, TENANT, catalogUser, {
        search: label,
        item_kinds: ['product'],
        is_active: true,
      });

      const found = result.items.find((item) => item.service_id === svc.service_id);
      expect(found).toBeTruthy();
      expect(found?.product_category).toBe(`Grandstream ${label}`);
    });
  });

  it('ranks an exact SKU match ahead of earlier-named products that only contain the term', async () => {
    await inTx(async (trx) => {
      const sku = `SCAN-${randomUUID().slice(0, 8)}`;
      const typeRow = await trx('service_catalog').where({ tenant: TENANT }).whereNotNull('custom_service_type_id').first('custom_service_type_id');
      const base = {
        tenant: TENANT,
        item_kind: 'product',
        billing_method: 'per_unit',
        default_rate: 1000,
        is_active: true,
        custom_service_type_id: typeRow.custom_service_type_id,
      };
      await trx('service_catalog').insert({ ...base, service_name: `00 Mentions ${sku}`, sku: `${sku}-KIT` });
      const [exact] = await trx('service_catalog')
        .insert({ ...base, service_name: `ZZ Scanned product`, sku })
        .returning('service_id');

      const result = await queryCatalogPickerItems(trx, TENANT, catalogUser, { search: sku.toLowerCase(), item_kinds: ['product'] });

      expect(result.items).toHaveLength(2);
      expect(result.items[0].service_id).toBe(exact.service_id);
    });
  });
});

describe('F005 availability (T002)', () => {
  it('reports on-hand, available (minus reservations), reorder point, and per-location rows', async () => {
    await inTx(async (trx) => {
      const svc = await makeTrackedProduct(trx, `vitest-t002-${randomUUID().slice(0, 8)}`, 5, { reorder_point: 2 });
      await trx('stock_levels').where({ tenant: TENANT, service_id: svc, location_id: LOCATION }).update({ reserved_quantity: 1 });

      const [a] = await queryProductAvailability(trx, TENANT, [svc]);
      expect(a.track_stock).toBe(true);
      expect(a.on_hand_total).toBe(5);
      expect(a.available_total).toBe(4);
      expect(a.reorder_point).toBe(2);
      expect(a.locations).toHaveLength(1);
      expect(a.locations[0].location_id).toBe(LOCATION);

      const untrackedService = (await trx('service_catalog').where({ tenant: TENANT, item_kind: 'service' }).first()).service_id;
      const [b] = await queryProductAvailability(trx, TENANT, [untrackedService]);
      expect(b.track_stock).toBe(false);
      expect(b.locations).toHaveLength(0);
    });
  });
});

describe('F014 concurrency (T004) — committed race on a persistent fixture', () => {
  // stock_movements is an append-only ledger (no DELETE), so this test uses a single
  // idempotent get-or-create fixture (inactive product, hidden from pickers) instead of
  // disposable rows, and resets its level via `adjust` movements each run.
  const FIXTURE_SKU = 'ZZ-vitest-t004-race-fixture';

  it('two parallel consumptions of the last unit: exactly one wins, on-hand ends at zero', async () => {
    const serviceId = await knex.transaction(async (trx) => {
      const existing = await trx('service_catalog').where({ tenant: TENANT, sku: FIXTURE_SKU }).first('service_id');
      const id = existing?.service_id ?? (await makeTrackedProduct(trx, FIXTURE_SKU, 0));
      await trx('service_catalog').where({ tenant: TENANT, service_id: id }).update({ is_active: false });
      await trx('product_inventory_settings')
        .insert({ tenant: TENANT, service_id: id, track_stock: true, is_serialized: false, cost_currency: 'USD', default_location_id: LOCATION, average_cost: 500 })
        .onConflict(['tenant', 'service_id']).merge({ track_stock: true, is_serialized: false, default_location_id: LOCATION });
      return id;
    });

    const readOnHand = async () => {
      const r = await knex('stock_levels').where({ tenant: TENANT, service_id: serviceId, location_id: LOCATION }).first();
      return r ? Number(r.quantity_on_hand) : 0;
    };
    const adjustTo = async (target: number) => {
      const current = await readOnHand();
      if (current === target) return;
      await knex.transaction(async (trx) => {
        const delta = target - current;
        await recordStockMovement(trx, TENANT, {
          movement_type: 'adjust', service_id: serviceId, quantity: Math.abs(delta),
          ...(delta > 0 ? { to_location_id: LOCATION } : { from_location_id: LOCATION }),
          reason: 'vitest T004 fixture reset',
        });
      });
    };

    try {
      await adjustTo(1);
      const before = await knex('stock_movements')
        .where({ tenant: TENANT, service_id: serviceId, movement_type: 'consume' })
        .count<{ c: string }>('* as c').first();

      const consumeOnce = () =>
        knex.transaction(async (trx) => {
          await recordStockConsumption(trx, TENANT, { service_id: serviceId, quantity: 1, source_doc_type: 'ticket_material', source_doc_id: randomUUID() });
        });

      const results = await Promise.allSettled([consumeOnce(), consumeOnce()]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason?.name).toBe('InsufficientStockError');

      expect(await readOnHand()).toBe(0);
      const after = await knex('stock_movements')
        .where({ tenant: TENANT, service_id: serviceId, movement_type: 'consume' })
        .count<{ c: string }>('* as c').first();
      expect(Number(after?.c) - Number(before?.c)).toBe(1);
    } finally {
      await adjustTo(0);
    }
  });
});

describe('parent client attribution', () => {
  it.each(['ticket', 'project'] as const)('T002 rejects a conflicting client for %s and attributes materials and stock to the parent', async (kind) => {
    await inTx(async (trx) => {
      const foreignClient = randomUUID();
      await trx('clients').insert({ tenant: TENANT, client_id: foreignClient, client_name: 'Unrelated billing client' });
      const parentId = kind === 'ticket' ? TICKET : randomUUID();
      if (kind === 'project') {
        const { status_id } = await trx('statuses').where({ tenant: TENANT }).first();
        await trx('projects').insert({
          tenant: TENANT, project_id: parentId, project_name: 'Attribution project',
          client_id: CLIENT, status: status_id, wbs_code: 'MATERIAL', project_number: 'MATERIAL',
        });
      }
      const serviceId = await makeTrackedProduct(trx, randomUUID(), 3);
      const input = {
        parent_type: kind, parent_id: parentId, service_id: serviceId, quantity: 1, rate: 100, currency_code: 'USD',
      };
      const materials = trx(`${kind}_materials`).where({ tenant: TENANT, service_id: serviceId, is_billed: false });
      await expect(addMaterial(trx, TENANT, { ...input, client_id: foreignClient }, null))
        .rejects.toMatchObject({ path: 'client_id' });
      expect(await materials.clone()).toEqual([]);
      expect(await onHand(trx, serviceId)).toBe(3);
      const created = await addMaterial(trx, TENANT, input, null);
      expect(await materials.clone().where({ client_id: foreignClient })).toEqual([]);
      expect(await materials.clone().where({ client_id: CLIENT })).toHaveLength(1);
      expect(await trx('stock_movements').where({ tenant: TENANT, service_id: serviceId, movement_type: 'consume' }).first())
        .toMatchObject({ source_doc_type: `${kind}_material`, source_doc_id: 'ticket_material_id' in created ? created.ticket_material_id : created.project_material_id });
    });
  });

  it('T003 waits for a concurrent ticket client change and uses the newly committed client', async () => {
    const otherClientId = randomUUID();
    const ticket = knex('tickets').where({ tenant: TENANT, ticket_id: TICKET });
    await knex('clients').insert({ tenant: TENANT, client_id: otherClientId, client_name: 'New billing client' });
    const product = await knex.transaction(async (trx) => {
      const serviceId = await makeTrackedProduct(trx, randomUUID(), 0);
      await trx('stock_levels').insert({ tenant: TENANT, service_id: serviceId, location_id: LOCATION, quantity_on_hand: 1 });
      return serviceId;
    });
    const mover = await knex.transaction();
    const writer = await knex.transaction();
    let adding: Promise<MaterialRow> | undefined;
    try {
      await mover('tickets').where({ tenant: TENANT, ticket_id: TICKET }).update({ client_id: otherClientId });
      const { rows: [{ pid }] } = await writer.raw('select pg_backend_pid() as pid');
      adding = addMaterial(writer, TENANT, {
        parent_type: 'ticket', parent_id: TICKET, service_id: product, quantity: 1, rate: 100, currency_code: 'USD',
      }, null);
      // Keep a failure handled until after synchronization, including if a regression completes early.
      void adding.catch(() => undefined);
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
        const { rows: [row] } = await knex.raw('select cardinality(pg_blocking_pids(?)) > 0 as blocked', [pid]);
        blocked = row.blocked;
        if (!blocked) await delay(10);
      }
      expect(blocked).toBe(true);
      await mover.commit();
      const created = await adding;
      expect(created).toHaveProperty('client_id', otherClientId);
      expect(await writer('stock_movements').where({ tenant: TENANT, service_id: product, movement_type: 'consume' }).first())
        .toHaveProperty('source_doc_id', 'ticket_material_id' in created ? created.ticket_material_id : null);
    } finally {
      if (!mover.isCompleted()) await mover.rollback();
      await adding?.catch(() => undefined);
      await writer.rollback();
      await ticket.update({ client_id: CLIENT });
      await knex('clients').where({ tenant: TENANT, client_id: otherClientId }).delete();
      for (const table of ['stock_levels', 'product_inventory_settings', 'service_catalog']) {
        await knex(table).where({ tenant: TENANT, service_id: product }).delete();
      }
    }
  });
});
