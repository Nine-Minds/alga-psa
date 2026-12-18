/**
 * F067: a write in operational mode (the server resolved a seat principal) stores the operational field set
 * from `operationalTimeEntryFields()` and runs neither contract resolution nor billing allocation. The
 * commercial path (no mode, or `commercial`) is unchanged: it resolves the contract and reconciles allocations.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  inserts: [] as Array<{ table: string; row: any }>,
  updates: [] as Array<{ table: string; row: any }>,
  existing: undefined as any,
  sheet: undefined as any,
  resolveTimeEntryContract: vi.fn(async () => ({ contractLineId: 'line-1', source: 'auto_unique_service' })),
  reconcile: vi.fn(async () => ({ prepaidBlockUsage: undefined })),
}));

function builder(table: string) {
  const b: any = {
    where: () => b, orWhere: () => b, forUpdate: () => b, select: () => b,
    first: async () => (
      table === 'time_entries'
        ? h.existing
        : table === 'time_sheets'
          ? h.sheet
          : table === 'tickets'
            ? { assigned_to: null }
            : undefined
    ),
    insert: (row: any) => { h.inserts.push({ table, row }); return { returning: async () => [row] }; },
    update: (row: any) => {
      h.updates.push({ table, row });
      const result: any = Promise.resolve(1);
      result.returning = async () => [{ ...row, entry_id: h.existing?.entry_id }];
      return result;
    },
  };
  return b;
}

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  tenantDb: () => ({ table: (name: string) => builder(name), tenantJoin: () => undefined }),
  resolveUserTimeZone: async () => 'UTC',
  recordTicketAssigneeChange: vi.fn(),
  recalculateProjectTaskActualHoursForEntryChange: vi.fn(),
}));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({ assertRecordCreateAllowed: vi.fn(), assertWorkItemParentAllowed: vi.fn(), RecordCreateDeniedError: class extends Error {} }));
vi.mock('../timeEntryAuthorization', () => ({
  authorizeTimeEntryMutation: vi.fn(async () => ({ allowed: true, reasons: [] })),
  assertTimeEntryWorkItemAccess: vi.fn(async () => ({})),
  canStaffTicketOnTimeEntry: vi.fn(async () => true),
  canStaffProjectTaskOnTimeEntry: vi.fn(async () => true),
}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({
  assertHumanWorkAssignee: vi.fn(), assertHumanWorkOwner: vi.fn(), timeEntryWorkItem: vi.fn(),
}));
vi.mock('@product/service-principals/entry', () => ({ stampTimeEntryAttribution: async () => ({}) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('../../actions/timeEntryHelpers', () => ({ getClientIdForWorkItem: vi.fn() }));
vi.mock('../../actions/timeEntryDelegationAuth', () => ({ assertCanActOnBehalf: vi.fn() }));
vi.mock('../../actions/timeEntryChangeRequestActions', () => ({ markTimeEntryChangeRequestsHandled: vi.fn() }));
vi.mock('../timeEntryContract', () => ({ resolveTimeEntryContract: h.resolveTimeEntryContract }));
vi.mock('../timeEntryBillingAllocations', () => ({ reconcileTimeEntryBillingAllocations: h.reconcile }));

import { assertTimeEntryDeletableInTrx, persistTimeEntry } from '../timeEntryWriteCore';

const actor: any = { user_id: 'user-1' };
const base = {
  work_item_id: 'ticket-1', work_item_type: 'ticket', notes: 'n', approval_status: 'DRAFT',
  start_time: '2026-09-01T12:00:00Z', end_time: '2026-09-01T13:30:00Z', billable_duration: 90,
  created_at: '2026-09-01T12:00:00Z', updated_at: '2026-09-01T12:00:00Z',
} as any;

const insertedEntry = () => h.inserts.find((i) => i.table === 'time_entries')!.row;

describe('persistTimeEntry operational mode', () => {
  beforeEach(() => {
    h.inserts.length = 0; h.updates.length = 0; h.existing = undefined; h.sheet = undefined;
    h.resolveTimeEntryContract.mockClear(); h.reconcile.mockClear();
  });

  it('writes the operational field set and skips contract resolution and allocation', async () => {
    const result = await persistTimeEntry({} as any, { tenant: 't', actor, mode: 'operational', entry: { ...base } });
    expect(insertedEntry()).toMatchObject({
      billing_mode: 'operational', billable_duration: 0, service_id: null, contract_line_id: null,
      contract_line_source: null, tax_rate_id: null, tax_region: null, invoiced: false,
    });
    // Actual effort stays in the instants.
    expect(new Date(insertedEntry().start_time).toISOString()).toBe('2026-09-01T12:00:00.000Z');
    expect(new Date(insertedEntry().end_time).toISOString()).toBe('2026-09-01T13:30:00.000Z');
    expect(result.finalBillableDuration).toBe(0);
    expect(h.resolveTimeEntryContract).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it.each([
    ['service_id', { service_id: 'service-1' }],
    ['contract_line_id', { contract_line_id: 'line-1' }],
    ['tax_rate_id', { tax_rate_id: 'rate-1' }],
    ['tax_region', { tax_region: 'US-NY' }],
  ])('rejects a commercial field (%s) with OPERATIONAL_TIME_COMMERCIAL_FIELDS and writes nothing', async (_n, extra) => {
    await expect(persistTimeEntry({} as any, { tenant: 't', actor, mode: 'operational', entry: { ...base, ...extra } }))
      .rejects.toMatchObject({ code: 'OPERATIONAL_TIME_COMMERCIAL_FIELDS' });
    expect(h.inserts.filter((i) => i.table === 'time_entries')).toHaveLength(0);
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it('refuses to turn an existing commercial entry operational', async () => {
    h.existing = { entry_id: 'e1', user_id: 'user-1', invoiced: false, billing_mode: 'commercial' };
    await expect(persistTimeEntry({} as any, { tenant: 't', actor, mode: 'operational', entry: { ...base, entry_id: 'e1' } }))
      .rejects.toThrow('A commercial time entry cannot be saved as operational.');
    expect(h.updates.filter((u) => u.table === 'time_entries')).toHaveLength(0);
  });

  it.each([['omitted', undefined], ['commercial', 'commercial' as const]])(
    'keeps the commercial path when mode is %s: resolves the contract and reconciles allocations',
    async (_n, mode) => {
      await persistTimeEntry({} as any, { tenant: 't', actor, ...(mode ? { mode } : {}), entry: { ...base, service_id: 'service-1' } });
      const row = insertedEntry();
      expect(row.service_id).toBe('service-1');
      expect(row.contract_line_id).toBe('line-1');
      expect(row.billable_duration).toBe(90);
      expect(row).not.toHaveProperty('billing_mode');
      expect(h.resolveTimeEntryContract).toHaveBeenCalledTimes(1);
      expect(h.reconcile).toHaveBeenCalledTimes(1);
    },
  );
});

describe('assertTimeEntryDeletableInTrx operational vs commercial approval lifecycle', () => {
  beforeEach(() => {
    h.existing = undefined;
    h.sheet = undefined;
  });

  describe('persistTimeEntry audited corrections', () => {
    const entry = { ...base, entry_id: 'entry-1', time_sheet_id: 'sheet-1', service_id: 'service-1' };

    beforeEach(() => {
      h.updates.length = 0;
      h.existing = {
        ...entry, user_id: 'owner', billing_mode: 'commercial', invoiced: false, approval_status: 'SUBMITTED',
      };
      h.sheet = {
        user_id: 'owner', approval_status: 'SUBMITTED', start_date: '2026-09-01', end_date: '2026-09-08',
      };
      h.reconcile.mockClear();
    });

    it('lets an audited correction reuse billing for a submitted sheet, without moving or approving the entry', async () => {
      await expect(persistTimeEntry({} as any, { tenant: 't', actor, entry }))
        .rejects.toThrow('Time sheet is not editable');
      expect(h.updates).toHaveLength(0);

      await persistTimeEntry({} as any, { tenant: 't', actor, entry, auditedCorrection: true });
      const saved = h.updates.find((update) => update.table === 'time_entries')!.row;
      expect(saved).toMatchObject({ notes: 'n', updated_by: actor.user_id });
      expect(saved.work_item_id).toBeUndefined();
      expect(saved.time_sheet_id).toBeUndefined();
      expect(saved).not.toHaveProperty('approval_status');
      expect(saved).not.toHaveProperty('user_id');
      expect(h.reconcile).toHaveBeenCalledTimes(1);
    });

    it('prevents ordinary manual updates from claiming ownership of another user’s draft entry', async () => {
      h.sheet.approval_status = 'DRAFT';
      await expect(persistTimeEntry({} as any, {
        tenant: 't', actor, entry: { ...entry, user_id: actor.user_id }, requireOwnEntry: true,
      })).rejects.toThrow('Use an audited correction');
      expect(h.updates).toHaveLength(0);
    });
  });

  it('allows deleting an operational entry on a DRAFT sheet or standalone even when approval_status is APPROVED', async () => {
    h.sheet = { approval_status: 'DRAFT' };
    h.existing = { entry_id: 'op-1', time_sheet_id: 'sheet-1', billing_mode: 'operational', approval_status: 'APPROVED', invoiced: false };
    await expect(assertTimeEntryDeletableInTrx({} as any, 't', 'op-1')).resolves.toMatchObject({ entry_id: 'op-1' });

    h.sheet = undefined;
    h.existing = { entry_id: 'op-2', time_sheet_id: null, billing_mode: 'operational', approval_status: 'APPROVED', invoiced: false };
    await expect(assertTimeEntryDeletableInTrx({} as any, 't', 'op-2')).resolves.toMatchObject({ entry_id: 'op-2' });
  });

  it('still blocks deleting an APPROVED or SUBMITTED commercial entry', async () => {
    h.sheet = { approval_status: 'DRAFT' };
    h.existing = { entry_id: 'com-1', time_sheet_id: 'sheet-1', billing_mode: 'commercial', approval_status: 'APPROVED', invoiced: false };
    await expect(assertTimeEntryDeletableInTrx({} as any, 't', 'com-1')).rejects.toThrow('Cannot delete approved time entries');

    h.sheet = undefined;
    h.existing = { entry_id: 'com-2', time_sheet_id: null, billing_mode: 'commercial', approval_status: 'SUBMITTED', invoiced: false };
    await expect(assertTimeEntryDeletableInTrx({} as any, 't', 'com-2')).rejects.toThrow('Time entry is not editable');
  });

  it('still blocks deleting an invoiced operational entry', async () => {
    h.existing = { entry_id: 'op-inv', time_sheet_id: null, billing_mode: 'operational', approval_status: 'DRAFT', invoiced: true };
    await expect(assertTimeEntryDeletableInTrx({} as any, 't', 'op-inv'))
      .rejects.toThrow('This time entry has already been invoiced and cannot be deleted.');
  });
});
