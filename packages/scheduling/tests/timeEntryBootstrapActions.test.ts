import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { user_id: 'user-1', tenant: 'tenant-a' } as { user_id: string; tenant: string },
  isSeatTimePrincipal: vi.fn(),
  fetchTimePeriods: vi.fn(),
  getTimeEntryUserTimeZone: vi.fn(),
  getTimeEntryById: vi.fn(),
  fetchTimeSheet: vi.fn(),
  isServiceOptionalForWorkItem: vi.fn(),
  fetchServicesForTimeEntry: vi.fn(),
  getClientIdForWorkItem: vi.fn(),
  getSchedulingClientById: vi.fn(),
  resolveDefaultTicketTimeEntryService: vi.fn(),
  getEligibleContractLinesForUI: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => any) => (...args: any[]) =>
    fn(mocks.user, { tenant: mocks.user.tenant }, ...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
}));

vi.mock('../src/lib/seatTimeAccess', () => ({
  isSeatTimePrincipal: (...args: unknown[]) => mocks.isSeatTimePrincipal(...args),
}));

vi.mock('../src/actions/timeSheetOperations', () => ({
  fetchTimePeriods: (...args: unknown[]) => mocks.fetchTimePeriods(...args),
}));

vi.mock('../src/actions/timePeriodsActions', () => ({
  getTimeEntryUserTimeZone: (...args: unknown[]) => mocks.getTimeEntryUserTimeZone(...args),
}));

vi.mock('../src/actions/timeEntryCrudActions', () => ({
  getTimeEntryById: (...args: unknown[]) => mocks.getTimeEntryById(...args),
}));

vi.mock('../src/actions/timeSheetActions', () => ({
  fetchTimeSheet: (...args: unknown[]) => mocks.fetchTimeSheet(...args),
}));

vi.mock('../src/actions/timeEntryWorkItemActions', () => ({
  isServiceOptionalForWorkItem: (...args: unknown[]) => mocks.isServiceOptionalForWorkItem(...args),
}));

vi.mock('../src/actions/timeEntryServices', () => ({
  fetchServicesForTimeEntry: (...args: unknown[]) => mocks.fetchServicesForTimeEntry(...args),
}));

vi.mock('../src/actions/clientInteractionLookupActions', () => ({
  getSchedulingClientById: (...args: unknown[]) => mocks.getSchedulingClientById(...args),
}));

vi.mock('../src/actions/timeEntryServiceDefaults', () => ({
  resolveDefaultTicketTimeEntryService: (...args: unknown[]) => mocks.resolveDefaultTicketTimeEntryService(...args),
}));

vi.mock('../src/lib/contractLineDisambiguation', () => ({
  getClientIdForWorkItem: (...args: unknown[]) => mocks.getClientIdForWorkItem(...args),
  getEligibleContractLinesForUI: (...args: unknown[]) => mocks.getEligibleContractLinesForUI(...args),
}));

import { bootstrapWorkItemTimeEntry } from '../src/actions/timeEntryBootstrapActions';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isSeatTimePrincipal.mockResolvedValue(false);
  mocks.fetchTimePeriods.mockResolvedValue([
    { period_id: 'p-1', start_date: '2026-12-14', end_date: '2026-12-21', timeSheetStatus: 'DRAFT', timeSheetId: 'ts-1' },
  ]);
  mocks.getTimeEntryUserTimeZone.mockResolvedValue('Australia/Brisbane');
  mocks.isServiceOptionalForWorkItem.mockResolvedValue(false);
  mocks.fetchServicesForTimeEntry.mockResolvedValue([
    { id: 'svc-1', name: 'Support', type: 'hourly', tax_rate_id: null, tax_percentage: null },
  ]);
  mocks.getClientIdForWorkItem.mockResolvedValue('client-1');
  mocks.getSchedulingClientById.mockResolvedValue({ client_id: 'client-1', region_code: 'QLD' });
  mocks.resolveDefaultTicketTimeEntryService.mockResolvedValue({ serviceId: 'svc-1', source: 'client' });
  mocks.getEligibleContractLinesForUI.mockResolvedValue([
    {
      client_contract_line_id: 'line-1',
      contract_line_name: 'Managed Support',
      contract_line_type: 'hourly',
      start_date: '2026-01-01',
      end_date: null,
      has_bucket_overlay: false,
    },
  ]);
});

