/**
 * S5 money-story backend tests against the workspace runner's disposable DB.
 * Every test runs inside a transaction that is ALWAYS rolled back.
 *
 * Run: node scripts/run-workspace-db-tests.mjs moneyStoryBackend.db.test.ts
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createWorkspaceTestDbConnection } from '../../db/test-utils/workspaceConnection';

let mockedTenant: string | null = null;
let mockedKnex: Knex.Transaction | null = null;

// The actions module under test imports the auth stack; stub it so vitest never
// resolves next-auth (the tests call the *ForTenant cores directly).
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));
// The profitability action runs the reports hub's access gate, which needs a real session subject and
// the tenant's product; these tests call the action with a bare tenant and pin its arithmetic against a
// real database, so the gate (tested in `packages/reporting`) is stubbed open.
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({
  assertReportAccess: vi.fn(async () => undefined),
  reportAccessRefusal: vi.fn(async () => null),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: vi.fn(async () => {
    if (!mockedKnex || !mockedTenant) {
      throw new Error('mocked tenant DB context not initialized');
    }
    return { knex: mockedKnex, tenant: mockedTenant };
  }),
  withTransaction: vi.fn(async (knex: Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
    callback(knex),
  ),
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<unknown>) => callback()),
}));

const qboQuery = vi.fn();
const qboCreate = vi.fn();
const qboRead = vi.fn();
const qboUpdate = vi.fn();
const qboClient = {
  query: qboQuery,
  create: qboCreate,
  read: qboRead,
  update: qboUpdate,
  fetchChanges: vi.fn(),
};

vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
  QboClientService: {
    create: vi.fn(async () => qboClient),
  },
  getDefaultQboRealmId: vi.fn(async () => 'realm-money-story'),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { getInvoiceLineCogsForTenant } from '../src/actions/invoiceCogsActions';
import { getProfitabilitySummary } from '../src/actions/profitabilityReportActions';
import { AccountingExportService } from '../src/services/accountingExportService';
import { AccountingExportRepository } from '../src/repositories/accountingExportRepository';
import { AccountingAdapterRegistry } from '../src/adapters/accounting/registry';
import { QuickBooksOnlineAdapter } from '../src/adapters/accounting/quickBooksOnlineAdapter';

let knex: Knex;
let trx: Knex.Transaction;
let TENANT: string;
let CLIENT: string;
let USER: string;
let SERVICE_A: string;
let SERVICE_B: string;
let TICKET: string;

beforeAll(() => {
  knex = createWorkspaceTestDbConnection();
});

// The workspace DB is migrated but not always seeded (a suite that ran earlier
// may have rebuilt it without seeds), so each test owns the rows it reads.
async function createTenantFixture(): Promise<void> {
  [TENANT, CLIENT, USER, TICKET, SERVICE_A, SERVICE_B] = Array.from({ length: 6 }, () => randomUUID());
  const serviceTypeId = randomUUID();

  await trx('tenants').insert({ tenant: TENANT, client_name: 'Money story', email: `${TENANT}@example.invalid` });
  await trx('clients').insert({ tenant: TENANT, client_id: CLIENT, client_name: 'Money story client', default_currency_code: 'USD' });
  await trx('users').insert({
    tenant: TENANT, user_id: USER, username: USER, email: `${USER}@example.invalid`,
    hashed_password: 'synthetic', user_type: 'internal',
  });
  await trx('tickets').insert({ tenant: TENANT, ticket_id: TICKET, ticket_number: `MS-${TICKET.slice(0, 8)}`, client_id: CLIENT, title: 'Money story ticket' });
  await trx('service_types').insert({ id: serviceTypeId, tenant: TENANT, name: 'Money story hardware' });
  await trx('service_catalog').insert([SERVICE_A, SERVICE_B].map((serviceId, index) => ({
    tenant: TENANT, service_id: serviceId, service_name: `Money story item ${index + 1}`,
    billing_method: 'fixed', custom_service_type_id: serviceTypeId,
  })));
}

beforeEach(async () => {
  trx = await knex.transaction();
  await createTenantFixture();
  mockedTenant = TENANT;
  mockedKnex = trx;
  qboQuery.mockReset();
  qboCreate.mockReset();
  qboRead.mockReset();
  qboUpdate.mockReset();
});

afterEach(async () => {
  mockedTenant = null;
  mockedKnex = null;
  await trx.rollback();
});

afterAll(async () => {
  await knex?.destroy();
});

async function insertFiltered(table: string, data: Record<string, unknown>): Promise<void> {
  const info = await trx(table).columnInfo();
  const filtered = Object.fromEntries(Object.entries(data).filter(([key]) => key in info));
  await trx(table).insert(filtered);
}

async function setAccountingSyncSettings(settings: Record<string, unknown>): Promise<void> {
  const existing = await trx('tenant_settings').where({ tenant: TENANT }).select('settings').first();
  const nextSettings = {
    ...(existing?.settings ?? {}),
    accountingSync: {
      ...((existing?.settings as any)?.accountingSync ?? {}),
      ...settings,
    },
  };
  if (existing) {
    await trx('tenant_settings').where({ tenant: TENANT }).update({ settings: nextSettings });
  } else {
    await insertFiltered('tenant_settings', { tenant: TENANT, settings: nextSettings });
  }
}

async function createInvoice(params: {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  totalAmount: number;
  clientContractId?: string | null;
}): Promise<void> {
  await insertFiltered('invoices', {
    tenant: TENANT,
    invoice_id: params.invoiceId,
    client_id: CLIENT,
    company_id: CLIENT,
    invoice_number: params.invoiceNumber,
    invoice_date: params.invoiceDate,
    due_date: params.invoiceDate,
    total_amount: params.totalAmount,
    subtotal: params.totalAmount,
    tax: 0,
    credit_applied: 0,
    status: 'open',
    currency_code: 'USD',
    is_manual: true,
    tax_source: 'internal',
    client_contract_id: params.clientContractId ?? null,
  });
}

async function createInvoiceCharge(params: {
  itemId: string;
  invoiceId: string;
  serviceId: string | null;
  description: string;
  quantity: number;
  unitPrice: number;
  netAmount: number;
  soLineId?: string | null;
}): Promise<void> {
  await insertFiltered('invoice_charges', {
    tenant: TENANT,
    item_id: params.itemId,
    invoice_id: params.invoiceId,
    service_id: params.serviceId,
    description: params.description,
    quantity: params.quantity,
    unit_price: params.unitPrice,
    net_amount: params.netAmount,
    tax_amount: 0,
    tax_rate: 0,
    total_price: params.netAmount,
    is_manual: false,
    is_discount: false,
    is_taxable: false,
    so_line_id: params.soLineId ?? null,
    created_by: USER,
  });
}

async function seedTicketMaterialInvoice(params: {
  invoiceId: string;
  materialId: string;
  itemId: string;
  serviceId: string;
  description: string;
  quantity: number;
  rate: number;
  cogsCost: number;
  createdAt: string;
}): Promise<void> {
  await insertFiltered('ticket_materials', {
    tenant: TENANT,
    ticket_material_id: params.materialId,
    ticket_id: TICKET,
    client_id: CLIENT,
    service_id: params.serviceId,
    quantity: params.quantity,
    rate: params.rate,
    currency_code: 'USD',
    description: params.description,
    is_billed: true,
    billed_invoice_id: params.invoiceId,
    billed_at: params.createdAt,
    created_at: params.createdAt,
  });
  await insertFiltered('stock_movements', {
    tenant: TENANT,
    movement_id: randomUUID(),
    movement_type: 'consume',
    service_id: params.serviceId,
    quantity: params.quantity,
    cogs_cost: params.cogsCost,
    source_doc_type: 'ticket_material',
    source_doc_id: params.materialId,
    performed_by: USER,
    created_at: params.createdAt,
  });
  await createInvoiceCharge({
    itemId: params.itemId,
    invoiceId: params.invoiceId,
    serviceId: params.serviceId,
    description: `Product: ${params.description}`,
    quantity: params.quantity,
    unitPrice: params.rate,
    netAmount: params.quantity * params.rate,
  });
}

describe('S5 money story backend', () => {
  it('T015: getInvoiceLineCogs returns SO COGS, material COGS, and nulls for lines without COGS', async () => {
    const label = randomUUID().slice(0, 8);
    const invoiceId = randomUUID();
    const soId = randomUUID();
    const soLineId = randomUUID();
    const soItemId = randomUUID();
    const materialItemId = randomUUID();
    const noCogsItemId = randomUUID();
    const materialId = randomUUID();
    const createdAt = '2036-02-03T00:00:00.000Z';

    await createInvoice({
      invoiceId,
      invoiceNumber: `INV-S5-${label}`,
      invoiceDate: createdAt,
      totalAmount: 31_234,
    });
    await insertFiltered('sales_orders', {
      tenant: TENANT,
      so_id: soId,
      so_number: `SO-S5-${label}`,
      client_id: CLIENT,
      status: 'fulfilled',
      order_date: createdAt,
      currency_code: 'USD',
      invoice_mode: 'on_fulfillment',
      allocation_mode: 'soft',
      created_by: USER,
    });
    await insertFiltered('sales_order_lines', {
      tenant: TENANT,
      so_line_id: soLineId,
      so_id: soId,
      service_id: SERVICE_A,
      quantity_ordered: 1,
      quantity_fulfilled: 1,
      quantity_invoiced: 1,
      unit_price: 20_000,
      fulfillment_type: 'from_stock',
    });
    await insertFiltered('stock_movements', {
      tenant: TENANT,
      movement_id: randomUUID(),
      movement_type: 'consume',
      service_id: SERVICE_A,
      quantity: 1,
      cogs_cost: 7_000,
      source_doc_type: 'sales_order',
      source_doc_id: soId,
      performed_by: USER,
      created_at: createdAt,
    });
    await createInvoiceCharge({
      itemId: soItemId,
      invoiceId,
      serviceId: SERVICE_A,
      description: 'SO hardware',
      quantity: 1,
      unitPrice: 20_000,
      netAmount: 20_000,
      soLineId,
    });
    await seedTicketMaterialInvoice({
      invoiceId,
      materialId,
      itemId: materialItemId,
      serviceId: SERVICE_B,
      description: `Material ${label}`,
      quantity: 2,
      rate: 5_000,
      cogsCost: 6_000,
      createdAt,
    });
    await createInvoiceCharge({
      itemId: noCogsItemId,
      invoiceId,
      serviceId: SERVICE_A,
      description: 'No COGS line',
      quantity: 1,
      unitPrice: 1_234,
      netAmount: 1_234,
    });

    const rows = await getInvoiceLineCogsForTenant(trx, TENANT, invoiceId);
    const byItem = new Map(rows.map((row) => [row.item_id, row]));

    expect(byItem.get(soItemId)).toMatchObject({
      so_id: soId,
      so_number: `SO-S5-${label}`,
      so_line_id: soLineId,
      cogs_total: 7_000,
      line_amount: 20_000,
    });
    expect(byItem.get(soItemId)?.margin_ratio).toBeCloseTo(0.65);
    expect(byItem.get(materialItemId)).toMatchObject({
      cogs_total: 6_000,
      line_amount: 10_000,
    });
    expect(byItem.get(materialItemId)?.margin_ratio).toBeCloseTo(0.4);
    expect(byItem.get(noCogsItemId)).toMatchObject({
      cogs_total: null,
      margin_ratio: null,
    });

    const getReportSummary = () => Reflect.apply(getProfitabilitySummary, null, [
      null,
      { tenant: TENANT },
      { startDate: '2036-02-03', endDate: '2036-02-03' },
    ]);
    const reportBeforeReturn = await getReportSummary();
    await insertFiltered('stock_movements', {
      tenant: TENANT,
      movement_id: randomUUID(),
      movement_type: 'return_restock',
      service_id: SERVICE_B,
      quantity: 1,
      cogs_cost: -1_500,
      source_doc_type: 'ticket_material',
      source_doc_id: materialId,
      performed_by: USER,
      created_at: createdAt,
    });
    const afterReturn = await getInvoiceLineCogsForTenant(trx, TENANT, invoiceId);
    expect(afterReturn.find((row) => row.item_id === materialItemId)).toMatchObject({
      cogs_total: 4_500,
      line_amount: 10_000,
      margin_ratio: 0.55,
    });
    expect(afterReturn.find((row) => row.item_id === soItemId)?.cogs_total).toBe(7_000);
    const reportAfterReturn = await getReportSummary();
    expect(reportAfterReturn.materialCost).toBe(reportBeforeReturn.materialCost - 1_500);

    await insertFiltered('stock_movements', {
      tenant: TENANT,
      movement_id: randomUUID(),
      movement_type: 'return_restock',
      service_id: SERVICE_B,
      quantity: 1,
      cogs_cost: 1_000,
      source_doc_type: 'ticket_material',
      source_doc_id: materialId,
      performed_by: USER,
      created_at: createdAt,
    });
    const afterPositiveReturn = await getInvoiceLineCogsForTenant(trx, TENANT, invoiceId);
    expect(afterPositiveReturn.find((row) => row.item_id === materialItemId)?.cogs_total).toBe(3_500);
    const reportAfterPositiveReturn = await getReportSummary();
    expect(reportAfterPositiveReturn.materialCost).toBe(reportAfterReturn.materialCost - 1_000);
  });

  it('T017: vendor_bill export builds a QBO Bill payload, records line status, and is mapping-idempotent', async () => {
    const label = randomUUID().slice(0, 8);
    const vendorId = randomUUID();
    const billId = randomUUID();
    const billLineId = randomUUID();
    const vendorName = `Vendor S5 ${label}`;
    const billNumber = `VB-S5-${label}`;

    qboQuery.mockResolvedValue([]);
    qboCreate.mockImplementation(async (entityType: string, payload: any) => {
      if (entityType === 'Vendor') {
        return { Id: 'qbo-vendor-1', DisplayName: payload.DisplayName };
      }
      if (entityType === 'Bill') {
        return { Id: 'qbo-bill-1', SyncToken: '0', DocNumber: payload.DocNumber, TotalAmt: 125 };
      }
      throw new Error(`Unexpected QBO create ${entityType}`);
    });

    await setAccountingSyncSettings({
      defaultExpenseAccountRef: { value: 'expense-1', name: 'Hardware Expense' },
    });
    await insertFiltered('vendors', {
      tenant: TENANT,
      vendor_id: vendorId,
      vendor_name: vendorName,
      is_active: true,
    });
    await insertFiltered('vendor_bills', {
      tenant: TENANT,
      bill_id: billId,
      vendor_id: vendorId,
      bill_number: billNumber,
      bill_date: '2039-04-05T00:00:00.000Z',
      due_date: '2039-05-05T00:00:00.000Z',
      currency_code: 'USD',
      status: 'open',
      total_amount: 12_500,
    });
    await insertFiltered('vendor_bill_lines', {
      tenant: TENANT,
      bill_line_id: billLineId,
      bill_id: billId,
      service_id: SERVICE_A,
      description: `Bill line ${label}`,
      quantity: 1,
      unit_cost: 12_500,
      amount: 12_500,
    });

    const service = new AccountingExportService(
      new AccountingExportRepository(trx, TENANT),
      new AccountingAdapterRegistry([await QuickBooksOnlineAdapter.create()]),
    );
    const batch = await service.createBatch({
      adapter_type: 'quickbooks_online',
      target_realm: 'realm-money-story',
      export_type: 'vendor_bill',
      filters: { billIds: [billId] },
      origin: 'manual',
    });
    await service.appendLines(batch.batch_id, {
      lines: [{
        batch_id: batch.batch_id,
        document_id: billId,
        document_line_id: null,
        client_id: null,
        amount_cents: 12_500,
        currency_code: 'USD',
      }],
    });

    await service.executeBatch(batch.batch_id);

    expect(qboQuery).toHaveBeenCalledWith(`SELECT Id, DisplayName FROM Vendor WHERE DisplayName = '${vendorName}'`);
    expect(qboCreate).toHaveBeenCalledWith('Vendor', { DisplayName: vendorName });
    const billCall = qboCreate.mock.calls.find(([entityType]) => entityType === 'Bill');
    expect(billCall).toBeDefined();
    const billPayload = billCall?.[1];
    expect(billPayload).toMatchObject({
      DocNumber: billNumber,
      TxnDate: '2039-04-05',
      DueDate: '2039-05-05',
      VendorRef: { value: 'qbo-vendor-1', name: vendorName },
      CurrencyRef: { value: 'USD' },
    });
    expect(billPayload.Line[0]).toMatchObject({
      Amount: 125,
      DetailType: 'AccountBasedExpenseLineDetail',
      Description: `Bill line ${label}`,
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: 'expense-1', name: 'Hardware Expense' },
      },
    });

    const line = await trx('accounting_export_lines')
      .where({ tenant: TENANT, batch_id: batch.batch_id, document_id: billId })
      .first();
    expect(line.status).toBe('delivered');
    expect(line.external_document_ref).toBe('qbo-bill-1');

    const mapping = await trx('tenant_external_entity_mappings')
      .where({
        tenant: TENANT,
        integration_type: 'quickbooks_online',
        alga_entity_type: 'vendor_bill',
        alga_entity_id: billId,
      })
      .first();
    expect(mapping.external_entity_id).toBe('qbo-bill-1');

    qboCreate.mockClear();
    const secondBatch = await service.createBatch({
      adapter_type: 'quickbooks_online',
      target_realm: 'realm-money-story',
      export_type: 'vendor_bill',
      filters: { billIds: [billId], attempt: 'idempotent' },
      origin: 'manual',
    });
    await service.appendLines(secondBatch.batch_id, {
      lines: [{
        batch_id: secondBatch.batch_id,
        document_id: billId,
        document_line_id: null,
        client_id: null,
        amount_cents: 12_500,
        currency_code: 'USD',
      }],
    });
    await service.executeBatch(secondBatch.batch_id);

    expect(qboCreate).not.toHaveBeenCalled();
    const secondLine = await trx('accounting_export_lines')
      .where({ tenant: TENANT, batch_id: secondBatch.batch_id, document_id: billId })
      .first();
    expect(secondLine.status).toBe('delivered');
    expect(secondLine.external_document_ref).toBe('qbo-bill-1');
  });
});
