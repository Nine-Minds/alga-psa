// @vitest-environment node
/**
 * POST /api/v1/tickets/{id}/documents must require a document create grant
 * (alga-2026-0003765): `document:create`, or `ticket_attachment:create` together
 * with `ticket:update`. A refused caller never has the multipart body read.
 *
 * Real route/controller, API-key auth, RBAC and ticket lookup run on a migrated
 * DB. The authorization kernel runs for real except for one chosen ticket, which
 * is denied (a record-level denial otherwise needs bundle/rule fixtures).
 * attachDocument is a spy.
 *
 * Run with the DB variables pointing at a disposable Postgres:
 *   cd server && REQUIRE_DB=1 npx vitest run --config vitest.workspace-db.config.ts \
 *     src/test/unit/api/ticketDocumentUploadAuthz.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTestApiKey } from '../../e2e/utils/apiTestHelpers';
import { createTestUserWithPermissions } from '../../e2e/utils/e2eTestSetup';
import { createTestTicket } from '../../e2e/utils/ticketTestData';

const connection = vi.hoisted(() => ({ db: undefined as Knex | undefined }));
const spies = vi.hoisted(() => ({
  deniedTicketId: undefined as string | undefined,
  attach: vi.fn(),
  realAttach: false,
  storageUpload: vi.fn(),
}));

vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => connection.db!,
  createTenantKnex: async (tenant?: string) => ({ knex: connection.db!, tenant: tenant ?? null }),
}));
vi.mock('@alga-psa/auth', async (original) => ({
  ...await original<typeof import('@alga-psa/auth')>(),
  getSession: async () => null,
}));
vi.mock('@alga-psa/users/actions', async () => ({
  findUserByIdForApi: (await import('../../../../../packages/users/src/actions/user-actions/findUserByIdForApi')).findUserByIdForApi,
}));
vi.mock('@alga-psa/user-composition/lib/avatarUtils', () => ({ getUserAvatarUrl: async () => null }));
vi.mock('../../../lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
vi.mock('next/server', async () => ({
  ...await import('next/dist/server/web/spec-extension/request'),
  ...await import('next/dist/server/web/spec-extension/response'),
}));
vi.mock('../../../lib/api/controllers/authorizationKernel', async (original) => {
  const actual = await original<typeof import('../../../lib/api/controllers/authorizationKernel')>();
  return {
    ...actual,
    projectApiResourceRead: async (input: Parameters<typeof actual.projectApiResourceRead>[0]) => {
      const recordId = input.recordContext?.id ?? (input.record as { ticket_id?: string } | undefined)?.ticket_id;
      return spies.deniedTicketId && recordId === spies.deniedTicketId ? null : actual.projectApiResourceRead(input);
    },
  };
});
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', async (original) => {
  const actual = await original<typeof import('@alga-psa/authorization/ticketRecordAuthorization')>();
  return {
    ...actual,
    authorizeTicketRecordMutation: async (input: Parameters<typeof actual.authorizeTicketRecordMutation>[0]) => {
      if (spies.deniedTicketId && input.ticketId === spies.deniedTicketId) {
        throw new actual.TicketRecordReadDeniedError();
      }
      return actual.authorizeTicketRecordMutation(input);
    },
  };
});
vi.mock('@alga-psa/storage/StorageService', async (original) => {
  const actual = await original<typeof import('@alga-psa/storage/StorageService')>();
  return {
    ...actual,
    StorageService: {
      ...actual.StorageService,
      uploadFile: (...args: unknown[]) => spies.storageUpload(...args),
    },
  };
});
vi.mock('../../../lib/api/services/documents/attachDocument', async (original) => {
  const actual = await original<typeof import('../../../lib/api/services/documents/attachDocument')>();
  return {
    ...actual,
    attachDocument: (...args: Parameters<typeof actual.attachDocument>) => {
      if (spies.realAttach) return actual.attachDocument(...args);
      return spies.attach(...args);
    },
  };
});

// BaseService resolves its connection through a package-relative import the module
// mock above cannot reach, so hand the service the test transaction directly.
const { TicketService } = await import('../../../lib/api/services/TicketService');
const route = await import('../../../app/api/v1/tickets/[id]/documents/route');
const documentsRoute = await import('../../../app/api/v1/documents/route');

let db: Knex;
let tenant: string;
let clientId: string;
let ticketId: string;

/** Ensure the tenant carries the catalog MSP `ticket_attachment:create` permission row (present on seeded PSA tenants). */
async function ensureAttachmentPermission(trx: Knex): Promise<void> {
  const grant = { resource: 'ticket_attachment', action: 'create', msp: true, client: false };
  if (await trx('permissions').where({ tenant, ...grant }).first('permission_id')) return;
  await trx('permissions').insert({ tenant, permission_id: randomUUID(), ...grant });
}

