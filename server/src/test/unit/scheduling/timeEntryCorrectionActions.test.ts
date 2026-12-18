import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  actor: { user_id: 'actor', user_type: 'internal' },
  hasPermission: vi.fn(),
  tenantDb: vi.fn(),
  transaction: vi.fn(),
  trx: {},
  auditLog: vi.fn(),
  persist: vi.fn(),
  publish: vi.fn(),
  visible: vi.fn(),
  readRecord: vi.fn(),
  canDelegate: vi.fn(),
  canApproveSubject: vi.fn(),
  mutation: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  checkMultiplePermissions: (user: unknown, checks: Array<{ resource: string; action: string }>) =>
    Promise.all(checks.map(async ({ resource, action }) => ({ resource, action, granted: await mocks.hasPermission(user, resource, action) }))),
  withAuth: (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => fn(mocks.actor, { tenant: 'tenant' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { transaction: mocks.transaction } }),
  tenantDb: mocks.tenantDb,
  auditLog: mocks.auditLog,
  truncateToMinute: (stamp: string) => new Date(Math.floor(Date.parse(stamp) / 60000) * 60000),
}));
vi.mock('@shared/services/productAccessGuard', () => ({ assertPsaOnlyTenantAccess: vi.fn() }));
vi.mock('../../../../../packages/scheduling/src/lib/seatTimeAccess', () => ({ isSeatTimePrincipal: vi.fn(async () => false) }));
vi.mock('../../../../../packages/scheduling/src/lib/timeEntryAuthorization', () => ({
  assertTimeEntryWorkItemAccess: vi.fn(),
  authorizeTimeEntryMutation: mocks.mutation,
}));
vi.mock('../../../../../packages/scheduling/src/lib/timeEntryAuthorizationSql', () => ({
  resolveTimeEntryReadScope: async () => ({ apply: vi.fn() }),
  resolveFullTimeEntryReadScope: async () => ({ authorizeRecord: mocks.readRecord }),
}));
vi.mock('../../../../../packages/scheduling/src/lib/timeEntryWriteCore', () => ({
  persistTimeEntry: mocks.persist,
  publishPersistedTimeEntryEvents: mocks.publish,
}));
vi.mock('../../../../../packages/scheduling/src/actions/timeEntryDelegationAuth', () => ({
  assertCanActOnBehalf: mocks.canDelegate,
  assertCanApproveSubject: mocks.canApproveSubject,
}));
vi.mock('../../../../../packages/scheduling/src/actions/timeEntryTicketActions', () => ({
  fetchTimeEntriesForTicketCore: mocks.visible,
}));

import { correctTimeEntry } from '../../../../../packages/scheduling/src/actions/timeEntryCorrectionActions';

const entryId = 'c5735ce3-19eb-4d61-9351-9fa3d4295b93';
const ticketId = 'bd6a262f-c96e-4809-9762-4e207893bdd6';
const sheetId = '038ad9b7-053e-4b46-b818-dcb034b721a5';
const ticket = { kind: 'ticket', ticketId } as const;
const approval = { kind: 'approval', sheetId } as const;
const stamp = '2026-12-18T12:00:00Z';
const original = {
  entry_id: entryId, user_id: 'owner', billing_mode: 'commercial', invoiced: false,
  approval_status: 'SUBMITTED', time_sheet_id: sheetId, work_item_type: 'ticket', work_item_id: ticketId,
  notes: 'Original', service_id: 'service', billable_duration: 60,
  start_time: stamp, end_time: '2026-12-18T13:00:00Z', created_at: stamp, updated_at: stamp,
};
const changes = {
  ...original, notes: 'Corrected', user_id: 'forged-owner', approval_status: 'APPROVED',
  time_sheet_id: 'forged-sheet', work_item_id: 'forged-ticket', stopwatch_session_id: 'forged-stopwatch',
};

let row: typeof original;
let sheetStatus: string;
let lockOrder: string[];

