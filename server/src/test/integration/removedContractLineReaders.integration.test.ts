/**
 * Work logged after a contract line was removed, and what still counts that line
 * (alga-2026-0003741). Nothing bills an inactive line, so a time or usage reader that
 * picks one hides the work, and a valuation that includes one overstates the contract.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createContractLineFixture, dayFromToday, type ContractLineFixture } from '../../../test-utils/contractLineFixtures';
import { ensureDefaultBillingProfile } from '../../../test-utils/billingProfileTestHelpers';

const TIMEOUT = 240_000;
const userId = uuidv4();
let db: Knex;
let fixture: ContractLineFixture;
const user = () => ({ user_id: userId, tenant: fixture.tenant, user_type: 'internal', roles: [{ role_name: 'Admin' }] });

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: db, tenant: fixture.tenant })),
  withTransaction: vi.fn(async (knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
    (knex as any).isTransaction ? callback(knex as Knex.Transaction) : knex.transaction(callback)),
  requireTenantId: vi.fn(async () => fixture.tenant),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) => action(user(), { tenant: fixture.tenant }, ...args),
}));
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../test-utils/authModuleMock');
  const { withAuth } = await import('@alga-psa/auth/withAuth');
  return { ...createAuthModuleMock(), withAuth, hasPermission: async () => true, localizeActionError: async <T>(result: T) => result };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
// Workflow time entry asks for ticket permissions here. The real check resolves roles through `runWithTenant`,
// which the db mock above turns into a pass-through.
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/clientScopeAuthorization')>()),
  createClientScopeContext: async () => ({ permits: async () => true }),
}));

import { detectRecurringApprovalBlockers } from '@alga-psa/billing/actions/recurringApprovalBlockers';
import { fetchStrandedArrearsOnlyLineGaps } from '@alga-psa/billing/actions/arrearsOnlyLineGaps';
import { getLateApprovedHourlyTime } from '@alga-psa/billing/actions/billingAndTax';
import { getContractOverview, getContractSummary } from '@alga-psa/billing/actions/contractActions';
import { getDetailedContractLines } from '@alga-psa/billing/actions/contractLineMappingActions';
import { getBucketUsageReport } from '@alga-psa/billing/actions/contractReportActions';
import { assignContractLineToUnresolvedItem, getUnresolvedChargeReview } from '@alga-psa/billing/actions/unresolvedChargeActions';
import { getEligibleContractLines as billingPicker } from '@alga-psa/billing/lib/contractLineDisambiguation';
import { reconcileWindowAttribution } from '@alga-psa/billing/lib/billing/contractLineAttributionWriter';
import { getEligibleContractLines as schedulingPicker } from '@alga-psa/scheduling/lib/contractLineDisambiguation';
import { getAvailableServicesForClient } from '@alga-psa/client-portal/services/availabilityService';
import { queryClientPrepaidPeriod } from '@alga-psa/reporting/lib/clientMetrics/clientPrepaidPeriod';
import { readClientBucketPools } from '@alga-psa/reporting/lib/clientMetrics/readClientBucketPools';
import { ReportEngine } from '@alga-psa/reporting/lib/reports/core/ReportEngine';
import { contractRevenueReport } from '@alga-psa/reporting/lib/reports/definitions/contracts/revenue';
import { contractExpirationReport } from '@alga-psa/reporting/lib/reports/definitions/contracts/expiration';
import { resolveBucketDraw } from '@alga-psa/shared/billingClients/bucketUsageService';
import {
  getContractMonthlyFixedValuesByContract,
  getContractMonthlyValuesByAssignment,
} from '@alga-psa/shared/billingClients/contractMonthlyValue';
import { isServiceApplicableToClient } from '@alga-psa/shared/billingClients/defaultTimeEntryServiceValidation';
import { queryClientHourBlockBalances } from '@alga-psa/shared/billingClients/hourBlockReadQueries';
import {
  allocateTimeEntryDetailed,
  getContractLineCoverageForClient,
  getEligibleContractLineIdsForServiceAtDate,
  reconcileClientAllocations,
  reconcileLineAllocations,
} from '@alga-psa/shared/billingClients/hourBlockService';
import { createWorkflowTimeEntry } from '@alga-psa/shared/workflow/runtime/actions/businessOperations/timeDomain';
import { simulateContractScenario, snapshotContractToScenario } from '@ee/lib/billing/simulator';
import { ContractLineService } from '@/lib/api/services/ContractLineService';
import { getEligibleContractLines as serverPicker } from '@/lib/utils/contractLineDisambiguation';

const today = dayFromToday(0);
const table = (name: string) => fixture.table(name) as Knex.QueryBuilder<any, any>;
const remove = (lineId: string) =>
  new ContractLineService().unassignPlanFromClient(lineId, { tenant: fixture.tenant, userId, user: user() } as any);
const inTransaction = <T>(work: (trx: Knex.Transaction) => Promise<T>) => db.transaction(work);

beforeAll(async () => {
  db = await createTestDbConnection();
}, TIMEOUT);

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.destroy();
});

let clientId: string;
let contractId: string;
let clientContractId: string;
let serviceId: string;

beforeEach(async () => {
  fixture = await createContractLineFixture(db);
  vi.spyOn(ContractLineService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: db, tenant: fixture.tenant }));
  await table('users').insert({
    tenant: fixture.tenant, user_id: userId, username: `readers-${fixture.tenant}`, email: `${fixture.tenant}@example.com`,
    hashed_password: 'x', first_name: 'Removed', last_name: 'Line', user_type: 'internal', is_inactive: false,
  });
  clientId = await fixture.client();
  ({ contractId, clientContractId } = await fixture.contract(clientId));
  serviceId = await fixture.service('hour');
}, TIMEOUT);

/** A line of the contract that covers the service. */
async function coveringLine(overrides: Record<string, unknown> = {}): Promise<string> {
  const lineId = await fixture.line(contractId, { contract_line_type: 'Hourly', billing_timing: 'arrears', ...overrides });
  await table('contract_line_services').insert({ tenant: fixture.tenant, contract_line_id: lineId, service_id: serviceId });
  return lineId;
}

