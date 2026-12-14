// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
// Real-Postgres bootstrap local to this package (importing billing's would create a project cycle).
import { createTestDbConnection, wireLocalTestDbEnv } from './_dbTestUtils';

// T002: ticket materials can be added and edited as billable, non_billable or contract_covered
// through the canonical core (addMaterial) and its edit twin (updateTicketMaterial). Real Postgres;
// auth, permissions and createTenantKnex are the only mocks.

const mocks = vi.hoisted(() => ({ tenantKnex: vi.fn(), tenant: { value: '' }, userId: { value: '' } }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => action(
      { user_id: mocks.userId.value, user_type: 'internal' }, { tenant: mocks.tenant.value }, ...args,
    ),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(async () => undefined),
  TicketRecordAccessDeniedError: class extends Error {},
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: mocks.tenantKnex,
}));

const actions = await import('./materialCatalogActions');
const { addMaterial, listMaterials, MaterialValidationError } = await import('@alga-psa/inventory/lib');

let db: Knex;
const tenant = uuidv4();
const clientId = uuidv4();
const otherClientId = uuidv4();
const userId = uuidv4();
let ticketId: string;
let locationId: string;
let trackedProduct: string;
let serializedProduct: string;
const contracts = {} as Record<'active' | 'inactiveContract' | 'inactiveAssignment' | 'foreign' | 'unassigned', string>;

async function makeContract(name: string, opts: { status?: string; client?: string | null; assignmentActive?: boolean }) {
  const id = uuidv4();
  await db('contracts').insert({ tenant, contract_id: id, contract_name: name, status: opts.status ?? 'active' });
  if (opts.client !== null) {
    await db('client_contracts').insert({
      tenant, client_contract_id: uuidv4(), client_id: opts.client ?? clientId, contract_id: id,
      start_date: '2020-01-01', is_active: opts.assignmentActive ?? true,
    });
  }
  return id;
}

async function makeProduct(serialized: boolean, cost: number) {
  let typeRow = await db('service_types').where({ tenant }).first('id');
  if (!typeRow) {
    typeRow = { id: uuidv4() };
    await db('service_types').insert({ tenant, id: typeRow.id, name: 'S4 product type' });
  }
  const [svc] = await db('service_catalog').insert({
    tenant, service_name: `S4 product ${uuidv4().slice(0, 8)}`, sku: `s4-${uuidv4().slice(0, 8)}`, item_kind: 'product',
    billing_method: 'per_unit', default_rate: 1000, is_active: true,
    custom_service_type_id: typeRow.id,
  }).returning('service_id');
  await db('product_inventory_settings').insert({
    tenant, service_id: svc.service_id, track_stock: true, is_serialized: serialized, cost_currency: 'USD',
    default_location_id: locationId, average_cost: cost,
  });
  return svc.service_id as string;
}

async function makeUnit(product: string, cost: number) {
  const [unit] = await db('stock_units').insert({
    tenant, service_id: product, serial_number: `S4-${uuidv4().slice(0, 8)}`, status: 'in_stock',
    location_id: locationId, unit_cost: cost, cost_currency: 'USD',
  }).returning('unit_id');
  return unit.unit_id as string;
}

const onHand = async (service: string) => Number(
  (await db('stock_levels').where({ tenant, service_id: service, location_id: locationId }).first())?.quantity_on_hand ?? 0,
);
const materialCount = async () => Number((await db('ticket_materials').where({ tenant }).count('* as n').first())?.n);
const movementCount = async () => Number((await db('stock_movements').where({ tenant }).count('* as n').first())?.n);

const base = () => ({
  parent_type: 'ticket' as const, parent_id: ticketId, client_id: clientId,
  service_id: trackedProduct, quantity: 1, rate: 1500, currency_code: 'USD',
});
const add = async (extra: Record<string, unknown> = {}) =>
  (await addMaterial(db, tenant, { ...base(), ...extra } as never, userId)) as unknown as { ticket_material_id: string };
