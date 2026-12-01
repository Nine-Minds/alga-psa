import { afterEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import knexLib from 'knex';
import {
  processRenewalQueueHandler,
  runAutoRenewalExtensionPass,
} from '../src/lib/handlers/processRenewalQueueHandler';
import { expiredHourBlocksHandler } from '../src/lib/handlers/expiredHourBlocksHandler';

// Guarded DB tests for auto-renew that actually renews: a fixed-term assignment whose effective
// renewal mode is `auto` extends itself in place on the last day of its term, once, never after the
// term ended, never against a recorded non-renewing decision, and its Prepaid Blocks survive the
// term boundary whichever job runs first. Run with HOUR_BLOCK_DB_TESTS=1 (see
// prepaidBlockExpiryJobs.db.test.ts for the env vars).
//
// The end-date arithmetic itself (28 Feb -> 31 Mar, day-30 terms, leap years) is covered by the
// pure test packages/billing/tests/renewalTermDates.test.ts: the extension window is anchored to
// the tenant business date, so a term here always ends "today". That the billing engine then bills
// the period after the old end date is covered by
// server/src/test/unit/billing/autoRenewedTermBilling.db.test.ts (the engine does not load in
// this package's test environment, and that suite also needs this package's own extension pass,
// so it lives under server/, which already depends on both).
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

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
// The queue-label case below reads the renewals queue through its own action.
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: '00000000-0000-4000-8000-000000000001', user_type: 'internal', tenant }, { tenant }, ...args),
  getSession: vi.fn(async () => ({ user: { id: '00000000-0000-4000-8000-000000000001' } })),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrlsBatch: vi.fn(async () => new Map()),
  getClientLogoUrl: vi.fn(async () => null),
}));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant })),
    getConnection: vi.fn(async () => db),
    runWithTenant: vi.fn(async (_tenantId: string, fn: () => Promise<void>) => fn()),
  };
});

const shiftDays = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const shiftDate = (dateOnlyValue: string, days: number) =>
  new Date(new Date(`${dateOnlyValue}T00:00:00.000Z`).getTime() + days * 86400000).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) =>
  Math.round((new Date(`${to}T00:00:00.000Z`).getTime() - new Date(`${from}T00:00:00.000Z`).getTime()) / 86400000);
const dateOnly = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const addMonthsMinusADay = (startDateOnly: string, months: number): string => {
  const start = new Date(`${startDateOnly}T00:00:00.000Z`);
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months + 1, 0)).getUTCDate();
  const end = new Date(Date.UTC(
    start.getUTCFullYear(),
    start.getUTCMonth() + months,
    Math.min(start.getUTCDate(), lastDay),
  ));
  end.setUTCDate(end.getUTCDate() - 1);
  return end.toISOString().slice(0, 10);
};

interface World {
  clientId: string;
  serviceId: string;
  contractId: string;
  lineId: string;
  /** Fixed recurring line, used by the engine case below. */
  fixedLineId: string;
  billingCycleId: string;
  clientContractId: string;
  endDate: string;
  newCycleStart: string;
  newEndDate: string;
}

