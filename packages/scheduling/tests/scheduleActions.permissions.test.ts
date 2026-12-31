import { beforeEach, describe, expect, it, vi } from 'vitest';

const publishEventMock = vi.hoisted(() => vi.fn());
const publishWorkflowEventMock = vi.hoisted(() => vi.fn());
const scheduleEntryGetMock = vi.hoisted(() => vi.fn());
const scheduleCalendarCandidatesMock = vi.hoisted(() => vi.fn());
const scheduleEntryRowMock = vi.hoisted(() => vi.fn());
const scheduleEntryUpdateMock = vi.hoisted(() => vi.fn());
const hasPermissionMock = vi.hoisted(() => vi.fn());
const scheduleEntryDeleteMock = vi.hoisted(() => vi.fn());
const deleteEntityWithValidationMock = vi.hoisted(() => vi.fn());
const deleteTeamsMeetingMock = vi.hoisted(() => vi.fn());
const maybePublishCapacityThresholdReachedMock = vi.hoisted(() => vi.fn());
const scheduleQueryLimitMock = vi.hoisted(() => vi.fn());
const scheduleQuerySelectMock = vi.hoisted(() => vi.fn());

const authState = vi.hoisted(() => ({
  currentUser: {
    user_id: 'user-1',
    tenant: 'tenant-1',
    email: 'creator@example.com',
  },
}));

vi.mock('@alga-psa/db', () => {
  const builder: any = {
    first: () => scheduleEntryRowMock(),
    where: () => builder,
    andWhere: () => builder,
    whereRaw: () => builder,
    whereNull: () => builder,
    whereNotNull: () => builder,
    whereIn: () => builder,
    orderBy: () => builder,
    limit: (...args: any[]) => { scheduleQueryLimitMock(...args); return builder; },
    orWhere: () => builder,
    del: vi.fn().mockResolvedValue(0),
    select: (...args: any[]) => scheduleQuerySelectMock(...args),
  };
  // resolveCalendarAccess (real, for non-admin viewers) issues tenant-scoped
  // joins; the stub returns no shares/teams so access resolves to self only.
  const scopedDb: any = { table: () => builder, tenantJoin: () => builder };
  return {
    createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-1' }),
    tenantDb: () => scopedDb,
    withTransaction: async (_db: unknown, fn: (trx: unknown) => Promise<unknown>) => fn({}),
  };
});

vi.mock('@alga-psa/authorization/scheduleEntryReadAuthorization', () => ({
  createScheduleEntryReadScope: vi.fn(async () => ({ tenant: 'tenant-1', restricted: false })),
  unreadableScheduleEntryIds: vi.fn(async () => new Set()),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: unknown[]) =>
    action(authState.currentUser, { tenant: authState.currentUser.tenant }, ...args),
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/core/capability', () => ({ serves: async () => ({ served: true }) }));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: publishEventMock,
  publishWorkflowEvent: publishWorkflowEventMock,
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/shared/models/scheduleEntry', () => ({
  default: {
    get: scheduleEntryGetMock,
    getCalendarCandidates: scheduleCalendarCandidatesMock,
    delete: scheduleEntryDeleteMock,
    update: scheduleEntryUpdateMock,
  },
}));

vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: deleteEntityWithValidationMock,
}));

vi.mock('../src/lib/teamsMeetingService', () => ({
  resolveTeamsMeetingService: async () => ({
    deleteTeamsMeeting: deleteTeamsMeetingMock,
  }),
}));

vi.mock('../src/lib/capacityThresholdWorkflowEvents', () => ({
  maybePublishCapacityThresholdReached: maybePublishCapacityThresholdReachedMock,
}));

