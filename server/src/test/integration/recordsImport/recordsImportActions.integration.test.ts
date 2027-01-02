/**
 * The server actions behind the import dialogs, on a real database with real roles: who may start an import, who may
 * see it, and how a dialog stops, dismisses and finds it again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { CLIENT_IMPORT_FIELDS } from '@alga-psa/clients/lib/recordsImport/fields';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  captureJobs, capturedJobs, deliver, latestJob, storeImportFile, useDirectDatabaseEndpoint,
} from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, user: null as any, onEvent: null as null | (() => void) }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.user?.tenant })) };
});
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.user.tenant }, ...args),
}));
// The translations have their own checks; here it matters that the key reaches the translator.
const getServerTranslation = vi.hoisted(() => vi.fn(async (_locale: unknown, namespace: string) => ({
  t: (key: string, { defaultValue }: { defaultValue: string }) => `${namespace}:${key}|${defaultValue}`,
})));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/serverOnly')>()),
  getServerTranslation,
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async () => { ref.onEvent?.(); }),
}));

import {
  cancelRecordsImportAction,
  dismissRecordsImportAction,
  getLatestRecordsImportAction,
  getRecordsImportResultsAction,
  getRecordsImportStatusAction,
  startRecordsImport,
} from '@/lib/recordsImport/recordsImportActions';

const NOT_FOUND = { actionError: expect.any(String), messageKey: 'common:recordsImport.errors.not_found' };
const DENIED = { permissionError: expect.any(String), messageKey: 'common:recordsImport.errors.permission' };
const ALL = { page: 1, pageSize: 100, onlyProblems: false };

describe('records import actions', () => {
  let db: Knex;
  let tenant: string;
  let owner: any;
  let colleague: any;
  let creator: any;
  let reader: any;
  let stranger: any;
  const create = { resource: 'client', action: 'create' };
  const read = { resource: 'client', action: 'read' };
  const update = { resource: 'client', action: 'update' };

  const person = async (inTenant: string, permissions: Array<{ resource: string; action: string }>) => {
    const user_id = await createUser(db, inTenant);
    await grantUserPermissions(db, inTenant, user_id, permissions);
    return { user_id, tenant: inTenant, user_type: 'internal', roles: [] };
  };
  const upload = (names: string[], metadata?: object) => storeImportFile(ref.user.tenant, ref.user.user_id,
    serializeRecordsImportFile(CLIENT_IMPORT_FIELDS, names.map((client_name) => ({ client_name }))), metadata);
  const start = async (names: string[], existing: 'skip' | 'update' = 'skip', recordType = 'clients') =>
    startRecordsImport({ recordType, fileId: await upload(names), fileName: 'clients.csv', existing });
  const started = async (names: string[], existing?: 'skip' | 'update') => {
    const answer = await start(names, existing);
    if (!('migrationJobId' in answer)) throw new Error(JSON.stringify(answer));
    return answer.migrationJobId;
  };
  const finish = async (id: string) => {
    await deliver(latestJob(id, 'migration_prepare'));
    await deliver(latestJob(id));
  };
  const as = async <T>(user: any, work: () => Promise<T>): Promise<T> => {
    const before = ref.user;
    ref.user = user;
    try { return await work(); } finally { ref.user = before; }
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'Import actions');
    owner = await person(tenant, [create, read, update]);
    colleague = await person(tenant, [create, read, update]);
    creator = await person(tenant, [create, read]);
    // Holds the permission of the Migrations screen, which must not matter here.
    reader = await person(tenant, [read, { resource: 'import_export', action: 'manage' }]);
    stranger = await person(await createTenant(db, 'Import actions, other'), [create, read, update]);
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(async () => {
    captureJobs();
    ref.user = owner;
    ref.onEvent = null;
    await db('migration_identity_mappings').delete();
    await db('migration_jobs').delete();
  });

  it('returns at once, with nothing imported yet', async () => {
    const id = await started(['Returned at once']);
    expect(capturedJobs.map((job) => job.name)).toEqual(['migration_prepare']);
    expect(await getRecordsImportStatusAction(id)).toMatchObject({ state: 'preparing', total: null, fileName: 'clients.csv', existing: 'skip' });
    expect(await db('clients').where({ tenant, client_name: 'Returned at once' })).toEqual([]);
  });

  it('refuses to start without create, and updating existing records without update', async () => {
    expect(await as(reader, () => start(['No']))).toMatchObject(DENIED);
    expect(await as(creator, () => start(['No'], 'update'))).toMatchObject(DENIED);
    expect(await start(['No'], 'skip', 'nothing')).toMatchObject(DENIED);
    expect(await as({ ...owner, user_type: 'client' }, () => start(['No']))).toMatchObject(DENIED);
    expect(await db('migration_jobs')).toEqual([]);
    expect(await as(creator, () => start(['Yes']))).toHaveProperty('migrationJobId');
  });

  it('reads only a file uploaded for it, by the same user', async () => {
    const from = (fileId: string) => startRecordsImport({ recordType: 'clients', fileId, fileName: 'x.csv', existing: 'skip' });
    expect(await from(await upload(['x'], {}))).toMatchObject(NOT_FOUND);
    expect(await from(await as(colleague, () => upload(['x'])))).toMatchObject(NOT_FOUND);
  });

  it('answers another user and another tenant as if the import did not exist', async () => {
    const id = await started(['Private']);
    await finish(id);
    for (const other of [colleague, stranger]) {
      await as(other, async () => {
        expect(await getRecordsImportStatusAction(id)).toMatchObject(NOT_FOUND);
        expect(await getRecordsImportResultsAction(id, ALL)).toMatchObject(NOT_FOUND);
        expect(await cancelRecordsImportAction(id)).toMatchObject(NOT_FOUND);
        expect(await dismissRecordsImportAction(id)).toMatchObject(NOT_FOUND);
        expect(await getLatestRecordsImportAction('clients')).toBeNull();
      });
    }
    expect(await getRecordsImportStatusAction('not-an-id')).toMatchObject(NOT_FOUND);
    expect(await getRecordsImportStatusAction(id)).toMatchObject({ state: 'completed', dismissed: false });
  });

  it('stops answering its owner when the permission is taken away', async () => {
    const temporary = await person(tenant, []);
    const role = await grantUserPermissions(db, tenant, temporary.user_id, [create, read]);
    await as(temporary, async () => {
      const id = await started(['Temporary']);
      await finish(id);
      expect(await getRecordsImportResultsAction(id, ALL)).toMatchObject({ total: 1 });
      await revokeTestRole(db, tenant, role);
      expect(await getRecordsImportStatusAction(id)).toMatchObject(DENIED);
      expect(await getRecordsImportResultsAction(id, ALL)).toMatchObject(DENIED);
      expect(await getLatestRecordsImportAction('clients')).toBeNull();
    });
  });

  it('lists the rows with their messages in the reader\'s language, all or only the problems', async () => {
    const id = await started(['Listed', 'LISTED', '']);
    expect(await getRecordsImportResultsAction(id, ALL)).toEqual({ rows: [], total: 0 });
    await finish(id);
    getServerTranslation.mockClear();
    const all = await getRecordsImportResultsAction(id, ALL) as { rows: any[]; total: number };
    expect(all.total).toBe(3);
    expect(all.rows.map(({ rowNumber, outcome, name, values }) => ({ rowNumber, outcome, name, values }))).toEqual([
      { rowNumber: 1, outcome: 'created', name: 'Listed', values: null },
      { rowNumber: 2, outcome: 'skipped', name: null, values: { client_name: 'LISTED' } },
      { rowNumber: 3, outcome: 'failed', name: null, values: { client_name: '' } },
    ]);
    expect(all.rows[2].message).toBe('msp/clients:clientsImportDialog.rows.nameRequired|Client name is required');
    // Once for the page, however many rows it has.
    expect(getServerTranslation.mock.calls).toEqual([[undefined, 'msp/clients']]);
    const problems = await getRecordsImportResultsAction(id, { page: 2, pageSize: 1, onlyProblems: true }) as { rows: any[]; total: number };
    expect(problems.total).toBe(2);
    expect(problems.rows.map((row) => row.rowNumber)).toEqual([3]);
  });

  it('cancels an import nobody works on at once, and a running one after its batch', async () => {
    const idle = await started(['Never imported']);
    expect(await cancelRecordsImportAction(idle)).toMatchObject({ state: 'cancelled' });
    await deliver(latestJob(idle, 'migration_prepare'));
    expect(await db('clients').where({ tenant, client_name: 'Never imported' })).toEqual([]);

    const running = await started(Array.from({ length: 60 }, (_, index) => `Cancelled ${index}`));
    await deliver(latestJob(running, 'migration_prepare'));
    let cancelled: Promise<unknown> | undefined;
    ref.onEvent = () => { cancelled ??= cancelRecordsImportAction(running); };
    await deliver(latestJob(running));
    expect(await cancelled).toMatchObject({ state: 'running', cancelRequested: true });
    const status = await getRecordsImportStatusAction(running) as any;
    expect(status).toMatchObject({ state: 'cancelled', total: 60 });
    expect(status.notProcessed).toBeGreaterThan(0);
    expect(status.created + status.notProcessed).toBe(60);
  });

  it('finds the newest import again, until and after it is dismissed, and allows one at a time', async () => {
    expect(await getLatestRecordsImportAction('clients')).toBeNull();
    const id = await started(['Found again']);
    expect(await start(['Second'])).toMatchObject({ messageKey: 'common:recordsImport.errors.already_running' });
    expect(await getLatestRecordsImportAction('clients')).toMatchObject({ migrationJobId: id, state: 'preparing' });
    expect(await getLatestRecordsImportAction('contacts')).toBeNull();

    await dismissRecordsImportAction(id); // only an ended import can be dismissed
    expect(await getLatestRecordsImportAction('clients')).toMatchObject({ dismissed: false });
    await finish(id);
    expect(await getLatestRecordsImportAction('clients')).toMatchObject({ state: 'completed', created: 1, dismissed: false });
    await dismissRecordsImportAction(id);
    expect(await getLatestRecordsImportAction('clients')).toMatchObject({ migrationJobId: id, dismissed: true });
  });
});
