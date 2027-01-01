import { beforeEach, describe, expect, it, vi } from 'vitest';

// The client-scope create gate needs a real connection; it is covered by the T008 integration test.
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({ assertRecordCreateAllowed: vi.fn(async () => undefined), assertWorkItemParentAllowed: vi.fn(async () => undefined), RecordCreateDeniedError: class extends Error {} }));
vi.mock('../src/lib/timeEntryAuthorization', () => ({
  authorizeTimeEntryMutation: vi.fn(async () => ({ allowed: true, reasons: [] })),
  assertTimeEntryWorkItemAccess: vi.fn(async () => ({})),
  canStaffProjectTaskOnTimeEntry: vi.fn(async () => true),
}));
import { ZodError } from 'zod';
import { commercialTimeEntrySql, isCommercialTimeEntry } from '@alga-psa/types';

const createTenantKnexMock = vi.fn();
const hasPermissionMock = vi.fn();
const assertCanActOnBehalfMock = vi.fn();
const resolveUserTimeZoneMock = vi.fn();
const computeWorkDateFieldsMock = vi.fn();
const createTimeEntryChangeRequestRecordMock = vi.fn();
const fetchTimeEntryChangeRequestsForEntryIdsFromDbMock = vi.fn();
const markTimeEntryChangeRequestsHandledMock = vi.fn();
const runTimeSheetTransitionMock = vi.fn();
const resolveContractLineSelectionMock = vi.fn(async () => ({
  selectedContractLineId: null,
  decision: 'ambiguous_or_unresolved' as const,
  reason: 'no_match' as const,
  overlayCount: 0,
  candidateCount: 0,
}));

// The human-work guard is covered against a real database in T043; this fake DB has no users table.
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({
  assertHumanWorkAssignee: vi.fn(async () => undefined),
  timeEntryWorkItem: vi.fn(() => ({ kind: 'unscoped', surface: 'time_entry' })),
  assertHumanWorkOwner: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => fn,
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  withTransaction: (knex: any, callback: (trx: any) => unknown) => knex.transaction(callback),
  resolveUserTimeZone: (...args: any[]) => resolveUserTimeZoneMock(...args),
  computeWorkDateFields: (...args: any[]) => computeWorkDateFieldsMock(...args),
  truncateToMinute: (value: string | Date) =>
    new Date(Math.floor(new Date(value).getTime() / 60000) * 60000),
  recalculateProjectTaskActualHoursForEntryChange: vi.fn(async () => undefined),
  tenantDb: (conn: any, tenant: string) => ({
    tenant,
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (query: any, table: string, _left?: string, _right?: string, opts?: any) =>
      opts?.type === 'left' ? query.leftJoin?.(table) ?? query : query.join?.(table) ?? query,
  }),
}));

// The client read scope has its own DB test (T012); here the subject is not client-restricted.
// The save resolves the principal's billing mode from the admin connection; this suite is an ordinary (non-seat) user.
vi.mock('@shared/services/productPrincipal', () => ({ loadProductPrincipal: async () => ({ rawProductCode: 'psa', surfaceKind: null }) }));
vi.mock('../src/lib/timeEntryAuthorizationSql', () => ({
  resolveTimeEntryReadScope: async () => ({ narrowed: false, apply: () => undefined }),
  resolveTimeSheetEntryAuthorizationScope: async () => ({
    narrowed: false,
    apply: () => undefined,
    canReadWorkItem: () => true,
  }),
}));
vi.mock('../src/actions/timeEntryDelegationAuth', () => ({
  assertCanActOnBehalf: (...args: any[]) => assertCanActOnBehalfMock(...args),
}));

// The row-locked lifecycle engine is exercised against PostgreSQL in
// timeSheetService.createUpdate.integration.test.ts; this fake DB only checks the hand-off.
vi.mock('../src/lib/timeSheetApprovalTransition', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runTimeSheetTransition: (...args: any[]) => runTimeSheetTransitionMock(...args),
}));

vi.mock('../src/lib/contractLineDisambiguation', () => ({
  resolveContractLineSelection: (...args: any[]) => resolveContractLineSelectionMock(...args),
}));

vi.mock('@alga-psa/shared/billingClients/bucketUsageService', () => ({
  findOrCreateCurrentBucketUsageRecord: vi.fn(),
  updateBucketUsageMinutes: vi.fn(),
}));

vi.mock('../src/actions/timeEntryHelpers', () => ({
  getClientIdForWorkItem: vi.fn(async () => null),
}));

