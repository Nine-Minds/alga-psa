import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  timeZone: 'UTC',
  linkRows: [] as any[],
  resolveMode: vi.fn(),
  hasPermission: vi.fn(),
  resolveSheet: vi.fn(),
  persist: vi.fn(),
  publish: vi.fn(),
  getSession: vi.fn(),
  logSession: vi.fn(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveUserTimeZone: async () => h.timeZone,
  tenantDb: () => ({ table: () => ({ insert: async (rows: any[]) => { h.linkRows.push(...rows); } }) }),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: (...args: unknown[]) => h.hasPermission(...args) }));
vi.mock('../timeEntryMode', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@alga-psa/types')),
  resolveTimeEntryMode: (...args: unknown[]) => h.resolveMode(...args),
}));
vi.mock('../timeSheetResolution', () => ({ resolveTimeSheetForWorkDate: (...args: unknown[]) => h.resolveSheet(...args) }));
// Only the write is faked; the operational field rule it applies is the real one.
vi.mock('../timeEntryWriteCore', async () => {
  const { operationalTimeEntryFields } = await vi.importActual<typeof import('@alga-psa/types')>('@alga-psa/types');
  return {
    persistTimeEntry: async (_trx: unknown, params: any) => {
      if (params.mode === 'operational') operationalTimeEntryFields(params.entry);
      return h.persist(params);
    },
    publishPersistedTimeEntryEvents: (...args: unknown[]) => h.publish(...args),
  };
});
vi.mock('../stopwatch/stopwatchCore', () => ({
  getSession: (...args: unknown[]) => h.getSession(...args),
  logSession: (...args: unknown[]) => h.logSession(...args),
  StopwatchError: class extends Error {},
}));

import { commentTimeEntryErrorFrom, logTimeForTicketComment } from '../commentTimeEntry';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const TICKET = '33333333-3333-4333-8333-333333333333';
const SERVICE = '44444444-4444-4444-8444-444444444444';
const SHEET = '55555555-5555-4555-8555-555555555555';

const log = (input: Record<string, unknown>) => logTimeForTicketComment({} as any, {
  tenant: TENANT, actor: { user_id: USER } as any, ticketId: TICKET, commentId: 'comment-1',
  input: input as any, notes: 'Replaced the fuser',
});
const refusal = async (input: Record<string, unknown>) =>
  commentTimeEntryErrorFrom(await log(input).then(() => null, (error) => error));

