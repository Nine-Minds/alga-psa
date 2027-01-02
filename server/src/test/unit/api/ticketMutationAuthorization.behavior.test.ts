import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';


/**
 * Behavioural coverage: a bundle that grants ticket:read but excludes the ticket from
 * update/delete scope must deny every ticket mutation route (403) without invoking the
 * service write, while GET still succeeds. The fake kernel below mimics bundle matching
 * on resource + action (as BundleAuthorizationKernelProvider does).
 */
const state = vi.hoisted(() => ({
  deniedActions: new Set<string>(),
  seenActions: [] as string[],
  locked: false,
  denyLockedRead: false,
  denyLockedMutation: false,
  lockedRedactions: [] as string[],
  writes: 0,
  transaction: { isTransaction: true },
}));

const svc = vi.hoisted(() => ({
  update: vi.fn(async (_id: string, data: Record<string, unknown>, _context: unknown, options?: { authorize?: (ticket: Record<string, unknown>, trx: any) => Promise<void> }) => {
    const lockedTicket = { ticket_id: '22222222-2222-2222-2222-222222222222', description: 'Private locked description', assigned_to: null };
    state.locked = true;
    try {
      await options?.authorize?.(lockedTicket, state.transaction);
      state.writes += 1;
      return { ...lockedTicket, ...data };
    } finally {
      state.locked = false;
    }
  }),
  delete: vi.fn(async () => undefined),
  addComment: vi.fn(async () => ({ comment_id: 'c' })),
  addWatcher: vi.fn(async () => []),
}));

vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: vi.fn(async () => ({
    authorizeResource: vi.fn(async (input: any) => {
      state.seenActions.push(input.resource.action);
      return {
        allowed: !state.deniedActions.has(input.resource.action) && !(state.locked && state.denyLockedRead),
        redactedFields: state.locked ? state.lockedRedactions : [],
      };
    }),
    // Like the kernel: a mutation is refused unless read is allowed, then decided by its own action.
    authorizeMutation: vi.fn(async (input: any) => {
      state.seenActions.push(input.resource.action);
      return { allowed: !state.deniedActions.has('read') && !state.deniedActions.has(input.resource.action) && !(state.locked && state.denyLockedMutation) };
    }),
  })),
}));

vi.mock('@alga-psa/authorization/subject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/subject')>()),
  resolveAuthorizationSubject: vi.fn(async (
    _knex: unknown,
    input: { tenant: string; user: { user_id: string; user_type?: string; role_ids?: string[] }; apiKeyId?: string | null },
  ) => ({
    tenant: input.tenant,
    userId: input.user.user_id,
    userType: input.user.user_type === 'client' ? 'client' : input.user.user_type === 'service' ? 'service' : 'internal',
    roleIds: input.user.role_ids ?? [],
    teamIds: [],
    managedUserIds: [],
    clientId: null,
    portfolioClientIds: [],
    ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
  })),
}));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  resolveAuthorizationSubjectForUser: vi.fn(async (
    _knex: unknown,
    tenant: string,
    user: { user_id: string; user_type?: string },
    apiKeyId?: string,
  ) => ({
    tenant,
    userId: user.user_id,
    userType: user.user_type === 'client' ? 'client' : user.user_type === 'service' ? 'service' : 'internal',
    roleIds: [],
    teamIds: [],
    managedUserIds: [],
    clientId: null,
    portfolioClientIds: [],
    ...(apiKeyId ? { apiKeyId } : {}),
  })),
}));

vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyAnyTenant: vi.fn(async () => ({
      tenant: '11111111-1111-1111-1111-111111111111',
      user_id: 'user-1',
      api_key_id: 'key-1',
    })),
    validateApiKeyForTenant: vi.fn(async () => ({
      tenant: '11111111-1111-1111-1111-111111111111',
      user_id: 'user-1',
      api_key_id: 'key-1',
    })),
  },
}));

vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async () => ({
    user_id: 'user-1',
    user_type: 'internal',
    tenant: '11111111-1111-1111-1111-111111111111',
  })),
}));