vi.mock('../src/actions/timeEntryChangeRequestActions', () => ({
  createTimeEntryChangeRequestRecord: (...args: any[]) => createTimeEntryChangeRequestRecordMock(...args),
  fetchTimeEntryChangeRequestsForEntryIdsFromDb: (...args: any[]) => fetchTimeEntryChangeRequestsForEntryIdsFromDbMock(...args),
  markTimeEntryChangeRequestsHandled: (...args: any[]) => markTimeEntryChangeRequestsHandledMock(...args),
}));

type DbStubConfig = {
  existingEntry: Record<string, any>;
  scheduleTitle?: string;
  updatedEntry?: Record<string, any>;
  timeSheetStatus?: string;
  initialBillableDuration?: number;
};

function createDbStub(config: DbStubConfig) {
  const calls = {
    entryUpdates: [] as Array<{ criteria: Record<string, any>; payload: Record<string, any> }>,
    sheetUpdates: [] as Array<{ criteria: Record<string, any>; payload: Record<string, any> }>,
  };

  const db: any = (table: string) => {
    const state: { criteria?: Record<string, any>; selectColumns?: string[]; forUpdate?: boolean } = {};

    const builder: any = {
      where(criteria: Record<string, any>) {
        state.criteria = criteria;
        return builder;
      },
      forUpdate() {
        state.forUpdate = true;
        return builder;
      },
      select(...columns: string[]) {
        state.selectColumns = columns;
        return builder;
      },
      first(...columns: string[]) {
        if (columns.length > 0) {
          state.selectColumns = columns;
        }

        if (table === 'time_entries') {
          if (state.forUpdate) {
            return Promise.resolve({
              ...config.existingEntry,
              approval_status: config.existingEntry.approval_status ?? 'DRAFT',
              billable_duration: config.initialBillableDuration ?? 0,
            });
          }
          if (state.selectColumns?.includes('billable_duration')) {
            return Promise.resolve({ billable_duration: config.initialBillableDuration ?? 0 });
          }

          return Promise.resolve(config.existingEntry);
        }

        if (table === 'time_sheets') {
          return Promise.resolve({
            approval_status: config.timeSheetStatus ?? 'CHANGES_REQUESTED',
            user_id: 'user-1',
            start_date: '2026-03-01',
            end_date: '2026-04-01',
          });
        }
        if (table === 'tickets') {
          return Promise.resolve({ client_id: 'client-1' });
        }
        if (table === 'schedule_entries') {
          return Promise.resolve(config.scheduleTitle ? { title: config.scheduleTitle } : undefined);
        }

        throw new Error(`Unexpected first() call for table ${table}`);
      },
      update(payload: Record<string, any>) {
        if (!state.criteria) {
          throw new Error(`Missing criteria for ${table} update`);
        }

        if (table === 'time_entries') {
          calls.entryUpdates.push({ criteria: state.criteria, payload });
          const updateResult = config.updatedEntry ? [config.updatedEntry] : 1;
          return {
            returning: async () => updateResult,
            then: (resolve: (value: any) => any) => Promise.resolve(updateResult).then(resolve),
          };
        }

        if (table === 'time_sheets') {
          calls.sheetUpdates.push({ criteria: state.criteria, payload });
          return Promise.resolve(1);
        }

        throw new Error(`Unexpected update() call for table ${table}`);
      },
    };

    return builder;
  };

  db.transaction = async (callback: (trx: any) => Promise<any>) => callback(db);
  db.fn = { now: () => 'NOW' };
  db.raw = (value: string) => value;

  return { db, calls };
}

