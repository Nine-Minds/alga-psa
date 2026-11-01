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
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
    withTransaction: async (_knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => actual.runWithTenant
      ? actual.runWithTenant(state.tenant, () => callback(state.db))
      : callback(state.db),
  };
});
vi.mock('@alga-psa/projects/lib/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async () => async () => state.projectRecordAllowed,
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildDocumentAssociatedPayload: (x: unknown) => x }));

import { createBlockDocument } from '@alga-psa/documents/actions/documentBlockContentActions';
import { associateDocumentWithClient, associateDocumentWithContract } from '@alga-psa/documents/actions/documentActions';
import { createBlockDocument as createNoteBlockDocument } from '@alga-psa/block-content/actions/blockContentActions';
import { assertEntityAssociationAllowed } from '@alga-psa/documents/lib/entityAssociationPolicy';

describe('block document association authorization (real database)', () => {
  const helpers = TestContext.createHelpers();
  let context: TestContext;
  let documentTypeId: string;
  const grant = (...pairs: string[]) => { state.permissions = new Set(pairs); };
  const countRows = async (table: string) => tenantDb(context.db, context.tenantId).table(table).count('* as count').first().then((x: any) => Number(x.count));
  const assertNoWrites = async () => {
    expect(await countRows('documents')).toBe(0);
    expect(await countRows('document_block_content')).toBe(0);
    expect(await countRows('document_associations')).toBe(0);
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
  });
  afterAll(async () => helpers.afterAll());

  it('denies contract association without billing:update and leaves all tables empty', async () => {
    grant('document:create');
    const result = await createBlockDocument({ block_data: {}, document_name: 'denied', entityType: 'contract', entityId: randomUUID() });
    expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    await assertNoWrites();
  });

  it('denies client association without client:update and leaves all tables empty', async () => {
    grant('document:create');
    const result = await createBlockDocument({ block_data: {}, document_name: 'denied', entityType: 'client', entityId: context.clientId });
    expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    await assertNoWrites();
  });

  it('creates document, content, and association with authenticated ownership', async () => {
    grant('document:create', 'client:update');
    const result = await createBlockDocument({ block_data: { text: 'ok' }, document_name: 'allowed', type_id: documentTypeId, user_id: context.userId, entityType: 'client', entityId: context.clientId });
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
    const result = await createBlockDocument({ block_data: {}, document_name: 'denied', entityType, entityId: randomUUID() });
    expect(result).toMatchObject({ messageKey: 'documents:errors.permissions.associate' });
    await assertNoWrites();
  });

  it('preserves the client and contract standalone permission error keys', async () => {
    grant('document:create');
    expect(await associateDocumentWithClient({ document_id: randomUUID(), entity_id: context.clientId, entity_type: 'client', tenant: context.tenantId } as any))
      .toMatchObject({ messageKey: 'documents:errors.permissions.modifyClientDocuments' });
    expect(await associateDocumentWithContract({ document_id: randomUUID(), entity_id: randomUUID(), entity_type: 'contract', tenant: context.tenantId } as any))
      .toMatchObject({ messageKey: 'documents:errors.permissions.modifyContractDocuments' });
  });

  it('requires document:create on the block-content note entry point even without an association', async () => {
    grant();
    await expect(createNoteBlockDocument({ block_data: {}, document_name: 'no create permission' }))
      .rejects.toThrow('Permission denied: Cannot create documents');
    await assertNoWrites();
  });

  it('resolves task project through phase_id on the real schema and enforces the record decision', async () => {
    const status = await tenantDb(context.db, context.tenantId).table('statuses').where({ status_type: 'project' }).first('status_id');
    if (!status) return; // Seed configuration can omit project statuses.
    const projectId = randomUUID();
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await tenantDb(context.db, context.tenantId).table('projects').insert({ tenant: context.tenantId, project_id: projectId, client_id: context.clientId, project_name: 'Authz', status: status.status_id, wbs_code: `AUTH-${projectId}`, project_number: `AUTH-${projectId}` });
    await tenantDb(context.db, context.tenantId).table('project_phases').insert({ tenant: context.tenantId, phase_id: phaseId, project_id: projectId, phase_name: 'Phase', status: 'open', order_number: 1, wbs_code: `AUTH-${phaseId}` });
    await tenantDb(context.db, context.tenantId).table('project_tasks').insert({ tenant: context.tenantId, task_id: taskId, phase_id: phaseId, task_name: 'Task', wbs_code: `AUTH-${taskId}` });
    grant('project:update');
    await expect(assertEntityAssociationAllowed(context.db, context.tenantId, context.user, 'project_task', taskId)).resolves.toBeUndefined();
    state.projectRecordAllowed = false;
    await expect(assertEntityAssociationAllowed(context.db, context.tenantId, context.user, 'project_task', taskId))
      .rejects.toMatchObject({ permissionError: 'Permission denied: Cannot associate documents' });
  });
});
