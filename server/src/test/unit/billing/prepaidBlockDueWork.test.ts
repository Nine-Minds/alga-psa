import { beforeEach, describe, expect, it, vi } from 'vitest';
import knex from 'knex';
import { materializeContractCadenceServicePeriods } from '@shared/billingClients/materializeContractCadenceServicePeriods';
import { contractLineOwnStream } from '@shared/billingClients/contractLineTimingRule';
import { fetchPrepaidBlockIssuanceDueWorkRows } from '../../../../../packages/billing/src/lib/prepaidBlockDueWork';
import { resolveContractCadenceAnchorStart } from '../../../../../packages/billing/src/lib/billing/contractLineWindow';

const mocks = vi.hoisted(() => ({
  table: vi.fn(),
  getClientBillingCycleAnchor: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: mocks.table, tenantJoin: vi.fn() }),
}));
vi.mock('@alga-psa/shared/billingClients/billingSchedule', () => ({
  getClientBillingCycleAnchor: mocks.getClientBillingCycleAnchor,
}));

const db = knex({ client: 'pg' });
const issuance = {
  issuance_id: 'issuance-1',
  contract_line_id: 'block-line',
  client_contract_id: 'assignment-1',
  client_id: 'client-1',
  trigger_kind: 'contract_start',
  due_date: '2026-03-15',
  client_name: 'Client',
  contract_id: 'contract-1',
  contract_name: 'Support',
  currency_code: 'USD',
  contract_line_name: 'Prepaid support',
  cadence_owner: 'contract',
  po_required: false,
  block_price: 400000,
};

function queryBuilder() {
  return {
    where: vi.fn().mockReturnThis(),
    whereIn: vi.fn().mockReturnThis(),
    whereNotIn: vi.fn().mockReturnThis(),
    whereNull: vi.fn().mockReturnThis(),
    whereNotNull: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    select: vi.fn().mockResolvedValue([issuance]),
    first: vi.fn(),
  };
}

function arrangePeriod(billingCycle: 'monthly' | 'annually', anchorDate = '2026-03-15T00:00:00Z') {
  const stream = contractLineOwnStream({ contract_line_type: 'Hourly', billing_timing: 'arrears' });
  const plan = materializeContractCadenceServicePeriods({
    asOf: '2026-03-15T00:00:00Z',
    materializedAt: '2026-03-15T00:00:00Z',
    anchorDate,
    billingCycle,
    sourceObligation: { tenant: 'tenant-1', obligationId: 'block-line', chargeFamily: stream.family },
    duePosition: stream.duePosition,
    sourceRuleVersion: 'test',
    sourceRunKey: 'test',
  });
  const period = plan.records[0];
  const periods = queryBuilder();
  periods.first.mockResolvedValue({
    service_period_start: period.servicePeriod.start,
    service_period_end: period.servicePeriod.end,
    invoice_window_start: period.invoiceWindow.start,
    invoice_window_end: period.invoiceWindow.end,
  });
  const issuances = queryBuilder();
  mocks.table.mockImplementation((table: string) => {
    if (table === 'contract_line_block_issuances as iss') return issuances;
    if (table === 'recurring_service_periods as rsp') return periods;
    if (table === 'client_billing_profiles') { const profiles = queryBuilder(); profiles.select.mockResolvedValue([]); return profiles; }
    throw new Error(`Unexpected table: ${table}`);
  });
  return { period, periods, issuances };
}

const list = (asOf = '2026-03-15') => fetchPrepaidBlockIssuanceDueWorkRows(db, {
  tenant: 'tenant-1',
  asOf,
  options: { dateRange: { to: asOf } },
});