function createFetchEntriesDbStub() {
  const db: any = Object.assign((table: string) => {
    if (table === 'time_sheets') {
      return {
        where() {
          return {
            select() {
              return {
                first: async () => ({ user_id: 'user-1' }),
              };
            },
          };
        },
      };
    }

    if (table === 'time_entries') {
      const rowFilters: Array<(row: any) => boolean> = [];
      const builder: any = {
        leftJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        // The shared commercial-read predicate (S28 / F068), applied to the rows as SQL would.
        whereRaw(sql: string) {
          if (sql !== commercialTimeEntrySql('time_entries')) throw new Error(`Unsupported whereRaw expression: ${sql}`);
          rowFilters.push(isCommercialTimeEntry);
          return builder;
        },
        orderBy() {
          return builder;
        },
        select() {
          return Promise.resolve([
            {
              entry_id: 'entry-1',
              billing_mode: 'commercial',
              work_item_id: null,
              work_item_type: 'non_billable_category',
              start_time: new Date('2026-03-10T09:00:00.000Z'),
              end_time: new Date('2026-03-10T10:00:00.000Z'),
              created_at: new Date('2026-03-10T09:00:00.000Z'),
              updated_at: new Date('2026-03-10T10:00:00.000Z'),
              billable_duration: 0,
              notes: 'Internal admin time',
              user_id: 'user-1',
              time_sheet_id: 'sheet-1',
              approval_status: 'DRAFT',
              tenant: 'tenant-1',
              work_date: '2026-03-10',
              service_id: undefined,
            },
            {
              // A seat technician's operational entry on the same sheet: never shown to someone else reading it.
              entry_id: 'entry-operational',
              billing_mode: 'operational',
              work_item_id: null,
              work_item_type: 'non_billable_category',
              start_time: new Date('2026-03-10T11:00:00.000Z'),
              end_time: new Date('2026-03-10T12:00:00.000Z'),
              created_at: new Date('2026-03-10T11:00:00.000Z'),
              updated_at: new Date('2026-03-10T12:00:00.000Z'),
              billable_duration: 0,
              notes: 'Operational time',
              user_id: 'user-1',
              time_sheet_id: 'sheet-1',
              approval_status: 'DRAFT',
              tenant: 'tenant-1',
              work_date: '2026-03-10',
              service_id: undefined,
            },
          ].filter((row) => rowFilters.every((keep) => keep(row))));
        },
      };

      return builder;
    }

    if (table === 'service_catalog as sc') {
      const builder: any = {
        leftJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        select() {
          return Promise.resolve([]);
        },
      };

      return builder;
    }

    throw new Error(`Unexpected table ${table}`);
  }, {
    raw: (value: string) => value,
  });

  return db;
}