async function ticket(): Promise<string> {
  const ticketId = uuidv4();
  await table('tickets').insert({
    tenant: fixture.tenant, ticket_id: ticketId, ticket_number: ticketId.slice(0, 8), title: 'Ticket', client_id: clientId,
  });
  return ticketId;
}

async function logThroughWorkflow(ticketId: string): Promise<string | null> {
  const entry = await inTransaction((trx) => createWorkflowTimeEntry({
    trx, tenantId: fixture.tenant, actorUserId: userId,
    input: {
      user_id: userId, start: `${today}T09:00:00.000Z`, duration_minutes: 60, service_id: serviceId,
      link: { type: 'ticket', id: ticketId }, attach_to_timesheet: false,
    },
  }));
  return (await table('time_entries').where({ entry_id: entry.entry_id }).first('contract_line_id')).contract_line_id;
}

/** An hour logged today on a client ticket, saved without a contract line. */
async function unassignedTime(approval_status: string): Promise<string> {
  const entryId = uuidv4();
  await table('time_entries').insert({
    tenant: fixture.tenant, entry_id: entryId, user_id: userId, work_item_id: await ticket(), work_item_type: 'ticket',
    service_id: serviceId, start_time: `${today}T09:00:00.000Z`, end_time: `${today}T10:00:00.000Z`, work_date: today,
    work_timezone: 'UTC', billable_duration: 60, approval_status, invoiced: false,
  });
  return entryId;
}

/** Each place that picks the line for new work: the lines it offers for the service today. */
const pickers: Array<[string, () => Promise<string[]>]> = [
  ['time entry form, save and REST', async () => (await schedulingPicker(db, fixture.tenant, clientId, serviceId, today)).map((line) => line.client_contract_line_id)],
  ['usage records and charge review', async () => (await billingPicker(db, fixture.tenant, clientId, serviceId, today)).map((line) => line.client_contract_line_id)],
  ['server helper', async () => (await serverPicker(db, fixture.tenant, clientId, serviceId)).map((line) => line.client_contract_line_id)],
  ['workflow time entry', async () => [await logThroughWorkflow(await ticket())].filter((id): id is string => id !== null)],
  ['hour block burn', () => inTransaction((trx) => getEligibleContractLineIdsForServiceAtDate(trx, fixture.tenant, clientId, serviceId, today))],
  ['hour block coverage', async () => (await getContractLineCoverageForClient(db, fixture.tenant, clientId, { serviceIds: [serviceId], today }))
    .flatMap((service) => service.lines.map((line) => line.contract_line_id))],
];

