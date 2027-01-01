/**
 * What the Documents drawer is told about an in-app document, on real Postgres with real roles.
 *
 * `getDocumentPermissions` decides whether Edit is shown, so each case also makes the write (a rename) and
 * asks for the live-editing credential. Only the session is stood in for.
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
// The real rule, observable: a subject who may not write articles needs a co-managed seat, which has its own suite.
vi.mock('@alga-psa/authorization/knowledgeBaseReadAuthorization', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/authorization/knowledgeBaseReadAuthorization');
  return { ...actual, canMutateKnowledgeBaseArticles: vi.fn(actual.canMutateKnowledgeBaseArticles) };
});

import { canMutateKnowledgeBaseArticles } from '@alga-psa/authorization/knowledgeBaseReadAuthorization';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { getDocumentPermissions } from '../../../../packages/documents/src/actions/documentPermissionActions';
import { getDocumentRoomToken } from '../../../../packages/documents/src/actions/collaborativeEditingActions';
import { updateDocument } from '../../../../packages/documents/src/actions/documentActions';
import { createBlockDocument } from '../../../../packages/documents/src/actions/documentBlockContentActions';
import { createArticle } from '../../../../packages/documents/src/actions/kbArticleActions';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();
const priorSecret = process.env.NEXTAUTH_SECRET;

describeDb('document permissions reported to the drawer', () => {
  let db: Knex;
  let tenant: string;
  let documentId: string;
  const users: Record<string, string> = {};

  const asUser = (role: string) => {
    ref.user = { user_id: users[role], user_type: 'internal', tenant, is_inactive: false, roles: [] };
  };
  const addUserWithRole = async (role: string, actions: string[]) => {
    users[role] = await createUser(db, tenant, { user_type: 'internal' });
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: role, msp: true, client: false });
    await db('user_roles').insert({ tenant, user_id: users[role], role_id: roleId });
    for (const action of actions) {
      let permission = await db('permissions').where({ tenant, resource: 'document', action, msp: true }).first();
      if (!permission) {
        permission = { tenant, permission_id: randomUUID(), resource: 'document', action, msp: true, client: false };
        await db('permissions').insert(permission);
      }
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
    }
  };
  const renameRefused = async (id: string) =>
    isActionPermissionError(await updateDocument(id, { document_name: 'Renamed' }));

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = priorSecret ?? 'integration-test-secret';
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Document permissions ${randomUUID().slice(0, 8)}`);
    ref.tenant = tenant;
    await addUserWithRole('Admin', ['create', 'read', 'update', 'delete']);
    await addUserWithRole('Reader', ['read']);
    await addUserWithRole('Writer without read', ['update']);

    asUser('Admin');
    const created = (await createBlockDocument({ document_name: 'Runbook', block_data: { type: 'doc', content: [] } })) as any;
    documentId = created.document_id;
    expect(documentId).toBeTruthy();
  }, 600_000);

  afterAll(async () => {
    if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
    await db?.destroy();
  });

  it('allows a user who may read and update documents', async () => {
    asUser('Admin');
    expect(await getDocumentPermissions(documentId)).toEqual({ canEdit: true });
    expect(isActionPermissionError(await getDocumentRoomToken(documentId))).toBe(false);
    expect(await renameRefused(documentId)).toBe(false);
  });

  it.each(['Reader', 'Writer without read'])('refuses %s, with a reason', async (role) => {
    asUser(role);
    expect(await getDocumentPermissions(documentId)).toEqual({ canEdit: false, message: expect.any(String) });
    expect(isActionPermissionError(await getDocumentRoomToken(documentId))).toBe(true);
    if (role === 'Reader') expect(await renameRefused(documentId)).toBe(true);
  });

  it('refuses a document whose content is hidden from the user', async () => {
    asUser('Admin');
    const bundles = await import('@alga-psa/authorization/bundles/service');
    const rules = vi.spyOn(bundles, 'resolveBundleNarrowingRulesForEvaluation').mockResolvedValue([
      { id: 'redact-content', resource: 'document', action: 'read', constraintKey: 'hide_content', redactedFields: ['content'] },
    ] as any);
    try {
      expect(await getDocumentPermissions(documentId)).toMatchObject({ canEdit: false });
      expect(isActionPermissionError(await getDocumentRoomToken(documentId))).toBe(true);
      expect(await renameRefused(documentId)).toBe(true);
    } finally {
      rules.mockRestore();
    }
  });

  it('refuses an uploaded file, which has no text to edit', async () => {
    asUser('Admin');
    const fileId = randomUUID();
    await db('external_files').insert({
      tenant, file_id: fileId, file_name: 'scan.pdf', original_name: 'scan.pdf', mime_type: 'application/pdf',
      file_size: 1, storage_path: `test/${fileId}`, uploaded_by_id: users.Admin,
    });
    const uploadId = randomUUID();
    await db('documents').insert({
      tenant, document_id: uploadId, document_name: 'scan.pdf', user_id: users.Admin, created_by: users.Admin,
      order_number: 0, file_id: fileId,
    });
    expect(await getDocumentPermissions(uploadId)).toMatchObject({ canEdit: false });
  });

  it('follows the article rule for the document of a knowledge base article, and only there', async () => {
    asUser('Admin');
    const article = (await createArticle({ title: 'Restart the spooler', articleType: 'how_to', audience: 'internal' })) as any;
    expect(await getDocumentPermissions(article.document_id)).toEqual({ canEdit: true });

    vi.mocked(canMutateKnowledgeBaseArticles).mockResolvedValueOnce(false);
    expect(await getDocumentPermissions(article.document_id)).toMatchObject({ canEdit: false });
    expect(canMutateKnowledgeBaseArticles).toHaveBeenLastCalledWith(
      expect.anything(), tenant, expect.objectContaining({ user_id: users.Admin }), 'update',
    );

    vi.mocked(canMutateKnowledgeBaseArticles).mockClear();
    expect(await getDocumentPermissions(documentId)).toEqual({ canEdit: true });
    expect(canMutateKnowledgeBaseArticles).not.toHaveBeenCalled();
  });

  it('refuses a document of another tenant and one that does not exist', async () => {
    const otherTenant = await createTenant(db, `Oz ${randomUUID().slice(0, 8)}`);
    const otherUser = await createUser(db, otherTenant, { user_type: 'internal' });
    const foreignId = randomUUID();
    await db('documents').insert({
      tenant: otherTenant, document_id: foreignId, document_name: 'Secret of Oz', user_id: otherUser,
      created_by: otherUser, order_number: 0,
    });
    asUser('Admin');
    for (const id of [foreignId, randomUUID(), 'not-a-uuid']) {
      expect(await getDocumentPermissions(id)).toEqual({ canEdit: false, message: expect.any(String) });
    }
    expect(await renameRefused(foreignId)).toBe(true);
  });
});
