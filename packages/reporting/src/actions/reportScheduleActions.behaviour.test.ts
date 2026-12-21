import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { user_id: 'owner', tenant: 'tenant', user_type: 'internal', is_inactive: false },
  denied: new Set<string>(),
  admin: false,
  ownerInactive: false,
  rows: [] as any[],
  insert: vi.fn(), update: vi.fn(), remove: vi.fn(), pause: vi.fn(), enqueue: vi.fn(),
  recover: vi.fn(), boards: vi.fn(), qualify: vi.fn(), history: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: Function) => (...args: unknown[]) => fn(state.user, { tenant: 'tenant' }, ...args),
  hasPermission: async (_user: unknown, resource: string, action: string) => !state.denied.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { transaction: (fn: Function) => fn('transaction') } }),
  resolveEffectiveTimeZone: async () => 'UTC',
  getUserWithRoles: async (id: string) => ({ ...state.user, user_id: id, is_inactive: state.ownerInactive }),
  // Exercise the actual management rule, including the portal-role MSP flag.
  tenantDb: () => ({
    tenantJoin: () => {},
    table: (table: string) => {
      if (table === 'boards') return { where: state.boards };
      if (table === 'categories') return { select: () => ({ orderBy: async () => ['b', 'a'].map(board_id => ({
        board_id, category_id: board_id, standard_category_id: 'standard', category_name: 'Hardware',
      })) }) };
      if (table === 'clients') return { where: () => ({ first: async () => ({ client_id: 'client' }) }) };
      if (table === 'client_billing_profiles') return { where: () => ({ limit: () => ({ select: async () => [{}, {}] }) }) };
      let msp = false;
      const query = {
        where: (column: string, value: unknown) => { if (column === 'r.msp') msp = value === true; return query; },
        whereRaw: () => query,
        first: async () => state.admin && msp ? { user_id: state.user.user_id } : undefined,
      };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));
vi.mock('@alga-psa/licensing', () => ({ resolveTenantTier: vi.fn() }));
vi.mock('@shared/services/productPrincipal', () => ({ loadProductPrincipal: vi.fn() }));
vi.mock('@alga-psa/core/jobEnqueue', () => ({ enqueueImmediateJob: state.enqueue }));
vi.mock('../lib/schedulable/entitlement', () => ({
  resolveTenantEntitlement: async () => ({ productCode: 'psa', tier: 'pro' }),
}));
vi.mock('../lib/reports/clientScope/reportClientScope', () => ({
  resolveReportClientScope: async () => ({ narrowed: false, permitsClient: async () => true }),
}));
vi.mock('../lib/schedulable/recipients', () => ({
  qualifyRecipients: state.qualify,
  listEligibleUserRecipients: vi.fn(), listClientContactOptions: vi.fn(),
}));
vi.mock('../lib/schedulable/store', async (original) => ({
  ...await original<typeof import('../lib/schedulable/store')>(),
  recoverFailedScheduleEnqueue: state.recover,
  findScheduleRow: async (_db: unknown, tenant: string, id: string) => state.rows.find(row => row.tenant === tenant && row.schedule_id === id),
  listScheduleRows: async () => state.rows,
  insertScheduleRow: state.insert, updateScheduleRow: state.update,
  deleteScheduleRow: state.remove, setSchedulePaused: state.pause,
  latestRunWarnings: async () => new Map(), listRunsForSchedule: state.history,
}));

import {
  createReportSchedule, updateReportSchedule, deleteReportSchedule, getReportSchedule,
  listReportSchedules, listReportScheduleRuns, sendReportScheduleNow, setReportSchedulePaused,
  getReportScheduleCapabilities, listReportScheduleFilterOptions, listReportScheduleRecipientOptions,
} from './reportScheduleActions';

const input = {
  reportId: 'deferred-revenue', name: 'Monthly liability',
  parameters: { rangeToken: 'previousMonth', filters: {} },
  recurrence: { frequency: 'monthly', day: 31 }, sendTime: '07:00',
  formats: { pdf: true, csv: true }, includeLink: true,
  recipients: { userIds: ['11111111-1111-4111-8111-111111111111'], contactIds: [] },
};

beforeEach(() => {
  vi.clearAllMocks();
  state.user = { user_id: 'owner', tenant: 'tenant', user_type: 'internal', is_inactive: false };
  state.denied.clear(); state.admin = false; state.ownerInactive = false;
  state.qualify.mockResolvedValue({ users: [], contacts: [], refused: [] });
  state.insert.mockResolvedValue('schedule');
  state.rows = [{
    tenant: 'tenant', schedule_id: 'schedule', report_id: input.reportId, name: input.name,
    parameters: input.parameters, recurrence: input.recurrence, send_time: input.sendTime,
    formats: input.formats, include_link: true, recipients: input.recipients,
    owner_user_id: 'owner', created_by: 'owner', is_paused: false, paused_reason: null,
    next_run_at: null, last_run_at: null, last_error: null, consecutive_failures: 0,
  }];
});

describe('schedule lifecycle under the hub access policy', () => {
  it('requires schedule read access even when the inventory report itself only requires inventory read', async () => {
    const reportId = 'inventory-write-offs';
    expect(await getReportScheduleCapabilities(reportId)).toEqual({ canRead: true, canCreate: true });
    state.denied.add('reports:read');
    expect(await getReportScheduleCapabilities(reportId)).toEqual({ canRead: false, canCreate: false });
    expect(await listReportScheduleRecipientOptions(reportId)).toHaveProperty('permissionError');
    expect(await createReportSchedule({ ...input, reportId })).toHaveProperty('permissionError');
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('creates, updates, pauses, resumes, queues and deletes for the owner', async () => {
    expect(await createReportSchedule(input)).toMatchObject({ success: true });
    expect(await updateReportSchedule('schedule', { ...input, name: 'Renamed' })).toEqual({ success: true });
    expect(await setReportSchedulePaused('schedule', true)).toEqual({ success: true });
    expect(await setReportSchedulePaused('schedule', false)).toEqual({ success: true });
    expect(state.insert.mock.calls[0][2]).toMatchObject({ timeZone: 'UTC', nextRunAt: expect.any(Date) });
    expect(state.update.mock.calls[0][3]).toMatchObject({ nextRun: { timeZone: 'UTC', at: expect.any(Date) } });
    expect(state.pause.mock.calls[1][3]).toMatchObject({ timeZone: 'UTC', nextRunAt: expect.any(Date) });
    expect(await sendReportScheduleNow('schedule')).toEqual({ success: true });
    expect(state.enqueue).toHaveBeenCalledWith('report-schedule-send', {
      tenantId: 'tenant', scheduleId: 'schedule', reason: 'manual',
    });
    expect(await deleteReportSchedule('schedule')).toEqual({ success: true });
    expect(state.qualify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dataOwnerId: 'owner' }));
  });

  it('pauses a schedule whose owner and recipients no longer qualify, but will not resume it', async () => {
    state.user.user_id = 'admin';
    state.admin = true;
    state.qualify.mockResolvedValue({ users: [], contacts: [], refused: [
      { kind: 'user', id: 'gone', code: 'inactive', reason: 'deactivated' },
    ] });
    expect(await setReportSchedulePaused('schedule', false)).toHaveProperty('actionError');
    expect(state.pause).not.toHaveBeenCalled();

    state.ownerInactive = true;
    expect(await setReportSchedulePaused('schedule', true)).toEqual({ success: true });
    expect(state.pause.mock.calls[0][3]).toEqual({ isPaused: true, reason: 'manual', updatedBy: 'admin' });
    expect(state.qualify).toHaveBeenCalledTimes(1); // Only the refused resume.
  });

  it('keeps the manage checks on pause', async () => {
    state.user.user_id = 'other';
    expect(await setReportSchedulePaused('schedule', true)).toHaveProperty('permissionError');
    state.user.user_id = 'owner';
    state.denied.add('reports:update');
    expect(await setReportSchedulePaused('schedule', true)).toHaveProperty('permissionError');
    expect(state.pause).not.toHaveBeenCalled();
  });

  it('never sends twice in a day because the send time was edited or the schedule resumed', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-14T10:00:00Z') });
    try {
      const weekly = { ...input, recurrence: { frequency: 'weekly', weekday: 1 } };
      Object.assign(state.rows[0], {
        recurrence: weekly.recurrence, next_run_at: new Date('2026-12-21T07:00:00Z'),
        last_dispatched_at: new Date('2026-12-14T07:00:00Z'),
      });
      await updateReportSchedule('schedule', { ...weekly, sendTime: '15:00' });
      expect(state.update.mock.calls[0][3].nextRun.at).toEqual(new Date('2026-12-21T15:00:00Z'));

      state.rows[0].send_time = '15:00';
      await setReportSchedulePaused('schedule', false);
      expect(state.pause.mock.calls[0][3].nextRunAt).toEqual(new Date('2026-12-21T15:00:00Z'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the pending occurrence alone when an edit does not touch the cadence', async () => {
    // Recomputing from now would drop an occurrence that is due but not yet claimed.
    state.rows[0].next_run_at = new Date('2020-01-31T07:00:00Z');
    expect(await updateReportSchedule('schedule', { ...input, name: 'Renamed' })).toEqual({ success: true });
    expect(state.update.mock.calls[0][3]).not.toHaveProperty('nextRun');
  });

  it.each(['create', 'update', 'delete'] as const)('requires the reports:%s verb', async verb => {
    state.denied.add(`reports:${verb}`);
    const result = verb === 'create' ? await createReportSchedule(input)
      : verb === 'update' ? await updateReportSchedule('schedule', input)
      : await deleteReportSchedule('schedule');
    expect(result).toHaveProperty('permissionError');
    expect(state.insert).not.toHaveBeenCalled();
    expect(state.update).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
  });

  it('hides and refuses every operation after the caller loses billing read', async () => {
    state.denied.add('billing:read');
    expect(await listReportSchedules()).toEqual([]);
    for (const result of [
      await getReportSchedule('schedule'), await updateReportSchedule('schedule', input),
      await deleteReportSchedule('schedule'), await sendReportScheduleNow('schedule'),
      await createReportSchedule(input),
    ]) expect(result).toHaveProperty('permissionError');
    expect(await getReportScheduleCapabilities('deferred-revenue')).toMatchObject({ canCreate: false });
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a non-owner and lets an MSP administrator edit without becoming the owner', async () => {
    state.user.user_id = 'other';
    expect(await updateReportSchedule('schedule', input)).toHaveProperty('permissionError');
    state.admin = true;
    expect(await updateReportSchedule('schedule', input)).toEqual({ success: true });
    expect(state.update.mock.calls[0][3]).not.toHaveProperty('ownerUserId');
    expect(state.qualify).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ dataOwnerId: 'owner' }));
  });

  it('does not let an administrator resume or save with a deactivated owner', async () => {
    state.user.user_id = 'admin'; state.admin = true; state.ownerInactive = true;
    expect(await updateReportSchedule('schedule', input)).toHaveProperty('permissionError');
    expect(await setReportSchedulePaused('schedule', false)).toHaveProperty('permissionError');
    expect(state.update).not.toHaveBeenCalled();
    expect(state.pause).not.toHaveBeenCalled();
  });

  it('refuses a portal administrator even with report verbs', async () => {
    state.user.user_type = 'client'; state.admin = true;
    expect(await updateReportSchedule('schedule', input)).toHaveProperty('permissionError');
  });

  it('requires manage permission to read run history and exposes delete separately', async () => {
    state.denied.add('reports:delete');
    expect(await listReportSchedules()).toMatchObject([{ canManage: true, canDelete: false }]);
    state.denied.add('reports:update');
    expect(await listReportScheduleRuns('schedule')).toHaveProperty('permissionError');
    expect(state.history).not.toHaveBeenCalled();
  });
});

