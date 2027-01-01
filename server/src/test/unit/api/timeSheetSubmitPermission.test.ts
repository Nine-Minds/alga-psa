import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('next/server', async () => ({
  ...await import('next/dist/server/web/spec-extension/request'),
  ...await import('next/dist/server/web/spec-extension/response'),
}));

vi.mock('server/src/lib/api/services/TimeSheetService', () => ({
  TimeSheetService: class {},
}));

import { ApiTimeSheetController } from '../../../lib/api/controllers/ApiTimeSheetController';

const sheetId = '00000000-0000-4000-8000-00000000000a';
const userId = '00000000-0000-4000-8000-000000000001';

const rbac = vi.hoisted(() => ({ held: new Set<string>() }));
vi.mock('../../../lib/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => rbac.held.has(`${resource}:${action}`)),
}));
vi.mock('../../../lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyForTenant: vi.fn(async () => ({ user_id: '00000000-0000-4000-8000-000000000001', tenant: 'test-tenant' })),
  },
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async () => ({ user_id: '00000000-0000-4000-8000-000000000001', user_type: 'internal', tenant: 'test-tenant' })),
}));
vi.mock('../../../lib/db', () => ({
  runWithTenant: (_tenant: string, callback: () => Promise<unknown>) => callback(),
  getConnection: vi.fn(async () => ({})),
}));

function post(path: string, body: unknown, id: string) {
  const req = new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'x-api-key': 'k', 'x-tenant-id': 'test-tenant', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return Object.assign(req, { params: Promise.resolve({ id }) });
}

describe('time sheet write gates', () => {
  const service = { submitTimeSheet: vi.fn(), addComment: vi.fn() };
  let controller: ApiTimeSheetController;

  beforeEach(() => {
    rbac.held.clear();
    service.submitTimeSheet.mockReset().mockResolvedValue({ id: sheetId, approval_status: 'SUBMITTED' });
    service.addComment.mockReset().mockResolvedValue({ comment_id: 'c1' });
    controller = new ApiTimeSheetController();
    (controller as any).timeSheetService = service;
    vi.spyOn(controller as any, 'assertManualProductAccess').mockResolvedValue(undefined);
  });

  const submit = (id = sheetId, path = `/api/v1/time-sheets/${id}/submit`) =>
    controller.submit()(post(path, { submission_notes: 'n' }, id));
  const comment = (body: unknown = { comment: 'hello' }) =>
    controller.addComment()(post(`/api/v1/time-sheets/${sheetId}/comments`, body, sheetId));

  it('submit needs only time_sheet:submit and runs as the verified user', async () => {
    rbac.held.add('time_sheet:submit');
    expect((await submit()).status).toBe(200);
    expect(service.submitTimeSheet).toHaveBeenCalledWith(
      sheetId,
      { submission_notes: 'n' },
      expect.objectContaining({ userId, viaPrincipalUserId: null, tenant: 'test-tenant' }),
    );
  });

  it('submit with time_sheet:update but not time_sheet:submit is 403', async () => {
    rbac.held.add('time_sheet:update');
    expect((await submit()).status).toBe(403);
    expect(service.submitTimeSheet).not.toHaveBeenCalled();
  });

  it('submit takes the id from the route params, not from the URL text', async () => {
    rbac.held.add('time_sheet:submit');
    expect((await submit(sheetId, '/submit/api/v1/time-sheets/x/submit?next=/submit')).status).toBe(200);
    expect(service.submitTimeSheet).toHaveBeenCalledWith(sheetId, expect.anything(), expect.anything());
  });

  it('submit with a malformed id is 400', async () => {
    rbac.held.add('time_sheet:submit');
    expect((await submit('nope')).status).toBe(400);
    expect(service.submitTimeSheet).not.toHaveBeenCalled();
  });

  it('adding a comment needs time_sheet:read and returns 201', async () => {
    expect((await comment()).status).toBe(403);
    expect(service.addComment).not.toHaveBeenCalled();

    rbac.held.add('time_sheet:read');
    expect((await comment()).status).toBe(201);
    expect(service.addComment).toHaveBeenCalledWith(sheetId, { comment: 'hello' }, expect.objectContaining({ userId }));
  });

  it('an empty comment is 400', async () => {
    rbac.held.add('time_sheet:read');
    expect((await comment({ comment: '' })).status).toBe(400);
    expect(service.addComment).not.toHaveBeenCalled();
  });
});
