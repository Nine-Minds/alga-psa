import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import knexLib from 'knex';
import type { Knex } from 'knex';

// Guarded DB tests for what happens when a renewal draft actually becomes active, exercised
// through the real activation paths (the UI "Set to Active" action and the contract header
// update), not by calling the queue action directly: blocks are re-owned, the expiring term is
// truncated to the day before the successor starts so the two never bill the same months, and
// the renewal work item is completed. Run with HOUR_BLOCK_DB_TESTS=1 (see
// packages/billing/tests/prepaidBlockInvoicing.db.test.ts for the env vars).
//
// Lives under server/, not packages/billing/tests, because the activation flow it exercises
// reaches into client-portal (hour-block reads) and server (ContractLineService, the prepaid
// balance evaluator) in addition to billing; server already depends on all three, so this is
// the one project that can reach every path without billing reaching back into its own
// dependents and creating a cycle.
const enabled = process.env.HOUR_BLOCK_DB_TESTS === '1';

const config = {
  host: process.env.HOUR_BLOCK_DB_HOST || '127.0.0.1',
  port: Number(process.env.HOUR_BLOCK_DB_PORT || 6472),
  user: process.env.HOUR_BLOCK_DB_USER || 'app_user',
  password: process.env.HOUR_BLOCK_DB_PASSWORD || '',
  database: process.env.HOUR_BLOCK_DB_NAME || 'server',
};

let db: Knex;
let tenant: string;
let userId: string;
let userType = 'internal';
let portalClientId: string;

vi.mock('@alga-psa/auth', () => ({
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: userType, tenant }, { tenant }, ...args),
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: userType, tenant }, { tenant }, ...args),
  getSession: vi.fn(async () => ({ user: { id: userId } })),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: userType, tenant }, { tenant }, ...args),
}));
vi.mock('@alga-psa/client-portal/actions/client-portal-actions/clientBillingPermissions', () => ({
  getClientIdFromPortalUser: vi.fn(async () => portalClientId),
  hasClientBillingReadPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
// The hour-block usage report now runs the reports hub's access gate, which resolves the tenant's
// product through the admin connection. That gate has its own tests in `packages/reporting`; this
// suite is about renewal ownership against a real database, so it is stubbed open.
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({
  assertReportAccess: vi.fn(async () => undefined),
  reportAccessRefusal: vi.fn(async () => null),
}));
vi.mock('@alga-psa/auth/lib/clientBillingProjection', () => ({
  projectClientForSubject: vi.fn((client: any) => client),
  projectClientsForSubject: vi.fn((clients: any) => clients),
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
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrlsBatch: vi.fn(async () => new Map()),
  getClientLogoUrl: vi.fn(async () => null),
}));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: db, tenant })), getConnection: vi.fn(async () => db) };
});

const dateOnly = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

interface World {
  clientId: string;
  serviceId: string;
  sourceContractId: string;
  sourceClientContractId: string;
  sourceLineId: string;
  successorContractId: string;
  successorClientContractId: string;
  successorLineId: string;
}

/**
 * The source term was auto-extended to 2027-12-31; the negotiated successor starts 2027-01-01.
 * Activating the successor must pull the source term back to 2026-12-31.
 */
async function setup(opts: {
  sourceStatus?: string;
  successorStart?: string;
  sourceEnd?: string;
  linkRenewal?: boolean;
} = {}): Promise<World> {
  userType = 'internal';
  db = knexLib({ client: 'pg', connection: config, pool: { min: 0, max: 4 } });
  tenant = uuidv4();
  userId = uuidv4();
  const clientId = uuidv4();
  portalClientId = clientId;
  const typeId = uuidv4();
  const serviceId = uuidv4();
  const sourceContractId = uuidv4();
  const sourceClientContractId = uuidv4();
  const sourceLineId = uuidv4();
  const successorContractId = uuidv4();
  const successorClientContractId = uuidv4();
  const successorLineId = uuidv4();
  const successorStart = opts.successorStart ?? '2027-01-01';

  await db('tenants').insert({ tenant, client_name: 'RA Tenant', email: 'ra@test.local', billing_source: 'test' });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'RA Client' });
  await db('users').insert({
    user_id: userId, tenant, username: `ra_${userId.slice(0, 8)}`, hashed_password: 'x',
    email: `ra_${userId.slice(0, 8)}@test.local`, user_type: 'internal', first_name: 'R', last_name: 'A',
  });
  await db('service_types').insert({ id: typeId, tenant, name: 'RA Type', is_active: true, order_number: 1 });
  await db('service_catalog').insert({
    service_id: serviceId, tenant, service_name: 'Remote Support', custom_service_type_id: typeId,
    billing_method: 'hourly', default_rate: 11000, unit_of_measure: 'hour',
    category_id: null, tax_rate_id: null, item_kind: 'service', is_active: true, is_license: false,
  });

  // contracts.is_template defaults to true, and the header writer refuses templates.
  await db('contracts').insert({
    tenant, contract_id: sourceContractId, contract_name: 'Term A', owner_client_id: clientId,
    currency_code: 'EUR', status: 'active', is_active: true, is_template: false,
    created_at: '2026-01-01T00:00:00Z',
  });
  await db('contracts').insert({
    tenant, contract_id: successorContractId, contract_name: 'Term A (Renewal Draft)', owner_client_id: clientId,
    currency_code: 'EUR', status: 'draft', is_active: false, is_template: false,
    created_at: '2026-11-01T00:00:00Z',
    renewal_of_contract_id: opts.linkRenewal === false ? null : sourceContractId,
  });
  await db('client_contracts').insert({
    tenant, client_contract_id: sourceClientContractId, client_id: clientId, contract_id: sourceContractId,
    start_date: '2026-01-01', end_date: opts.sourceEnd ?? '2027-12-31', is_active: true,
    status: opts.sourceStatus ?? 'renewing', created_draft_contract_id: successorContractId,
    renewal_mode: 'auto', notice_period_days: 30, renewal_term_months: 12, use_tenant_renewal_defaults: false,
  });
  await db('client_contracts').insert({
    tenant, client_contract_id: successorClientContractId, client_id: clientId, contract_id: successorContractId,
    start_date: successorStart, end_date: '2027-12-31', is_active: false,
  });

  for (const [contractId, lineId, name] of [
    [sourceContractId, sourceLineId, 'Block A'],
    [successorContractId, successorLineId, 'Block B'],
  ] as const) {
    await db('contract_lines').insert({
      tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: name,
      contract_line_type: 'Hourly', billing_frequency: 'monthly', created_at: '2026-01-01T00:00:00Z',
    });
    await db('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: serviceId });
    await db('contract_line_prepaid_blocks').insert({
      tenant, contract_line_id: lineId, block_minutes: 600, block_price: 100000, expiry_months: 12,
      trigger_on_expiry: false, trigger_on_renewal: false, sold_as_service_id: serviceId,
    });
  }

  return {
    clientId, serviceId, sourceContractId, sourceClientContractId, sourceLineId,
    successorContractId, successorClientContractId, successorLineId,
  };
}

