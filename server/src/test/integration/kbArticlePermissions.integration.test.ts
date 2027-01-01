/**
 * What the knowledge base tells a user they may do, on real Postgres with real roles.
 *
 * `getArticle` and `getArticlesWithTags` report permissions so the screen can hide actions the server would
 * refuse. Each case therefore also makes the write (or asks for the live-editing credential) and checks that
 * both agree. Only the session is stood in for.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db/tenant')),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async () => {
  const rbac = await import('@alga-psa/auth/rbac');
  const withAuth = (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args);
  return { ...rbac, withAuth, withOptionalAuth: withAuth, getSession: async () => null, getApiKeyUserOverride: () => null };
});
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  createArticle,
  deleteArticle,
  getArticle,
  getArticlesWithTags,
  updateArticle,
} from '../../../../packages/documents/src/actions/kbArticleActions';
import { getDocumentRoomToken } from '../../../../packages/documents/src/actions/collaborativeEditingActions';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();
const priorSecret = process.env.NEXTAUTH_SECRET;

describeDb('knowledge base permissions reported to the screen', () => {
  let db: Knex;
  let tenant: string;
  let clientId: string;
  const users: Record<string, string> = {};
  let article: { article_id: string; document_id: string };

  const asUser = (role: string) => {
    ref.user = { user_id: users[role], user_type: 'internal', tenant, is_inactive: false, roles: [] };
  };
  const addUserWithRole = async (role: string, grants: string[]) => {
    users[role] = await createUser(db, tenant, { user_type: 'internal' });
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: role, msp: true, client: false });
    await db('user_roles').insert({ tenant, user_id: users[role], role_id: roleId });
    for (const grant of grants) {
      const [resource, action] = grant.split(':');
      let permission = await db('permissions').where({ tenant, resource, action, msp: true }).first();
      if (!permission) {
        permission = { tenant, permission_id: randomUUID(), resource, action, msp: true, client: false };
        await db('permissions').insert(permission);
      }
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
    }
  };

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = priorSecret ?? 'integration-test-secret';
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `KB permissions ${randomUUID().slice(0, 8)}`);
    ref.tenant = tenant;
    clientId = await createClient(db, tenant, 'Emerald City');

    await addUserWithRole('Admin', ['document:create', 'document:read', 'document:update', 'document:delete']);
    await addUserWithRole('Technician', ['document:create', 'document:read', 'document:update']);
    await addUserWithRole('Document reader', ['document:read']);
    await addUserWithRole('Knowledge reader', ['knowledge_base:read']);

    asUser('Admin');
    article = (await createArticle({
      title: 'Restart the spooler',
      articleType: 'how_to',
      audience: 'client',
      clientScope: 'restricted',
      clientIds: [clientId],
    })) as any;
    expect(article.article_id).toBeTruthy();
  }, 600_000);

  afterAll(async () => {
    if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
    await db?.destroy();
  });

  it.each([
    ['Admin', { create: true, update: true, delete: true }],
    ['Technician', { create: true, update: true, delete: false }],
    ['Document reader', { create: false, update: false, delete: false }],
    ['Knowledge reader', { create: false, update: false, delete: false }],
  ])('%s: what is reported is what the server accepts', async (role, may) => {
    asUser(role);
    const listed = (await getArticlesWithTags(1, 50, {})) as any;
    expect(listed.permissions).toEqual({ canCreate: may.create, canUpdate: may.update, canDelete: may.delete });

    const read = (await getArticle(article.article_id)) as any;
    expect(read.permissions).toEqual({ canEdit: may.update, canChangeStatus: may.update, canDelete: may.delete });

    expect(isActionPermissionError(await getDocumentRoomToken(article.document_id))).toBe(!may.update);
    expect(isActionPermissionError(await updateArticle(article.article_id, { reviewCycleDays: 90 }))).toBe(!may.update);

    const created = (await createArticle({ title: `By ${role}`, articleType: 'how_to', audience: 'internal' })) as any;
    expect(isActionPermissionError(created)).toBe(!may.create);
    if (may.create) {
      expect(isActionPermissionError(await deleteArticle(created.article_id))).toBe(!may.delete);
    } else {
      expect(isActionPermissionError(await deleteArticle(article.article_id))).toBe(true);
    }
  });

  it('names the clients a restricted article is visible to', async () => {
    asUser('Knowledge reader');
    const read = (await getArticle(article.article_id)) as any;
    expect(read.clients).toEqual([{ client_id: clientId, client_name: 'Emerald City' }]);
    expect(read.client_ids).toEqual([clientId]);
  });
});