async function setup(opts: {
  /** Days from today the term ends (0 = the last day of the term). */
  endsInDays?: number;
  renewalMode?: 'auto' | 'manual' | 'none';
  useTenantDefaults?: boolean;
  tenantDefaultRenewalMode?: 'auto' | 'manual' | 'none';
  noticePeriodDays?: number;
  renewalTermMonths?: number | null;
  status?: string;
  triggerOnRenewal?: boolean;
  /** Links a renewal draft contract (still in draft status) to the work item. */
  withLiveDraft?: boolean;
} = {}): Promise<World> {
  db = knexLib({ client: 'pg', connection: config, pool: { min: 0, max: 4 } });
  tenant = uuidv4();
  const clientId = uuidv4();
  const typeId = uuidv4();
  const serviceId = uuidv4();
  const contractId = uuidv4();
  const lineId = uuidv4();
  const clientContractId = uuidv4();
  const draftContractId = uuidv4();
  const fixedLineId = uuidv4();
  const fixedConfigId = uuidv4();
  const profileId = uuidv4();
  const billingCycleId = uuidv4();

  const endDate = shiftDays(opts.endsInDays ?? 0);
  const startDate = shiftDays((opts.endsInDays ?? 0) - 364);
  const renewalTermMonths = opts.renewalTermMonths === undefined ? 12 : opts.renewalTermMonths;
  const newCycleStart = shiftDays((opts.endsInDays ?? 0) + 1);
  const newEndDate = addMonthsMinusADay(newCycleStart, renewalTermMonths ?? 12);
  const noticePeriodDays = opts.noticePeriodDays ?? 30;

  await db('tenants').insert({ tenant, client_name: 'AR Tenant', email: 'ar@test.local', billing_source: 'test' });
  await db('default_billing_settings').insert({
    tenant,
    zero_dollar_invoice_handling: 'normal',
    suppress_zero_dollar_invoices: true,
    default_renewal_mode: opts.tenantDefaultRenewalMode ?? 'manual',
    default_notice_period_days: noticePeriodDays,
    renewal_due_date_action_policy: 'queue_only',
  });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'AR Client' });
  await db('client_billing_profiles').insert({ tenant, billing_profile_id: profileId, client_id: clientId, name: 'AR Profile', is_default: true });
  await db('service_types').insert({ id: typeId, tenant, name: 'AR Type', is_active: true, order_number: 1 });
  await db('service_catalog').insert({
    service_id: serviceId, tenant, service_name: 'Remote Support', custom_service_type_id: typeId,
    billing_method: 'hourly', default_rate: 11000, unit_of_measure: 'hour',
    category_id: null, tax_rate_id: null, item_kind: 'service', is_active: true, is_license: false,
  });
  await db('contracts').insert({
    tenant, contract_id: contractId, contract_name: 'Gold Support', currency_code: 'EUR',
    // owner_client_id is what the client-cadence materializer regenerates against.
    owner_client_id: clientId,
    // contracts.is_template defaults to true, and the shared reactivation writer skips templates.
    is_template: false,
    status: 'active', is_active: true, created_at: `${startDate}T00:00:00Z`,
  });
  if (opts.withLiveDraft) {
    await db('contracts').insert({
      tenant, contract_id: draftContractId, contract_name: 'Gold Support (Renewal Draft)', currency_code: 'EUR',
      is_template: false,
      status: 'draft', is_active: false, renewal_of_contract_id: contractId, created_at: `${startDate}T00:00:00Z`,
    });
  }
  await db('client_contracts').insert({
    tenant, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId,
    start_date: startDate, end_date: endDate, is_active: true,
    status: opts.status ?? 'pending',
    renewal_mode: opts.renewalMode ?? 'auto',
    notice_period_days: noticePeriodDays,
    renewal_term_months: renewalTermMonths,
    use_tenant_renewal_defaults: opts.useTenantDefaults ?? false,
    created_draft_contract_id: opts.withLiveDraft ? draftContractId : null,
    decision_due_date: shiftDays((opts.endsInDays ?? 0) - noticePeriodDays),
    renewal_cycle_start: startDate,
    renewal_cycle_end: endDate,
    renewal_cycle_key: `fixed-term:${endDate}`,
    ...(opts.status === 'snoozed' ? { snoozed_until: shiftDays(10) } : {}),
  });
  await db('contract_lines').insert({
    tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: 'Block Line',
    contract_line_type: 'Hourly', created_at: `${startDate}T00:00:00Z`,
  });
  await db('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: serviceId });
  await db('contract_line_prepaid_blocks').insert({
    tenant, contract_line_id: lineId, block_minutes: 600, block_price: 100000, expiry_months: 12,
    trigger_on_expiry: false, trigger_on_renewal: opts.triggerOnRenewal ?? true, sold_as_service_id: serviceId,
    created_at: `${startDate}T00:00:00Z`,
  });

  // A Fixed recurring line, so the engine case can bill a period of the new term.
  await db('contract_lines').insert({
    tenant, contract_line_id: fixedLineId, contract_id: contractId, contract_line_name: 'Monthly Fee',
    contract_line_type: 'Fixed', billing_frequency: 'monthly', is_active: true,
    custom_rate: 150000, rate_provenance: 'custom', display_order: 1,
    billing_timing: 'advance', cadence_owner: 'client', billing_cycle_alignment: 'start',
    created_at: `${startDate}T00:00:00Z`,
  });
  await db('contract_line_services').insert({ tenant, contract_line_id: fixedLineId, service_id: serviceId, quantity: 1, custom_rate: 150000 });
  await db('contract_line_service_configuration').insert({
    tenant, config_id: fixedConfigId, contract_line_id: fixedLineId, service_id: serviceId,
    configuration_type: 'Fixed', custom_rate: null, quantity: 1,
  });
  await db('contract_line_service_fixed_config').insert({
    tenant, config_id: fixedConfigId, base_rate: 150000, base_rate_basis: 'share',
    pricing_basis: 'bundle', rate_provenance: 'custom',
  });
  // The first billing period of the NEW term: entirely after the old end date.
  await db('client_billing_cycles').insert({
    tenant, billing_cycle_id: billingCycleId, billing_profile_id: profileId, client_id: clientId,
    billing_cycle: 'monthly', period_start_date: newCycleStart,
    period_end_date: shiftDays((opts.endsInDays ?? 0) + 31), effective_date: newCycleStart,
  });

  return {
    clientId, serviceId, contractId, lineId, fixedLineId, billingCycleId, clientContractId,
    endDate, newCycleStart, newEndDate,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  if (!db) return;
  for (const table of [
    'recurring_service_periods', 'hour_block_time_allocations', 'hour_block_audit', 'hour_blocks',
    'contract_line_block_issuances', 'contract_line_prepaid_blocks', 'contract_line_service_fixed_config',
    'contract_line_service_configuration', 'contract_line_services', 'contract_lines',
    'client_billing_cycles', 'client_billing_profiles',
  ]) {
    await db(table).where({ tenant }).delete();
  }
  await db('client_contracts').where({ tenant }).update({ created_draft_contract_id: null });
  await db('audit_logs').where({ tenant }).delete();
  for (const table of ['client_contracts', 'contracts', 'service_catalog', 'service_types', 'clients', 'default_billing_settings', 'tenants']) {
    await db(table).where({ tenant }).delete();
  }
  await db.destroy();
});