describe('work logged after a contract line was removed', () => {
  it.each(pickers)('%s stops offering the removed line and offers the one that is left', async (_name, offered) => {
    const removed = await coveringLine();
    expect(await offered()).toEqual([removed]);

    await remove(removed);
    expect(await offered()).toEqual([]);

    const replacement = await coveringLine();
    expect(await offered()).toEqual([replacement]);
  }, TIMEOUT);

  it('invoice generation leaves the time without a line, so the charge review lists it', async () => {
    const removed = await coveringLine();
    await remove(removed);
    const entryId = await unassignedTime('APPROVED');
    const window = { windowStart: today, windowEnd: dayFromToday(1) };

    await inTransaction((trx) => reconcileWindowAttribution({ trx, tenant: fixture.tenant, clientId, ...window }));

    expect(await table('time_entries').where({ entry_id: entryId }).first()).toMatchObject({
      contract_line_id: null, contract_line_source: 'unresolved', contract_line_unresolved_reason: 'no_match',
    });
    expect(await getUnresolvedChargeReview({ clientId, ...window })).toMatchObject([
      { recordId: entryId, reason: 'no_match', eligibleContractLines: [] },
    ]);
    // A review opened before the removal may still name the line.
    expect(await assignContractLineToUnresolvedItem({ kind: 'time_entry', recordId: entryId, contractLineId: removed })).toHaveProperty('actionError');
  }, TIMEOUT);

  it('unapproved time belongs to the line that is left, so it holds back the invoice of that line', async () => {
    const removed = await coveringLine();
    const left = await coveringLine();
    await unassignedTime('SUBMITTED');
    const blockers = async () => (await detectRecurringApprovalBlockers({
      knex: db, tenant: fixture.tenant,
      rows: [{
        executionIdentityKey: 'left', clientId, contractLineId: left, servicePeriodStart: today, servicePeriodEnd: dayFromToday(1),
      } as any],
    })).get('left') ?? 0;
    expect(await blockers()).toBe(0);
    await remove(removed);
    expect(await blockers()).toBe(1);
  }, TIMEOUT);

  it('the service is no longer covered as a client default or for a portal booking', async () => {
    const removed = await coveringLine();
    const covered = async () => [
      await isServiceApplicableToClient(db, fixture.tenant, clientId, serviceId, today),
      (await getAvailableServicesForClient(fixture.tenant, clientId)).some((service: any) => service.service_id === serviceId),
    ];
    expect(await covered()).toEqual([true, true]);
    await remove(removed);
    expect(await covered()).toEqual([false, false]);
  }, TIMEOUT);

  it('no new time draws on the bucket of the removed line, but time pinned to it can still be reversed', async () => {
    const removed = await coveringLine();
    const bucket_id = uuidv4();
    await table('contract_line_buckets').insert({ tenant: fixture.tenant, bucket_id, contract_line_id: removed, total_minutes: 600 });
    await table('contract_line_bucket_services').insert({
      tenant: fixture.tenant, bucket_id, contract_line_id: removed, service_id: serviceId,
    });
    const other = await coveringLine();
    const draw = (lineId?: string) => inTransaction((trx) =>
      resolveBucketDraw(trx, clientId, serviceId, `${today}T09:00:00.000Z`, lineId, fixture.tenant));
    expect(await draw(other)).toMatchObject({ contractLineId: removed });
    const [from, to] = [new Date(Date.now() + 40 * 86_400_000), new Date(Date.now() + 45 * 86_400_000)];
    const laterAllowances = () => queryClientPrepaidPeriod(db, fixture.tenant, clientId, {
      from, to, fromDay: dayFromToday(40), toDay: dayFromToday(45),
    } as any);
    expect(await getBucketUsageReport()).toHaveLength(1);
    expect(await readClientBucketPools(db, fixture.tenant, clientId, today)).toHaveLength(1);
    expect((await laterAllowances()).length).toBeGreaterThan(0);

    await remove(removed);

    expect(await draw()).toBeNull();
    expect(await draw(other)).toBeNull();
    expect(await draw(removed)).toMatchObject({ contractLineId: removed });
    expect(await getBucketUsageReport()).toEqual([]);
    expect(await readClientBucketPools(db, fixture.tenant, clientId, today)).toEqual([]);
    expect(await laterAllowances()).toEqual([]);
  }, TIMEOUT);
});

