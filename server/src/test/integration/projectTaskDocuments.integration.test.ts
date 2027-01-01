import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

/**
 * /api/v1/projects/tasks/{taskId}/documents against a real database, the real authorization kernel
 * and RBAC, and the real local storage provider. Only authentication and event publishing are stubbed.
 */
const env = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/alga-task-docs-it-${process.pid}`;
  process.env.STORAGE_LOCAL_BASE_PATH = dir;
  process.env.STORAGE_DEFAULT_PROVIDER = 'local';
  process.env.STORAGE_LOCAL_MAX_FILE_SIZE = '4096';
  process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = 'image/png,text/plain';
  return { dir };
});

const state = vi.hoisted(() => ({ knex: null as any, tenant: '', userId: '' }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: state.knex, tenant: state.tenant })),
}));
vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db/db')>()),
  getConnection: vi.fn(async () => state.knex),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/documents/lib/documentPreviewJob', () => ({ scheduleDocumentPreviews: vi.fn(async () => undefined) }));
vi.mock('../../lib/api/controllers/ApiBaseController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/controllers/ApiBaseController')>();
  class Stubbed extends (actual as any).ApiBaseController {
    protected async authenticate(req: NextRequest) {
      (req as any).context = {
        userId: state.userId,
        tenant: state.tenant,
        apiKeyId: undefined,
        user: { user_id: state.userId, tenant: state.tenant, user_type: 'internal', roles: [] },
      };
      return req;
    }
  }
  return { ...actual, ApiBaseController: Stubbed };
});

const HOOK_TIMEOUT = 240_000;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let db: Knex;
let controller: any;
const t = (table: string) => tenantDb(db, state.tenant).table(table);
const fixtureTenants = () => tenantDb(db, '__task_documents_fixture__').unscoped('tenants', 'task documents fixture');
const ids = {
  user: uuidv4(), client: uuidv4(), project: uuidv4(), phase: uuidv4(), status: uuidv4(), mapping: uuidv4(),
  task: uuidv4(), otherTask: uuidv4(), role: uuidv4(),
};

const GRANTS = ['project:read', 'project:update', 'document:read', 'document:create'];

async function setGrant(grant: string, granted: boolean) {
  const [resource, action] = grant.split(':');
  let permission = await t('permissions').where({ resource, action, msp: true }).first('permission_id');
  if (!permission) {
    permission = { permission_id: uuidv4() };
    await t('permissions').insert({ tenant: state.tenant, ...permission, resource, action, msp: true, client: false });
  }
  const row = { role_id: ids.role, permission_id: permission.permission_id };
  await t('role_permissions').where(row).del();
  if (granted) await t('role_permissions').insert({ tenant: state.tenant, ...row });
}

const url = (taskId: string, rest = '') => `http://localhost/api/v1/projects/tasks/${taskId}/documents${rest}`;
const get = (handler: any, taskId: string, rest = '') => handler(new NextRequest(url(taskId, rest)));

async function upload(taskId: string, file: File | null = new File([PNG], 'rack photo.png', { type: 'image/png' })) {
  const form = new FormData();
  if (file) form.append('file', file);
  const res = await controller.upload()(new NextRequest(url(taskId), { method: 'POST', body: form }));
  return { status: res.status, json: await res.json() };
}

beforeAll(async () => {
  db = await createTestDbConnection();
  state.knex = db;
  state.tenant = uuidv4();
  state.userId = ids.user;
  const tenant = state.tenant;
  await fixtureTenants().insert({ tenant, client_name: 'Task docs', email: `t-${tenant}@example.com` });
  await t('users').insert({ tenant, user_id: ids.user, username: `u-${tenant}`, hashed_password: 'x', first_name: 'Sam', last_name: 'Lee', email: `u-${tenant}@example.com`, user_type: 'internal', is_inactive: false });
  await t('clients').insert({ tenant, client_id: ids.client, client_name: 'Acme', billing_cycle: 'monthly', is_tax_exempt: false });
  await t('statuses').insert({ tenant, status_id: ids.status, name: 'Open', status_type: 'project', is_closed: false, is_default: true, order_number: 10, created_by: ids.user });
  await t('projects').insert({ tenant, project_id: ids.project, client_id: ids.client, project_name: 'Refresh', status: ids.status, wbs_code: '1', project_number: `P-${Date.now()}`, is_inactive: false });
  await t('project_phases').insert({ tenant, phase_id: ids.phase, project_id: ids.project, phase_name: 'Deploy', status: 'open', order_number: 1, wbs_code: '1.1' });
  await t('project_status_mappings').insert({ tenant, project_status_mapping_id: ids.mapping, project_id: ids.project, status_id: ids.status, is_standard: false, is_visible: true, display_order: 1 });
  for (const [task_id, wbs_code] of [[ids.task, '1.1.1'], [ids.otherTask, '1.1.2']]) {
    await t('project_tasks').insert({ tenant, task_id, phase_id: ids.phase, task_name: 'Rack', wbs_code, project_status_mapping_id: ids.mapping });
  }
  await t('roles').insert({ tenant, role_id: ids.role, role_name: 'Field tech', msp: true, client: false });
  await t('user_roles').insert({ tenant, user_id: ids.user, role_id: ids.role });
  for (const grant of GRANTS) await setGrant(grant, true);

  const { ApiProjectTaskDocumentController } = await import('../../lib/api/controllers/ApiProjectTaskDocumentController');
  controller = new ApiProjectTaskDocumentController();
}, HOOK_TIMEOUT);

