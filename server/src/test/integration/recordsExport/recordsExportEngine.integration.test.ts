/**
 * The records-export engine on a real database, with a kind of record no production file mentions: what may start,
 * what ends an export, and what is left of it.
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import {
  captureExports, deliverExport, readExport, runExport, startExport, temporaryStorage,
} from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', provider: null as any }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: async () => ref.knex,
  createTenantKnex: async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant }),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ref.provider },
}));

import { tenantDb } from '@alga-psa/db';
import { WorkspaceExportCancelledError } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { registerRecordsExportType } from '@alga-psa/jobs/lib/migrations/recordsExport/registry';
import { runRecordsExport } from '@alga-psa/jobs/lib/migrations/recordsExport/run';
import {
  cancelRecordsExport, dismissRecordsExport, getLatestRecordsExport, getRecordsExportStatus,
} from '@alga-psa/jobs/lib/migrations/recordsExport/service';
import { TenantExportJobRepository, TenantExportSlotTakenError, expireTenantExports } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import {
  RecordsExportRefusedError, recordsExportBatches, type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';

/** Runs between two batches, so a case can act while the export is being written. */
let between: ((batch: number) => Promise<void>) | undefined;

/** All a new kind of export is: its permission, what may be asked for, and how its rows are read. */
const boards: RecordsExportDefinition = {
  source: 'test_boards',
  origin: 'list',
  resource: 'ticket',
  formats: ['csv', 'json'],
  parseParams: (raw) => {
    const prefix = (raw as { prefix?: unknown }).prefix ?? '';
    if (typeof prefix !== 'string') throw new RecordsExportRefusedError('INVALID', 'Invalid prefix');
    return { prefix };
  },
  fileName: () => 'boards',
  async open({ trx, tenant, params, format }) {
    const table = () => tenantDb(trx, tenant).table('boards').where('board_name', 'like', `${params.prefix}%`);
    const ids = (await table().orderBy('board_name').select('board_id')).map((row: any) => row.board_id as string);
    async function* rows() {
      let batch = 0;
      for await (const page of recordsExportBatches(ids, (chunk) => table().whereIn('board_id', chunk).orderBy('board_name')
        .select('board_name', 'description'), 2)) {
        await between?.(batch);
        batch += 1;
        yield page;
      }
    }
    return {
      columns: [{ key: 'board_name', header: 'Board' }, { key: 'description', header: 'Description' }],
      rows: rows(),
      ...(format === 'json' ? { envelope: { head: '{"data":[', tail: ']}' } } : {}),
    };
  },
};

