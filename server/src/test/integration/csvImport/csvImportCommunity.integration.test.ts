/**
 * Community Edition path: the registered `csv-import` handler under the real pg-boss runner, inside this
 * process, started through the same enqueue seam the server actions use.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { queueCsvImport, readCsvImport } from '../../../../test-utils/csvImportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { registerJobEnqueuer } from '@alga-psa/core';
import { getCsvImportRun } from '@alga-psa/shared/lib/csvImport/runStore';
import { JobHandlerRegistry } from '../../../lib/jobs/jobHandlerRegistry';
import { registerAllJobHandlers } from '../../../lib/jobs/registerAllHandlers';
import { PgBossJobRunner } from '../../../lib/jobs/runners/PgBossJobRunner';

// CSV_IMPORT_MEASURE_ROWS=20000 turns this into the event-loop measurement in the plan folder.
const ROWS = Number(process.env.CSV_IMPORT_MEASURE_ROWS || 120);
const TIMEOUT = ROWS > 1000 ? 3_600_000 : 120_000;

let db: Knex;
let runner: PgBossJobRunner;
let tenant: string;
let userId: string;

beforeAll(async () => {
  db = await createTestDbConnection();
  tenant = await createTenant(db, 'CSV community');
  userId = await createUser(db, tenant);
  await grantUserPermissions(db, tenant, userId, [
    { resource: 'client', action: 'create' }, { resource: 'client', action: 'update' }, { resource: 'tag', action: 'create' },
  ]);
  await registerAllJobHandlers({ jobService: {} as any, storageService: {} as any, includeEnterprise: false });
  const { DB_HOST, DB_PORT, DB_NAME_SERVER, DB_USER_ADMIN, DB_PASSWORD_ADMIN } = process.env;
  runner = await PgBossJobRunner.create({
    connectionString: `postgres://${DB_USER_ADMIN}:${encodeURIComponent(DB_PASSWORD_ADMIN ?? 'postpass123')}@${DB_HOST}:${DB_PORT}/${DB_NAME_SERVER}`,
  });
  await runner.registerHandler(JobHandlerRegistry.getConfig('csv-import')!);
  registerJobEnqueuer(async (jobName, data) => {
    const { jobId, externalId } = await runner.scheduleJob(jobName, data as never);
    return { jobId, scheduledJobId: externalId ?? null };
  });
}, 900_000);

afterAll(async () => {
  await runner?.stop();
  PgBossJobRunner.reset();
  await db?.destroy();
});

it('imports under pg-boss while this process stays responsive', async () => {
  const importRunId = await queueCsvImport(db, {
    tenant, userId, entityType: 'clients',
    rows: Array.from({ length: ROWS }, (_, index) => ({
      client_name: `Community ${index}`, website: `https://c${index}.example`, notes: 'n', email: `c${index}@x.example`, phone_number: '+12125550107',
      address_line1: `${index} Main St`, city: 'Town', country: 'United States', client_since: '2015-03-01', tags: 'Imported',
    })),
  });
  expect((await getCsvImportRun(db, tenant, importRunId))!.job_id).toBeTruthy();

  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const started = Date.now();
  await vi.waitFor(async () => {
    expect((await getCsvImportRun(db, tenant, importRunId))!.state).toBe('completed');
  }, { timeout: TIMEOUT - 10_000, interval: 250 });
  delay.disable();

  const { run } = await readCsvImport(db, tenant, importRunId);
  expect(run).toMatchObject({ created_count: ROWS, failed_count: 0 });
  await vi.waitFor(async () => {
    expect((await db('jobs').where({ tenant, job_id: run.job_id }).first()).status).toBe('completed');
  }, { timeout: 10_000 });
  const ms = (nanoseconds: number) => Math.round(nanoseconds / 1e5) / 10;
  const report = {
    rows: ROWS, seconds: Math.round((Date.now() - started) / 1000), rssMb: Math.round(process.memoryUsage().rss / 1048576),
    eventLoopDelayMs: { mean: ms(delay.mean), p50: ms(delay.percentile(50)), p99: ms(delay.percentile(99)), p999: ms(delay.percentile(99.9)), max: ms(delay.max) },
  };
  if (process.env.CSV_IMPORT_MEASURE_ROWS) process.stderr.write(`CSV_IMPORT_MEASUREMENT ${JSON.stringify(report)}\n`);
  // A generous ceiling for a shared CI host: a request must never wait behind a whole batch.
  expect(report.eventLoopDelayMs.p99).toBeLessThan(250);
}, TIMEOUT);