beforeEach(() => {
  vi.resetAllMocks();
  row = { ...original };
  sheetStatus = 'SUBMITTED';
  lockOrder = [];
  mocks.hasPermission.mockResolvedValue(true);
  mocks.visible.mockResolvedValue({ entries: [{ entry_id: entryId }] });
  mocks.readRecord.mockResolvedValue({ allowed: true, redactedFields: [] });
  mocks.mutation.mockResolvedValue({ allowed: true });
  mocks.transaction.mockImplementation(async (run) => {
    const snapshot = row;
    try { return await run(mocks.trx); } catch (error) { row = snapshot; throw error; }
  });
  mocks.tenantDb.mockImplementation(() => ({
    table: (table: string) => {
      const filters: Record<string, unknown> = {};
      const query = {
        where: (key: string | Record<string, unknown>, value: unknown) => {
          if (typeof key === 'string') filters[key.split('.').at(-1)!] = value;
          else Object.assign(filters, key);
          return query;
        },
        clone: () => query,
        forUpdate: () => { lockOrder.push(table); return query; },
        first: async () => {
          const record = table === 'time_entries'
            ? row
            : { id: sheetId, user_id: 'owner', approval_status: sheetStatus, period_id: 'period' };
          return Object.entries(filters).every(([key, value]) => Reflect.get(record, key) === value) ? record : undefined;
        },
      };
      return query;
    },
  }));
  mocks.persist.mockImplementation(async (_trx, input) => {
    row = { ...row, notes: input.entry.notes };
    return { entry: row };
  });
});

describe('audited cross-user time entry corrections', () => {
  it.each([ticket, approval])('audits a submitted entry from $kind on the same transaction', async (surface) => {
    const result = await correctTimeEntry(surface, entryId, changes, '  Corrected after review  ');
    expect(result).toMatchObject({ notes: 'Corrected' });
    expect(lockOrder).toEqual(['time_sheets', 'time_entries']);
    expect(mocks.persist).toHaveBeenCalledWith(mocks.trx, expect.objectContaining({
      auditedCorrection: true,
      entry: expect.objectContaining({ entry_id: entryId, user_id: 'owner', work_item_id: ticketId, time_sheet_id: sheetId }),
    }));
    expect(mocks.persist.mock.calls[0][1].entry).not.toHaveProperty('approval_status');
    expect(mocks.persist.mock.calls[0][1].entry).not.toHaveProperty('stopwatch_session_id');
    expect(mocks.auditLog).toHaveBeenCalledWith(mocks.trx, expect.objectContaining({
      tenant: 'tenant', userId: 'actor', tableName: 'time_entries', recordId: entryId,
      changedData: { notes: { before: 'Original', after: 'Corrected' } },
      details: { owner_user_id: 'owner', reason: 'Corrected after review', surface: surface.kind },
    }));
  });

  it.each([ticket, approval])('rejects Approve and Update without the special action on $kind', async (surface) => {
    mocks.hasPermission.mockImplementation(async (_user, _resource, action) => action !== 'edit_others');
    await expect(correctTimeEntry(surface, entryId, changes, 'Reason')).resolves.toHaveProperty('permissionError');
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('rejects blank reasons, hidden entries, a different ticket, and delegation failures', async () => {
    await expect(correctTimeEntry(ticket, entryId, changes, ' \t ')).resolves.toHaveProperty('actionError');
    expect(mocks.transaction).not.toHaveBeenCalled();
    await expect(correctTimeEntry({ ...ticket, ticketId: sheetId }, entryId, changes, 'Reason')).resolves.toHaveProperty('actionError');
    mocks.visible.mockResolvedValueOnce({ entries: [] });
    await expect(correctTimeEntry(ticket, entryId, changes, 'Reason')).resolves.toHaveProperty('actionError');
    mocks.canApproveSubject.mockRejectedValueOnce(new Error('Permission denied: Outside approval scope'));
    await expect(correctTimeEntry(approval, entryId, changes, 'Reason')).resolves.toHaveProperty('permissionError');
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('rejects approved entries, approved sheets, and invoiced entries', async () => {
    row = { ...row, approval_status: 'APPROVED' };
    await expect(correctTimeEntry(approval, entryId, changes, 'Reason')).resolves.toHaveProperty('actionError');
    row = { ...original };
    sheetStatus = 'APPROVED';
    await expect(correctTimeEntry(ticket, entryId, changes, 'Reason')).resolves.toHaveProperty('actionError');
    sheetStatus = 'DRAFT';
    row = { ...original, approval_status: 'DRAFT', invoiced: true };
    await expect(correctTimeEntry(ticket, entryId, changes, 'Reason')).resolves.toHaveProperty('actionError');
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('rolls back a draft correction and publishes nothing when auditing fails', async () => {
    row = { ...row, approval_status: 'DRAFT' };
    sheetStatus = 'DRAFT';
    mocks.auditLog.mockRejectedValueOnce(new Error('Audit unavailable'));
    await expect(correctTimeEntry(ticket, entryId, changes, 'Reason')).rejects.toThrow('Audit unavailable');
    expect(row.notes).toBe(original.notes);
    expect(mocks.publish).not.toHaveBeenCalled();
  });
});
