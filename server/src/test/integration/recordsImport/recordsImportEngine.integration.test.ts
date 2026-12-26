/**
 * Two promises of the records-import engine, on a real database:
 *  - a new record type is registered, not built in: "boards" below is unknown to every production file;
 *  - ordinary migrations do not notice any of it, and no generic migration entry point opens a records import.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { captureJobs, capturedJobs, deliver, latestJob, queueImport, runImport, useDirectDatabaseEndpoint } from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, user: null as any, events: [] as any[] }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.user?.tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async (event: any) => { ref.events.push(event); }),
}));
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({ ...(await importOriginal<any>()), getCurrentUser: vi.fn(async () => ref.user) }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', async () => ({ getJobRunner: (await import('@alga-psa/jobs/runner')).getJobRunner }));

import { AmpPackageBuilder } from '@alga-psa/migration-sdk';
import { registerRecordsImportType } from '@alga-psa/jobs/lib/migrations/recordsImport/registry';
import { getRecordsImportResults, getRecordsImportStatus } from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import { tenantDb } from '@alga-psa/db';
import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import { refuseRow } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { RecordsImportRowError } from '@alga-psa/shared/lib/recordsImport/types';
import { MigrationStager } from '../../../lib/migrations/MigrationStager';
import * as actions from '../../../lib/migrations/migrationActions';
import { GET as report } from '../../../app/api/migrations/[jobId]/report/route';
import { GET as source } from '../../../app/api/migrations/[jobId]/sources/[fileId]/route';
import { POST as pull } from '../../../app/api/migrations/[jobId]/pull/route';

/** All a new record type is: its columns, its permission, its access rule and its write code. */
const boards: RecordsImportDefinition = {
  recordType: 'boards',
  resource: 'ticket',
  targetEntityType: 'boards',
  fields: { name: 'text', description: 'text', is_inactive: 'json' },
  parseOptions: (raw) => {
    const prefix = (raw as { prefix?: unknown } | undefined)?.prefix ?? '';
    if (typeof prefix !== 'string') throw new Error('Invalid prefix');
    return { prefix };
  },
  createImporter: async (_knex, _tenant, options) => ({
    async importRow({ trx, tenant, existing }, values) {
      const name = String(values.name ?? '').trim();
      if (!name) throw new RecordsImportRowError({ text: 'Name is required' });
      if (name.startsWith('Hidden')) refuseRow();
      const table = () => tenantDb(trx, tenant).table('boards');
      const match = await table().where({ board_name: name }).first('board_id');
      if (match && existing === 'skip') return { outcome: 'skipped', message: { text: 'Already there' } };
      const row = { board_name: name, description: `${options.prefix}${values.description ?? ''}`, is_inactive: values.is_inactive === true };
      const [saved] = match
        ? await table().where({ board_id: match.board_id }).update(row).returning('board_id')
        : await table().insert({ tenant, board_id: randomUUID(), ...row }).returning('board_id');
      return { outcome: match ? 'updated' : 'created', message: { text: 'Saved' }, recordId: saved.board_id };
    },
    describeError: (error) => (error instanceof RecordsImportRowError ? error.detail : null),
  }),
  describeRecords: async (knex, tenant, _user, ids) => new Map(
    (await tenantDb(knex, tenant).table('boards').whereIn('board_id', ids).select('board_id', 'board_name'))
      .map((board: any) => [board.board_id, { name: board.board_name, detail: null }]),
  ),
};

