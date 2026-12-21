import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bootstrapRequest: vi.fn(),
  user: { user_id: 'user-1', tenant: 'tenant-a' } as { user_id: string; tenant: string },
  isSeatTimePrincipal: vi.fn(),
  fetchTimePeriods: vi.fn(),
  getTimeEntryUserTimeZone: vi.fn(),
  getMyStopwatch: vi.fn(),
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

vi.mock('../src/actions/stopwatchActions', () => ({
  getMyStopwatch: mocks.getMyStopwatch,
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

import { launchTimeEntryForWorkItem } from '../src/lib/timeEntryLauncher';
import { workDateInTimeZone } from '../src/lib/timeEntryPeriodSelection';

vi.mock('../src/actions/timeEntryActions', () => ({
  bootstrapWorkItemTimeEntry: mocks.bootstrapRequest,
}));
vi.mock('../src/components/time-management/time-entry/time-sheet/NewWorkItemTimeEntry', () => ({
  default: () => null,
}));
vi.mock('../src/components/time-management/time-entry/time-sheet/TimeEntryDialog', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  translate: (_namespace: string, key: string) => key,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T00:30:00Z'));
  mocks.bootstrapRequest.mockImplementation(bootstrapWorkItemTimeEntry);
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

afterEach(() => vi.useRealTimers());

describe('Add Time launch with date-dependent billing defaults', () => {
  it.each([
    { status: 'DRAFT', serviceId: undefined, day: '2026-12-18', service: 'new-service' },
    { status: 'APPROVED', serviceId: undefined, day: '2026-12-17', service: 'old-service' },
    { status: 'SUBMITTED', serviceId: 'new-service', day: '2026-12-17', service: 'new-service' },
  ])('uses $day and $service when the requested period is $status', async ({ status, serviceId, day, service }) => {
    mocks.fetchTimePeriods.mockResolvedValue([
      { period_id: 'old', start_date: '2026-12-11', end_date: '2026-12-18', timeSheetStatus: 'DRAFT' },
      { period_id: 'new', start_date: '2026-12-18', end_date: '2026-12-25', timeSheetStatus: status },
    ]);
    mocks.fetchServicesForTimeEntry.mockResolvedValue(['old-service', 'new-service'].map((id) => ({
      id, name: id, type: 'hourly', tax_rate_id: null, tax_percentage: null,
    })));
    mocks.resolveDefaultTicketTimeEntryService.mockImplementation(async ({ effectiveDate }) => ({
      serviceId: effectiveDate < '2026-12-18' ? 'old-service' : 'new-service',
      source: 'client',
    }));
    const eligibleLines = {
      '2026-12-17': { 'old-service': 'old-contract-line', 'new-service': 'explicit-contract-line' },
      '2026-12-18': { 'new-service': 'new-contract-line' },
    };
    mocks.getEligibleContractLinesForUI.mockImplementation(async (_clientId, selectedService, workDate) => {
      const byService = eligibleLines[workDate as keyof typeof eligibleLines];
      const line = byService?.[selectedService as keyof typeof byService];
      return line ? [{ client_contract_line_id: line }] : [];
    });

    const openDrawer = vi.fn();
    await launchTimeEntryForWorkItem({
      openDrawer,
      closeDrawer: vi.fn(),
      context: {
        workItemId: 'ticket-1',
        workItemType: 'ticket',
        workItemName: 'Ticket 1',
        serviceId,
        // Dec 17 in UTC, Dec 18 in Brisbane.
        startTime: new Date('2026-12-17T23:30:00Z'),
        endTime: new Date('2026-12-18T00:30:00Z'),
      },
    });

    expect(openDrawer).toHaveBeenCalledTimes(1);
    const props = openDrawer.mock.calls[0][0].props;
    expect(workDateInTimeZone(props.defaults.date, props.userTimeZone)).toBe(day);
    const expectedLine = day === '2026-12-18' ? 'new-contract-line'
      : serviceId ? 'explicit-contract-line' : 'old-contract-line';
    expect(props.initialBootstrap).toMatchObject({
      defaultTicketServiceId: service,
      eligibleContractLines: { workDate: day, serviceId: service, lines: [{ client_contract_line_id: expectedLine }] },
    });
    expect(mocks.bootstrapRequest).toHaveBeenCalledTimes(1);
    expect(mocks.getMyStopwatch).not.toHaveBeenCalled();
    if (serviceId) {
      expect(props.workItem.service_id).toBe(serviceId);
      expect(mocks.resolveDefaultTicketTimeEntryService).not.toHaveBeenCalled();
    }
  });
});

describe('bootstrapWorkItemTimeEntry', () => {
  it('consolidates all new ticket time entry reads into one call including eligible contract lines', async () => {
    const result = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
      startTime: new Date('2026-12-18T08:00:00Z'),
      endTime: new Date('2026-12-18T09:00:00Z'),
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
      startTime: new Date('2026-12-17T23:30:00Z'), // 09:30 AEST on 2026-12-18
      endTime: new Date('2026-12-18T00:30:00Z'),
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

  it('preserves the dates of an owned multi-day stopwatch across a locked period boundary', async () => {
    mocks.fetchTimePeriods.mockResolvedValue([
      { period_id: 'old', start_date: '2026-12-11', end_date: '2026-12-18', timeSheetStatus: 'APPROVED' },
      { period_id: 'new', start_date: '2026-12-18', end_date: '2026-12-25', timeSheetStatus: 'DRAFT' },
    ]);
    mocks.getMyStopwatch.mockResolvedValueOnce({
      session_id: 'stopwatch-1',
      segments: [{ started_at: '2026-12-17T13:45:00Z', ended_at: '2026-12-17T14:15:00Z' }],
    });

    const result = await bootstrapWorkItemTimeEntry({
      workItemId: 'ticket-1',
      workItemType: 'ticket',
      stopwatchSessionId: 'stopwatch-1',
    });

    expect(result).toMatchObject({
      kind: 'new',
      entryPlan: [
        { start: new Date('2026-12-17T13:45:00Z') },
        { start: new Date('2026-12-17T14:00:00Z') },
      ],
      commercial: {
        eligibleContractLines: { workDate: '2026-12-17' },
      },
    });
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