it('offers per-client scheduling before a client is chosen and validates the client on save', async () => {
  expect(await getReportScheduleCapabilities('spend-by-billing-profile')).toMatchObject({ canCreate: true });
  expect(await createReportSchedule({ ...input, reportId: 'spend-by-billing-profile' })).toHaveProperty('actionError');
  expect(state.insert).not.toHaveBeenCalled();
  expect(await createReportSchedule({ ...input, reportId: 'spend-by-billing-profile',
    parameters: { rangeToken: 'previousMonth', clientId: '22222222-2222-4222-8222-222222222222', filters: { compare: true } },
  })).toMatchObject({ success: true });
});

it('allows the owner to list and delete with read/delete but no update permission', async () => {
  state.denied.add('reports:update');
  expect(await listReportSchedules()).toMatchObject([{ canManage: false, canDelete: true, lastRunWarnings: [] }]);
  expect(await deleteReportSchedule('schedule')).toEqual({ success: true });
  expect(state.remove).toHaveBeenCalled();
  expect(await sendReportScheduleNow('schedule')).toHaveProperty('permissionError');
});

it('uses active boards and stable ITIL category representatives for Ghost Usage', async () => {
  state.boards.mockReturnValue({ select: () => ({ orderBy: async () => [] }) });
  expect(await listReportScheduleFilterOptions('inventory-ghost-usage')).toEqual({
    boardIds: [], categoryIds: [{ value: 'a', label: 'Hardware' }],
  });
  expect(state.boards).toHaveBeenCalledWith({ is_inactive: false });
});

it('records a manual queue rejection without claiming the recurring occurrence', async () => {
  state.enqueue.mockRejectedValueOnce(new Error('private broker failure'));
  expect(await sendReportScheduleNow('schedule')).toMatchObject({
    messageKey: 'msp/reports:scheduledReports.runError.manualEnqueueFailed',
  });
  expect(state.recover).toHaveBeenCalledWith('transaction', 'tenant', state.rows[0], null,
    expect.any(Date), expect.stringContaining('manualEnqueueFailed'));
  expect(state.recover.mock.calls[0][5]).not.toContain('private broker');
});
