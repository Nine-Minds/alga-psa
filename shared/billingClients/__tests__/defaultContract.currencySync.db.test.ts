import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import {
  createTenant,
  createTestDbConnection,
  createUser,
} from '../../workflow/runtime/actions/__tests__/_dbTestUtils';
import {
  ensureDefaultContractForClient,
  syncSystemManagedDefaultContractCurrency,
  SystemManagedDefaultContractCurrencyConflictError,
} from '../defaultContract';

function wireLocalSecretsIfNeeded(): void {
  if (process.env.CI) return;
  const repoRoot = path.resolve(__dirname, '../../..');
  const readSecret = (name: string): string | undefined => {
    try {
      return fs.readFileSync(path.join(repoRoot, 'secrets', name), 'utf8').trim();
    } catch {
      return undefined;
    }
  };
  process.env.DB_HOST = '127.0.0.1';
  process.env.DB_PORT = process.env.TEST_DB_PORT || '5432';
  process.env.DB_USER_ADMIN = 'postgres';
  process.env.DB_USER_SERVER = 'app_user';
  process.env.DB_PASSWORD_ADMIN = readSecret('postgres_password') || 'postpass123';
  process.env.DB_PASSWORD_SERVER = readSecret('db_password_server') || 'postpass123';
  process.env.DB_NAME_SERVER = process.env.TEST_DB_NAME || 'test_default_contract_sync';
}