// Pin today before the fixture's 2027-01-01 handoff and 2027-06-30 block expirations
// so re-ownership eligibility and balance reads do not drift with the wall clock.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T12:00:00Z') });
});

afterEach(async () => {
  vi.useRealTimers();
  if (!db) return;
  for (const table of [
    'prepaid_balance_alerts', 'client_billing_settings', 'client_billing_cycles', 'tenant_settings',
    'invoice_time_entries', 'invoice_charge_details',
    'hour_block_time_allocations', 'time_entries', 'tickets',
    'recurring_service_periods', 'invoice_charges', 'invoices', 'hour_block_audit', 'hour_blocks',
    'contract_line_block_issuances', 'contract_line_prepaid_blocks', 'contract_line_service_configuration',
    'contract_line_services', 'contract_lines',
  ]) {
    await db(table).where({ tenant }).delete();
  }
  await db('client_contracts').where({ tenant }).update({ created_draft_contract_id: null });
  for (const table of ['client_contracts', 'client_billing_profiles', 'contracts', 'service_prices', 'service_catalog', 'service_types', 'users', 'clients', 'tenants']) {
    await db(table).where({ tenant }).delete();
  }
  await db.destroy();
});

async function insertBlock(w: World) {
  const blockId = uuidv4();
  await db('hour_blocks').insert({
    block_id: blockId, tenant, client_id: w.clientId, service_id: w.serviceId, total_minutes: 600,
    remaining_minutes: 120, hourly_rate: 10000, purchase_amount: 100000, currency_code: 'EUR',
    status: 'active', purchased_at: '2026-06-01T00:00:00Z', source_type: 'contract',
    expiration_date: '2027-06-30', contract_line_id: w.sourceLineId, client_contract_id: w.sourceClientContractId,
    service_period_record_id: uuidv4(),
  });
  return blockId;
}

/** An invoice (draft invoices count too) claiming a source period past the truncation point. */
async function invoiceSourcePeriod(w: World, periodStart: string, periodEnd: string) {
  const invoiceId = uuidv4();
  await db('invoices').insert({
    invoice_id: invoiceId, tenant, client_id: w.clientId, invoice_number: `RA-${invoiceId.slice(0, 8)}`,
    invoice_date: '2027-01-01', due_date: '2027-01-31', total_amount: 100000, subtotal: 100000,
    tax: 0, status: 'draft', is_manual: true, is_prepayment: false, credit_applied: 0,
  });
  await db('recurring_service_periods').insert({
    tenant, schedule_key: `schedule:${tenant}:${w.sourceLineId}:client:advance:recurring`,
    period_key: `period:${periodStart}:${periodEnd}`, revision: 1, obligation_id: w.sourceLineId,
    charge_family: 'fixed', cadence_owner: 'client', due_position: 'advance',
    lifecycle_state: 'billed', service_period_start: periodStart, service_period_end: periodEnd,
    invoice_window_start: periodStart, invoice_window_end: periodEnd,
    provenance_kind: 'generated', source_rule_version: '1.0.0',
    invoice_id: invoiceId, invoice_charge_id: uuidv4(), invoice_charge_detail_id: uuidv4(),
    invoice_linked_at: '2027-01-02T00:00:00Z',
  });
  return invoiceId;
}

