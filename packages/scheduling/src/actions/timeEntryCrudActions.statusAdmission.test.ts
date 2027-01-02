// @vitest-environment node
/**
 * `saveTimeEntry` refuses a submitted `approval_status` that changes nothing-admissible BEFORE a time source sees
 * the call and before anything is written: a new entry admits DRAFT, an existing one its stored status.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  stored: null as { approval_status: string } | null,
  delegate: vi.fn(),
  surfaceKind: null as string | null,
  persist: vi.fn(),
  logSession: vi.fn(),
  loadProductPrincipal: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({
    knex: { transaction: async (cb: (trx: unknown) => unknown) => cb({}) },
    tenant: 'tenant-1',
  })),
  withTransaction: (knex: any, callback: (trx: any) => unknown) => knex.transaction(callback),
  tenantDb: vi.fn(() => ({ table: () => ({ where: () => ({ select: async () => [], first: async () => h.stored }) }), tenantJoin: () => undefined })),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: (...a: unknown[]) => h.loadProductPrincipal(...a),
}));
vi.mock('../lib/timeEntryWriteCore', () => ({
  deleteTimeEntryCore: vi.fn(),
  persistTimeEntry: (...a: unknown[]) => h.persist(...a),
  publishPersistedTimeEntryEvents: vi.fn(),
}));
vi.mock('../lib/stopwatch/stopwatchCore', () => ({ logSession: (...a: unknown[]) => h.logSession(...a) }));
vi.mock('../lib/timeEntryAuthorizationSql', () => ({ resolveTimeEntryReadScope: vi.fn() }));
vi.mock('./timeEntryDelegationAuth', () => ({ assertCanActOnBehalf: vi.fn(), assertCanApproveSubject: vi.fn() }));
vi.mock('./timeEntryChangeRequestActions', () => ({
  createTimeEntryChangeRequestRecord: vi.fn(), fetchTimeEntryChangeRequestsForEntryIdsFromDb: vi.fn(),
}));
vi.mock('../lib/timeEntryChangeRequests', () => ({ attachTimeEntryChangeRequests: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({
  buildTimeEntryApprovedPayload: vi.fn(), buildTimeEntrySubmittedPayload: vi.fn(), toWorkflowTimeEntryWorkItemType: vi.fn(),
}));

vi.mock('../lib/timeSource', () => ({ delegateToTimeSource: (...a: unknown[]) => h.delegate(...a) }));

import { saveTimeEntry } from './timeEntryCrudActions';

const payload = (extra: Record<string, unknown> = {}) => ({
  work_item_id: 'cat-1', work_item_type: 'non_billable_category', notes: 'n', user_id: 'user-1',
  start_time: '2026-09-01T12:00:00Z', end_time: '2026-09-01T13:00:00Z',
  created_at: '2026-09-01T12:00:00Z', updated_at: '2026-09-01T12:00:00Z',
  billable_duration: 60, ...extra,
}) as any;
const save = (entry: unknown) => (saveTimeEntry as any)(entry);

describe('saveTimeEntry approval_status admission', () => {
  beforeEach(() => {
    h.stored = null;
    h.delegate.mockReset();
    h.delegate.mockResolvedValue({ handled: true, value: 'delegated' });
    h.persist.mockReset();
  });

  it('refuses a new entry that asks for APPROVED before delegating or writing', async () => {
    const result = await save(payload({ approval_status: 'APPROVED' }));
    expect(result).toEqual({ actionError: 'approval_status is managed by the time-sheet lifecycle' });
    expect(h.delegate).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('refuses a change of the stored status before delegating or writing', async () => {
    h.stored = { approval_status: 'SUBMITTED' };
    const result = await save(payload({ entry_id: 'e1', approval_status: 'APPROVED' }));
    expect(result).toEqual({ actionError: 'approval_status is managed by the time-sheet lifecycle' });
    expect(h.delegate).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('accepts the unchanged stored status and reaches the source', async () => {
    h.stored = { approval_status: 'SUBMITTED' };
    await expect(save(payload({ entry_id: 'e1', approval_status: 'SUBMITTED' }))).resolves.toBe('delegated');
    expect(h.delegate).toHaveBeenCalledTimes(1);
  });

  it('accepts DRAFT on a new entry and reaches the source', async () => {
    await expect(save(payload({ approval_status: 'DRAFT' }))).resolves.toBe('delegated');
    expect(h.delegate).toHaveBeenCalledTimes(1);
  });
});