const assignment = (clientContractId: string) =>
  db('client_contracts').where({ tenant, client_contract_id: clientContractId }).first();
const issuancesOf = (lineId: string) =>
  db('contract_line_block_issuances').where({ tenant, contract_line_id: lineId });

async function insertBlock(w: World, remaining: number, expiration: string | null) {
  const blockId = uuidv4();
  await db('hour_blocks').insert({
    block_id: blockId, tenant, client_id: w.clientId, service_id: w.serviceId, total_minutes: 600,
    remaining_minutes: remaining, hourly_rate: 10000, purchase_amount: 100000, currency_code: 'EUR',
    status: 'active', purchased_at: shiftDays(-90) + 'T00:00:00Z', source_type: 'contract',
    expiration_date: expiration, contract_line_id: w.lineId, client_contract_id: w.clientContractId,
    service_period_record_id: uuidv4(),
  });
  return blockId;
}

describe.runIf(enabled)('auto-renew extension', () => {
  it.each(['manual', 'none', 'inactive', 'header', 'tenant_default', 'notice', 'term'])('rechecks %s changed while waiting for the billing lock', async (change) => {
    const w = await setup({ endsInDays: change === 'notice' ? 2 : 0,
      useTenantDefaults: change === 'tenant_default', tenantDefaultRenewalMode: 'auto' });
    const holder = await db.transaction();
    const { lockTenantBilling } = await import('@shared/billingClients/billingMutationLock');
    await lockTenantBilling(holder, tenant);
    let scanned!: () => void;
    const scan = new Promise<void>((resolve) => { scanned = resolve; });
    const onResponse = (_response: unknown, query: any) => {
      if (query.sql.includes('"client_contracts" as "cc"') && query.sql.includes('"dbs"')) scanned();
    };
    db.on('query-response', onResponse);
    const pending = runAutoRenewalExtensionPass(db, tenant, shiftDays(0));
    try {
      await scan;
      if (change === 'header') await holder('contracts').where({ tenant, contract_id: w.contractId }).update({ status: 'draft' });
      else if (change === 'tenant_default') await holder('default_billing_settings').where({ tenant }).update({ default_renewal_mode: 'manual' });
      else await holder('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update(
        change === 'inactive' ? { is_active: false } : change === 'notice' ? { notice_period_days: 0 } :
        change === 'term' ? { renewal_term_months: 1 } : { renewal_mode: change });
      await holder.commit();
      const result = await pending;
      expect(result[0].action).toBe(change === 'term' ? 'extended' : 'skipped');
      expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(
        change === 'term' ? addMonthsMinusADay(w.newCycleStart, 1) : w.endDate);
    } finally {
      db.removeListener('query-response', onResponse);
      if (!holder.isCompleted()) await holder.rollback();
      await pending;
    }
  });

  it('emits a decision occurrence for inherited auto with raw mode none', async () => {
    const w = await setup({ useTenantDefaults: true, tenantDefaultRenewalMode: 'auto' });
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update({ renewal_mode: 'none' });
    await runAutoRenewalExtensionPass(db, tenant, shiftDays(0));
    const extended = await assignment(w.clientContractId);
    const due = dateOnly(extended.decision_due_date);
    const { contractRenewalDecisionSource } = await import('../src/lib/dateTriggers/sources/contractRenewalDecision');
    const occurrences = await contractRenewalDecisionSource.findOccurrences(db, tenant, due, due);
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0].payload.renewalMode).toBe('auto');
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ use_tenant_renewal_defaults: false, renewal_mode: 'none' });
    expect(await contractRenewalDecisionSource.findOccurrences(db, tenant, due, due)).toHaveLength(0);
  });

  it('extends the term once on its last day, records a system action, and is a no-op on the next run', async () => {
    const w = await setup();

    await processRenewalQueueHandler({ tenantId: tenant });

    const extended = await assignment(w.clientContractId);
    expect(dateOnly(extended.end_date)).toBe(w.newEndDate);
    expect(dateOnly(extended.renewal_cycle_end)).toBe(w.newEndDate);
    expect(extended.renewal_cycle_key).toBe(`fixed-term:${w.newEndDate}`);
    expect(extended.last_action).toBe('system_auto_renewal_extension');
    expect(extended.last_action_by).toBeNull();
    expect(extended.last_action_at).not.toBeNull();
    expect(String(extended.last_action_note)).toContain(w.newEndDate);
    expect(extended.status).toBe('pending');
    // The assignment's own start date never moves; the rolled term's first day is recorded
    // in renewal_cycle_start, which is what the next term's length is measured from.
    expect(dateOnly(extended.start_date)).not.toBe(w.newCycleStart);
    expect(dateOnly(extended.renewal_cycle_start)).toBe(w.newCycleStart);

    // The new term has service periods to bill.
    const lineIds = await db('contract_lines').where({ tenant, contract_id: w.contractId }).pluck('contract_line_id');
    const periods = await db('recurring_service_periods')
      .where({ tenant })
      .whereIn('obligation_id', lineIds)
      .andWhere('service_period_start', '>=', w.newCycleStart);
    expect(periods.length).toBeGreaterThan(0);

    // A second run changes nothing: the extended term is months outside the window.
    await processRenewalQueueHandler({ tenantId: tenant });
    const second = await assignment(w.clientContractId);
    expect(dateOnly(second.end_date)).toBe(w.newEndDate);
    expect(await issuancesOf(w.lineId)).toHaveLength(1);
  });

  it('keeps a two-day fallback renewal idempotent on repeat runs', async () => {
    const w = await setup({ renewalTermMonths: null });
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ start_date: shiftDays(-1) });
    await runAutoRenewalExtensionPass(db, tenant, w.endDate);
    const first = await assignment(w.clientContractId);
    expect(dateOnly(first.end_date)).toBe(shiftDate(w.endDate, 2));
    await runAutoRenewalExtensionPass(db, tenant, w.endDate);
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(dateOnly(first.end_date));
  });

  it.each([true, false])('schedules a one-day fallback renewal exactly once when its trigger is %s', async (triggerOnRenewal) => {
    const w = await setup({ renewalTermMonths: null, triggerOnRenewal });
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ start_date: w.endDate });
    await runAutoRenewalExtensionPass(db, tenant, w.endDate);
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newCycleStart);
    const first = await issuancesOf(w.lineId);
    expect(first).toHaveLength(triggerOnRenewal ? 1 : 0);
    if (triggerOnRenewal) {
      expect(first[0].trigger_kind).toBe('renewal');
      expect(dateOnly(first[0].due_date)).toBe(w.newCycleStart);
    }
    await runAutoRenewalExtensionPass(db, tenant, w.endDate);
    expect(await issuancesOf(w.lineId)).toEqual(first);
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newCycleStart);
  });

  it('retries a renewal issuance after the pending block is finalized', async () => {
    const w = await setup();
    const blockId = await insertBlock(w, 600, shiftDays(200));
    await db('hour_blocks').where({ tenant, block_id: blockId }).update({ status: 'pending' });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
    expect(await issuancesOf(w.lineId)).toHaveLength(0);
    await db('hour_blocks').where({ tenant, block_id: blockId }).update({ status: 'active' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${w.newCycleStart}T12:00:00Z`));
    await processRenewalQueueHandler({ tenantId: tenant });
    await processRenewalQueueHandler({ tenantId: tenant });
    const issuances = await issuancesOf(w.lineId);
    expect(issuances).toHaveLength(1);
    expect(dateOnly(issuances[0].due_date)).toBe(w.newCycleStart);
  });

  it('issues exactly one renewal block for the new term, due on its first day, and none without the trigger', async () => {
    const w = await setup();
    await processRenewalQueueHandler({ tenantId: tenant });

    const rows = await issuancesOf(w.lineId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger_kind: 'renewal', status: 'scheduled', client_contract_id: w.clientContractId });
    expect(dateOnly(rows[0].due_date)).toBe(w.newCycleStart);

    // Idempotent per (line, assignment, cycle start).
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(await issuancesOf(w.lineId)).toHaveLength(1);
  });

  it('issues no renewal block for a line without trigger_on_renewal', async () => {
    const w = await setup({ triggerOnRenewal: false });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
    expect(await issuancesOf(w.lineId)).toHaveLength(0);
  });

  it.each([
    { startOffset: null, endOffset: -30, expected: 0 },
    { startOffset: null, endOffset: 0, expected: 0 },
    { startOffset: 1, endOffset: null, expected: 0 },
    { startOffset: 0, endOffset: 1, expected: 1 },
    { startOffset: null, endOffset: null, expected: 1 },
  ])('respects the authored prepaid line window on extension and retry: %j', async ({ startOffset, endOffset, expected }) => {
    const w = await setup();
    await db('contract_lines').where({ tenant, contract_line_id: w.lineId }).update({
      start_date: startOffset === null ? null : shiftDate(w.newCycleStart, startOffset),
      end_date: endOffset === null ? null : shiftDate(w.newCycleStart, endOffset),
    });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
    expect(await issuancesOf(w.lineId)).toHaveLength(expected);

    // The next-day maintenance pass also calls the scheduler for the rolled cycle.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${w.newCycleStart}T12:00:00Z`));
    await processRenewalQueueHandler({ tenantId: tenant });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(await issuancesOf(w.lineId)).toHaveLength(expected);
  });

  it('does not purchase a renewal block for an inactive line', async () => {
    const w = await setup();
    await db('contract_lines').where({ tenant, contract_line_id: w.lineId }).update({ is_active: false });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
    expect(await issuancesOf(w.lineId)).toHaveLength(0);
  });

  it.each(['ended', 'deactivated'])('rechecks a line %s before a blocked renewal issuance can be retried', async (change) => {
    const w = await setup();
    const blockId = await insertBlock(w, 600, shiftDays(200));
    await db('hour_blocks').where({ tenant, block_id: blockId }).update({ status: 'pending' });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(await issuancesOf(w.lineId)).toHaveLength(0);
    await db('contract_lines').where({ tenant, contract_line_id: w.lineId })
      .update(change === 'ended' ? { end_date: w.newCycleStart } : { is_active: false });
    await db('hour_blocks').where({ tenant, block_id: blockId }).update({ status: 'active' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${w.newCycleStart}T12:00:00Z`));
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(await issuancesOf(w.lineId)).toHaveLength(0);
  });

  it('never extends a term that already ended: it belongs on the lapsed list, not in this pass', async () => {
    const w = await setup({ endsInDays: -1 });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.endDate);
    expect(await issuancesOf(w.lineId)).toHaveLength(0);
  });

  it('respects a recorded non-renewing decision', async () => {
    const w = await setup({ status: 'non_renewing' });
    await processRenewalQueueHandler({ tenantId: tenant });
    const row = await assignment(w.clientContractId);
    expect(dateOnly(row.end_date)).toBe(w.endDate);
    expect(row.status).toBe('non_renewing');
  });

  it('leaves manual mode to end as it always did', async () => {
    const w = await setup({ renewalMode: 'manual' });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.endDate);
  });

  it('leaves renewal mode none alone', async () => {
    const w = await setup({ renewalMode: 'none' });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.endDate);
  });

  it('extends a contract that only inherits a tenant default of auto', async () => {
    // The stored mode is manual, but the assignment follows the tenant defaults: auto wins.
    const w = await setup({ renewalMode: 'manual', useTenantDefaults: true, tenantDefaultRenewalMode: 'auto' });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
  });

  it('does not extend when the tenant default is manual and the contract follows it', async () => {
    // The mirror image: a stored `auto` the assignment has delegated away.
    const w = await setup({ renewalMode: 'auto', useTenantDefaults: true, tenantDefaultRenewalMode: 'manual' });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.endDate);
  });

  it('extends a snoozed item and wakes it: a snooze defers queue work, it is not a renewal decision', async () => {
    const w = await setup({ status: 'snoozed' });
    await processRenewalQueueHandler({ tenantId: tenant });
    const row = await assignment(w.clientContractId);
    expect(dateOnly(row.end_date)).toBe(w.newEndDate);
    expect(row.status).toBe('pending');
    expect(row.snoozed_until).toBeNull();
  });

  it('keeps renewing and the draft link when a live renewal draft exists', async () => {
    const w = await setup({ status: 'renewing', withLiveDraft: true });
    await processRenewalQueueHandler({ tenantId: tenant });
    const row = await assignment(w.clientContractId);
    expect(dateOnly(row.end_date)).toBe(w.newEndDate);
    expect(row.status).toBe('renewing');
    expect(row.created_draft_contract_id).not.toBeNull();
  });

  it('resets renewing to pending for the new term when no live draft is in hand', async () => {
    const w = await setup({ status: 'renewing' });
    await processRenewalQueueHandler({ tenantId: tenant });
    const row = await assignment(w.clientContractId);
    expect(dateOnly(row.end_date)).toBe(w.newEndDate);
    expect(row.status).toBe('pending');
  });

  it('does not extend before the term\'s last day when the notice period is 0', async () => {
    const w = await setup({ noticePeriodDays: 0, endsInDays: 2 });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.endDate);
  });

  it('extends on the last day when the notice period is 0', async () => {
    const w = await setup({ noticePeriodDays: 0, endsInDays: 0 });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
  });

  it('extends within the three-day lead once the decision date has passed', async () => {
    const w = await setup({ endsInDays: 2, noticePeriodDays: 30 });
    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
  });
});

describe.runIf(enabled)('auto-renew and the prepaid forfeiture pass', () => {
  it('renews for the same length every time, with no renewal_term_months set', async () => {
    const w = await setup({ renewalTermMonths: null });
    const firstTermDays = daysBetween(dateOnly((await assignment(w.clientContractId)).start_date), w.endDate);

    await processRenewalQueueHandler({ tenantId: tenant });
    const second = await assignment(w.clientContractId);
    const secondTermStart = dateOnly(second.renewal_cycle_start);
    const secondTermDays = daysBetween(secondTermStart, dateOnly(second.end_date));
    expect(secondTermStart).toBe(w.newCycleStart);
    expect(secondTermDays).toBe(firstTermDays);

    // The same row one term later: every date shifted so the SECOND term ends today. If the
    // pass measured from start_date instead of the term it is renewing, the third term would
    // come out twice as long.
    const delta = daysBetween(dateOnly(second.end_date), shiftDays(0));
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update({
      start_date: shiftDate(dateOnly(second.start_date), delta),
      end_date: shiftDays(0),
      renewal_cycle_start: shiftDate(secondTermStart, delta),
      renewal_cycle_end: shiftDays(0),
      renewal_cycle_key: `fixed-term:${shiftDays(0)}`,
      decision_due_date: shiftDays(-30),
    });

    await processRenewalQueueHandler({ tenantId: tenant });
    const third = await assignment(w.clientContractId);
    expect(dateOnly(third.renewal_cycle_start)).toBe(shiftDays(1));
    expect(daysBetween(shiftDays(1), dateOnly(third.end_date))).toBe(firstTermDays);
  });

  it('preserves the recorded boundary when a 29-day fallback becomes a calendar month', async () => {
    const w = await setup({ renewalTermMonths: null });
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update({
      start_date: '2026-01-01', end_date: '2026-01-29',
      renewal_cycle_start: '2026-01-01', renewal_cycle_end: '2026-01-29',
      renewal_cycle_key: 'fixed-term:2026-01-29',
    });
    for (const [businessDate, start, end] of [
      ['2026-01-29', '2026-01-30', '2026-02-27'],
      ['2026-02-27', '2026-02-28', '2026-03-27'],
      ['2026-03-27', '2026-03-28', '2026-04-27'],
    ]) {
      expect(await runAutoRenewalExtensionPass(db, tenant, businessDate)).toEqual([
        expect.objectContaining({ action: 'extended', newEndDate: end }),
      ]);
      const row = await assignment(w.clientContractId);
      expect(dateOnly(row.renewal_cycle_start)).toBe(start);
      expect(dateOnly(row.start_date)).toBe('2026-01-01');
      expect(await runAutoRenewalExtensionPass(db, tenant, businessDate)).toEqual([]);
    }
  });

  // Two renewals were covered; the third is where a term that measured itself from the
  // assignment start instead of the term that is ending would already have drifted (12, then
  // 24, then 48 months). Driven by the pass's own business date, so the row's dates are moved
  // only by the pass and the case does not depend on today's calendar.
  it('renews a 12-month assignment three times running, 12 months each time', async () => {
    const w = await setup({ renewalTermMonths: null });
    const firstTerm = { start: '2026-01-01', end: '2026-12-31' };
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update({
      start_date: firstTerm.start,
      end_date: firstTerm.end,
      renewal_cycle_start: firstTerm.start,
      renewal_cycle_end: firstTerm.end,
      renewal_cycle_key: `fixed-term:${firstTerm.end}`,
      decision_due_date: '2026-12-01',
    });

    const terms = [
      { businessDate: '2026-12-31', start: '2027-01-01', end: '2027-12-31' },
      { businessDate: '2027-12-31', start: '2028-01-01', end: '2028-12-31' },
      { businessDate: '2028-12-31', start: '2029-01-01', end: '2029-12-31' },
    ];
    for (const term of terms) {
      const outcomes = await runAutoRenewalExtensionPass(db, tenant, term.businessDate);
      expect(outcomes, `renewal on ${term.businessDate}`).toEqual([
        expect.objectContaining({
          clientContractId: w.clientContractId,
          action: 'extended',
          newEndDate: term.end,
          termMonths: 12,
        }),
      ]);
      const row = await assignment(w.clientContractId);
      expect(dateOnly(row.renewal_cycle_start)).toBe(term.start);
      expect(dateOnly(row.end_date)).toBe(term.end);
      // The assignment start never moves, and no stored term figure appears out of nowhere.
      expect(dateOnly(row.start_date)).toBe(firstTerm.start);
      expect(row.renewal_term_months).toBeNull();
    }

    // Three renewals, three audit rows, each naming the term it rolled into.
    const audits = await db('audit_logs')
      .where({ tenant, operation: 'contract_auto_renewal_extension', record_id: w.clientContractId })
      .orderBy('timestamp', 'asc');
    expect(audits).toHaveLength(3);
  });

  // The queue has to show the renewal that is coming BEFORE it happens, and keep showing the
  // next one after an extension: "Auto-renews <date> · N mo" reads from these three fields.
  // This is the one case here that loads a 'use server' action, so it needs the server test
  // config (the workspace-db lane this suite runs in) where next/next-auth are stubbed and
  // inlined; run package-locally with packages/jobs/vitest.config.ts and only it fails, on
  // next-auth's import of 'next/server'.
  it('shows the next auto-renewal in the queue after an extension', async () => {
    const w = await setup({ renewalTermMonths: 1, noticePeriodDays: 0 });
    const { listRenewalQueueRows } = await import('@alga-psa/billing/actions/renewalsQueueActions');

    const before: any = await listRenewalQueueRows();
    const beforeRow = before.rows.find((row: any) => row.client_contract_id === w.clientContractId);
    expect(beforeRow).toMatchObject({
      contract_type: 'fixed-term',
      effective_renewal_mode: 'auto',
      end_date: w.endDate,
      auto_renews_on: w.newCycleStart,
      auto_renews_until: w.newEndDate,
      renewal_term_months: 1,
    });

    await processRenewalQueueHandler({ tenantId: tenant });
    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);

    const after: any = await listRenewalQueueRows();
    const afterRow = after.rows.find((row: any) => row.client_contract_id === w.clientContractId);
    const termAfter = addMonthsMinusADay(shiftDate(w.newEndDate, 1), 1);
    expect(afterRow).toMatchObject({
      contract_type: 'fixed-term',
      effective_renewal_mode: 'auto',
      end_date: w.newEndDate,
      // The label now names the term the extension rolled into, not the one it left.
      auto_renews_on: shiftDate(w.newEndDate, 1),
      auto_renews_until: termAfter,
      renewal_term_months: 1,
    });
  });

  it('extends even when a contract list read has already flipped the header to expired', async () => {
    const w = await setup();
    // Contract.getAll derives `expired` as soon as end_date < now, which is already true on
    // the term's last day: an ordinary page load must not be able to stop a renewal.
    await db('contracts').where({ tenant, contract_id: w.contractId }).update({ status: 'expired' });

    await processRenewalQueueHandler({ tenantId: tenant });

    expect(dateOnly((await assignment(w.clientContractId)).end_date)).toBe(w.newEndDate);
    const header = await db('contracts').where({ tenant, contract_id: w.contractId }).first('status');
    expect(header.status).toBe('active');
  });

  it('leaves a durable record of the extension, and announces it', async () => {
    const w = await setup();
    const { publishWorkflowEvent, publishNonCatalogWorkflowEvent } = await import('@alga-psa/event-bus/publishers');

    await processRenewalQueueHandler({ tenantId: tenant });

    // The work item's last_action* fields are a single slot the next action overwrites; this
    // row is append-only, so "the system renewed this term from X to Y" survives.
    const audits = await db('audit_logs')
      .where({ tenant, operation: 'contract_auto_renewal_extension', record_id: w.clientContractId });
    expect(audits).toHaveLength(1);
    expect(audits[0].user_id).toBeNull();
    const changed = typeof audits[0].changed_data === 'string' ? JSON.parse(audits[0].changed_data) : audits[0].changed_data;
    expect(changed.end_date).toEqual({ previous: w.endDate, new: w.newEndDate });
    const details = typeof audits[0].details === 'string' ? JSON.parse(audits[0].details) : audits[0].details;
    expect(details).toMatchObject({ actor: 'system', job: 'process-renewal-queue', contract_id: w.contractId });

    // The same two events a person moving the end date by hand publishes.
    expect(vi.mocked(publishWorkflowEvent)).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'CONTRACT_UPDATED',
      idempotencyKey: `contract_auto_renewed:${w.clientContractId}:${w.newEndDate}`,
    }));
    expect(vi.mocked(publishNonCatalogWorkflowEvent)).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'CLIENT_CONTRACT_UPDATED',
    }));
  });

  it('keeps a block with minutes left across the term boundary whichever job runs first', async () => {
    const w = await setup();
    const blockId = await insertBlock(w, 120, shiftDays(200));

    // Last day of the term, forfeiture first.
    await expiredHourBlocksHandler({ tenantId: tenant });
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).status).toBe('active');
    await processRenewalQueueHandler({ tenantId: tenant });
    expect((await db('hour_blocks').where({ tenant, block_id: blockId }).first()).status).toBe('active');

    // Advance the tenant business date, not just the order of calls on the same day.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${w.newCycleStart}T12:00:00Z`));
    await expiredHourBlocksHandler({ tenantId: tenant });
    await processRenewalQueueHandler({ tenantId: tenant });
    await processRenewalQueueHandler({ tenantId: tenant });
    await expiredHourBlocksHandler({ tenantId: tenant });

    const block = await db('hour_blocks').where({ tenant, block_id: blockId }).first();
    expect(block.status).toBe('active');
    expect(block.remaining_minutes).toBe(120);
    expect(await db('hour_block_audit').where({ tenant, type: 'contract_end_expiration' })).toHaveLength(0);
  });

  it('runs the renewal pass first without losing the block when the forfeiture pass follows', async () => {
    const w = await setup();
    const blockId = await insertBlock(w, 90, shiftDays(200));

    await processRenewalQueueHandler({ tenantId: tenant });
    await expiredHourBlocksHandler({ tenantId: tenant });

    const block = await db('hour_blocks').where({ tenant, block_id: blockId }).first();
    expect(block.status).toBe('active');
    expect(block.remaining_minutes).toBe(90);
  });
});