describe('consumption prepaid block due-work windows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['monthly', 'annually'] as const)('lists a new %s contract block today without advancing hourly billing', async (cycle) => {
    const { period } = arrangePeriod(cycle);
    const [row] = await list();
    expect(row).toMatchObject({
      chargeType: 'PrepaidBlock',
      amountCents: 400000,
      blockDueDate: '2026-03-15',
      invoiceWindowStart: '2026-03-15',
      invoiceWindowEnd: period.servicePeriod.end,
      canGenerate: true,
      isEarly: false,
      billingCycleId: null,
    });
    expect(row.selectorInput.executionWindow).toMatchObject({
      scheduleKey: 'schedule:tenant-1:prepaid_block:issuance-1',
    });
    // The block fee is due now; hourly work still invoices only after its period closes.
    expect(period.duePosition).toBe('arrears');
    expect(period.invoiceWindow.start).toBe(period.servicePeriod.end);
    expect(period.invoiceWindow.start > '2026-03-15').toBe(true);
  });

  it('uses the issuing line rather than a different line in the same contract', async () => {
    const { periods } = arrangePeriod('monthly');
    await list();
    expect(periods.where).toHaveBeenCalledWith('rsp.obligation_id', 'block-line');
  });

  it.each(['monthly', 'annually'] as const)('invoices a %s line-anchored block at its later line start, not the contract anniversary', async (cycle) => {
    const anchor = resolveContractCadenceAnchorStart({
      assignmentStart: '2026-03-01',
      lineStart: '2026-03-15',
      cadenceAnchor: 'line',
    });
    if (!anchor) throw new Error('Expected the authored line start to resolve a cadence anchor');
    const { period, periods } = arrangePeriod(cycle, anchor);
    expect(await list()).toMatchObject([{
      invoiceWindowStart: '2026-03-15',
      invoiceWindowEnd: cycle === 'annually' ? '2027-03-15' : '2026-04-15',
      blockDueDate: '2026-03-15',
      canGenerate: true,
      isEarly: false,
    }]);
    expect(periods.where).toHaveBeenCalledWith('rsp.obligation_id', 'block-line');
    expect(period.duePosition).toBe('arrears');
    expect(period.invoiceWindow.start).toBe(period.servicePeriod.end);
  });

  it('keeps a future issuance early until its actual due date', async () => {
    const { issuances } = arrangePeriod('monthly');
    issuances.select.mockResolvedValue([{ ...issuance, due_date: '2026-03-20', trigger_kind: 'expiry' }]);
    expect(await list()).toMatchObject([{ dueState: 'early', canGenerate: false, blockDueDate: '2026-03-20' }]);
    expect(await list('2026-03-20')).toMatchObject([{ dueState: 'due', canGenerate: true }]);
  });

  it('can list an issuance even after its hourly period was invoiced', async () => {
    const { periods } = arrangePeriod('monthly');
    await list();
    expect(periods.whereNull).not.toHaveBeenCalledWith('rsp.invoice_charge_detail_id');
    expect(periods.whereNotIn).toHaveBeenCalledWith('rsp.lifecycle_state', ['archived', 'superseded']);
  });

  it('preserves the client-cadence invoice window', async () => {
    const { issuances, periods } = arrangePeriod('monthly');
    issuances.select.mockResolvedValue([{ ...issuance, cadence_owner: 'client' }]);
    periods.first.mockResolvedValue({ invoice_window_start: '2026-03-01', invoice_window_end: '2026-04-01' });
    expect(await list()).toMatchObject([{
      invoiceWindowStart: '2026-03-01', invoiceWindowEnd: '2026-04-01',
      canGenerate: true, cadenceSource: 'client_schedule',
    }]);
  });

  it('does not produce block charges for an ordinary hourly line with no scheduled issuance', async () => {
    const { issuances, periods } = arrangePeriod('monthly');
    issuances.select.mockResolvedValue([]);
    expect(await list()).toEqual([]);
    expect(periods.first).not.toHaveBeenCalled();
  });

  it('reports missing period coverage instead of borrowing a future hourly window', async () => {
    const { periods } = arrangePeriod('monthly');
    periods.first.mockResolvedValue(undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await list()).toEqual([]);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('issuance-1'),
        expect.objectContaining({ message: expect.stringContaining('sync its recurring service periods') }),
      );
    } finally {
      error.mockRestore();
    }
  });
});
