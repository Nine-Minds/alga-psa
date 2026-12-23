import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { seedLabelWorld, type LabelWorld } from './labelsFixtures';
import { authorizeAndRedactDocuments, canAuthorizeDocumentAssociation } from '@shared/lib/documentAuthorization';
import { createBlockDocument } from '@alga-psa/block-content/actions/blockContentActions';
import { getBlockContent, updateBlockContent } from '@alga-psa/documents/actions/documentBlockContentActions';
import { updateDocument } from '@alga-psa/documents/actions/documentActions';
import { updateDocumentContent } from '@alga-psa/documents/actions/documentContentActions';

const session = vi.hoisted(() => ({ user: null as any, db: null as any, tenant: '' }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => session.user }));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => session.db }));
vi.mock('server/src/lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('server/src/lib/db')>(),
  createTenantKnex: async () => ({ knex: session.db, tenant: session.tenant }),
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: session.db, tenant: session.tenant }),
}));
vi.mock('@alga-psa/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  withAuth: (fn: any) => (...args: any[]) => fn(session.user, { tenant: session.tenant }, ...args),
}));
vi.mock('server/src/lib/auth/rbac', () => ({
  hasPermission: (user: any, resource: string, action: string) =>
    import('@alga-psa/authorization/rbac').then(m => m.hasPermission(user, resource, action, session.db)),
}));
let db: Knex;
let world: LabelWorld;
let doc: any;
const dir = mkdtempSync(join(tmpdir(), 'custody-doc-auth-'));