describe('the records-export engine', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let colleagueId: string;
  let storage: ReturnType<typeof temporaryStorage>;
  const viewer = (id = userId) => ({ user: { user_id: id, tenant, user_type: 'internal', roles: [] } as any });
  const begin = (input: object = {}) => startExport(db, { tenant, userId, source: 'test_boards', params: { prefix: 'B' }, ...input });
  const artifacts = (exportJobId: string) => db('external_files').where({ tenant, is_deleted: false })
    .whereRaw("metadata ->> 'export_job_id' = ?", [exportJobId]);
  const code = (work: Promise<unknown>) => work.then(() => 'no error', (error) => error.code ?? String(error));

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    storage = temporaryStorage();
    ref.knex = db;
    ref.provider = storage.provider;
    captureExports();
    registerRecordsExportType(boards);
    tenant = await createTenant(db, 'Export engine');
    ref.tenant = tenant;
    userId = await createUser(db, tenant);
    colleagueId = await createUser(db, tenant);
    for (const id of [userId, colleagueId]) await grantUserPermissions(db, tenant, id, [{ resource: 'ticket', action: 'read' }]);
    await db('boards').insert([
      ['B1', 'plain'], ['B2', '=SUM(A1)'], ['B3', 'comma, "quote"\nline'], ['B4', null], ['B5', 'last'], ['Other', 'not asked for'],
    ].map(([board_name, description]) => ({ tenant, board_id: randomUUID(), board_name, description })));
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });
  beforeEach(async () => {
    between = undefined;
    await db('tenant_export_jobs').where({ tenant }).whereIn('state', ['queued', 'running']).update({ state: 'cancelled' });
  });

  it('writes what was asked for, once per row, safe for a spreadsheet, and states it', async () => {
    const { record, text, rows, exportJobId } = await runExport(db, storage.basePath, { tenant, userId, source: 'test_boards', params: { prefix: 'B' } });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { test_boards: 5 }, formats: ['records_csv'] });
    expect(text).toBe('Board,Description\nB1,plain\nB2,\'=SUM(A1)\nB3,"comma, ""quote""\nline"\nB4,\nB5,last');
    expect(rows).toHaveLength(5);
    expect(new Date(record.expiresAt!).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 60 * 60 * 1000);
    expect(await getRecordsExportStatus(db, tenant, viewer(), exportJobId)).toMatchObject({ state: 'completed', rows: 5, fileName: 'boards.csv', dismissed: false });
    await dismissRecordsExport(db, tenant, viewer().user, exportJobId);
    expect(await getLatestRecordsExport(db, tenant, viewer().user, 'test_boards')).toMatchObject({ exportJobId, dismissed: true });
  });

  it('writes JSON inside the envelope the definition gives, also without rows', async () => {
    const run = (prefix: string) => runExport(db, storage.basePath, { tenant, userId, source: 'test_boards', format: 'json', params: { prefix } });
    expect(JSON.parse((await run('B')).text!).data.map((row: any) => row.board_name)).toEqual(['B1', 'B2', 'B3', 'B4', 'B5']);
    expect((await run('none')).text).toBe('{"data":[]}');
  });

  it('gives each person one running export per list, beside an export of the whole tenant', async () => {
    const whole = await new TenantExportJobRepository(db, tenant).create({ requestedBy: userId, formats: ['amp'], includeFiles: false });
    const first = await begin();
    await expect(begin()).rejects.toMatchObject({ code: 'already_running', exportJobId: first });
    await expect(begin({ userId: colleagueId })).resolves.toEqual(expect.any(String));
    await expect(new TenantExportJobRepository(db, tenant).create({ requestedBy: colleagueId, formats: ['amp'], includeFiles: false }))
      .rejects.toBeInstanceOf(TenantExportSlotTakenError);
    expect((await new TenantExportJobRepository(db, tenant).active())?.exportJobId).toBe(whole.exportJobId);
    await deliverExport(first);
    await expect(begin()).resolves.toEqual(expect.any(String));
  });

  it('refuses who may not read, what it does not know, and what makes no sense', async () => {
    const stranger = await createUser(db, tenant);
    expect(await code(begin({ userId: stranger }))).toBe('permission');
    expect(await code(begin({ source: 'unknown' }))).toBe('permission');
    expect(await code(begin({ origin: 'api' }))).toBe('permission');
    expect(await code(begin({ params: { prefix: 7 } }))).toBe('invalid');
    await db('tenants').where({ tenant }).update({ suspended_reason: 'amp_tenant_import', suspended_at: db.fn.now() });
    try {
      expect(await code(begin())).toBe('tenant_import_active');
    } finally {
      await db('tenants').where({ tenant }).update({ suspended_reason: null, suspended_at: null });
    }
  });

  it('shows an export to nobody but the person who started it', async () => {
    const id = await begin();
    for (const act of [getRecordsExportStatus, cancelRecordsExport]) expect(await code(act(db, tenant, viewer(colleagueId), id))).toBe('not_found');
    expect(await code(getRecordsExportStatus(db, tenant, { ...viewer(), apiKeyId: randomUUID() }, id))).toBe('not_found');
    expect(await code(getRecordsExportStatus(db, tenant, viewer(), 'nonsense'))).toBe('not_found');
    expect(await getLatestRecordsExport(db, tenant, viewer(colleagueId).user, 'test_boards')).not.toMatchObject({ exportJobId: id });
  });

  it('stops between two batches when it is cancelled and keeps no file', async () => {
    const id = await begin();
    let batches = 0;
    between = async (batch) => {
      batches = batch + 1;
      if (batch === 1) await cancelRecordsExport(db, tenant, viewer(), id);
    };
    await deliverExport(id);
    expect(batches).toBe(2);
    expect((await readExport(db, tenant, storage.basePath, id)).record).toMatchObject({ state: 'cancelled', artifacts: [] });
    expect(await artifacts(id)).toEqual([]);
    const queued = await begin();
    expect(await cancelRecordsExport(db, tenant, viewer(), queued)).toMatchObject({ state: 'cancelled' });
    await deliverExport(queued);
    expect((await readExport(db, tenant, storage.basePath, queued)).record.state).toBe('cancelled');
  });

  it('starts over after a lost worker, and the first attempt adds nothing', async () => {
    const id = await begin();
    const controller = new AbortController();
    between = async (batch) => { if (batch === 1) controller.abort(new Error('worker lost')); };
    await expect(deliverExport(id, { signal: controller.signal })).rejects.toThrow('interrupted');
    expect((await readExport(db, tenant, storage.basePath, id)).record).toMatchObject({ state: 'running', attempt: 1 });
    between = undefined;
    await deliverExport(id, { signal: new AbortController().signal, restart: true });
    expect((await readExport(db, tenant, storage.basePath, id)).record).toMatchObject({ state: 'completed', attempt: 2, rowCounts: { test_boards: 5 } });
    expect(await artifacts(id)).toHaveLength(1);
    // The workflow itself was cancelled, not its worker.
    const ended = await begin();
    const cancelled = new AbortController();
    cancelled.abort(new WorkspaceExportCancelledError());
    await deliverExport(ended, { signal: cancelled.signal });
    expect((await readExport(db, tenant, storage.basePath, ended)).record.state).toBe('cancelled');
  });

  it('reads one moment of the database, whatever is written meanwhile', async () => {
    const id = await begin();
    const late = randomUUID();
    between = async (batch) => {
      if (batch !== 0) return;
      await db('boards').insert({ tenant, board_id: late, board_name: 'B4b', description: 'too late' });
      await db('boards').where({ tenant, board_name: 'B5' }).update({ description: 'changed' });
    };
    await deliverExport(id);
    const { text } = await readExport(db, tenant, storage.basePath, id);
    expect(text).not.toContain('too late');
    expect(text).toContain('B5,last');
    await db('boards').where({ tenant, board_id: late }).delete();
    await db('boards').where({ tenant, board_name: 'B5' }).update({ description: 'last' });
  });

  it('refuses an export over the row limit instead of cutting it', async () => {
    const id = await begin();
    const record = (await new TenantExportJobRepository(db, tenant).get(id))!;
    const store = vi.fn();
    await expect(runRecordsExport({
      knex: db, tenant, record, assertActive: async () => {}, saveProgress: async () => {}, store, maxRows: 4,
    })).rejects.toMatchObject({ limit: 'rowsPerEntity', value: 4 });
    expect(store).not.toHaveBeenCalled();
  });

  it('ends when the person is gone or may no longer read', async () => {
    const leaver = await createUser(db, tenant);
    const role = await grantUserPermissions(db, tenant, leaver, [{ resource: 'ticket', action: 'read' }]);
    const run = async (change: () => Promise<unknown>) => {
      const id = await begin({ userId: leaver });
      await change();
      await deliverExport(id).catch(() => undefined);
      const { record } = await readExport(db, tenant, storage.basePath, id);
      return [record.state, record.errorCode, record.artifacts.length];
    };
    expect(await run(() => revokeTestRole(db, tenant, role))).toEqual(['failed', 'PERMISSION_DENIED', 0]);
    await grantUserPermissions(db, tenant, leaver, [{ resource: 'ticket', action: 'read' }]);
    expect(await run(() => db('users').where({ tenant, user_id: leaver }).update({ is_inactive: true }))).toEqual(['failed', 'REQUESTER_UNAVAILABLE', 0]);
  });

  it('deletes the file when it expires and keeps the record of it', async () => {
    const { exportJobId } = await runExport(db, storage.basePath, { tenant, userId, source: 'test_boards', params: { prefix: 'B' } });
    await db('tenant_export_jobs').where({ tenant, export_job_id: exportJobId }).update({ expires_at: new Date(Date.now() - 1000) });
    expect(await getRecordsExportStatus(db, tenant, viewer(), exportJobId)).toMatchObject({ state: 'expired' });
    await expireTenantExports(db, tenant);
    expect((await readExport(db, tenant, storage.basePath, exportJobId)).record).toMatchObject({ state: 'expired', rowCounts: { test_boards: 5 } });
    expect(await artifacts(exportJobId)).toEqual([]);
  });

  it('migrates from every point it can stop at, and back', async () => {
    const migration = createRequire(import.meta.url)('../../../../migrations/20261231210000_tenant_export_records_exports.cjs');
    const shape = async () => (await db.raw(`SELECT indexdef AS def FROM pg_indexes WHERE tablename = 'tenant_export_jobs'
      UNION ALL SELECT column_name || ' ' || data_type FROM information_schema.columns WHERE table_name = 'tenant_export_jobs' ORDER BY 1`)).rows;
    const complete = await shape();
    for (let stop = 1; ; stop += 1) {
      await migration.down(db);
      let statements = 0;
      const interrupted = new Proxy(db, {
        get(target, property, receiver) {
          if (property !== 'raw') return Reflect.get(target, property, receiver);
          return async (...args: Parameters<Knex['raw']>) => {
            const result = await target.raw(...args);
            statements += 1;
            if (statements === stop) throw new Error('deploy interrupted');
            return result;
          };
        },
      });
      const finished = await migration.up(interrupted).then(() => true, () => false);
      const slots = await db.raw("SELECT 1 FROM pg_indexes WHERE indexname IN ('tenant_export_jobs_active_uk', 'tenant_export_jobs_tenant_active_uk')");
      expect(slots.rows.length, `a slot after ${stop}`).toBeGreaterThan(0);
      await migration.up(db);
      expect(await shape(), `after ${stop}`).toEqual(complete);
      if (finished) break;
    }
  }, 120_000);
});
