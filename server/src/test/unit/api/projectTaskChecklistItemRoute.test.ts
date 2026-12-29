import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';


vi.mock('@alga-psa/authorization/subject', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/subject')>(),
  resolveAuthorizationSubject: (await import('../../../../test-utils/authorizationSubjectFixture')).resolveFixtureAuthorizationSubject,
}));

vi.mock('next/server', async () => ({
  ...await import('next/dist/server/web/spec-extension/request'),
  ...await import('next/dist/server/web/spec-extension/response'),
}));

vi.mock('../../../lib/db', () => ({
  runWithTenant: (_tenant: string, callback: () => Promise<unknown>) => callback(),
}));

const policy = vi.hoisted(() => ({ redactedFields: [] as string[] }));
vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: async () => ({
    authorizeResource: async () => ({ allowed: true, redactedFields: policy.redactedFields }),
  }),
}));

import { ApiProjectController } from '../../../lib/api/controllers/ApiProjectController';
import { projectApiResourceRead } from '../../../lib/api/controllers/authorizationKernel';
import type { AuthenticatedApiRequest } from '../../../lib/api/controllers/ApiBaseController';
import { createTaskChecklistItemSchema, updateTaskChecklistItemSchema } from '../../../lib/api/schemas/project';

const taskId = '00000000-0000-4000-8000-000000000001';
const itemId = '00000000-0000-4000-8000-000000000002';
beforeEach(() => { policy.redactedFields = []; });

class ChecklistController extends ApiProjectController {
  constructor(projectService: Record<string, unknown>) {
    super();
    (this as any).projectService = projectService;
  }

  // The checklist routes authenticate inline; stub that whole step.
  protected async authenticateChecklistWrite(req: NextRequest) {
    const apiRequest = Object.assign(req, { context: { tenant: 'test-tenant', userId: 'user-1' } }) as AuthenticatedApiRequest;
    return { apiRequest, tenantId: 'test-tenant', knex: {} as never };
  }

  protected async assertTaskProjectAllowed() {
    return projectApiResourceRead({
      knex: {} as never, tenant: 'test-tenant', user: { user_id: 'user-1', user_type: 'internal' },
      kind: 'project', record: { project_id: taskId },
    });
  }
}

function request(method: 'PUT' | 'DELETE', body?: Record<string, unknown>, ids = { taskId, itemId }) {
  return new NextRequest(`http://localhost/api/v1/projects/tasks/${ids.taskId}/checklist/${ids.itemId}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('checklist item schemas', () => {
  it('normalise the legacy item_text / is_completed spellings to the table columns', () => {
    expect(createTaskChecklistItemSchema.parse({ item_text: 'Label the rack', is_completed: true })).toEqual({ item_name: 'Label the rack', completed: true });
    expect(createTaskChecklistItemSchema.parse({ item_name: 'Label the rack' })).toEqual({ item_name: 'Label the rack', completed: false });
    expect(createTaskChecklistItemSchema.safeParse({ description: 'no name' }).success).toBe(false);
    expect(updateTaskChecklistItemSchema.parse({ completed: true })).toEqual({ completed: true });
    expect(updateTaskChecklistItemSchema.parse({ is_completed: false, item_text: 'Renamed' })).toEqual({ completed: false, item_name: 'Renamed' });
  });
});

describe('PUT /api/v1/projects/tasks/{taskId}/checklist/{itemId}', () => {
  it('ticks the item done through the service', async () => {
    const updateChecklistItemWithDecisions = vi.fn().mockResolvedValue({ record: { checklist_item_id: itemId, task_id: taskId, item_name: 'Label the rack', completed: true }, decisions: [] });
    const controller = new ChecklistController({ updateChecklistItemWithDecisions });

    const response = await controller.updateChecklistItem()(request('PUT', { completed: true, mystery: 1 }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { checklist_item_id: itemId, task_id: taskId, item_name: 'Label the rack', completed: true } });
    expect(updateChecklistItemWithDecisions).toHaveBeenCalledWith(taskId, itemId, { completed: true }, expect.objectContaining({ tenant: 'test-tenant' }), ['completed']);
  });

  it('rejects a malformed item id before touching the service', async () => {
    const updateChecklistItemWithDecisions = vi.fn();
    const controller = new ChecklistController({ updateChecklistItemWithDecisions });

    const response = await controller.updateChecklistItem()(request('PUT', { completed: true }, { taskId, itemId: 'nope' }));

    expect(response.status).toBe(400);
    expect(updateChecklistItemWithDecisions).not.toHaveBeenCalled();
  });

  it.each(['task_checklist_items.item_name', 'values.tasks.checklist_items.item_name'])(
    'redacts the mutation response under %s', async redaction => {
      policy.redactedFields = [redaction];
      const updateChecklistItemWithDecisions = vi.fn().mockResolvedValue({ record: { checklist_item_id: itemId, task_id: taskId, item_name: 'Private label', completed: true }, decisions: [] });
      const response = await new ChecklistController({ updateChecklistItemWithDecisions }).updateChecklistItem()(request('PUT', { completed: true }));
      expect(response.status).toBe(200);
      expect((await response.json()).data).toEqual({ checklist_item_id: itemId, task_id: taskId, completed: true });
    },
  );

  it('suppresses the returned item when its identifier is hidden', async () => {
    policy.redactedFields = ['task_checklist_items.checklist_item_id'];
    const updateChecklistItemWithDecisions = vi.fn().mockResolvedValue({ record: { checklist_item_id: itemId, task_id: taskId, item_name: 'Private label', completed: true }, decisions: [] });
    const response = await new ChecklistController({ updateChecklistItemWithDecisions }).updateChecklistItem()(request('PUT', { completed: true }));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toBeNull();
  });

  it('answers 404 when the item is not on the task', async () => {
    const { NotFoundError } = await import('../../../lib/api/middleware/apiMiddleware');
    const updateChecklistItemWithDecisions = vi.fn().mockRejectedValue(new NotFoundError('Checklist item not found'));
    const controller = new ChecklistController({ updateChecklistItemWithDecisions });

    const response = await controller.updateChecklistItem()(request('PUT', { completed: true }));

    expect(response.status).toBe(404);
  });

  it('deletes the item and answers 204', async () => {
    const deleteChecklistItem = vi.fn().mockResolvedValue(undefined);
    const controller = new ChecklistController({ deleteChecklistItem });

    const response = await controller.deleteChecklistItem()(request('DELETE'));

    expect(response.status).toBe(204);
    expect(deleteChecklistItem).toHaveBeenCalledWith(taskId, itemId, expect.objectContaining({ tenant: 'test-tenant' }));
  });
});