describe('paid prepaid hours left on a removed contract line', () => {
  const tomorrow = dayFromToday(1);
  async function hours(contract_line_id: string | null, minutes: number, overrides: Record<string, unknown> = {}): Promise<string> {
    const block_id = uuidv4();
    await table('hour_blocks').insert({
      tenant: fixture.tenant, block_id, client_id: clientId, service_id: serviceId, total_minutes: minutes, remaining_minutes: minutes,
      hourly_rate: 10_000, purchase_amount: 100_000, currency_code: 'USD', status: 'active', purchased_at: new Date().toISOString(),
      contract_line_id, client_contract_id: contract_line_id && clientContractId,
      source_type: contract_line_id ? 'contract' : 'purchase', service_period_record_id: contract_line_id && uuidv4(),
      ...overrides,
    });
    return block_id;
  }
  async function prepaidLine(): Promise<string> {
    const lineId = await coveringLine();
    await table('contract_line_prepaid_blocks').insert({
      tenant: fixture.tenant, contract_line_id: lineId, block_minutes: 600, block_price: 100_000,
    });
    return lineId;
  }
  /** Saves an hour of work without a line and draws it, as the time entry save does. */
  async function work(): Promise<string> {
    const entryId = await unassignedTime('APPROVED');
    const entry = await table('time_entries').where({ entry_id: entryId }).first();
    await inTransaction((trx) => allocateTimeEntryDetailed(trx, fixture.tenant, clientId, entry));
    return entryId;
  }
  const drawn = async (time_entry_id: string) => Object.fromEntries(
    (await table('hour_block_time_allocations').where({ time_entry_id })).map((row: any) => [row.block_id, Number(row.minutes)]));
  const portalMinutes = async () => (await queryClientHourBlockBalances(db, fixture.tenant, clientId, today))
    .reduce((sum, row) => sum + Number(row.remaining_minutes), 0);

  it('keep covering work that no other line covers, and the re-draws leave them there', async () => {
    const removed = await prepaidLine();
    const block = await hours(removed, 90, { expiration_date: tomorrow });
    const before = await work();
    await remove(removed);

    const after = await work();

    const expectDraws = async () => {
      expect(await drawn(before)).toEqual({ [block]: 60 });
      expect(await drawn(after)).toEqual({ [block]: 30 });
      expect(await portalMinutes()).toBe(0);
    };
    // Entries of one day are re-drawn in id order, so make the first one the older.
    await table('time_entries').where({ entry_id: before }).update({ start_time: `${today}T08:00:00.000Z` });
    await expectDraws();
    await inTransaction((trx) => reconcileClientAllocations(trx, fixture.tenant, clientId));
    await expectDraws();
    // What the nightly expiry does once the last day has passed.
    await table('hour_blocks').where({ block_id: block }).update({ status: 'expired' });
    await inTransaction((trx) => reconcileLineAllocations(trx, fixture.tenant, removed));
    await expectDraws();
  }, TIMEOUT);

  it('are drawn together with ad-hoc hours, the soonest to expire first', async () => {
    const removed = await prepaidLine();
    const [adhoc, left] = [await hours(null, 600), await hours(removed, 45, { expiration_date: tomorrow })];
    await remove(removed);
    const entryId = await work();
    expect(await drawn(entryId)).toEqual({ [left]: 45, [adhoc]: 15 });
    await inTransaction((trx) => reconcileLineAllocations(trx, fixture.tenant, removed));
    expect(await drawn(entryId)).toEqual({ [left]: 45, [adhoc]: 15 });
  }, TIMEOUT);

  it('are not drawn while unpaid, for a service the line did not cover, or when an active line covers the work', async () => {
    const removed = await prepaidLine();
    const block = await hours(removed, 600, { status: 'pending', purchased_at: null });
    await remove(removed);
    expect(await drawn(await work())).toEqual({});

    await table('hour_blocks').where({ block_id: block }).update({ status: 'active' });
    const covered = serviceId;
    serviceId = await fixture.service('hour');
    expect(await drawn(await work())).toEqual({});

    serviceId = covered;
    await coveringLine();
    expect(await drawn(await work())).toEqual({});
  }, TIMEOUT);

  it('stay with the line while it is active: work of no line cannot draw them', async () => {
    const line = await prepaidLine();
    await prepaidLine();
    await hours(line, 600);
    // Two active lines cover the service, so the work belongs to neither.
    expect(await drawn(await work())).toEqual({});
  }, TIMEOUT);
});

