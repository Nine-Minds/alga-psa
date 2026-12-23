/**
 * The server is authoritative for a task's WBS. TaskForm sends `wbs_code: ''` on
 * create, and the model must persist the hierarchical code generated from the
 * phase's real WBS, never the caller's placeholder or a bogus value.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const inserts = vi.hoisted(() => [] as Record<string, any>[]);
const getPhaseById = vi.hoisted(() => vi.fn());
const generateNextWbsCode = vi.hoisted(() => vi.fn());

/** Fresh chainable table stub per table() call; captures the insert payload. */
function stubTable(): any {
  const builder: any = {
    where: () => builder,
    orderBy: () => builder,
    first: async () => null,
    insert: (payload: Record<string, any>) => {
      inserts.push(payload);
      return builder;
    },
    returning: async () => [inserts[inserts.length - 1]],
  };
  return builder;
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => stubTable() }),
}));

vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({
  assertHumanWorkAssignee: vi.fn(),
}));

vi.mock('@alga-psa/shared/billingClients/ticketProjectAttribution', () => ({
  billableTicketProjectsQuery: vi.fn(),
}));

vi.mock('./project', () => ({
  default: { getPhaseById, generateNextWbsCode },
}));

import ProjectTaskModel from './projectTask';

const knexStub: any = { fn: { now: () => new Date() } };

describe('ProjectTaskModel.addTask WBS generation', () => {
  beforeEach(() => {
    inserts.length = 0;
    vi.clearAllMocks();
    getPhaseById.mockResolvedValue({ phase_id: 'phase-1', wbs_code: '1.2' });
    generateNextWbsCode.mockResolvedValue('1.2.1');
  });

  it.each(['', '9.9.9'])('persists the phase-generated WBS instead of the caller-supplied %j', async (supplied) => {
    const task = await ProjectTaskModel.addTask(knexStub, 'tenant-1', 'phase-1', { wbs_code: supplied, project_status_mapping_id: 'status-mapping' } as any);

    const payload = inserts.at(-1)!;
    expect(payload.wbs_code).toBe('1.2.1');
    expect(payload.wbs_code).not.toBe(supplied);
    expect(payload.phase_id).toBe('phase-1');
    expect(getPhaseById).toHaveBeenCalledWith(knexStub, 'tenant-1', 'phase-1');
    expect(generateNextWbsCode).toHaveBeenCalledWith(knexStub, 'tenant-1', '1.2');
    expect(generateNextWbsCode).not.toHaveBeenCalledWith(knexStub, 'tenant-1', supplied);
    expect(task).toMatchObject({ wbs_code: '1.2.1', phase_id: 'phase-1' });
  });
});
