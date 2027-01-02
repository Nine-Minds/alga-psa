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
  coarseUpdateDenied: false,
  deletingPhaseIds: [] as string[],
  schemaColumns: {
    projects: ['project_id', 'tenant', 'project_name', 'description', 'client_id', 'assigned_to'],
    project_phases: ['phase_id', 'tenant', 'project_id', 'phase_name', 'description', 'start_date', 'end_date', 'status', 'order_number', 'wbs_code', 'service_id', 'order_key', 'completed_at', 'created_at', 'updated_at'],
    project_tasks: ['task_id', 'tenant', 'phase_id', 'task_name', 'description', 'description_rich_text', 'assigned_to', 'estimated_hours', 'actual_hours', 'start_date', 'due_date', 'wbs_code', 'project_status_mapping_id', 'order_key', 'priority_id', 'task_type_key', 'service_id', 'created_at', 'updated_at'],
    project_task_dependencies: ['tenant', 'dependency_id', 'predecessor_task_id', 'successor_task_id', 'dependency_type', 'lead_lag_days', 'notes', 'created_at', 'updated_at'],
    task_checklist_items: ['tenant', 'checklist_item_id', 'task_id', 'item_name', 'description', 'assigned_to', 'completed', 'due_date', 'order_number', 'created_at', 'updated_at'],
    task_resources: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'assigned_at'],
    project_task_comments: ['tenant', 'task_comment_id', 'task_id', 'user_id', 'thread_id', 'parent_comment_id', 'body', 'created_at', 'updated_at'],
    project_task_comment_reactions: ['tenant', 'reaction_id', 'task_comment_id', 'user_id', 'emoji', 'created_at'],
    project_ticket_links: ['tenant', 'link_id', 'project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project', 'created_at'],
    project_status_mappings: ['tenant', 'project_status_mapping_id', 'project_id', 'phase_id', 'status_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'],
    project_staging_lines: ['tenant', 'staging_line_id', 'project_id', 'task_id', 'status', 'released_at', 'released_by', 'updated_at'],
    staging_containers: ['tenant', 'container_id', 'project_id', 'task_id', 'status', 'sealed_at', 'sealed_by', 'updated_at'],
    staging_container_members: ['tenant', 'member_id', 'container_id', 'staging_line_id', 'quantity', 'added_by', 'created_at', 'updated_at'],
    stock_units: ['tenant', 'unit_id', 'service_id', 'location_id', 'status', 'allocated_staging_line_id', 'updated_at'],
    stock_levels: ['tenant', 'service_id', 'location_id', 'quantity_on_hand', 'reserved_quantity', 'held_quantity', 'updated_at'],
    tag_mappings: ['tenant', 'mapping_id', 'tag_id', 'tagged_id', 'tagged_type', 'created_at', 'created_by'],
    tag_definitions: ['tenant', 'tag_id', 'tag_text', 'tagged_type', 'created_at'],
    email_reply_tokens: ['tenant', 'token_id', 'project_id', 'created_at', 'updated_at'],
    user_preferences: ['tenant', 'user_id', 'setting_name', 'setting_value', 'created_at', 'updated_at'],
    statuses: ['tenant', 'status_id', 'name', 'status_type', 'is_closed', 'created_at', 'updated_at'],
    project_phase_rate_overrides: ['tenant', 'rate_override_id', 'phase_id', 'service_id', 'rate', 'override_service_id', 'created_at', 'updated_at'],
    project_billing_schedule_entries: ['tenant', 'schedule_entry_id', 'config_id', 'entry_type', 'description', 'amount', 'percentage', 'trigger_type', 'phase_id', 'status', 'created_at', 'updated_at'],
    comment_threads: ['tenant', 'thread_id', 'project_task_id', 'root_comment_id', 'is_internal', 'reply_count', 'last_activity_at', 'email_message_id', 'email_references', 'email_provider_thread_id', 'created_at', 'created_by'],
    project_billing_configs: ['tenant', 'config_id', 'project_id', 'billing_model', 'total_price', 'currency', 'invoice_mode', 'contract_id', 'cap_amount', 'cap_behavior', 'cap_notify_thresholds', 'deposit_treatment', 'is_taxable', 'tax_region', 'created_at', 'updated_at'],
    project_billing_cap_usage: ['tenant', 'cap_usage_id', 'config_id', 'billed_amount', 'written_down_amount', 'notified_thresholds', 'updated_at'],
  } as Record<string, string[]>,
  databaseForeignKeys: [] as Array<{ child_table: string; parent_table: string; child_columns: string[]; parent_columns: string[]; delete_rule: 'CASCADE' | 'SET NULL' | 'NO ACTION' | 'RESTRICT' }>,
  databaseRows: {} as Record<string, Array<Record<string, unknown>>>,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_user: unknown, _resource: string, action: string) => !(state.coarseUpdateDenied && action === 'update') }));