describe('work logged before a contract line was removed', () => {
  const lastMonth = dayFromToday(-30);
  async function assignedTime(contract_line_id: string, billable_duration: number, service_id = serviceId): Promise<string> {
    const entryId = uuidv4();
    await table('time_entries').insert({
      tenant: fixture.tenant, entry_id: entryId, user_id: userId, work_item_id: await ticket(), work_item_type: 'ticket',
      service_id, start_time: `${lastMonth}T09:00:00.000Z`, end_time: `${lastMonth}T19:00:00.000Z`, work_date: lastMonth,
      work_timezone: 'UTC', billable_duration, approval_status: 'APPROVED', invoiced: false, contract_line_id,
    });
    return entryId;
  }
  const configure = async (contract_line_id: string, service_id: string, configuration_type: string): Promise<string> => {
    const config_id = uuidv4();
    await table('contract_line_service_configuration').insert({
      tenant: fixture.tenant, config_id, contract_line_id, service_id, configuration_type, quantity: 1,
    });
    return config_id;
  };
  const notBilled = async () => ((await getLateApprovedHourlyTime({ clientId })) as any[]).map((notice) =>
    [notice.recordId, notice.kind, notice.quantity, notice.workDate, notice.disposition]);

  it('is listed as not billed until the line is active again', async () => {
    const removed = await coveringLine();
    const storage = await fixture.service('GB');
    const total = await fixture.service('GB');
    await configure(removed, storage, 'Usage');
    const config_id = await configure(removed, total, 'Usage');
    const entryId = await assignedTime(removed, 600);
    const [usage_id, period_total_id] = [uuidv4(), uuidv4()];
    await table('usage_tracking').insert({
      tenant: fixture.tenant, usage_id, client_id: clientId, service_id: storage, contract_line_id: removed,
      usage_date: `${lastMonth}T00:00:00.000Z`, quantity: 5, invoiced: false,
    });
    await table('usage_period_totals').insert({
      tenant: fixture.tenant, period_total_id, client_id: clientId, client_contract_line_id: removed, service_id: total,
      config_id, period_start: lastMonth, period_end: dayFromToday(-1), quantity: 7,
    });
    // Work of a line that is still active is not reported here.
    await assignedTime(await coveringLine(), 60);
    expect(await notBilled()).toEqual([]);

    await remove(removed);
    expect((await notBilled()).sort()).toEqual([
      [entryId, 'time', 600, lastMonth, 'line_inactive'],
      [usage_id, 'usage', 5, lastMonth, 'line_inactive'],
      [period_total_id, 'usage', 7, lastMonth, 'line_inactive'],
    ].sort());

    await new ContractLineService().setPlanActivation(removed, { is_active: true } as any, { tenant: fixture.tenant, userId, user: user() } as any);
    expect(await notBilled()).toEqual([]);
  }, TIMEOUT);

  it('is left out when the line never charged for it', async () => {
    const removed = await coveringLine();
    // Prepaid: a block covers 45 of these 60 minutes, and all of the other entry.
    const [partly, covered] = [await assignedTime(removed, 60), await assignedTime(removed, 30)];
    const block_id = uuidv4();
    await table('hour_blocks').insert({
      tenant: fixture.tenant, block_id, client_id: clientId, service_id: serviceId, total_minutes: 75, remaining_minutes: 0,
      hourly_rate: 10_000, purchase_amount: 10_000, currency_code: 'USD', status: 'active', purchased_at: new Date().toISOString(),
    });
    for (const [time_entry_id, minutes] of [[partly, 45], [covered, 30]]) {
      await table('hour_block_time_allocations').insert({ tenant: fixture.tenant, block_id, time_entry_id, minutes });
    }
    // Fixed fee: time on the line is part of the fee.
    const fixedLine = await coveringLine({ contract_line_type: 'Fixed' });
    await configure(fixedLine, serviceId, 'Fixed');
    await assignedTime(fixedLine, 60);
    // Bucket: the invoice of the period settled its hours; those of an uninvoiced period are still open.
    const [settled, open] = [await coveringLine(), await coveringLine()];
    for (const contract_line_id of [settled, open]) {
      await table('contract_line_buckets').insert({
        tenant: fixture.tenant, bucket_id: uuidv4(), contract_line_id, total_minutes: 600, covers_all_services: true,
      });
    }
    await assignedTime(settled, 60);
    const pooled = await assignedTime(open, 60);
    const invoiceId = await fixture.invoice(clientId, settled, { start: dayFromToday(-40), end: dayFromToday(-20), status: 'sent' });
    const charge = await table('invoice_charges').where({ invoice_id: invoiceId }).first('item_id');
    const detail = await table('invoice_charge_details').where({ item_id: charge.item_id }).first('item_detail_id');
    await legacyPeriod(settled, {
      lifecycle_state: 'billed', due_position: 'arrears', invoice_id: invoiceId, invoice_charge_id: charge.item_id,
      invoice_charge_detail_id: detail.item_detail_id, invoice_linked_at: new Date().toISOString(),
    });

    for (const line of [removed, fixedLine, settled, open]) await remove(line);

    expect((await notBilled()).sort()).toEqual([
      [partly, 'time', 15, lastMonth, 'line_inactive'],
      [pooled, 'time', 60, lastMonth, 'line_inactive'],
    ].sort());
  }, TIMEOUT);

  it('raises no "Fix all" gap for a retired period of the removed line', async () => {
    const removed = await coveringLine();
    await legacyPeriod(removed, { lifecycle_state: 'superseded', due_position: 'advance', reason_code: 'hourly_usage_arrears_repair' });
    expect(await fetchStrandedArrearsOnlyLineGaps(db, fixture.tenant)).toHaveLength(1);
    await remove(removed);
    expect(await fetchStrandedArrearsOnlyLineGaps(db, fixture.tenant)).toEqual([]);
  }, TIMEOUT);

  /** A service period around last month's work. */
  async function legacyPeriod(obligation_id: string, state: Record<string, unknown>): Promise<void> {
    const [start, end] = [dayFromToday(-40), dayFromToday(-20)];
    await table('recurring_service_periods').insert({
      tenant: fixture.tenant, record_id: uuidv4(), schedule_key: `test:${obligation_id}`, period_key: `${start}:${end}`, revision: 1,
      obligation_id, charge_family: 'hourly', cadence_owner: 'client', service_period_start: start, service_period_end: end,
      invoice_window_start: start, invoice_window_end: end, provenance_kind: 'generated', source_rule_version: 'test',
      reason_code: 'initial_materialization', source_run_key: 'test', ...state,
    });
  }
});

