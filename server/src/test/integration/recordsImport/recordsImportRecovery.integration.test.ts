/**
 * Durability of records imports on a real database: interruption and resume, duplicate deliveries, lost jobs,
 * cancellation, limits and retention. Nothing may be imported twice and nothing may get stuck.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  captureJobs, capturedJobs, deliver, latestJob, queueImport, readImport, runImport, startImport, storeImportFile, useDirectDatabaseEndpoint,
} from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, events: [] as any[], onEvent: null as null | ((event: any) => void) }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async (event: any) => { ref.events.push(event); ref.onEvent?.(event); }),
}));

import { registerJobRunnerAccessor } from '@alga-psa/jobs/runner';
import { StorageService } from '@alga-psa/storage/StorageService';
import { recordsImportDefinition } from '@alga-psa/jobs/lib/migrations/recordsImport/registry';
import { cleanupMigrationSources } from '@/lib/migrations/cleanupAmpStaging';
import { maintainRecordsImports, purgeRecordsImports, recoverRecordsImports } from '@alga-psa/jobs/lib/migrations/recordsImport/maintenance';
import { cancelRecordsImport, createRecordsImport, getRecordsImportStatus } from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import { RECORDS_IMPORT_BATCH_ROWS } from '@alga-psa/jobs/lib/migrations/recordsImport/apply';

describe('records import recovery', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let user: any;
  let file = 0;

  const contactRows = (count: number) => {
    file += 1;
    return Array.from({ length: count }, (_, index) => ({
      full_name: `Person ${file}-${index}`, email: `p${file}-${index}@x.example`, client: 'Acme', tags: 'Imported',
      phone_number: '+12125550107', location_names: ['HQ'],
    }));
  };
  const request = (rows: object[], recordType = 'contacts') => ({ tenant, userId, recordType, rows });
  const queue = (rows: object[], recordType?: string) => queueImport(db, request(rows, recordType));
  const read = (id: string) => readImport(db, tenant, id);
  const job = (id: string) => db('migration_jobs').where({ tenant, migration_job_id: id });
  const silentFor = (id: string, minutes: number) => job(id).update({ updated_at: db.raw(`now() - interval '${minutes} minutes'`) });
  const created = () => ref.events.filter((event) => event.eventType === 'CONTACT_CREATED').length;
  const afterCreated = (count: number, act: () => void) => { ref.onEvent = (event) => { if (event.eventType === 'CONTACT_CREATED' && created() === count) act(); }; };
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
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'Import recovery');
    userId = await createUser(db, tenant);
    user = { user_id: userId, tenant, user_type: 'internal', roles: [] };
    const clientId = await createClient(db, tenant, 'Acme');
    await db('client_locations').insert({
      tenant, location_id: db.raw('gen_random_uuid()'), client_id: clientId, location_name: 'HQ',
      address_line1: '1 Main St', city: 'Town', country_code: 'US', country_name: 'United States', is_active: true,
    });
    await grantUserPermissions(db, tenant, userId, [
      ...['contact', 'client'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
      { resource: 'tag', action: 'create' },
    ]);
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(async () => {
    captureJobs();
    ref.events.length = 0;
    ref.onEvent = null;
    await db('migration_identity_mappings').where({ tenant }).delete();
    await db('migration_jobs').where({ tenant }).delete();
  });

  it('resumes after an interruption at the first unfinished row and doubles nothing', async () => {
    const id = await queue(contactRows(70));
    const stop = new AbortController();
    afterCreated(40, () => stop.abort());
    await expect(deliver(latestJob(id), stop.signal)).rejects.toThrow(/interrupted/);
    expect((await countsFor()).contacts).toBe(40);
    expect(await job(id).first()).toMatchObject({ state: 'applying' });

    ref.onEvent = null;
    await deliver(latestJob(id)); // the runner's retry carries the same job
    const result = await read(id);
    expect(result.job.state).toBe('completed');
    expect(result.counts).toEqual({ planned: 70, created: 70, updated: 0, skipped: 0, failed: 0 });
    expect(await countsFor()).toEqual(all(70));
    expect(created()).toBe(70);
    expect(ref.events.filter((event) => event.eventType === 'TAG_APPLIED')).toHaveLength(70);

    await deliver(latestJob(id)); // a late duplicate of a finished job
    await deliver(latestJob(id, 'migration_prepare'));
    expect(await countsFor()).toEqual(all(70));
    expect((await job(id).first()).state).toBe('completed');
  }, 120_000);

  it('continues after its database session was killed, without a cancellation signal, as in Community', async () => {
    const id = await queue(contactRows(40));
    let killed: Promise<unknown> | undefined;
    afterCreated(20, () => {
      killed = db.raw(`SELECT pg_terminate_backend(l.pid) FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted AND l.pid <> pg_backend_pid()
        AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`).then(() => undefined);
    });
    await expect(deliver(latestJob(id))).rejects.toThrow();
    await killed;
    ref.onEvent = null;
    expect((await job(id).first()).state).toBe('applying');
    await deliver(latestJob(id));
    expect((await read(id)).counts).toMatchObject({ created: 40, failed: 0 });
    expect(await countsFor()).toEqual(all(40));
  }, 60_000);

  it('two deliveries at once import each row once', async () => {
    const id = await queue(contactRows(40));
    // A second module instance stands in for a second process: it has its own "busy" flag.
    vi.resetModules();
    const second = await import('@alga-psa/jobs/handlers/migrationApplyHandler');
    const { id: jobId, data } = latestJob(id);
    await Promise.all([deliver(latestJob(id)), second.handleMigrationApplyJob({ id: jobId, data } as any)]);
    expect((await read(id)).counts).toMatchObject({ created: 40, skipped: 0, failed: 0 });
    expect(await countsFor()).toEqual(all(40));
  });

  it('a delivery replaced by a newer one stops, and between them no row is imported twice', async () => {
    const id = await queue(contactRows(90));
    const older = latestJob(id);
    vi.resetModules();
    const second = await import('@alga-psa/jobs/handlers/migrationApplyHandler');
    let takeover: Promise<unknown> | undefined;
    afterCreated(30, () => {
      takeover = silentFor(id, 6).then(() => recoverRecordsImports(db, tenant));
    });
    await deliver(older);
    await takeover;
    const newer = latestJob(id);
    expect(newer.id).not.toBe(older.id);
    await second.handleMigrationApplyJob({ id: newer.id, data: newer.data } as any);
    expect((await read(id)).counts).toMatchObject({ created: 90, skipped: 0, failed: 0 });
    expect(await countsFor()).toEqual(all(90));
  });

  it('runs one import per process: a second one is handed back for later and still runs then', async () => {
    const first = await queue(contactRows(30));
    const second = await queue([{ client_name: 'Waiting client' }], 'clients');
    let deferred: Promise<void> | undefined;
    ref.onEvent = () => { deferred ??= deliver(latestJob(second)); };
    await deliver(latestJob(first));
    await deferred;
    expect(latestJob(second).runAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await job(second).first()).toMatchObject({ state: 'queued', job_id: latestJob(second).id });
    await deliver(latestJob(second));
    expect((await job(second).first()).state).toBe('completed');
  });

  it('a conversion slot in use does not hold up a records import', async () => {
    const { tryAcquireConversionSlot } = await import('@alga-psa/jobs/lib/migrations/conversionSlots');
    const release = tryAcquireConversionSlot()!;
    try {
      const { job: ended } = await runImport(db, request(contactRows(1)));
      expect(ended.state).toBe('completed');
    } finally { release(); }
  });

  it('puts lost imports back in the queue, from every state they can get lost in', async () => {
    const runner = { scheduleJob: async () => { throw new Error('runner is down'); } };
    registerJobRunnerAccessor(async () => runner as any);
    const id = await startImport(db, request(contactRows(3)));
    expect((await job(id).first()).state).toBe('uploaded');
    captureJobs();
    expect(await recoverRecordsImports(db, tenant)).toBe(0); // too early to call it lost
    await silentFor(id, 3);
    expect(await recoverRecordsImports(db, tenant, id)).toBe(1);
    const prepare = latestJob(id, 'migration_prepare');

    // Died while reading the file, with some rows already staged.
    await job(id).update({ state: 'converting' });
    await db('migration_staged_records').insert({
      tenant, migration_job_id: id, entity_type: 'contacts', package_record_id: '0000001', source_record_id: '0000001', namespace: 'x', payload: '{}',
    });
    await silentFor(id, 7);
    expect(await recoverRecordsImports(db, tenant)).toBe(1);
    registerJobRunnerAccessor(async () => runner as any);
    await deliver(prepare);
    expect(await job(id).first()).toMatchObject({ state: 'ready', job_id: null }); // prepared, but could not be queued
    captureJobs();

    await silentFor(id, 2);
    expect(await recoverRecordsImports(db, tenant)).toBe(1);
    const lostInQueue = latestJob(id);
    await silentFor(id, 11);
    expect(await recoverRecordsImports(db, tenant)).toBe(1);
    await deliver(lostInQueue); // turns up after all, but it was replaced
    expect((await countsFor()).contacts).toBe(0);

    await job(id).update({ state: 'applying' });
    expect(await recoverRecordsImports(db, tenant)).toBe(0);
    await silentFor(id, 6);
    expect((await getRecordsImportStatus(db, tenant, user, id)).state).toBe('queued'); // looking at it is enough
    await deliver(latestJob(id));
    expect((await read(id)).counts).toMatchObject({ planned: 3, created: 3 });
    expect(await countsFor()).toEqual(all(3));
  });

  it('gives up an import that did not end within a day', async () => {
    const id = await queue(contactRows(1));
    await job(id).update({ created_at: db.raw("now() - interval '25 hours'"), updated_at: db.raw("now() - interval '11 minutes'") });
    await recoverRecordsImports(db, tenant);
    expect(await getRecordsImportStatus(db, tenant, user, id)).toMatchObject({ state: 'failed', failureCode: 'interrupted', notProcessed: 1 });
  });

  it('an import that has ended stays ended, whatever is delivered afterwards', async () => {
    // Given up before it was ever queued: its preparation turns up a day later.
    const late = await startImport(db, request(contactRows(2)));
    const prepare = latestJob(late, 'migration_prepare');
    await job(late).update({ created_at: db.raw("now() - interval '25 hours'"), updated_at: db.raw("now() - interval '3 minutes'") });
    await recoverRecordsImports(db, tenant);
    expect(await job(late).first()).toMatchObject({ state: 'failed', failure_code: 'interrupted', queued_at: null });
    await deliver(prepare);
    expect(await job(late).first()).toMatchObject({ state: 'failed', failure_code: 'interrupted' });
    expect(await db('migration_staged_records').where({ tenant, migration_job_id: late })).toEqual([]);

    // Given up while a slow preparation was still reading the file.
    const slow = await startImport(db, request(contactRows(2)));
    const read = StorageService.prototype.getFileReadStream;
    const spy = vi.spyOn(StorageService.prototype, 'getFileReadStream').mockImplementation(async function (this: any, fileId: string) {
      await job(slow).update({ state: 'failed', failure_code: 'interrupted', completed_at: db.fn.now() });
      return read.call(this, fileId);
    });
    try { await deliver(latestJob(slow, 'migration_prepare')); } finally { spy.mockRestore(); }
    expect(await job(slow).first()).toMatchObject({ state: 'failed', failure_code: 'interrupted' });
    expect(capturedJobs.filter((entry) => entry.name === 'migration_apply')).toEqual([]);

    for (const state of ['cancelled', 'completed', 'failed']) {
      const ended = await startImport(db, request(contactRows(1)));
      await job(ended).update({ state, completed_at: db.fn.now() });
      await deliver(latestJob(ended, 'migration_prepare'));
      expect((await job(ended).first()).state).toBe(state);
    }
    expect((await countsFor()).contacts).toBe(0);
  });

  it('a preparation that storage interrupted is tried again instead of being reported as failed', async () => {
    const id = await startImport(db, request(contactRows(2)));
    const spy = vi.spyOn(StorageService.prototype, 'getFileReadStream').mockRejectedValueOnce(new Error('storage is away'));
    await expect(deliver(latestJob(id, 'migration_prepare'))).rejects.toThrow(/storage is away/);
    spy.mockRestore();
    expect(await getRecordsImportStatus(db, tenant, user, id)).toMatchObject({ state: 'preparing' });
    await deliver(latestJob(id, 'migration_prepare'));
    await deliver(latestJob(id));
    expect((await read(id)).counts).toMatchObject({ created: 2 });
  });

  it('a replaced delivery changes neither the state nor the counts of the import', async () => {
    const id = await queue(contactRows(3));
    const progress = () => db('migration_job_entities').where({ tenant, migration_job_id: id });
    // Taken over after the older delivery proved itself alive, and just before it wants to end the import.
    const spy = vi.spyOn(recordsImportDefinition('contacts')!, 'createImporter').mockImplementation(async () => {
      await job(id).update({ job_id: randomUUID() });
      await progress().update({ applied_count: 2 });
      throw new Error('broken importer');
    });
    try { await expect(deliver(latestJob(id))).rejects.toThrow('broken importer'); } finally { spy.mockRestore(); }
    expect(await job(id).first()).toMatchObject({ state: 'applying', completed_at: null });
    expect(await progress().first()).toMatchObject({ state: 'applying', applied_count: 2 });
  });

  it('the sweep for ordinary migrations leaves the file to the 7-day retention', async () => {
    const { job: ended } = await runImport(db, request(contactRows(1)));
    const [fileId] = ended.source_file_ids;
    await cleanupMigrationSources(db, tenant);
    expect((await db('external_files').where({ tenant, file_id: fileId }).first()).is_deleted).toBe(false);
    expect((await job(ended.migration_job_id).first()).source_file_ids).toEqual([fileId]);
  });

  it('sweeps run without harm before the column exists', async () => {
    const before = { schema: { hasColumn: async (_table: string, column: string) => column !== 'records_import' } } as unknown as Knex;
    await expect(maintainRecordsImports(before, tenant)).resolves.toBeUndefined();
  });

  it('cancels while preparing, while queued and while running', async () => {
    const preparing = await startImport(db, request(contactRows(2)));
    await job(preparing).update({ state: 'converting' });
    expect(await cancelRecordsImport(db, tenant, user, preparing)).toMatchObject({ state: 'preparing', cancelRequested: true });
    await silentFor(preparing, 7);
    await job(preparing).update({ state: 'uploaded' });
    await deliver(latestJob(preparing, 'migration_prepare'));
    expect((await job(preparing).first()).state).toBe('cancelled');

    const waiting = await queue(contactRows(1));
    expect(await cancelRecordsImport(db, tenant, user, waiting)).toMatchObject({ state: 'cancelled', notProcessed: 1 });
    await deliver(latestJob(waiting));
    expect((await countsFor()).contacts).toBe(0);

    const running = await queue(contactRows(80));
    let cancelled: Promise<unknown> | undefined;
    afterCreated(10, () => { cancelled = cancelRecordsImport(db, tenant, user, running); });
    await deliver(latestJob(running));
    await cancelled;
    const status = await getRecordsImportStatus(db, tenant, user, running);
    expect(status.state).toBe('cancelled');
    expect(status.created).toBeLessThanOrEqual(10 + 2 * RECORDS_IMPORT_BATCH_ROWS);
    expect(status.created + status.notProcessed).toBe(80);
    expect((await countsFor()).contacts).toBe(status.created);
  });

  it('allows one active import of a kind per person, and reads only a file uploaded for it', async () => {
    const first = await queue(contactRows(1));
    await expect(queue(contactRows(1))).rejects.toMatchObject({ code: 'already_running' });
    await expect(queue([{ client_name: 'Other kind' }], 'clients')).resolves.toBeTruthy();
    await deliver(latestJob(first));

    const from = (fileId: string) => createRecordsImport(db, tenant, user, { recordType: 'contacts', existing: 'skip', fileId, fileName: 'x.csv' });
    // Any other file of the user: importing it would also delete it when the import is cleaned up.
    await expect(from(await storeImportFile(tenant, userId, '"full_name"\r\n"x"\r\n', {}))).rejects.toMatchObject({ code: 'not_found' });
    const stranger = await createUser(db, tenant);
    await expect(from(await storeImportFile(tenant, stranger, '"full_name"\r\n"x"\r\n'))).rejects.toMatchObject({ code: 'not_found' });

    const refused = async (text: string) => {
      const { migrationJobId } = await from(await storeImportFile(tenant, userId, text));
      await deliver(latestJob(migrationJobId, 'migration_prepare'));
      return getRecordsImportStatus(db, tenant, user, migrationJobId);
    };
    expect(await refused('"full_name","is_admin"\r\n"x","true"\r\n')).toMatchObject({ state: 'failed', failureCode: 'file_unreadable' });
    expect(await refused('"full_name"\r\n')).toMatchObject({ state: 'failed', failureCode: 'file_unreadable' });
    expect(await refused(`"full_name"\r\n"${'x'.repeat(140_000)}"\r\n`)).toMatchObject({ state: 'failed', failureCode: 'row_too_large' });
  });

  it('stores readable messages only, and neither the raw error nor the uploaded text of a saved row elsewhere', async () => {
    const { rows } = await runImport(db, request([{ full_name: 'Broken', email: 'broken@x.example', client_id: 'not-a-uuid' }]));
    expect(rows[0].outcome).toBe('failed');
    expect(JSON.stringify(rows[0].message)).not.toMatch(/uuid|select|insert/i);
  });

  it('deletes rows and file after 7 days and the import after 90', async () => {
    const { migrationJobId: id, job: ended } = await runImport(db, request(contactRows(3)));
    const [fileId] = ended.source_file_ids;
    const endedAgo = (days: number) => job(id).update({ completed_at: db.raw(`now() - interval '${days} days'`) });
    const left = async () => ({
      rows: Number((await db('migration_staged_records').where({ tenant, migration_job_id: id }).count('* as n').first() as any).n),
      outcomes: Number((await db('migration_record_outcomes').where({ tenant, migration_job_id: id }).count('* as n').first() as any).n),
      identities: Number((await db('migration_identity_mappings').where({ tenant, migration_job_id: id }).count('* as n').first() as any).n),
      jobs: (await job(id)).length,
      file: !(await db('external_files').where({ tenant, file_id: fileId }).first()).is_deleted,
    });
    await endedAgo(6);
    await purgeRecordsImports(db, tenant);
    expect(await left()).toEqual({ rows: 3, outcomes: 3, identities: 3, jobs: 1, file: true });
    await endedAgo(8);
    await purgeRecordsImports(db, tenant);
    expect(await left()).toEqual({ rows: 0, outcomes: 0, identities: 3, jobs: 1, file: false });
    expect(await getRecordsImportStatus(db, tenant, user, id)).toMatchObject({ state: 'completed', created: 3, resultsAvailable: false });
    await endedAgo(91);
    await purgeRecordsImports(db, tenant);
    expect(await left()).toEqual({ rows: 0, outcomes: 0, identities: 0, jobs: 0, file: false });
    expect((await countsFor()).contacts).toBe(3); // the contacts themselves stay
  });
});
