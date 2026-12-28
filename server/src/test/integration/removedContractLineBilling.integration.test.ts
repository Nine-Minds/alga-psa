/**
 * What billing still does with a contract line after it was removed (alga-2026-0003741):
 * real period materialization, due-work listing and invoice runs, for both removal paths.
 * `is_active = false` alone left the line's periods listed and its prepaid block charged.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createSeatCatalog,
  createSeatClient,
  ensureFixtureTenant,
  tenantTable,
} from '../../../test-utils/perSeatFixtures';
import { assignContractLineToProfile, createBillingProfile, seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { dayFromToday } from '../../../test-utils/contractLineFixtures';
import { allocateTimeEntryDetailed } from '@alga-psa/shared/billingClients/hourBlockService';

const TIMEOUT = 240_000;
const userId = uuidv4();
let db: Knex;
let tenant: string;
const access = vi.hoisted(() => ({ permitted: true }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: db, tenant })),
  withTransaction: vi.fn(async (knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => knex.transaction(callback)),
  requireTenantId: vi.fn(async () => tenant),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: userId, tenant, user_type: 'internal', roles: [{ role_name: 'Admin' }] }, { tenant }, ...args),
}));
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../test-utils/authModuleMock');
  const { withAuth } = await import('@alga-psa/auth/withAuth');
  return { ...createAuthModuleMock(), withAuth, hasPermission: async () => true, localizeActionError: async <T>(result: T) => result };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../../../../packages/billing/src/lib/authHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../packages/billing/src/lib/authHelpers')>()),
  getCurrentUserAsync: vi.fn(async () => ({ user_id: userId, tenant, user_type: 'internal', roles: [{ role_name: 'Admin' }] })),
  hasPermissionAsync: vi.fn(async () => true),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/clientScopeAuthorization')>()),
  createClientScopeContext: async () => ({ permits: async () => access.permitted }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => {}),
  publishWorkflowEvent: vi.fn(async () => {}),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { editClientContractLine, removeClientContractLine, updateClientContractLine } from '@alga-psa/clients/actions/clientContractLineActions';
import { getAvailableRecurringDueWork } from '@alga-psa/billing/actions/billingAndTax';
import { previewGroupedInvoicesForSelectionInputs, previewRecurringRevisionInvoiceImpact } from '@alga-psa/billing/actions/invoiceGeneration';
import { deleteDraftInvoice } from '@alga-psa/billing/actions/invoiceModification';
import {
  generateCalendarMonthEndCloseInvoices,
  generateGroupedInvoicesAsRecurringBillingRun,
} from '@alga-psa/billing/actions/recurringBillingRunActions';
import { syncRecurringServicePeriodsForContractLine } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import { syncPrepaidBlockIssuancesForContractLine } from '@alga-psa/billing/services/prepaidBlockIssuanceSync';
import { updateContractLineInTransaction } from '@alga-psa/billing/lib/billing/contractLineUpdate';
import { ContractLineServiceConfigurationService } from '@alga-psa/billing/services/contractLineServiceConfigurationService';
import { upsertContractLinePrepaidBlockInTransaction } from '@alga-psa/billing/services/prepaidBlockConfigService';
import { BillingEngine } from '@alga-psa/billing/lib/billing/billingEngine';
import { ContractLineService } from '@/lib/api/services/ContractLineService';
import { FinancialService } from '@/lib/api/services/FinancialService';

const table = (name: string) => tenantTable<any>(db, tenant, name);
const context = () => ({ tenant, userId, user: { user_id: userId, tenant, user_type: 'internal' } }) as any;

type Line = { clientName: string; clientContractId: string; lineId: string };
type Removal = (line: Line) => Promise<unknown>;

const removals: Array<[string, Removal]> = [
  ['the API', ({ lineId }) => new ContractLineService().unassignPlanFromClient(lineId, context())],
  ['removeClientContractLine', ({ clientContractId, lineId }) => removeClientContractLine(`contract-${clientContractId}-${lineId}`)],
];

/** A client whose contract started `monthsAgo` with this one line, scheduled as the product schedules it. */
async function billedLine(
  cadenceOwner: 'client' | 'contract',
  block?: 'consumption' | 'cadence',
  billingTiming: 'advance' | 'arrears' = block ? 'arrears' : 'advance',
  monthsAgo = 3,
): Promise<Line> {
  const clientName = `Removed line ${uuidv4().slice(0, 8)}`;
  const { clientId } = await createSeatClient(db, tenant, { name: clientName });
  const [service] = await createSeatCatalog(db, tenant, [{ name: 'Service', rateCents: 10_000 }]);
  const [contractId, clientContractId, lineId] = [uuidv4(), uuidv4(), uuidv4()];
  const [year, month] = dayFromToday(0).split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1 - monthsAgo, 1)).toISOString().slice(0, 10);
  await table('contracts').insert({
    tenant, contract_id: contractId, contract_name: clientName, billing_frequency: 'monthly', currency_code: 'USD',
    owner_client_id: clientId, is_template: false, status: 'active', is_active: true,
  });
  await table('client_contracts').insert({
    tenant, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId, start_date: start, is_active: true,
  });
  await table('contract_lines').insert({
    tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: 'The line',
    contract_line_type: block ? 'Hourly' : 'Fixed', custom_rate: block ? null : 10_000,
    billing_frequency: 'monthly', billing_timing: billingTiming, cadence_owner: cadenceOwner, is_active: true,
  });
  await scheduleLine(lineId, service.serviceId, block);
  return { clientName, clientContractId, lineId };
}