/** Canonical historical invoice coverage, with no recurring-period linkage at all. */
async function invoiceSourceDetail(w: World, status: string, periodEnd: string) {
  const invoiceId = uuidv4();
  const invoiceNumber = `RA-${invoiceId.slice(0, 8)}`;
  const itemId = uuidv4();
  const configId = uuidv4();
  await db('invoices').insert({
    tenant, invoice_id: invoiceId, client_id: w.clientId, invoice_number: invoiceNumber,
    invoice_date: '2026-12-01', due_date: '2026-12-31', total_amount: 100000,
    subtotal: 100000, tax: 0, status, currency_code: 'EUR', finalized_at: status === 'draft' ? null : '2026-12-01T00:00:00Z',
  });
  await db('contract_line_service_configuration').insert({
    tenant, config_id: configId, contract_line_id: w.sourceLineId,
    service_id: w.serviceId, configuration_type: 'Hourly',
  });
  await db('invoice_charges').insert({
    tenant, item_id: itemId, invoice_id: invoiceId, service_id: w.serviceId,
    description: 'Historical source coverage', quantity: 1, unit_price: 100000,
    net_amount: 100000, tax_amount: 0, total_price: 100000,
  });
  await db('invoice_charge_details').insert({
    tenant, item_detail_id: uuidv4(), item_id: itemId, config_id: configId,
    service_id: w.serviceId, quantity: 1, rate: 100000,
    service_period_start: '2026-12-01', service_period_end: periodEnd,
  });
  return { invoiceId, invoiceNumber };
}

const activateViaUiAction = async (clientContractId: string) => {
  const { activateClientContractForBilling } = await import('@alga-psa/billing/actions/billingClientsActions');
  return await activateClientContractForBilling(clientContractId) as any;
};

const activateViaHeaderUpdate = async (contractId: string) => {
  const { updateContractHeaderWithEvents } = await import('@alga-psa/billing/lib/contractUpdate');
  const current = await db('contracts').where({ tenant, contract_id: contractId }).first();
  return await updateContractHeaderWithEvents(db, tenant, current as any, { status: 'active', is_active: true } as any, userId);
};

const sourceRow = (w: World) => db('client_contracts').where({ tenant, client_contract_id: w.sourceClientContractId }).first();

