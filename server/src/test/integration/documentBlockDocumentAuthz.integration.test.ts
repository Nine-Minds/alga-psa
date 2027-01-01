import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { TestContext } from 'server/test-utils/testContext';
import { createClient, createTenant } from 'server/test-utils/testDataFactory';

const state = vi.hoisted(() => ({
  db: null as any, tenant: '', user: null as any,
  permissions: new Set<string>(), projectRecordAllowed: true,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: any) => (...args: any[]) => action(state.user, { tenant: state.tenant }, ...args),
    hasPermission: async (_user: unknown, resource: string, action: string) => state.permissions.has(`${resource}:${action}`),
  };
});
// LEVERAGE: pattern test-rbac-forwarding — auth and authorization fixtures must share one permission policy.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: async (...args: Parameters<typeof import('@alga-psa/authorization/rbac').hasPermission>) => {
    const { hasPermission } = await import('@alga-psa/auth');
    return hasPermission(args[0] as import('@alga-psa/types').IUser, args[1], args[2], args[3]);
  },
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
    getConnection: async () => state.db,
    withTransaction: async (_knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => actual.runWithTenant
      ? actual.runWithTenant(state.tenant, () => callback(state.db))
      : callback(state.db),
  };
});
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async () => async () => state.projectRecordAllowed,
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildDocumentAssociatedPayload: (x: unknown) => x }));