describe('logTimeForTicketComment', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-10T12:00:45.000Z'), toFake: ['Date'] });
    vi.clearAllMocks();
    h.timeZone = 'UTC';
    h.linkRows.length = 0;
    h.resolveMode.mockResolvedValue('commercial');
    h.hasPermission.mockResolvedValue(true);
    h.resolveSheet.mockResolvedValue({ timeSheetId: SHEET });
    h.persist.mockImplementation(async (params: any) => ({ entry: { ...params.entry, entry_id: 'entry-1' } }));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('ends the entry at the current minute, links it, and leaves publishing to the caller', async () => {
    const logged = await log({ durationMinutes: 25, serviceId: SERVICE });
    expect(h.persist.mock.calls[0][0].entry).toMatchObject({
      start_time: '2026-12-10T11:35:00.000Z', end_time: '2026-12-10T12:00:00.000Z', billable_duration: 25,
      service_id: SERVICE, notes: 'Replaced the fuser', time_sheet_id: SHEET,
    });
    expect(h.resolveSheet).toHaveBeenCalledWith(expect.anything(), TENANT, USER, '2026-12-10');
    expect(h.linkRows).toEqual([{ tenant: TENANT, comment_id: 'comment-1', entry_id: 'entry-1' }]);
    expect(h.publish).not.toHaveBeenCalled();
    await logged.publishEvents();
    expect(h.publish).toHaveBeenCalledTimes(1);
  });

  it('starts where the author says, and refuses a start it cannot read', async () => {
    await log({ durationMinutes: 180, serviceId: SERVICE, startTime: '2026-12-10T08:00:20.000Z' });
    expect(h.persist.mock.calls[0][0].entry).toMatchObject({
      start_time: '2026-12-10T08:00:00.000Z', end_time: '2026-12-10T11:00:00.000Z', billable_duration: 180,
    });
    expect(await refusal({ durationMinutes: 5, serviceId: SERVICE, startTime: 'yesterday' })).toMatchObject({
      messageKey: 'msp/time-entry:timeEntryForm.validation.invalidTimeRange',
    });
    expect(await refusal({ durationMinutes: 120, serviceId: SERVICE, startTime: '2026-12-10T23:00:00.000Z' })).toMatchObject({
      messageKey: 'msp/time-entry:timeEntryForm.validation.durationSameDay',
    });
  });

  it('closes a one-day stopwatch session with the times the author moved', async () => {
    h.getSession.mockResolvedValue({
      work_item_type: 'ticket', work_item_id: TICKET, server_now: '2026-12-10T12:00:45.000Z',
      segments: [{ started_at: '2026-12-10T11:00:00.000Z', ended_at: null }],
    });
    h.logSession.mockResolvedValue({ persisted: [{ entry: { entry_id: 'entry-1' } }] });
    await log({ durationMinutes: 30, serviceId: SERVICE, stopwatchSessionId: 'session-1', startTime: '2026-12-10T10:30:00.000Z' });
    expect(h.logSession.mock.calls[0][4]).toMatchObject({
      start_time: '2026-12-10T10:30:00.000Z', end_time: '2026-12-10T11:00:00.000Z',
    });
  });

  it('refuses a span that crosses midnight in the author\'s time zone, not in UTC', async () => {
    // 12:00 UTC is 01:00 the next day in Auckland (UTC+13 in December).
    h.timeZone = 'Pacific/Auckland';
    expect(await refusal({ durationMinutes: 90, serviceId: SERVICE })).toMatchObject({
      messageKey: 'msp/time-entry:timeEntryForm.validation.durationSameDay',
    });
    expect(h.persist).not.toHaveBeenCalled();
    await log({ durationMinutes: 30, serviceId: SERVICE });
    expect(h.resolveSheet).toHaveBeenCalledWith(expect.anything(), TENANT, USER, '2026-12-11');
  });

  it.each([0, -5, 1.5])('refuses a duration of %s', async (durationMinutes) => {
    expect(await refusal({ durationMinutes, serviceId: SERVICE })).toMatchObject({
      messageKey: 'msp/time-entry:timeEntryForm.validation.durationMinimum',
    });
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('requires a service in commercial mode', async () => {
    await expect(log({ durationMinutes: 5 })).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: ['service_id'] })],
    });
    expect(h.persist).not.toHaveBeenCalled();
  });

  describe('for an author whose time is operational', () => {
    beforeEach(() => { h.resolveMode.mockResolvedValue('operational'); });

    it('explains the refusal of a service and links nothing', async () => {
      expect(await refusal({ durationMinutes: 5, serviceId: SERVICE })).toMatchObject({
        actionError: expect.stringContaining('without a service'),
        messageKey: 'msp/time-entry:errors.timeEntry.operationalNoBilling',
      });
      expect(h.linkRows).toEqual([]);
    });

    it('writes in operational mode when there is no service', async () => {
      await log({ durationMinutes: 5 });
      expect(h.persist).toHaveBeenCalledWith(expect.objectContaining({ mode: 'operational' }));
    });
  });

  it('refuses a stopwatch session that belongs to another ticket', async () => {
    h.getSession.mockResolvedValue({ work_item_type: 'ticket', work_item_id: 'other', segments: [] });
    await expect(log({ durationMinutes: 5, serviceId: SERVICE, stopwatchSessionId: 'session-1' })).rejects.toThrow();
    expect(h.logSession).not.toHaveBeenCalled();
  });
});