describe.runIf(enabled)('renewal completion through the UI activation path', () => {
  it.each(['activate', 'update'] as const)('refuses portal %s with client:update and no bundles without changing the renewal', async (path) => {
    const w = await setup();
    await insertBlock(w);
    const snapshot = async () => Promise.all([
      db('contracts').where({ tenant }).orderBy('contract_id'),
      db('client_contracts').where({ tenant }).orderBy('client_contract_id'),
      db('hour_blocks').where({ tenant }).orderBy('block_id'),
      db('recurring_service_periods').where({ tenant }).orderBy('record_id'),
    ]);
    // setup creates no bundles; the real scope resolver is unrestricted.
    const { createClientScopeContext } = await import('@alga-psa/authorization/clientScopeAuthorization');
    const portalUser = { user_id: userId, tenant, user_type: 'client' } as any;
    const scope = await createClientScopeContext(db, tenant, portalUser);
    expect(await scope.permits('client', w.clientId)).toBe(true);
    const before = await snapshot();
    userType = 'client';
    const { updateClientContractForBilling } = await import('@alga-psa/billing/actions/billingClientsActions');
    const result = path === 'activate'
      ? await activateViaUiAction(w.successorClientContractId)
      : await updateClientContractForBilling(w.successorClientContractId, { is_active: true, start_date: '2027-02-01' });
    expect(result).toHaveProperty('permissionError');
    expect(await snapshot()).toEqual(before);
  });

  it('keeps source work covered before a future handoff and successor work covered from its start', async () => {
    // Balances are read as of today, which must precede the 2027-01-01 handoff.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T12:00:00Z') });
    const w = await setup();
    const blockId = await insertBlock(w);
    const ticketId = uuidv4();
    await db('tickets').insert({ tenant, ticket_id: ticketId, client_id: w.clientId,
      title: 'Renewal coverage', ticket_number: `RA-${ticketId.slice(0, 8)}` });
    const { allocateTimeEntryDetailed, getAvailableHourBlockMinutes } = await import('@shared/billingClients/hourBlockService');
    const draw = async (workDate: string, lineId: string) => {
      const entry = { entry_id: uuidv4(), tenant, user_id: userId, service_id: w.serviceId,
        work_item_id: ticketId, work_item_type: 'ticket', start_time: `${workDate}T08:00:00Z`,
        end_time: `${workDate}T08:30:00Z`, work_date: workDate, work_timezone: 'UTC',
        billable_duration: 30, approval_status: 'APPROVED', invoiced: false, contract_line_id: lineId };
      await db('time_entries').insert(entry);
      return db.transaction((trx) => allocateTimeEntryDetailed(trx, tenant, w.clientId, entry));
    };
    expect((await draw('2026-11-20', w.sourceLineId)).allocations).toHaveLength(1);
    await activateViaUiAction(w.successorClientContractId);
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).remaining_minutes).toBe(90);
    expect(await getAvailableHourBlockMinutes(db, tenant, w.clientId, undefined, { contractLineId: w.sourceLineId })).toBe(90);
    expect(await getAvailableHourBlockMinutes(db, tenant, w.clientId, undefined, { contractLineId: w.successorLineId })).toBe(0);
    // Late approval after activation must still use the source's dated ownership.
    expect((await draw('2026-12-15', w.sourceLineId)).allocations).toHaveLength(1);
    expect((await draw('2026-12-15', w.successorLineId)).allocations).toHaveLength(0);
    expect((await draw('2027-01-01', w.sourceLineId)).allocations).toHaveLength(0);
    expect((await draw('2027-01-01', w.successorLineId)).allocations).toHaveLength(1);
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).remaining_minutes).toBe(30);
    const { getClientHourBlockBurnHistory } = await import('@alga-psa/client-portal/actions/client-portal-actions/client-billing');
    const history: any = await getClientHourBlockBurnHistory();
    expect(history).toHaveLength(3);
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({ entry_date: '2026-11-20', contract_name: 'Term A' }),
      expect.objectContaining({ entry_date: '2026-12-15', contract_name: 'Term A' }),
      expect.objectContaining({ entry_date: '2027-01-01', contract_name: 'Term A (Renewal Draft)' }),
    ]));
  });

  it('invoices source-term work after activation with prepaid coverage and pending holds intact', async () => {
    const w = await setup();
    const profileId = uuidv4();
    await db('client_billing_profiles').insert({ tenant, billing_profile_id: profileId,
      client_id: w.clientId, name: 'Monthly billing', is_default: true });
    await db('client_billing_cycles').insert({ tenant, billing_cycle_id: uuidv4(),
      billing_profile_id: profileId, client_id: w.clientId, billing_cycle: 'monthly',
      effective_date: '2026-12-01', period_start_date: '2026-12-01', period_end_date: '2027-01-01' });
    await db('client_contracts').where({ tenant }).update({ billing_profile_id: profileId });
    await db('service_prices').insert({ tenant, service_id: w.serviceId, currency_code: 'EUR', rate: 11000 });
    const active = await insertBlock(w);
    const pending = await insertBlock(w);
    await db('hour_blocks').where({ tenant, block_id: active }).update({ total_minutes: 120, remaining_minutes: 0 });
    await db('hour_blocks').where({ tenant, block_id: pending }).update({
      status: 'pending', purchased_at: null, total_minutes: 60, remaining_minutes: 0, valid_from: '2026-11-22',
    });
    await db('contract_lines').where({ tenant }).update({ billing_timing: 'arrears', is_active: true });
    const ticketId = uuidv4();
    await db('tickets').insert({ tenant, ticket_id: ticketId, client_id: w.clientId,
      title: 'Source prepaid work', ticket_number: `RA-${ticketId.slice(0, 8)}` });
    const entries: string[] = [];
    for (const [index, minutes] of [60, 90, 60].entries()) {
      const entryId = uuidv4();
      const workDate = `2026-11-${20 + index}`;
      entries.push(entryId);
      await db('time_entries').insert({ tenant, entry_id: entryId, user_id: userId, service_id: w.serviceId,
        work_item_id: ticketId, work_item_type: 'ticket', contract_line_id: w.sourceLineId,
        start_time: `${workDate}T10:00:00Z`,
        end_time: `${workDate}T11:${minutes === 90 ? '30' : '00'}:00Z`,
        work_date: workDate, work_timezone: 'UTC', billable_duration: minutes,
        approval_status: 'APPROVED', invoiced: false });
      await db('hour_block_time_allocations').insert({ tenant, time_entry_id: entryId,
        block_id: index === 2 ? pending : active, minutes: 60 });
    }
    await activateViaUiAction(w.successorClientContractId);
    expect(await db('hour_blocks').where({ tenant }).pluck('contract_line_id'))
      .toEqual([w.successorLineId, w.successorLineId]);
    const { BillingEngine } = await import('@alga-psa/billing/lib/billing/billingEngine');
    const { persistInvoiceCharges } = await import('@alga-psa/billing/services/invoiceService');
    const invoiceId = uuidv4();
    await db('invoices').insert({ tenant, invoice_id: invoiceId, client_id: w.clientId,
      invoice_number: `RA-${invoiceId.slice(0, 8)}`, invoice_date: '2026-12-01', due_date: '2026-12-31',
      total_amount: 0, subtotal: 0, tax: 0, status: 'draft', currency_code: 'EUR' });
    await db.transaction(async (trx) => {
      const result = await BillingEngine.forTransaction(trx, tenant)
        .calculateBillingForExecutionWindow(w.clientId, '2026-12-01', '2027-01-01');
      expect(result.error).toBeUndefined();
      const charges = result.charges.filter((charge) => charge.client_contract_line_id === w.sourceLineId);
      // Only the 30-minute overage costs money; covered and held work are not charged again.
      expect(charges.reduce((sum, charge) => sum + charge.total, 0)).toBe(5500);
      expect(charges).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'hour_block', block_id: active, total: 0,
          hoursUsed: 2, coveredEntryIds: [entries[0]] }),
      ]));
      await persistInvoiceCharges(trx, invoiceId, charges, { client_id: w.clientId, tax_region: null },
        { user: { id: userId } } as any, tenant, { requireRecurringServicePeriodLinkage: false });
    });
    const saved = await db('invoice_charges').where({ tenant, invoice_id: invoiceId });
    expect(saved.reduce((sum, row) => sum + Number(row.net_amount), 0)).toBe(5500);
    const marked = await db('time_entries').where({ tenant }).whereIn('entry_id', entries).orderBy('start_time');
    expect(marked.map((entry) => entry.invoiced)).toEqual([true, true, false]);
    expect(await db('invoice_time_entries').where({ tenant, entry_id: entries[2] })).toHaveLength(0);
  });

  it.each([120, 0])('keeps the panel and alerts on the effective owner with %i minutes remaining', async (remaining) => {
    const w = await setup();
    const blockId = await insertBlock(w);
    await db('hour_blocks').where({ tenant, block_id: blockId }).update({ remaining_minutes: remaining });
    await db('tenant_settings').insert({ tenant, settings: { timezone: 'America/New_York' } });
    await db('client_billing_settings').insert({ tenant, client_id: w.clientId,
      zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false });
    // Different policies prove the source config, not the future successor config, is read.
    await db('contract_line_prepaid_blocks').where({ tenant, contract_line_id: w.sourceLineId })
      .update({ trigger_on_exhaustion: true, trigger_threshold_percent: 75 });
    await db('contract_line_prepaid_blocks').where({ tenant, contract_line_id: w.successorLineId })
      .update({ trigger_on_exhaustion: false, trigger_threshold_percent: null });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T15:00:00Z'));
    await activateViaUiAction(w.successorClientContractId);
    const { getContractLinePrepaidBlockSummary } = await import('@alga-psa/billing/actions/prepaidBlockActions');
    const { evaluatePrepaidBalanceAlertsForTenant } = await import('server/src/lib/eventBus/subscribers/prepaidBalanceAlertEvaluator');
    // UTC has rolled over, but the source still owns the balance on the tenant's last day.
    vi.setSystemTime(new Date('2027-01-01T02:00:00Z'));
    const source: any = await getContractLinePrepaidBlockSummary(w.sourceLineId);
    const successor: any = await getContractLinePrepaidBlockSummary(w.successorLineId);
    expect(source.balance).toEqual({ total_minutes: 600, remaining_minutes: remaining, active_block_count: 1 });
    expect(source.assignment_ended).toBe(false);
    expect(successor.balance.active_block_count).toBe(0);
    const before = await evaluatePrepaidBalanceAlertsForTenant(db, tenant, w.clientId);
    expect(before.warnings).toEqual([]);
    expect(before.prepaidBlockSubjects).toBe(1);
    expect(before.prepaidBlockAlertsOpened).toBe(1);
    expect(await db('prepaid_balance_alerts').where({ tenant, hour_block_id: blockId }).first())
      .toMatchObject({ contract_line_id: w.sourceLineId, bucket_percent: remaining === 0 ? null : 75 });
    expect((await evaluatePrepaidBalanceAlertsForTenant(db, tenant, w.clientId)).prepaidBlockAlertsOpened).toBe(0);

    vi.setSystemTime(new Date('2027-01-01T05:00:00Z'));
    const sourceAfter: any = await getContractLinePrepaidBlockSummary(w.sourceLineId);
    const successorAfter: any = await getContractLinePrepaidBlockSummary(w.successorLineId);
    expect(sourceAfter.balance.active_block_count).toBe(0);
    expect(successorAfter.balance).toEqual(source.balance);
    expect(successorAfter.assignment_ended).toBe(false);
    // At the boundary the successor's disabled policy takes effect.
    const after = await evaluatePrepaidBalanceAlertsForTenant(db, tenant, w.clientId);
    expect(after.warnings).toEqual([]);
    expect(after.prepaidBlockSubjects).toBe(1);
    expect(after.prepaidBlockAlertsOpened).toBe(0);
    await db('contract_line_prepaid_blocks').where({ tenant, contract_line_id: w.successorLineId })
      .update({ trigger_on_exhaustion: true, trigger_threshold_percent: 75 });
    expect((await evaluatePrepaidBalanceAlertsForTenant(db, tenant, w.clientId)).prepaidBlockAlertsOpened).toBe(1);
    expect(await db('prepaid_balance_alerts').where({ tenant, hour_block_id: blockId, contract_line_id: w.successorLineId }).first()).toBeDefined();
  });

  it('shows the dated owner in the portal, client block list and usage report', async () => {
    const w = await setup();
    const blockId = await insertBlock(w);
    await db('tenant_settings').insert({ tenant, settings: { timezone: 'America/New_York' } });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T15:00:00Z'));
    await activateViaUiAction(w.successorClientContractId);
    const { getClientHourBlocks } = await import('@alga-psa/client-portal/actions/client-portal-actions/client-billing');
    const { listHourBlocks, getHourBlockDetail } = await import('@alga-psa/billing/actions/hourBlockActions');
    const { getHourBlockUsageReport } = await import('@alga-psa/billing/actions/contractReportActions');
    for (const [now, name, lineName, lineId, assignmentId] of [
      ['2027-01-01T02:00:00Z', 'Term A', 'Block A', w.sourceLineId, w.sourceClientContractId],
      ['2027-01-01T05:00:00Z', 'Term A (Renewal Draft)', 'Block B', w.successorLineId, w.successorClientContractId],
    ]) {
      vi.setSystemTime(new Date(now));
      const portal: any = await getClientHourBlocks();
      expect(portal).toEqual(expect.arrayContaining([expect.objectContaining({ block_id: blockId, contract_name: name })]));
      const client: any = await listHourBlocks(w.clientId);
      expect(client).toEqual(expect.arrayContaining([expect.objectContaining({ block_id: blockId,
        contract_name: name, contract_line_name: lineName, contract_line_id: lineId, client_contract_id: assignmentId })]));
      const detail: any = await getHourBlockDetail(blockId);
      expect(detail.block).toMatchObject({ contract_name: name, contract_line_name: lineName,
        contract_line_id: lineId, client_contract_id: assignmentId });
      const report: any = await getHourBlockUsageReport();
      expect(report).toEqual(expect.arrayContaining([expect.objectContaining({ block_id: blockId,
        contract_name: name })]));
    }
  });

  it('re-owns blocks, truncates the extended source term and completes the work item', async () => {
    const w = await setup();
    const blockId = await insertBlock(w);

    await activateViaUiAction(w.successorClientContractId);

    const block = await db('hour_blocks').where({ tenant, block_id: blockId }).first();
    expect(block.contract_line_id).toBe(w.successorLineId);
    expect(block.client_contract_id).toBe(w.successorClientContractId);
    expect(block.remaining_minutes).toBe(120);

    const source = await sourceRow(w);
    // No overlap and no gap: the source ends the day before the successor starts.
    expect(dateOnly(source.end_date)).toBe('2026-12-31');
    expect(source.status).toBe('completed');
    expect(source.last_action).toBe('complete_after_activation');
    expect(String(source.last_action_note)).toContain('renewing');
  });

  it('completes even when the operator never clicked Mark renewing', async () => {
    const w = await setup({ sourceStatus: 'pending' });
    await activateViaUiAction(w.successorClientContractId);
    const source = await sourceRow(w);
    expect(source.status).toBe('completed');
    expect(String(source.last_action_note)).toContain('pending');
  });

  it('is idempotent: activating twice completes once and does not move the term again', async () => {
    const w = await setup();
    await activateViaUiAction(w.successorClientContractId);
    const afterFirst = await sourceRow(w);
    await activateViaUiAction(w.successorClientContractId).catch(() => undefined);
    const afterSecond = await sourceRow(w);
    expect(dateOnly(afterSecond.end_date)).toBe(dateOnly(afterFirst.end_date));
    expect(afterSecond.status).toBe('completed');
  });

  it('leaves a contract that is not a renewal alone', async () => {
    const w = await setup({ linkRenewal: false });
    await activateViaUiAction(w.successorClientContractId);
    const source = await sourceRow(w);
    expect(dateOnly(source.end_date)).toBe('2027-12-31');
    expect(source.status).toBe('renewing');
  });

  it('refuses to truncate across an invoice that already covers the source past the boundary', async () => {
    const w = await setup();
    await invoiceSourcePeriod(w, '2027-01-01', '2027-02-01');

    // Returned as a translated action error, so the toast on "Set to Active" can say it.
    await expect(activateViaUiAction(w.successorClientContractId)).resolves.toMatchObject({
      messageKey: 'msp/contracts:errors.renewals.activation.sourceInvoicedPastBoundary',
    });

    const source = await sourceRow(w);
    expect(dateOnly(source.end_date)).toBe('2027-12-31');
    expect(source.status).toBe('renewing');
  });

  it.each([
    ['draft', '2026-12-31'], ['sent', '2026-12-31'],
    ['draft', '2026-12-15'], ['sent', '2026-12-15'],
  ])('refuses %s invoice details ending %s without ledger linkage and rolls back activation', async (status, end) => {
    const w = await setup({ successorStart: '2026-12-15' });
    await insertBlock(w);
    const { invoiceNumber } = await invoiceSourceDetail(w, status, end);
    expect(await db('recurring_service_periods').where({ tenant })).toHaveLength(0);
    const snapshot = () => Promise.all([
      db('contracts').where({ tenant }).orderBy('contract_id'),
      db('client_contracts').where({ tenant }).orderBy('client_contract_id'),
      db('hour_blocks').where({ tenant }).orderBy('block_id'),
      db('hour_block_audit').where({ tenant }).orderBy('audit_id'),
      db('recurring_service_periods').where({ tenant }).orderBy('record_id'),
      db('invoices').where({ tenant }).orderBy('invoice_id'),
      db('invoice_charge_details').where({ tenant }).orderBy('item_detail_id'),
    ]);
    const before = await snapshot();
    await expect(activateViaUiAction(w.successorClientContractId)).resolves.toMatchObject({
      messageKey: 'msp/contracts:errors.renewals.activation.sourceInvoicedPastBoundary',
      messageParams: { successorStart: '2026-12-15', invoice: invoiceNumber },
    });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['draft', 'sent'])('allows %s invoice history ending the day before the successor starts', async (status) => {
    const w = await setup({ successorStart: '2026-12-15' });
    await invoiceSourceDetail(w, status, '2026-12-14');
    await activateViaUiAction(w.successorClientContractId);
    const source = await sourceRow(w);
    expect(source.status).toBe('completed');
    expect(dateOnly(source.end_date)).toBe('2026-12-14');
  });

  it.each(['another_client', 'another_contract'])('does not treat %s invoice details as source coverage', async (scope) => {
    const w = await setup({ successorStart: '2026-12-15' });
    const { invoiceId } = await invoiceSourceDetail(
      scope === 'another_contract' ? { ...w, sourceLineId: w.successorLineId } : w,
      'draft', '2026-12-31',
    );
    if (scope === 'another_client') {
      const otherClientId = uuidv4();
      await db('clients').insert({ tenant, client_id: otherClientId, client_name: 'Other invoice client' });
      await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ client_id: otherClientId });
    }
    const invoiceBefore = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    await activateViaUiAction(w.successorClientContractId);
    const source = await sourceRow(w);
    expect(source.status).toBe('completed');
    expect(dateOnly(source.end_date)).toBe('2026-12-14');
    expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).toEqual(invoiceBefore);
  });

  it('refuses when the successor would start on or before the term it renews', async () => {
    const w = await setup({ successorStart: '2025-12-01' });
    await expect(activateViaUiAction(w.successorClientContractId)).resolves.toMatchObject({
      messageKey: 'msp/contracts:errors.renewals.activation.startsBeforeSourceStart',
      messageParams: { successorStart: '2025-12-01', sourceStart: '2026-01-01' },
    });
  });

  // One contract can be assigned to several clients. Renewing it for one of them must not
  // truncate or complete another client's term.
  it('touches only the term of the client the successor belongs to', async () => {
    const w = await setup();
    const otherClientId = uuidv4();
    const otherClientContractId = uuidv4();
    await db('clients').insert({ tenant, client_id: otherClientId, client_name: 'RA Other Client' });
    await db('client_contracts').insert({
      tenant, client_contract_id: otherClientContractId, client_id: otherClientId, contract_id: w.sourceContractId,
      // A later start, so a contract-only "latest start" lookup would pick this one.
      start_date: '2026-06-01', end_date: '2027-12-31', is_active: true, status: 'renewing',
      renewal_mode: 'auto', notice_period_days: 30, renewal_term_months: 12, use_tenant_renewal_defaults: false,
    });

    await activateViaUiAction(w.successorClientContractId);

    const other = await db('client_contracts').where({ tenant, client_contract_id: otherClientContractId }).first();
    expect(dateOnly(other.end_date)).toBe('2027-12-31');
    expect(other.status).toBe('renewing');
    const source = await sourceRow(w);
    expect(dateOnly(source.end_date)).toBe('2026-12-31');
    expect(source.status).toBe('completed');
  });

  // The extension scheduled the expiring term's own `renewal` block for the term the
  // successor has now taken over, and the successor issues its own: without cancelling the
  // source's, the client is sold the same block twice.
  it('cancels the Prepaid Block the expiring term no longer owes', async () => {
    const w = await setup();
    const sourceIssuanceId = uuidv4();
    await db('contract_line_block_issuances').insert({
      tenant, issuance_id: sourceIssuanceId, contract_line_id: w.sourceLineId,
      client_contract_id: w.sourceClientContractId, client_id: w.clientId,
      trigger_kind: 'renewal', due_date: '2027-01-01', status: 'scheduled',
    });
    // Within the source's remaining (truncated) term: still owed, so it stays.
    const keptIssuanceId = uuidv4();
    await db('contract_line_block_issuances').insert({
      tenant, issuance_id: keptIssuanceId, contract_line_id: w.sourceLineId,
      client_contract_id: w.sourceClientContractId, client_id: w.clientId,
      trigger_kind: 'renewal', due_date: '2026-06-01', status: 'invoiced',
    });

    await activateViaUiAction(w.successorClientContractId);

    const cancelled = await db('contract_line_block_issuances').where({ tenant, issuance_id: sourceIssuanceId }).first();
    expect(cancelled.status).toBe('cancelled');
    expect(String(cancelled.cancel_reason)).toContain('renewal contract took over');
    const kept = await db('contract_line_block_issuances').where({ tenant, issuance_id: keptIssuanceId }).first();
    expect(kept.status).toBe('invoiced');
  });

  it('uses the linked source assignment instead of a later active row', async () => {
    const w = await setup();
    const extraId = uuidv4();
    await db('client_contracts').insert({ tenant, client_contract_id: extraId, client_id: w.clientId,
      contract_id: w.sourceContractId, start_date: '2027-02-01', end_date: '2028-01-31', is_active: true, status: 'pending' });
    const result = await activateViaUiAction(w.successorClientContractId);
    expect(result.is_active).toBe(true);
    expect((await sourceRow(w)).status).toBe('completed');
    const extra = await db('client_contracts').where({ tenant, client_contract_id: extraId }).first();
    expect(dateOnly(extra.end_date)).toBe('2028-01-31');
    expect(extra.status).toBe('pending');
  });

  it('completes through the generic billing assignment update after header activation', async () => {
    const w = await setup({ sourceStatus: 'pending' });
    const blockId = await insertBlock(w);
    await activateViaHeaderUpdate(w.successorContractId);
    const { updateClientContractForBilling } = await import('@alga-psa/billing/actions/billingClientsActions');
    const result: any = await updateClientContractForBilling(w.successorClientContractId, { is_active: true });
    expect(result.is_active).toBe(true);
    expect((await sourceRow(w)).status).toBe('completed');
    expect(dateOnly((await sourceRow(w)).end_date)).toBe('2026-12-31');
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).contract_line_id).toBe(w.successorLineId);
  });

  it('refuses the generic clients model activation instead of bypassing completion', async () => {
    const w = await setup();
    await activateViaHeaderUpdate(w.successorContractId);
    const { default: ClientContract } = await import('@alga-psa/clients/models/clientContract');
    await expect(ClientContract.updateClientContract(w.successorClientContractId, { is_active: true }, tenant))
      .rejects.toMatchObject({ name: 'RenewalAssignmentActivationRequiredError' });
    expect((await db('client_contracts').where({ tenant, client_contract_id: w.successorClientContractId }).first()).is_active).toBe(false);
    expect((await sourceRow(w)).status).toBe('renewing');
  });

  it('does not truncate a term that already ends before the successor starts', async () => {
    const w = await setup({ sourceEnd: '2026-12-31' });
    await activateViaUiAction(w.successorClientContractId);
    const source = await sourceRow(w);
    expect(dateOnly(source.end_date)).toBe('2026-12-31');
    expect(source.status).toBe('completed');
  });
});

