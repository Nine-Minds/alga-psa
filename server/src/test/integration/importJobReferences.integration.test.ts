import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

// Runs on PostgreSQL and Citus. On Citus import_jobs is local while jobs and
// document_associations are distributed, so neither key fires on a delete.
const state = vi.hoisted(() => ({ db: null as any, tenant: '', user: null as any }));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
  requireTenantId: async () => state.tenant,
}));
vi.mock('@alga-psa/auth', async (original) => ({
  ...await original<any>(),
  withAuth: (fn: any) => (...args: any[]) => fn(state.user, { tenant: state.tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/authorization/rbac', async (original) => ({
  ...await original<any>(),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

let db: Knex;
let clientId: string;
let sourceId: string;
const table = (name: string) => tenantDb(db, state.tenant).table(name);

beforeAll(async () => {
  db = state.db = await createTestDbConnection({ runSeeds: false });
  state.tenant = await createTenant(db, 'Import references');
  const userId = await createUser(db, state.tenant);
  state.user = { ...await table('users').where({ user_id: userId }).first(), roles: [] };
  clientId = await createClient(db, state.tenant, 'Import client');
  sourceId = randomUUID();
  await table('import_sources').insert({
    tenant: state.tenant, import_source_id: sourceId, name: 'CSV', source_type: 'csv',
  });
}, 600_000);

afterAll(async () => { await db?.destroy(); });

beforeEach(async () => {
  for (const name of ['import_jobs', 'job_details', 'jobs', 'document_associations', 'documents']) {
    await table(name).del();
  }
});

async function addJob(status: string) {
  const job_id = randomUUID();
  await table('jobs').insert({ tenant: state.tenant, job_id, type: 'asset_import', status });
  await table('job_details').insert({
    tenant: state.tenant, job_id, step_name: 'Import', status, processed_at: new Date(),
  });
  return job_id;
}

// An import stores its CSV as a client document and keeps both ids.
async function addImport(job_id: string | null = null) {
  const document_id = randomUUID();
  const association_id = randomUUID();
  const import_job_id = randomUUID();
  const owner = { tenant: state.tenant, created_by: state.user.user_id };
  await table('documents').insert({ ...owner, document_id, user_id: owner.created_by, document_name: 'assets.csv' });
  await table('document_associations').insert({
    tenant: state.tenant, association_id, document_id, entity_id: clientId, entity_type: 'client',
  });
  await table('import_jobs').insert({
    ...owner, import_job_id, import_source_id: sourceId, job_id,
    source_document_id: document_id, source_document_association_id: association_id,
  });
  return { document_id, association_id, import_job_id };
}

const readImport = (import_job_id: string) => table('import_jobs').where({ import_job_id })
  .first('job_id', 'source_document_id', 'source_document_association_id');

it('detaches an import source document and clears only its link', async () => {
  const { removeDocumentAssociations } = await import('@alga-psa/documents/actions');
  const removed = await addImport();
  const kept = await addImport();

  expect(await removeDocumentAssociations(clientId, 'client', [removed.document_id])).toEqual({ success: true });

  expect(await table('document_associations').pluck('association_id')).toEqual([kept.association_id]);
  expect(await readImport(removed.import_job_id)).toEqual({
    job_id: null, source_document_id: removed.document_id, source_document_association_id: null,
  });
  expect(await readImport(kept.import_job_id)).toEqual({
    job_id: null, source_document_id: kept.document_id, source_document_association_id: kept.association_id,
  });
});

it('deletes an import source document and clears both references', async () => {
  const { deleteDocument } = await import('@alga-psa/documents/actions');
  const { document_id, import_job_id } = await addImport();

  expect(await deleteDocument(document_id, state.user.user_id)).toMatchObject({ success: true, deleted: true });

  expect(await table('documents')).toEqual([]);
  expect(await table('document_associations')).toEqual([]);
  expect(await readImport(import_job_id)).toEqual({
    job_id: null, source_document_id: null, source_document_association_id: null,
  });
});

it('clears job history around jobs linked to an import', async () => {
  const { clearJobHistoryAction } = await import('@alga-psa/jobs/actions');
  const linked = await addJob('completed');
  const { import_job_id } = await addImport(linked);
  await addJob('completed');
  const running = await addJob('processing');

  expect(await clearJobHistoryAction({ scope: 'finished' })).toEqual({ deletedJobs: 1 });
  expect((await table('jobs').pluck('job_id')).sort()).toEqual([linked, running].sort());
  expect((await table('job_details').pluck('job_id')).sort()).toEqual([linked, running].sort());

  expect(await clearJobHistoryAction({ scope: 'all' })).toEqual({ deletedJobs: 1 });
  expect(await table('jobs').pluck('job_id')).toEqual([linked]);
  expect(await table('job_details').pluck('job_id')).toEqual([linked]);
  expect(await readImport(import_job_id)).toMatchObject({ job_id: linked });
});