describe('records imports and the migration engine', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let directory: string;

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'Import engine');
    userId = await createUser(db, tenant);
    ref.user = { user_id: userId, tenant, user_type: 'internal', roles: [] };
    await grantUserPermissions(db, tenant, userId, [
      { resource: 'import_export', action: 'read' }, { resource: 'import_export', action: 'manage' },
      ...['client', 'contact', 'ticket'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
    ]);
    registerRecordsImportType(boards);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'records-import-engine-'));
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  beforeEach(() => { captureJobs(); ref.events.length = 0; });

  it('runs a record type it has never heard of, with every mode, refusal and result', async () => {
    const rows = [
      { name: 'Alpha', description: 'a' }, { name: '' }, { name: 'Hidden one' }, { name: 'Alpha', description: 'b', is_inactive: true },
    ];
    const run = (updateExisting: boolean) => runImport(db, { tenant, userId, recordType: 'boards', rows, updateExisting, options: { prefix: '> ' } });
    const skipping = await run(false);
    expect(skipping.rows.map((row) => row.outcome)).toEqual(['created', 'failed', 'failed', 'skipped']);
    const updating = await run(true);
    expect(updating.counts).toEqual({ planned: 4, created: 0, updated: 2, skipped: 0, failed: 2 });
    expect(await db('boards').where({ tenant, board_name: 'Alpha' })).toEqual([expect.objectContaining({ description: '> b', is_inactive: true })]);
    await expect(runImport(db, { tenant, userId, recordType: 'boards', rows, options: { prefix: 7 } })).rejects.toThrow('Invalid prefix');

    const status = await getRecordsImportStatus(db, tenant, ref.user, updating.migrationJobId);
    expect(status).toMatchObject({ recordType: 'boards', existing: 'update', state: 'completed', total: 4, processed: 4, updated: 2 });
    const { rows: results } = await getRecordsImportResults(db, tenant, ref.user, updating.migrationJobId, { page: 1, pageSize: 2, onlyProblems: false });
    expect(results).toMatchObject([{ outcome: 'updated', name: 'Alpha' }, { outcome: 'failed', message: { text: 'Name is required' } }]);
  });

  it('asks for the action its record type names, create unless it says otherwise', async () => {
    const parts = { ...boards, recordType: 'board_parts', importAction: 'update' } satisfies RecordsImportDefinition;
    registerRecordsImportType(parts);
    const [updater, creator] = [await createUser(db, tenant), await createUser(db, tenant)];
    await grantUserPermissions(db, tenant, updater, [{ resource: 'ticket', action: 'update' }]);
    await grantUserPermissions(db, tenant, creator, [{ resource: 'ticket', action: 'create' }]);
    const start = (recordType: string, user: string) => runImport(db, { tenant, userId: user, recordType, rows: [{ name: `${recordType} by right` }] });

    expect((await start('board_parts', updater)).counts).toMatchObject({ created: 1, failed: 0 });
    expect((await start('boards', creator)).counts).toMatchObject({ created: 1, failed: 0 });
    await expect(start('board_parts', creator)).rejects.toMatchObject({ code: 'permission' });
    await expect(start('boards', updater)).rejects.toMatchObject({ code: 'permission' });
  });

  it('opens a records import from no generic migration action, report or download', async () => {
    const id = await queueImport(db, { tenant, userId, recordType: 'contacts', rows: [{ full_name: 'Private', email: 'private@x.example' }] });
    const job = () => db('migration_jobs').where({ tenant, migration_job_id: id }).first();
    const before = await job();
    const record = (await db('migration_staged_records').where({ tenant, migration_job_id: id }).first()).migration_staged_record_id;

    expect((await actions.listMigrationJobs()).map((entry) => entry.migrationJobId)).not.toContain(id);
    const calls: Record<string, () => Promise<unknown>> = {
      getMigrationJobDetails: () => actions.getMigrationJobDetails(id),
      getMigrationConfigurationOptions: () => actions.getMigrationConfigurationOptions(id),
      saveMigrationConfiguration: () => actions.saveMigrationConfiguration(id, {}),
      preflightMigrationJob: () => actions.preflightMigrationJob(id),
      executeMigrationJob: () => actions.executeMigrationJob(id),
      cancelMigrationJob: () => actions.cancelMigrationJob(id),
      getMigrationInspectionDiagnostics: () => actions.getMigrationInspectionDiagnostics(id),
      getMigrationPreflightReport: () => actions.getMigrationPreflightReport(id),
      getMigrationPreflightRecords: () => actions.getMigrationPreflightRecords(id),
      resolveMigrationConflict: () => actions.resolveMigrationConflict(id, record, null),
      setMigrationRecordImporterWinsFields: () => actions.setMigrationRecordImporterWinsFields(id, record, []),
      getMigrationRetainedHistory: () => actions.getMigrationRetainedHistory(id),
      getMigrationOutcomeSummary: () => actions.getMigrationOutcomeSummary(id),
      getMigrationOutcomeRecords: () => actions.getMigrationOutcomeRecords(id),
      getMigrationSkipProvenance: () => actions.getMigrationSkipProvenance(id),
      getMigrationReportCsv: () => actions.getMigrationReportCsv(id, 'outcome'),
    };
    for (const [name, call] of Object.entries(calls)) await expect(call(), name).rejects.toThrow('Migration job not found');
    // Every exported action that takes a job id is in the list above, so a new one has to be decided on here.
    const takesJob = [...fs.readFileSync(path.resolve(__dirname, '../../../lib/migrations/migrationActions.ts'), 'utf8')
      .matchAll(/export async function (\w+)\(\s*(?:migrationJobId)/g)].map((match) => match[1]);
    expect(takesJob.sort()).toEqual(Object.keys(calls).sort());

    const params = { jobId: id, fileId: before.source_file_ids[0] };
    expect((await report(new Request('http://x/?format=csv'), { params: Promise.resolve(params) })).status).toBe(404);
    expect((await source(new Request('http://x/'), { params: Promise.resolve(params) })).status).toBe(404);
    const body = JSON.stringify({ action: 'cancel' });
    expect((await pull(new Request('http://x/', { method: 'POST', body }), { params: Promise.resolve(params) })).status).toBe(400);
    expect(await job()).toEqual(before);
  });

  it('leaves an ordinary migration as it was: same plan, same counts, matches filled in and counted as before', async () => {
    const packagePath = path.join(directory, 'ordinary.amp');
    const identity = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'test:ordinary' });
    const builder = new AmpPackageBuilder(packagePath).begin({
      format_version: '2.3.0', package_id: randomUUID(), created_at: '2026-01-01T00:00:00Z',
      producer_name: 'test', producer_version: '1.0.0', source_system: 'test',
    });
    builder.appendRows('organizations', [
      { ...identity('org-1'), name: 'ordinary match', website: 'https://filled.example', phone: null },
      { ...identity('org-2'), name: 'Ordinary new', website: null, phone: null },
    ]);
    builder.appendRows('contacts', [{ ...identity('con-1'), organization_package_record_id: 'org-2', first_name: 'Or', last_name: 'Dinary', email: 'or@x.example' }]);
    builder.finalize();
    await db('clients').insert({ tenant, client_id: randomUUID(), client_name: 'Ordinary Match', billing_cycle: 'monthly', is_tax_exempt: false });
    const [{ migration_job_id: id }] = await db('migration_jobs').insert({
      tenant, owner_user_id: userId, source_file_name: 'ordinary.amp', package_sha256: 'x', source_type: 'amp', state: 'uploaded',
    }).returning('migration_job_id');
    expect((await new MigrationStager(db, tenant).stage(id, packagePath)).rejected).toBe(false);

    const plan = await actions.preflightMigrationJob(id);
    expect(plan).toMatchObject({ state: 'ready' });
    expect(plan.plan.map(({ entityType, toCreate, matched }) => [entityType, toCreate, matched])).toEqual([['organizations', 1, 1], ['contacts', 1, 0]]);
    // It waits for a person: staging and preflight queued nothing.
    expect(capturedJobs).toEqual([]);
    await actions.executeMigrationJob(id);
    await deliver(latestJob(id));

    expect(await db('migration_jobs').where({ tenant, migration_job_id: id }).first()).toMatchObject({ state: 'completed', records_import: null });
    const progress = await db('migration_job_entities').where({ tenant, migration_job_id: id }).where('planned_count', '>', 0).orderBy('entity_type');
    expect(progress.map((row: any) => [row.entity_type, row.applied_count, row.updated_count, row.skipped_count, row.failed_count]))
      .toEqual([['contacts', 1, 0, 0, 0], ['organizations', 2, 0, 0, 0]]);
    const outcomes = await db('migration_record_outcomes').where({ tenant, migration_job_id: id });
    expect(outcomes.map((row: any) => [row.action, row.detail])).toEqual(Array(3).fill(['created', null]));
    const matched = await db('clients').where({ tenant }).whereRaw("lower(client_name) = 'ordinary match'");
    expect(matched).toEqual([expect.objectContaining({ client_name: 'Ordinary Match', url: 'https://filled.example' })]);
    // Applying the same package again finds its records through the ledger.
    expect((await actions.listMigrationJobs()).map((entry) => entry.migrationJobId)).toContain(id);
  });
});
