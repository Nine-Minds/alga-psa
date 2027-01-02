import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const actions = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  publish: vi.fn(),
}));

vi.mock('@alga-psa/workflows/actions', () => ({
  createWorkflowDefinitionAction: actions.create,
  updateWorkflowDefinitionDraftAction: actions.update,
  publishWorkflowDefinitionAction: actions.publish,
  listWorkflowDefinitionsAction: vi.fn(),
  getWorkflowDefinitionVersionAction: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({ runWithApiKeyUser: vi.fn() }));
vi.mock('server/src/lib/api/middleware/apiAuthMiddleware', () => ({ authenticateApiKeyRequest: vi.fn() }));

import { POST as create } from '../../app/api/workflow-definitions/route';
import { PUT as update } from '../../app/api/workflow-definitions/[workflowId]/[version]/route';
import { POST as publish } from '../../app/api/workflow-definitions/[workflowId]/[version]/publish/route';

const refusal = { actionError: 'A tag name isn’t valid.', messageKey: 'msp/workflows:serverErrors.tagInvalidName' };
const request = (method: string) => new NextRequest('http://localhost/api/workflow-definitions', { method, body: '{}' });
const context = { params: Promise.resolve({ workflowId: 'wf-1', version: '1' }) };

const routes = [
  { name: 'create', action: actions.create, call: () => create(request('POST')), status: 201 },
  { name: 'draft update', action: actions.update, call: () => update(request('PUT'), context), status: 200 },
  { name: 'publish', action: actions.publish, call: () => publish(request('POST'), context), status: 200 },
];

describe.each(routes)('workflow definition $name route', ({ action, call, status }) => {
  beforeEach(() => action.mockReset());

  it('answers a refusal with a 400 and its readable message', async () => {
    action.mockResolvedValue(refusal);
    const response = await call();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: refusal.actionError, messageKey: refusal.messageKey });
  });

  it('keeps the response of any other result, including publish validation errors', async () => {
    const result = { ok: false, errors: [{ code: 'WORKFLOW_TAG_TARGET_MISMATCH' }] };
    action.mockResolvedValue(result);
    const response = await call();
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(result);
  });
});