describe('time entry change-request action integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPermissionMock.mockResolvedValue(true);
    assertCanActOnBehalfMock.mockResolvedValue(undefined);
    resolveUserTimeZoneMock.mockResolvedValue('America/New_York');
    computeWorkDateFieldsMock.mockImplementation((value: string) => ({
      work_date: value.slice(0, 10),
      work_timezone: 'America/New_York',
    }));
    fetchTimeEntryChangeRequestsForEntryIdsFromDbMock.mockResolvedValue(new Map());
    runTimeSheetTransitionMock.mockResolvedValue(undefined);
  });

  it('T003/T025: requesting changes creates a change-request record and keeps creating new records across review cycles', async () => {
    const { db, calls } = createDbStub({
      existingEntry: {
        entry_id: 'entry-1',
        user_id: 'user-1',
        invoiced: false,
        time_sheet_id: 'sheet-1',
      },
    });
    createTenantKnexMock.mockResolvedValue({ knex: db });

    const { updateTimeEntryApprovalStatus } = await import('../src/actions/timeEntryCrudActions');

    await (updateTimeEntryApprovalStatus as any)(
      { user_id: 'manager-1' },
      { tenant: 'tenant-1' },
      {
        entryId: 'entry-1',
        approvalStatus: 'CHANGES_REQUESTED',
        changeRequestComment: 'Please break out travel time.',
      },
    );

    await (updateTimeEntryApprovalStatus as any)(
      { user_id: 'manager-1' },
      { tenant: 'tenant-1' },
      {
        entryId: 'entry-1',
        approvalStatus: 'CHANGES_REQUESTED',
        changeRequestComment: 'Please attach the client note too.',
      },
    );

    // Each review cycle goes through the lifecycle engine for the entry's parent sheet; the action
    // itself writes neither the entry nor the sheet.
    expect(runTimeSheetTransitionMock).toHaveBeenCalledTimes(2);
    expect(runTimeSheetTransitionMock).toHaveBeenCalledWith(expect.objectContaining({
      knex: db,
      tenant: 'tenant-1',
      timeSheetId: 'sheet-1',
      operation: 'requestEntryChanges',
      entryIds: ['entry-1'],
      actor: expect.objectContaining({ userId: 'manager-1' }),
    }));
    expect(calls.entryUpdates).toHaveLength(0);
    expect(calls.sheetUpdates).toHaveLength(0);
    expect(createTimeEntryChangeRequestRecordMock).toHaveBeenCalledTimes(2);
    expect(createTimeEntryChangeRequestRecordMock).toHaveBeenNthCalledWith(1, db, {
      tenant: 'tenant-1',
      timeEntryId: 'entry-1',
      timeSheetId: 'sheet-1',
      comment: 'Please break out travel time.',
      createdBy: 'manager-1',
    });
    expect(createTimeEntryChangeRequestRecordMock).toHaveBeenNthCalledWith(2, db, {
      tenant: 'tenant-1',
      timeEntryId: 'entry-1',
      timeSheetId: 'sheet-1',
      comment: 'Please attach the client note too.',
      createdBy: 'manager-1',
    });
  });

  it('T005: blocks change-request creation when the user lacks approval permission', async () => {
    hasPermissionMock.mockResolvedValue(false);
    const { db } = createDbStub({
      existingEntry: {
        entry_id: 'entry-1',
        user_id: 'user-1',
        invoiced: false,
        time_sheet_id: 'sheet-1',
      },
    });
    createTenantKnexMock.mockResolvedValue({ knex: db });

    const { updateTimeEntryApprovalStatus } = await import('../src/actions/timeEntryCrudActions');

    await expect(
      (updateTimeEntryApprovalStatus as any)(
        { user_id: 'manager-1' },
        { tenant: 'tenant-1' },
        {
          entryId: 'entry-1',
          approvalStatus: 'CHANGES_REQUESTED',
          changeRequestComment: 'Please fix this.',
        },
      ),
    ).resolves.toEqual({
      permissionError: 'Permission denied: Cannot update time entry approval status',
    });

    expect(createTimeEntryChangeRequestRecordMock).not.toHaveBeenCalled();
  });

  it('T021/T023/T024/T029: saving an edited entry auto-handles only that entry during CHANGES_REQUESTED and never creates approver feedback', async () => {
    const { db } = createDbStub({
      existingEntry: {
        entry_id: 'entry-1',
        user_id: 'user-1',
        invoiced: false,
        time_sheet_id: 'sheet-1',
      },
      updatedEntry: {
        entry_id: 'entry-1',
        work_item_id: 'non-billable',
        work_item_type: 'non_billable_category',
        start_time: '2026-03-10T09:00:00.000Z',
        end_time: '2026-03-10T10:00:00.000Z',
        created_at: '2026-03-10T09:00:00.000Z',
        updated_at: '2026-03-10T10:00:00.000Z',
        billable_duration: 0,
        notes: 'Updated notes',
        user_id: 'user-1',
        time_sheet_id: 'sheet-1',
        approval_status: 'DRAFT',
        service_id: 'service-1',
        tenant: 'tenant-1',
      },
      timeSheetStatus: 'CHANGES_REQUESTED',
      initialBillableDuration: 0,
    });
    createTenantKnexMock.mockResolvedValue({ knex: db });

    const { saveTimeEntry } = await import('../src/actions/timeEntryCrudActions');

    await (saveTimeEntry as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      {
        entry_id: 'entry-1',
        work_item_id: 'non-billable',
        work_item_type: 'non_billable_category',
        start_time: '2026-03-10T09:00:00.000Z',
        end_time: '2026-03-10T10:00:00.000Z',
        created_at: '2026-03-10T09:00:00.000Z',
        updated_at: '2026-03-10T09:00:00.000Z',
        billable_duration: 0,
        notes: 'Updated notes',
        user_id: 'user-1',
        service_id: 'service-1',
      },
    );

    expect(markTimeEntryChangeRequestsHandledMock).toHaveBeenCalledWith(db, {
      tenant: 'tenant-1',
      timeEntryId: 'entry-1',
      handledBy: 'user-1',
    });
    expect(markTimeEntryChangeRequestsHandledMock).not.toHaveBeenCalledWith(db, {
      tenant: 'tenant-1',
      timeEntryId: 'entry-2',
      handledBy: 'user-1',
    });
    expect(createTimeEntryChangeRequestRecordMock).not.toHaveBeenCalled();
  });

  it('does not auto-handle feedback when saving outside the changes-requested flow', async () => {
    const { db } = createDbStub({
      existingEntry: {
        entry_id: 'entry-1',
        user_id: 'user-1',
        invoiced: false,
        time_sheet_id: 'sheet-1',
      },
      updatedEntry: {
        entry_id: 'entry-1',
        work_item_id: 'non-billable',
        work_item_type: 'non_billable_category',
        start_time: '2026-03-10T09:00:00.000Z',
        end_time: '2026-03-10T10:00:00.000Z',
        created_at: '2026-03-10T09:00:00.000Z',
        updated_at: '2026-03-10T10:00:00.000Z',
        billable_duration: 0,
        notes: 'Updated notes',
        user_id: 'user-1',
        time_sheet_id: 'sheet-1',
        approval_status: 'DRAFT',
        service_id: 'service-1',
        tenant: 'tenant-1',
      },
      timeSheetStatus: 'DRAFT',
      initialBillableDuration: 0,
    });
    createTenantKnexMock.mockResolvedValue({ knex: db });

    const { saveTimeEntry } = await import('../src/actions/timeEntryCrudActions');

    await (saveTimeEntry as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      {
        entry_id: 'entry-1',
        work_item_id: 'non-billable',
        work_item_type: 'non_billable_category',
        start_time: '2026-03-10T09:00:00.000Z',
        end_time: '2026-03-10T10:00:00.000Z',
        created_at: '2026-03-10T09:00:00.000Z',
        updated_at: '2026-03-10T09:00:00.000Z',
        billable_duration: 0,
        notes: 'Updated notes',
        user_id: 'user-1',
        service_id: 'service-1',
      },
    );

    expect(markTimeEntryChangeRequestsHandledMock).not.toHaveBeenCalled();
  });

  it('T003: saveTimeEntry resolves default contract line using effective work date for backdated/current/future entries', async () => {
    const { saveTimeEntry } = await import('../src/actions/timeEntryCrudActions');

    const scenarios = [
      { label: 'backdated', startTime: '2025-01-15T09:00:00.000Z', expectedEffectiveDate: '2025-01-15' },
      { label: 'current', startTime: '2026-03-10T09:00:00.000Z', expectedEffectiveDate: '2026-03-10' },
      { label: 'future', startTime: '2027-11-02T09:00:00.000Z', expectedEffectiveDate: '2027-11-02' },
    ];

    for (const scenario of scenarios) {
      resolveContractLineSelectionMock.mockClear();
      const { db } = createDbStub({
        existingEntry: {
          entry_id: `entry-${scenario.label}`,
          user_id: 'user-1',
          invoiced: false,
          time_sheet_id: 'sheet-1',
        },
        updatedEntry: {
          entry_id: `entry-${scenario.label}`,
          work_item_id: 'non-billable',
          work_item_type: 'non_billable_category',
          start_time: scenario.startTime,
          end_time: scenario.startTime.replace('09:00:00.000Z', '10:00:00.000Z'),
          created_at: scenario.startTime,
          updated_at: scenario.startTime,
          billable_duration: 60,
          notes: `${scenario.label} update`,
          user_id: 'user-1',
          time_sheet_id: 'sheet-1',
          approval_status: 'DRAFT',
          service_id: 'service-1',
          tenant: 'tenant-1',
        },
        timeSheetStatus: 'DRAFT',
        initialBillableDuration: 60,
      });
      createTenantKnexMock.mockResolvedValue({ knex: db });

      await (saveTimeEntry as any)(
        { user_id: 'user-1' },
        { tenant: 'tenant-1' },
        {
          entry_id: `entry-${scenario.label}`,
          work_item_id: 'non-billable',
          work_item_type: 'non_billable_category',
          start_time: scenario.startTime,
          end_time: scenario.startTime.replace('09:00:00.000Z', '10:00:00.000Z'),
          created_at: scenario.startTime,
          updated_at: scenario.startTime,
          billable_duration: 60,
          notes: `${scenario.label} update`,
          user_id: 'user-1',
          service_id: 'service-1',
        },
      );

      expect(resolveContractLineSelectionMock).toHaveBeenCalledWith(
        null,
        'service-1',
        scenario.expectedEffectiveDate,
        // The work item's billing profile narrows a multi-candidate field.
        { billingProfileId: null },
      );
    }
  });

  it('rejects save payloads that omit service_id', async () => {
    const { saveTimeEntryParamsSchema } = await import('../src/actions/timeEntrySchemas');

    expect(() => saveTimeEntryParamsSchema.parse({
      entry_id: 'entry-1',
      work_item_id: 'non-billable',
      work_item_type: 'non_billable_category',
      start_time: '2026-03-10T09:00:00.000Z',
      end_time: '2026-03-10T10:00:00.000Z',
      created_at: '2026-03-10T09:00:00.000Z',
      updated_at: '2026-03-10T09:00:00.000Z',
      billable_duration: 0,
      notes: 'Updated notes',
      user_id: 'user-1',
      tenant: 'tenant-1',
    })).toThrowError(ZodError);
  });

  it.each([
    [undefined, 'Ad hoc entry'],
    ['Main Office Visit', 'Main Office Visit'],
  ] as const)('uses sentence case only for the fallback when the schedule title is %s', async (scheduleTitle, expected) => {
    const date = new Date('2026-03-10T09:00:00Z');
    const { db } = createDbStub({
      scheduleTitle,
      existingEntry: {
        user_id: 'user-1', work_item_type: 'ad_hoc', work_item_id: 'schedule-1',
        start_time: date, end_time: date, created_at: date, updated_at: date,
      },
    });
    createTenantKnexMock.mockResolvedValue({ knex: db });
    const { getTimeEntryById } = await import('../src/actions/timeEntryCrudActions');
    const result = await (getTimeEntryById as any)({ user_id: 'user-1' }, { tenant: 'tenant-1' }, 'entry-1');
    expect(result.workItem.name).toBe(expected);
  });

  it('T012: fetchTimeEntriesForTimeSheet returns entry-level feedback alongside entry data', async () => {
    const db = createFetchEntriesDbStub();
    createTenantKnexMock.mockResolvedValue({ knex: db });
    fetchTimeEntryChangeRequestsForEntryIdsFromDbMock.mockResolvedValue(
      new Map([
        [
          'entry-1',
          [
            {
              change_request_id: 'cr-1',
              time_entry_id: 'entry-1',
              time_sheet_id: 'sheet-1',
              comment: 'Please split out the admin block.',
              created_at: '2026-03-10T11:00:00.000Z',
              created_by: 'manager-1',
              tenant: 'tenant-1',
            },
          ],
        ],
      ]),
    );

    const { fetchTimeEntriesForTimeSheet } = await import('../src/actions/timeEntryCrudActions');

    const result = await (fetchTimeEntriesForTimeSheet as any)(
      { user_id: 'viewer-1' },
      { tenant: 'tenant-1' },
      'sheet-1',
    );

    // The viewer is not the sheet's owner, so the operational entry on it is left out.
    expect(result.map((entry: any) => entry.entry_id)).toEqual(['entry-1']);
    expect(result[0].latest_change_request?.change_request_id).toBe('cr-1');
    expect(result[0].change_request_state).toBe('unresolved');
    expect(result[0].change_requests?.[0].comment).toBe('Please split out the admin block.');
  });

  it('rejects creating an entry on a locked target sheet without writing', async () => {
    const { db, calls } = createDbStub({ timeSheetStatus: 'SUBMITTED' });
    createTenantKnexMock.mockResolvedValue({ knex: db });

    const { saveTimeEntry } = await import('../src/actions/timeEntryCrudActions');

    const result = await (saveTimeEntry as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      {
        work_item_id: 'ticket-1',
        work_item_type: 'ticket',
        start_time: '2026-03-10T09:00:00.000Z',
        end_time: '2026-03-10T10:00:00.000Z',
        billable_duration: 60,
        notes: 'Should not persist',
        user_id: 'user-1',
        created_at: '2026-03-10T09:00:00.000Z',
        updated_at: '2026-03-10T09:00:00.000Z',
        service_id: 'service-1',
        time_sheet_id: 'sheet-1',
      },
    );

    expect(result.actionError).toBeDefined();
    expect(result.actionError).toContain('locked');
    expect(calls.entryUpdates).toHaveLength(0);
  });

  it('rejects updating an entry whose original sheet is locked', async () => {
    const { db, calls } = createDbStub({
      existingEntry: {
        entry_id: 'entry-1',
        user_id: 'user-1',
        invoiced: false,
        time_sheet_id: 'sheet-1',
      },
      timeSheetStatus: 'APPROVED',
    });
    createTenantKnexMock.mockResolvedValue({ knex: db });

    const { saveTimeEntry } = await import('../src/actions/timeEntryCrudActions');

    const result = await (saveTimeEntry as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      {
        entry_id: 'entry-1',
        work_item_id: 'non-billable',
        work_item_type: 'non_billable_category',
        start_time: '2026-03-10T09:00:00.000Z',
        end_time: '2026-03-10T10:00:00.000Z',
        billable_duration: 0,
        notes: 'Should not persist',
        user_id: 'user-1',
        created_at: '2026-03-10T09:00:00.000Z',
        updated_at: '2026-03-10T09:00:00.000Z',
        service_id: 'service-1',
      },
    );

    expect(result.actionError).toBeDefined();
    expect(result.actionError).toContain('locked');
    expect(calls.entryUpdates).toHaveLength(0);
  });
});
