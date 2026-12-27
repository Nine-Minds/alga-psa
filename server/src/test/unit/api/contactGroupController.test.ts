import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, type NextResponse } from 'next/server';
import { ApiContactGroupController } from '../../../lib/api/controllers/ApiContactGroupController';
import { ForbiddenError } from '../../../lib/api/middleware/apiMiddleware';

const [CLIENT, GROUP, CONTACT] = [1, 2, 3].map((n) => `${n}1111111-1111-4111-8111-111111111111`);
const context = { tenant: 'tenant', userId: 'user' };
const base = `/api/v1/clients/${CLIENT}/contact-groups`;
const ofContact = `/api/v1/contacts/${CONTACT}/contact-groups`;

type Operation = Exclude<keyof ApiContactGroupController, 'list' | 'getById' | 'create' | 'update' | 'delete'>;

/** operation, method, path, body, service call, its arguments, permission, status */
const OPERATIONS: Array<[Operation, string, string, unknown, string, unknown[], 'read' | 'update', number]> = [
  ['listForClient', 'GET', base, undefined, 'listForClient', [CLIENT], 'read', 200],
  ['createForClient', 'POST', base, { name: ' Approvers ' }, 'create', [CLIENT, { name: 'Approvers' }], 'update', 201],
  ['getGroup', 'GET', `${base}/${GROUP}`, undefined, 'getForClient', [CLIENT, GROUP], 'read', 200],
  ['updateGroup', 'PUT', `${base}/${GROUP}`, { description: null }, 'update', [CLIENT, GROUP, { description: null }], 'update', 200],
  ['deleteGroup', 'DELETE', `${base}/${GROUP}`, undefined, 'delete', [CLIENT, GROUP, false], 'update', 204],
  ['deleteGroup', 'DELETE', `${base}/${GROUP}?force=true`, undefined, 'delete', [CLIENT, GROUP, true], 'update', 204],
  ['listMembers', 'GET', `${base}/${GROUP}/members`, undefined, 'listMembers', [CLIENT, GROUP], 'read', 200],
  ['addMembers', 'POST', `${base}/${GROUP}/members`, { contact_ids: [CONTACT] }, 'addMembers', [CLIENT, GROUP, [CONTACT]], 'update', 200],
  ['replaceMembers', 'PUT', `${base}/${GROUP}/members`, { contact_ids: [] }, 'replaceMembers', [CLIENT, GROUP, []], 'update', 200],
  ['removeMember', 'DELETE', `${base}/${GROUP}/members/${CONTACT}`, undefined, 'removeMember', [CLIENT, GROUP, CONTACT], 'update', 204],
  ['listForContact', 'GET', ofContact, undefined, 'listForContact', [CONTACT], 'read', 200],
  ['replaceForContact', 'PUT', ofContact, { group_ids: [GROUP] }, 'replaceForContact', [CONTACT, [GROUP]], 'update', 200],
];

const service = Object.fromEntries(OPERATIONS.map(([, , , , method]) => [method, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>;
let controller: ApiContactGroupController;
let checkPermission: ReturnType<typeof vi.fn>;

const run = (operation: Operation, method: string, path: string, body?: unknown): Promise<NextResponse> =>
  (controller[operation] as any)()(new NextRequest(`http://localhost${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  }));

beforeEach(() => {
  for (const method of Object.values(service)) method.mockReset().mockResolvedValue(['result']);
  controller = new ApiContactGroupController(service as any);
  checkPermission = vi.fn(async () => undefined);
  Object.assign(controller, {
    authenticate: vi.fn(async (request: NextRequest) => Object.assign(request, { context })),
    runWithApiKeyContext: vi.fn(async (_request: unknown, work: () => Promise<unknown>) => work()),
    checkPermission,
  });
});

describe('ApiContactGroupController', () => {
  it.each(OPERATIONS)('%s: %s %s', async (operation, method, path, body, serviceMethod, args, permission, status) => {
    const response = await run(operation, method, path, body);
    expect(response.status).toBe(status);
    expect(checkPermission).toHaveBeenCalledWith(expect.anything(), permission);
    expect(service[serviceMethod]).toHaveBeenCalledExactlyOnceWith(...args, context);
    if (status !== 204) expect((await response.json()).data).toEqual(['result']);
  });

  it('does no work without the permission', async () => {
    checkPermission.mockRejectedValue(new ForbiddenError());
    for (const [operation, method, path, body, serviceMethod] of OPERATIONS) {
      expect((await run(operation, method, path, body)).status).toBe(403);
      expect(service[serviceMethod]).not.toHaveBeenCalled();
    }
  });

  it.each<[string, Operation, string, string, unknown]>([
    ['a malformed client id', 'listForClient', 'GET', '/api/v1/clients/nope/contact-groups', undefined],
    ['a malformed group id', 'getGroup', 'GET', `${base}/nope`, undefined],
    ['a malformed contact id', 'removeMember', 'DELETE', `${base}/${GROUP}/members/nope`, undefined],
    ['a group without a name', 'createForClient', 'POST', base, {}],
    ['an unknown scope', 'createForClient', 'POST', base, { name: 'X', ticket_scope: 'board' }],
    ['an empty update', 'updateGroup', 'PUT', `${base}/${GROUP}`, {}],
    ['no contacts to add', 'addMembers', 'POST', `${base}/${GROUP}/members`, { contact_ids: [] }],
    ['a missing list of groups', 'replaceForContact', 'PUT', ofContact, {}],
  ])('answers 400 for %s', async (_case, operation, method, path, body) => {
    expect((await run(operation, method, path, body)).status).toBe(400);
    for (const call of Object.values(service)) expect(call).not.toHaveBeenCalled();
  });
});
