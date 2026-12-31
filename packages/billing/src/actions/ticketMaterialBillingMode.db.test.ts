import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createRequire } from 'node:module';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from './_dbTestUtils';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';

// T003: ticket_materials.billing_mode. Non-billable and contract-covered materials must be
// ignored (not errored on) by every path that bills a ticket material, billable ones - including
// an explicit $0 rate - must still bill, and removing an unbilled non-billable material must
// still restore stock and unwind the delivered asset. Real Postgres throughout.

const mocks = vi.hoisted(() => ({ generate: vi.fn(), tenantKnex: vi.fn(), tenant: { value: '' } }));

vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({ generateInvoiceNumber: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => action({ user_id: 'u' }, { tenant: mocks.tenant.value }, ...args),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(async () => undefined),
  TicketRecordAccessDeniedError: class extends Error {},
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: mocks.tenantKnex,
}));
vi.mock('./manualInvoiceActions', () => ({ generateManualInvoice: mocks.generate }));
vi.mock('../services/taxService', () => ({ TaxService: class TaxService {} }));
vi.mock('../lib/authHelpers', () => ({
  getCurrentUserAsync: vi.fn(), hasPermissionAsync: vi.fn(), getSessionAsync: vi.fn(), getAnalyticsAsync: vi.fn(),
}));

const { persistManualInvoiceCharges } = await import('../services/invoiceService');
const { claimTicketChargeSources } = await import('../lib/billing/ticketChargeClaims');
const { getTicketBillableItems, generateTicketInvoice } = await import('./ticketInvoiceActions');
const { BillingEngine } = await import('../lib/billing/billingEngine');
const { default: Contract } = await import('../models/contract');
const { deleteMaterial } = await import('@alga-psa/inventory/lib/materials');
const { recordStockConsumption } = await import('@alga-psa/inventory/lib/consume');

let db: Knex;
let tenant: string;
let clientId: string;
let serviceId: string;
let userId: string;
let ticketId: string;
let contractId: string;

interface Seeded { id: string; version: string }

async function seedMaterial(params: {
  mode: 'billable' | 'non_billable' | 'contract_covered';
  rate?: number;
  contract?: string | null;
  service?: string;
}): Promise<Seeded> {
  const id = uuidv4();
  const [row] = await db('ticket_materials').insert({
    tenant, ticket_material_id: id, ticket_id: ticketId, client_id: clientId,
    service_id: params.service ?? serviceId, quantity: 2, rate: params.rate ?? 2500, currency_code: 'USD',
    description: `Material ${params.mode} ${id}`, is_billed: false,
    billing_mode: params.mode, contract_id: params.contract ?? null,
  }).returning(db.raw('updated_at::text as version'));
  return { id, version: row.version as string };
}

const materialItem = (m: Seeded, rate = 2500) => ({
  service_id: serviceId, quantity: 2, rate, description: 'Material',
  source_link: { kind: 'ticket_material' as const, materialId: m.id, updatedAt: m.version },
});

async function persist(invoiceId: string, items: Parameters<typeof persistManualInvoiceCharges>[2]) {
  await db.transaction(async (trx) => {
    await trx('invoices').insert({
      tenant, invoice_id: invoiceId, invoice_number: `BM-${invoiceId}`,
      invoice_date: new Date().toISOString(), due_date: new Date().toISOString(),
      total_amount: 0, status: 'draft', client_id: clientId, currency_code: 'USD', is_manual: true, ticket_id: ticketId,
    });
    await persistManualInvoiceCharges(
      trx, invoiceId, items,
      { client_id: clientId, region_code: null, default_currency_code: 'USD' },
      { user: { id: userId } } as never, tenant,
    );
  });
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  mocks.tenantKnex.mockImplementation(async () => ({ knex: db, tenant }));

  tenant = (await db('tenants').first('tenant')).tenant;
  mocks.tenant.value = tenant;
  const ticket = await db('tickets').where({ tenant }).whereNotNull('client_id').first();
  clientId = ticket.client_id;
  ticketId = ticket.ticket_id;
  serviceId = (await db('service_catalog').where({ tenant }).first()).service_id;
  userId = (await db('users').where({ tenant }).first()).user_id;
  await db('clients').where({ tenant, client_id: clientId }).update({ default_currency_code: 'USD' });

  const profile = await db('client_billing_profiles').where({ tenant, client_id: clientId, is_default: true }).first();
  if (!profile) {
    await db('client_billing_profiles').insert({
      tenant, billing_profile_id: uuidv4(), client_id: clientId, name: 'Default',
      is_default: true, is_system_managed_default: true,
    });
  }

  contractId = uuidv4();
  await db('contracts').insert({ tenant, contract_id: contractId, contract_name: 'Covering contract' });
});

