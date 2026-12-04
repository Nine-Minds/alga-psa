import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  persisted: { phase: 'initial phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31', task: 'initial task', status: 'initial status', mapping: 'initial mapping' },
  statusProjects: ['p1', 'p2'],
  writes: [] as string[],
  foreignTask: false,
  readDecisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  deleted: { phase: false, project: false, status: false },
  deletingTaskIds: [] as string[],
  dependencyRows: [] as { predecessor_task_id: string; successor_task_id: string }[],
  dependencyProjectIds: [] as string[],
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({
    table(name: string) {
      const builder: any = {
        where: (conditions: Record<string, string> | string) => {
          if (typeof conditions === 'object' && conditions['pt.task_id'] === 'foreign-task') state.foreignTask = true;
          return builder;
        },
        whereNull: () => builder,
        whereIn: () => builder,
        orderBy: () => builder,
        join: (_table: string, callback: (this: any) => void) => {
          callback.call({ on() { return this; }, andOn() { return this; } });
          return builder;
        },
        first: async () => state.foreignTask ? undefined : name.includes('project_phases') ? { project_id: 'p1' } : { phase_id: 'ph1' },
        select: () => builder,
        then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(
          name.includes('project_status_mappings') ? state.statusProjects.map((project_id) => ({ project_id }))
            : name.includes('project_task_dependencies') ? state.dependencyRows
              : name.includes('project_tasks as pt') ? state.dependencyProjectIds.map((project_id) => ({ project_id }))
                : []
        ).then(resolve, reject),
        update: () => { state.writes.push(name.includes('project_billing_schedule_entries') ? 'billing' : 'phase-lifecycle'); return builder; },
        delete: () => { state.writes.push(`delete:${name}`); return Promise.resolve(1); },
        del: () => { state.writes.push(`delete:${name}`); return Promise.resolve(1); },
        pluck: async (column: string) => name === 'project_tasks' && column === 'task_id' ? state.deletingTaskIds : [],
        returning: async () => [{ phase_id: 'ph1', project_id: 'p1', completed_at: '2026-12-04T00:00:00.000Z' }],
      };
      return builder;
    },
  }),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
  getPhaseById: async () => ({ phase_id: 'ph1', project_id: 'p1', completed_at: null }),
  updatePhase: async (_trx: unknown, _tenant: string, _id: string, updates: any) => {
    state.writes.push('phase');
    if ('phase_name' in updates) state.persisted.phase = updates.phase_name;
    if ('start_date' in updates) state.persisted.phaseStart = updates.start_date?.toISOString?.() ?? updates.start_date;
    if ('end_date' in updates) state.persisted.phaseEnd = updates.end_date?.toISOString?.() ?? updates.end_date;
    return { ...updates, project_id: updates.project_id ?? 'p1' };
  },
  updateStructure: async (_trx: unknown, _tenant: string, _projectId: string, updates: any) => {
    state.writes.push('structure');
    state.persisted.phase = updates.phases[0]?.phase_name ?? state.persisted.phase;
    state.persisted.task = updates.tasks[0]?.task_name ?? state.persisted.task;
  },
  updateProjectStatus: async (_trx: unknown, _tenant: string, _id: string, status: any, mapping: any) => {
    state.writes.push('status');
    state.persisted.status = status.name ?? state.persisted.status;
    state.persisted.mapping = mapping.custom_name ?? state.persisted.mapping;
    return status;
  },
  deletePhase: async () => { state.writes.push('delete-phase-model'); state.deleted.phase = true; },
  delete: async () => { state.writes.push('delete-project-model'); state.deleted.project = true; },
  deleteProjectStatus: async () => { state.writes.push('delete-status-model'); state.deleted.status = true; },
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string }) =>
    action === 'read' ? state.readDecisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] } : state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: async (_type: string, _id: string, _knex: unknown, tenant: string, onDelete: (trx: unknown, tenant: string) => Promise<void>) => {
    await onDelete({}, tenant);
    return { deleted: true, canDelete: true };
  },
}));
vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({ deleteEntityTags: vi.fn(), deleteEntitiesTags: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { deletePhase, deleteProject, deleteProjectStatus, markPhaseComplete, reopenPhase, updatePhase, updateProjectStatus, updateProjectStructure } from './projectActions';

const denied = { allowed: false, redactedFields: [] };
const wildcard = { allowed: true, redactedFields: ['*'] };
const call = {
  phase: () => updatePhase('ph1', { phase_name: 'changed phase' }),
  structure: (taskName = 'changed task') => updateProjectStructure('p1', {
    phases: [{ phase_id: 'ph1', phase_name: 'changed phase' }],
    tasks: [{ task_id: 'task1', task_name: taskName }],
  }),
  status: () => updateProjectStatus('p1', 's1', { name: 'changed status' }, { custom_name: 'changed mapping' }),
};

describe('project child mutation authorization', () => {
  beforeEach(() => {
    state.decisions.clear();
    state.persisted = { phase: 'initial phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31', task: 'initial task', status: 'initial status', mapping: 'initial mapping' };
    state.statusProjects = ['p1', 'p2'];
    state.writes = [];
    state.foreignTask = false;
    state.readDecisions.clear();
    state.deleted = { phase: false, project: false, status: false };
    state.deletingTaskIds = [];
    state.dependencyRows = [];
    state.dependencyProjectIds = [];
  });

  it.each(['phase', 'structure', 'status'] as const)('%s rejects a denied effective update decision after an allowed clean read', async (action) => {
    state.decisions.set('p1', denied);
    await call[action]();
    expect(state.writes).toEqual([]);
    expect(state.persisted).toEqual({ phase: 'initial phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31', task: 'initial task', status: 'initial status', mapping: 'initial mapping' });
  });

  it.each(['phase', 'structure', 'status'] as const)('%s rejects wildcard-redacted update access after an allowed clean read', async (action) => {
    state.decisions.set('p1', wildcard);
    await call[action]();
    expect(state.writes).toEqual([]);
    expect(state.persisted).toEqual({ phase: 'initial phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31', task: 'initial task', status: 'initial status', mapping: 'initial mapping' });
  });

  it.each([
    ['phase', { project_phase: ['phase_name'] }],
    ['structure', { project_task: ['task_name'] }],
    ['status', { status: ['name'] }],
  ] as const)('%s rejects a write to a specifically redacted child field', async (action, redaction) => {
    state.decisions.set('p1', { allowed: true, redactedFields: Object.entries(redaction).flatMap(([resource, fields]) => (fields as readonly string[]).map((field) => `${resource}.${field}`)) });
    await call[action]();
    expect(state.writes).toEqual([]);
    expect(state.persisted).toEqual({ phase: 'initial phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31', task: 'initial task', status: 'initial status', mapping: 'initial mapping' });
  });

  it.each(['phase', 'structure', 'status'] as const)('%s persists the intended change for unrestricted access', async (action) => {
    await call[action]();
    expect(state.writes).toHaveLength(1);
    if (action === 'phase') expect(state.persisted).toMatchObject({ phase: 'changed phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31' });
    if (action === 'structure') expect(state.persisted).toMatchObject({ phase: 'changed phase', task: 'changed task' });
    if (action === 'status') expect(state.persisted).toMatchObject({ status: 'changed status', mapping: 'changed mapping' });
  });

  it('checks every project affected by a shared status before updating any status rows', async () => {
    state.decisions.set('p2', denied);
    await call.status();
    expect(state.writes).toEqual([]);
    expect(state.persisted).toMatchObject({ status: 'initial status', mapping: 'initial mapping' });
  });

  it('does not update a tenant status that is not mapped to the supplied project', async () => {
    state.statusProjects = ['p2'];
    await expect(call.status()).rejects.toThrow(/not associated/);
    expect(state.writes).toEqual([]);
    expect(state.persisted).toMatchObject({ status: 'initial status', mapping: 'initial mapping' });
  });

  it('rejects a structure batch containing a task owned by another project before any update', async () => {
    state.foreignTask = false;
    const result = await updateProjectStructure('p1', {
      phases: [{ phase_id: 'ph1', phase_name: 'changed phase' }],
      tasks: [{ task_id: 'foreign-task', task_name: 'changed task' }],
    });
    expect(result).toBeDefined();
    expect(state.writes).toEqual([]);
    expect(state.persisted).toEqual({ phase: 'initial phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31', task: 'initial task', status: 'initial status', mapping: 'initial mapping' });
  });

  it.each(['project_phases.updated_at', 'project_tasks.updated_at'])(
    'updateProjectStructure blocks persisted %s writes before updating any resource',
    async (field) => {
      state.decisions.set('p1', { allowed: true, redactedFields: [field] });
      await call.structure();
      expect(state.writes).toEqual([]);
      expect(state.persisted).toMatchObject({ phase: 'initial phase', task: 'initial task' });
    },
  );

  it.each(['project_phases.updated_at', 'project_tasks.updated_at'])(
    'updateProjectStructure blocks read-restricted persisted %s writes before updating any resource',
    async (field) => {
      state.readDecisions.set('p1', { allowed: true, redactedFields: [field] });
      await call.structure();
      expect(state.writes).toEqual([]);
      expect(state.persisted).toMatchObject({ phase: 'initial phase', task: 'initial task' });
    },
  );

  it('preserves omitted dates when the update decision redacts those dates', async () => {
    state.decisions.set('p1', { allowed: true, redactedFields: ['project_phase.start_date', 'project_phase.end_date'] });
    await updatePhase('ph1', { phase_name: 'changed phase' });
    expect(state.persisted).toMatchObject({ phase: 'changed phase', phaseStart: '2026-01-01', phaseEnd: '2026-01-31' });
  });

  it('rejects an explicit protected date write before persistence', async () => {
    state.decisions.set('p1', { allowed: true, redactedFields: ['project_phase.start_date'] });
    await updatePhase('ph1', { start_date: '2026-02-01' as any });
    expect(state.writes).toEqual([]);
    expect(state.persisted).toMatchObject({ phaseStart: '2026-01-01', phaseEnd: '2026-01-31' });
  });

  it.each<[string, { allowed: boolean; redactedFields: string[] }]>([
    ['field-redacted', { allowed: true, redactedFields: ['project_phase.phase_name'] }],
    ['denied', denied],
    ['wildcard', wildcard],
  ])('checks the complete phase patch against a destination parent with %s access', async (_caseName, decision) => {
    state.decisions.set('p2', decision);
    await updatePhase('ph1', { project_id: 'p2', phase_name: 'destination rename' });
    expect(state.writes).toEqual([]);
    expect(state.persisted.phase).toBe('initial phase');
  });

  it('allows a phase move and rename when both parent decisions allow the complete write', async () => {
    state.decisions.set('p2', { allowed: true, redactedFields: [] });
    await updatePhase('ph1', { project_id: 'p2', phase_name: 'destination rename' });
    expect(state.writes).toEqual(['phase']);
    expect(state.persisted.phase).toBe('destination rename');
  });

  it.each([
    ['markPhaseComplete', () => markPhaseComplete('ph1'), 'project_phases.completed_at'],
    ['reopenPhase', () => reopenPhase('ph1'), 'project_billing_schedule_entries.ready_at'],
  ] as const)('%s rejects protected phase and billing writes before persistence', async (_name, mutate, field) => {
    state.decisions.set('p1', { allowed: true, redactedFields: [field] });

    await expect(mutate()).rejects.toThrow(/redacted project field/);

    expect(state.writes).toEqual([]);
  });

  it.each([markPhaseComplete, reopenPhase])('%s rejects denied update access after clean read without phase or billing writes', async (mutate) => {
    state.decisions.set('p1', denied);

    await expect(mutate('ph1' as never)).rejects.toThrow(/Cannot update project/);

    expect(state.writes).toEqual([]);
  });

  it('completes and reopens the phase with unrestricted access', async () => {
    await markPhaseComplete('ph1');
    expect(state.writes).toContain('phase-lifecycle');
    state.writes = [];

    await reopenPhase('ph1');
    expect(state.writes).toContain('phase-lifecycle');
  });

  const deletions = [
    ['project', () => deleteProject('p1'), 'project', 'project_tasks.task_name'],
    ['phase', () => deletePhase('ph1'), 'phase', 'project_tasks.task_name'],
    ['status', () => deleteProjectStatus('p1', 's1'), 'status', 'project_status_mappings.custom_name'],
  ] as const;

  it.each(deletions)('%s deletion rejects denied update access before all cleanup writes', async (_name, remove, key) => {
    state.decisions.set('p1', denied);
    await remove();
    expect(state.writes).toEqual([]);
    expect(state.deleted[key]).toBe(false);
  });

  it.each(deletions)('%s deletion rejects wildcard update redaction before all cleanup writes', async (_name, remove, key) => {
    state.decisions.set('p1', wildcard);
    await remove();
    expect(state.writes).toEqual([]);
    expect(state.deleted[key]).toBe(false);
  });

  it.each(deletions)('%s deletion rejects an applicable child-field redaction before cleanup writes', async (_name, remove, key, field) => {
    state.decisions.set('p1', { allowed: true, redactedFields: [field] });
    await remove();
    expect(state.writes).toEqual([]);
    expect(state.deleted[key]).toBe(false);
  });

  it.each([
    ['project', deletions[0][1], 'project' as const, 'project_phases.phase_name'],
    ['phase', deletions[1][1], 'phase' as const, 'project_phases.phase_name'],
    ['status', deletions[2][1], 'status' as const, 'project_status_mappings.custom_name'],
  ] as const)('%s deletion rejects read-side field restrictions before cleanup writes', async (_name, remove, key, field) => {
    state.readDecisions.set('p1', { allowed: true, redactedFields: [field] });
    await remove();
    expect(state.writes).toEqual([]);
    expect(state.deleted[key]).toBe(false);
  });

  it.each(deletions)('%s deletion succeeds and persists with unrestricted access', async (_name, remove, key) => {
    await remove();
    expect(state.deleted[key]).toBe(true);
    expect(state.writes.length).toBeGreaterThan(0);
  });

  it('deleteProjectStatus rejects an unmapped or differently mapped project before deleting shared rows', async () => {
    state.statusProjects = ['p2'];
    await expect(deleteProjectStatus('p1', 's1')).rejects.toThrow(/not associated/);
    expect(state.writes).toEqual([]);
    expect(state.deleted.status).toBe(false);
  });

  it('deleteProjectStatus checks every shared parent before deleting status or mappings', async () => {
    state.decisions.set('p2', denied);
    await deleteProjectStatus('p1', 's1');
    expect(state.writes).toEqual([]);
    expect(state.deleted.status).toBe(false);
  });

  it('deleteProjectStatus rejects a status with no project mappings', async () => {
    state.statusProjects = [];
    await expect(deleteProjectStatus('p1', 's1')).rejects.toThrow(/not associated/);
    expect(state.writes).toEqual([]);
    expect(state.deleted.status).toBe(false);
  });

  it('phase deletion checks the surviving project parent of a cascading task dependency before any delete', async () => {
    state.deletingTaskIds = ['task-in-phase'];
    state.dependencyRows = [{ predecessor_task_id: 'task-in-phase', successor_task_id: 'surviving-task' }];
    state.dependencyProjectIds = ['p2'];
    state.decisions.set('p2', denied);
    await deletePhase('ph1');
    expect(state.writes).toEqual([]);
    expect(state.deleted.phase).toBe(false);
  });
});