async function keyFor(permissions: string[]): Promise<string> {
  const userId = await createTestUserWithPermissions(connection.db!, tenant, permissions);
  return (await createTestApiKey(connection.db!, userId, tenant)).api_key;
}

/** Issue an API key owned by a user holding a real catalog MSP default role (e.g. Dispatcher). */
async function keyForCatalogRole(roleName: string): Promise<string> {
  const trx = connection.db!;
  const role = await trx('roles')
    .where({ tenant, role_name: roleName, msp: true, client: false })
    .whereNull('managed_by')
    .first<{ role_id: string }>('role_id');
  if (!role) {
    throw new Error(`Expected catalog MSP role "${roleName}" in test tenant ${tenant}`);
  }
  const userId = randomUUID();
  await trx('users').insert({
    tenant,
    user_id: userId,
    username: `role-${roleName.toLowerCase()}-${userId.slice(0, 8)}`,
    email: `${roleName.toLowerCase()}-${userId.slice(0, 8)}@example.test`,
    hashed_password: 'unused',
    user_type: 'internal',
    is_inactive: false,
  });
  await trx('user_roles').insert({ tenant, user_id: userId, role_id: role.role_id });
  return (await createTestApiKey(trx, userId, tenant)).api_key;
}

beforeAll(async () => {
  process.env.APP_ENV ||= 'test';
  db = await createTestDbConnection();
  tenant = (await db('tenants').where({ product_code: 'psa' }).first<{ tenant: string }>('tenant'))!.tenant;
}, 180_000);

beforeEach(async () => {
  const trx = await db.transaction();
  connection.db = trx;
  await ensureAttachmentPermission(trx);

  clientId = randomUUID();
  await trx('clients').insert({ tenant, client_id: clientId, client_name: `Client ${clientId}` });
  const board = await trx('boards').where({ tenant }).first('board_id');
  const status = await trx('statuses').where({ tenant, status_type: 'ticket' }).first('status_id');
  const priority = await trx('priorities').where({ tenant }).first('priority_id');
  ticketId = (await createTestTicket(trx, tenant, {
    client_id: clientId,
    board_id: board.board_id,
    status_id: status.status_id,
    priority_id: priority.priority_id,
  })).ticket_id;

  vi.spyOn(TicketService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: trx, tenant }));
  spies.deniedTicketId = undefined;
  spies.realAttach = false;
  spies.attach.mockReset().mockResolvedValue({ document_id: randomUUID(), document_name: 'a.txt' });
  spies.storageUpload.mockReset();
});
afterEach(async () => { await (connection.db as Knex.Transaction)?.rollback(); });
afterAll(async () => { await db?.destroy().catch(() => undefined); });

async function upload(apiKey: string, targetTicketId = ticketId, fields: Record<string, string> = {}) {
  const form = new FormData();
  form.append('file', new File(['hello'], 'a.txt', { type: 'text/plain' }));
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const request = new NextRequest(`http://localhost/api/v1/tickets/${targetTicketId}/documents`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'x-tenant-id': tenant },
    body: form,
  });
  const formData = vi.spyOn(request, 'formData');
  const response = await route.POST(request);
  return { status: response.status, body: await response.json(), formData };
}

async function attachJson(
  apiKey: string,
  payload: { entity_type: string; entity_id: string; is_client_visible?: boolean },
) {
  const body = JSON.stringify({
    ...payload,
    source: { type: 'base64', content: Buffer.from('hello').toString('base64') },
    file_name: 'a.txt',
    mime_type: 'text/plain',
  });
  const request = new NextRequest('http://localhost/api/v1/documents', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'x-tenant-id': tenant,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    },
    body,
  });
  const json = vi.spyOn(request, 'json');
  const response = await documentsRoute.POST(request);
  return { status: response.status, body: await response.json(), json };
}

const BASE = ['ticket:read', 'ticket:update'];
const REFUSAL = { code: 'FORBIDDEN', message: 'Permission denied: Cannot create documents' };

function expectRefusedUnread(result: Awaited<ReturnType<typeof upload>>, status: number) {
  expect(result.status).toBe(status);
  expect(result.formData).not.toHaveBeenCalled();
  expect(spies.attach).not.toHaveBeenCalled();
}