describe('the value of a contract after a line was removed', () => {
  const fixed = (custom_rate: number) =>
    fixture.line(contractId, { contract_line_type: 'Fixed', billing_timing: 'advance', custom_rate });
  const metric = async (report: typeof contractRevenueReport, id: string) =>
    Number(((await ReportEngine.execute(report, { today, in_90_days: dayFromToday(90) }, {}, fixture.tenant)).metrics as any)[id]?.raw ?? 0);

  it('leaves the line out of every monthly value', async () => {
    await table('client_contracts').where({ client_contract_id: clientContractId }).update({ end_date: dayFromToday(60) });
    const removed = await fixed(10_000);
    await fixed(2_500);
    const values = async () => [
      (await getContractMonthlyFixedValuesByContract(db, fixture.tenant, [contractId])).get(contractId)?.monthlyValueCents,
      (await getContractMonthlyValuesByAssignment(db, fixture.tenant, [clientContractId])).get(clientContractId)?.monthlyValueCents,
      ((await getContractOverview(contractId)) as any).totalEstimatedMonthlyValue,
      await metric(contractRevenueReport, 'total_monthly_revenue'),
      await metric(contractExpirationReport, 'expiring_contracts_revenue'),
    ];
    // The header and the overview of the contract page show this count side by side.
    const lineCounts = async () => [
      ((await getContractSummary(contractId)) as any).contractLineCount,
      ((await getContractOverview(contractId)) as any).contractLines.filter((line: any) => line.is_active).length,
    ];
    expect(await values()).toEqual([12_500, 12_500, 12_500, 12_500, 12_500]);
    expect(await lineCounts()).toEqual([2, 2]);

    await remove(removed);
    expect(await values()).toEqual([2_500, 2_500, 2_500, 2_500, 2_500]);
    expect(await lineCounts()).toEqual([1, 1]);
  }, TIMEOUT);

  // The client bills monthly, its default profile quarterly: the 9 000 line charges once a quarter.
  it("spreads a line over its billing profile's cycle in every monthly value", async () => {
    await table('client_contracts').where({ client_contract_id: clientContractId }).update({ end_date: dayFromToday(60) });
    await fixed(9_000);
    await table('clients').where({ client_id: clientId }).update({ billing_cycle: 'monthly' });
    await ensureDefaultBillingProfile({ db, tenantId: fixture.tenant }, clientId);
    await table('client_billing_profiles').where({ client_id: clientId, is_default: true }).update({ billing_cycle: 'quarterly' });
    expect([
      (await getContractMonthlyFixedValuesByContract(db, fixture.tenant, [contractId])).get(contractId)?.monthlyValueCents,
      (await getContractMonthlyValuesByAssignment(db, fixture.tenant, [clientContractId])).get(clientContractId)?.monthlyValueCents,
      ((await getContractOverview(contractId)) as any).totalEstimatedMonthlyValue,
      await metric(contractRevenueReport, 'total_monthly_revenue'),
      await metric(contractExpirationReport, 'expiring_contracts_revenue'),
    ]).toEqual([3_000, 3_000, 3_000, 3_000, 3_000]);
  }, TIMEOUT);

  it('leaves the line out of simulated invoices and keeps its pricing schedule', async () => {
    const billed = async (custom_rate: number): Promise<string> => {
      const lineId = await fixed(custom_rate);
      const [service_id, config_id] = [await fixture.service(), uuidv4()];
      await table('contract_line_services').insert({ tenant: fixture.tenant, contract_line_id: lineId, service_id });
      await table('contract_line_service_configuration').insert({
        tenant: fixture.tenant, config_id, contract_line_id: lineId, service_id, configuration_type: 'Fixed', quantity: 1,
      });
      await table('contract_line_service_fixed_config').insert({ tenant: fixture.tenant, config_id });
      return lineId;
    };
    const removed = await billed(10_000);
    const kept = await billed(5_000);
    await table('contract_pricing_schedules').insert({
      tenant: fixture.tenant, schedule_id: uuidv4(), contract_id: contractId, contract_line_id: removed,
      effective_date: '2026-01-01', custom_rate: 10_000,
    });
    const simulate = async () => {
      const scenario = await snapshotContractToScenario(db, fixture.tenant, { contractId, clientContractId });
      const { periods, diagnostics } = await simulateContractScenario(db, fixture.tenant, scenario);
      expect(diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(periods.length).toBeGreaterThan(1);
      return {
        lines: Object.fromEntries(scenario.lines.map((line) => [line.key, line.is_active])),
        scheduledLines: scenario.pricing_schedules.map((schedule) => schedule.contract_line_key),
        // The same charges in every simulated invoice.
        charges: [...new Set(periods.map((period) =>
          JSON.stringify(period.lines.map((line) => [line.origin_contract_line_id, line.net_amount]).sort())))],
        subtotals: [...new Set(periods.map((period) => period.subtotal))],
      };
    };

    expect(await simulate()).toEqual({
      lines: { [removed]: true, [kept]: true }, scheduledLines: [removed],
      charges: [JSON.stringify([[removed, 10_000], [kept, 5_000]].sort())], subtotals: [15_000],
    });

    await remove(removed);
    expect(await simulate()).toEqual({
      lines: { [removed]: false, [kept]: true }, scheduledLines: [removed],
      charges: [JSON.stringify([[kept, 5_000]])], subtotals: [5_000],
    });
  }, TIMEOUT);

  it('reports zero, and marks the line inactive, once the only line is removed', async () => {
    const removed = await fixed(10_000);
    await remove(removed);

    expect(await getContractOverview(contractId)).toMatchObject({
      totalEstimatedMonthlyValue: 0, serviceCount: 0, hasFixedServices: false,
      contractLines: [{ contract_line_id: removed, is_active: false }],
    });
    expect(await getDetailedContractLines(contractId)).toMatchObject([{ contract_line_id: removed, is_active: false }]);
  }, TIMEOUT);
});
