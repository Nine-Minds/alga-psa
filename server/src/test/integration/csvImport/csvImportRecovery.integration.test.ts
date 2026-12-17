/**
 * Durability of background CSV imports on a real database: interruption and resume, duplicate deliveries,
 * lost runs, cancellation, limits and retention. Nothing may be imported twice and nothing may get stuck.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { captureCsvImportJobs, enqueuedImports, queueCsvImport, readCsvImport } from '../../../../test-utils/csvImportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, events: [] as any[], onEvent: null as null | ((event: any) => void), scheduled: [] as any[] }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async (event: any) => { ref.events.push(event); ref.onEvent?.(event); }),
}));

import { registerJobEnqueuer } from '@alga-psa/core';
import { csvImportHandler } from '@alga-psa/jobs/handlers/csvImportHandler';
import { csvImportMaintenanceHandler, tenantsWithCsvImportWork } from '@alga-psa/jobs/handlers/csvImportMaintenanceHandler';
import { registerJobRunnerAccessor } from '@alga-psa/jobs/runner';
import { tenantDb } from '@alga-psa/db';
import {
  addCsvImportRows,
  cancelCsvImportRun,
  claimCsvImportRun,
  createCsvImportRun,
  getCsvImportRun,
  recoverCsvImportRuns,
  renewCsvImportLease,
  startCsvImportRun,
} from '@alga-psa/shared/lib/csvImport/runStore';

describe('CSV import recovery', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let file = 0;

  const deliver = (importRunId: string, signal?: AbortSignal) => csvImportHandler('job', { tenantId: tenant, importRunId }, { signal });
  const contactRows = (count: number) => {
    file += 1;
    return Array.from({ length: count }, (_, index) => ({
      full_name: `Person ${file}-${index}`, email: `p${file}-${index}@x.example`, client: 'Acme', tags: 'Imported',
      phone_number: '+12125550107', location_names: ['HQ'],
    }));
  };
  const queue = (rows: Array<Record<string, unknown>>, entityType: 'contacts' | 'clients' = 'contacts') =>
    queueCsvImport(db, { tenant, userId, entityType, rows });
  const expireLease = (importRunId: string) =>
    db('csv_import_runs').where({ tenant, import_run_id: importRunId }).update({ lease_expires_at: db.raw("now() - interval '1 second'") });
  const countsFor = async () => {
    const contacts = await db('contacts').where({ tenant }).where('email', 'like', `p${file}-%`).pluck('contact_name_id');
    const count = async (table: string, column: string) =>
      Number((await db(table).where({ tenant }).whereIn(column, contacts).count('* as n').first() as any).n);
    return {
      contacts: contacts.length,
      phones: await count('contact_phone_numbers', 'contact_name_id'),
      locations: await count('contact_locations', 'contact_name_id'),
      tags: await count('tag_mappings', 'tagged_id'),
    };
  };
  const all = (n: number) => ({ contacts: n, phones: n, locations: n, tags: n });

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, 'CSV recovery');
    userId = await createUser(db, tenant);
    const clientId = await createClient(db, tenant, 'Acme');
    await db('client_locations').insert({
      tenant, location_id: db.raw('gen_random_uuid()'), client_id: clientId, location_name: 'HQ',
      address_line1: '1 Main St', city: 'Town', country_code: 'US', country_name: 'United States', is_active: true,
    });
    await grantUserPermissions(db, tenant, userId, [
      ...['contact', 'client'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
      { resource: 'tag', action: 'create' },
    ]);
    registerJobRunnerAccessor(async () => ({
      scheduleJobAt: async (_name: string, data: any, runAt: Date) => {
        ref.scheduled.push({ data, runAt });
        return { jobId: '00000000-0000-4000-8000-000000000002', externalId: null };
      },
    }) as any);
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(async () => {
    captureCsvImportJobs();
    ref.events.length = 0;
    ref.scheduled.length = 0;
    ref.onEvent = null;
    await db('csv_import_runs').where({ tenant }).delete();
  });

  it('resumes after an interruption at the first unfinished row and doubles nothing', async () => {
    const importRunId = await queue(contactRows(120));
    const stop = new AbortController();
    let created = 0;
    ref.onEvent = (event) => { if (event.eventType === 'CONTACT_CREATED' && (created += 1) === 70) stop.abort(); };
    await expect(deliver(importRunId, stop.signal)).rejects.toThrow(/interrupted/);
    expect((await countsFor()).contacts).toBe(70);
    expect((await getCsvImportRun(db, tenant, importRunId))!.state).toBe('running');

    ref.onEvent = null;
    await deliver(importRunId);
    expect((await readCsvImport(db, tenant, importRunId)).run).toMatchObject({ state: 'completed', created_count: 120, processed_rows: 120, skipped_count: 0 });
    expect(await countsFor()).toEqual(all(120));
    expect(ref.events.filter((event) => event.eventType === 'CONTACT_CREATED')).toHaveLength(120);
    expect(ref.events.filter((event) => event.eventType === 'TAG_APPLIED')).toHaveLength(120);

    await deliver(importRunId); // a late duplicate of a finished job
    expect(await countsFor()).toEqual(all(120));
  }, 120_000);

  it('a row that was rolled back with its worker is imported by the next one', async () => {
    const importRunId = await queue(contactRows(3));
    // The worker dies inside the first row's transaction: nothing of it may remain.
    const trx = await db.transaction();
    await trx('csv_import_rows').where({ tenant, import_run_id: importRunId, row_index: 0 }).update({ outcome: 'created' });
    await trx.rollback();
    await deliver(importRunId);
    expect(await countsFor()).toEqual(all(3));
  });

  it('leaves a run alone while another worker holds it, and takes it over when that lease runs out', async () => {
    const importRunId = await queue(contactRows(2));
    const other = await claimCsvImportRun(db, tenant, importRunId);
    expect(other?.state).toBe('running');
    expect(await claimCsvImportRun(db, tenant, importRunId)).toBeNull();
    const alive = setInterval(() => void renewCsvImportLease(db, tenant, other!), 500);
    await deliver(importRunId);
    clearInterval(alive);
    expect((await countsFor()).contacts).toBe(0);

    await expireLease(importRunId);
    await deliver(importRunId);
    expect(await countsFor()).toEqual(all(2));
  });

  it('a retry that arrives before the dead worker\'s lease ran out waits for it instead of giving up', async () => {
    const importRunId = await queue(contactRows(2));
    await claimCsvImportRun(db, tenant, importRunId); // dies here, its lease still live
    await db('csv_import_runs').where({ tenant, import_run_id: importRunId }).update({ lease_expires_at: db.raw("now() + interval '5 seconds'") });
    await deliver(importRunId);
    expect((await getCsvImportRun(db, tenant, importRunId))!.state).toBe('completed');
    expect(await countsFor()).toEqual(all(2));
  }, 60_000);

  it('two workers racing for one run import each row once', async () => {
    const importRunId = await queue(contactRows(40));
    // A second module instance stands in for a second process: it has its own "busy" flag.
    vi.resetModules();
    const second = await import('@alga-psa/jobs/handlers/csvImportHandler');
    await Promise.all([deliver(importRunId), second.csvImportHandler('job-2', { tenantId: tenant, importRunId })]);
    expect((await readCsvImport(db, tenant, importRunId)).run).toMatchObject({ state: 'completed', created_count: 40 });
    expect(await countsFor()).toEqual(all(40));
  });

  it('a worker that lost its lease mid-run and the one that took over never import a row twice', async () => {
    const importRunId = await queue(contactRows(90));
    vi.resetModules();
    const second = await import('@alga-psa/jobs/handlers/csvImportHandler');
    let takeover: Promise<void> | undefined;
    ref.onEvent = () => {
      takeover ??= expireLease(importRunId).then(() => second.csvImportHandler('job-2', { tenantId: tenant, importRunId }));
    };
    await deliver(importRunId).catch((error) => expect(error.message).toMatch(/interrupted/));
    await takeover;
    expect((await readCsvImport(db, tenant, importRunId)).run).toMatchObject({ state: 'completed', created_count: 90, skipped_count: 0, failed_count: 0 });
    expect(await countsFor()).toEqual(all(90));
  });

  it('runs one import per process: a second one is handed back for later', async () => {
    const first = await queue(contactRows(60));
    const second = await queue([{ client_name: 'Waiting client' }], 'clients');
    let deferred: Promise<void> | undefined;
    ref.onEvent = () => { deferred ??= deliver(second); };
    await deliver(first);
    await deferred;
    expect(ref.scheduled).toEqual([{ data: { tenantId: tenant, userId: undefined, importRunId: second }, runAt: expect.any(Date) }]);
    expect((await getCsvImportRun(db, tenant, second))!.state).toBe('queued');
    expect((await getCsvImportRun(db, tenant, first))!.state).toBe('completed');
  });

  it('puts lost runs back in the queue: never enqueued, stuck in the queue, or left by a dead worker', async () => {
    registerJobEnqueuer(async () => { throw new Error('runner is down'); });
    const importRunId = await queue(contactRows(1));
    expect(await getCsvImportRun(db, tenant, importRunId)).toMatchObject({ state: 'queued', job_id: null });
    captureCsvImportJobs();
    expect(await recoverCsvImportRuns(db, tenant)).toBe(0); // too early to call it lost

    const age = (minutes: number) => db('csv_import_runs').where({ tenant, import_run_id: importRunId })
      .update({ enqueued_at: db.raw(`now() - interval '${minutes} minutes'`) });
    await age(2);
    expect(await recoverCsvImportRuns(db, tenant)).toBe(1);
    await age(11);
    expect(await recoverCsvImportRuns(db, tenant, importRunId)).toBe(1);
    await claimCsvImportRun(db, tenant, importRunId);
    expect(await recoverCsvImportRuns(db, tenant)).toBe(0); // a live worker has it
    await expireLease(importRunId);
    expect(await recoverCsvImportRuns(db, tenant)).toBe(1);
    expect(enqueuedImports).toHaveLength(3);
    await deliver(importRunId);
    expect((await getCsvImportRun(db, tenant, importRunId))!.state).toBe('completed');
  });

  it('gives up a run that keeps dying without finishing another row', async () => {
    const importRunId = await queue(contactRows(1));
    for (let death = 0; death < 5; death += 1) {
      await claimCsvImportRun(db, tenant, importRunId);
      await expireLease(importRunId);
    }
    await deliver(importRunId);
    expect((await readCsvImport(db, tenant, importRunId)).run).toMatchObject({ state: 'failed', failure_code: 'interrupted' });
  });

  it('stops when asked, keeps what was imported and says how far it got', async () => {
    const importRunId = await queue(contactRows(130));
    let created = 0;
    let cancelled: Promise<void> | undefined;
    ref.onEvent = (event) => {
      if (event.eventType === 'CONTACT_CREATED' && (created += 1) === 10) cancelled = cancelCsvImportRun(db, tenant, { importRunId, requestedBy: userId });
    };
    await deliver(importRunId);
    await cancelled;
    const { run } = await readCsvImport(db, tenant, importRunId);
    expect(run.state).toBe('cancelled');
    expect(run.processed_rows).toBeLessThanOrEqual(100);
    expect((await countsFor()).contacts).toBe(run.created_count);

    const waiting = await queue(contactRows(1));
    await cancelCsvImportRun(db, tenant, { importRunId: waiting, requestedBy: userId });
    await deliver(waiting);
    expect((await getCsvImportRun(db, tenant, waiting))!.state).toBe('cancelled');
    expect((await countsFor()).contacts).toBe(0);
  });

  it('allows one active import of a kind, and starts a run only when every row arrived', async () => {
    const first = await queue(contactRows(1));
    await expect(queue(contactRows(1))).rejects.toMatchObject({ code: 'already_running' });
    await expect(queue([{ client_name: 'Other kind' }], 'clients')).resolves.toBeTruthy();
    await deliver(first);

    const owner = { requestedBy: userId };
    const importRunId = await createCsvImportRun(db, tenant, { entityType: 'contacts', ...owner, totalRows: 2, options: { updateExisting: false } });
    const [a, b] = contactRows(2);
    const add = (startIndex: number, rows: object[]) => addCsvImportRows(db, tenant, { importRunId, ...owner, startIndex, rows: rows as any });
    await add(0, [a]);
    await add(0, [a]); // a retried request
    await expect(startCsvImportRun(db, tenant, { importRunId, ...owner })).rejects.toMatchObject({ code: 'incomplete' });
    await expect(add(2, [b])).rejects.toMatchObject({ code: 'incomplete' });
    await expect(add(1, [{ full_name: 'x'.repeat(70_000) }])).rejects.toMatchObject({ code: 'row_too_large' });
    await add(1, [{ ...b, notes: 'nul \u0000 and a literal \\u0000' }]);
    await startCsvImportRun(db, tenant, { importRunId, ...owner });
    await expect(add(1, [b])).rejects.toMatchObject({ code: 'not_found' });
    await deliver(importRunId);
    expect(await countsFor()).toEqual(all(2));
    expect((await db('contacts').where({ tenant, email: b.email }).first()).notes).toBe('nul  and a literal \\u0000');
    await expect(createCsvImportRun(db, tenant, { entityType: 'contacts', ...owner, totalRows: 100_001, options: { updateExisting: false } }))
      .rejects.toMatchObject({ code: 'too_many_rows' });
  });

  it('deletes rows, uploads and runs when their time is up, and only wakes tenants with something to do', async () => {
    const woken = async () => (await tenantsWithCsvImportWork(tenantDb(db, '__fanout__'))).map((row) => row.tenant);
    const importRunId = await queue(contactRows(2));
    await deliver(importRunId);
    expect(await woken()).not.toContain(tenant);
    const set = (values: object) => db('csv_import_runs').where({ tenant, import_run_id: importRunId }).update(values);

    await set({ finished_at: db.raw("now() - interval '8 days'") });
    const abandoned = await createCsvImportRun(db, tenant, { entityType: 'contacts', requestedBy: userId, totalRows: 1, options: { updateExisting: false } });
    await db('csv_import_runs').where({ tenant, import_run_id: abandoned }).update({ created_at: db.raw("now() - interval '25 hours'") });
    expect(await woken()).toContain(tenant);
    await csvImportMaintenanceHandler({ tenantId: tenant });
    const { run, rows } = await readCsvImport(db, tenant, importRunId);
    expect(rows).toEqual([]);
    expect(run.rows_purged_at).not.toBeNull();
    expect(await getCsvImportRun(db, tenant, abandoned)).toBeUndefined();
    expect(await woken()).not.toContain(tenant);

    await set({ finished_at: db.raw("now() - interval '91 days'") });
    expect(await woken()).toContain(tenant);
    await csvImportMaintenanceHandler({ tenantId: tenant });
    expect(await getCsvImportRun(db, tenant, importRunId)).toBeUndefined();
  });
});