afterAll(async () => { await db?.destroy().catch(() => undefined); });

describe('ticket_materials.billing_mode migration', () => {
  it('defaults new rows to billable and rejects unknown modes', async () => {
    const id = uuidv4();
    await db('ticket_materials').insert({
      tenant, ticket_material_id: id, ticket_id: ticketId, client_id: clientId, service_id: serviceId,
      quantity: 1, rate: 100, currency_code: 'USD',
    });
    expect(await db('ticket_materials').where({ tenant, ticket_material_id: id }).first())
      .toMatchObject({ billing_mode: 'billable', contract_id: null });
    await expect(db('ticket_materials').where({ tenant, ticket_material_id: id }).update({ billing_mode: 'free' }))
      .rejects.toThrow(/ticket_materials_billing_mode_check/);
  });

  // ticket_materials is populated in production, so the CHECK lands NOT VALID and the
  // (tenant, contract_id) index is built CONCURRENTLY by the follow-up migration.
  // After a full migrate the CHECK must be validated and the index valid; re-running the
  // follow-up from the half-applied state (NOT VALID CHECK, missing index)
  // must finish both.
  it('validates the billing_mode CHECK and builds the contract index concurrently', async () => {
    const CHECK = 'ticket_materials_billing_mode_check';
    const INDEX = 'idx_ticket_materials_contract';
    const state = async () => {
      const { rows: [check] } = await db.raw(
        'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
        [CHECK, 'ticket_materials'],
      );
      const { rows: [index] } = await db.raw(
        `SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS def
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname = ? AND i.indrelid = ?::regclass`,
        [INDEX, 'ticket_materials'],
      );
      return { validated: check?.convalidated ?? null, indexValid: index?.indisvalid ?? null, def: index?.def ?? null };
    };

    expect(await state()).toMatchObject({ validated: true, indexValid: true });
    expect((await state()).def).toMatch(/\(tenant, contract_id\)/);

    const followUp = createRequire(import.meta.url)(
      '../../../../server/migrations/20261203100100_validate_ticket_material_billing_mode.cjs',
    );
    expect(followUp.config).toEqual({ transaction: false });

    await db.raw(`ALTER TABLE ticket_materials DROP CONSTRAINT ${CHECK}`);
    await db.raw(
      `ALTER TABLE ticket_materials ADD CONSTRAINT ${CHECK} ` +
        `CHECK (billing_mode IN ('billable', 'non_billable', 'contract_covered')) NOT VALID`,
    );
    await db.raw(`DROP INDEX ${INDEX}`);
    expect(await state()).toMatchObject({ validated: false, indexValid: null });

    await followUp.up(db);
    expect(await state()).toMatchObject({ validated: true, indexValid: true });

    // Idempotent: a second run leaves the validated CHECK and valid index in place.
    await followUp.up(db);
    expect(await state()).toMatchObject({ validated: true, indexValid: true });
  });

  it('deleting the contract nulls only contract_id, keeping tenant and the row', async () => {
    const own = uuidv4();
    await db('contracts').insert({ tenant, contract_id: own, contract_name: 'Short-lived contract' });
    const covered = await seedMaterial({ mode: 'contract_covered', rate: 0, contract: own });
    expect((await db('ticket_materials').where({ tenant, ticket_material_id: covered.id }).first()).contract_id).toBe(own);

    await db('contracts').where({ tenant, contract_id: own }).delete();

    const after = await db('ticket_materials').where({ tenant, ticket_material_id: covered.id }).first();
    expect(after).toMatchObject({ tenant, contract_id: null, billing_mode: 'contract_covered' });
  });

  // Citus / PG < 15 keep this FK as NO ACTION, so the DB will not detach the material.
  // Reproduce that by swapping the FK to NO ACTION: only Contract.delete's explicit
  // detach lets the delete succeed. The original FK definition is restored afterwards.
  it('Contract.delete detaches a contract-covered material even when the FK is NO ACTION (Citus)', async () => {
    const FK = 'ticket_materials_tenant_contract_id_foreign';
    const { rows: [{ def }] } = await db.raw(
      'SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
      [FK, 'ticket_materials'],
    );
    const own = uuidv4();
    try {
      await db.raw(`ALTER TABLE ticket_materials DROP CONSTRAINT ${FK}`);
      await db.raw(
        `ALTER TABLE ticket_materials ADD CONSTRAINT ${FK} FOREIGN KEY (tenant, contract_id) REFERENCES contracts (tenant, contract_id)`,
      );
      await db('contracts').insert({ tenant, contract_id: own, contract_name: 'Citus-style contract', is_template: false });
      const covered = await seedMaterial({ mode: 'contract_covered', rate: 0, contract: own });

      // Sanity: a bare delete is refused under NO ACTION, proving the simulation bites.
      await expect(db('contracts').where({ tenant, contract_id: own }).delete()).rejects.toThrow(/foreign key/);

      await Contract.delete(db, tenant, own);

      expect(await db('contracts').where({ tenant, contract_id: own }).first()).toBeUndefined();
      const after = await db('ticket_materials').where({ tenant, ticket_material_id: covered.id }).first();
      expect(after).toMatchObject({ tenant, contract_id: null, billing_mode: 'contract_covered' });
    } finally {
      await db.raw(`ALTER TABLE ticket_materials DROP CONSTRAINT IF EXISTS ${FK}`);
      await db.raw(`ALTER TABLE ticket_materials ADD CONSTRAINT ${FK} ${def}`);
    }
  });
});