describe('POST /api/v1/tickets/{id}/documents create permission', () => {
  it('1: 403s ticket:update without a create grant, before reading the body', async () => {
    const result = await upload(await keyFor(BASE));
    expectRefusedUnread(result, 403);
    expect(result.body.error).toMatchObject(REFUSAL);
  });

  it('2: 403s the same caller for a comment attachment draft', async () => {
    const result = await upload(await keyFor(BASE), ticketId, { commentAttachmentDraft: 'true' });
    expectRefusedUnread(result, 403);
    expect(result.body.error).toMatchObject(REFUSAL);
  });

  it('3: answers an unknown ticket with the same 403, so existence is not revealed', async () => {
    const result = await upload(await keyFor(BASE), randomUUID());
    expectRefusedUnread(result, 403);
    expect(result.body.error).toMatchObject(REFUSAL);
  });

  it('4: 201s with document:create', async () => {
    const result = await upload(await keyFor([...BASE, 'document:create']));
    expect(result.status).toBe(201);
    expect(spies.attach).toHaveBeenCalledTimes(1);
  });

  it('5: 201s with ticket_attachment:create and ticket:update', async () => {
    const result = await upload(await keyFor([...BASE, 'ticket_attachment:create']));
    expect(result.status).toBe(201);
    expect(spies.attach).toHaveBeenCalledTimes(1);
  });

  it('6: 403s ticket_attachment:create without ticket:update', async () => {
    expectRefusedUnread(await upload(await keyFor(['ticket:read', 'ticket_attachment:create'])), 403);
  });

  it('7: 403s document:create without ticket:update', async () => {
    expectRefusedUnread(await upload(await keyFor(['ticket:read', 'document:create'])), 403);
  });

  it('8: 404s a ticket the record policy denies, before reading the body', async () => {
    const apiKey = await keyFor([...BASE, 'document:create']);
    spies.deniedTicketId = ticketId;
    expectRefusedUnread(await upload(apiKey), 404);
  });
});

describe('default PSA Dispatcher API key (real catalog role)', () => {
  it('13: 201s POST /api/v1/tickets/{id}/documents on an accessible ticket', async () => {
    const apiKey = await keyForCatalogRole('Dispatcher');
    const result = await upload(apiKey);
    expect(result.status).toBe(201);
    expect(spies.attach).toHaveBeenCalledTimes(1);
  });

  it('14: 404s POST /api/v1/tickets/{id}/documents on a denied ticket before reading the body', async () => {
    const apiKey = await keyForCatalogRole('Dispatcher');
    spies.deniedTicketId = ticketId;
    expectRefusedUnread(await upload(apiKey), 404);
  });

  it('15: 403s POST /api/v1/tickets/{id}/documents with is_client_visible=true without storing anything', async () => {
    const apiKey = await keyForCatalogRole('Dispatcher');
    spies.realAttach = true;
    const beforeDocs = Number((await connection.db!('documents').where({ tenant }).count('* as n').first() as any).n);
    const result = await upload(apiKey, ticketId, { is_client_visible: 'true' });
    expect(result.status).toBe(403);
    expect(result.body.error).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Permission denied: Cannot update document visibility',
    });
    expect(spies.storageUpload).not.toHaveBeenCalled();
    const afterDocs = Number((await connection.db!('documents').where({ tenant }).count('* as n').first() as any).n);
    expect(afterDocs).toBe(beforeDocs);
  });

  it('16: POST /api/v1/documents allows entity_type=ticket (201), refuses client (403), is_client_visible=true (403), denied ticket (404), and unpermitted callers before reading body', async () => {
    const dispatcherKey = await keyForCatalogRole('Dispatcher');

    // Non-ticket target refused with 403 before attachDocument is called.
    const clientResult = await attachJson(dispatcherKey, { entity_type: 'client', entity_id: clientId });
    expect(clientResult.status).toBe(403);
    expect(clientResult.body.error).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Permission denied: Cannot create document',
    });
    expect(spies.attach).not.toHaveBeenCalled();

    // Accessible ticket succeeds (201).
    const ticketResult = await attachJson(dispatcherKey, { entity_type: 'ticket', entity_id: ticketId });
    expect(ticketResult.status).toBe(201);
    expect(spies.attach).toHaveBeenCalledTimes(1);

    // Denied ticket returns 404 without calling attachDocument.
    spies.attach.mockClear();
    spies.deniedTicketId = ticketId;
    const deniedTicketResult = await attachJson(dispatcherKey, { entity_type: 'ticket', entity_id: ticketId });
    expect(deniedTicketResult.status).toBe(404);
    expect(spies.attach).not.toHaveBeenCalled();

    // is_client_visible=true refused with 403 by attachDocument before storing anything.
    spies.deniedTicketId = undefined;
    spies.realAttach = true;
    const visibleResult = await attachJson(dispatcherKey, {
      entity_type: 'ticket',
      entity_id: ticketId,
      is_client_visible: true,
    });
    expect(visibleResult.status).toBe(403);
    expect(visibleResult.body.error).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Permission denied: Cannot update document visibility',
    });
    expect(spies.storageUpload).not.toHaveBeenCalled();

    // Caller with neither document:create nor ticket_attachment:create is refused before reading JSON body.
    spies.realAttach = false;
    const unpermittedKey = await keyFor(BASE);
    const unreadResult = await attachJson(unpermittedKey, { entity_type: 'ticket', entity_id: ticketId });
    expect(unreadResult.status).toBe(403);
    expect(unreadResult.json).not.toHaveBeenCalled();
    expect(spies.attach).not.toHaveBeenCalled();
  });
});