const persisted = (id: string) => db('ticket_materials').where({ tenant, ticket_material_id: id }).first();

async function rejection(promise: Promise<unknown>, path: string) {
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(MaterialValidationError);
  expect((error as InstanceType<typeof MaterialValidationError>).path).toBe(path);
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  mocks.tenantKnex.mockImplementation(async () => ({ knex: db, tenant }));
  mocks.tenant.value = tenant;
  mocks.userId.value = userId;

  await db('tenants').insert({ tenant, client_name: 'S4 tenant', email: `s4-${tenant.slice(0, 8)}@example.com` });
  await db('users').insert({
    tenant, user_id: userId, username: `s4-${userId.slice(0, 8)}`, email: `s4-${userId.slice(0, 8)}@example.com`,
    hashed_password: 'x', user_type: 'internal',
  });
  await db('clients').insert([
    { tenant, client_id: clientId, client_name: 'S4 client' },
    { tenant, client_id: otherClientId, client_name: 'S4 other client' },
  ]);
  const board = await db('boards').where({ tenant }).first();
  const boardId = board?.board_id ?? uuidv4();
  if (!board) await db('boards').insert({ tenant, board_id: boardId, board_name: 'S4 board' });
  const statusId = uuidv4();
  await db('statuses').insert({ tenant, status_id: statusId, name: 'Open', status_type: 'ticket', order_number: 1, created_by: userId, board_id: boardId });
  ticketId = uuidv4();
  await db('tickets').insert({
    tenant, ticket_id: ticketId, ticket_number: `S4-${ticketId.slice(0, 6)}`, title: 'S4 ticket',
    client_id: clientId, board_id: boardId, status_id: statusId, entered_by: userId,
  });

  locationId = uuidv4();
  await db('stock_locations').insert({
    tenant, location_id: locationId, name: 'S4 warehouse', location_type: 'warehouse', is_default: true, is_active: true,
  });
  trackedProduct = await makeProduct(false, 700);
  await db('stock_levels').insert({ tenant, service_id: trackedProduct, location_id: locationId, quantity_on_hand: 50 });
  serializedProduct = await makeProduct(true, 900);

  contracts.active = await makeContract('Alpha contract', {});
  contracts.inactiveContract = await makeContract('Dormant contract', { status: 'terminated' });
  contracts.inactiveAssignment = await makeContract('Unassigned-now contract', { assignmentActive: false });
  contracts.foreign = await makeContract('Other client contract', { client: otherClientId });
  contracts.unassigned = await makeContract('Never assigned contract', { client: null });
}, 300_000);

afterAll(async () => {
  if (db) {
    for (const table of ['stock_movements', 'ticket_materials', 'stock_units', 'stock_levels', 'client_contracts', 'contracts', 'service_catalog', 'service_types']) {
      await db(table).where({ tenant }).del().catch(() => undefined);
    }
    await db.destroy().catch(() => undefined);
  }
});

describe('addMaterial billing modes', () => {
  it('billable with a custom rate (default mode)', async () => {
    const row = await add({ rate: 2750 });
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'billable', rate: '2750', contract_id: null });
  });

  it('billable with an explicit $0 stays billable', async () => {
    const row = await add({ billing_mode: 'billable', rate: 0 });
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'billable', rate: '0', contract_id: null });
  });

  it('non_billable stores rate 0', async () => {
    const row = await add({ billing_mode: 'non_billable', rate: 0 });
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'non_billable', rate: '0', contract_id: null });
  });

  it('contract_covered without a contract', async () => {
    const row = await add({ billing_mode: 'contract_covered', rate: 0 });
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'contract_covered', rate: '0', contract_id: null });
  });

  it('contract_covered with an active assigned contract, listed with its contract_name', async () => {
    const row = await add({ billing_mode: 'contract_covered', rate: 0, contract_id: contracts.active });
    expect(await persisted(row.ticket_material_id))
      .toMatchObject({ billing_mode: 'contract_covered', rate: '0', contract_id: contracts.active });
    const listed = await listMaterials(db, tenant, 'ticket', ticketId);
    const found = listed.find((m) => (m as { ticket_material_id: string }).ticket_material_id === row.ticket_material_id);
    expect(found).toMatchObject({ billing_mode: 'contract_covered', contract_name: 'Alpha contract' });
    expect(listed.filter((m) => m.contract_name == null).length).toBeGreaterThan(0);
  });
});

