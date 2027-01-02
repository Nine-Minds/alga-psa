/**
 * The v1 workflow-task routes must hand an acting principal to the task cores and report a
 * refusal as 404 and a closed task as 409. Under Vitest the seam resolves to the CE stub,
 * so it is mocked here; the EE cores are covered by the integration suites.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const seam = vi.hoisted(() => ({
  listWorkflowTasksForApi: vi.fn(),
  getWorkflowTaskForApi: vi.fn(),
  claimWorkflowTaskForApi: vi.fn(),
  unclaimWorkflowTaskForApi: vi.fn(),
  completeWorkflowTaskForApi: vi.fn(),
  authenticate: vi.fn(),
}));

vi.mock('@alga-psa/user-activities/server/workflow-task-actions', () => ({
  workflowTasksFeatureEnabled: true,
  listWorkflowTasksForApi: seam.listWorkflowTasksForApi,
  getWorkflowTaskForApi: seam.getWorkflowTaskForApi,
  claimWorkflowTaskForApi: seam.claimWorkflowTaskForApi,
  unclaimWorkflowTaskForApi: seam.unclaimWorkflowTaskForApi,
  completeWorkflowTaskForApi: seam.completeWorkflowTaskForApi,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: vi.fn(async () => null) }));
vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({ authenticateApiKeyRequest: seam.authenticate }));
vi.mock('@/lib/db', () => ({ runWithTenant: (_tenant: string, fn: () => unknown) => fn() }));

import { GET as list } from '../../../app/api/v1/workflows/tasks/route';
import { GET as detail } from '../../../app/api/v1/workflows/tasks/[id]/route';
import { POST as claim } from '../../../app/api/v1/workflows/tasks/[id]/claim/route';
import { POST as unclaim } from '../../../app/api/v1/workflows/tasks/[id]/unclaim/route';
import { POST as complete } from '../../../app/api/v1/workflows/tasks/[id]/complete/route';

const user = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal', roles: [] };
const params = { params: Promise.resolve({ id: 'task-1' }) };
const request = (method: string, body?: unknown) =>
  new NextRequest('http://127.0.0.1/api/v1/workflows/tasks/task-1', {
    method,
    headers: { 'x-api-key': 'key', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const routes = [
  { name: 'detail', core: seam.getWorkflowTaskForApi, call: () => detail(request('GET'), params), args: ['task-1'] },
  { name: 'claim', core: seam.claimWorkflowTaskForApi, call: () => claim(request('POST'), params), args: ['task-1'] },
  { name: 'unclaim', core: seam.unclaimWorkflowTaskForApi, call: () => unclaim(request('POST'), params), args: ['task-1'] },
  {
    name: 'complete',
    core: seam.completeWorkflowTaskForApi,
    call: () => complete(request('POST', { formData: {} }), params),
    args: [{ taskId: 'task-1', formData: {}, comments: undefined }],
  },
];

describe('v1 workflow task routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seam.authenticate.mockResolvedValue({
      context: { tenant: 'tenant-1', user, viaPrincipalUserId: 'principal-1' },
    });
    seam.listWorkflowTasksForApi.mockResolvedValue({ tasks: [], total: 0, page: 1, pageSize: 20 });
    for (const route of routes) route.core.mockResolvedValue({ success: true });
  });

  it('passes the acting principal to the list core', async () => {
    await list(request('GET'));
    expect(seam.listWorkflowTasksForApi).toHaveBeenCalledWith(user, 'tenant-1', expect.anything(), 'principal-1');
  });

  for (const route of routes) {
    it(`${route.name}: passes the acting principal to the core`, async () => {
      expect((await route.call()).status).toBe(200);
      expect(route.core).toHaveBeenCalledWith(user, 'tenant-1', ...route.args, 'principal-1');
    });

    it(`${route.name}: maps a refusal to 404`, async () => {
      route.core.mockRejectedValue(new Error('Task with ID task-1 not found'));
      expect((await route.call()).status).toBe(404);
    });
  }

  it.each([
    'Task is in completed state and cannot be completed',
    'Task is in cancelled state and cannot be claimed',
    'Task changed while it was being updated and cannot be updated',
  ])('maps the conflict "%s" to 409', async (message) => {
    seam.completeWorkflowTaskForApi.mockRejectedValue(new Error(message));
    const response = await complete(request('POST', { formData: {} }), params);
    expect(response.status).toBe(409);
  });
});