vi.mock('@alga-psa/db', () => {
  const makeTable = (name: string) => {
      let requestedIds: string[] | undefined;
      let selectingTaskOwners = false;
      const builder: any = {
        forUpdate: () => builder,
        where: (conditions: Record<string, string> | string | ((this: any) => void)) => {
          if (typeof conditions === 'function') conditions.call(builder);
          if (typeof conditions === 'object' && conditions['pt.task_id'] === 'foreign-task') state.foreignTask = true;
          return builder;
        },
        orWhere: (conditions: Record<string, string> | string | ((this: any) => void)) => {
          if (typeof conditions === 'function') conditions.call(builder);
          return builder;
        },
        whereNull: () => builder,
        whereIn: (column: string, ids: string[]) => {
          if (column === 'pt.task_id' || column === 'phase_id') requestedIds = ids;
          return builder;
        },
        orWhereIn: () => builder,
        orderBy: () => builder,
        join: (_table: string, callback: (this: any) => void) => {
          callback.call({ on() { return this; }, andOn() { return this; } });
          return builder;
        },
        first: async () => state.foreignTask ? undefined : name.includes('project_phases') ? { project_id: 'p1' } : { phase_id: 'ph1' },
        select: (...columns: string[]) => {
          selectingTaskOwners = columns.includes('pt.phase_id');
          return builder;
        },
        columnInfo: async () => Object.fromEntries((state.schemaColumns[name] ?? ['id']).map((column) => [column, { type: 'text' }])),
        then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(
          state.databaseRows[name]
            ?? (name.includes('project_status_mappings') ? state.statusProjects.map((project_id) => ({ project_id }))
            : name.includes('project_task_dependencies') ? state.dependencyRows
              : name === 'project_tasks as pt' && selectingTaskOwners && requestedIds
                ? requestedIds.filter(id => id !== 'foreign-task').map(task_id => ({ task_id, phase_id: 'ph1' }))
                : name.includes('project_tasks as pt') ? state.dependencyProjectIds.map((project_id) => ({ project_id }))
                : [])
        ).then(resolve, reject),
        update: () => { state.writes.push(name.includes('project_billing_schedule_entries') ? 'billing' : 'phase-lifecycle'); return builder; },
        delete: () => { state.writes.push(`delete:${name}`); return Promise.resolve(1); },
        del: () => { state.writes.push(`delete:${name}`); return Promise.resolve(1); },
        pluck: async (column: string) => name === 'project_tasks' && column === 'task_id'
          ? state.deletingTaskIds
          : name === 'project_phases' && column === 'phase_id' ? requestedIds ?? state.deletingPhaseIds : [],
        returning: async () => [{ phase_id: 'ph1', project_id: 'p1', completed_at: '2026-12-04T00:00:00.000Z' }],
      };
      return builder;
  };
  const makeTrx = () => Object.assign((name: string) => makeTable(name), {
    raw: async () => ({ rows: state.databaseForeignKeys }),
  });
  return {
    createTenantKnex: async () => ({ knex: {} }),
    withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn(makeTrx()),
    registerAfterCommit: vi.fn(),
    tenantDb: () => ({ table: makeTable }),
  };
});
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
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string }) =>
    action === 'read' ? state.readDecisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] } : state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: async (_type: string, _id: string, _knex: unknown, tenant: string, onDelete: (trx: unknown, tenant: string) => Promise<void>) => {
    const trx = Object.assign((name: string) => {
      const builder: any = {
        columnInfo: async () => Object.fromEntries((state.schemaColumns[name] ?? ['id']).map((column) => [column, { type: 'text' }])),
        where: () => builder,
        forUpdate: () => builder,
        whereIn: () => builder,
        select: () => builder,
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(state.databaseRows[name] ?? []).then(resolve),
      };
      return builder;
    }, { raw: async () => ({ rows: state.databaseForeignKeys }) });
    await onDelete(trx, tenant);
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
    state.coarseUpdateDenied = false;
    state.deletingPhaseIds = [];
    state.databaseForeignKeys = [];
    state.databaseRows = {};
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

  it('refuses phase reparenting through the ordinary phase patch even with access to both parents', async () => {
    state.decisions.set('p2', { allowed: true, redactedFields: [] });
    await updatePhase('ph1', { project_id: 'p2', phase_name: 'destination rename' });
    expect(state.writes).toEqual([]);
    expect(state.persisted.phase).toBe('initial phase');
  });

  it.each([
    ['markPhaseComplete', () => markPhaseComplete('ph1'), 'project_phases.completed_at'],
    ['reopenPhase', () => reopenPhase('ph1'), 'project_billing_schedule_entries.ready_at'],
  ] as const)('%s rejects protected phase and billing writes before persistence', async (_name, mutate, field) => {
    state.decisions.set('p1', { allowed: true, redactedFields: [field] });

    await expect(mutate()).resolves.toMatchObject({ permissionError: expect.stringMatching(/redacted project field/) });

    expect(state.writes).toEqual([]);
  });

  it.each([markPhaseComplete, reopenPhase])('%s rejects denied update access after clean read without phase or billing writes', async (mutate) => {
    state.decisions.set('p1', denied);

    await expect(mutate('ph1' as never)).resolves.toMatchObject({ permissionError: expect.stringMatching(/Cannot update project/) });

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

  it.each(deletions)('%s deletion requires coarse project:update permission', async (_name, remove, key) => {
    state.coarseUpdateDenied = true;
    await remove();
    expect(state.writes).toEqual([]);
    expect(state.deleted[key]).toBe(false);
  });

  const completeDeletedFields = [
    'project_task_dependencies.lead_lag_days',
    'project_task_dependencies.notes',
    'task_resources.assigned_to',
    'task_resources.role',
    'project_task_comments.thread_id',
    'project_task_comments.parent_comment_id',
    'project_task_comment_reactions.emoji',
    'project_task_comment_reactions.reaction_id',
  ] as const;

  const setDatabaseDeletionFixture = () => {
    state.deletingPhaseIds = ['ph1'];
    state.deletingTaskIds = ['task1'];
    state.databaseForeignKeys = [
      { child_table: 'project_status_mappings', parent_table: 'project_phases', child_columns: ['tenant', 'phase_id'], parent_columns: ['tenant', 'phase_id'], delete_rule: 'CASCADE' },
      { child_table: 'project_phase_rate_overrides', parent_table: 'project_phases', child_columns: ['tenant', 'phase_id'], parent_columns: ['tenant', 'phase_id'], delete_rule: 'CASCADE' },
      { child_table: 'project_billing_schedule_entries', parent_table: 'project_phases', child_columns: ['tenant', 'phase_id'], parent_columns: ['tenant', 'phase_id'], delete_rule: 'SET NULL' },
      { child_table: 'comment_threads', parent_table: 'project_tasks', child_columns: ['tenant', 'project_task_id'], parent_columns: ['tenant', 'task_id'], delete_rule: 'CASCADE' },
      { child_table: 'project_tasks', parent_table: 'project_phases', child_columns: ['tenant', 'phase_id'], parent_columns: ['tenant', 'phase_id'], delete_rule: 'NO ACTION' },
      { child_table: 'project_billing_configs', parent_table: 'projects', child_columns: ['tenant', 'project_id'], parent_columns: ['tenant', 'project_id'], delete_rule: 'CASCADE' },
      { child_table: 'project_billing_schedule_entries', parent_table: 'project_billing_configs', child_columns: ['tenant', 'config_id'], parent_columns: ['tenant', 'config_id'], delete_rule: 'CASCADE' },
      { child_table: 'project_billing_cap_usage', parent_table: 'project_billing_configs', child_columns: ['tenant', 'config_id'], parent_columns: ['tenant', 'config_id'], delete_rule: 'CASCADE' },
    ];
    state.databaseRows = {
      projects: [{ tenant: 't1', project_id: 'p1' }],
      project_phases: [{ tenant: 't1', phase_id: 'ph1', project_id: 'p1' }],
      project_tasks: [{ tenant: 't1', task_id: 'task1', phase_id: 'ph1' }],
      project_status_mappings: [{ tenant: 't1', project_status_mapping_id: 'map1', project_id: 'p1', phase_id: 'ph1', custom_name: 'Review' }],
      project_phase_rate_overrides: [{ tenant: 't1', rate_override_id: 'rate1', phase_id: 'ph1', rate: 2000 }],
      project_billing_schedule_entries: [{ tenant: 't1', schedule_entry_id: 'entry1', config_id: 'config1', phase_id: 'ph1' }],
      comment_threads: [{ tenant: 't1', thread_id: 'thread1', project_task_id: 'task1', email_message_id: 'mail1' }],
      project_billing_configs: [{ tenant: 't1', config_id: 'config1', project_id: 'p1', billing_model: 'fixed_price' }],
      project_billing_cap_usage: [{ tenant: 't1', cap_usage_id: 'usage1', config_id: 'config1' }],
    };
  };

  it.each([
    ['phase', () => deletePhase('ph1'), 'project_status_mappings.custom_name', 'project_status_mappings'],
    ['phase', () => deletePhase('ph1'), 'project_phase_rate_overrides.rate', 'project_phase_rate_overrides'],
    ['phase', () => deletePhase('ph1'), 'project_billing_schedule_entries.phase_id', 'project_billing_schedule_entries'],
    ['phase', () => deletePhase('ph1'), 'comment_threads.email_message_id', 'comment_threads'],
    ['project', () => deleteProject('p1'), 'project_phase_rate_overrides.*', 'project_phase_rate_overrides'],
    ['project', () => deleteProject('p1'), 'comment_threads.*', 'comment_threads'],
    ['project', () => deleteProject('p1'), 'project_billing_configs.*', 'project_billing_configs'],
    ['project', () => deleteProject('p1'), 'project_billing_schedule_entries.*', 'project_billing_schedule_entries'],
    ['project', () => deleteProject('p1'), 'project_billing_cap_usage.*', 'project_billing_cap_usage'],
  ] as const)('%s deletion blocks live database FK effects for %s before writes', async (_action, remove, redactedField, protectedTable) => {
    setDatabaseDeletionFixture();
    const protectedRows = structuredClone(state.databaseRows[protectedTable]);
    state.decisions.set('p1', { allowed: true, redactedFields: [redactedField] });

    await remove();

    expect(state.databaseRows[protectedTable]).toEqual(protectedRows);
    expect(state.writes).toEqual([]);
    expect(state.deleted.project || state.deleted.phase).toBe(false);
  });

  it.each([
    ['phase', () => deletePhase('ph1'), 'phase'],
    ['project', () => deleteProject('p1'), 'project'],
  ] as const)('%s deletion proceeds when live FK effects are unrestricted', async (_action, remove, deletedKey) => {
    setDatabaseDeletionFixture();
    await remove();
    expect(state.deleted[deletedKey]).toBe(true);
    expect(state.writes.length).toBeGreaterThan(0);
  });

  it.each([deletions[0], deletions[1]] as const)(
    '%s deletion blocks every schema field removed by task cascades',
    async (_name, remove) => {
      for (const field of completeDeletedFields) {
        state.writes = [];
        state.deleted = { phase: false, project: false, status: false };
        state.decisions.set('p1', { allowed: true, redactedFields: [field] });
        await remove();
        expect(state.writes, field).toEqual([]);
        expect(state.deleted.project || state.deleted.phase, field).toBe(false);
      }
    },
  );

  it.each([deletions[0], deletions[1]] as const)(
    '%s deletion checks redacted dependency fields on surviving project parents',
    async (_name, remove) => {
      state.deletingPhaseIds = ['phase-in-project'];
      state.deletingTaskIds = ['task-being-deleted'];
      state.dependencyRows = [{ predecessor_task_id: 'task-being-deleted', successor_task_id: 'surviving-task' }];
      state.dependencyProjectIds = ['p2'];
      state.decisions.set('p2', { allowed: true, redactedFields: ['project_task_dependencies.notes'] });
      await remove();
      expect(state.writes).toEqual([]);
      expect(state.deleted.project || state.deleted.phase).toBe(false);
    },
  );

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
