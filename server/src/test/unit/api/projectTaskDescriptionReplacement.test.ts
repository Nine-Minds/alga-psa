import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  task: {} as any, documents: [] as any[], associations: [] as any[], share: vi.fn(),
  permission: vi.fn(), principal: vi.fn(), documentAccess: vi.fn(), associationAllowed: vi.fn(),
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<any>(),
  withTransaction: async (_db: unknown, fn: any) => {
    const before = { ...state.task };
    try { return await fn({ raw: vi.fn() }); }
    catch (error) { state.task = before; throw error; }
  },
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({ tenantJoin: vi.fn(), table: (table: string) => {
    const query: any = {
      where: () => query, whereRaw: () => query, whereIn: () => query, orWhereIn: () => query,
      orderBy: () => query, orderByRaw: () => query, forUpdate: () => query, select: () => query,
      onConflict: () => query, ignore: () => query, whereNotNull: () => query, pluck: async () => [],
      then: (resolve: any) => Promise.resolve(table === 'documents' ? state.documents
        : table === 'project_tasks' ? [{ ...state.task }]
        : table === 'project_phases' ? [{ phase_id: 'phase', project_id: 'project' }]
        : table.startsWith('project_status_mappings') ? [{ project_status_mapping_id: 'status', project_id: 'project' }]
        : []).then(resolve),
      first: async () => table === 'project_tasks' ? { ...state.task }
        : table === 'projects' ? { project_id: 'project' }
        : table === 'users' ? { user_id: 'user', tenant: 'tenant', user_type: 'internal' }
        : table === 'project_phases' ? { project_id: 'project', wbs_code: '1' } : undefined,
      insert: (row: any) => {
        if (table === 'project_tasks') state.task = { ...row, task_id: 'task' };
        if (table === 'document_associations') state.associations.push(row);
        return query;
      },
      update: (patch: any) => { Object.assign(state.task, patch); return query; },
      returning: async () => [{ ...state.task }],
    };
    return query;
  } }),
}));
// The project is writable in this fixture; these cases vary document policy.
vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: async () => ({
    authorizeResource: async () => ({ allowed: true, redactedFields: [] }),
    authorizeMutation: async () => ({ allowed: true, redactedFields: [] }),
  }),
}));
vi.mock('@shared/lib/taskDescriptionUploadSession', async original => ({
  ...await original<any>(), associateCopiedTaskDescriptionImages: (...args: any[]) => state.share(...args),
}));
vi.mock('../../../lib/auth/rbac', () => ({ hasPermission: (...args: any[]) => state.permission(...args) }));
vi.mock('@alga-psa/users/actions', () => ({ findUserByIdForApi: (...args: any[]) => state.principal(...args) }));
vi.mock('@shared/lib/documentAccess', () => ({ loadAuthorizedDocumentById: (...args: any[]) => state.documentAccess(...args) }));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', async original => ({
  ...await original<any>(),
  isDocumentAssociationCreateAllowed: (...args: any[]) => state.associationAllowed(...args),
}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/inventory/lib', () => ({}));
vi.mock('@alga-psa/projects/models', () => ({ ProjectModel: {
  getProjectStatusMapping: async () => ({ project_id: 'project' }), isTaskStatusMappingInScope: async () => true,
} }));
vi.mock('server/src/lib/eventBus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));

import { TaskDescriptionImageError } from '@shared/lib/taskDescriptionUploadSession';
import { ForbiddenError, ValidationError, handleApiError } from '../../../lib/api/middleware/apiMiddleware';
import { ProjectService } from '../../../lib/api/services/ProjectService';
import { parseTaskRichTextContent, serializeTaskDescriptions } from '@alga-psa/projects/lib/taskRichText';

const blocks: any[] = [
  { type: 'paragraph', content: [{ type: 'text', text: 'Before', styles: {} }] },
  { type: 'image', props: { url: '/api/documents/view/screenshot', name: 'Screenshot', previewWidth: 320 } },
  { type: 'paragraph', content: [{ type: 'text', text: 'After', styles: {} }] },
];
beforeEach(() => {
  vi.clearAllMocks();
  state.share.mockReset().mockResolvedValue(undefined);
  state.permission.mockReset().mockResolvedValue(true);
  state.principal.mockReset().mockResolvedValue({ user_id: 'principal', user_type: 'service' });
  state.documentAccess.mockReset().mockResolvedValue({ document_id: 'image' });
  state.associationAllowed.mockReset().mockResolvedValue(true);
  state.associations = [];
  state.documents = [{ document_id: '346fa4f7-46c1-4473-9994-4b715a8b9308', mime_type: 'image/png' }];
  state.task = { task_id: 'task', phase_id: 'phase', ...serializeTaskDescriptions(blocks) };
});

describe('REST task description replacement', () => {
  it('propagates pending-image authorization failure from a Markdown-only replacement', async () => {
    const service = new ProjectService();
    vi.spyOn(service as any, 'getDbForContext').mockResolvedValue({});
    state.share.mockRejectedValue(new TaskDescriptionImageError('forbidden', 'Permission denied: Cannot share description images'));
    const description = '![Pending](/api/documents/view/346fa4f7-46c1-4473-9994-4b715a8b9308)';
    await expect(service.updateTask('task', { description, description_rich_text: null }, { tenant: 'tenant', userId: 'user' } as any)).rejects.toThrow('Cannot share');
    expect(state.share).toHaveBeenCalledWith(expect.anything(), 'tenant', expect.objectContaining({ user_id: 'user' }), 'task', expect.objectContaining({ description, description_rich_text: null }), 'task', expect.any(Object), expect.any(Object));
  });
  it.each([false, true])('preserves image placement on an equivalent projection (replacement=%s)', async replacement => {
    const service = new ProjectService();
    vi.spyOn(service as any, 'getDbForContext').mockResolvedValue({});
    const before = state.task.description_rich_text;
    const result = await service.updateTask('task', {
      description: replacement ? `Changed\n\n${state.task.description}` : state.task.description,
      description_rich_text: null,
    }, { tenant: 'tenant', userId: 'user' } as any);
    if (replacement) {
      expect(result.description_rich_text).toBeNull();
      expect(parseTaskRichTextContent(result.description).map(block => block.type)).toEqual(['paragraph', 'paragraph', 'image', 'paragraph']);
    } else {
      expect(result.description_rich_text).toBe(before);
      expect(parseTaskRichTextContent(result.description_rich_text)).toEqual(blocks);
    }
  });
});

// Exercise the real sharing helper and delegated permission gate; SQL, role
// lookup and document-policy decisions remain controlled test boundaries.
describe.each(['create', 'update'])('REST image sharing during %s', operation => {
  async function save(context: any) {
    const real = await vi.importActual<any>('@shared/lib/taskDescriptionUploadSession');
    state.share.mockImplementation(real.associateCopiedTaskDescriptionImages);
    const service = new ProjectService();
    vi.spyOn(service as any, 'getDbForContext').mockResolvedValue({});
    const data = { description: '![Image](/api/documents/view/346fa4f7-46c1-4473-9994-4b715a8b9308)', project_status_mapping_id: 'status' };
    return operation === 'create' ? service.createTask('phase', data as any, context) : service.updateTask('task', data, context);
  }
  const context = { tenant: 'tenant', userId: 'user', apiKeyId: 'key', viaPrincipalUserId: 'principal', user: { user_id: 'untrusted-id', tenant: 'untrusted-tenant', user_type: 'internal' } };

  it.each(['read', 'update'])('denies when the delegated principal lacks document %s', async action => {
    state.permission.mockImplementation(async (user, resource, requested) => !(user.user_id === 'principal' && resource === 'document' && requested === action));
    const error = await save(context).catch(error => error);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(handleApiError(error).status).toBe(403);
    expect(state.associations).toEqual([]);
    expect(state.task.description).toBe(serializeTaskDescriptions(blocks).description);
    expect(state.principal).toHaveBeenCalledWith('principal', 'tenant');
  });

  it.each(['read', 'update', 'destination'])('respects API-key document restrictions for %s', async action => {
    state.documentAccess.mockImplementation(async (_trx, _tenant, actor, _id, requested) =>
      actor.apiKeyId === 'key' && action === requested ? null : state.documents[0]);
    state.associationAllowed.mockImplementation(async (_trx, input) => !(input.user.apiKeyId === 'key' && action === 'destination'));
    await expect(save(context)).rejects.toBeInstanceOf(ForbiddenError);
    expect(state.associations).toEqual([]);
  });

  it('retains verified identity and API credentials for authorized sharing', async () => {
    await expect(save(context)).resolves.toMatchObject({ task_id: 'task' });
    expect(state.associations).toHaveLength(1);
    const actor = state.documentAccess.mock.calls[0][2];
    expect(actor).toMatchObject({ user_id: 'user', tenant: 'tenant', apiKeyId: 'key' });
    expect(state.associationAllowed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ user: actor }));
    await expect(state.documentAccess.mock.calls[0][5]()).resolves.toEqual({ kind: 'api_key', tenant: 'tenant', userId: 'user', apiKeyId: 'key' });
  });

  it('reports an unavailable image as a validation refusal', async () => {
    state.documents = [];
    const error = await save(context).catch(error => error);
    expect(error).toBeInstanceOf(ValidationError);
    expect(handleApiError(error).status).toBe(400);
    expect(state.associations).toEqual([]);
  });

  it('keeps unexpected policy failures as server errors', async () => {
    const failure = new Error('Policy database unavailable');
    state.documentAccess.mockRejectedValue(failure);
    await expect(save(context)).rejects.toBe(failure);
    expect(handleApiError(failure).status).toBe(500);
  });
});