describe.runIf(enabled)('renewal completion through the contract header update', () => {
  it('completes the renewal when a draft contract header is taken to active', async () => {
    const w = await setup();
    const blockId = await insertBlock(w);
    // The assignment of the successor is already confirmed; only the header is still draft.
    await db('client_contracts').where({ tenant, client_contract_id: w.successorClientContractId }).update({ is_active: true });

    await activateViaHeaderUpdate(w.successorContractId);

    const source = await sourceRow(w);
    expect(dateOnly(source.end_date)).toBe('2026-12-31');
    expect(source.status).toBe('completed');
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).contract_line_id).toBe(w.successorLineId);
  });

  // The REST contract update flips only contracts.status, so the successor's assignment is
  // still inactive and bills nothing: completing there would close the item for good and
  // leave the auto-extended source term in place, billing the whole new term twice.
  it('defers completion while the successor assignment is still inactive, then completes on assignment activation', async () => {
    const w = await setup();
    const blockId = await insertBlock(w);

    await activateViaHeaderUpdate(w.successorContractId);

    const afterHeader = await sourceRow(w);
    expect(dateOnly(afterHeader.end_date)).toBe('2027-12-31');
    expect(afterHeader.status).toBe('renewing');
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).contract_line_id).toBe(w.sourceLineId);

    await activateViaUiAction(w.successorClientContractId);

    const afterAssignment = await sourceRow(w);
    expect(dateOnly(afterAssignment.end_date)).toBe('2026-12-31');
    expect(afterAssignment.status).toBe('completed');
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).contract_line_id).toBe(w.successorLineId);
  });
});

 describe.runIf(enabled)('competing successor activation', () => {
   it.each([false, true])('rolls back a competing successor (concurrent=%s)', async (concurrent) => {
     const w = await setup();
     const duplicateId = uuidv4();
     const duplicateAssignmentId = uuidv4();
     const header = await db('contracts').where({ tenant, contract_id: w.successorContractId }).first();
     const assignment = await db('client_contracts').where({ tenant, client_contract_id: w.successorClientContractId }).first();
     await db('contracts').insert({ ...header, contract_id: duplicateId, contract_name: 'Duplicate renewal' });
     await db('client_contracts').insert({ ...assignment, client_contract_id: duplicateAssignmentId, contract_id: duplicateId });
     const { activateClientContractForBilling } = await import('@alga-psa/billing/actions/billingClientsActions');
     let winnerId = w.successorContractId;
     let loserId = duplicateId;
     let loserAssignmentId = duplicateAssignmentId;
     let duplicate: any;
     if (concurrent) {
       // Legacy duplicates have no authoritative link yet: the first activation must
       // record its identity under the lock, and the other must roll back completely.
       await db('client_contracts').where({ tenant, client_contract_id: w.sourceClientContractId })
         .update({ created_draft_contract_id: null });
       const results: any[] = await Promise.all([
         activateClientContractForBilling(w.successorClientContractId),
         activateClientContractForBilling(duplicateAssignmentId),
       ]);
       expect(results.filter(result => result.actionError)).toHaveLength(1);
       duplicate = results.find(result => result.actionError);
       if (results[0].actionError) {
         winnerId = duplicateId;
         loserId = w.successorContractId;
         loserAssignmentId = w.successorClientContractId;
       }
     } else {
       const first: any = await activateClientContractForBilling(w.successorClientContractId);
       expect(first.actionError).toBeUndefined();
       duplicate = await activateClientContractForBilling(duplicateAssignmentId);
     }
     expect(duplicate).toHaveProperty('actionError');
     expect(duplicate.messageKey).toBe('msp/contracts:errors.renewals.activation.conflictingSuccessor');
     expect((await db('contracts').where({ tenant, contract_id: loserId }).first()).status).toBe('draft');
     expect((await db('client_contracts').where({ tenant, client_contract_id: loserAssignmentId }).first()).is_active).toBe(false);
     expect((await db('client_contracts').where({ tenant, client_contract_id: w.sourceClientContractId }).first()).created_draft_contract_id).toBe(winnerId);
   });
 });