describe('stock consumption is independent of billing mode', () => {
  it.each(['non_billable', 'contract_covered'] as const)('consumes stock with unit cogs for %s', async (mode) => {
    const before = await onHand(trackedProduct);
    const row = await add({ billing_mode: mode, rate: 0, quantity: 2 });
    expect(await onHand(trackedProduct)).toBe(before - 2);
    const movement = await db('stock_movements')
      .where({ tenant, source_doc_type: 'ticket_material', source_doc_id: row.ticket_material_id, movement_type: 'consume' }).first();
    expect(movement).toBeTruthy();
    expect(Number(movement.cogs_cost)).toBe(1400);
  });

  it('delivers a serialized unit on a non_billable material with the unit cogs', async () => {
    const unitId = await makeUnit(serializedProduct, 900);
    const row = await add({ service_id: serializedProduct, billing_mode: 'non_billable', rate: 0, unit_id: unitId });
    expect(await db('stock_units').where({ tenant, unit_id: unitId }).first()).toMatchObject({ status: expect.not.stringMatching(/^in_stock$/) });
    const movement = await db('stock_movements')
      .where({ tenant, source_doc_id: row.ticket_material_id, movement_type: 'consume', unit_id: unitId }).first();
    expect(Number(movement.cogs_cost)).toBe(900);
  });
});

describe('addMaterial rejections touch nothing', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['positive rate with non_billable', { billing_mode: 'non_billable', rate: 100 }, 'rate'],
    ['positive rate with contract_covered', { billing_mode: 'contract_covered', rate: 100 }, 'rate'],
    ['contract_id with billable', { billing_mode: 'billable', contract_id: 'ACTIVE' }, 'contract_id'],
    ['contract_id with the default mode', { contract_id: 'ACTIVE' }, 'contract_id'],
    ['inactive contract', { billing_mode: 'contract_covered', rate: 0, contract_id: 'INACTIVE_CONTRACT' }, 'contract_id'],
    ['inactive client_contracts assignment', { billing_mode: 'contract_covered', rate: 0, contract_id: 'INACTIVE_ASSIGNMENT' }, 'contract_id'],
    ["another client's contract", { billing_mode: 'contract_covered', rate: 0, contract_id: 'FOREIGN' }, 'contract_id'],
    ['unassigned contract', { billing_mode: 'contract_covered', rate: 0, contract_id: 'UNASSIGNED' }, 'contract_id'],
    ['nonexistent contract', { billing_mode: 'contract_covered', rate: 0, contract_id: uuidv4() }, 'contract_id'],
  ];
  const resolve = (extra: Record<string, unknown>) => {
    const map: Record<string, string> = {
      ACTIVE: contracts.active, INACTIVE_CONTRACT: contracts.inactiveContract,
      INACTIVE_ASSIGNMENT: contracts.inactiveAssignment, FOREIGN: contracts.foreign, UNASSIGNED: contracts.unassigned,
    };
    return { ...extra, ...(typeof extra.contract_id === 'string' && map[extra.contract_id] ? { contract_id: map[extra.contract_id] } : {}) };
  };

  it.each(cases)('%s', async (_name, extra, path) => {
    const rows = await materialCount();
    const movements = await movementCount();
    const stock = await onHand(trackedProduct);
    await rejection(add(resolve(extra)), path);
    expect(await materialCount()).toBe(rows);
    expect(await movementCount()).toBe(movements);
    expect(await onHand(trackedProduct)).toBe(stock);
  });

  it('a rejected serialized add leaves the unit in stock', async () => {
    const unitId = await makeUnit(serializedProduct, 900);
    const movements = await movementCount();
    await rejection(add({ service_id: serializedProduct, unit_id: unitId, billing_mode: 'non_billable', rate: 5 }), 'rate');
    expect(await db('stock_units').where({ tenant, unit_id: unitId }).first()).toMatchObject({ status: 'in_stock' });
    expect(await movementCount()).toBe(movements);
  });
});