describe('bootstrapWorkItemTimeEntry', () => {
  it('consolidates all new ticket time entry reads into one call including eligible contract lines', async () => {
    const result = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
      effectiveDate: '2026-12-18T08:00:00.000Z',
    });

    expect(result).toMatchObject({
      kind: 'new',
      userId: 'user-1',
      operationalMode: false,
      userTimeZone: 'Australia/Brisbane',
      commercial: {
        serviceOptional: false,
        clientId: 'client-1',
        clientRegionCode: 'QLD',
        defaultTicketServiceId: 'svc-1',
        eligibleContractLines: {
          clientId: 'client-1',
          serviceId: 'svc-1',
          workDate: '2026-12-18',
          lines: [expect.objectContaining({ client_contract_line_id: 'line-1' })],
        },
      },
    });
    expect(mocks.fetchTimePeriods).toHaveBeenCalledWith('user-1');
    expect(mocks.resolveDefaultTicketTimeEntryService).toHaveBeenCalledWith({
      clientId: 'client-1',
      effectiveDate: '2026-12-18',
    });
    expect(mocks.getEligibleContractLinesForUI).toHaveBeenCalledWith('client-1', 'svc-1', '2026-12-18');
  });

  it('resolves workDate in the subject timezone (Australia/Brisbane morning UTC rollover) for new and existing entries', async () => {
    mocks.getTimeEntryUserTimeZone.mockResolvedValueOnce('Australia/Brisbane');

    const newResult = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
      effectiveDate: '2026-12-17T23:30:00.000Z', // 09:30 AEST on 2026-12-18
    });

    expect(newResult).toMatchObject({
      kind: 'new',
      userTimeZone: 'Australia/Brisbane',
      commercial: {
        eligibleContractLines: {
          workDate: '2026-12-18',
        },
      },
    });
    expect(mocks.resolveDefaultTicketTimeEntryService).toHaveBeenCalledWith({
      clientId: 'client-1',
      effectiveDate: '2026-12-18',
    });
    expect(mocks.getEligibleContractLinesForUI).toHaveBeenCalledWith('client-1', 'svc-1', '2026-12-18');

    vi.clearAllMocks();
    mocks.isSeatTimePrincipal.mockResolvedValue(false);
    mocks.isServiceOptionalForWorkItem.mockResolvedValue(false);
    mocks.fetchServicesForTimeEntry.mockResolvedValue([
      { id: 'svc-1', name: 'Support', type: 'hourly', tax_rate_id: null, tax_percentage: null },
    ]);
    mocks.getClientIdForWorkItem.mockResolvedValue('client-1');
    mocks.getSchedulingClientById.mockResolvedValue({ client_id: 'client-1', region_code: 'QLD' });
    mocks.getEligibleContractLinesForUI.mockResolvedValue([]);
    mocks.getTimeEntryById.mockResolvedValueOnce({
      entry_id: 'entry-au',
      time_sheet_id: 'sheet-au',
      service_id: 'svc-1',
      start_time: '2026-12-17T23:30:00.000Z',
      end_time: '2026-12-18T00:30:00.000Z',
      work_timezone: 'Australia/Brisbane',
    });
    mocks.fetchTimeSheet.mockResolvedValueOnce({
      id: 'sheet-au',
      approval_status: 'DRAFT',
      tenant: 'tenant-a',
      time_period: { period_id: 'p-1', start_date: '2026-12-14', end_date: '2026-12-21' },
    });

    const existingResult = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
      existingEntryId: 'entry-au',
    });

    expect(existingResult).toMatchObject({
      kind: 'existing',
      commercial: {
        eligibleContractLines: {
          workDate: '2026-12-18',
        },
      },
    });
    expect(mocks.getEligibleContractLinesForUI).toHaveBeenCalledWith('client-1', 'svc-1', '2026-12-18');
  });

  it('invokes zero commercial reads when the caller is an operational seat technician', async () => {
    mocks.isSeatTimePrincipal.mockResolvedValueOnce(true);

    const result = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
    });

    expect(result).toMatchObject({
      kind: 'new',
      userId: 'user-1',
      operationalMode: true,
      commercial: null,
    });
    expect(mocks.isServiceOptionalForWorkItem).not.toHaveBeenCalled();
    expect(mocks.fetchServicesForTimeEntry).not.toHaveBeenCalled();
    expect(mocks.getClientIdForWorkItem).not.toHaveBeenCalled();
    expect(mocks.getSchedulingClientById).not.toHaveBeenCalled();
    expect(mocks.resolveDefaultTicketTimeEntryService).not.toHaveBeenCalled();
    expect(mocks.getEligibleContractLinesForUI).not.toHaveBeenCalled();
  });

  it('loads existing entry, saved sheet, and commercial lookups in one round trip', async () => {
    mocks.getTimeEntryById.mockResolvedValueOnce({
      entry_id: 'entry-1',
      time_sheet_id: 'sheet-1',
      service_id: 'svc-1',
      start_time: '2026-12-18T08:00:00.000Z',
      end_time: '2026-12-18T09:00:00.000Z',
    });
    mocks.fetchTimeSheet.mockResolvedValueOnce({
      id: 'sheet-1',
      approval_status: 'DRAFT',
      tenant: 'tenant-a',
      time_period: { period_id: 'p-1', start_date: '2026-12-14', end_date: '2026-12-21' },
    });

    const result = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
      existingEntryId: 'entry-1',
    });

    expect(result).toMatchObject({
      kind: 'existing',
      userId: 'user-1',
      operationalMode: false,
      existingEntry: expect.objectContaining({ entry_id: 'entry-1' }),
      savedSheet: expect.objectContaining({ id: 'sheet-1' }),
      commercial: expect.objectContaining({
        clientId: 'client-1',
        eligibleContractLines: expect.objectContaining({ serviceId: 'svc-1' }),
      }),
    });
    expect(mocks.fetchTimePeriods).not.toHaveBeenCalled();
    expect(mocks.resolveDefaultTicketTimeEntryService).not.toHaveBeenCalled();
  });

  it('propagates permission errors cleanly', async () => {
    mocks.fetchTimePeriods.mockResolvedValueOnce({ permissionError: 'Denied' });

    const result = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
    });

    expect(result).toEqual({ permissionError: 'Denied' });
  });
});