import { createBlockDocument } from '@alga-psa/documents/actions/documentBlockContentActions';
import { associateDocumentWithClient, associateDocumentWithContract } from '@alga-psa/documents/actions/documentActions';
import { createBlockDocument as createNoteBlockDocument } from '@alga-psa/block-content/actions/blockContentActions';
import { assertEntityAssociationAllowed } from '@alga-psa/documents/lib/entityAssociationPolicy';
import { getClientDocuments } from '@alga-psa/client-portal/actions';
import { isDocumentAssociationCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';

describe('block document association authorization (real database)', () => {
  const helpers = TestContext.createHelpers();
  let context: TestContext;
  let documentTypeId: string;
  let projectStatusId: string;
  const grant = (...pairs: string[]) => { state.permissions = new Set(pairs); };
  const countRows = async (table: string) => tenantDb(context.db, context.tenantId).table(table).count('* as count').first().then((x: any) => Number(x.count));
  const assertNoWrites = async () => {
    expect(await countRows('documents')).toBe(0);
    expect(await countRows('document_block_content')).toBe(0);
    expect(await countRows('document_associations')).toBe(0);
  };
  const seedProjectTask = async () => {
    const projectId = randomUUID();
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await tenantDb(context.db, context.tenantId).table('projects').insert({ tenant: context.tenantId, project_id: projectId, client_id: context.clientId, project_name: 'Authz', status: projectStatusId, wbs_code: `AUTH-${projectId}`, project_number: `AUTH-${projectId}` });
    await tenantDb(context.db, context.tenantId).table('project_phases').insert({ tenant: context.tenantId, phase_id: phaseId, project_id: projectId, phase_name: 'Phase', status: 'open', order_number: 1, wbs_code: `AUTH-${phaseId}` });
    await tenantDb(context.db, context.tenantId).table('project_tasks').insert({ tenant: context.tenantId, task_id: taskId, phase_id: phaseId, task_name: 'Task', wbs_code: `AUTH-${taskId}` });
    return taskId;
  };
  const seedTarget = async (entityType: 'contract' | 'contact' | 'asset' | 'project_task' | 'ticket' | 'opportunity') => {
    const db = tenantDb(context.db, context.tenantId);
    const id = randomUUID();
    if (entityType === 'contract') {
      await db.table('contracts').insert({ tenant: context.tenantId, contract_id: id, contract_name: `Authz ${id}` });
      return id;
    }
    if (entityType === 'project_task') return seedProjectTask();
    if (entityType === 'contact') {
      const columns = await db.table('contacts').columnInfo();
      await db.table('contacts').insert({ tenant: context.tenantId, contact_name_id: id, full_name: `Authz ${id}`, ...(columns.company_id ? { company_id: context.clientId } : { client_id: context.clientId }) });
      return id;
    }
    if (entityType === 'ticket') {
      const columns = await db.table('tickets').columnInfo();
      await db.table('tickets').insert({ tenant: context.tenantId, ticket_id: id, ticket_number: `AUTH-${id}`, title: 'Authz ticket', ...(columns.company_id ? { company_id: context.clientId } : { client_id: context.clientId }) });
      return id;
    }
    if (entityType === 'opportunity') {
      await db.table('opportunities').insert({ tenant: context.tenantId, opportunity_id: id, opportunity_number: `AUTH-${id}`, client_id: context.clientId, title: 'Authz opportunity', opportunity_type: 'new_logo', owner_id: context.userId, currency_code: 'USD', last_activity_at: new Date(), created_by: context.userId });
      return id;
    }
    await db.table('assets').insert({ tenant: context.tenantId, asset_id: id, client_id: context.clientId, asset_type: 'unknown', asset_tag: `AUTH-${id}`, name: 'Authz asset', status: 'active' });
    return id;
  };

  beforeAll(async () => {
    context = await helpers.beforeAll({ runSeeds: true, cleanupTables: ['document_associations', 'document_block_content', 'documents'] });
  }, 180000);
  beforeEach(async () => {
    context = await helpers.beforeEach();
    state.db = context.db;
    state.tenant = context.tenantId;
    state.user = context.user;
    state.projectRecordAllowed = true;
    state.permissions = new Set();
    documentTypeId = randomUUID();
    await tenantDb(context.db, context.tenantId).table('document_types').insert({ tenant: context.tenantId, type_id: documentTypeId, type_name: `Authz ${documentTypeId}` });
    const statuses = tenantDb(context.db, context.tenantId).table('statuses');
    let status = await statuses.where({ status_type: 'project' }).first('status_id');
    if (!status) {
      status = { status_id: randomUUID() };
      await statuses.insert({ tenant: context.tenantId, status_id: status.status_id, status_name: 'Authz project', status_type: 'project', order_number: 999, created_by: context.userId });
    }
    projectStatusId = status.status_id;
  });
  afterAll(async () => helpers.afterAll());

  it('denies contract association without billing:update and leaves all tables empty', async () => {
    grant('document:create');
    const contractId = await seedTarget('contract');
    const result = await createBlockDocument({ block_data: {}, document_name: 'denied', type_id: documentTypeId, entityType: 'contract', entityId: contractId });
    expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    await assertNoWrites();
  });

  it('creates a contract association when billing:update is granted', async () => {
    grant('document:create', 'billing:update');
    const contractId = await seedTarget('contract');
    const result = await createBlockDocument({ block_data: { text: 'contract' }, document_name: 'allowed contract', type_id: documentTypeId, entityType: 'contract', entityId: contractId });
    expect(result).toHaveProperty('document_id');
    expect(await countRows('documents')).toBe(1);
    expect(await countRows('document_block_content')).toBe(1);
    expect(await countRows('document_associations')).toBe(1);
  });

  it('denies client association without client:update and leaves all tables empty', async () => {
    grant('document:create');
    const result = await createBlockDocument({ block_data: {}, document_name: 'denied', type_id: documentTypeId, entityType: 'client', entityId: context.clientId });
    expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    await assertNoWrites();
  });

  it('creates document, content, and association with authenticated ownership', async () => {
    grant('document:create', 'client:update');
    const result = await createBlockDocument({ block_data: { text: 'ok' }, document_name: 'allowed', type_id: documentTypeId, entityType: 'client', entityId: context.clientId });
    expect(result).toHaveProperty('document_id');
    const document = await tenantDb(context.db, context.tenantId).table('documents').where({ document_id: (result as any).document_id }).first();
    expect(document.user_id).toBe(context.userId);
    expect(document.created_by).toBe(context.userId);
    expect(await countRows('document_block_content')).toBe(1);
    expect(await countRows('document_associations')).toBe(1);
  });

  it('denies forged ownership before any writes', async () => {
    grant('document:create');
    const result = await createBlockDocument({ block_data: {}, document_name: 'forged', user_id: randomUUID() });
    expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.create' });
    await assertNoWrites();
  });

  it('denies a client id belonging to another tenant before any writes', async () => {
    const foreignTenant = await createTenant(context.db, `Foreign ${randomUUID()}`);
    const foreignClient = await createClient(context.db, foreignTenant, 'Foreign client');
    grant('document:create', 'client:update');
    const result = await createBlockDocument({ block_data: {}, document_name: 'cross tenant', entityType: 'client', entityId: foreignClient });
    expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    await assertNoWrites();
  });

  it.each([
    ['contact', 'contact:update'], ['asset', 'asset:update'], ['project_task', 'project:update'],
    ['ticket', 'ticket:update'], ['opportunity', 'opportunity:update'],
  ] as const)('denies %s without its entity permission and leaves no rows', async (entityType) => {
    grant('document:create');
    const entityId = await seedTarget(entityType);
    const result = await createBlockDocument({ block_data: {}, document_name: 'denied', type_id: documentTypeId, entityType, entityId });
    if (entityType === 'asset') {
      expect(result).toMatchObject({ permissionError: 'Permission denied: Cannot update assets' });
    } else {
      expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    }
    await assertNoWrites();
  });

  it.each([
    ['contact', 'contact:update'], ['asset', 'asset:update'], ['project_task', 'project:update'],
    ['ticket', 'ticket:update'], ['opportunity', 'opportunity:update'],
  ] as const)('creates an association to %s when its entity permission is granted', async (entityType, permission) => {
    // The shared target check asks for the catalog's own resource names for tasks and opportunities.
    grant('document:create', permission,
      ...(entityType === 'project_task' ? ['project_task:update'] : []),
      ...(entityType === 'opportunity' ? ['opportunities:update'] : []));
    const entityId = await seedTarget(entityType);
    const result = await createBlockDocument({ block_data: { text: 'authorized' }, document_name: `allowed ${entityType}`, type_id: documentTypeId, entityType, entityId });
    expect(result).toHaveProperty('document_id');
    expect(await countRows('documents')).toBe(1);
    expect(await countRows('document_block_content')).toBe(1);
    expect(await countRows('document_associations')).toBe(1);
  });

  it('preserves the client and contract standalone permission error keys', async () => {
    const contractId = await seedTarget('contract');
    grant('document:create');
    expect(await associateDocumentWithClient({ document_id: randomUUID(), entity_id: context.clientId, entity_type: 'client', tenant: context.tenantId } as any))
      .toMatchObject({ messageKey: 'documents:errors.permissions.modifyClientDocuments' });
    expect(await associateDocumentWithContract({ document_id: randomUUID(), entity_id: contractId, entity_type: 'contract', tenant: context.tenantId } as any))
      .toMatchObject({ messageKey: 'documents:errors.permissions.modifyContractDocuments' });
  });

  it('preserves document:create denials on both standalone association actions', async () => {
    grant('client:update', 'billing:update');
    const contractId = await seedTarget('contract');
    expect(await associateDocumentWithClient({ document_id: randomUUID(), entity_id: context.clientId, entity_type: 'client', tenant: context.tenantId } as any))
      .toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    expect(await associateDocumentWithContract({ document_id: randomUUID(), entity_id: contractId, entity_type: 'contract', tenant: context.tenantId } as any))
      .toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
  });

  it('allows both standalone association actions when all required permissions are granted', async () => {
    grant('document:create', 'client:update', 'billing:update');
    const contractId = await seedTarget('contract');
    const created = await createBlockDocument({ block_data: {}, document_name: 'standalone source', type_id: documentTypeId });
    const docId = (created as any).document_id;
    expect(await associateDocumentWithClient({ document_id: docId, entity_id: context.clientId, entity_type: 'client', tenant: context.tenantId } as any))
      .toHaveProperty('association_id');
    expect(await associateDocumentWithContract({ document_id: docId, entity_id: contractId, entity_type: 'contract', tenant: context.tenantId } as any))
      .toHaveProperty('association_id');
    expect(await countRows('document_associations')).toBe(2);
  });

  it('requires document:create on the block-content note entry point even without an association', async () => {
    grant();
    await expect(createNoteBlockDocument({ block_data: {}, document_name: 'no create permission' }))
      .resolves.toMatchObject({ permissionError: 'Permission denied: Cannot create documents' });
    await assertNoWrites();
  });

  it('resolves task project through phase_id on the real schema and enforces the record decision', async () => {
    const taskId = await seedProjectTask();
    grant('project:update', 'project_task:update');
    await expect(assertEntityAssociationAllowed(context.db, context.tenantId, context.user, 'project_task', taskId)).resolves.toBeUndefined();
    state.projectRecordAllowed = false;
    await expect(assertEntityAssociationAllowed(context.db, context.tenantId, context.user, 'project_task', taskId))
      .rejects.toMatchObject({ permissionError: 'Permission denied: Cannot associate documents' });
  });

  describe('client ownership of the association target', () => {
    const PORTAL_GRANTS = [
      'document:read', 'document:create', 'client:read', 'client:update', 'contact:read', 'contact:update',
      'billing:read', 'billing:update',
    ];
    type Side = { clientId: string; contactId: string; contractId: string; user: any };
    let own: Side;
    let other: Side;

    const table = (name: string) => tenantDb(context.db, context.tenantId).table(name);
    const seedSide = async (clientId: string, label: string): Promise<Side> => {
      const contactId = randomUUID();
      const userId = randomUUID();
      const contractId = randomUUID();
      await table('contacts').insert({ tenant: context.tenantId, contact_name_id: contactId, client_id: clientId, full_name: `${label} ${contactId}`, is_inactive: false });
      await table('users').insert({
        tenant: context.tenantId, user_id: userId, username: `portal-${userId}`, email: `${userId}@example.test`,
        hashed_password: 'unused', user_type: 'client', contact_id: contactId, is_inactive: false,
      });
      await table('contracts').insert({ tenant: context.tenantId, contract_id: contractId, contract_name: `${label} contract`, owner_client_id: clientId });
      await table('client_contracts').insert({ tenant: context.tenantId, client_contract_id: randomUUID(), client_id: clientId, contract_id: contractId, start_date: new Date('2026-01-01'), is_active: true });
      const user = await table('users').where({ user_id: userId }).first();
      // The session user a portal request carries: already scoped to its client.
      return { clientId, contactId, contractId, user: { ...user, clientId, contact_id: contactId, roles: [] } };
    };
    /** A client-visible document the portal user uploaded and can already read through `entityType`. */
    const seedVisibleDocument = async (side: Side, entityType: 'client' | 'contract' = 'client') => {
      const documentId = randomUUID();
      await table('documents').insert({
        tenant: context.tenantId, document_id: documentId, document_name: `portal ${documentId}`,
        created_by: side.user.user_id, user_id: side.user.user_id, is_client_visible: true,
        entered_at: new Date(), updated_at: new Date(),
      });
      await table('document_associations').insert({
        tenant: context.tenantId, association_id: randomUUID(), document_id: documentId,
        entity_type: entityType, entity_id: entityType === 'client' ? side.clientId : side.contractId,
      });
      return documentId;
    };
    const associations = () => table('document_associations').select('document_id', 'entity_type', 'entity_id').orderBy(['document_id', 'entity_type', 'entity_id']);
    const actAs = (user: any, ...pairs: string[]) => { state.user = user; grant(...pairs); };
    const portalDocumentIds = async (side: Side) => {
      actAs(side.user, 'document:read');
      const result = await getClientDocuments(1, 50, {});
      return (result as { documents: Array<{ document_id: string }> }).documents.map((document) => document.document_id);
    };
    const association = (documentId: string, entityType: string, entityId: string) =>
      ({ document_id: documentId, entity_id: entityId, entity_type: entityType, tenant: context.tenantId }) as any;
    const targetId = (side: Side, entityType: 'client' | 'contact' | 'contract') =>
      entityType === 'client' ? side.clientId : entityType === 'contact' ? side.contactId : side.contractId;

    beforeEach(async () => {
      own = await seedSide(context.clientId, 'Client A');
      other = await seedSide(await createClient(context.db, context.tenantId, `Client B ${randomUUID()}`), 'Client B');
    });

    it('refuses a client user sharing their own document with another client', async () => {
      const documentId = await seedVisibleDocument(own);
      const before = await associations();

      actAs(own.user, ...PORTAL_GRANTS);
      const result = await associateDocumentWithClient(association(documentId, 'client', other.clientId));

      expect(await associations()).toEqual(before);
      expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
      expect(await portalDocumentIds(other)).not.toContain(documentId);
      // Positive control for the portal query itself: the owner does see the document.
      expect(await portalDocumentIds(own)).toContain(documentId);
    });

    it("refuses a client user attaching their own document to another client's contract", async () => {
      const documentId = await seedVisibleDocument(own);
      const before = await associations();

      actAs(own.user, ...PORTAL_GRANTS);
      const result = await associateDocumentWithContract(association(documentId, 'contract', other.contractId));

      expect(await associations()).toEqual(before);
      expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
      expect(await portalDocumentIds(other)).not.toContain(documentId);
    });

    it('lets a client user associate their own document with their own client and contract', async () => {
      const fromContract = await seedVisibleDocument(own, 'contract');
      const fromClient = await seedVisibleDocument(own);

      actAs(own.user, ...PORTAL_GRANTS);
      expect(await associateDocumentWithClient(association(fromContract, 'client', own.clientId))).toHaveProperty('association_id');
      expect(await associateDocumentWithContract(association(fromClient, 'contract', own.contractId))).toHaveProperty('association_id');
    });

    it.each(['client', 'contact', 'contract'] as const)("refuses a client user creating a block document on another client's %s", async (entityType) => {
      const before = await associations();
      actAs(own.user, ...PORTAL_GRANTS);

      const result = await createBlockDocument({ block_data: {}, document_name: 'injected', type_id: documentTypeId, entityType, entityId: targetId(other, entityType) });

      expect(await associations()).toEqual(before);
      expect(await countRows('documents')).toBe(0);
      expect(await countRows('document_block_content')).toBe(0);
      expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    });

    it.each(['client', 'contact', 'contract'] as const)('lets a client user create a block document on their own %s', async (entityType) => {
      actAs(own.user, ...PORTAL_GRANTS);

      const result = await createBlockDocument({ block_data: {}, document_name: 'own', type_id: documentTypeId, entityType, entityId: targetId(own, entityType) });

      expect(result).toHaveProperty('document_id');
      expect(await countRows('documents')).toBe(1);
      expect(await countRows('document_associations')).toBe(1);
    });

    it('resolves the scope of a portal user loaded without a clientId', async () => {
      const { clientId: _clientId, contact_id: _contactId, ...loaded } = own.user;
      const databaseUser = { ...loaded, contact_id: own.contactId };
      actAs(databaseUser, ...PORTAL_GRANTS);

      await expect(createBlockDocument({ block_data: {}, document_name: 'injected', type_id: documentTypeId, entityType: 'client', entityId: other.clientId }))
        .resolves.toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
      expect(await countRows('documents')).toBe(0);
      await expect(createBlockDocument({ block_data: {}, document_name: 'own', type_id: documentTypeId, entityType: 'client', entityId: own.clientId }))
        .resolves.toHaveProperty('document_id');
    });

    // The task-description image flows call this helper directly, with these two target kinds.
    it.each(['project_task', 'ticket'] as const)("limits a portal user's %s image association to their own client", async (entityType) => {
      const targets = [{ entityType, entityId: await seedTarget(entityType) }];
      const allowedFor = (user: any) => isDocumentAssociationCreateAllowed(context.db, { tenant: context.tenantId, user, targets });
      const { clientId: _clientId, ...loaded } = own.user;

      expect(await allowedFor(own.user)).toBe(true);
      expect(await allowedFor(loaded)).toBe(true);
      expect(await allowedFor(other.user)).toBe(false);
    });

    it.each(['client', 'contact', 'contract'] as const)('lets an internal user create a block document on any in-scope %s', async (entityType) => {
      grant('document:create', 'client:update', 'contact:update', 'billing:update');

      const result = await createBlockDocument({ block_data: {}, document_name: 'msp', type_id: documentTypeId, entityType, entityId: targetId(other, entityType) });

      expect(result).toHaveProperty('document_id');
      expect(await countRows('document_associations')).toBe(1);
    });

    it('lets an internal user associate a document with any client and contract', async () => {
      const documentId = await seedVisibleDocument(own);
      grant('document:read', 'document:create', 'client:update', 'billing:update');

      expect(await associateDocumentWithClient(association(documentId, 'client', other.clientId))).toHaveProperty('association_id');
      expect(await associateDocumentWithContract(association(documentId, 'contract', other.contractId))).toHaveProperty('association_id');
    });

    it.each(['client', 'contact'] as const)('still lets an internal user write a %s note through the block-content action', async (entityType) => {
      grant('document:create', `${entityType}:read`, `${entityType}:update`);

      const result = await createNoteBlockDocument({ block_data: {}, document_name: 'note', type_id: documentTypeId, entityType, entityId: targetId(other, entityType) });

      expect(result).toHaveProperty('document_id');
      expect(await countRows('document_associations')).toBe(1);
    });

    it('refuses an MSP user narrowed by a bundle when the client is out of scope', async () => {
      const documentId = await seedVisibleDocument(own);
      const bundleId = randomUUID();
      const revisionId = randomUUID();
      await table('authorization_bundles').insert({ tenant: context.tenantId, bundle_id: bundleId, bundle_key: `limited-${bundleId}`, name: 'Limited clients', is_system: false, status: 'active' });
      await table('authorization_bundle_revisions').insert({ tenant: context.tenantId, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
      await table('authorization_bundles').where({ bundle_id: bundleId }).update({ published_revision_id: revisionId });
      await table('authorization_bundle_rules').insert({
        tenant: context.tenantId, bundle_id: bundleId, revision_id: revisionId, resource_type: 'client', action: 'read',
        template_key: 'selected_clients', effect: 'narrow', config: JSON.stringify({ selectedClientIds: [own.clientId] }), position: 0,
      });
      await table('authorization_bundle_assignments').insert({ tenant: context.tenantId, bundle_id: bundleId, target_type: 'user', target_id: context.userId, status: 'active' });
      const before = await associations();
      grant('document:read', 'document:create', 'client:update');

      const refused = await associateDocumentWithClient(association(documentId, 'client', other.clientId));
      expect(await associations()).toEqual(before);
      expect(refused).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });

      const inScope = await createBlockDocument({ block_data: {}, document_name: 'in scope', type_id: documentTypeId, entityType: 'client', entityId: own.clientId });
      expect(inScope).toHaveProperty('document_id');
    });
  });
});