vi.mock('@/lib/db', () => ({
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<any>) => callback()),
  runWithApiKeyUser: vi.fn(async (_user: unknown, callback: () => Promise<any>) => callback()),
  tenantDb: vi.fn(() => ({ table: () => ({}) })),
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: vi.fn(async () => ({})),
}));

vi.mock('@/lib/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@/lib/api/rateLimit/enforce', () => ({
  enforceApiRateLimit: vi.fn(async () => null),
  shouldBypassRateLimit: vi.fn(() => false),
}));

vi.mock('@/lib/productAccess', () => ({
  getTenantProduct: vi.fn(async () => 'psa'),
}));

vi.mock('@/lib/productSurfaceRegistry', () => ({
  resolveProductApiBehavior: vi.fn(() => 'allowed'),
}));

vi.mock('../../../lib/api/services/TicketService', () => ({
  TicketService: class {
    update = svc.update;
    updateStatus = svc.update;
    delete = svc.delete;
    addComment = svc.addComment;
    addWatcher = svc.addWatcher;
    async getById() {
      return {
        ticket_id: '22222222-2222-2222-2222-222222222222',
        assigned_to: null,
        entered_by: null,
        client_id: null,
        board_id: null,
        status_id: null,
      };
    }
  },
}));

import { GET, PUT, DELETE } from '../../../app/api/v1/tickets/[id]/route';
import { POST as commentPOST } from '../../../app/api/v1/tickets/[id]/comments/route';
import { PUT as statusPUT } from '../../../app/api/v1/tickets/[id]/status/route';
import { PUT as assignmentPUT } from '../../../app/api/v1/tickets/[id]/assignment/route';
import { POST as watcherPOST } from '../../../app/api/v1/tickets/[id]/watchers/route';

const TICKET = '22222222-2222-2222-2222-222222222222';
const headers = { 'x-api-key': 'test-api-key', 'content-type': 'application/json' };
const url = (suffix = '') => `http://localhost/api/v1/tickets/${TICKET}${suffix}`;
const ctx = { params: Promise.resolve({ id: TICKET }) };

const req = (method: string, suffix = '', body?: unknown) =>
  new NextRequest(url(suffix), { method, headers, body: body ? JSON.stringify(body) : undefined });

