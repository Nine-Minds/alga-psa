import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ task: {} as Record<string, unknown>, columns: [] as string[], updates: vi.fn(), audit: vi.fn(), inserts: vi.fn(), share: vi.fn() }));
function query(table: string): any {
  const rows = () => table === 'information_schema.columns' ? state.columns.map(column_name => ({ column_name })) : [];
  const builder: any = {
    where: () => builder, select: () => builder, count: () => builder,
    forUpdate: () => builder, whereIn: () => builder,
    modify: (apply: (query: unknown) => void) => { apply(builder); return builder; },
    pluck: async () => [],
    insert: async (row: any) => { state.inserts(row); return []; },
    first: async () => table.startsWith('project_tasks') ? { ...state.task } : table === 'projects' ? { project_id: state.task.project_id } : table === 'project_phases' ? { phase_id: state.task.phase_id, project_id: state.task.project_id } : { user_id: 'actor', tenant: 'tenant', user_type: 'internal' },
    update: async (patch: any) => { state.updates(patch); Object.assign(state.task, patch); return 1; },
    then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
    catch: () => Promise.resolve(rows()),
  };
  return builder;
}
vi.mock('../../../../lib/taskDescriptionUploadSession', () => ({ associateCopiedTaskDescriptionImages: (...args: any[]) => state.share(...args) }));
vi.mock('@alga-psa/db', () => ({ tenantDb: () => ({ table: query, tenantJoin: (_query: any) => _query }) }));
vi.mock('../../../../lib/projects/projectTaskWriteCore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects/projectTaskWriteCore')>()),
  createProjectTask: async (_trx: unknown, _tenant: string, _actor: unknown, { data }: any) => {
    const task = { ...data, task_id: '0a6c1f5e-7a53-4d0f-9b1d-6d2f1c1c7a11', created_at: new Date() };
    state.inserts(task);
    return task;
  },
  updateProjectTask: async (_trx: unknown, _tenant: string, _actor: unknown, { patch }: any) => {
    state.updates(patch);
    Object.assign(state.task, patch);
  },
}));
vi.mock('@alga-psa/authorization/kernel', () => ({
  BuiltinAuthorizationKernelProvider: class {}, BundleAuthorizationKernelProvider: class {}, RequestLocalAuthorizationCache: class {},
  createAuthorizationKernel: () => ({
    authorizeResource: async () => ({ allowed: true }),
    authorizeMutation: async () => ({ allowed: true }),
  }),
}));
vi.mock('@alga-psa/authorization/subject/resolver', () => ({
  resolveAuthorizationSubject: async () => ({ tenant: 'tenant', userId: 'actor', userType: 'internal' }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: async () => [] }));
vi.mock('@alga-psa/core/server', () => ({ getDeletionConfig: vi.fn(), validateDeletion: vi.fn() }));
vi.mock('../businessOperations/shared', async () => {
  const { z } = await import('zod');
  return {
    uuidSchema: z.string().uuid(), isoDateTimeSchema: z.string(), actionProvidedKey: () => 'key',
    withTenantTransaction: (_ctx: unknown, fn: any) => fn({ tenantId: 'tenant', actorUserId: 'actor', trx: query }),
    workflowProvenance: () => ({ workflowRunId: 'run', workflowLineage: ['workflow'] }),
    requirePermission: async () => {}, writeRunAudit: (...args: any[]) => state.audit(...args),
    throwActionError: (_ctx: unknown, error: unknown) => { throw error; },
    rethrowAsStandardError: (_ctx: unknown, error: unknown) => { throw error; },
  };
});
import { registerProjectActions } from '../businessOperations/projects';
import { getActionRegistryV2 } from '../../registries/actionRegistry';

const originalBlocks = JSON.stringify([{ type: 'image', props: { url: '/api/documents/view/saved-image' } }]);
beforeEach(() => {
  state.task = { task_id: 'd58f0209-ec42-4dd3-bc81-87fb4a853b74', project_id: '6e6ab7b9-5dd1-4f70-af35-0f16efbc761e', phase_id: '80df5802-57a1-4458-808c-0d7a5efad656', task_name: 'Before', description: 'Existing Markdown', description_rich_text: originalBlocks };
  state.columns = ['task_name', 'description', 'description_rich_text'];
  state.updates.mockClear(); state.audit.mockClear(); state.inserts.mockClear(); state.share.mockReset().mockResolvedValue(undefined);
});
registerProjectActions();
async function update(patch: Record<string, unknown>) {
  const action = getActionRegistryV2().get('projects.update_task', 1)!;
  return action.handler({ task_id: state.task.task_id, patch } as any, {} as any);
}

describe('workflow task description replacement', () => {
  it('rejects unauthorized Markdown-only image writes before updating or auditing', async () => {
    state.share.mockRejectedValue(new Error('Permission denied: Cannot share description images'));
    const description = '![Pending](/api/documents/view/346fa4f7-46c1-4473-9994-4b715a8b9308)';
    await expect(update({ description })).rejects.toThrow('Cannot share');
    expect(state.share).toHaveBeenCalledWith(query, 'tenant', expect.objectContaining({ user_id: 'actor' }), state.task.task_id, { description, description_rich_text: null }, 'task', state.task);
    expect(state.updates).not.toHaveBeenCalled();
    expect(state.audit).not.toHaveBeenCalled();
  });
  it.each(['Replacement text', null])('clears stale editor images when description is %s', async description => {
    const result = await update({ description }) as any;
    expect(state.task.description).toBe(description);
    expect(state.task.description_rich_text).toBeNull();
    expect(result.no_op).toBe(false);
    expect(result.changed_fields).toContain('description_rich_text');
    expect(state.audit).toHaveBeenCalled();
  });
  it('preserves rich content when the Markdown projection is unchanged', async () => {
    const result = await update({ description: state.task.description }) as any;
    expect(state.task.description_rich_text).toBe(originalBlocks);
    expect(result.no_op).toBe(true);
    expect(state.updates).not.toHaveBeenCalled();
  });
  it('preserves saved editor content when only the task name changes', async () => {
    await update({ task_name: 'After' });
    expect(state.task.description_rich_text).toBe(originalBlocks);
    expect(state.updates).toHaveBeenCalledWith(expect.not.objectContaining({ description_rich_text: null }));
  });
  it('supports schemas without the rich description column', async () => {
    state.columns = ['task_name', 'description'];
    await update({ description: 'Replacement' });
    expect(state.updates).toHaveBeenCalledWith(expect.not.objectContaining({ description_rich_text: null }));
  });
});

describe('workflow description image copying', () => {
  async function duplicate() {
    const action = getActionRegistryV2().get('projects.duplicate_task', 1)!;
    return action.handler({ source_task_id: state.task.task_id, target_phase_id: state.task.phase_id } as any, {} as any);
  }
  it.each([originalBlocks, null])('shares rich or Markdown images in the task transaction', async rich => {
    state.task.description_rich_text = rich;
    state.task.description = 'before\n\n![Screenshot](/api/documents/view/saved-image)\n\nafter';
    const result = await duplicate() as any;
    expect(state.share).toHaveBeenCalledWith(query, 'tenant', { user_id: 'actor', tenant: 'tenant', user_type: 'internal' }, result.task_id, {
      description: state.task.description, description_rich_text: rich,
    });
    expect(state.inserts).toHaveBeenCalledWith(expect.objectContaining({ task_id: result.task_id, description_rich_text: rich }));
  });
  it('propagates image sharing denial out of the transaction before reporting success', async () => {
    state.share.mockRejectedValue(new Error('Permission denied: Cannot share description images'));
    await expect(duplicate()).rejects.toThrow('Cannot share description images');
    expect(state.audit).not.toHaveBeenCalled();
  });
});