/** A line billed in advance on a contract that started this month: no finished period is left to invoice. */
const currentLine = (cadenceOwner: 'client' | 'contract') => billedLine(cadenceOwner, undefined, 'advance', 0);

/** Prices the line and schedules its billing, as the line editor does. */
async function scheduleLine(lineId: string, serviceId: string, block?: 'consumption' | 'cadence'): Promise<void> {
  await table('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: serviceId });
  await db.transaction(async (trx) => {
    await new ContractLineServiceConfigurationService(trx, tenant).createConfiguration(
      {
        contract_line_id: lineId, service_id: serviceId, tenant, quantity: 1,
        configuration_type: block ? 'Hourly' : 'Fixed', custom_rate: 10_000,
      } as any,
      (block ? { hourly_rate: 10_000, minimum_billable_time: 15, round_up_to_nearest: 15 } : { base_rate: 10_000, base_rate_basis: 'per_unit' }) as any,
    );
    if (block) {
      await upsertContractLinePrepaidBlockInTransaction(trx, tenant, lineId, {
        block_minutes: 600, block_price: 120_000, issue_mode: block,
      } as any);
    }
    await syncRecurringServicePeriodsForContractLine(trx, { tenant, contractLineId: lineId, sourceRunPrefix: 'test' });
    await syncPrepaidBlockIssuancesForContractLine(trx, tenant, lineId);
  });
}

/** A second Fixed line on the same contract, billed on the same schedule. */
async function siblingOf({ clientName, clientContractId, lineId }: Line): Promise<Line> {
  const [service] = await createSeatCatalog(db, tenant, [{ name: 'Sibling service', rateCents: 5_000 }]);
  const siblingId = uuidv4();
  const line = await table('contract_lines').where({ contract_line_id: lineId }).first();
  await table('contract_lines').insert({
    tenant, contract_line_id: siblingId, contract_id: line.contract_id, contract_line_name: 'The other line',
    contract_line_type: 'Fixed', custom_rate: 5_000, billing_frequency: 'monthly', billing_timing: line.billing_timing,
    cadence_owner: line.cadence_owner, is_active: true,
  });
  await scheduleLine(siblingId, service.serviceId);
  return { clientName, clientContractId, lineId: siblingId };
}

/** Adds a metered line to the contract of `line`; lines given the same service share it. */
async function meteredLine(line: Line, type: 'Hourly' | 'Usage', serviceId: string, rate: number): Promise<Line> {
  const { contract_id } = await table('contract_lines').where({ contract_line_id: line.lineId }).first();
  const lineId = uuidv4();
  await table('contract_lines').insert({
    tenant, contract_line_id: lineId, contract_id, contract_line_name: `${type} ${rate}`, contract_line_type: type,
    billing_frequency: 'monthly', billing_timing: 'arrears', cadence_owner: 'client', is_active: true,
  });
  await table('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: serviceId });
  await db.transaction(async (trx) => {
    await new ContractLineServiceConfigurationService(trx, tenant).createConfiguration(
      { contract_line_id: lineId, service_id: serviceId, tenant, quantity: 1, configuration_type: type, custom_rate: rate } as any,
      (type === 'Hourly'
        ? { hourly_rate: rate, minimum_billable_time: 0, round_up_to_nearest: 0 }
        : { unit_of_measure: 'unit', base_rate: rate, enable_tiered_pricing: false }) as any,
    );
    await syncRecurringServicePeriodsForContractLine(trx, { tenant, contractLineId: lineId, sourceRunPrefix: 'test' });
  });
  return { ...line, lineId };
}

/** An approved hour with no contract line, on the 10th of `month`. */
const looseHour = (month: string, work_item_type: 'ticket' | 'project_task', work_item_id: string, service_id: string) =>
  table('time_entries').insert({
    tenant, entry_id: uuidv4(), user_id: userId, work_item_id, work_item_type, service_id, contract_line_id: null,
    start_time: `${month}-10T09:00:00.000Z`, end_time: `${month}-10T10:00:00.000Z`, work_date: `${month}-10`,
    work_timezone: 'UTC', billable_duration: 60, approval_status: 'APPROVED', invoiced: false,
  });

/** The last calendar month that has ended. */
const lastMonth = () => dayFromToday(-Number(dayFromToday(0).slice(8))).slice(0, 7);

async function dueWork({ clientName }: Line): Promise<any[]> {
  return ((await getAvailableRecurringDueWork({ clientName, pageSize: 100 } as any)) as any).invoiceCandidates;
}

async function generate(candidate: any) {
  const selectorInputs = candidate.members.map((member: any) => member.selectorInput);
  return await generateGroupedInvoicesAsRecurringBillingRun({ groupedTargets: [{ groupKey: 'g', selectorInputs }] } as any) as any;
}

/** The fees of the line that are ready to invoice, by the first day of their service period. */
const dueFees = async (line: Line): Promise<string[]> =>
  (await dueWork(line)).flatMap((candidate) => candidate.members)
    .filter((member: any) => member.scheduleKey?.includes(line.lineId))
    .map((member: any) => member.servicePeriodStart).sort();

const periodStates = async ({ lineId }: Line): Promise<string[]> =>
  [...new Set<string>(await table('recurring_service_periods').where({ obligation_id: lineId }).pluck('lifecycle_state'))].sort();
const issuances = ({ lineId }: Line) =>
  table('contract_line_block_issuances').where({ contract_line_id: lineId }).orderBy('created_at');
const isActive = async ({ lineId }: Line) =>
  (await table('contract_lines').where({ contract_line_id: lineId }).first('is_active')).is_active;

describe('billing after a contract line is removed', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = await ensureFixtureTenant(db);
    vi.spyOn(ContractLineService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: db, tenant }));
    await table('users').insert({
      tenant, user_id: userId, username: `removed-line-${userId.slice(0, 8)}`, email: `removed-line-${userId.slice(0, 8)}@example.com`,
      hashed_password: 'x', first_name: 'Removed', last_name: 'Line', user_type: 'internal', is_inactive: false,
    });
  }, TIMEOUT);

  afterAll(async () => {
    vi.restoreAllMocks();
    await db?.destroy();
  });

  describe.each(removals)('through %s', (_name, remove) => {
    it.each(['client', 'contract'] as const)('retires the periods of a %s-schedule line and lists none of them', async (cadenceOwner) => {
      const line = await currentLine(cadenceOwner);
      expect((await dueWork(line)).some((candidate) => candidate.canGenerate)).toBe(true);

      await remove(line);

      expect(await isActive(line)).toBe(false);
      expect(await periodStates(line)).toEqual(['superseded']);
      expect(await dueWork(line)).toEqual([]);
    }, TIMEOUT);

    it('keeps invoiced periods, and a draft deleted afterwards does not list them again', async () => {
      const line = await billedLine('client', undefined, 'advance', 1);
      const past = (await dueWork(line)).find((candidate) => candidate.windowEnd <= dayFromToday(0));
      expect(await generate(past)).toMatchObject({ invoicesCreated: 1, failures: [] });

      await remove(line);
      expect(await periodStates(line)).toEqual(['billed', 'superseded']);

      // What deleting the draft does to its periods.
      await table('recurring_service_periods').where({ obligation_id: line.lineId, lifecycle_state: 'billed' }).update({
        lifecycle_state: 'locked', invoice_id: null, invoice_charge_id: null, invoice_charge_detail_id: null, invoice_linked_at: null,
      });
      expect(await dueWork(line)).toEqual([]);
    }, TIMEOUT);

    it('cancels the scheduled prepaid block, so a selection made before the removal bills nothing', async () => {
      const line = await billedLine('client', 'consumption');
      const block = (await dueWork(line)).find((candidate) =>
        candidate.members.some((member: any) => member.selectorInput.executionWindow.scheduleKey?.includes(':prepaid_block:')));
      expect(block).toBeDefined();
      expect(await issuances(line)).toMatchObject([{ status: 'scheduled', trigger_kind: 'contract_start' }]);

      await remove(line);

      expect(await issuances(line)).toMatchObject([{ status: 'cancelled' }]);
      expect(await dueWork(line)).toEqual([]);
      expect((await generate(block)).invoicesCreated).toBe(0);
      expect(await table('invoice_charges').where({ client_contract_id: line.clientContractId })).toEqual([]);
    }, TIMEOUT);

    it('charges later work only for the minutes the paid hours left on the line do not cover', async () => {
      const line = await billedLine('client', 'consumption');
      const { client_id } = await table('client_contracts').where({ client_contract_id: line.clientContractId }).first();
      const { service_id } = await table('contract_line_services').where({ contract_line_id: line.lineId }).first();
      await table('hour_blocks').insert({
        tenant, block_id: uuidv4(), client_id, service_id, total_minutes: 600, remaining_minutes: 90, hourly_rate: 12_000,
        purchase_amount: 120_000, currency_code: 'USD', status: 'active', purchased_at: new Date().toISOString(),
        contract_line_id: line.lineId, client_contract_id: line.clientContractId, source_type: 'contract',
        service_period_record_id: uuidv4(),
      });
      await remove(line);

      const ticketId = uuidv4();
      await table('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: ticketId.slice(0, 8), title: 'Later work', client_id });
      // Work of no contract line is invoiced by the client's own billing period: last month.
      const month = dayFromToday(-Number(dayFromToday(0).slice(8))).slice(0, 7);
      await seedBillingCycle(db, tenant, {
        tenant, billing_cycle_id: uuidv4(), client_id, billing_cycle: 'monthly', effective_date: `${month}-01`,
        period_start_date: `${month}-01`, period_end_date: `${dayFromToday(0).slice(0, 7)}-01`,
      });
      const workDate = `${month}-10`;
      const entries: string[] = [];
      for (const hour of ['09', '10']) {
        const entry = {
          tenant, entry_id: uuidv4(), user_id: userId, work_item_id: ticketId, work_item_type: 'ticket', service_id,
          start_time: `${workDate}T${hour}:00:00.000Z`, end_time: `${workDate}T${Number(hour) + 1}:00:00.000Z`, work_date: workDate,
          work_timezone: 'UTC', billable_duration: 60, approval_status: 'APPROVED', invoiced: false,
        };
        await table('time_entries').insert(entry);
        await db.transaction((trx) => allocateTimeEntryDetailed(trx, tenant, client_id, entry));
        entries.push(entry.entry_id);
      }

      const due = await dueWork(line);
      expect(due).toHaveLength(1);
      expect(await generate(due[0])).toMatchObject({ invoicesCreated: 1, failures: [] });

      const charges = await table('invoice_charges as ic').join('invoices as i', function (this: any) {
        this.on('i.invoice_id', 'ic.invoice_id').andOn('i.tenant', 'ic.tenant');
      }).where('i.client_id', client_id).select('ic.net_amount');
      expect(charges.map((charge: any) => Number(charge.net_amount)).filter(Boolean)).toEqual([5_000]);
      expect(await table('time_entries').whereIn('entry_id', entries).pluck('invoiced')).toEqual([true, true]);
    }, TIMEOUT);

    it.each(['Hourly', 'Usage'] as const)('the billing calculation prices unassigned %s work like the invoice preview', async (type) => {
      const fixed = await billedLine('client', undefined, 'arrears');
      const [{ serviceId }] = await createSeatCatalog(db, tenant, [{ name: `Shared ${type}`, rateCents: 10_000 }]);
      await meteredLine(fixed, type, serviceId, 8_000);
      await remove(await meteredLine(fixed, type, serviceId, 12_000));
      const { client_id } = await table('client_contracts').where({ client_contract_id: fixed.clientContractId }).first();
      const month = lastMonth();
      if (type === 'Hourly') {
        const ticketId = uuidv4();
        await table('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: ticketId.slice(0, 8), title: 'Work', client_id });
        await looseHour(month, 'ticket', ticketId, serviceId);
      } else {
        await table('usage_tracking').insert({
          tenant, usage_id: uuidv4(), client_id, service_id: serviceId, usage_date: `${month}-10`, quantity: 1, contract_line_id: null, invoiced: false,
        });
      }
      const candidate = (await dueWork(fixed)).find(({ servicePeriodStart }) => servicePeriodStart === `${month}-01`);
      await seedBillingCycle(db, tenant, {
        tenant, billing_cycle_id: uuidv4(), client_id, billing_cycle: 'monthly', effective_date: candidate.windowStart,
        period_start_date: candidate.windowStart, period_end_date: candidate.windowEnd,
      });

      const { data } = await new FinancialService().calculateBilling(client_id, candidate.windowStart, candidate.windowEnd);
      const preview = await previewGroupedInvoicesForSelectionInputs(
        [{ previewGroupKey: 'g', selectorInputs: candidate.members.map((member: any) => member.selectorInput) }] as any) as any;

      // 100.00 of the Fixed line plus one hour or unit of the kept line.
      expect(preview).toMatchObject({ success: true, previews: [{ data: { subtotal: 18_000 } }] });
      expect(data.total_amount).toBe(18_000);
    }, TIMEOUT);

    it('a project invoice charges an unassigned hour once, at the rate of the line that is left', async () => {
      const kept = await billedLine('client', undefined, 'arrears');
      const [{ serviceId }] = await createSeatCatalog(db, tenant, [{ name: 'Project work', rateCents: 10_000 }]);
      await meteredLine(kept, 'Hourly', serviceId, 8_000);
      const removed = await meteredLine(kept, 'Hourly', serviceId, 12_000);
      const { client_id } = await table('client_contracts').where({ client_contract_id: kept.clientContractId }).first();
      const [projectId, phaseId, taskId, statusId] = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
      const month = lastMonth();
      await table('statuses').insert({
        tenant, status_id: statusId, name: `Open ${statusId}`, status_type: 'project', is_closed: false, created_by: userId,
        order_number: parseInt(statusId.slice(0, 6), 16),
      });
      await table('projects').insert({
        tenant, project_id: projectId, client_id, project_name: 'Project', project_number: projectId.slice(0, 8),
        wbs_code: projectId.slice(0, 8), status: statusId, start_date: `${month}-01`,
      });
      await table('project_phases').insert({
        tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Phase', wbs_code: '1', status: 'open', order_number: 1,
      });
      await table('project_tasks').insert({ tenant, task_id: taskId, phase_id: phaseId, task_name: 'Task', wbs_code: '1.1' });
      await table('project_billing_configs').insert({
        tenant, config_id: uuidv4(), project_id: projectId, billing_model: 'time_and_materials', currency: 'USD', invoice_mode: 'standalone',
      });
      await looseHour(month, 'project_task', taskId, serviceId);
      const totals = async () => (await new BillingEngine().calculateProjectBilling(projectId)).charges.map(({ total }) => total);
      // Two lines cover the service, so neither prices the hour.
      expect(await totals()).toEqual([10_000]);

      await remove(removed);

      expect(await totals()).toEqual([8_000]);
    }, TIMEOUT);

    it('refuses a line whose every-period prepaid block is invoiced for a running period', async () => {
      const line = await billedLine('client', 'cadence');
      const running = (await dueWork(line)).find((candidate) =>
        candidate.servicePeriodStart <= dayFromToday(0) && candidate.servicePeriodEnd > dayFromToday(0));
      expect(await generate(running)).toMatchObject({ invoicesCreated: 1, failures: [] });
      // The month may end today, so the invoiced period is moved clear of the date the test runs on.
      const through = dayFromToday(10);
      expect(await table('invoice_charge_details').where({ config_id: line.lineId }).update({ service_period_end: through })).toBe(1);

      const outcome = await remove(line).catch((error) => ({ actionError: error.message }));

      expect(outcome).toEqual({ actionError: expect.stringContaining(through) });
      expect(await isActive(line)).toBe(true);
    }, TIMEOUT);
  });

  type Activation = (line: Line, is_active: boolean) => Promise<unknown>;
  const activations: Array<[string, Activation]> = [
    ['PUT /activation', ({ lineId }, is_active) =>
      new ContractLineService().setPlanActivation(lineId, { is_active, reason: 'test' } as any, context())],
    ['PUT', ({ lineId }, is_active) => new ContractLineService().updatePlan(lineId, { is_active } as any, context())],
    ['service update', ({ lineId }, is_active) => new ContractLineService().update(lineId, { is_active }, context())],
    ['bulk PUT', ({ lineId }, is_active) => new ContractLineService().bulkUpdateContractLines(
      { plans: [{ contract_line_id: lineId, data: { is_active } }] } as any, context())],
  ];

  describe.each(activations)('switching the line off and on through %s', (_name, activate) => {
    it.each(['client', 'contract'] as const)('bills a removed %s-schedule line again once it is reactivated', async (cadenceOwner) => {
      const line = await currentLine(cadenceOwner);
      const before = (await dueWork(line)).map((candidate) => candidate.windowStart).sort();
      await removals[0][1](line);

      await activate(line, true);
      expect((await dueWork(line)).map((candidate) => candidate.windowStart).sort()).toEqual(before);

      await activate(line, false);
      expect(await periodStates(line)).toEqual(['superseded']);
      expect(await dueWork(line)).toEqual([]);
    }, TIMEOUT);

    it('invoices the reactivated line together with a line that was never touched', async () => {
      const line = await currentLine('client');
      const sibling = await siblingOf(line);
      const states = await periodStates(sibling);
      await removals[0][1](line);
      expect(await periodStates(sibling)).toEqual(states);

      await activate(line, true);

      const [first] = (await dueWork(line)).sort((a, b) => a.windowStart.localeCompare(b.windowStart));
      expect(first.members).toHaveLength(2);
      expect(await generate(first)).toMatchObject({ invoicesCreated: 1, failures: [] });
      expect(await periodStates(line)).toContain('billed');
      expect(await periodStates(sibling)).toContain('billed');
    }, TIMEOUT);

    it.each(['contract_start', 'renewal', 'expiry'])('puts back the scheduled %s block', async (trigger_kind) => {
      const line = await billedLine('client', 'consumption');
      await table('contract_line_block_issuances').where({ contract_line_id: line.lineId }).update({ trigger_kind });
      const [scheduled] = await issuances(line);

      await activate(line, false);
      expect(await issuances(line)).toMatchObject([{ status: trigger_kind === 'expiry' ? 'superseded' : 'cancelled' }]);
      await activate(line, true);

      expect(await issuances(line)).toMatchObject([
        { issuance_id: scheduled.issuance_id, status: 'scheduled', due_date: scheduled.due_date, cancel_reason: null },
      ]);
    }, TIMEOUT);
  });

  const switchOffs: Array<[string, Removal]> = [
    ...removals,
    ...activations.map(([name, activate]): [string, Removal] => [name, (line) => activate(line, false)]),
    ['updateClientContractLine', ({ clientContractId, lineId }) =>
      updateClientContractLine(`contract-${clientContractId}-${lineId}`, { is_active: false } as any)],
    ['editClientContractLine', ({ clientContractId, lineId }) =>
      editClientContractLine(`contract-${clientContractId}-${lineId}`, { is_active: false } as any)],
    ['the line editor', ({ lineId }) => db.transaction((trx) => updateContractLineInTransaction(trx, tenant, lineId, { is_active: false }))],
  ];
  /** The refusal, thrown by the API and returned by the server actions. */
  const refusalOf = async (switchOff: Removal, line: Line): Promise<string | undefined> => {
    try {
      return ((await switchOff(line)) as any)?.actionError;
    } catch (error) {
      return (error as Error).message;
    }
  };

  describe.each(switchOffs)('switching a line off through %s', (_name, switchOff) => {
    it.each(['client', 'contract'] as const)('waits until the finished month of a %s-schedule line is invoiced', async (cadenceOwner) => {
      const line = await billedLine(cadenceOwner, undefined, 'arrears', 1);
      const monthEnd = `${dayFromToday(0).slice(0, 7)}-01`;

      expect(await refusalOf(switchOff, line)).toContain(monthEnd);
      expect(await isActive(line)).toBe(true);
      expect(await periodStates(line)).toEqual(['generated']);

      const finished = (await dueWork(line)).find((candidate) => candidate.servicePeriodStart === `${lastMonth()}-01`);
      expect(await generate(finished)).toMatchObject({ invoicesCreated: 1, failures: [] });
      expect(await refusalOf(switchOff, line)).toBeUndefined();
      expect(await isActive(line)).toBe(false);
    }, TIMEOUT);

    it('waits again when the draft of a finished month is deleted: its fee is no longer invoiced', async () => {
      const line = await billedLine('client', undefined, 'arrears', 1);
      const monthStart = `${lastMonth()}-01`;
      const invoiceFinishedMonth = async () => {
        const finished = (await dueWork(line)).find((candidate) => candidate.servicePeriodStart === monthStart);
        expect(await generate(finished)).toMatchObject({ invoicesCreated: 1, failures: [] });
      };
      const period = () => table('recurring_service_periods')
        .where({ obligation_id: line.lineId, service_period_start: monthStart }).first('lifecycle_state', 'invoice_id');

      await invoiceFinishedMonth();
      expect(await deleteDraftInvoice((await period()).invoice_id)).toEqual({ success: true });
      expect(await period()).toEqual({ lifecycle_state: 'locked', invoice_id: null });

      expect(await refusalOf(switchOff, line)).toContain(`${dayFromToday(0).slice(0, 7)}-01`);
      expect(await isActive(line)).toBe(true);

      await invoiceFinishedMonth();
      expect(await refusalOf(switchOff, line)).toBeUndefined();
      expect(await isActive(line)).toBe(false);
    }, TIMEOUT);

    it('waits until the invoiced period has ended', async () => {
      const line = await currentLine('client');
      expect(await generate((await dueWork(line))[0])).toMatchObject({ invoicesCreated: 1, failures: [] });
      // The month may end today, so the invoiced period is moved clear of the date the test runs on.
      const through = dayFromToday(10);
      const configIds = await table('contract_line_service_configuration').where({ contract_line_id: line.lineId }).pluck('config_id');
      await table('invoice_charge_details').whereIn('config_id', configIds).update({ service_period_end: through });

      expect(await refusalOf(switchOff, line)).toContain(through);
      expect(await isActive(line)).toBe(true);
    }, TIMEOUT);
  });

  describe('fees around the time a line was off', () => {
    const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00.000Z`));
    const remove = removals[0][1];
    const reactivate = (line: Line) => activations[0][1](line, true);
    /** What the nightly and operator rebuilds of a schedule do. */
    const rebuildSchedule = ({ lineId }: Line) =>
      db.transaction((trx) => syncRecurringServicePeriodsForContractLine(trx, { tenant, contractLineId: lineId, sourceRunPrefix: 'rebuild' }));

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('bills the month the line was removed in, though the contract was invoiced through it meanwhile', async () => {
      at('2026-02-10');
      const line = await billedLine('client', undefined, 'arrears', 0);
      const sibling = await siblingOf(line);
      await remove(line);

      at('2026-03-05');
      const february = (await dueWork(sibling)).find((candidate) => candidate.servicePeriodStart === '2026-02-01');
      expect(february.members).toHaveLength(1);
      expect(await generate(february)).toMatchObject({ invoicesCreated: 1, failures: [] });

      await reactivate(line);
      await rebuildSchedule(line);
      expect((await dueFees(line)).filter((start) => start < '2026-03')).toEqual(['2026-02-01']);
      const missed = (await dueWork(line)).find((candidate) => candidate.servicePeriodStart === '2026-02-01');
      expect(await generate(missed)).toMatchObject({ invoicesCreated: 1, failures: [] });
      const charges = await table('invoice_charges').where({ client_contract_id: line.clientContractId }).pluck('net_amount');
      expect(charges.map(Number).sort()).toEqual([10_000, 5_000]);
    }, TIMEOUT);

    it.each(['client', 'contract'] as const)('does not bill the months a %s-schedule line was off', async (cadenceOwner) => {
      at('2026-01-10');
      const line = await billedLine(cadenceOwner, undefined, 'arrears', 0);
      await remove(line);

      at('2026-06-10');
      await reactivate(line);
      await rebuildSchedule(line);

      expect((await dueFees(line)).filter((start) => start < '2026-07')).toEqual(['2026-01-01', '2026-06-01']);
      const skipped = await table('recurring_service_periods').where({ obligation_id: line.lineId, lifecycle_state: 'skipped' })
        .orderBy('service_period_start').select(db.raw(`to_char(service_period_start, 'YYYY-MM') as month`), 'reason_code');
      expect(skipped).toEqual(['2026-02', '2026-03', '2026-04', '2026-05'].map((month) => ({ month, reason_code: 'contract_line_inactive' })));
    }, TIMEOUT);

    it('bills a line that was off longer than its schedule reaches only from the month it is back', async () => {
      at('2025-01-10');
      const line = await billedLine('client', undefined, 'arrears', 0);
      await remove(line);

      at('2026-06-10');
      await reactivate(line);

      expect((await dueFees(line)).filter((start) => start < '2026-07')).toEqual(['2025-01-01', '2026-06-01']);
    }, TIMEOUT);

    it('counts the time a line is off until its contract is active too', async () => {
      at('2026-01-10');
      const line = await billedLine('client', undefined, 'arrears', 0);
      await remove(line);
      const assignment = () => table('client_contracts').where({ client_contract_id: line.clientContractId });

      at('2026-03-10');
      await assignment().update({ is_active: false });
      await reactivate(line);
      at('2026-05-10');
      await assignment().update({ is_active: true });
      await rebuildSchedule(line);

      expect((await dueFees(line)).filter((start) => start < '2026-06')).toEqual(['2026-01-01', '2026-05-01']);
    }, TIMEOUT);

    // Before this release switching a line off wrote the line only and left its periods `generated`.
    const switchOffTheOldWay = ({ lineId }: Line) =>
      table('contract_lines').where({ contract_line_id: lineId }).update({ is_active: false, updated_at: new Date().toISOString() });
    const feesUpToJune = async (line: Line) => (await dueFees(line)).filter((start) => start < '2026-07');

    it.each(activations.flatMap(([name, activate]) => (['client', 'contract'] as const).map((cadence) => [cadence, name, activate] as const)))(
      'does not bill the months a %s-schedule line was off since before this release (%s)', async (cadenceOwner, _name, activate) => {
        at('2026-01-10');
        const line = await billedLine(cadenceOwner, undefined, 'arrears', 0);
        await switchOffTheOldWay(line);
        expect(await periodStates(line)).toEqual(['generated']);

        at('2026-06-10');
        await activate(line, true);
        await rebuildSchedule(line);

        expect(await feesUpToJune(line)).toEqual(['2026-01-01', '2026-06-01']);
      }, TIMEOUT);

    it.each<[string, (line: Line) => Promise<unknown>]>([
      ['the API', ({ lineId }) => new ContractLineService().updatePlan(lineId, { contract_line_name: 'Renamed while off' } as any, context())],
      ['the line editor', ({ lineId }) => db.transaction((trx) =>
        updateContractLineInTransaction(trx, tenant, lineId, { invoice_line_description: 'New text' }))],
      ['a rebuild of its contract', rebuildSchedule],
    ])('still knows since when such a line is off after a change through %s', async (_name, change) => {
      at('2026-01-10');
      const line = await billedLine('client', undefined, 'arrears', 0);
      await switchOffTheOldWay(line);
      at('2026-04-10');
      await change(line);

      at('2026-06-10');
      await reactivate(line);

      expect(await feesUpToJune(line)).toEqual(['2026-01-01', '2026-06-01']);
    }, TIMEOUT);

    it('counts the time off from the day the line editor switched the line off, not from its last edit', async () => {
      at('2026-01-10');
      const line = await billedLine('client', undefined, 'arrears', 0);
      await table('contract_lines').where({ contract_line_id: line.lineId }).update({ updated_at: new Date().toISOString() });
      at('2026-03-10');
      for (const month of ['2026-01-01', '2026-02-01']) {
        const due = (await dueWork(line)).find((candidate) => candidate.servicePeriodStart === month);
        expect(await generate(due)).toMatchObject({ invoicesCreated: 1, failures: [] });
      }
      await db.transaction((trx) => updateContractLineInTransaction(trx, tenant, line.lineId, { is_active: false }));
      await rebuildSchedule(line);

      at('2026-06-10');
      await reactivate(line);

      expect(await feesUpToJune(line)).toEqual(['2026-03-01', '2026-06-01']);
    }, TIMEOUT);

    it('keeps the hourly periods of the time the line was off: they bill reported work, not a fee', async () => {
      at('2026-01-10');
      const line = await billedLine('client', 'consumption');
      const months = await dueFees(line);
      await remove(line);
      at('2026-04-10');
      await reactivate(line);
      expect(await dueFees(line)).toEqual(expect.arrayContaining([...months, '2026-02-01', '2026-03-01']));
      expect(await periodStates(line)).not.toContain('skipped');
    }, TIMEOUT);

    it('removes a line without billing its finished months when the caller gives them up, for good', async () => {
      at('2026-03-10');
      const line = await billedLine('client', undefined, 'arrears', 2);
      await new ContractLineService().unassignPlanFromClient(line.lineId, context(), { discardUnbilledPeriods: true });
      expect(await isActive(line)).toBe(false);
      expect(await dueWork(line)).toEqual([]);

      await reactivate(line);
      expect((await dueFees(line)).filter((start) => start < '2026-04')).toEqual(['2026-03-01']);
      expect(await table('recurring_service_periods').where({ obligation_id: line.lineId, lifecycle_state: 'skipped' }).pluck('reason_code'))
        .toEqual(['contract_line_fee_discarded', 'contract_line_fee_discarded']);
    }, TIMEOUT);
  });

  // Before this release PUT /activation wrote only the flag, so such a line still has its `generated` periods.
  describe('beside a line deactivated before its periods were retired', () => {
    const deactivatedBefore = async ({ lineId }: Line) => {
      await table('contract_lines').where({ contract_line_id: lineId }).update({ is_active: false });
      expect(await periodStates({ lineId } as Line)).toEqual(['generated']);
    };
    const chargesOf = ({ clientContractId }: Line) => table('invoice_charges').where({ client_contract_id: clientContractId });
    const clientOf = async ({ clientContractId }: Line): Promise<string> =>
      (await table('client_contracts').where({ client_contract_id: clientContractId }).first('client_id')).client_id;

    it('the active line can be closed at month end', async () => {
      const [year, month] = dayFromToday(0).split('-').map(Number);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(year, month, 0, 12) });
      try {
        const inactive = await billedLine('client', undefined, 'arrears');
        const active = await siblingOf(inactive);
        const closing = async () => (await dueWork(active)).find((candidate) => candidate.windowStart === dayFromToday(1));
        expect(await closing()).toMatchObject({ memberCount: 2, monthEndCloseEligible: true });

        await deactivatedBefore(inactive);

        const candidate = await closing();
        expect(candidate).toMatchObject({ memberCount: 1, monthEndCloseEligible: true });
        const selectorInputs = candidate.members.map((member: any) => member.selectorInput);
        expect(await generateCalendarMonthEndCloseInvoices({ groupedTargets: [{ groupKey: 'g', selectorInputs }] } as any))
          .toMatchObject({ invoicesCreated: 1, failures: [] });
        expect(await periodStates(active)).toContain('billed');
        expect(await periodStates(inactive)).toEqual(['generated']);
      } finally {
        vi.useRealTimers();
      }
    }, TIMEOUT);

    it('unapproved time on the inactive line does not hold back the invoice of the active line', async () => {
      const inactive = await billedLine('client');
      const active = await siblingOf(inactive);
      const { service_id } = await table('contract_line_services').where({ contract_line_id: inactive.lineId }).first();
      const past = (await dueWork(active)).find((candidate) => candidate.windowEnd <= dayFromToday(0));
      const ticketId = uuidv4();
      await table('tickets').insert({
        tenant, ticket_id: ticketId, ticket_number: ticketId.slice(0, 8), title: 'Old work', client_id: await clientOf(inactive),
      });
      const workDate = `${past.windowStart.slice(0, 7)}-10`;
      await table('time_entries').insert({
        tenant, entry_id: uuidv4(), user_id: userId, work_item_id: ticketId, work_item_type: 'ticket', service_id,
        contract_line_id: inactive.lineId, start_time: `${workDate}T09:00:00.000Z`, end_time: `${workDate}T10:00:00.000Z`,
        work_date: workDate, work_timezone: 'UTC', billable_duration: 60, approval_status: 'DRAFT', invoiced: false,
      });
      expect(await generate(past)).toMatchObject({ invoicesCreated: 0, failures: [{ code: 'TIME_APPROVAL_REQUIRED' }] });

      await deactivatedBefore(inactive);

      const candidate = (await dueWork(active)).find(({ windowStart }) => windowStart === past.windowStart);
      expect(candidate).toMatchObject({ canGenerate: true, memberCount: 1 });
      expect(await generate(candidate)).toMatchObject({ invoicesCreated: 1, failures: [] });
      expect((await chargesOf(active)).length).toBeGreaterThan(0);
    }, TIMEOUT);

    it('a quantity change of the active line can be previewed when the inactive line is invoiced separately', async () => {
      const inactive = await billedLine('client');
      const active = await siblingOf(inactive);
      const profileId = await createBillingProfile({ db, tenantId: tenant }, await clientOf(inactive), 'Other');
      await table('client_billing_profiles').where({ billing_profile_id: profileId }).update({ bills_separately: true });
      await assignContractLineToProfile({ db, tenantId: tenant }, inactive.lineId, profileId);
      await deactivatedBefore(inactive);
      const config = await table('contract_line_service_configuration').where({ contract_line_id: active.lineId }).first();
      await table('contract_line_service_fixed_config').where({ config_id: config.config_id }).update({ pricing_basis: 'unit' });
      await table('service_catalog').where({ service_id: config.service_id }).update({ item_kind: 'product' });
      const { service_period_start } = await table('recurring_service_periods')
        .where({ obligation_id: active.lineId }).orderBy('service_period_start').first(
          db.raw(`to_char(service_period_start, 'YYYY-MM-DD') as service_period_start`));

      expect(await previewRecurringRevisionInvoiceImpact({
        contract_line_id: active.lineId, service_id: config.service_id, config_id: config.config_id, quantity: 2,
        price_policy: 'override', unit_rate_cents: 5_000, effective_period_start: service_period_start, expected_version: null,
      } as any)).toMatchObject({ success: true, after: { subtotal: 10_000 } });
    }, TIMEOUT);
  });

  it.each(activations)('%s does not switch a line off for a caller outside the client scope', async (_name, activate) => {
    const line = await currentLine('client');
    access.permitted = false;
    await expect(activate(line, false).finally(() => { access.permitted = true; })).rejects.toThrow(/client scope/);
    expect(await isActive(line)).toBe(true);
  }, TIMEOUT);

  it('an update that does not change is_active leaves the schedule as it is', async () => {
    const line = await billedLine('client');
    const periods = () => table('recurring_service_periods').where({ obligation_id: line.lineId }).orderBy('record_id');
    const before = await periods();
    await new ContractLineService().updatePlan(line.lineId, { contract_line_name: 'Renamed', is_active: true } as any, context());
    expect(await periods()).toEqual(before);
  }, TIMEOUT);

  // These actions cannot schedule billing, so a reactivated line would be active and never invoiced.
  it.each([
    ['updateClientContractLine', updateClientContractLine],
    ['editClientContractLine', editClientContractLine],
  ])('%s retires the billing of a line it switches off and refuses to switch it on again', async (_name, mutate) => {
    const line = await billedLine('client', 'consumption');
    const id = `contract-${line.clientContractId}-${line.lineId}`;
    expect(await mutate(id, { is_active: true } as any)).toBeUndefined();
    expect(await mutate(id, { is_active: false } as any)).toBeUndefined();
    expect(await dueWork(line)).toEqual([]);
    expect(await issuances(line)).toMatchObject([{ status: 'cancelled' }]);

    expect(await mutate(id, { is_active: true } as any)).toEqual({ actionError: expect.stringContaining('Cannot reactivate') });
    expect(await isActive(line)).toBe(false);
  }, TIMEOUT);
});