describe('ticket mutations are authorized against update/delete scope, not read', () => {
  beforeEach(() => {
    state.deniedActions = new Set();
    state.seenActions = [];
    state.locked = false;
    state.denyLockedRead = false;
    state.denyLockedMutation = false;
    state.lockedRedactions = [];
    state.writes = 0;
    Object.values(svc).forEach((m) => m.mockClear());
  });

  it('bundle excluding update: GET 200, PUT/comment/watcher 403, no writes', async () => {
    state.deniedActions = new Set(['update']);

    expect((await GET(req('GET'), ctx as any)).status).toBe(200);
    expect((await PUT(req('PUT', '', { title: 'x' }), ctx as any)).status).toBe(403);
    expect((await commentPOST(req('POST', '/comments', { comment_text: 'hi' }), ctx as any)).status).toBe(403);
    expect(
      (await watcherPOST(req('POST', '/watchers', { watch_type: 'user', user_id: TICKET }), ctx as any)).status
    ).toBe(403);

    expect(svc.update).not.toHaveBeenCalled();
    expect(svc.addComment).not.toHaveBeenCalled();
    expect(svc.addWatcher).not.toHaveBeenCalled();
  });

  it('bundle excluding delete: DELETE 403, no write', async () => {
    state.deniedActions = new Set(['delete']);
    expect((await DELETE(req('DELETE'), ctx as any)).status).toBe(403);
    expect(svc.delete).not.toHaveBeenCalled();
    expect(state.seenActions).toContain('delete');
  });

  it('bundle permitting update lets the PUT through (update action was evaluated)', async () => {
    state.deniedActions = new Set(['delete']);
    expect((await PUT(req('PUT', '', { title: 'x' }), ctx as any)).status).toBe(200);
    expect(svc.update).toHaveBeenCalledTimes(1);
    expect(state.seenActions).toContain('update');
  });

  it('rejects historical dates and team changes on generic PUT and accepts a historical comment date', async () => {
    const created_at = '2024-01-02T08:00:00-05:00';
    for (const [field, value, guidance] of [
      ['entered_at', created_at, 'historical ticket'],
      ['assigned_team_id', null, '/team'],
    ]) {
      const response = await PUT(req('PUT', '', { [field as string]: value }), ctx as any);
      const text = await response.text();
      expect(response.status).toBe(400);
      expect(text).toContain(field);
      expect(text).toContain(guidance);
    }
    expect(svc.update).not.toHaveBeenCalled();
    expect((await commentPOST(req('POST', '/comments', { comment_text: 'history', created_at }), ctx as any)).status).toBe(201);
    expect(svc.addComment).toHaveBeenCalledWith(TICKET, expect.objectContaining({ created_at }), expect.anything());
  });

  it.each(['yesterday', '2999-01-01T00:00:00Z', null])('returns 400 for invalid timestamps %s without calling the service', async (timestamp) => {
    expect((await PUT(req('PUT', '', { entered_at: timestamp }), ctx as any)).status).toBe(400);
    expect((await commentPOST(req('POST', '/comments', { comment_text: 'history', created_at: timestamp }), ctx as any)).status).toBe(400);
    expect(svc.update).not.toHaveBeenCalled();
    expect(svc.addComment).not.toHaveBeenCalled();
  });

  it('denies explicit historical writes when the ticket is outside update scope', async () => {
    state.deniedActions = new Set(['update']);
    expect((await PUT(req('PUT', '', { entered_at: '2024-01-01T00:00:00Z' }), ctx as any)).status).toBe(403);
    expect((await commentPOST(req('POST', '/comments', { comment_text: 'history', created_at: '2024-01-02T00:00:00Z' }), ctx as any)).status).toBe(403);
    expect(svc.update).not.toHaveBeenCalled();
    expect(svc.addComment).not.toHaveBeenCalled();
  });

  it('with no update rule at all the PUT and DELETE stay allowed (default unchanged)', async () => {
    expect((await PUT(req('PUT', '', { title: 'x' }), ctx as any)).status).toBe(200);
    expect((await DELETE(req('DELETE'), ctx as any)).status).toBe(204);
  });

  it('read denial returns not found and blocks mutation without a write', async () => {
    state.deniedActions = new Set(['read']);
    expect((await PUT(req('PUT', '', { title: 'x' }), ctx as any)).status).toBe(404);
    expect(svc.update).not.toHaveBeenCalled();
  });
});


describe.each([
  ['ticket', PUT, '', { title: 'Visible updated title' }],
  ['status', statusPUT, '/status', { status_id: '33333333-3333-3333-3333-333333333333' }],
  ['assignment', assignmentPUT, '/assignment', { assigned_to: null }],
] as const)('%s updates retain locked-row admission and projection', (_name, route, suffix, data) => {
  beforeEach(() => {
    state.deniedActions = new Set();
    state.seenActions = [];
    state.locked = false;
    state.denyLockedRead = false;
    state.denyLockedMutation = false;
    state.lockedRedactions = [];
    state.writes = 0;
    Object.values(svc).forEach((mock) => mock.mockClear());
  });
  it('refuses a row that leaves read scope between preflight and the lock without writing', async () => {
    state.denyLockedRead = true;
    const response = await route(req('PUT', suffix, data), ctx as any);
    expect(response.status).toBe(404);
    expect(state.writes).toBe(0);
  });
  it('refuses a row that leaves update scope between preflight and the lock without writing', async () => {
    state.denyLockedMutation = true;
    const response = await route(req('PUT', suffix, data), ctx as any);
    expect(response.status).toBe(403);
    expect(state.writes).toBe(0);
  });
  it('serializes under the policy obtained for the locked row', async () => {
    state.lockedRedactions = ['tickets.description'];
    const response = await route(req('PUT', suffix, data), ctx as any);
    expect(response.status).toBe(200);
    expect(state.writes).toBe(1);
    expect((await response.json()).data).not.toHaveProperty('description');
  });
  it('preserves visible writes and responses', async () => {
    const response = await route(req('PUT', suffix, data), ctx as any);
    expect(response.status).toBe(200);
    expect(state.writes).toBe(1);
    expect((await response.json()).data.description).toBe('Private locked description');
  });
});