describe('updateTicketMaterial', () => {
  it('moves a row through every mode, always bumping updated_at', async () => {
    const row = await add({ rate: 2000 });
    const id = row.ticket_material_id;
    let version = (await persisted(id)).updated_at.getTime();
    const bumped = async () => {
      const next = (await persisted(id)).updated_at.getTime();
      expect(next).toBeGreaterThan(version);
      version = next;
    };
    await new Promise((r) => setTimeout(r, 15));

    expect(await actions.updateTicketMaterial(id, { quantity: 1, description: 'x', billing_mode: 'non_billable' })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ billing_mode: 'non_billable', rate: '0', contract_id: null });
    await bumped();
    await new Promise((r) => setTimeout(r, 15));

    expect(await actions.updateTicketMaterial(id, {
      quantity: 1, description: 'x', billing_mode: 'contract_covered', contract_id: contracts.active,
    })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ billing_mode: 'contract_covered', rate: '0', contract_id: contracts.active });
    await bumped();
    await new Promise((r) => setTimeout(r, 15));

    // Rate-only edit on a contract-covered row keeps mode/contract and still bumps updated_at.
    expect(await actions.updateTicketMaterial(id, { quantity: 1, description: 'y', rate: 0 })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ billing_mode: 'contract_covered', contract_id: contracts.active });
    await bumped();
    await new Promise((r) => setTimeout(r, 15));

    expect(await actions.updateTicketMaterial(id, { quantity: 1, description: 'x', billing_mode: 'billable', rate: 3300 })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ billing_mode: 'billable', rate: '3300', contract_id: null });
    await bumped();
  });

  it('a call with only quantity and description keeps rate and mode', async () => {
    const row = await add({ rate: 1234 });
    expect(await actions.updateTicketMaterial(row.ticket_material_id, { quantity: 1, description: 'only text' })).toBeUndefined();
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'billable', rate: '1234', description: 'only text' });
  });

  it('rejects a positive rate with non_billable and a foreign or inactive contract', async () => {
    const row = await add({ rate: 500 });
    const id = row.ticket_material_id;
    const before = await persisted(id);
    for (const input of [
      { billing_mode: 'non_billable' as const, rate: 10 },
      { billing_mode: 'contract_covered' as const, contract_id: contracts.foreign },
      { billing_mode: 'contract_covered' as const, contract_id: contracts.inactiveContract },
      { billing_mode: 'contract_covered' as const, contract_id: contracts.inactiveAssignment },
      { billing_mode: 'billable' as const, contract_id: contracts.active },
    ]) {
      const result = await actions.updateTicketMaterial(id, { quantity: 1, description: 'z', ...input });
      expect(result, JSON.stringify(input)).toMatchObject({ actionError: expect.any(String) });
    }
    expect(await persisted(id)).toMatchObject({ billing_mode: before.billing_mode, rate: before.rate, contract_id: null });
    expect((await persisted(id)).updated_at.getTime()).toBe(before.updated_at.getTime());
  });

  it('keeps a stored contract that stopped being active, but refuses to attach it anew', async () => {
    const lapsing = await makeContract('Lapsing contract', {});
    const replacement = await makeContract('Replacement contract', {});
    // Unassign both contracts afterwards so the picker suite still sees only 'Alpha contract'.
    onTestFinished(() => db('client_contracts').where({ tenant }).whereIn('contract_id', [lapsing, replacement]).update({ is_active: false }));
    const covered = await add({ billing_mode: 'contract_covered', rate: 0, contract_id: lapsing, quantity: 1 });
    const billable = await add({ rate: 900 });
    await db('contracts').where({ tenant, contract_id: lapsing }).update({ status: 'expired' });
    const id = covered.ticket_material_id;

    // The existing edit dialog sends only quantity and description: it must still save.
    expect(await actions.updateTicketMaterial(id, { quantity: 2, description: 'still covered' })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ billing_mode: 'contract_covered', contract_id: lapsing, quantity: 2 });
    // Echoing the unchanged contract back is also fine.
    expect(await actions.updateTicketMaterial(id, { quantity: 2, description: 'echo', contract_id: lapsing })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ contract_id: lapsing, description: 'echo' });

    // Attaching the lapsed contract to another row is refused, and that row is untouched.
    const refused = await actions.updateTicketMaterial(billable.ticket_material_id, {
      quantity: 1, description: 'z', billing_mode: 'contract_covered', contract_id: lapsing,
    });
    expect(refused).toMatchObject({ actionError: expect.stringMatching(/active contract/) });
    expect(await persisted(billable.ticket_material_id)).toMatchObject({ billing_mode: 'billable', rate: '900', contract_id: null });
    // Pairing rules still apply to the kept contract.
    expect(await actions.updateTicketMaterial(id, { quantity: 2, description: 'z', rate: 100 }))
      .toMatchObject({ actionError: expect.any(String) });

    // Moving to an active contract, or clearing it, works.
    expect(await actions.updateTicketMaterial(id, { quantity: 2, description: 'z', contract_id: replacement })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ contract_id: replacement });
    expect(await actions.updateTicketMaterial(id, { quantity: 2, description: 'z', contract_id: null })).toBeUndefined();
    expect(await persisted(id)).toMatchObject({ billing_mode: 'contract_covered', contract_id: null });
    // Once cleared, the lapsed contract cannot come back.
    expect(await actions.updateTicketMaterial(id, { quantity: 2, description: 'z', contract_id: lapsing }))
      .toMatchObject({ actionError: expect.stringMatching(/active contract/) });
  });

  it('rejects an edit of a billed row', async () => {
    const row = await add({ rate: 500 });
    await db('ticket_materials').where({ tenant, ticket_material_id: row.ticket_material_id }).update({ is_billed: true });
    const result = await actions.updateTicketMaterial(row.ticket_material_id, { quantity: 1, description: 'z', billing_mode: 'non_billable' });
    expect(result).toMatchObject({ actionError: expect.stringMatching(/Billed or removed/) });
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'billable' });
  });

  it('keeps quantity locked on a serialized row, even while changing mode', async () => {
    const unitId = await makeUnit(serializedProduct, 900);
    const row = await add({ service_id: serializedProduct, unit_id: unitId, rate: 800 });
    const locked = await actions.updateTicketMaterial(row.ticket_material_id, { quantity: 2, description: 'z', billing_mode: 'non_billable' });
    expect(locked).toMatchObject({ actionError: expect.stringMatching(/Serialized/) });
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'billable', rate: '800' });
    expect(await actions.updateTicketMaterial(row.ticket_material_id, { quantity: 1, description: 'z', billing_mode: 'non_billable' })).toBeUndefined();
    expect(await persisted(row.ticket_material_id)).toMatchObject({ billing_mode: 'non_billable', rate: '0' });
  });
});

describe('listClientActiveContractsForMaterial', () => {
  it('returns only active, actively assigned contracts for the client, by name', async () => {
    const result = await actions.listClientActiveContractsForMaterial(clientId);
    expect(result).toEqual([{ contract_id: contracts.active, contract_name: 'Alpha contract' }]);
    expect(await actions.listClientActiveContractsForMaterial(otherClientId))
      .toEqual([{ contract_id: contracts.foreign, contract_name: 'Other client contract' }]);
  });

  it('rejects a non-UUID client id', async () => {
    expect(await actions.listClientActiveContractsForMaterial('nope')).toMatchObject({ actionError: expect.any(String) });
  });
});