describe.runIf(enabled)('renewal prepaid issuance through UI and REST assignment activation', () => {
  it.each([['REST', true], ['REST', false], ['UI', true], ['UI', false]] as const)(
    '%s schedules the opening prepaid issuance with renewal trigger %s', async (path, trigger) => {
      const w = await setup();
      const blockId = await insertBlock(w);
      await db('contract_line_prepaid_blocks').where({ tenant }).update({ trigger_on_renewal: trigger });
      const sourceIssuanceId = uuidv4();
      await db('contract_line_block_issuances').insert({
        tenant, issuance_id: sourceIssuanceId, contract_line_id: w.sourceLineId,
        client_contract_id: w.sourceClientContractId, client_id: w.clientId,
        trigger_kind: 'renewal', due_date: '2027-01-01', status: 'scheduled',
      });
      const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
      const api = new ContractLineService();
      vi.spyOn(api as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
      const context = { tenant, userId, user: { user_id: userId, user_type: 'internal', tenant } } as any;
      if (path === 'REST') {
        await api.updateContractAssignment(w.successorContractId, w.successorClientContractId, { is_active: true }, context);
      } else {
        expect(await activateViaUiAction(w.successorClientContractId)).not.toHaveProperty('actionError');
      }
      expect((await sourceRow(w)).status).toBe('completed');
      expect(dateOnly((await sourceRow(w)).end_date)).toBe('2026-12-31');
      expect(await db('hour_blocks').where({ tenant, block_id: blockId }).first()).toMatchObject({ contract_line_id: w.successorLineId });
      expect(await db('contract_line_block_issuances').where({ tenant, issuance_id: sourceIssuanceId }).first()).toMatchObject({ status: 'cancelled' });
      const issuances = () => db('contract_line_block_issuances').where({ tenant, contract_line_id: w.successorLineId });
      const opening = await issuances();
      expect(opening).toHaveLength(trigger ? 1 : 0);
      if (trigger) {
        expect(opening[0]).toMatchObject({ trigger_kind: 'renewal', status: 'scheduled', client_contract_id: w.successorClientContractId });
        expect(dateOnly(opening[0].due_date)).toBe('2027-01-01');
      }
      // Repeated REST saves must not duplicate the opening charge.
      await api.updateContractAssignment(w.successorContractId, w.successorClientContractId, {}, context);
      expect(await issuances()).toEqual(opening);
    });
});