vi.mock('../src/lib/teamsMeetingContent', () => ({
  resolveAppointmentTeamsMeetingContext: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  actionError: (message: string) => new Error(message),
  permissionError: (message: string) => new Error(message),
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  buildAppointmentAssignedPayload: () => ({}),
  buildAppointmentCanceledPayload: () => ({}),
  buildAppointmentCompletedPayload: () => ({}),
  buildAppointmentCreatedPayload: () => ({}),
  buildAppointmentNoShowPayload: () => ({}),
  buildAppointmentRescheduledPayload: () => ({}),
  getSingleUserAssigneeId: () => undefined,
  getTicketIdFromScheduleEntry: () => undefined,
  isAppointmentCanceledStatus: () => false,
  isAppointmentCompletedStatus: () => false,
  isAppointmentNoShowStatus: () => false,
  isAppointmentRescheduled: () => false,
  shouldEmitAppointmentEvents: () => false,
  buildScheduleBlockCreatedPayload: () => ({}),
  buildScheduleBlockDeletedPayload: () => ({}),
  isScheduleBlockEntry: () => false,
  buildTechnicianArrivedPayload: () => ({}),
  buildTechnicianCheckedOutPayload: () => ({}),
  buildTechnicianDispatchedPayload: () => ({}),
  buildTechnicianEnRoutePayload: () => ({}),
  getTechnicianUserIds: () => [],
  isTechnicianArrivedStatus: () => false,
  isTechnicianCheckedOutStatus: () => false,
  isTechnicianEnRouteStatus: () => false,
  shouldEmitTechnicianDispatchEvents: () => false,
}));

const EXISTING_ENTRY = {
  entry_id: 'entry-1',
  title: 'Kickoff call',
  scheduled_start: '2026-09-04T15:00:00.000Z',
  scheduled_end: '2026-09-04T16:00:00.000Z',
  is_private: false,
  is_recurring: false,
  work_item_type: null,
  work_item_id: null,
  assigned_user_ids: ['user-2'],
  status: 'scheduled',
};