describe('billing exclusion of non-billable ticket materials', () => {
  it('billingEngine recurring run picks up only billable rows ($0 billable included)', async () => {
    const billable = await seedMaterial({ mode: 'billable' });
    const zero = await seedMaterial({ mode: 'billable', rate: 0 });
    const nonBillable = await seedMaterial({ mode: 'non_billable', rate: 0 });
    const covered = await seedMaterial({ mode: 'contract_covered', rate: 0, contract: contractId });

    const engine: any = BillingEngine.forTransaction(db as unknown as Knex.Transaction, tenant);
    const period = { startDate: '2020-01-01T00:00:00Z', endDate: '2999-01-01T00:00:00Z' };
    const charges = await engine.calculateMaterialCharges(clientId, period, 'USD');
    // The product charge's serviceName is the material description, which embeds the row id.
    const named = charges.map((c: any) => String(c.serviceName));
    const picked = (m: Seeded) => named.some((n: string) => n.includes(m.id));
    expect(picked(billable)).toBe(true);
    expect(picked(zero)).toBe(true);
    expect(picked(nonBillable)).toBe(false);
    expect(picked(covered)).toBe(false);
    expect(charges.find((c: any) => String(c.serviceName).includes(zero.id)).rate).toBe(0);
  });

  it('getTicketBillableItems lists billable rows and skips the others', async () => {
    const billable = await seedMaterial({ mode: 'billable' });
    const zero = await seedMaterial({ mode: 'billable', rate: 0 });
    const nonBillable = await seedMaterial({ mode: 'non_billable', rate: 0 });
    const covered = await seedMaterial({ mode: 'contract_covered', rate: 0, contract: contractId });

    const result: any = await (getTicketBillableItems as any)(ticketId);
    const listed = result.materialItems.map((m: any) => m.id);
    expect(listed).toEqual(expect.arrayContaining([billable.id, zero.id]));
    expect(listed).not.toContain(nonBillable.id);
    expect(listed).not.toContain(covered.id);
  });

  it('generateTicketInvoice bills billable rows and refuses a selected non-billable row without invoicing it', async () => {
    mocks.generate.mockReset();
    mocks.generate.mockResolvedValue({ success: true });
    const billable = await seedMaterial({ mode: 'billable' });
    const zero = await seedMaterial({ mode: 'billable', rate: 0 });
    const nonBillable = await seedMaterial({ mode: 'non_billable', rate: 0 });

    await (generateTicketInvoice as any)({
      ticketId, materialIds: [billable.id, zero.id],
      sourceVersions: { [billable.id]: billable.version, [zero.id]: zero.version },
    });
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    const sent = mocks.generate.mock.calls[0][0].items;
    expect(sent.map((i: any) => i.source_link.materialId).sort()).toEqual([billable.id, zero.id].sort());
    expect(sent.find((i: any) => i.source_link.materialId === zero.id).rate).toBe(0);

    mocks.generate.mockClear();
    const refused: any = await (generateTicketInvoice as any)({
      ticketId, materialIds: [nonBillable.id], sourceVersions: { [nonBillable.id]: nonBillable.version },
    });
    expect(refused.success).toBe(false);
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it('validateManualInvoiceSourceLinks rejects a manual link to a non-billable material and bills a $0 billable one', async () => {
    for (const mode of ['non_billable', 'contract_covered'] as const) {
      const material = await seedMaterial({ mode, rate: 0, contract: mode === 'contract_covered' ? contractId : null });
      const invoiceId = uuidv4();
      await expect(persist(invoiceId, [materialItem(material, 0)]))
        .rejects.toMatchObject({ code: 'SOURCE_NOT_ELIGIBLE' });
      expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).toBeUndefined();
      expect(await db('ticket_materials').where({ tenant, ticket_material_id: material.id }).first())
        .toMatchObject({ is_billed: false, billed_invoice_id: null });
    }

    const zero = await seedMaterial({ mode: 'billable', rate: 0 });
    const invoiceId = uuidv4();
    await persist(invoiceId, [materialItem(zero, 0)]);
    expect(await db('ticket_materials').where({ tenant, ticket_material_id: zero.id }).first())
      .toMatchObject({ is_billed: true, billed_invoice_id: invoiceId });
  });

  it('claimTicketChargeSources never claims a non-billable or contract-covered material', async () => {
    const billable = await seedMaterial({ mode: 'billable' });
    const nonBillable = await seedMaterial({ mode: 'non_billable', rate: 0 });
    const covered = await seedMaterial({ mode: 'contract_covered', rate: 0, contract: contractId });
    const invoiceId = uuidv4();
    await db('invoices').insert({
      tenant, invoice_id: invoiceId, invoice_number: `BM-CLAIM-${invoiceId}`,
      invoice_date: new Date().toISOString(), due_date: new Date().toISOString(),
      total_amount: 0, status: 'draft', client_id: clientId, currency_code: 'USD',
    });

    const claimed = await db.transaction((trx) => claimTicketChargeSources(
      trx, tenant, 'ticket_material',
      [billable, nonBillable, covered].map((m) => ({ sourceId: m.id, sourceUpdatedAt: m.version })),
      invoiceId, new Date().toISOString(),
    ));

    expect([...claimed]).toEqual([billable.id]);
    for (const m of [nonBillable, covered]) {
      expect(await db('ticket_materials').where({ tenant, ticket_material_id: m.id }).first())
        .toMatchObject({ is_billed: false, billed_invoice_id: null });
    }
  });
});

describe('removing an unbilled non-billable material', () => {
  let locationId: string;
  beforeAll(async () => {
    locationId = uuidv4();
    await db('stock_locations').where({ tenant }).update({ is_default: false });
    await db('stock_locations').insert({
      tenant, location_id: locationId, name: 'BM warehouse', location_type: 'warehouse', is_default: true, is_active: true,
    });
  });

  async function makeProduct(serialized: boolean): Promise<string> {
    const typeRow = await db('service_catalog').where({ tenant }).whereNotNull('custom_service_type_id').first('custom_service_type_id');
    const [svc] = await db('service_catalog').insert({
      tenant, service_name: `BM product ${uuidv4().slice(0, 8)}`, sku: `bm-${uuidv4().slice(0, 8)}`, item_kind: 'product',
      billing_method: 'per_unit', default_rate: 1000, is_active: true, custom_service_type_id: typeRow.custom_service_type_id,
    }).returning('service_id');
    await db('product_inventory_settings').insert({
      tenant, service_id: svc.service_id, track_stock: true, is_serialized: serialized, cost_currency: 'USD',
      default_location_id: locationId, average_cost: 500,
    });
    return svc.service_id;
  }
  const onHand = async (service: string) => Number(
    (await db('stock_levels').where({ tenant, service_id: service, location_id: locationId }).first())?.quantity_on_hand ?? 0,
  );

  it.each(['non_billable', 'contract_covered'] as const)('restores stock when a %s material is deleted', async (mode) => {
    const product = await makeProduct(false);
    await db('stock_levels').insert({ tenant, service_id: product, location_id: locationId, quantity_on_hand: 5 });
    const material = await seedMaterial({ mode, rate: 0, service: product, contract: mode === 'contract_covered' ? contractId : null });
    await db.transaction((trx) => recordStockConsumption(trx, tenant, {
      service_id: product, quantity: 2, source_doc_type: 'ticket_material', source_doc_id: material.id,
    }));
    expect(await onHand(product)).toBe(3);

    expect(await deleteMaterial(db, tenant, 'ticket', material.id, userId)).toBe(true);

    expect(await onHand(product)).toBe(5);
    expect(await db('ticket_materials').where({ tenant, ticket_material_id: material.id }).first()).toBeUndefined();
  });

  it('unwinds the delivered asset and returns the unit when a non-billable serialized material is deleted', async () => {
    const product = await makeProduct(true);
    const [unit] = await db('stock_units').insert({
      tenant, service_id: product, serial_number: `BM-${uuidv4().slice(0, 8)}`, status: 'in_stock', location_id: locationId,
    }).returning('unit_id');
    const material = await seedMaterial({ mode: 'non_billable', rate: 0, service: product });
    await db.transaction((trx) => recordStockConsumption(trx, tenant, {
      service_id: product, quantity: 1, unit_id: unit.unit_id, source_doc_type: 'ticket_material', source_doc_id: material.id,
    }));
    // The asset a delivery creates: created after the consume movement, linked to the unit and ticket.
    const [asset] = await insertTestAssets(db, {
      tenant, asset_tag: `BM-${uuidv4().slice(0, 6)}`, name: 'Delivered unit', status: 'active',
      client_id: clientId, asset_type: 'unknown', stock_unit_id: unit.unit_id,
    } as any);
    await db('stock_units').where({ tenant, unit_id: unit.unit_id }).update({ asset_id: asset.asset_id });
    await db('asset_associations').insert({
      tenant, asset_id: asset.asset_id, entity_id: ticketId, entity_type: 'ticket',
      relationship_type: 'affected', created_by: userId, created_at: db.fn.now(),
    });

    expect(await deleteMaterial(db, tenant, 'ticket', material.id, userId)).toBe(true);

    expect(await db('stock_units').where({ tenant, unit_id: unit.unit_id }).first())
      .toMatchObject({ status: 'in_stock', asset_id: null });
    expect(await db('assets').where({ tenant, asset_id: asset.asset_id }).first())
      .toMatchObject({ status: 'retired', stock_unit_id: null });
    expect(await db('asset_associations').where({ tenant, asset_id: asset.asset_id, entity_id: ticketId })).toHaveLength(0);
  });
});