describe('asset-associated document authorization', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.STORAGE_DEFAULT_PROVIDER = 'local'; process.env.STORAGE_LOCAL_BASE_PATH = dir;
    db = await createTestDbConnection({ runSeeds: false });
    world = await seedLabelWorld(db, dir);
    session.db = db; session.tenant = world.tenant; session.user = world.tech;
    const permission_id = randomUUID();
    await db('permissions').insert({ tenant: world.tenant, permission_id, resource: 'document', action: 'read', msp: true, client: false });
    const roleId = (await db('user_roles').where({ tenant: world.tenant, user_id: world.tech.user_id }).first()).role_id;
    const createPermissionId = randomUUID();
    await db('permissions').insert({ tenant: world.tenant, permission_id: createPermissionId, resource: 'document', action: 'create', msp: true, client: false });
    const updatePermissionId = randomUUID();
    await db('permissions').insert({ tenant: world.tenant, permission_id: updatePermissionId, resource: 'document', action: 'update', msp: true, client: false });
    const ticketUpdatePermissionId = randomUUID();
    await db('permissions').insert({ tenant: world.tenant, permission_id: ticketUpdatePermissionId, resource: 'ticket', action: 'update', msp: true, client: false });
    await db('role_permissions').insert([
      { tenant: world.tenant, role_id: roleId, permission_id },
      { tenant: world.tenant, role_id: roleId, permission_id: createPermissionId },
      { tenant: world.tenant, role_id: roleId, permission_id: updatePermissionId },
      { tenant: world.tenant, role_id: roleId, permission_id: ticketUpdatePermissionId },
    ]);
    const document_id = randomUUID();
    await db('documents').insert({ tenant: world.tenant, document_id, document_name: 'private condition', user_id: world.tech.user_id, created_by: world.tech.user_id, is_client_visible: false });
    await db('document_associations').insert([
      { tenant: world.tenant, document_id, entity_type: 'asset', entity_id: world.assets.b1 },
      { tenant: world.tenant, document_id, entity_type: 'ticket', entity_id: world.tickets.a1 },
    ]);
    const file = await db('external_files').where({ tenant: world.tenant, file_id: world.logoFileId }).first();
    const fileIds = [randomUUID(), randomUUID(), randomUUID()];
    for (const file_id of fileIds) {
      await db('external_files').insert({ tenant: world.tenant, file_id, file_name: file.file_name,
        original_name: file.original_name, mime_type: file.mime_type, file_size: file.file_size,
        storage_path: file.storage_path, uploaded_by_id: world.tech.user_id, is_deleted: false });
    }
    await db('documents').where({ tenant: world.tenant, document_id }).update({
      file_id: fileIds[0], thumbnail_file_id: fileIds[1], preview_file_id: fileIds[2], mime_type: 'image/png',
    });
    await db('document_block_content').insert({
      tenant: world.tenant,
      document_id,
      content_id: randomUUID(),
      block_data: JSON.stringify({ body: 'private block document payload' }),
      created_at: new Date(),
      updated_at: new Date(),
    });
    doc = await db('documents').where({ tenant: world.tenant, document_id }).first();
  }, 180_000);
  afterAll(async () => { await db?.destroy(); rmSync(dir, { recursive: true, force: true }); });
  const read = (user: any, tenant = world.tenant) => db.transaction(trx => authorizeAndRedactDocuments(trx, tenant, user, [doc]));

  it('allows a user with document and asset access', async () => {
    expect(await read(world.tech)).toHaveLength(1);
  });
  it('refuses a user without asset access', async () => {
    expect(await read(world.noPerm)).toEqual([]);
  });
  it('denies block document content when a record-level asset boundary rejects the document', async () => {
    const invoke = () => getBlockContent(doc.document_id);

    session.user = world.tech;
    const allowed = await invoke();
    expect(allowed).toMatchObject({ block_data: { body: 'private block document payload' } });

    session.user = world.restricted;
    try {
      const denied = await invoke();
      expect(denied).toMatchObject({
        permissionError: 'Permission denied: Cannot read documents',
        messageKey: 'documents:errors.permissions.read',
      });
    } finally {
      session.user = world.tech;
    }
  });
  it('denies redacted content replacements before persistence and resumes editing when redaction is removed', async () => {
    const invokeUpdate = (block_data: unknown) => updateBlockContent(doc.document_id, {
      block_data, user_id: randomUUID(),
    });

    session.user = world.tech;
    const initialRead = await getBlockContent(doc.document_id);
    expect(initialRead).toMatchObject({ block_data: { body: 'private block document payload' } });
    const initialContent = await db('document_block_content').where({ tenant: world.tenant, document_id: doc.document_id }).first();
    const initialMetadata = await db('documents').where({ tenant: world.tenant, document_id: doc.document_id })
      .select('document_name', 'updated_at', 'edited_by').first();
    const legacyContent = { id: randomUUID(), tenant: world.tenant, document_id: doc.document_id,
      content: 'private legacy content', created_by_id: world.tech.user_id, updated_by_id: world.tech.user_id };
    await db('document_content').insert(legacyContent);

    const bundles = await import('@alga-psa/authorization/bundles/service');
    const rulesSpy = vi.spyOn(bundles, 'resolveBundleNarrowingRulesForEvaluation').mockResolvedValue([
      { id: 'redact-content', resource: 'document', action: 'read', constraintKey: 'hide_content', redactedFields: ['content'] },
    ] as any);
    let missingDocumentId: string | undefined;
    try {
      expect(await getBlockContent(doc.document_id)).toBeNull();
      const deniedMetadataUpdate = await updateDocument(doc.document_id, { document_name: 'hidden content overwritten' });
      expect(deniedMetadataUpdate).toMatchObject({ permissionError: expect.any(String) });
      expect(await db('documents').where({ tenant: world.tenant, document_id: doc.document_id })
        .select('document_name', 'updated_at', 'edited_by').first())
        .toEqual(initialMetadata);
      const deniedLegacyContentUpdate = await updateDocumentContent(doc.document_id, {
        content: 'hidden legacy content overwritten', updated_by_id: world.tech.user_id,
      });
      expect(deniedLegacyContentUpdate).toMatchObject({ permissionError: expect.any(String) });
      expect(await db('document_content').where({ tenant: world.tenant, document_id: doc.document_id }).first())
        .toMatchObject({ ...legacyContent, content: 'private legacy content' });
      for (const block_data of ['', { body: 'replacement payload' }]) {
        const denied = await invokeUpdate(block_data);
        expect(denied).toMatchObject({ permissionError: expect.any(String) });
        expect(await db('document_block_content').where({ tenant: world.tenant, document_id: doc.document_id }).first())
          .toMatchObject({ block_data: initialContent.block_data, updated_at: initialContent.updated_at, version_id: initialContent.version_id });
        expect(await db('documents').where({ tenant: world.tenant, document_id: doc.document_id })
          .select('document_name', 'updated_at', 'edited_by').first()).toEqual(initialMetadata);
      }

      missingDocumentId = randomUUID();
      await db('documents').insert({ tenant: world.tenant, document_id: missingDocumentId, document_name: 'missing content',
        content: '', user_id: world.tech.user_id, created_by: world.tech.user_id, is_client_visible: false });
      const missingResult = await updateBlockContent(missingDocumentId, { block_data: { body: 'no insert' }, user_id: world.tech.user_id });
      expect(missingResult).toMatchObject({ permissionError: expect.any(String) });
      expect(await db('document_block_content').where({ tenant: world.tenant, document_id: missingDocumentId })).toHaveLength(0);

      rulesSpy.mockResolvedValue([] as any);
      const restored = await invokeUpdate({ body: 'authorized replacement' });
      expect(restored).toMatchObject({ block_data: { body: 'authorized replacement' } });
      expect(await db('document_block_content').where({ tenant: world.tenant, document_id: doc.document_id }).first())
        .toMatchObject({ block_data: { body: 'authorized replacement' } });
    } finally {
      rulesSpy.mockRestore();
      await db('document_content').where({ tenant: world.tenant, document_id: doc.document_id }).del();
      if (missingDocumentId) await db('documents').where({ tenant: world.tenant, document_id: missingDocumentId }).del();
      await db('document_block_content').where({ tenant: world.tenant, document_id: doc.document_id }).update({
        block_data: initialContent.block_data, version_id: initialContent.version_id, updated_at: initialContent.updated_at,
      });
      await db('documents').where({ tenant: world.tenant, document_id: doc.document_id }).update(initialMetadata);
      session.user = world.tech;
    }
  });
  it('honours a verified mailbox grant for a roleless recipient but never for an asset-linked document', async () => {
    // Callers own document RBAC; a verified recipient has no roles, only the lifecycle grant.
    const document_id = randomUUID();
    await db('documents').insert({ tenant: world.tenant, document_id, document_name: 'public reply', user_id: world.tech.user_id, created_by: world.tech.user_id, is_client_visible: true });
    await db('document_associations').insert({ tenant: world.tenant, document_id, entity_type: 'ticket', entity_id: world.tickets.a1 });
    const ticketDoc = await db('documents').where({ tenant: world.tenant, document_id }).first();
    const recipient = { tenant: world.tenant, user_id: randomUUID(), user_type: 'client', clientId: world.clientA,
      email: 'mailbox@example.com', is_inactive: false } as any;
    const granted = (documents: any[]) => db.transaction(trx =>
      authorizeAndRedactDocuments(trx, world.tenant, recipient, documents, async () => true));
    expect((await granted([ticketDoc])).map(d => d.document_id)).toEqual([document_id]);
    await db('documents').where({ tenant: world.tenant, document_id: doc.document_id }).update({ is_client_visible: true });
    try {
      expect(await granted([{ ...doc, is_client_visible: true }])).toEqual([]);
    } finally {
      await db('documents').where({ tenant: world.tenant, document_id: doc.document_id }).update({ is_client_visible: false });
    }
  });
  it('refuses asset permission denial despite document and ticket access', async () => {
    const roleId = (await db('user_roles').where({ tenant: world.tenant, user_id: world.noPerm.user_id }).first()).role_id;
    const permission = await db('permissions').where({ tenant: world.tenant, resource: 'document', action: 'read' }).first();
    const ticketPermission = await db('permissions').where({ tenant: world.tenant, resource: 'ticket', action: 'read' }).first();
    await db('role_permissions').insert([
      { tenant: world.tenant, role_id: roleId, permission_id: permission.permission_id },
      { tenant: world.tenant, role_id: roleId, permission_id: ticketPermission.permission_id },
    ]);
    try {
      expect(await read(world.noPerm)).toEqual([]);
    } finally {
      await db('role_permissions').where({ tenant: world.tenant, role_id: roleId }).del();
    }
  });
  it('refuses the real asset bundle record denial even with both permissions and ticket association', async () => {
    expect(await read(world.restricted)).toEqual([]);
  });
  it('creates a document with an authorized association through the real PostgreSQL preflight', async () => {
    session.user = world.tech;
    const result = await createBlockDocument({
      document_name: 'Authorized association preflight',
      user_id: world.tech.user_id,
      block_data: { type: 'doc', content: [] },
      entityId: world.tickets.a1,
      entityType: 'ticket',
    });

    expect(result).toMatchObject({ document_id: expect.any(String), content_id: expect.any(String) });
    if (!('document_id' in result)) throw new Error('Authorized document creation returned a permission error');
    const document = await db('documents').where({ tenant: world.tenant, document_id: result.document_id }).first();
    const content = await db('document_block_content').where({ tenant: world.tenant, document_id: result.document_id }).first();
    const association = await db('document_associations').where({ tenant: world.tenant, document_id: result.document_id }).first();
    expect(document).toMatchObject({ created_by: world.tech.user_id, user_id: world.tech.user_id });
    expect(content).toBeDefined();
    expect(association).toMatchObject({ entity_id: world.tickets.a1, entity_type: 'ticket' });
  });
  it('preflights client relationships and asset access against real PostgreSQL records', async () => {
    // Parent-ticket authorization resolves the persisted user and portal RBAC.
    // An internal technician relabeled as a client has neither portal access nor a contact.
    const contactId = randomUUID();
    const userId = randomUUID();
    const roleId = randomUUID();
    const permissionId = randomUUID();
    await db('contacts').insert({ tenant: world.tenant, contact_name_id: contactId,
      client_id: world.clientA, full_name: 'Document client viewer' });
    const [clientUser] = await db('users').insert({
      tenant: world.tenant, user_id: userId, username: `client.${userId}`,
      email: `client.${userId}@example.com`, hashed_password: 'x',
      first_name: 'Client', last_name: 'Viewer', user_type: 'client',
      contact_id: contactId, is_inactive: false,
    }).returning('*');
    await db('roles').insert({ tenant: world.tenant, role_id: roleId,
      role_name: 'Document client viewer', msp: false, client: true });
    await db('permissions').insert({ tenant: world.tenant, permission_id: permissionId,
      resource: 'ticket', action: 'read', msp: false, client: true });
    await db('role_permissions').insert({ tenant: world.tenant, role_id: roleId, permission_id: permissionId });
    await db('user_roles').insert({ tenant: world.tenant, user_id: userId, role_id: roleId });
    const clientViewer = { ...clientUser, clientId: world.clientA };
    const authorize = (user: any, entityId: string, entityType: string) => db.transaction(trx =>
      canAuthorizeDocumentAssociation(trx, world.tenant, user, entityId, entityType));

    expect(await authorize(clientViewer, world.tickets.a1, 'ticket')).toBe(true);
    expect(await authorize(clientViewer, world.tickets.b1, 'ticket')).toBe(false);
    expect(await authorize(world.tech, world.assets.a1, 'asset')).toBe(true);
    expect(await authorize(world.restricted, world.assets.b1, 'asset')).toBe(false);
  });
  it('serves the authenticated helper URLs through their handlers and refuses a narrowed asset', async () => {
    const { getDocumentThumbnailUrl, getDocumentPreviewUrl } = await import('@alga-psa/documents/actions/documentActions');
    const thumbnail = (await import('../../app/api/documents/[documentId]/thumbnail/route')).GET;
    const preview = (await import('../../app/api/documents/[documentId]/preview/route')).GET;
    for (const [url, handler] of [[await getDocumentThumbnailUrl(doc.document_id), thumbnail], [await getDocumentPreviewUrl(doc.document_id), preview]] as const) {
      expect(typeof url).toBe('string');
      const match = (url as string).match(/^\/api\/documents\/([^/]+)\/(thumbnail|preview)$/);
      expect(match).not.toBeNull();
      const response = await handler(new NextRequest(`http://localhost${url}`), { params: Promise.resolve({ documentId: match![1] }) });
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
    session.user = world.restricted;
    try {
      expect(await getDocumentThumbnailUrl(doc.document_id)).toBeNull();
      for (const handler of [thumbnail, preview]) {
        const response = await handler(new NextRequest('http://localhost/'), { params: Promise.resolve({ documentId: doc.document_id }) });
        expect(response.status).toBe(404);
      }
    } finally { session.user = world.tech; }
  });

  it('authorizes original view by file and document IDs and preserves public tenant logos', async () => {
    const view = (await import('../../app/api/documents/view/[fileId]/route')).GET;
    const call = (id: string) => view(new NextRequest(`http://localhost/api/documents/view/${id}`), { params: Promise.resolve({ fileId: id }) });
    try {
      session.user = world.tech;
      for (const id of [doc.file_id, doc.document_id]) {
        const response = await call(id);
        expect(response.status).toBe(200);
        expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
      }
      for (const user of [world.noPerm, world.restricted]) {
        session.user = user;
        for (const id of [doc.file_id, doc.document_id]) {
          const response = await call(id);
          expect(response.status).toBe(403);
          expect((await response.text())).not.toContain('private condition');
        }
      }
      const logo = await db('documents').where({ tenant: world.tenant, file_id: world.logoFileId }).first();
      await db('document_associations').insert({ tenant: world.tenant, document_id: logo.document_id,
        entity_type: 'tenant', entity_id: world.tenant, is_entity_logo: true });
      session.user = null;
      expect((await call(world.logoFileId)).status).toBe(200);
      const draft = { tenant: world.tenant, document_id: logo.document_id };
      await db('comment_attachment_drafts').insert({
        ...draft, entity_type: 'project_task', entity_id: randomUUID(), file_id: world.logoFileId,
        created_by: world.tech.user_id, expires_at: new Date(Date.now() + 86400000),
      });
      try {
        expect((await call(world.logoFileId)).status).toBe(401);
      } finally {
        await db('comment_attachment_drafts').where(draft).del();
      }
      await db('document_associations').where({ tenant: world.tenant, document_id: logo.document_id, entity_type: 'tenant' }).del();
      await db('document_associations').insert({ tenant: world.tenant, document_id: doc.document_id,
        entity_type: 'tenant', entity_id: world.tenant, is_entity_logo: true });
      expect((await call(doc.file_id)).status).toBe(401);
    } finally { session.user = world.tech; }
  });

  it('refuses metadata and binary handlers without asset read despite document and ticket permissions', async () => {
    const roleId = (await db('user_roles').where({ tenant: world.tenant, user_id: world.noPerm.user_id }).first()).role_id;
    const permissions = await db('permissions').where({ tenant: world.tenant, action: 'read' }).whereIn('resource', ['document', 'ticket']);
    await db('role_permissions').insert(permissions.map(p => ({ tenant: world.tenant, role_id: roleId, permission_id: p.permission_id })));
    session.user = world.noPerm;
    try {
      const actions = await import('@alga-psa/documents/actions/documentActions');
      expect(await actions.getDocumentThumbnailUrl(doc.document_id)).toBeNull();
      expect(await actions.getDocumentPreviewUrl(doc.document_id)).toBeNull();
      expect(await actions.getDocument(doc.document_id)).toHaveProperty('permissionError');
      const thumbnail = (await import('../../app/api/documents/[documentId]/thumbnail/route')).GET;
      const preview = (await import('../../app/api/documents/[documentId]/preview/route')).GET;
      const download = (await import('../../app/api/documents/[documentId]/download/route')).GET;
      for (const handler of [thumbnail, preview, download]) {
        const response = await handler(new NextRequest('http://localhost/'), { params: Promise.resolve({ documentId: doc.document_id }) });
        expect(response.status).toBe(404);
      }
      const view = (await import('../../app/api/documents/view/[fileId]/route')).GET;
      for (const id of [doc.file_id, doc.document_id]) {
        const response = await view(new NextRequest('http://localhost/'), { params: Promise.resolve({ fileId: id }) });
        expect(response.status).toBe(403);
      }
    } finally {
      session.user = world.tech;
      await db('role_permissions').where({ tenant: world.tenant, role_id: roleId }).del();
    }
  });

});