describe('schedule entry mutation permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    scheduleQuerySelectMock.mockResolvedValue([]);
    hasPermissionMock.mockResolvedValue(true);
    scheduleEntryRowMock.mockResolvedValue({
      tenant: 'tenant-1',
      entry_id: '00000000-0000-4000-8000-000000000321',
      title: 'Private recurring',
      is_private: true,
      is_recurring: true,
      is_all_day: false,
      scheduled_start: new Date('2026-11-01T09:00:00.000Z'),
      scheduled_end: new Date('2026-11-01T10:00:00.000Z'),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2026-11-01T09:00:00.000Z', count: 5 },
    });
    scheduleCalendarCandidatesMock.mockResolvedValue({ entries: [], hasMore: false });
    scheduleEntryGetMock.mockResolvedValue({ ...EXISTING_ENTRY });
    scheduleEntryUpdateMock.mockImplementation(async (_trx, _tenant, _id, patch) => ({ ...EXISTING_ENTRY, ...patch }));
    scheduleEntryDeleteMock.mockResolvedValue(true);
    deleteEntityWithValidationMock.mockImplementation(async (_type, _id, _db, tenant, performDelete) => {
      await performDelete({}, tenant);
      return { deleted: true, canDelete: true, dependencies: [], alternatives: [] };
    });
  });

  it('forwards calendar continuation through the shared provider and returns its page metadata', async () => {
    const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
    const { getScheduleEntries } = await import('../src/actions/scheduleActions');
    const { createScheduleReadCursor } = await import('@alga-psa/shared/utils/scheduleReadCursor');
    const start = new Date('2026-11-01T00:00:00Z'), end = new Date('2026-11-30T23:59:59Z');
    const technicianId = '00000000-0000-4000-8000-000000000001', calendarId = '00000000-0000-4000-8000-000000000002';
    const cursor = createScheduleReadCursor(['tenant-1', start.toISOString(), end.toISOString(), [technicianId], [calendarId]],
      { entryId: '00000000-0000-4000-8000-000000000500' });
    const readSchedules = vi.fn(async (_db: unknown, _tenant: string, _identify: unknown, options: any) => ({
      handled: true as const, entries: [], hasMore: options.calendar.afterEntryId == null, nextCursor: options.calendar.afterEntryId == null ? cursor : null,
    }));
    scheduleSeam.reset();
    scheduleSeam.register(() => ({ readSchedules } as any));
    try {
      const first = await getScheduleEntries(start, end, [technicianId], [calendarId]);
      expect(first).toMatchObject({ success: true, entries: [], hasMore: true, nextCursor: cursor });
      const next = await getScheduleEntries(start, end, [technicianId], [calendarId], first.success ? first.nextCursor ?? undefined : undefined);
      expect(next).toMatchObject({ success: true, entries: [], hasMore: false, nextCursor: null });
      expect(readSchedules.mock.calls.map(call => call[3].calendar)).toEqual([
        { start: start.toISOString(), end: end.toISOString(), technicianIds: [technicianId], calendarIds: [calendarId], afterEntryId: undefined },
        { start: start.toISOString(), end: end.toISOString(), technicianIds: [technicianId], calendarIds: [calendarId], afterEntryId: cursor },
      ]);
    } finally {
      scheduleSeam.reset();
    }
  });

  it('accepts negative cursor timestamps but rejects values outside JavaScript Date bounds', async () => {
    const { createScheduleReadCursor, readScheduleReadCursor } = await import('@alga-psa/shared/utils/scheduleReadCursor');
    const scope = ['tenant-1', '1969-01-01T00:00:00.000Z', '1969-02-01T00:00:00.000Z', [], []];
    const entryId = '00000000-0000-4000-8000-000000000123';
    const historical = createScheduleReadCursor(scope, { entryId, occurrenceStart: -1 });
    expect(readScheduleReadCursor(historical, scope)).toEqual({ entryId, occurrenceStart: -1 });
    const outsideDate = createScheduleReadCursor(scope, { entryId, occurrenceStart: 8_640_000_000_000_001 });
    expect(() => readScheduleReadCursor(outsideDate, scope)).toThrow(/Invalid or mismatched/);
  });

  it('rejects oversized ranges before the PSA fallback queries and pages daily recurring candidates without duplicates', async () => {
    const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
    const { getScheduleEntries } = await import('../src/actions/scheduleActions');
    scheduleSeam.reset();
    const oversized = await getScheduleEntries(new Date('2025-01-01T00:00:00Z'), new Date('2026-01-03T00:00:00Z'));
    expect(oversized).toMatchObject({ success: false, error: expect.stringContaining('366 days') });
    expect(scheduleCalendarCandidatesMock).not.toHaveBeenCalled();
    const boundaryStart = new Date('2025-01-01T00:00:00Z');
    const boundary = await getScheduleEntries(boundaryStart, new Date(boundaryStart.getTime() + 366 * 24 * 60 * 60 * 1000));
    expect(boundary.success).toBe(true);
    expect(scheduleCalendarCandidatesMock).toHaveBeenCalledOnce();
    scheduleCalendarCandidatesMock.mockClear();

    const start = new Date('2025-01-01T00:00:00Z'), end = new Date('2025-02-01T00:00:00Z');
    const technicianId = '00000000-0000-4000-8000-000000000001';
    const masters = Array.from({ length: 100 }, (_, index) => ({
      tenant: 'tenant-1', entry_id: `00000000-0000-4000-8000-${String(10000 + index).padStart(12, '0')}`,
      title: `Visit ${index}`, scheduled_start: new Date('2025-01-01T09:00:00Z'), scheduled_end: new Date('2025-01-01T10:00:00Z'),
      is_private: false, is_recurring: true, is_all_day: false, work_item_type: 'ad_hoc', work_item_id: null,
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00Z' }, assigned_user_ids: [technicianId],
    }));
    scheduleCalendarCandidatesMock.mockImplementation(async (_trx, _tenant, options) => {
      const eligible = masters.filter(entry => options.resumeEntryId ? entry.entry_id >= options.resumeEntryId
        : options.afterEntryId ? entry.entry_id > options.afterEntryId : true);
      return { entries: eligible.slice(0, options.limit), hasMore: eligible.length > options.limit };
    });
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
      const page = await getScheduleEntries(start, end, [technicianId], undefined, cursor);
      expect(page.success).toBe(true);
      if (!page.success) break;
      for (const entry of page.entries) {
        expect(seen.has(entry.entry_id)).toBe(false);
        seen.add(entry.entry_id);
      }
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
    }
    expect(seen.size).toBe(3100);
    expect(scheduleCalendarCandidatesMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1', expect.objectContaining({ limit: 500 }));
    expect(scheduleCalendarCandidatesMock.mock.calls.some(call => !!call[2].resumeEntryId)).toBe(true);
  });

  it('returns explicit PSA failure when one selected recurrence exceeds the read work budget', async () => {
    const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
    const { getScheduleEntries } = await import('../src/actions/scheduleActions');
    scheduleSeam.reset();
    const technicianId = '00000000-0000-4000-8000-000000000001';
    const oldStart = new Date('0001-01-01T09:00:00.000Z');
    scheduleCalendarCandidatesMock.mockResolvedValue({ entries: [{
      tenant: 'tenant-1', entry_id: '00000000-0000-4000-8000-000000000123', title: 'Old series',
      scheduled_start: oldStart, scheduled_end: new Date(oldStart.getTime() + 3600000), is_private: false,
      is_recurring: true, is_all_day: false, work_item_type: 'ad_hoc', work_item_id: null,
      recurrence_pattern: { frequency: 'monthly', interval: 1, startDate: '0001-01-01T00:00:00Z', dayOfMonth: 1 },
      assigned_user_ids: [technicianId],
    }], hasMore: false });
    const result = await getScheduleEntries(new Date('2025-01-01T00:00:00Z'), new Date('2025-01-02T00:00:00Z'), [technicianId]);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('recurrence work limit') });
  });

  it('continues aggregate work across inexpensive recurring masters without gaps or duplicates', async () => {
    const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
    const { getScheduleEntries } = await import('../src/actions/scheduleActions');
    scheduleSeam.reset();
    const technicianId = '00000000-0000-4000-8000-000000000001';
    const masters = Array.from({ length: 400 }, (_, index) => ({
      ...EXISTING_ENTRY, entry_id: `00000000-0000-4000-8000-${String(10000 + index).padStart(12, '0')}`,
      scheduled_start: new Date('2025-02-03T09:00:00.000Z'), scheduled_end: new Date('2025-02-03T10:00:00.000Z'),
      is_recurring: true, recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-02-03T00:00:00Z', daysOfWeek: [0] },
      assigned_user_ids: [technicianId],
    }));
    scheduleCalendarCandidatesMock.mockImplementation(async (_trx, _tenant, options) => {
      const candidates = masters.filter(entry => options.resumeEntryId ? entry.entry_id >= options.resumeEntryId
        : options.afterEntryId ? entry.entry_id > options.afterEntryId : true);
      return { entries: candidates.slice(0, options.limit), hasMore: candidates.length > options.limit };
    });
    const seen = new Set<string>();
    let cursor: string | undefined, pageCount = 0;
    for (;;) {
      const page = await getScheduleEntries(new Date('2025-02-01T00:00:00Z'), new Date('2025-03-01T00:00:00Z'), [technicianId], undefined, cursor);
      expect(page.success).toBe(true);
      if (!page.success) break;
      for (const entry of page.entries) {
        expect(seen.has(entry.entry_id)).toBe(false);
        seen.add(entry.entry_id);
      }
      pageCount++;
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
      expect(cursor).toBeTruthy();
    }
    expect(pageCount).toBeGreaterThan(1);
    expect(seen.size).toBe(1600);
  });

  it('resumes a pre-1970 occurrence cursor in the PSA fallback', async () => {
    const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
    const { getScheduleEntries } = await import('../src/actions/scheduleActions');
    const { createScheduleReadCursor } = await import('@alga-psa/shared/utils/scheduleReadCursor');
    scheduleSeam.reset();
    const start = new Date('1969-01-01T00:00:00.000Z'), end = new Date('1969-02-01T00:00:00.000Z');
    const entryId = '00000000-0000-4000-8000-000000000123';
    const cursor = createScheduleReadCursor(['tenant-1', start.toISOString(), end.toISOString(), [], []],
      { entryId, occurrenceStart: Date.parse('1969-01-10T09:00:00.000Z') });
    scheduleCalendarCandidatesMock.mockResolvedValue({ entries: [{ ...EXISTING_ENTRY, entry_id: entryId,
      is_recurring: true, scheduled_start: new Date('1969-01-01T09:00:00.000Z'), scheduled_end: new Date('1969-01-01T10:00:00.000Z'),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '1969-01-01T00:00:00.000Z' },
      assigned_user_ids: ['user-1'] }], hasMore: false });
    const result = await getScheduleEntries(start, end, undefined, undefined, cursor);
    expect(result.success).toBe(true);
    if (result.success) expect(result.entries.map(entry => new Date(entry.scheduled_start).getUTCDate())).toEqual(Array.from({ length: 21 }, (_, i) => i + 11));
  });

  it('resolves an exact URL occurrence through the authenticated provider read', async () => {
    const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
    const { getScheduleEntryById } = await import('../src/actions/scheduleActions');
    const entryId = '00000000-0000-4000-8000-000000000123';
    const occurrenceStart = '2026-11-04T09:30:00.000Z';
    const readSchedules = vi.fn(async (_db: unknown, _tenant: string, _identify: unknown, options: any) => ({
      handled: true as const,
      entries: [{ ...EXISTING_ENTRY, entry_id: `${entryId}_${Date.parse(occurrenceStart)}`, original_entry_id: entryId,
        scheduled_start: occurrenceStart, scheduled_end: '2026-11-04T10:30:00.000Z', recurrence_pattern: null }],
      hasMore: false, nextCursor: null,
    }));
    scheduleSeam.reset();
    scheduleSeam.register(() => ({ readSchedules } as any));
    try {
      const result = await getScheduleEntryById(entryId, occurrenceStart);
      expect(readSchedules.mock.calls[0][3]).toEqual({ id: entryId, occurrenceStart });
      expect(result).toMatchObject({ entry_id: `${entryId}_${Date.parse(occurrenceStart)}`, original_entry_id: entryId,
        scheduled_start: new Date(occurrenceStart), scheduled_end: new Date('2026-11-04T10:30:00.000Z') });
    } finally {
      scheduleSeam.reset();
    }
  });

  it('rejects a virtual occurrence id before any UUID entry lookup', async () => {
    const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
    const { getScheduleEntryById } = await import('../src/actions/scheduleActions');
    const entryId = '00000000-0000-4000-8000-000000000123';
    const occurrenceStart = '2026-11-04T09:30:00.000Z';
    const readSchedules = vi.fn();
    scheduleSeam.reset();
    scheduleSeam.register(() => ({ readSchedules } as any));
    try {
      expect(await getScheduleEntryById(`${entryId}_${Date.parse(occurrenceStart)}`, occurrenceStart)).toBeNull();
      expect(readSchedules).not.toHaveBeenCalled();
      expect(scheduleEntryGetMock).not.toHaveBeenCalledWith(`${entryId}_${Date.parse(occurrenceStart)}`);
    } finally {
      scheduleSeam.reset();
    }
  });

  describe('native PSA occurrence fallback', () => {
    const entryId = '00000000-0000-4000-8000-000000000321';

    beforeEach(async () => {
      const { scheduleSeam } = await import('../src/lib/sharedWorkScheduling');
      scheduleSeam.reset();
    });

    it('projects a valid occurrence before applying busy-only masking', async () => {
      const { getScheduleEntryById } = await import('../src/actions/scheduleActions');
      const result = await getScheduleEntryById(entryId, '2026-11-04T09:00:00.000Z');
      expect(result).toMatchObject({
        entry_id: `${entryId}_${Date.parse('2026-11-04T09:00:00.000Z')}`,
        original_entry_id: entryId,
        access: 'busy',
        title: 'Busy',
        scheduled_start: new Date('2026-11-04T09:00:00.000Z'),
        scheduled_end: new Date('2026-11-04T10:00:00.000Z'),
      });
      expect((result as any).recurrence_pattern).toBeNull();
    });

    it('does not reveal an off-pattern timestamp to a busy-only viewer', async () => {
      const { getScheduleEntryById } = await import('../src/actions/scheduleActions');
      expect(await getScheduleEntryById(entryId, '2026-11-04T12:00:00.000Z')).toBeNull();
    });

    it('does not resolve an excluded occurrence', async () => {
      scheduleEntryRowMock.mockResolvedValueOnce({
        tenant: 'tenant-1',
        entry_id: entryId,
        title: 'Private recurring',
        is_private: true,
        is_recurring: true,
        is_all_day: false,
        scheduled_start: new Date('2026-11-01T09:00:00.000Z'),
        scheduled_end: new Date('2026-11-01T10:00:00.000Z'),
        recurrence_pattern: {
          frequency: 'daily', interval: 1, startDate: '2026-11-01T09:00:00.000Z', count: 5,
          exceptions: ['2026-11-04T09:00:00.000Z'],
        },
      });
      const { getScheduleEntryById } = await import('../src/actions/scheduleActions');
      expect(await getScheduleEntryById(entryId, '2026-11-04T09:00:00.000Z')).toBeNull();
    });

    it('propagates direct lookup assignee overflow before recurrence and entry authorization', async () => {
      scheduleQuerySelectMock.mockResolvedValueOnce(Array.from({ length: 101 }, (_, i) => ({ user_id: `assignee-${i}` })));
      const { getScheduleEntryById } = await import('../src/actions/scheduleActions');
      await expect(getScheduleEntryById(entryId, '2026-11-04T09:00:00.000Z'))
        .rejects.toMatchObject({ name: 'ScheduleReadLimitError', message: expect.stringMatching(/assignee limit/i) });
      expect(scheduleQueryLimitMock).toHaveBeenCalledWith(101);
    });

    it('returns unavailable when the master entry has been deleted', async () => {
      scheduleEntryRowMock.mockResolvedValueOnce(null);
      const { getScheduleEntryById } = await import('../src/actions/scheduleActions');
      expect(await getScheduleEntryById(entryId, '2026-11-04T09:00:00.000Z')).toBeNull();
    });
  });

  it.each([undefined, ['user-1']])('denies own-entry update without schedule read permission (assignment %j)', async (assigned_user_ids) => {
    const { updateScheduleEntry } = await import('../src/actions/scheduleActions');
    hasPermissionMock.mockResolvedValue(false);
    scheduleEntryGetMock.mockResolvedValue({ ...EXISTING_ENTRY, assigned_user_ids: ['user-1'] });
    const result = await updateScheduleEntry('entry-1', { title: 'Changed', assigned_user_ids });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Permission denied') });
    // Read is the floor for any schedule mutation; without it we deny before
    // resolving calendar access.
    expect(hasPermissionMock).toHaveBeenCalledWith(authState.currentUser, 'user_schedule', 'read', expect.anything());
    expect(scheduleEntryUpdateMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(maybePublishCapacityThresholdReachedMock).not.toHaveBeenCalled();
  });

  it.each(['user-1', 'user-2'])('denies deletion of non-private entries assigned to %s without schedule read permission', async (assignee) => {
    const { deleteScheduleEntry } = await import('../src/actions/scheduleActions');
    hasPermissionMock.mockResolvedValue(false);
    scheduleEntryGetMock.mockResolvedValue({ ...EXISTING_ENTRY, assigned_user_ids: [assignee] });
    const result = await deleteScheduleEntry('entry-1');
    expect(result).toMatchObject({ success: false, canDelete: false, code: 'PERMISSION_DENIED' });
    expect(hasPermissionMock).toHaveBeenCalledWith(authState.currentUser, 'user_schedule', 'read', expect.anything());
    expect(deleteEntityWithValidationMock).not.toHaveBeenCalled();
    expect(scheduleEntryDeleteMock).not.toHaveBeenCalled();
    expect(deleteTeamsMeetingMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  // Regression: a sole assignee owns their entry and may mutate it with only
  // user_schedule:read. The global user_schedule:update permission is an
  // escalation (edit on every calendar), never a prerequisite for editing one's
  // own entry or an entry on a calendar one holds an edit share for. Guards the
  // shared-calendar delegate flow exercised in
  // sharedCalendars.integration.test.ts.
  it('lets a sole assignee update and delete their own entry with only read permission', async () => {
    const { updateScheduleEntry, deleteScheduleEntry } = await import('../src/actions/scheduleActions');
    hasPermissionMock.mockImplementation(async (_user, resource, action) =>
      resource === 'user_schedule' && action === 'read'
    );
    scheduleEntryGetMock.mockResolvedValue({ ...EXISTING_ENTRY, assigned_user_ids: ['user-1'] });

    const patch = { title: 'Rescheduled' };
    const updated = await updateScheduleEntry('entry-1', patch);
    expect(updated).toMatchObject({ success: true });
    expect(scheduleEntryUpdateMock).toHaveBeenCalled();

    const deleted = await deleteScheduleEntry('entry-1');
    expect(deleted).toMatchObject({ success: true, deleted: true });
  });

  it('updates and reschedules an entry with update permission using the authenticated tenant', async () => {
    const { updateScheduleEntry } = await import('../src/actions/scheduleActions');
    const patch = { title: 'Rescheduled', scheduled_start: new Date('2026-09-05T15:00:00Z'), scheduled_end: new Date('2026-09-05T16:00:00Z') };
    const result = await updateScheduleEntry('entry-1', patch);
    expect(result).toMatchObject({ success: true, entry: patch });
    expect(scheduleEntryGetMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'entry-1');
    expect(scheduleEntryUpdateMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'entry-1', expect.objectContaining(patch), undefined);
  });

  it('deletes a non-private entry with update permission using the authenticated tenant', async () => {
    const { deleteScheduleEntry } = await import('../src/actions/scheduleActions');
    const result = await deleteScheduleEntry('entry-1');
    expect(result).toMatchObject({ success: true, deleted: true });
    expect(scheduleEntryDeleteMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'entry-1', 'single');
  });

  it('still denies edits and deletion of another user’s private entry with update permission', async () => {
    const { updateScheduleEntry, deleteScheduleEntry } = await import('../src/actions/scheduleActions');
    scheduleEntryGetMock.mockResolvedValue({ ...EXISTING_ENTRY, is_private: true });
    expect(await updateScheduleEntry('entry-1', { title: 'Changed' })).toMatchObject({ success: false });
    expect(await deleteScheduleEntry('entry-1')).toMatchObject({ success: false, isPrivateError: true });
    expect(scheduleEntryUpdateMock).not.toHaveBeenCalled();
    expect(deleteEntityWithValidationMock).not.toHaveBeenCalled();
  });

  it('re-authorizes updateScheduleEntry inside the write transaction and aborts without writing or publishing when state flips', async () => {
    const { updateScheduleEntry } = await import('../src/actions/scheduleActions');
    scheduleEntryGetMock
      .mockResolvedValueOnce({ ...EXISTING_ENTRY, is_private: false })
      .mockResolvedValueOnce({ ...EXISTING_ENTRY, is_private: true });

    const result = await updateScheduleEntry('entry-1', { title: 'Race Change' });
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining('private'),
    });
    expect(scheduleEntryGetMock).toHaveBeenCalledTimes(2);
    expect(scheduleEntryUpdateMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(maybePublishCapacityThresholdReachedMock).not.toHaveBeenCalled();
  });

  it('re-authorizes deleteScheduleEntry inside deleteEntityWithValidation and returns PERMISSION_DENIED without side effects when state flips', async () => {
    const { deleteScheduleEntry } = await import('../src/actions/scheduleActions');
    scheduleEntryGetMock
      .mockResolvedValueOnce({ ...EXISTING_ENTRY, is_private: false })
      .mockResolvedValueOnce({ ...EXISTING_ENTRY, is_private: true });

    const result = await deleteScheduleEntry('entry-1');
    expect(result).toEqual({
      success: false,
      error: 'This is a private entry. Only the creator can delete it.',
      isPrivateError: true,
      canDelete: false,
      code: 'PERMISSION_DENIED',
      message: 'This is a private entry. Only the creator can delete it.',
      dependencies: [],
      alternatives: [],
    });
    expect(scheduleEntryGetMock).toHaveBeenCalledTimes(2);
    expect(scheduleEntryDeleteMock).not.toHaveBeenCalled();
    expect(deleteTeamsMeetingMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(maybePublishCapacityThresholdReachedMock).not.toHaveBeenCalled();
  });

  it('handles concurrent NOT_FOUND inside deleteScheduleEntry write transaction idempotently without side effects', async () => {
    const { deleteScheduleEntry } = await import('../src/actions/scheduleActions');
    scheduleEntryGetMock
      .mockResolvedValueOnce({ ...EXISTING_ENTRY })
      .mockResolvedValueOnce(null);

    const result = await deleteScheduleEntry('entry-1');
    expect(result).toEqual({
      success: true,
      deleted: true,
      canDelete: true,
      dependencies: [],
      alternatives: [],
    });
    expect(scheduleEntryGetMock).toHaveBeenCalledTimes(2);
    expect(scheduleEntryDeleteMock).not.toHaveBeenCalled();
    expect(deleteTeamsMeetingMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });
});