afterAll(async () => {
  if (db) {
    for (const table of ['document_associations', 'documents', 'external_files', 'project_tasks', 'project_status_mappings', 'project_phases', 'projects', 'statuses', 'clients', 'role_permissions', 'user_roles', 'permissions', 'roles', 'users']) {
      await t(table).del().catch(() => undefined);
    }
    await fixtureTenants().where({ tenant: state.tenant }).del().catch(() => undefined);
    await db.destroy();
  }
  rmSync(env.dir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

describe('project task documents API', () => {
  it('uploads a photo, lists it on that task only, and serves the bytes and thumbnail', async () => {
    const created = await upload(ids.task);
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const documentId = created.json.data.document_id;
    expect(created.json.data).toMatchObject({ document_name: 'rack photo.png', mime_type: 'image/png' });
    expect(await t('documents').where({ document_id: documentId }).first()).toMatchObject({ created_by: ids.user, is_client_visible: false });
    expect(await t('document_associations').where({ document_id: documentId })).toMatchObject([{ entity_id: ids.task, entity_type: 'project_task' }]);

    const listed = await get(controller.list(), ids.task);
    expect(listed.status).toBe(200);
    expect((await listed.json()).data).toMatchObject([{ document_id: documentId, created_by_full_name: 'Sam Lee' }]);
    expect((await (await get(controller.list(), ids.otherTask)).json()).data).toEqual([]);

    const file = await get(controller.download(), ids.task, `/${documentId}`);
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer()).equals(PNG)).toBe(true);

    const thumbnail = await get(controller.downloadVariant('thumbnail'), ids.task, `/${documentId}/thumbnail`);
    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers.get('content-type')).toMatch(/^image\//);

    // A document is only reachable through the task it is attached to.
    expect((await get(controller.download(), ids.otherTask, `/${documentId}`)).status).toBe(404);
  }, HOOK_TIMEOUT);

  it('rejects a missing file, a refused type and an oversize file without storing a document', async () => {
    const count = async () => Number((await t('documents').count<{ count: string }[]>('* as count'))[0].count);
    const before = await count();
    expect((await upload(ids.task, null)).status).toBe(400);
    expect((await upload(ids.task, new File(['MZ'], 'a.exe', { type: 'application/x-msdownload' }))).status).toBe(400);
    expect((await upload(ids.task, new File(['a'.repeat(8192)], 'big.txt', { type: 'text/plain' }))).status).toBe(413);
    expect(await count()).toBe(before);
  }, HOOK_TIMEOUT);

  it('answers 404 for an unknown task and 400 for a malformed id', async () => {
    expect((await upload(uuidv4())).status).toBe(404);
    expect((await get(controller.list(), uuidv4())).status).toBe(404);
    expect((await get(controller.list(), 'nope')).status).toBe(400);
  }, HOOK_TIMEOUT);

  it.each([
    ['project:update', 'upload'], ['document:create', 'upload'],
    ['project:read', 'list'], ['document:read', 'list'],
  ])('requires %s to %s', async (permission, operation) => {
    await setGrant(permission, false);
    try {
      const status = operation === 'upload' ? (await upload(ids.task)).status : (await get(controller.list(), ids.task)).status;
      expect(status).toBe(403);
    } finally {
      await setGrant(permission, true);
    }
  }, HOOK_TIMEOUT);
});