describe('syncSystemManagedDefaultContractCurrency & ensureDefaultContractForClient reuse (DB-backed)', () => {
  let db: Knex;
  let tenantA: string;
  let tenantB: string;
  let userA: string;
  let serviceIdA: string;
  let ticketIdA: string;

  const insertClient = async (tenant: string, currency = 'USD', name = `Client ${uuidv4().slice(0, 6)}`) => {
    const clientId = uuidv4();
    await db('clients').insert({
      tenant,
      client_id: clientId,
      client_name: name,
      is_inactive: false,
      default_currency_code: currency,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    return clientId;
  };

  const insertNonDefaultContract = async (params: {
    tenant: string;
    clientId: string;
    currency: string;
    startDate: string;
    endDate?: string | null;
    contractStatus?: string;
    contractActive?: boolean;
    assignmentActive?: boolean;
    name?: string;
  }) => {
    const contractId = uuidv4();
    const clientContractId = uuidv4();
    await db('contracts').insert({
      tenant: params.tenant,
      contract_id: contractId,
      contract_name: params.name ?? `Contract ${contractId.slice(0, 6)}`,
      billing_frequency: 'monthly',
      currency_code: params.currency,
      is_active: params.contractActive ?? true,
      status: params.contractStatus ?? 'active',
      is_template: false,
      owner_client_id: params.clientId,
      is_system_managed_default: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await db('client_contracts').insert({
      tenant: params.tenant,
      client_contract_id: clientContractId,
      client_id: params.clientId,
      contract_id: contractId,
      start_date: params.startDate,
      end_date: params.endDate ?? null,
      is_active: params.assignmentActive ?? true,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    return { contractId, clientContractId };
  };

  const insertInvoice = async (params: {
    tenant: string;
    clientId: string;
    status: string;
    currency?: string;
    clientContractId?: string | null;
  }) => {
    const invoiceId = uuidv4();
    await db('invoices').insert({
      tenant: params.tenant,
      invoice_id: invoiceId,
      invoice_number: `INV-${invoiceId.slice(0, 8)}`,
      invoice_date: db.fn.now(),
      due_date: db.fn.now(),
      total_amount: 10000,
      status: params.status,
      client_id: params.clientId,
      currency_code: params.currency ?? 'USD',
      client_contract_id: params.clientContractId ?? null,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    return invoiceId;
  };

  const insertContractLine = async (tenant: string, contractId: string) => {
    const contractLineId = uuidv4();
    await db('contract_lines').insert({
      tenant,
      contract_line_id: contractLineId,
      contract_id: contractId,
      contract_line_name: `Line ${contractLineId.slice(0, 6)}`,
      billing_frequency: 'monthly',
      is_custom: true,
      contract_line_type: 'hourly',
      is_active: true,
      is_template: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    return contractLineId;
  };

  beforeAll(async () => {
    wireLocalSecretsIfNeeded();
    db = await createTestDbConnection();
  }, 180_000);

  beforeEach(async () => {
    tenantA = await createTenant(db, `Default Contract Sync A ${uuidv4().slice(0, 6)}`);
    tenantB = await createTenant(db, `Default Contract Sync B ${uuidv4().slice(0, 6)}`);
    userA = await createUser(db, tenantA, { user_type: 'internal', first_name: 'Sync', last_name: 'Tester' });

    const serviceTypeIdA = uuidv4();
    await db('service_types').insert({
      tenant: tenantA,
      id: serviceTypeIdA,
      name: 'Support Hours',
      is_active: true,
      order_number: 1,
    });
    serviceIdA = uuidv4();
    await db('service_catalog').insert({
      tenant: tenantA,
      service_id: serviceIdA,
      service_name: 'Managed Support',
      billing_method: 'hourly',
      custom_service_type_id: serviceTypeIdA,
      default_rate: 15000,
      unit_of_measure: 'hour',
      created_at: db.fn.now(),
    });

    const boardId = uuidv4();
    const statusId = uuidv4();
    const clientForTicket = await insertClient(tenantA, 'USD', 'Ticket Anchor Client');
    await db('boards').insert({
      tenant: tenantA,
      board_id: boardId,
      board_name: 'Support Board',
    });
    await db('statuses').insert({
      tenant: tenantA,
      status_id: statusId,
      name: 'Open',
      status_type: 'ticket',
      order_number: 1,
      board_id: boardId,
      created_at: db.fn.now(),
    });
    ticketIdA = uuidv4();
    await db('tickets').insert({
      tenant: tenantA,
      ticket_id: ticketIdA,
      ticket_number: `TKT-${ticketIdA.slice(0, 8)}`,
      title: 'Material Ticket',
      client_id: clientForTicket,
      board_id: boardId,
      status_id: statusId,
      entered_by: userA,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('updates an eligible system-managed default contract and is idempotent when already matching or missing', async () => {
    const clientNoDefault = await insertClient(tenantA, 'USD');
    const missingResult = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientNoDefault,
      targetCurrencyCode: ' aud ',
    });
    expect(missingResult).toEqual({
      status: 'no_default_contract',
      currencyCode: 'AUD',
    });

    const clientId = await insertClient(tenantA, 'USD');
    const ensured = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId });

    const updated = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId,
      targetCurrencyCode: ' aud ',
    });
    expect(updated).toEqual({
      status: 'updated',
      contractId: ensured.contractId,
      previousCurrencyCode: 'USD',
      currencyCode: 'AUD',
    });

    const contractRow = await db('contracts').where({ tenant: tenantA, contract_id: ensured.contractId }).first();
    expect(contractRow.currency_code).toBe('AUD');

    const unchanged = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId,
      targetCurrencyCode: 'AUD',
    });
    expect(unchanged).toEqual({
      status: 'unchanged',
      contractId: ensured.contractId,
      currencyCode: 'AUD',
    });
  });

  it('reconciles a mismatched default contract on ensureDefaultContractForClient reuse and skips safely when blocked', async () => {
    const cleanClient = await insertClient(tenantA, 'USD');
    const cleanEnsured = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: cleanClient });

    // Simulate legacy drift where client currency moved to AUD while default contract remained USD.
    await db('clients').where({ tenant: tenantA, client_id: cleanClient }).update({ default_currency_code: 'AUD' });

    const reused = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: cleanClient });
    expect(reused.contractId).toBe(cleanEnsured.contractId);
    const healed = await db('contracts').where({ tenant: tenantA, contract_id: cleanEnsured.contractId }).first();
    expect(healed.currency_code).toBe('AUD');

    // Now test blocked reuse: client is AUD, default contract is USD with a non-voided invoice -> must skip without throwing.
    const blockedClient = await insertClient(tenantA, 'USD');
    const blockedEnsured = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: blockedClient });
    await insertInvoice({
      tenant: tenantA,
      clientId: blockedClient,
      status: 'sent',
      clientContractId: blockedEnsured.clientContractId,
    });
    await db('clients').where({ tenant: tenantA, client_id: blockedClient }).update({ default_currency_code: 'AUD' });

    const blockedReuse = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: blockedClient });
    expect(blockedReuse.contractId).toBe(blockedEnsured.contractId);
    const stillUsd = await db('contracts').where({ tenant: tenantA, contract_id: blockedEnsured.contractId }).first();
    expect(stillUsd.currency_code).toBe('USD');
  });

  it('blocks on active or confirmed scheduled non-default contracts in another currency, but allows expired/terminated/draft ones', async () => {
    // Active non-default USD contract blocks AUD
    const clientActive = await insertClient(tenantA, 'USD');
    const activeDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientActive });
    await insertNonDefaultContract({
      tenant: tenantA,
      clientId: clientActive,
      currency: 'USD',
      startDate: '2020-01-01',
      contractStatus: 'active',
      name: 'Active Retainer',
    });

    const activeSkip = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientActive,
      targetCurrencyCode: 'AUD',
      onBlocked: 'skip',
    });
    expect(activeSkip).toMatchObject({ status: 'blocked', reason: 'conflicting_non_default_contract' });
    await expect(
      syncSystemManagedDefaultContractCurrency(db, {
        tenant: tenantA,
        clientId: clientActive,
        targetCurrencyCode: 'AUD',
        onBlocked: 'throw',
      })
    ).rejects.toThrow(SystemManagedDefaultContractCurrencyConflictError);
    expect((await db('contracts').where({ tenant: tenantA, contract_id: activeDefault.contractId }).first()).currency_code).toBe('USD');

    // Confirmed future-start scheduled non-default USD contract blocks AUD
    const clientScheduled = await insertClient(tenantA, 'USD');
    await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientScheduled });
    await insertNonDefaultContract({
      tenant: tenantA,
      clientId: clientScheduled,
      currency: 'USD',
      startDate: '2099-01-01',
      contractStatus: 'active',
    });
    const scheduledSkip = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientScheduled,
      targetCurrencyCode: 'AUD',
    });
    expect(scheduledSkip).toMatchObject({ status: 'blocked', reason: 'conflicting_non_default_contract' });

    // Expired, terminated, and future-start draft non-default USD contracts do NOT block AUD
    const clientAllowed = await insertClient(tenantA, 'USD');
    const allowedDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientAllowed });
    await insertNonDefaultContract({
      tenant: tenantA,
      clientId: clientAllowed,
      currency: 'USD',
      startDate: '2020-01-01',
      endDate: '2021-01-01',
      contractStatus: 'active',
    });
    await insertNonDefaultContract({
      tenant: tenantA,
      clientId: clientAllowed,
      currency: 'USD',
      startDate: '2020-01-01',
      assignmentActive: false,
      contractStatus: 'active',
    });
    await insertNonDefaultContract({
      tenant: tenantA,
      clientId: clientAllowed,
      currency: 'USD',
      startDate: '2099-01-01',
      contractStatus: 'draft',
    });

    const allowedResult = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientAllowed,
      targetCurrencyCode: 'AUD',
      onBlocked: 'throw',
    });
    expect(allowedResult).toMatchObject({ status: 'updated', contractId: allowedDefault.contractId, currencyCode: 'AUD' });
  });

  it('blocks when contract_lines, time_entries, or usage_tracking exist on the default contract', async () => {
    const clientWithLine = await insertClient(tenantA, 'USD');
    const lineDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientWithLine });
    await insertContractLine(tenantA, lineDefault.contractId);

    const lineBlocked = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientWithLine,
      targetCurrencyCode: 'AUD',
    });
    expect(lineBlocked).toMatchObject({ status: 'blocked', reason: 'has_contract_lines' });

    const clientWithTime = await insertClient(tenantA, 'USD');
    const timeDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientWithTime });
    const timeLineId = await insertContractLine(tenantA, timeDefault.contractId);
    await db('time_entries').insert({
      tenant: tenantA,
      entry_id: uuidv4(),
      user_id: userA,
      start_time: new Date('2026-01-10T09:00:00Z'),
      end_time: new Date('2026-01-10T10:00:00Z'),
      billable_duration: 60,
      work_date: '2026-01-10',
      work_timezone: 'UTC',
      invoiced: false,
      contract_line_id: timeLineId,
      billing_mode: 'commercial',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    const timeBlocked = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientWithTime,
      targetCurrencyCode: 'AUD',
    });
    expect(timeBlocked).toMatchObject({ status: 'blocked', reason: 'has_unbilled_or_billable_activity' });

    const clientWithUsage = await insertClient(tenantA, 'USD');
    const usageDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientWithUsage });
    const usageLineId = await insertContractLine(tenantA, usageDefault.contractId);
    await db('usage_tracking').insert({
      tenant: tenantA,
      usage_id: uuidv4(),
      service_id: serviceIdA,
      usage_date: new Date('2026-01-10T09:00:00Z'),
      quantity: 3,
      invoiced: false,
      client_id: clientWithUsage,
      contract_line_id: usageLineId,
    });

    const usageBlocked = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientWithUsage,
      targetCurrencyCode: 'AUD',
    });
    expect(usageBlocked).toMatchObject({ status: 'blocked', reason: 'has_unbilled_or_billable_activity' });
  });

  it('blocks on non-voided invoices, non-voided invoice_charges, and unbilled ticket_materials, while allowing voided-only invoices', async () => {
    // 1. Direct non-voided invoice
    const clientDirectInv = await insertClient(tenantA, 'USD');
    const directDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientDirectInv });
    await insertInvoice({
      tenant: tenantA,
      clientId: clientDirectInv,
      status: 'draft',
      clientContractId: directDefault.clientContractId,
    });
    expect(
      await syncSystemManagedDefaultContractCurrency(db, {
        tenant: tenantA,
        clientId: clientDirectInv,
        targetCurrencyCode: 'AUD',
      })
    ).toMatchObject({ status: 'blocked', reason: 'has_non_voided_invoice' });

    // 2. Non-voided invoice linked via invoice_charges.client_contract_id
    const clientChargeInv = await insertClient(tenantA, 'USD');
    const chargeDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientChargeInv });
    const sentInvoiceId = await insertInvoice({
      tenant: tenantA,
      clientId: clientChargeInv,
      status: 'sent',
    });
    await db('invoice_charges').insert({
      tenant: tenantA,
      item_id: uuidv4(),
      invoice_id: sentInvoiceId,
      service_id: serviceIdA,
      description: 'Default contract charge',
      quantity: 1,
      unit_price: 10000,
      total_price: 10000,
      net_amount: 10000,
      client_contract_id: chargeDefault.clientContractId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    expect(
      await syncSystemManagedDefaultContractCurrency(db, {
        tenant: tenantA,
        clientId: clientChargeInv,
        targetCurrencyCode: 'AUD',
      })
    ).toMatchObject({ status: 'blocked', reason: 'has_non_voided_invoice' });

    // 3. Unbilled ticket_materials referencing default contract_id
    const clientMaterial = await insertClient(tenantA, 'USD');
    const materialDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientMaterial });
    await db('ticket_materials').insert({
      tenant: tenantA,
      ticket_material_id: uuidv4(),
      ticket_id: ticketIdA,
      client_id: clientMaterial,
      service_id: serviceIdA,
      quantity: 1,
      rate: 5000,
      currency_code: 'USD',
      description: 'Cable',
      is_billed: false,
      billed_invoice_id: null,
      contract_id: materialDefault.contractId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    expect(
      await syncSystemManagedDefaultContractCurrency(db, {
        tenant: tenantA,
        clientId: clientMaterial,
        targetCurrencyCode: 'AUD',
      })
    ).toMatchObject({ status: 'blocked', reason: 'has_unbilled_or_billable_activity' });

    // 4. Voided-only invoices (status = 'cancelled' and 'void') + charges + materials on voided invoice MUST ALLOW update!
    const clientVoidedOnly = await insertClient(tenantA, 'USD');
    const voidedDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientVoidedOnly });
    const cancelledInvoiceId = await insertInvoice({
      tenant: tenantA,
      clientId: clientVoidedOnly,
      status: 'cancelled',
      clientContractId: voidedDefault.clientContractId,
    });
    const voidInvoiceId = await insertInvoice({
      tenant: tenantA,
      clientId: clientVoidedOnly,
      status: 'void',
    });
    await db('invoice_charges').insert({
      tenant: tenantA,
      item_id: uuidv4(),
      invoice_id: voidInvoiceId,
      service_id: serviceIdA,
      description: 'Voided charge',
      quantity: 1,
      unit_price: 10000,
      total_price: 10000,
      net_amount: 10000,
      client_contract_id: voidedDefault.clientContractId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await db('ticket_materials').insert({
      tenant: tenantA,
      ticket_material_id: uuidv4(),
      ticket_id: ticketIdA,
      client_id: clientVoidedOnly,
      service_id: serviceIdA,
      quantity: 1,
      rate: 5000,
      currency_code: 'USD',
      description: 'Voided material',
      is_billed: true,
      billed_invoice_id: cancelledInvoiceId,
      contract_id: voidedDefault.contractId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    const voidedResult = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientVoidedOnly,
      targetCurrencyCode: 'AUD',
      onBlocked: 'throw',
    });
    expect(voidedResult).toEqual({
      status: 'updated',
      contractId: voidedDefault.contractId,
      previousCurrencyCode: 'USD',
      currencyCode: 'AUD',
    });
  });

  it('keeps safety checks strictly tenant-scoped', async () => {
    const clientA = await insertClient(tenantA, 'USD');
    const defaultA = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientA });
    const clientB = await insertClient(tenantB, 'USD');
    const defaultB = await ensureDefaultContractForClient(db, { tenant: tenantB, clientId: clientB });

    // Put a blocking invoice on tenantB only
    await insertInvoice({
      tenant: tenantB,
      clientId: clientB,
      status: 'sent',
      clientContractId: defaultB.clientContractId,
    });

    const resultA = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantA,
      clientId: clientA,
      targetCurrencyCode: 'AUD',
    });
    expect(resultA).toMatchObject({ status: 'updated', contractId: defaultA.contractId, currencyCode: 'AUD' });

    const resultB = await syncSystemManagedDefaultContractCurrency(db, {
      tenant: tenantB,
      clientId: clientB,
      targetCurrencyCode: 'AUD',
    });
    expect(resultB).toMatchObject({ status: 'blocked', reason: 'has_non_voided_invoice' });
  });
});
