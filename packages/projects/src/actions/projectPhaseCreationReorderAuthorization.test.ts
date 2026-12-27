import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decision: { allowed: true, redactedFields: [] as string[] },
  addedPhases: [] as Array<Record<string, unknown>>,
  writes: [] as Array<{ table: string; data: Record<string, unknown> }>,
  phase: { phase_id: 'phase1', project_id: 'p1', order_key: 'a0' },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ fn: { now: () => new Date() } }),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({ table: (table: string) => {
    const builder: any = {
      where() { return builder; },
      select() { return builder; },
      async first() { return { ...state.phase }; },
      async update(data: Record<string, unknown>) { state.writes.push({ table, data }); return 1; },
    };
    return builder;
  } }),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1', wbs_code: '4' }),
  getPhases: async () => [],
  addPhase: async (_trx: unknown, _tenant: string, data: Record<string, unknown>) => { state.addedPhases.push(data); return { phase_id: 'phase-new', ...data } as any; },
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async () =>
    action === 'read' ? { allowed: true, redactedFields: [] } : state.decision,
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../lib/orderingUtils', () => ({ OrderingService: { generateKeyForPosition: () => 'a1' } }));

import { addProjectPhase, reorderPhase } from './projectActions';

const input = {
  project_id: 'p1', phase_name: 'New phase', description: null,
  start_date: new Date('2026-01-01'), end_date: new Date('2026-01-31'),
  status: 'planned', order_number: 1, wbs_code: '4.1', service_id: '00000000-0000-4000-8000-000000000001',
};

describe('phase creation and ordering enforce effective update field decisions', () => {
  beforeEach(() => {
    state.decision = { allowed: true, redactedFields: [] };
    state.addedPhases = [];
    state.writes = [];
  });

  it.each([
    ['denied update', { allowed: false, redactedFields: [] }, null],
    ['wildcard', { allowed: true, redactedFields: ['*'] }, null],
    ['status', { allowed: true, redactedFields: ['project_phase.status'] }, 'status'],
    ['service_id', { allowed: true, redactedFields: ['project_phase.service_id'] }, 'service_id'],
    ['unrestricted', { allowed: true, redactedFields: [] }, 'success'],
  ])('authorizes the persisted phase fields for %s', async (_label, decision, expected) => {
    state.decision = decision;
    await addProjectPhase(input as any);
    expect(state.addedPhases).toHaveLength(expected === 'success' ? 1 : 0);
    if (expected === 'success') expect(state.addedPhases[0]).toMatchObject({ status: 'planned', service_id: input.service_id });
  });

  it.each([
    ['denied update', { allowed: false, redactedFields: [] }],
    ['wildcard', { allowed: true, redactedFields: ['project.*'] }],
    ['order key field', { allowed: true, redactedFields: ['project_phase.order_key'] }],
    ['updated timestamp', { allowed: true, redactedFields: ['project_phase.updated_at'] }],
  ])('blocks phase reorder before persistence under %s', async (_label, decision) => {
    state.decision = decision;
    await reorderPhase('phase1');
    expect(state.writes).toEqual([]);
  });

  it('persists phase ordering when the effective update decision is unrestricted', async () => {
    await reorderPhase('phase1');
    expect(state.writes).toEqual([{ table: 'project_phases', data: { order_key: 'a1', updated_at: expect.any(Date) } }]);
  });
});
