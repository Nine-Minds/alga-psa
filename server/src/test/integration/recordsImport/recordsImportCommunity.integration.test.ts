/**
 * Community Edition path: the registered migration handlers under the real pg-boss runner, inside this process. One
 * call starts the import; preparation and apply follow by themselves.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { readImport, startImport, useDirectDatabaseEndpoint } from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { registerJobRunnerAccessor } from '@alga-psa/jobs/runner';
import { JobHandlerRegistry } from '../../../lib/jobs/jobHandlerRegistry';
import { registerAllJobHandlers } from '../../../lib/jobs/registerAllHandlers';
import { PgBossJobRunner } from '../../../lib/jobs/runners/PgBossJobRunner';

// RECORDS_IMPORT_MEASURE_ROWS=20000 turns this into the event-loop measurement in the plan folder.
const ROWS = Number(process.env.RECORDS_IMPORT_MEASURE_ROWS || 120);
const TIMEOUT = ROWS > 1000 ? 3_600_000 : 120_000;

let db: Knex;
let runner: PgBossJobRunner;
let tenant: string;
let userId: string;

beforeAll(async () => {
  db = await createTestDbConnection();
  useDirectDatabaseEndpoint();
  tenant = await createTenant(db, 'CSV community');
  userId = await createUser(db, tenant);
  await grantUserPermissions(db, tenant, userId, [
    { resource: 'client', action: 'read' }, { resource: 'client', action: 'create' }, { resource: 'client', action: 'update' }, { resource: 'tag', action: 'create' },
  ]);
  await registerAllJobHandlers({ jobService: {} as any, storageService: {} as any, includeEnterprise: false });
  const { DB_HOST, DB_PORT, DB_NAME_SERVER, DB_USER_ADMIN, DB_PASSWORD_ADMIN } = process.env;
  runner = await PgBossJobRunner.create({
    connectionString: `postgres://${DB_USER_ADMIN}:${encodeURIComponent(DB_PASSWORD_ADMIN ?? 'postpass123')}@${DB_HOST}:${DB_PORT}/${DB_NAME_SERVER}`,
  });
  for (const name of ['migration_prepare', 'migration_apply']) await runner.registerHandler(JobHandlerRegistry.getConfig(name)!);
  registerJobRunnerAccessor(async () => runner as any);
}, 900_000);

afterAll(async () => {
  await runner?.stop();
  PgBossJobRunner.reset();
  await db?.destroy();
});

it('imports under pg-boss while this process stays responsive', async () => {
  const migrationJobId = await startImport(db, {
    tenant, userId, recordType: 'clients',
    rows: Array.from({ length: ROWS }, (_, index) => ({
      client_name: `Community ${index}`, website: `https://c${index}.example`, notes: 'n', email: `c${index}@x.example`, phone_number: '+12125550107',
      address_line1: `${index} Main St`, city: 'Town', country: 'United States', client_since: '2015-03-01', tags: 'Imported',
    })),
  });

  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const started = Date.now();
  await vi.waitFor(async () => {
    expect((await db('migration_jobs').where({ tenant, migration_job_id: migrationJobId }).first()).state).toBe('completed');
  }, { timeout: TIMEOUT - 10_000, interval: 250 });
  delay.disable();

  const { job, counts } = await readImport(db, tenant, migrationJobId);
  expect(counts).toEqual({ planned: ROWS, created: ROWS, updated: 0, skipped: 0, failed: 0 });
  const mappedClients = await db('tag_mappings as tm')
    .join('tag_definitions as td', function () {
      this.on('td.tag_id', 'tm.tag_id').andOn('td.tenant', 'tm.tenant');
    })
    .where({ 'tm.tenant': tenant, 'tm.tagged_type': 'client', 'td.tag_text': 'Imported' })
    .pluck('tm.tagged_id');
  expect(new Set(mappedClients).size).toBe(ROWS);
  const persisted = await db('clients').where({ tenant }).whereIn('client_id', mappedClients).count('client_id as count').first();
  expect(Number(persisted?.count)).toBe(ROWS);
  await vi.waitFor(async () => {
    expect((await db('jobs').where({ tenant, job_id: job.job_id }).first()).status).toBe('completed');
  }, { timeout: 10_000 });
  const ms = (nanoseconds: number) => Math.round(nanoseconds / 1e5) / 10;
  const report = {
    rows: ROWS, seconds: Math.round((Date.now() - started) / 1000), rssMb: Math.round(process.memoryUsage().rss / 1048576),
    eventLoopDelayMs: { mean: ms(delay.mean), p50: ms(delay.percentile(50)), p99: ms(delay.percentile(99)), p999: ms(delay.percentile(99.9)), max: ms(delay.max) },
  };
  if (process.env.RECORDS_IMPORT_MEASURE_ROWS) process.stderr.write(`RECORDS_IMPORT_MEASUREMENT ${JSON.stringify(report)}\n`);
  // A generous ceiling for a shared CI host: a request must never wait behind a whole batch.
  expect(report.eventLoopDelayMs.p99).toBeLessThan(250);
}, TIMEOUT);
