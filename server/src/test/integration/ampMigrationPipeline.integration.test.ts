import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';

import { StorageService } from '@alga-psa/storage/StorageService';
import { getUploadPolicy, validateSystemArtifact } from '@alga-psa/storage/config/storage';
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { withPackageFile } from '@alga-psa/jobs/lib/migrations/packageFile';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { isResponseStateTrackingEnabled } from '@alga-psa/shared/lib/tickets/responseState';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { convertSpreadsheets, inferSpreadsheetMapping } from '@alga-psa/migration-connectors/csv';
import { buildSamplePackage, sampleEntityRows } from '@alga-psa/migration-sdk';
import { runSearchPage } from '@alga-psa/search/query';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { ticketIndexer } from '@alga-psa/search/indexers/ticket';
import { AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY, type AmpPackageRows } from '@alga-psa/migration-spec';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { loadMigrationConfigurationOptions } from '../../lib/migrations/migrationActions';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import { TicketService } from '../../lib/api/services/TicketService';
import { recordSourceTicketNumber } from '../../lib/migrations/appliers/carriedHistory';
import { ApplierContext } from '../../lib/migrations/appliers/context';
import { MigrationReportService } from '../../lib/migrations/MigrationReportService';
import { spreadsheetImportNamespace } from '@alga-psa/jobs/lib/migrations/spreadsheetNamespace';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';

vi.unmock('redis');

const HOOK_TIMEOUT = 180_000;

const ALL_ENTITY_TYPES = [
  'organizations',
  'locations',
  'contacts',
  'tickets',
  'ticket_comments',
  'assets',
] as const;

type ColumnInfoMap = Record<string, unknown>;

type Fixture = {
  tenantId: string;
  ownerUserId: string;
  clientId: string;
  boardId: string;
  statusOpenId: string;
  statusClosedId: string;
  priorityId: string;
};

let db: Knex;
const tenantsToCleanup = new Set<string>();
let packageDir: string;
let tenantColumns: ColumnInfoMap;
let userColumns: ColumnInfoMap;
let boardColumns: ColumnInfoMap;
let clientColumns: ColumnInfoMap;
let statusColumns: ColumnInfoMap;
let priorityColumns: ColumnInfoMap;

function hasColumn(columns: ColumnInfoMap, columnName: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns, columnName);
}

function tenantTable(tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function tenantRows() {
  return tenantDb(db, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

function schemaTable(table: string) {
  return tenantDb(db, '__test_schema__')
    .unscoped(table, 'columnInfo reads schema metadata, not tenant rows');
}

async function cleanupTenant(tenantId: string): Promise<void> {
  // Ledger first: identity mappings FK migration_jobs without cascade; the
  // rest of the migration_* rows cascade off migration_jobs.
  await tenantTable(tenantId, 'migration_identity_mappings').del();
  await tenantTable(tenantId, 'migration_jobs').del();
  await tenantTable(tenantId, 'asset_type_registry').del();
  await tenantTable(tenantId, 'vendor_products').del();
  await tenantTable(tenantId, 'product_inventory_settings').del();
  await tenantTable(tenantId, 'vendors').del();
  await tenantTable(tenantId, 'service_prices').del();
  await tenantTable(tenantId, 'service_catalog').del();
  await tenantTable(tenantId, 'service_types').del();
  await tenantTable(tenantId, 'default_billing_settings').del();
  // Domain rows, children before parents.
  await tenantTable(tenantId, 'asset_history').del();
  await tenantTable(tenantId, 'assets').del();
  await tenantTable(tenantId, 'asset_statuses').del();
  await tenantTable(tenantId, 'comments').del();
  await tenantTable(tenantId, 'comment_threads').del();
  await tenantTable(tenantId, 'collaboration_actor_references').del();
  await tenantTable(tenantId, 'external_entity_links').del();
  await tenantTable(tenantId, 'ticket_audit_logs').del();
  await tenantTable(tenantId, 'tickets').del();
  await tenantTable(tenantId, 'next_number').del();
  await tenantTable(tenantId, 'contact_phone_numbers').del();
  await tenantTable(tenantId, 'contact_locations').del();
  await tenantTable(tenantId, 'contact_additional_email_addresses').del();
  await tenantTable(tenantId, 'contacts').del();
  await tenantTable(tenantId, 'client_locations').del();
  await tenantTable(tenantId, 'statuses').del();
  await tenantTable(tenantId, 'priorities').del();
  await tenantTable(tenantId, 'board_close_rules').del();
  await tenantTable(tenantId, 'boards').del();
  // ClientModel.createClient scaffolds billing/tax defaults per client.
  await tenantTable(tenantId, 'client_tax_settings').del();
  await tenantTable(tenantId, 'client_tax_rates').del();
  await tenantTable(tenantId, 'tax_rates').del();
  await tenantTable(tenantId, 'tax_regions').del();
  await tenantTable(tenantId, 'client_contracts').del();
  await tenantTable(tenantId, 'contracts').del();
  await tenantTable(tenantId, 'client_billing_profiles').del();
  await tenantTable(tenantId, 'clients').del();
  await tenantTable(tenantId, 'job_details').del();
  await tenantTable(tenantId, 'jobs').del();
  // The owner's `contact:create` grant (the applier creates contacts as the user who started the run).
  await tenantTable(tenantId, 'user_roles').del();
  await tenantTable(tenantId, 'role_permissions').del();
  await tenantTable(tenantId, 'permissions').del();
  await tenantTable(tenantId, 'roles').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

/**
 * Exercise the current EE background path without a running app server.
 * Temporal uses a private namespace and task queue for this test. The activity
 * and server subscriber use a disposable Redis container with a unique event
 * stream prefix/group. Redis is a separate instance because the publisher also
 * writes MAINTENANCE_JOB_REQUESTED to the global workflow stream; a prefix alone
 * would leave that stream visible to consumers in another worktree.
 */
async function applyMigrationThroughIsolatedTemporalAndEventBus(
  fixture: Fixture,
  migrationJobId: string,
): Promise<void> {
  const isolatedToken = uuidv4().replaceAll('-', '');
  const containerName = `amp-2567-redis-${isolatedToken.slice(0, 12)}`;
  const envNames = [
    'REDIS_HOST',
    'REDIS_PORT',
    'REDIS_PREFIX',
    'REDIS_EVENT_STREAM_PREFIX',
    'REDIS_EVENT_CONSUMER_GROUP',
    'REDIS_PASSWORD',
    'redis_password',
    'SECRET_READ_CHAIN',
  ] as const;
  const priorEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  let redisContainerId: string | undefined;
  let environment: TestWorkflowEnvironment | undefined;
  let temporalWorker: { shutdown(): Promise<void> } | undefined;
  let temporalRunner: { stop(): Promise<void> } | undefined;
  let eventBus: { close(): Promise<void> } | undefined;
  let unregisterMaintenanceSubscriber: (() => Promise<void>) | undefined;
  let resetTemporalRunner: (() => void) | undefined;
  let clearServerRegistry: (() => void) | undefined;

  try {
    // The server Vitest project routes Redis to a non-connecting stub by
    // default. This end-to-end forwarding check needs the actual client and an
    // isolated Redis instance, so opt this dynamic module graph back into Redis.
    vi.resetModules();
    // Docker chooses an unused host port. This Redis instance and its global
    // workflow stream are private to this test run, so no shared worker can
    // claim the forwarded request.
    redisContainerId = execFileSync('docker', [
      'run', '--detach', '--rm', '--name', containerName,
      '--publish', '127.0.0.1::6379',
      'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no',
    ], { encoding: 'utf8' }).trim();
    const portMapping = execFileSync('docker', ['port', redisContainerId, '6379/tcp'], {
      encoding: 'utf8',
    }).trim().split('\n')[0];
    const port = portMapping?.match(/:(\d+)$/)?.[1];
    if (!port) throw new Error(`Could not read isolated Redis host port from: ${portMapping}`);

    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = port;
    process.env.REDIS_PREFIX = `amp-2567-${isolatedToken}:`;
    process.env.REDIS_EVENT_STREAM_PREFIX = `event-stream-${isolatedToken}:`;
    process.env.REDIS_EVENT_CONSUMER_GROUP = `amp-2567-${isolatedToken}`;
    process.env.REDIS_PASSWORD = '';
    process.env.redis_password = '';
    process.env.SECRET_READ_CHAIN = 'env';

    // Load the separately deployed worker as a runtime test fixture, just like
    // workflowsPath below. A package import here makes Nx build the EE worker
    // as a CE server dependency (and creates a worker -> server -> worker cycle).
    const workerActivitiesPath = fileURLToPath(new URL(
      '../../../../ee/temporal-workflows/src/activities/job-activities.ts',
      import.meta.url,
    ));
    const [
      workerActivities,
      { TestWorkflowEnvironment: TemporalEnvironment },
      { Worker: TemporalWorker },
      { TemporalJobRunner },
      { registerAllJobHandlers },
      { JobHandlerRegistry },
      maintenanceSubscriber,
      eventBusPackage,
    ] = await Promise.all([
      import(workerActivitiesPath),
      import('@temporalio/testing'),
      import('@temporalio/worker'),
      import('@alga-psa/jobs/runners/TemporalJobRunner'),
      import('../../lib/jobs/registerAllHandlers'),
      import('../../lib/jobs/jobHandlerRegistry'),
      import('../../lib/eventBus/subscribers/maintenanceJobSubscriber'),
      import('@alga-psa/event-bus'),
    ]);

    clearServerRegistry = () => JobHandlerRegistry.clear();
    resetTemporalRunner = () => TemporalJobRunner.reset();
    unregisterMaintenanceSubscriber = maintenanceSubscriber.unregisterMaintenanceJobSubscriber;

    // Populate the real server registry through its production registration
    // function, including the registered migration_apply wrapper.
    JobHandlerRegistry.clear();
    await registerAllJobHandlers({
      jobService: {} as never,
      storageService: {} as never,
      includeEnterprise: true,
      force: true,
    });
    const migrationHandler = JobHandlerRegistry.get('migration_apply');
    expect(migrationHandler).toBeDefined();

    // Register the exact branch activity and run it on an isolated Temporal
    // namespace/queue, rather than calling the activity or server handler
    // directly from the test.
    await workerActivities.initializeJobHandlersForWorker();
    const namespace = `amp-2567-${isolatedToken.slice(0, 24)}`;
    const taskQueue = `amp-2567-${isolatedToken.slice(0, 24)}`;
    environment = await TemporalEnvironment.createLocal({
      server: {
        namespace,
        executable: { type: 'cached-download', version: 'v1.5.1' },
      },
    });
    temporalRunner = await TemporalJobRunner.create({
      address: environment.address,
      namespace: environment.namespace,
      taskQueue,
    });
    temporalRunner.registerHandler(migrationHandler!.config);
    await temporalRunner.start();

    await maintenanceSubscriber.registerMaintenanceJobSubscriber();
    eventBus = eventBusPackage.getEventBus();

    const queuedAt = new Date().toISOString();
    await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
      .update({ state: 'queued', queued_at: queuedAt });
    const scheduled = await temporalRunner.scheduleJob('migration_apply', {
      tenantId: fixture.tenantId,
      userId: fixture.ownerUserId,
      migrationJobId,
      migrationQueuedAt: queuedAt,
    });
    if (!scheduled.externalId) throw new Error('Temporal schedule did not return its workflow ID');

    const workflowsPath = fileURLToPath(new URL(
      '../../../../ee/temporal-workflows/src/workflows/generic-job-workflow.ts',
      import.meta.url,
    ));
    temporalWorker = await TemporalWorker.create({
      connection: environment.nativeConnection,
      namespace: environment.namespace,
      taskQueue,
      workflowsPath,
      activities: {
        executeJobHandler: workerActivities.executeJobHandler,
        updateJobStatus: workerActivities.updateJobStatus,
        createJobDetail: workerActivities.createJobDetail,
      },
    });
    const workflowResult = await temporalWorker.runUntil(
      environment.client.workflow.getHandle(scheduled.externalId).result(),
    );
    expect(workflowResult.success).toBe(true);

    const jobService = await (await import('../../services/job.service')).JobService.create();
    const forwardedExecution = await jobService.getForwardedJobExecution(scheduled.jobId, fixture.tenantId);
    expect(forwardedExecution).toMatchObject({ status: 'completed' });
    expect(forwardedExecution?.executionId).toEqual(expect.any(String));
    // A delayed completion from a prior Temporal run must not replace the newer
    // run's persisted outcome. This uses the same real JobService persistence
    // path as the live subscriber above.
    await expect(jobService.recordForwardedJobOutcome(
      scheduled.jobId,
      fixture.tenantId,
      'late-prior-run',
      { status: 'failed', error: 'late delivery' },
    )).resolves.toBe(false);
    await expect(jobService.getForwardedJobExecution(scheduled.jobId, fixture.tenantId))
      .resolves.toMatchObject(forwardedExecution!);

    // Event publication is durable but asynchronous relative to the Temporal
    // activity. Wait for the real subscriber + migration handler to reach a
    // terminal state, failing early if the subscriber records an error.
    const deadline = Date.now() + 60_000;
    let appliedJob: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      appliedJob = await tenantTable(fixture.tenantId, 'migration_jobs')
        .where({ migration_job_id: migrationJobId })
        .first();
      if (appliedJob?.state === 'completed') break;
      if (appliedJob?.state === 'failed' || appliedJob?.state === 'blocked') {
        throw new Error(`Forwarded migration ended in ${String(appliedJob.state)}: ${String(appliedJob.error ?? '')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(appliedJob?.state).toBe('completed');
  } finally {
    if (unregisterMaintenanceSubscriber) {
      await unregisterMaintenanceSubscriber().catch(() => undefined);
    }
    if (eventBus) await eventBus.close().catch(() => undefined);
    if (temporalRunner) await temporalRunner.stop().catch(() => undefined);
    if (resetTemporalRunner) resetTemporalRunner();
    if (environment) await environment.teardown().catch(() => undefined);
    if (clearServerRegistry) clearServerRegistry();
    vi.resetModules();
    if (redisContainerId) {
      execFileSync('docker', ['stop', redisContainerId], { stdio: 'ignore' });
    }
    for (const name of envNames) {
      const oldValue = priorEnv[name];
      if (oldValue === undefined) delete process.env[name];
      else process.env[name] = oldValue;
    }
  }
}

async function createFixture(): Promise<Fixture> {
  const tenantId = uuidv4();
  const ownerUserId = uuidv4();
  const clientId = uuidv4();
  const boardId = uuidv4();
  const statusOpenId = uuidv4();
  const statusClosedId = uuidv4();
  const priorityId = uuidv4();

  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `Tenant ${tenantId.slice(0, 8)}` }
      : { client_name: `Tenant ${tenantId.slice(0, 8)}` }),
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
    ...(hasColumn(tenantColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(tenantColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: ownerUserId,
    username: `owner-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    ...(hasColumn(userColumns, 'role') ? { role: 'admin' } : {}),
    ...(hasColumn(userColumns, 'email') ? { email: `owner-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn(userColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(userColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  // Contacts are created through the contact create command as the user who started the run, so the owner
  // holds `contact:create` like an operator who can create contacts by hand.
  await grantUserPermissions(db, tenantId, ownerUserId, [{ resource: 'contact', action: 'create' }]);

  // ClientModel.createClient links each new client to the tenant's first
  // active tax rate; without one it falls into a legacy default-rate insert
  // that no longer matches the tax_rates schema. Seed a real rate.
  await tenantTable(tenantId, 'tax_regions').insert({
    tenant: tenantId,
    region_code: 'US-TEST',
    region_name: 'Test Region',
    is_active: true,
  });
  await tenantTable(tenantId, 'tax_rates').insert({
    tenant: tenantId,
    tax_rate_id: uuidv4(),
    tax_percentage: 0,
    region_code: 'US-TEST',
    description: 'Test default rate',
    start_date: '2020-01-01',
    is_active: true,
  });

  await tenantTable(tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `Fixture Client ${tenantId.slice(0, 8)}`,
    ...(hasColumn(clientColumns, 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn(clientColumns, 'billing_cycle') ? { billing_cycle: 'monthly' } : {}),
    ...(hasColumn(clientColumns, 'is_tax_exempt') ? { is_tax_exempt: false } : {}),
    ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenantId, 'boards').insert({
    tenant: tenantId,
    board_id: boardId,
    board_name: 'Migrated Tickets',
    ...(hasColumn(boardColumns, 'description') ? { description: 'AMP target board' } : {}),
    ...(hasColumn(boardColumns, 'display_order') ? { display_order: 10 } : {}),
    ...(hasColumn(boardColumns, 'is_default') ? { is_default: true } : {}),
    ...(hasColumn(boardColumns, 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn(boardColumns, 'is_active') ? { is_active: true } : {}),
    ...(hasColumn(boardColumns, 'category_type') ? { category_type: 'custom' } : {}),
    ...(hasColumn(boardColumns, 'priority_type') ? { priority_type: 'custom' } : {}),
    ...(hasColumn(boardColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(boardColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenantId, 'priorities').insert({
    tenant: tenantId,
    priority_id: priorityId,
    priority_name: 'High',
    ...(hasColumn(priorityColumns, 'item_type') ? { item_type: 'ticket' } : {}),
    ...(hasColumn(priorityColumns, 'order_number') ? { order_number: 10 } : {}),
    ...(hasColumn(priorityColumns, 'color') ? { color: '#EF4444' } : {}),
    ...(hasColumn(priorityColumns, 'created_by') ? { created_by: ownerUserId } : {}),
    ...(hasColumn(priorityColumns, 'updated_by') ? { updated_by: ownerUserId } : {}),
    ...(hasColumn(priorityColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(priorityColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenantId, 'statuses').insert({
    tenant: tenantId,
    status_id: statusOpenId,
    ...(hasColumn(statusColumns, 'board_id') ? { board_id: boardId } : {}),
    name: 'Open',
    ...(hasColumn(statusColumns, 'status_type') ? { status_type: 'ticket' } : {}),
    ...(hasColumn(statusColumns, 'item_type') ? { item_type: 'ticket' } : {}),
    is_closed: false,
    is_default: true,
    order_number: 10,
    created_by: ownerUserId,
    ...(hasColumn(statusColumns, 'is_custom') ? { is_custom: true } : {}),
    ...(hasColumn(statusColumns, 'standard_status_id') ? { standard_status_id: null } : {}),
    ...(hasColumn(statusColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(statusColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  // A closed status, so a ticket that was already closed in the source system
  // can be imported as closed and keep its closure time.
  await tenantTable(tenantId, 'statuses').insert({
    tenant: tenantId,
    status_id: statusClosedId,
    ...(hasColumn(statusColumns, 'board_id') ? { board_id: boardId } : {}),
    name: 'Closed',
    ...(hasColumn(statusColumns, 'status_type') ? { status_type: 'ticket' } : {}),
    ...(hasColumn(statusColumns, 'item_type') ? { item_type: 'ticket' } : {}),
    is_closed: true,
    is_default: false,
    order_number: 90,
    created_by: ownerUserId,
    ...(hasColumn(statusColumns, 'is_custom') ? { is_custom: true } : {}),
    ...(hasColumn(statusColumns, 'standard_status_id') ? { standard_status_id: null } : {}),
    ...(hasColumn(statusColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(statusColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  // The asset applier resolves an imported status against this registry and
  // falls back to `active`; a tenant built straight in SQL has no rows unless
  // the fixture puts them there.
  await tenantTable(tenantId, 'asset_statuses').insert([
    { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0 },
    { tenant: tenantId, slug: 'inactive', label: 'Inactive', kind: 'undeployable', is_builtin: true, is_active: true, display_order: 3 },
  ]);

  return { tenantId, ownerUserId, clientId, boardId, statusOpenId, statusClosedId, priorityId };
}

async function createJob(fixture: Fixture): Promise<string> {
  const migrationJobId = uuidv4();
  await tenantTable(fixture.tenantId, 'migration_jobs').insert({
    tenant: fixture.tenantId,
    migration_job_id: migrationJobId,
    owner_user_id: fixture.ownerUserId,
    source_file_name: 'test.amp',
    package_sha256: 'test',
    state: 'inspecting',
  });
  return migrationJobId;
}

function fullConfiguration(fixture: Fixture): MigrationJobConfiguration {
  return {
    defaultClientId: fixture.clientId,
    tickets: {
      boardId: fixture.boardId,
      statusMapping: { Open: fixture.statusOpenId, Closed: fixture.statusClosedId },
      priorityMapping: { High: fixture.priorityId },
      defaultRequesterClientId: fixture.clientId,
    },
    assets: {
      // 'Firewall' maps to the built-in network_device slug, which
      // isBuiltinAssetTypeSlug accepts without an asset_type_registry row.
      assetTypeMapping: { Firewall: 'network_device' },
    },
  };
}

async function configureJob(
  fixture: Fixture,
  migrationJobId: string,
  configuration: MigrationJobConfiguration
): Promise<void> {
  await tenantTable(fixture.tenantId, 'migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .update({ configuration: JSON.stringify(configuration) });
}

/** The original six-entity sample; products need a service type, so they have their own tests. */
function legacySampleRows(): AmpPackageRows {
  const rows = sampleEntityRows();
  delete rows.products;
  delete rows.vendor_products;
  return rows;
}

function buildPackage(name: string, rows: AmpPackageRows = legacySampleRows()): string {
  const packagePath = path.join(packageDir, `${name}-${uuidv4().slice(0, 8)}.amp`);
  buildSamplePackage(packagePath, {}, rows);
  return packagePath;
}

async function stagedCountsByEntity(
  tenantId: string,
  migrationJobId: string
): Promise<Record<string, number>> {
  const rows = await tenantTable(tenantId, 'migration_staged_records')
    .where({ migration_job_id: migrationJobId })
    .groupBy('entity_type')
    .select('entity_type')
    .count({ count: '*' });
  return Object.fromEntries(rows.map((row: any) => [row.entity_type, Number(row.count)]));
}

async function stageAndConfigure(fixture: Fixture, packagePath: string): Promise<string> {
  const migrationJobId = await createJob(fixture);
  const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
  expect(staging.rejected).toBe(false);
  await configureJob(fixture, migrationJobId, fullConfiguration(fixture));
  return migrationJobId;
}

async function migratedClientId(tenantId: string): Promise<string> {
  const acme = await tenantTable(tenantId, 'clients')
    .where({ client_name: 'Acme Managed Networks' })
    .first();
  expect(acme).toBeDefined();
  return acme.client_id;
}

describe('AMP migration pipeline integration', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    packageDir = fs.mkdtempSync(path.join(os.tmpdir(), `amp-pipeline-${process.env.TEST_DB_NAME ?? 'test'}-`));
    tenantColumns = await schemaTable('tenants').columnInfo();
    userColumns = await schemaTable('users').columnInfo();
    boardColumns = await schemaTable('boards').columnInfo();
    clientColumns = await schemaTable('clients').columnInfo();
    statusColumns = await schemaTable('statuses').columnInfo();
    priorityColumns = await schemaTable('priorities').columnInfo();
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    for (const tenantId of tenantsToCleanup) {
      await cleanupTenant(tenantId);
      tenantsToCleanup.delete(tenantId);
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (packageDir) {
      fs.rmSync(packageDir, { recursive: true, force: true });
    }
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('T021 stages through the native worker prepare entry with identical rows and validation', async () => {
    const fixture = await createFixture();
    const packagePath = buildPackage('native-staging-mc3');
    const baselineId = await createJob(fixture);
    const baseline = await new MigrationStager(db, fixture.tenantId).stage(baselineId, packagePath);
    await runWithTenant(fixture.tenantId, async () => {
      const stored = await StorageService.uploadStream(fixture.tenantId, fs.createReadStream(packagePath), 'native-staging-mc3.amp', {
        size: fs.statSync(packagePath).size, mime_type: 'application/vnd.alga.amp+zip', uploaded_by_id: fixture.ownerUserId, origin: 'system-artifact',
      });
      const jobId = await createJob(fixture);
      try {
        await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).update({ state: 'uploaded', source_type: 'amp', source_file_id: stored.file_id, source_file_ids: JSON.stringify([stored.file_id]) });
        await handleMigrationPrepareJob(uuidv4(), { tenantId: fixture.tenantId, userId: fixture.ownerUserId, migrationJobId: jobId });
        const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).first();
        expect(job.state).toBe('needs_configuration');
        expect(await stagedCountsByEntity(fixture.tenantId, jobId)).toEqual(baseline.stagedCounts);
        const records = (id: string) => tenantTable(fixture.tenantId, 'migration_staged_records').where({ migration_job_id: id }).select('entity_type', 'package_record_id', 'payload').orderBy(['entity_type', 'package_record_id']);
        expect(await records(jobId)).toEqual(await records(baselineId));
        expect(typeof job.manifest === 'string' ? JSON.parse(job.manifest) : job.manifest).toEqual(baseline.validation.manifest);
        await handleMigrationPrepareJob(uuidv4(), { tenantId: fixture.tenantId, userId: fixture.ownerUserId, migrationJobId: jobId });
        expect(await records(jobId)).toEqual(await records(baselineId));
      } finally {
        await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).update({ source_file_id: null });
        await StorageService.deleteFile(stored.file_id, fixture.ownerUserId);
      }
    });
  }, 180_000);

  it.runIf(process.env.AMP_LARGE_PACKAGE_DB_TEST === '1')('T018 stores and stages a converted package beyond the former size and row caps', async () => {
    const fixture = await createFixture();
    const source = path.join(packageDir, 'large-mc3.csv');
    const outputPath = path.join(packageDir, 'large-mc3.amp');
    const out = fs.createWriteStream(source);
    out.write('id,name\n');
    for (let offset = 0; offset < 500_001; offset += 500) {
      const batch = Array.from({ length: Math.min(500, 500_001 - offset) }, (_, n) => `${offset + n},${'Organization '.repeat(40)}\n`).join('');
      if (!out.write(batch)) await new Promise<void>(resolve => out.once('drain', resolve));
    }
    await new Promise<void>((resolve, reject) => { out.once('error', reject); out.end(resolve); });
    const converted = await convertSpreadsheets({ outputPath, namespace: `large:${fixture.tenantId}`, sourceSystem: 'csv', files: [{ entityType: 'organizations', path: source, mapping: { id: 'source_record_id', name: 'name' } }] }, packageDir);
    expect(converted.valid).toBe(true);
    const size = fs.statSync(outputPath).size;
    const { maxFileSize } = await getUploadPolicy();
    expect(size).toBeGreaterThan(250 * 1024 * 1024);
    expect(size).toBeLessThan(maxFileSize);
    await expect(validateSystemArtifact(maxFileSize + 1)).rejects.toThrow();
    await runWithTenant(fixture.tenantId, async () => {
      const stored = await StorageService.uploadStream(fixture.tenantId, fs.createReadStream(outputPath), 'large-mc3.amp', { size, mime_type: 'application/vnd.alga.amp+zip', uploaded_by_id: fixture.ownerUserId, origin: 'system-artifact' });
      try {
        const jobId = await createJob(fixture);
        await withPackageFile(stored.file_id, packagePath => new MigrationStager(db, fixture.tenantId).stage(jobId, packagePath));
        expect(await stagedCountsByEntity(fixture.tenantId, jobId)).toEqual({ organizations: 500_001 });
        expect((await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).first()).state).toBe('needs_configuration');
      } finally { await StorageService.deleteFile(stored.file_id, fixture.ownerUserId); }
    });
  }, 900_000);

  it('stages, preflights ready, and applies every entity once', async () => {
    const fixture = await createFixture();
    const packagePath = buildPackage('happy-path');
    const migrationJobId = await createJob(fixture);

    const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
    expect(staging.rejected).toBe(false);
    expect(staging.stagedCounts).toEqual({
      organizations: 1,
      locations: 1,
      contacts: 1,
      tickets: 1,
      ticket_comments: 1,
      assets: 1,
      products: 0,
      vendor_products: 0,
    });
    expect(await stagedCountsByEntity(fixture.tenantId, migrationJobId)).toEqual({
      organizations: 1,
      locations: 1,
      contacts: 1,
      tickets: 1,
      ticket_comments: 1,
      assets: 1,
    });

    const jobAfterStaging = await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first();
    expect(jobAfterStaging.state).toBe('needs_configuration');
    expect(jobAfterStaging.package_id).toBe('amp-sample-package');

    await configureJob(fixture, migrationJobId, fullConfiguration(fixture));

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.issues).toEqual([]);
    expect(preflight.state).toBe('ready');
    expect(preflight.plan).toHaveLength(ALL_ENTITY_TYPES.length);
    expect(preflight.plan.map((entry) => entry.entityType)).toEqual(expect.arrayContaining([...ALL_ENTITY_TYPES]));
    for (const entry of preflight.plan) {
      expect(entry).toMatchObject({
        stagedCount: 1,
        toCreate: 1,
        toSkipIdentityMapped: 0,
        blocked: 0,
      });
    }

    const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(result).toEqual({ cancelled: false, created: 6, skipped: 0, failed: 0 });

    // Domain rows exist and carry the operator-configured references.
    const acmeClientId = await migratedClientId(fixture.tenantId);

    const locations = await tenantTable(fixture.tenantId, 'client_locations')
      .where({ client_id: acmeClientId });
    expect(locations).toHaveLength(1);
    expect(locations[0].location_name).toBe('Headquarters');

    const contact = await tenantTable(fixture.tenantId, 'contacts')
      .where({ email: 'jane.doe@acme.example' })
      .first();
    expect(contact).toBeDefined();
    expect(contact.full_name).toBe('Jane Doe');
    expect(contact.client_id).toBe(acmeClientId);

    const ticket = await tenantTable(fixture.tenantId, 'tickets')
      .where({ title: 'VPN drops every afternoon' })
      .first();
    expect(ticket).toBeDefined();
    expect(ticket.board_id).toBe(fixture.boardId);
    expect(ticket.status_id).toBe(fixture.statusOpenId);
    expect(ticket.priority_id).toBe(fixture.priorityId);
    expect(ticket.client_id).toBe(acmeClientId);
    expect(ticket.contact_name_id).toBe(contact.contact_name_id);

    const comments = await tenantTable(fixture.tenantId, 'comments')
      .where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].note).toBe('It happened again today at 3:10pm.');
    expect(comments[0].contact_id).toBe(contact.contact_name_id);

    const asset = await tenantTable(fixture.tenantId, 'assets')
      .where({ name: 'Edge Firewall' })
      .first();
    expect(asset).toBeDefined();
    expect(asset.asset_type).toBe('network_device');
    expect(asset.client_id).toBe(acmeClientId);
    expect(asset.serial_number).toBe('FW-0001');

    // The ledger records one identity mapping per created record...
    const mappings = await tenantTable(fixture.tenantId, 'migration_identity_mappings')
      .where({ migration_job_id: migrationJobId });
    expect(mappings).toHaveLength(6);
    const mappingByEntity = Object.fromEntries(
      mappings.map((row: any) => [row.entity_type, row])
    );
    expect(Object.keys(mappingByEntity).sort()).toEqual([...ALL_ENTITY_TYPES].sort());
    expect(mappingByEntity.organizations.target_entity_id).toBe(acmeClientId);
    expect(mappingByEntity.organizations.target_entity_type).toBe('client');
    expect(mappingByEntity.locations.target_entity_id).toBe(locations[0].location_id);
    expect(mappingByEntity.contacts.target_entity_id).toBe(contact.contact_name_id);
    expect(mappingByEntity.tickets.target_entity_id).toBe(ticket.ticket_id);
    expect(mappingByEntity.ticket_comments.target_entity_id).toBe(comments[0].comment_id);
    expect(mappingByEntity.assets.target_entity_id).toBe(asset.asset_id);

    // ...and one 'created' outcome per staged record on attempt 1.
    const outcomes = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_job_id: migrationJobId });
    expect(outcomes).toHaveLength(6);
    for (const outcome of outcomes) {
      expect(outcome.attempt).toBe(1);
      expect(outcome.action).toBe('created');
      expect(outcome.target_entity_id).toBeTruthy();
    }

    // Staging also records zero-count rows for the empty products/vendor_products tables.
    const jobEntities = await tenantTable(fixture.tenantId, 'migration_job_entities')
      .where({ migration_job_id: migrationJobId })
      .whereIn('entity_type', [...ALL_ENTITY_TYPES]);
    expect(jobEntities).toHaveLength(6);
    for (const entity of jobEntities) {
      expect(entity.state).toBe('completed');
      expect(entity.applied_count).toBe(1);
      expect(entity.failed_count).toBe(0);
    }
  }, HOOK_TIMEOUT);

  it('persists contact location and mobile phone through staging, apply and an idempotent rerun', async () => {
    const fixture = await createFixture();
    const rows = legacySampleRows();
    rows.contacts![0].phone = '+1 202 555 0100';
    rows.custom_field_values!.push({
      package_record_id: 'contact-mobile', entity_type: 'contacts',
      entity_package_record_id: 'contact-jane', field_name: 'PhoneMobile',
      value_json: JSON.stringify('+1 202 555 0101'),
    });
    const job = await stageAndConfigure(fixture, buildPackage('contact-details', rows));
    const applier = new MigrationDomainApplier(db, fixture.tenantId);
    expect((await applier.applyJob(job, fixture.ownerUserId)).failed).toBe(0);
    const contact = await tenantTable(fixture.tenantId, 'contacts').where({ email: 'jane.doe@acme.example' }).first();
    const location = await tenantTable(fixture.tenantId, 'client_locations').where({ client_id: contact.client_id }).first();
    const readDetails = async () => ({
      links: await tenantTable(fixture.tenantId, 'contact_locations').where({ contact_name_id: contact.contact_name_id }),
      phones: await tenantTable(fixture.tenantId, 'contact_phone_numbers').where({ contact_name_id: contact.contact_name_id }).orderBy('canonical_type'),
    });
    const first = await readDetails();
    expect(first.links).toEqual([expect.objectContaining({ location_id: location.location_id, is_primary: true })]);
    expect(first.phones).toEqual([
      expect.objectContaining({ phone_number: '+1 202 555 0101', canonical_type: 'mobile', is_default: false }),
      expect.objectContaining({ phone_number: '+1 202 555 0100', canonical_type: 'work', is_default: true }),
    ]);
    expect(await applier.applyJob(job, fixture.ownerUserId)).toMatchObject({ created: 0, skipped: 6, failed: 0 });
    expect(await readDetails()).toEqual(first);
  }, HOOK_TIMEOUT);

  it('loads asset-type configuration options against the migrated registry schema', async () => {
    const fixture = await createFixture();
    const migrationJobId = await createJob(fixture);
    await tenantTable(fixture.tenantId, 'asset_type_registry').insert({
      tenant: fixture.tenantId,
      slug: 'door_access',
      name: 'Door Access',
      fields_schema: JSON.stringify([]),
    });

    const options = await loadMigrationConfigurationOptions(
      tenantDb(db, fixture.tenantId),
      db,
      migrationJobId,
      fixture.tenantId,
    );

    expect(options.assetTypes).toContainEqual(expect.objectContaining({ slug: 'door_access', name: 'Door Access', isBuiltin: false, fields: [] }));
  }, HOOK_TIMEOUT);

  it('recognizes an otherwise valid AMP package with no importable records', () => {
    const packagePath = buildPackage('empty-package', {});
    expect(MigrationStager.hasImportableRecords(packagePath)).toBe(false);
  });

  it('stages a legacy asset CSV after conversion through the upload guard', async () => {
    const fixture = await createFixture();
    const inputPath = path.join(packageDir, `legacy-assets-${uuidv4()}.csv`);
    const packagePath = path.join(packageDir, `legacy-assets-${uuidv4()}.amp`);
    await fs.promises.writeFile(
      inputPath,
      'Asset Name,Asset Type,Serial Number,MAC Address\nrouter,network_device,R-1,00:11:22:33:44:55\n'
    );

    const mapping = await inferSpreadsheetMapping(inputPath, 'assets');
    const conversion = await convertSpreadsheets({
      outputPath: packagePath,
      namespace: `csv:${fixture.tenantId}`,
      sourceSystem: 'csv-upload',
      files: [{ entityType: 'assets', path: inputPath, mapping }],
    }, packageDir);

    expect(conversion.rowCounts).toEqual({ assets: 1 });
    expect(MigrationStager.hasImportableRecords(packagePath)).toBe(true);

    const migrationJobId = await createJob(fixture);
    const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
    expect(staging.rejected).toBe(false);
    expect(staging.stagedCounts).toMatchObject({ assets: 1 });
    expect(await stagedCountsByEntity(fixture.tenantId, migrationJobId)).toEqual({ assets: 1 });

    const job = await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first();
    expect(job.state).toBe('needs_configuration');
  }, HOOK_TIMEOUT);

  it('persists typed custom asset fields through isolated Temporal forwarding', async () => {
    const fixture = await createFixture();
    const fields = [
      { key: 'controller_id', label: 'Controller ID', kind: 'text', required: true },
      { key: 'door_count', label: 'Door Count', kind: 'number' },
      { key: 'installed_on', label: 'Installed On', kind: 'date' },
      { key: 'tier', label: 'Tier', kind: 'select', options: ['Gold', 'Silver'] },
      { key: 'monitored', label: 'Monitored', kind: 'boolean' },
    ];
    await tenantTable(fixture.tenantId, 'asset_type_registry').insert({
      tenant: fixture.tenantId, slug: 'door_access', name: 'Door Access', fields_schema: JSON.stringify(fields), is_builtin: false,
    });
    const inputPath = path.join(packageDir, `door-access-${uuidv4()}.csv`);
    const packagePath = path.join(packageDir, `door-access-${uuidv4()}.amp`);
    await fs.promises.writeFile(inputPath, 'Asset Name,Asset Type,Manufacturer,Model,Controller ID,Door Count,Installed On,Tier,Monitored,Notes\nFront Lobby,Door Access,Acme,DoorBox,C-2567,4,2026-09-01,gold,yes,keep out\nBlank Fields,Door Access,Acme,DoorBox,   ,   ,   ,   ,   ,blank values\n');
    const conversion = await convertSpreadsheets({
      outputPath: packagePath, namespace: `csv:${fixture.tenantId}`, sourceSystem: 'csv-upload',
      files: [{ entityType: 'assets', path: inputPath, mapping: await inferSpreadsheetMapping(inputPath, 'assets') }],
    }, packageDir);
    expect(conversion.valid).toBe(true);
    const migrationJobId = await createJob(fixture);
    const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
    expect(staging.rejected).toBe(false);
    const options = await loadMigrationConfigurationOptions(tenantDb(db, fixture.tenantId), db, migrationJobId, fixture.tenantId);
    expect(options.assetTypes.find((type) => type.slug === 'door_access')?.fields).toEqual(fields);
    expect(options.packageAssetCustomFields.map((row) => row.fieldName)).toEqual(['Controller ID', 'Door Count', 'Installed On', 'Monitored', 'Notes', 'Tier']);
    await configureJob(fixture, migrationJobId, {
      defaultClientId: fixture.clientId,
      assets: {
        assetTypeMapping: { 'Door Access': 'door_access' },
        customFieldMapping: { door_access: { 'Controller ID': 'controller_id', 'Door Count': 'door_count', 'Installed On': 'installed_on', Tier: 'tier', Monitored: 'monitored' } },
      },
    });
    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('ready');
    expect(preflight.issues.map((issue) => issue.code)).toContain('ASSET_CUSTOM_FIELD_REQUIRED_MISSING');
    const staged = await tenantTable(fixture.tenantId, 'migration_staged_records').where({ migration_job_id: migrationJobId, entity_type: 'assets' }).first();
    const customValues = typeof staged.custom_field_values === 'string' ? JSON.parse(staged.custom_field_values) : staged.custom_field_values;
    await tenantTable(fixture.tenantId, 'migration_staged_records').where({ migration_staged_record_id: staged.migration_staged_record_id }).update({ custom_field_values: JSON.stringify({ ...customValues, 'Door Count': 'four' }) });
    const invalidValue = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(invalidValue.issues.map((issue) => issue.code)).toContain('ASSET_CUSTOM_FIELD_INVALID');
    await tenantTable(fixture.tenantId, 'migration_staged_records').where({ migration_staged_record_id: staged.migration_staged_record_id }).update({ custom_field_values: JSON.stringify(customValues) });
    await configureJob(fixture, migrationJobId, { defaultClientId: fixture.clientId, assets: { assetTypeMapping: { 'Door Access': 'door_access' }, customFieldMapping: { door_access: { 'Door Count': 'missing_key' } } } });
    const invalidKey = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(invalidKey.issues.map((issue) => issue.code)).toContain('CONFIG_ASSET_FIELD_MAPPING_INVALID');
    await configureJob(fixture, migrationJobId, { defaultClientId: fixture.clientId, assets: { assetTypeMapping: { 'Door Access': 'missing_type' }, customFieldMapping: { missing_type: { 'Door Count': 'door_count' } } } });
    const missingType = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(missingType.issues.map((issue) => issue.code)).toContain('CONFIG_ASSET_TYPE_NOT_FOUND');

    await configureJob(fixture, migrationJobId, {
      defaultClientId: fixture.clientId,
      assets: {
        assetTypeMapping: { 'Door Access': 'door_access' },
        customFieldMapping: { door_access: { 'Controller ID': 'controller_id', 'Door Count': 'door_count', 'Installed On': 'installed_on', Tier: 'tier', Monitored: 'monitored' } },
      },
    });
    const finalPreflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(finalPreflight.state).toBe('ready');
    await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).update({ state: 'queued' });
    await applyMigrationThroughIsolatedTemporalAndEventBus(fixture, migrationJobId);

    const completedJob = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
    expect(completedJob.state).toBe('completed');
    const temporalRunnerJob = await tenantTable(fixture.tenantId, 'jobs')
      .where({ type: 'migration_apply' })
      .orderBy('created_at', 'desc')
      .first();
    expect(temporalRunnerJob.status).toBe('completed');
    const completedAssets = await tenantTable(fixture.tenantId, 'migration_job_entities').where({ migration_job_id: migrationJobId, entity_type: 'assets' }).first();
    expect(Number(completedAssets.applied_count)).toBe(2);
    expect(Number(completedAssets.failed_count)).toBe(0);
    const asset = await tenantTable(fixture.tenantId, 'assets').where({ name: 'Front Lobby' }).first();
    // FR-A4: manufacturer and model land in their own columns, so `attributes`
    // only ever holds the mapped custom fields.
    expect(typeof asset.attributes === 'string' ? JSON.parse(asset.attributes) : asset.attributes).toEqual({ controller_id: 'C-2567', door_count: 4, installed_on: '2026-09-01', tier: 'Gold', monitored: true });
    expect({ manufacturer: asset.manufacturer, model: asset.model }).toEqual({ manufacturer: 'Acme', model: 'DoorBox' });
    const blankAsset = await tenantTable(fixture.tenantId, 'assets').where({ name: 'Blank Fields' }).first();
    expect(typeof blankAsset.attributes === 'string' ? JSON.parse(blankAsset.attributes) : blankAsset.attributes).toEqual({});
    expect({ manufacturer: blankAsset.manufacturer, model: blankAsset.model }).toEqual({ manufacturer: 'Acme', model: 'DoorBox' });
  }, HOOK_TIMEOUT);

  it('re-running the same job creates no duplicates', async () => {
    const fixture = await createFixture();
    const packagePath = buildPackage('rerun');
    const migrationJobId = await stageAndConfigure(fixture, packagePath);
    const applier = new MigrationDomainApplier(db, fixture.tenantId);

    const first = await applier.applyJob(migrationJobId, fixture.ownerUserId);
    expect(first).toEqual({ cancelled: false, created: 6, skipped: 0, failed: 0 });

    const second = await applier.applyJob(migrationJobId, fixture.ownerUserId);
    expect(second).toEqual({ cancelled: false, created: 0, skipped: 6, failed: 0 });

    // Domain tables are unchanged: exactly one migrated row apiece.
    const acmeClientId = await migratedClientId(fixture.tenantId);
    expect(
      await tenantTable(fixture.tenantId, 'clients').where({ client_name: 'Acme Managed Networks' })
    ).toHaveLength(1);
    expect(
      await tenantTable(fixture.tenantId, 'client_locations').where({ client_id: acmeClientId })
    ).toHaveLength(1);
    expect(
      await tenantTable(fixture.tenantId, 'contacts').where({ email: 'jane.doe@acme.example' })
    ).toHaveLength(1);
    expect(
      await tenantTable(fixture.tenantId, 'tickets').where({ title: 'VPN drops every afternoon' })
    ).toHaveLength(1);
    expect(await tenantTable(fixture.tenantId, 'comments')).toHaveLength(1);
    expect(
      await tenantTable(fixture.tenantId, 'assets').where({ name: 'Edge Firewall' })
    ).toHaveLength(1);

    // The second attempt is fully recorded as skips.
    const secondAttemptOutcomes = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_job_id: migrationJobId, attempt: 2 });
    expect(secondAttemptOutcomes).toHaveLength(6);
    for (const outcome of secondAttemptOutcomes) {
      expect(outcome.action).toBe('skipped');
      expect(outcome.target_entity_id).toBeTruthy();
    }

    // Identity mappings were not duplicated by the re-run.
    expect(
      await tenantTable(fixture.tenantId, 'migration_identity_mappings')
        .where({ migration_job_id: migrationJobId })
    ).toHaveLength(6);
  }, HOOK_TIMEOUT);

  it('imports two different no-id contacts sheets into one tenant without identity collision, and stays idempotent on re-upload', async () => {
    const fixture = await createFixture();
    const applier = new MigrationDomainApplier(db, fixture.tenantId);
    const sourceA = 'Name,Email\nAlice Anderson,alice@example.com\nBob Brown,bob@example.com\n';
    const sourceB = 'Name,Email\nCarol Clark,carol@example.com\nDave Davis,dave@example.com\n';
    const namespaceFor = (source: string): string =>
      spreadsheetImportNamespace(
        fixture.tenantId,
        createHash('sha256').update(source).digest('hex')
      );

    const stageContactsSheet = async (source: string, label: string): Promise<string> => {
      const inputPath = path.join(packageDir, `${label}-${uuidv4()}.csv`);
      const packagePath = path.join(packageDir, `${label}-${uuidv4()}.amp`);
      await fs.promises.writeFile(inputPath, source);
      const mapping = await inferSpreadsheetMapping(inputPath, 'contacts');
      await convertSpreadsheets(
        {
          outputPath: packagePath,
          namespace: namespaceFor(source),
          sourceSystem: 'csv-upload',
          files: [{ entityType: 'contacts', path: inputPath, mapping }],
        },
        packageDir
      );
      return stageAndConfigure(fixture, packagePath);
    };

    const jobA = await stageContactsSheet(sourceA, 'contacts-a');
    const first = await applier.applyJob(jobA, fixture.ownerUserId);
    expect(first).toEqual({ cancelled: false, created: 2, skipped: 0, failed: 0 });

    // The second sheet's rows use the same derived row-1/row-2 source ids as
    // the first; a per-tenant namespace would silently skip them onto the
    // first sheet's contacts.
    const jobB = await stageContactsSheet(sourceB, 'contacts-b');
    const second = await applier.applyJob(jobB, fixture.ownerUserId);
    expect(second).toEqual({ cancelled: false, created: 2, skipped: 0, failed: 0 });

    const contacts = await tenantTable(fixture.tenantId, 'contacts');
    expect(contacts).toHaveLength(4);
    expect(contacts.map((contact: any) => contact.email).sort()).toEqual([
      'alice@example.com',
      'bob@example.com',
      'carol@example.com',
      'dave@example.com',
    ]);

    // The second sheet's entity counters show it created its own rows and
    // skipped nothing from the first (the shape the collision used to break).
    const secondEntityCounts = await tenantTable(fixture.tenantId, 'migration_job_entities')
      .where({ migration_job_id: jobB, entity_type: 'contacts' })
      .first();
    expect(secondEntityCounts).toMatchObject({ planned_count: 2, applied_count: 2, skipped_count: 0 });

    // Each sheet's identity mappings live under its own content namespace.
    const mappedNamespaces = await tenantTable(fixture.tenantId, 'migration_identity_mappings').distinct('namespace');
    expect(mappedNamespaces.map((row: any) => row.namespace).sort()).toEqual(
      [namespaceFor(sourceA), namespaceFor(sourceB)].sort()
    );

    // Re-applying the same job is still a no-op skip.
    const rerun = await applier.applyJob(jobB, fixture.ownerUserId);
    expect(rerun).toEqual({ cancelled: false, created: 0, skipped: 2, failed: 0 });

    // Re-uploading identical bytes as a new job reuses the namespace and skips
    // rather than duplicating.
    const jobC = await stageContactsSheet(sourceB, 'contacts-b-copy');
    const reupload = await applier.applyJob(jobC, fixture.ownerUserId);
    expect(reupload).toEqual({ cancelled: false, created: 0, skipped: 2, failed: 0 });
    expect(await tenantTable(fixture.tenantId, 'contacts')).toHaveLength(4);
  }, HOOK_TIMEOUT);

  it('reports skip provenance: same-job re-runs as same package, a foreign shared-namespace skip names the prior package', async () => {
    const fixture = await createFixture();
    const applier = new MigrationDomainApplier(db, fixture.tenantId);
    const report = new MigrationReportService(db, fixture.tenantId);

    const stageSheet = async (source: string, label: string, namespace: string): Promise<string> => {
      const inputPath = path.join(packageDir, `${label}-${uuidv4()}.csv`);
      const packagePath = path.join(packageDir, `${label}-${uuidv4()}.amp`);
      await fs.promises.writeFile(inputPath, source);
      const mapping = await inferSpreadsheetMapping(inputPath, 'contacts');
      await convertSpreadsheets(
        {
          outputPath: packagePath,
          namespace,
          sourceSystem: 'csv-upload',
          files: [{ entityType: 'contacts', path: inputPath, mapping }],
        },
        packageDir
      );
      return stageAndConfigure(fixture, packagePath);
    };

    // Same-job re-run: the claiming mapping belongs to this job.
    const jobReRun = await stageSheet(
      'Name,Email\nAlice Anderson,alice@example.com\n',
      'prov-rerun',
      `csv:${fixture.tenantId}:rerun`
    );
    await applier.applyJob(jobReRun, fixture.ownerUserId);
    expect(await applier.applyJob(jobReRun, fixture.ownerUserId)).toEqual({
      cancelled: false,
      created: 0,
      skipped: 1,
      failed: 0,
    });
    expect((await report.getSkipProvenance(jobReRun)).allSamePackage).toBe(true);

    // Foreign claim: two different sheets forced onto one shared namespace and
    // distinct package digests, the shape the pre-fix code produced.
    const legacyNamespace = `csv:${fixture.tenantId}`;
    const jobFirst = await stageSheet(
      'Name,Email\nCarol Clark,carol@example.com\n',
      'prov-first',
      legacyNamespace
    );
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: jobFirst })
      .update({ source_file_name: 'first-package.amp', package_sha256: 'sha-first' });
    expect(await applier.applyJob(jobFirst, fixture.ownerUserId)).toEqual({
      cancelled: false,
      created: 1,
      skipped: 0,
      failed: 0,
    });

    const jobSecond = await stageSheet(
      'Name,Email\nDave Davis,dave@example.com\n',
      'prov-second',
      legacyNamespace
    );
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: jobSecond })
      .update({ package_sha256: 'sha-second' });
    expect(await applier.applyJob(jobSecond, fixture.ownerUserId)).toEqual({
      cancelled: false,
      created: 0,
      skipped: 1,
      failed: 0,
    });

    const foreign = await report.getSkipProvenance(jobSecond);
    expect(foreign.allSamePackage).toBe(false);
    expect(foreign.entries).toEqual([
      expect.objectContaining({
        sourceFileName: 'first-package.amp',
        skippedCount: 1,
        samePackage: false,
      }),
    ]);
  }, HOOK_TIMEOUT);

  it('a record failing mid-run leaves a truthful ledger and retry applies only unapplied work', async () => {
    const fixture = await createFixture();
    const rows = legacySampleRows();
    rows.contacts = [
      ...(rows.contacts ?? []),
      {
        package_record_id: 'contact-bob',
        source_record_id: 'src-contact-2',
        external_identifier_namespace: 'fixture:instance-1',
        organization_package_record_id: 'org-acme',
        first_name: 'Bob',
        last_name: 'NoMail',
        // No email: the contact applier rejects this record while everything
        // else in the package applies.
      },
    ];
    const packagePath = buildPackage('partial-failure', rows);
    const migrationJobId = await stageAndConfigure(fixture, packagePath);
    const applier = new MigrationDomainApplier(db, fixture.tenantId);

    const first = await applier.applyJob(migrationJobId, fixture.ownerUserId);
    expect(first).toEqual({ cancelled: false, created: 6, skipped: 0, failed: 1 });

    const bobStaged = await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'contacts', package_record_id: 'contact-bob' })
      .first();
    expect(bobStaged).toBeDefined();

    const bobFirstOutcome = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_staged_record_id: bobStaged.migration_staged_record_id, attempt: 1 })
      .first();
    expect(bobFirstOutcome.action).toBe('failed');
    expect(bobFirstOutcome.errors).toEqual([
      'Contact has no email address; the contact model requires one.',
    ]);
    expect(bobFirstOutcome.target_entity_id).toBeNull();

    // No identity mapping exists for the failed record.
    const bobMapping = await tenantTable(fixture.tenantId, 'migration_identity_mappings')
      .where({ entity_type: 'contacts', source_record_id: 'src-contact-2' })
      .first();
    expect(bobMapping).toBeUndefined();

    // Retry: everything already applied is skipped; the broken record is
    // retried (and fails again) without duplicating anything.
    const second = await applier.applyJob(migrationJobId, fixture.ownerUserId);
    expect(second).toEqual({ cancelled: false, created: 0, skipped: 6, failed: 1 });

    const bobSecondOutcome = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_staged_record_id: bobStaged.migration_staged_record_id, attempt: 2 })
      .first();
    expect(bobSecondOutcome.action).toBe('failed');

    const contacts = await tenantTable(fixture.tenantId, 'contacts');
    expect(contacts).toHaveLength(1);
    expect(contacts[0].email).toBe('jane.doe@acme.example');
    expect(
      await tenantTable(fixture.tenantId, 'clients').where({ client_name: 'Acme Managed Networks' })
    ).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('resolves a carried contact client name by name, falling back to the default with a diagnostic', async () => {
    const fixture = await createFixture();
    const fixtureClient = await tenantTable(fixture.tenantId, 'clients')
      .where({ client_id: fixture.clientId })
      .first();
    const matchedName = String(fixtureClient.client_name);

    const rows = legacySampleRows();
    rows.organizations = [];
    rows.locations = [];
    rows.tickets = [];
    rows.ticket_comments = [];
    rows.assets = [];
    rows.external_identifiers = [];
    rows.custom_field_values = [];
    rows.contacts = [
      {
        package_record_id: 'contact-jane',
        source_record_id: 'src-contact-1',
        external_identifier_namespace: 'fixture:instance-1',
        first_name: 'Jane',
        last_name: 'Doe',
        email: 'jane.doe@acme.example',
        extension_json: JSON.stringify({ [AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY]: matchedName }),
      },
      {
        package_record_id: 'contact-bob',
        source_record_id: 'src-contact-2',
        external_identifier_namespace: 'fixture:instance-1',
        first_name: 'Bob',
        last_name: 'Nomatch',
        email: 'bob.nomatch@acme.example',
        extension_json: JSON.stringify({
          [AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY]: 'Nonexistent Client 999',
        }),
      },
    ] as AmpPackageRows['contacts'];

    const packagePath = buildPackage('contacts-client-name', rows);
    const migrationJobId = await stageAndConfigure(fixture, packagePath);
    const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(result).toEqual({ cancelled: false, created: 2, skipped: 0, failed: 0 });

    const jane = await tenantTable(fixture.tenantId, 'contacts')
      .where({ email: 'jane.doe@acme.example' })
      .first();
    expect(jane.client_id).toBe(fixture.clientId);

    const bob = await tenantTable(fixture.tenantId, 'contacts')
      .where({ email: 'bob.nomatch@acme.example' })
      .first();
    expect(bob.client_id).toBe(fixture.clientId);

    const bobOutcome = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_job_id: migrationJobId })
      .whereRaw("warnings::text like ?", ['%Nonexistent Client 999%'])
      .first();
    expect(bobOutcome).toBeDefined();
  }, HOOK_TIMEOUT);

  it('cancellation stops at a checkpoint', async () => {
    const fixture = await createFixture();
    const packagePath = buildPackage('cancelled');
    const migrationJobId = await stageAndConfigure(fixture, packagePath);

    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({ cancel_requested_at: db.fn.now() });

    const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(result).toEqual({ cancelled: true, created: 0, skipped: 0, failed: 0 });

    // The checkpoint fired before the first batch: nothing was created.
    expect(
      await tenantTable(fixture.tenantId, 'clients').where({ client_name: 'Acme Managed Networks' })
    ).toHaveLength(0);
    expect(
      await tenantTable(fixture.tenantId, 'migration_identity_mappings')
        .where({ migration_job_id: migrationJobId })
    ).toHaveLength(0);
    expect(
      await tenantTable(fixture.tenantId, 'migration_record_outcomes')
        .where({ migration_job_id: migrationJobId })
    ).toHaveLength(0);

    const firstEntity = await tenantTable(fixture.tenantId, 'migration_job_entities')
      .where({ migration_job_id: migrationJobId, entity_type: 'organizations' })
      .first();
    expect(firstEntity.state).toBe('cancelled');

    // Later phases were never started.
    const laterEntities = await tenantTable(fixture.tenantId, 'migration_job_entities')
      .where({ migration_job_id: migrationJobId })
      .whereNot({ entity_type: 'organizations' });
    for (const entity of laterEntities) {
      expect(entity.state).toBe('pending');
    }
  }, HOOK_TIMEOUT);

  it('cross-tenant configuration is rejected at preflight', async () => {
    const tenantA = await createFixture();
    const tenantB = await createFixture();
    const packagePath = buildPackage('cross-tenant');
    const migrationJobId = await createJob(tenantA);

    const staging = await new MigrationStager(db, tenantA.tenantId).stage(migrationJobId, packagePath);
    expect(staging.rejected).toBe(false);

    // Everything valid for tenant A except the board, which belongs to tenant B.
    await configureJob(tenantA, migrationJobId, {
      ...fullConfiguration(tenantA),
      tickets: {
        ...fullConfiguration(tenantA).tickets!,
        boardId: tenantB.boardId,
      },
    });

    const preflight = await new MigrationPlanner(db, tenantA.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('blocked');
    expect(preflight.issues.map((issue) => issue.code)).toContain('CONFIG_BOARD_NOT_FOUND');

    const jobAfterPreflight = await tenantTable(tenantA.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first();
    expect(jobAfterPreflight.state).toBe('blocked');

    // Tenant B cannot see tenant A's job through tenant-scoped access.
    const visibleToTenantB = await tenantTable(tenantB.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId });
    expect(visibleToTenantB).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('identity mappings are tenant-scoped', async () => {
    const tenantA = await createFixture();
    const tenantB = await createFixture();
    const packagePath = buildPackage('two-tenants');

    const jobA = await stageAndConfigure(tenantA, packagePath);
    const jobB = await stageAndConfigure(tenantB, packagePath);

    const resultA = await new MigrationDomainApplier(db, tenantA.tenantId).applyJob(
      jobA,
      tenantA.ownerUserId
    );
    expect(resultA).toEqual({ cancelled: false, created: 6, skipped: 0, failed: 0 });

    // The same package (same namespace + source ids) applies fully in tenant B:
    // tenant A's identity mappings do not shadow tenant B's ledger.
    const resultB = await new MigrationDomainApplier(db, tenantB.tenantId).applyJob(
      jobB,
      tenantB.ownerUserId
    );
    expect(resultB).toEqual({ cancelled: false, created: 6, skipped: 0, failed: 0 });

    const clientA = await migratedClientId(tenantA.tenantId);
    const clientB = await migratedClientId(tenantB.tenantId);
    expect(clientA).not.toBe(clientB);

    const mappingsA = await tenantTable(tenantA.tenantId, 'migration_identity_mappings');
    const mappingsB = await tenantTable(tenantB.tenantId, 'migration_identity_mappings');
    expect(mappingsA).toHaveLength(6);
    expect(mappingsB).toHaveLength(6);
    for (const mapping of mappingsA) {
      expect(mapping.tenant).toBe(tenantA.tenantId);
      expect(mapping.migration_job_id).toBe(jobA);
    }
    for (const mapping of mappingsB) {
      expect(mapping.tenant).toBe(tenantB.tenantId);
      expect(mapping.migration_job_id).toBe(jobB);
    }

    // The two tenants resolved the same source records to disjoint targets.
    const targetsA = new Set(mappingsA.map((row: any) => row.target_entity_id));
    const targetsB = new Set(mappingsB.map((row: any) => row.target_entity_id));
    for (const target of targetsB) {
      expect(targetsA.has(target)).toBe(false);
    }
  }, HOOK_TIMEOUT);
  describe('products and vendor_products', () => {
    const NS = 'fixture:instance-1';

    async function productFixture(fixture: Fixture, currency: string | null = 'JPY') {
      const serviceTypeId = uuidv4();
      await tenantTable(fixture.tenantId, 'service_types').insert({
        tenant: fixture.tenantId,
        id: serviceTypeId,
        name: `Hardware ${serviceTypeId.slice(0, 6)}`,
        is_active: true,
      });
      if (currency) {
        await tenantTable(fixture.tenantId, 'default_billing_settings').insert({
          tenant: fixture.tenantId,
          default_currency_code: currency,
        });
      }
      return serviceTypeId;
    }

    function productRows(overrides: Partial<AmpPackageRows> = {}): AmpPackageRows {
      return {
        products: [
          { package_record_id: 'p-new', source_record_id: 'src-p-new', external_identifier_namespace: NS, name: 'New Switch', sku: 'NEW-1', price_minor: 1500, cost_minor: 900, category_name: 'Networking', is_active: 1 },
          { package_record_id: 'p-exist', source_record_id: 'src-p-exist', external_identifier_namespace: NS, name: 'Imported Name For Existing', sku: 'EXIST-1', price_minor: 5000 },
        ],
        vendor_products: [
          { package_record_id: 'vp-1', source_record_id: 'src-vp-1', external_identifier_namespace: NS, product_package_record_id: 'p-new', vendor_name: 'Ingram Micro', vendor_sku: 'IM-1', unit_cost_minor: 900, lead_time_days: 3, is_preferred: 1 },
          { package_record_id: 'vp-2', source_record_id: 'src-vp-2', external_identifier_namespace: NS, product_sku: 'EXIST-1', vendor_name: '  ingram micro ', vendor_sku: 'IM-2', unit_cost_minor: 4000 },
          { package_record_id: 'vp-3', source_record_id: 'src-vp-3', external_identifier_namespace: NS, product_package_record_id: 'p-new', vendor_name: 'TD Synnex', unit_cost_minor: 950, is_preferred: 1 },
        ],
        ...overrides,
      };
    }

    async function seedExistingProduct(fixture: Fixture, serviceTypeId: string): Promise<string> {
      const created = await db.transaction((trx) =>
        createProductCore(trx, fixture.tenantId, {
          service_name: 'Existing Catalog Item',
          custom_service_type_id: serviceTypeId,
          sku: 'EXIST-1',
          cost_currency: 'JPY',
          default_rate: 0,
        })
      );
      return created.serviceId;
    }

    async function stageProducts(fixture: Fixture, rows: AmpPackageRows, serviceTypeId: string | null) {
      const migrationJobId = await createJob(fixture);
      const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, buildPackage('products', rows));
      expect(staging.rejected).toBe(false);
      await configureJob(fixture, migrationJobId, serviceTypeId ? { products: { serviceTypeId } } : {});
      return migrationJobId;
    }

    it('dry run reports SKU matches and writes nothing; apply creates, matches and demotes preferred offers', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture);
      const existingId = await seedExistingProduct(fixture, serviceTypeId);
      const migrationJobId = await stageProducts(fixture, productRows(), serviceTypeId);

      const catalogBefore = await tenantTable(fixture.tenantId, 'service_catalog').count({ count: '*' }).first();
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preflight.state).toBe('ready');
      expect(preflight.plan.map((entry) => entry.entityType)).toEqual(['products', 'vendor_products']);
      expect(preflight.issues.map((issue) => issue.code)).toEqual(['PRODUCT_SKU_MATCHES_EXISTING']);
      expect(preflight.issues[0].sampleRecordIds).toEqual(['p-exist']);
      // The SKU-matched product is a skip/match, not a create: 1 matched + 1 new.
      expect(preflight.plan.find((entry) => entry.entityType === 'products')).toMatchObject({
        stagedCount: 2,
        toSkipIdentityMapped: 1,
        toCreate: 1,
        blocked: 0,
      });
      const catalogAfterDryRun = await tenantTable(fixture.tenantId, 'service_catalog').count({ count: '*' }).first();
      expect(Number(catalogAfterDryRun?.count)).toBe(Number(catalogBefore?.count));
      expect(Number((await tenantTable(fixture.tenantId, 'vendors').count({ count: '*' }).first())?.count)).toBe(0);

      const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
      // p-new + vp-1..3 created; p-exist matched (recorded as skipped).
      expect(result).toEqual({ cancelled: false, created: 4, skipped: 1, failed: 0 });

      const products = await tenantTable(fixture.tenantId, 'service_catalog').where({ item_kind: 'product' });
      expect(products.map((row: any) => row.sku).sort()).toEqual(['EXIST-1', 'NEW-1']);
      const created = products.find((row: any) => row.sku === 'NEW-1');
      expect(created.service_name).toBe('New Switch');
      expect(created.product_category).toBe('Networking');
      expect(created.custom_service_type_id).toBe(serviceTypeId);
      // Minor units are stored as given; the blank currency resolved to the tenant currency (JPY), not a default.
      expect(Number(created.cost)).toBe(900);
      expect(created.cost_currency).toBe('JPY');
      const prices = await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: created.service_id });
      expect(prices.map((row: any) => [row.currency_code, Number(row.rate)])).toEqual([['JPY', 1500]]);
      // The matched product is untouched.
      const existing = products.find((row: any) => row.sku === 'EXIST-1');
      expect(existing.service_id).toBe(existingId);
      expect(existing.service_name).toBe('Existing Catalog Item');

      const vendors = await tenantTable(fixture.tenantId, 'vendors');
      expect(vendors.map((row: any) => row.vendor_name).sort()).toEqual(['Ingram Micro', 'TD Synnex']);
      const offers = await tenantTable(fixture.tenantId, 'vendor_products');
      expect(offers).toHaveLength(3);
      for (const offer of offers) expect(offer.cost_currency).toBe('JPY');
      const preferredForNew = offers.filter((offer: any) => offer.service_id === created.service_id && offer.is_preferred);
      expect(preferredForNew).toHaveLength(1);
      expect(vendors.find((row: any) => row.vendor_id === preferredForNew[0].vendor_id).vendor_name).toBe('TD Synnex');

      const outcomes = await tenantTable(fixture.tenantId, 'migration_record_outcomes').where({ migration_job_id: migrationJobId });
      const matched = outcomes.filter((row: any) => row.action === 'skipped');
      expect(matched).toHaveLength(1);
      expect(matched[0].target_entity_id).toBe(existingId);
      // The report carries the SKU-match reason to the UI; identity-mapped re-runs do not.
      const reported = await new MigrationReportService(db, fixture.tenantId).getOutcomeRecords(migrationJobId, { action: 'skipped' });
      expect(reported).toHaveLength(1);
      expect(reported[0].claimedBy).toMatchObject({ matchReason: 'sku_match' });

      // Re-running creates nothing new: the identity ledger skips every record.
      const rerun = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
      expect(rerun).toEqual({ cancelled: false, created: 0, skipped: 5, failed: 0 });
      const rerunSkips = await new MigrationReportService(db, fixture.tenantId).getOutcomeRecords(migrationJobId, { action: 'skipped' });
      const rerunAttemptSkips = rerunSkips.filter((row) => row.attempt === Math.max(...rerunSkips.map((r) => r.attempt)));
      expect(rerunAttemptSkips).toHaveLength(5);
      for (const row of rerunAttemptSkips) expect(row.claimedBy?.matchReason).toBeNull();
      expect(await tenantTable(fixture.tenantId, 'vendor_products')).toHaveLength(3);
      expect(await tenantTable(fixture.tenantId, 'vendors')).toHaveLength(2);
    }, HOOK_TIMEOUT);

    it('blocks preflight without a product service type, and for vendor SKUs that match nothing', async () => {
      const fixture = await createFixture();
      await productFixture(fixture);
      const rows = productRows();
      rows.vendor_products = [
        { package_record_id: 'vp-x', source_record_id: 'src-vp-x', external_identifier_namespace: NS, product_sku: 'NOPE-9', vendor_name: 'Ingram Micro', unit_cost_minor: 1 },
      ];
      const migrationJobId = await stageProducts(fixture, rows, null);
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preflight.state).toBe('blocked');
      expect(preflight.issues.map((issue) => issue.code).sort()).toEqual([
        'CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED',
        'VENDOR_PRODUCT_UNRESOLVED',
      ]);
    }, HOOK_TIMEOUT);

    it('blocks preflight when amounts carry no currency and the tenant has none configured', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture, null);
      const migrationJobId = await stageProducts(fixture, productRows(), serviceTypeId);
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preflight.issues.map((issue) => issue.code)).toContain('CONFIG_TENANT_CURRENCY_MISSING');
      expect(preflight.state).toBe('blocked');
    }, HOOK_TIMEOUT);

    it('blocks preflight for rows with no amounts at all, since the appliers still resolve a tenant currency', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture, null);
      const rows = productRows();
      // Product without price or cost: createProductCore still needs a cost_currency.
      rows.products = [
        { package_record_id: 'p-bare', source_record_id: 'src-p-bare', external_identifier_namespace: NS, name: 'Bare', sku: 'BARE-1' },
      ];
      // Offer without a unit cost: the applier still resolves a currency.
      rows.vendor_products = [
        { package_record_id: 'vp-bare', source_record_id: 'src-vp-bare', external_identifier_namespace: NS, vendor_name: 'Ingram Micro', product_package_record_id: 'p-bare' },
      ];
      const migrationJobId = await stageProducts(fixture, rows, serviceTypeId);
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preflight.issues.map((issue) => issue.code)).toContain('CONFIG_TENANT_CURRENCY_MISSING');
      expect(preflight.state).toBe('blocked');
    }, HOOK_TIMEOUT);

    it('does not demand a tenant currency for a SKU-matched product or fully-declared currencies', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture, null);
      const rows = productRows();
      rows.products = [
        { package_record_id: 'p-full', source_record_id: 'src-p-full', external_identifier_namespace: NS, name: 'Full', sku: 'FULL-1', price_minor: 1000, price_currency: 'EUR', cost_minor: 500, cost_currency: 'EUR' },
      ];
      rows.vendor_products = [
        { package_record_id: 'vp-full', source_record_id: 'src-vp-full', external_identifier_namespace: NS, vendor_name: 'Ingram Micro', product_package_record_id: 'p-full', unit_cost_minor: 500, cost_currency: 'EUR' },
      ];
      const migrationJobId = await stageProducts(fixture, rows, serviceTypeId);
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preflight.issues.map((issue) => issue.code)).not.toContain('CONFIG_TENANT_CURRENCY_MISSING');
    }, HOOK_TIMEOUT);

    it('fails a row whose assumed currency no longer matches the tenant currency', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture, 'JPY');
      const rows = productRows();
      rows.products = [
        { package_record_id: 'p-assumed', source_record_id: 'src-p-assumed', external_identifier_namespace: NS, name: 'Assumed USD', sku: 'ASSUMED-1', price_minor: 12950, extension_json: JSON.stringify({ __assumed_currency: 'USD' }) },
      ];
      rows.vendor_products = [];
      const migrationJobId = await stageProducts(fixture, rows, serviceTypeId);
      const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
      expect(result).toMatchObject({ created: 0, failed: 1 });
      const outcome = await tenantTable(fixture.tenantId, 'migration_record_outcomes').where({ migration_job_id: migrationJobId, action: 'failed' }).first();
      expect(JSON.stringify(outcome.errors)).toContain('assuming USD');
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'ASSUMED-1' })).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('preflight matches vendor price-list rows to existing products by product_sku and still blocks unknown SKUs', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture);
      const existingId = await seedExistingProduct(fixture, serviceTypeId);
      const vendorRows = (extra: AmpPackageRows['vendor_products'] = []): AmpPackageRows => ({
        vendor_products: [
          // Whitespace around the SKU must not defeat the match (normalizeProductSku trims).
          { package_record_id: 'vp-ok', source_record_id: 'src-vp-ok', external_identifier_namespace: NS, product_sku: ' EXIST-1 ', vendor_name: 'Ingram Micro', vendor_sku: 'IM-2', unit_cost_minor: 4000 },
          ...(extra ?? []),
        ],
      });

      const readyJob = await stageProducts(fixture, vendorRows(), serviceTypeId);
      const ready = await new MigrationPlanner(db, fixture.tenantId).preflight(readyJob);
      expect(ready.issues.map((issue) => issue.code)).not.toContain('VENDOR_PRODUCT_UNRESOLVED');
      expect(ready.state).toBe('ready');
      expect(ready.plan).toEqual([
        expect.objectContaining({ entityType: 'vendor_products', stagedCount: 1, blocked: 0, toCreate: 1 }),
      ]);

      const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(readyJob, fixture.ownerUserId);
      expect(result).toEqual({ cancelled: false, created: 1, skipped: 0, failed: 0 });
      const offers = await tenantTable(fixture.tenantId, 'vendor_products');
      expect(offers).toHaveLength(1);
      expect(offers[0].service_id).toBe(existingId);

      const mixedJob = await stageProducts(
        fixture,
        vendorRows([
          { package_record_id: 'vp-bad', source_record_id: 'src-vp-bad', external_identifier_namespace: NS, product_sku: 'NOPE-9', vendor_name: 'Ingram Micro', unit_cost_minor: 1 },
        ]),
        serviceTypeId
      );
      const mixed = await new MigrationPlanner(db, fixture.tenantId).preflight(mixedJob);
      expect(mixed.state).toBe('blocked');
      const unresolved = mixed.issues.filter((issue) => issue.code === 'VENDOR_PRODUCT_UNRESOLVED');
      expect(unresolved).toHaveLength(1);
      expect(unresolved[0].sampleRecordIds).toEqual(['vp-bad']);
      expect(mixed.plan.find((entry) => entry.entityType === 'vendor_products')).toMatchObject({ stagedCount: 2, blocked: 1, toSkipIdentityMapped: 1, toCreate: 0 }); // vp-ok already applied above
    }, HOOK_TIMEOUT);

    it('counts SKU matches as skips in the products plan: 2 existing + 1 new gives toCreate=1', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture);
      await seedExistingProduct(fixture, serviceTypeId);
      await db.transaction((trx) =>
        createProductCore(trx, fixture.tenantId, { service_name: 'Second Existing', custom_service_type_id: serviceTypeId, sku: 'EXIST-2', cost_currency: 'JPY', default_rate: 0 })
      );
      const rows: AmpPackageRows = {
        products: [
          { package_record_id: 'p-1', source_record_id: 'src-p-1', external_identifier_namespace: NS, name: 'A', sku: 'EXIST-1', price_minor: 1 },
          { package_record_id: 'p-2', source_record_id: 'src-p-2', external_identifier_namespace: NS, name: 'B', sku: 'EXIST-2', price_minor: 1 },
          { package_record_id: 'p-3', source_record_id: 'src-p-3', external_identifier_namespace: NS, name: 'C', sku: 'NEW-3', price_minor: 1 },
        ],
      };
      const migrationJobId = await stageProducts(fixture, rows, serviceTypeId);
      const planner = new MigrationPlanner(db, fixture.tenantId);
      const first = await planner.preflight(migrationJobId);
      expect(first.plan).toEqual([
        expect.objectContaining({ entityType: 'products', stagedCount: 3, toSkipIdentityMapped: 2, toCreate: 1 }),
      ]);

      // After apply the matched rows are also identity-mapped: a re-preflight must not count them twice.
      await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
      const again = await planner.preflight(migrationJobId);
      expect(again.plan[0]).toMatchObject({ stagedCount: 3, toSkipIdentityMapped: 3, toCreate: 0 });
    }, HOOK_TIMEOUT);
  });
  /**
   * Part A: an ordinary existing-tenant import keeps what makes ticket
   * history useful — the dates, who wrote each comment, and the number the
   * source system showed a human.
   */
  it('carries the native asset warranty date into a built-in asset type', async () => {
    const fixture = await createFixture();
    const rows = legacySampleRows();
    rows.assets![0].warranty_ends_on = '2027-04-15';
    const job = await stageAndConfigure(fixture, buildPackage('warranty', rows));
    expect((await new MigrationPlanner(db, fixture.tenantId).preflight(job)).state).toBe('ready');
    const applied = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(job, fixture.ownerUserId);
    expect(applied.failed).toBe(0);
    const asset = await tenantTable(fixture.tenantId, 'assets').where({ name: 'Edge Firewall' }).first();
    expect(new Date(asset.warranty_end_date).toISOString().slice(0, 10)).toBe('2027-04-15');
  }, HOOK_TIMEOUT);

  describe('carried ticket history', () => {
    const NS = 'fixture:instance-1';

    /** The minimum rows a ticket needs: one organization plus the ticket. */
    function historyRows(
      ticket: Record<string, unknown>,
      comments: Array<Record<string, unknown>> = []
    ): AmpPackageRows {
      return {
        organizations: [
          {
            package_record_id: 'org-acme',
            source_record_id: 'src-org-1',
            external_identifier_namespace: NS,
            name: 'Acme Managed Networks',
          },
        ],
        contacts: [
          {
            package_record_id: 'contact-jane',
            source_record_id: 'src-contact-1',
            external_identifier_namespace: NS,
            organization_package_record_id: 'org-acme',
            first_name: 'Jane',
            last_name: 'Doe',
            email: 'jane.doe@acme.example',
          },
        ],
        tickets: [
          {
            package_record_id: 'ticket-1001',
            source_record_id: 'src-ticket-1',
            external_identifier_namespace: NS,
            organization_package_record_id: 'org-acme',
            status_name: 'Open',
            priority_name: 'High',
            ...ticket,
          } as Record<string, unknown>,
        ],
        ...(comments.length > 0
          ? {
              ticket_comments: comments.map((comment, index) => ({
                package_record_id: `comment-${index + 1}`,
                source_record_id: `src-comment-${index + 1}`,
                external_identifier_namespace: NS,
                ticket_package_record_id: 'ticket-1001',
                ...comment,
              })) as AmpPackageRows['ticket_comments'],
            }
          : {}),
      } as AmpPackageRows;
    }

    async function applyHistory(
      fixture: Fixture,
      name: string,
      rows: AmpPackageRows
    ): Promise<{ migrationJobId: string; result: Awaited<ReturnType<MigrationDomainApplier['applyJob']>> }> {
      const migrationJobId = await stageAndConfigure(fixture, buildPackage(name, rows));
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preflight.state).toBe('ready');
      const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
        migrationJobId,
        fixture.ownerUserId
      );
      return { migrationJobId, result };
    }

    /** The per-record warnings the outcome ledger kept for one entity type. */
    async function outcomeWarnings(tenantId: string, migrationJobId: string, entityType: string): Promise<string[]> {
      const rows = await tenantTable(tenantId, 'migration_record_outcomes as o')
        .join('migration_staged_records as s', function join() {
          this.on('s.tenant', 'o.tenant').andOn('s.migration_staged_record_id', 'o.migration_staged_record_id');
        })
        .where('o.migration_job_id', migrationJobId)
        .where('s.entity_type', entityType)
        .select('o.warnings');
      return rows.flatMap((row: any) => (typeof row.warnings === 'string' ? JSON.parse(row.warnings) : row.warnings ?? []));
    }

    it('backdates an open ticket to the date it was raised in the source system', async () => {
      const fixture = await createFixture();
      const { migrationJobId, result } = await applyHistory(
        fixture,
        'backdated-open',
        historyRows({
          title: 'VPN drops every afternoon',
          created_at: '2024-02-10T15:04:05Z',
        })
      );
      expect(result).toMatchObject({ failed: 0 });

      const ticket = await tenantTable(fixture.tenantId, 'tickets')
        .where({ title: 'VPN drops every afternoon' })
        .first();
      expect(new Date(ticket.entered_at).toISOString()).toBe('2024-02-10T15:04:05.000Z');
      expect(ticket.closed_at).toBeNull();
      expect(ticket.is_closed).toBe(false);
      expect(ticket.status_id).toBe(fixture.statusOpenId);
      // Alga's own ticket number stays model-owned.
      expect(ticket.ticket_number).toBeTruthy();
      expect(await outcomeWarnings(fixture.tenantId, migrationJobId, 'tickets')).toEqual([]);
    }, HOOK_TIMEOUT);

    it('imports a ticket that was already closed as closed, keeping both dates', async () => {
      const fixture = await createFixture();
      await applyHistory(
        fixture,
        'backdated-closed',
        historyRows({
          title: 'Mail relay rejected overnight batch',
          status_name: 'Closed',
          created_at: '2024-03-01T08:00:00Z',
          closed_at: '2024-03-04T17:30:00Z',
        })
      );

      const ticket = await tenantTable(fixture.tenantId, 'tickets')
        .where({ title: 'Mail relay rejected overnight batch' })
        .first();
      expect(new Date(ticket.entered_at).toISOString()).toBe('2024-03-01T08:00:00.000Z');
      expect(new Date(ticket.closed_at).toISOString()).toBe('2024-03-04T17:30:00.000Z');
      expect(ticket.is_closed).toBe(true);
      expect(ticket.status_id).toBe(fixture.statusClosedId);
    }, HOOK_TIMEOUT);

    /**
     * MSP Manager is a SQL Server product: its DateTimeOffset values carry
     * seven fractional digits, and the connector keeps them. A PostgreSQL
     * timestamptz holds six, so the stamp written has to be the stamp stored —
     * otherwise a comment at its ticket's own instant reads as "before the
     * ticket" and the retention report calls every carried date lost.
     */
    it('keeps a source stamp finer than the column, and reports it as retained', async () => {
      const fixture = await createFixture();
      const { migrationJobId, result } = await applyHistory(
        fixture,
        'sub-microsecond',
        historyRows(
          {
            title: 'Backup job aborted mid-window',
            status_name: 'Closed',
            created_at: '2024-07-01T00:45:20.1234567Z',
            closed_at: '2024-07-02T06:15:20.9999996Z',
          },
          [{ body: 'Opened with the ticket', created_at: '2024-07-01T00:45:20.1234567Z', author_name: 'Alex Burke' }]
        )
      );
      expect(result).toMatchObject({ failed: 0 });

      const stamps = await tenantTable(fixture.tenantId, 'tickets')
        .where({ title: 'Backup job aborted mid-window' })
        .select(db.raw(`to_char(entered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS entered`),
          db.raw(`to_char(closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS closed`))
        .first();
      // Rounded to the microsecond PostgreSQL keeps, including the carry.
      expect(stamps.entered).toBe('2024-07-01T00:45:20.123457Z');
      expect(stamps.closed).toBe('2024-07-02T06:15:21.000000Z');

      const comment = await tenantTable(fixture.tenantId, 'comments')
        .select(db.raw(`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created`))
        .first();
      // The comment shares the ticket's instant: it keeps its date, no fallback.
      expect(comment.created).toBe('2024-07-01T00:45:20.123457Z');
      expect(await outcomeWarnings(fixture.tenantId, migrationJobId, 'ticket_comments')).toEqual([]);
      expect(await new MigrationReportService(db, fixture.tenantId).getRetainedHistory(migrationJobId))
        .toMatchObject({ ticketsWithCreatedAt: 1, ticketsWithClosedAt: 1, commentsWithCreatedAt: 1 });
    }, HOOK_TIMEOUT);

    it('imports a ticket whose source dates break the rules, with a warning instead of a failure', async () => {
      const fixture = await createFixture();
      const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const { migrationJobId, result } = await applyHistory(
        fixture,
        'impossible-dates',
        historyRows({ title: 'Dated next week', created_at: future })
      );
      // The ticket is created, not lost.
      expect(result).toMatchObject({ created: 3, failed: 0 });

      const ticket = await tenantTable(fixture.tenantId, 'tickets').where({ title: 'Dated next week' }).first();
      expect(new Date(ticket.entered_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect(new Date(ticket.entered_at).toISOString()).not.toBe(future);

      const warnings = await outcomeWarnings(fixture.tenantId, migrationJobId, 'tickets');
      expect(warnings.join(' ')).toBe('TICKET_SOURCE_DATES_UNUSABLE');
      expect((await new MigrationReportService(db, fixture.tenantId).getRetainedHistory(migrationJobId)).ticketsWithCreatedAt).toBe(0);
    }, HOOK_TIMEOUT);

    it('warns at preflight about source dates it will not be able to apply', async () => {
      const fixture = await createFixture();
      const migrationJobId = await stageAndConfigure(
        fixture,
        buildPackage(
          'preflight-dates',
          historyRows({
            title: 'Closed before it opened',
            status_name: 'Closed',
            created_at: '2024-05-02T10:00:00Z',
            closed_at: '2024-05-01T10:00:00Z',
          })
        )
      );
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      // Advisory only: the import still runs.
      expect(preflight.state).toBe('ready');
      expect(preflight.issues).toEqual([
        expect.objectContaining({
          severity: 'warning',
          code: 'TICKET_SOURCE_DATES_UNUSABLE',
          entityType: 'tickets',
          recordCount: 1,
          sampleRecordIds: ['ticket-1001'],
        }),
      ]);
    }, HOOK_TIMEOUT);

    it('reports in the plan what history the package carries', async () => {
      const fixture = await createFixture();
      const migrationJobId = await stageAndConfigure(
        fixture,
        buildPackage(
          'carried-summary',
          historyRows(
            {
              title: 'Printer jams on duplex',
              status_name: 'Closed',
              created_at: '2024-06-01T09:00:00Z',
              closed_at: '2024-06-02T09:00:00Z',
              source_ticket_number: 'SR-77421',
            },
            [
              { body: 'Matched to a contact', author_package_record_id: 'contact-jane', created_at: '2024-06-01T10:00:00Z' },
              { body: 'Named technician', author_name: 'Alex Burke', created_at: '2024-06-01T11:00:00Z' },
              { body: 'Nobody signed this' },
            ]
          )
        )
      );
      const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preflight.carried).toEqual({
        ticketsWithCreatedAt: 1,
        ticketsWithClosedAt: 1,
        ticketsWithSourceNumber: 1,
        commentsWithCreatedAt: 2,
        commentsWithResolvableAuthor: 2,
      });
    }, HOOK_TIMEOUT);

    it('keeps each comment\'s own date and order, and shows who wrote it', async () => {
      const fixture = await createFixture();
      const { migrationJobId } = await applyHistory(
        fixture,
        'comment-history',
        historyRows({ title: 'Switch port flapping', created_at: '2024-04-01T08:00:00Z' }, [
          // Deliberately out of order in the package: the stored dates decide.
          { body: 'Third, from the tech', author_name: 'Alex Burke', author_organization: 'Example MSP', created_at: '2024-04-03T09:00:00Z' },
          { body: 'First, from the requester', author_package_record_id: 'contact-jane', created_at: '2024-04-01T09:00:00Z' },
          { body: 'Second, unsigned', created_at: '2024-04-02T09:00:00Z' },
        ])
      );

      const comments = await tenantTable(fixture.tenantId, 'comments').orderBy('created_at', 'asc');
      expect(comments.map((row: any) => row.note)).toEqual([
        'First, from the requester',
        'Second, unsigned',
        'Third, from the tech',
      ]);
      expect(comments.map((row: any) => new Date(row.created_at).toISOString())).toEqual([
        '2024-04-01T09:00:00.000Z',
        '2024-04-02T09:00:00.000Z',
        '2024-04-03T09:00:00.000Z',
      ]);

      const contact = await tenantTable(fixture.tenantId, 'contacts')
        .where({ email: 'jane.doe@acme.example' })
        .first();
      // pg's type parser turns the raw reads above into Date objects, which
      // cannot hold the microseconds the REST path projects as text. Compare
      // the response against the stored instants rendered the same way.
      const storedStamps = await tenantTable(fixture.tenantId, 'comments')
        .select(db.raw(`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp`))
        .orderBy('comments.created_at', 'asc');
      // Read the rows the real applier/model inserted, without fabricating a
      // markdown_content value as the earlier service-only test did.
      const service = new TicketService();
      const connection = vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
      const visibility = vi.spyOn(service as any, 'resolveClientTicketVisibility').mockResolvedValue(null);
      try {
        expect(comments.every((row: any) => row.markdown_content == null)).toBe(true);
        const compact = await service.getTicketComments(comments[0].ticket_id,
          { tenant: fixture.tenantId, userId: fixture.ownerUserId } as any, { contentFormat: 'markdown' });
        expect(compact.map(row => row.markdown_content)).toEqual(comments.map((row: any) => row.note));
        expect(compact[2].created_by_name).toBe('Alex Burke (Example MSP)');
        expect(compact.map(row => row.created_at)).toEqual(storedStamps.map((row: any) => row.stamp));
        expect(compact.map(row => row.created_at)).toEqual([
          '2024-04-01T09:00:00.000000Z',
          '2024-04-02T09:00:00.000000Z',
          '2024-04-03T09:00:00.000000Z',
        ]);
      } finally {
        connection.mockRestore();
        visibility.mockRestore();
      }
      const [requester, unsigned, tech] = comments;
      // A matched contact is the comment's author.
      expect(requester.contact_id).toBe(contact.contact_name_id);
      expect(requester.author_type).toBe('client');
      expect(requester.actor_reference_id).toBeNull();
      // A named source author is kept as retained attribution, never a user.
      expect(tech.author_type).toBe('internal');
      expect(tech.user_id).toBeNull();
      expect(tech.contact_id).toBeNull();
      expect(tech.actor_display_name).toBe('Alex Burke');
      expect(tech.actor_organization_name).toBe('Example MSP');
      expect(tech.actor_reference_id).toBeTruthy();
      const reference = await tenantTable(fixture.tenantId, 'collaboration_actor_references')
        .where({ actor_reference_id: tech.actor_reference_id })
        .first();
      expect(reference).toMatchObject({ display_name: 'Alex Burke', organization_name: 'Example MSP' });
      expect(await tenantTable(fixture.tenantId, 'users').where({ email: null }).first()).toBeUndefined();
      // Only a genuinely author-less note stays a system comment.
      expect(unsigned.contact_id).toBeNull();
      expect(unsigned.actor_reference_id).toBeNull();

      // The thread carries the comment's date too, so the conversation reads right.
      const threads = await tenantTable(fixture.tenantId, 'comment_threads').orderBy('created_at', 'asc');
      expect(threads.map((row: any) => new Date(row.created_at).toISOString())).toEqual([
        '2024-04-01T09:00:00.000Z',
        '2024-04-02T09:00:00.000Z',
        '2024-04-03T09:00:00.000Z',
      ]);
      expect(await outcomeWarnings(fixture.tenantId, migrationJobId, 'ticket_comments')).toEqual([]);
    }, HOOK_TIMEOUT);

    it('reuses one retained author per distinct name and organization across a run', async () => {
      const fixture = await createFixture();
      await applyHistory(
        fixture,
        'author-reuse',
        historyRows({ title: 'Repeat visitor', created_at: '2024-04-01T08:00:00Z' }, [
          { body: 'One', author_name: 'Alex Burke', author_organization: 'Example MSP', created_at: '2024-04-01T09:00:00Z' },
          { body: 'Two', author_name: 'Alex Burke', author_organization: 'Example MSP', created_at: '2024-04-01T10:00:00Z' },
          { body: 'Three', author_name: 'Priya Nandal', created_at: '2024-04-01T11:00:00Z' },
        ])
      );
      const references = await tenantTable(fixture.tenantId, 'collaboration_actor_references').select('*');
      expect(references).toHaveLength(2);
      // An author who named no organization is labelled for where the history
      // came from, never with the manifest's machine slug.
      const priya = references.find((row: any) => row.display_name === 'Priya Nandal');
      expect(priya.organization_name).toBe('Imported history');
    }, HOOK_TIMEOUT);

    it('imports a comment dated before its ticket with a warning instead of a failure', async () => {
      const fixture = await createFixture();
      const { migrationJobId, result } = await applyHistory(
        fixture,
        'comment-before-ticket',
        historyRows({ title: 'Comment predates ticket', created_at: '2024-04-10T08:00:00Z' }, [
          { body: 'Written before the ticket existed', created_at: '2024-01-01T09:00:00Z' },
        ])
      );
      expect(result).toMatchObject({ failed: 0 });
      const comment = await tenantTable(fixture.tenantId, 'comments').first();
      expect(new Date(comment.created_at).getFullYear()).not.toBe(2024);
      const warnings = await outcomeWarnings(fixture.tenantId, migrationJobId, 'ticket_comments');
      expect(warnings.join(' ')).toBe('COMMENT_SOURCE_DATE_UNUSABLE');
    }, HOOK_TIMEOUT);

    it('records the source ticket number as the imported ticket\'s origin, and indexes it for search', async () => {
      const fixture = await createFixture();
      const { migrationJobId } = await applyHistory(
        fixture,
        'source-number',
        historyRows({
          title: 'Quoted by its old number',
          created_at: '2024-07-01T08:00:00Z',
          source_ticket_number: 'SR-77421',
        })
      );

      const ticket = await tenantTable(fixture.tenantId, 'tickets')
        .where({ title: 'Quoted by its old number' })
        .first();
      const link = await tenantTable(fixture.tenantId, 'external_entity_links')
        .where({ entity_id: ticket.ticket_id })
        .first();
      expect(link).toMatchObject({
        entity_type: 'ticket',
        relationship: 'origin',
        system: 'psa_import',
        external_id: 'SR-77421',
        // The manifest's source system, so the badge says where it came from.
        realm: 'fixture',
        url: null,
        portal_visible: true,
      });
      // Alga's own number is untouched by the source number.
      expect(ticket.ticket_number).not.toBe('SR-77421');

      expect(await new MigrationReportService(db, fixture.tenantId).getRetainedHistory(migrationJobId)).toMatchObject({ ticketsWithCreatedAt: 1, ticketsWithSourceNumber: 1 });
      // Exercise the persisted search path immediately after apply; no backfill or event.
      const acl = { userId: fixture.ownerUserId, permissions: ['ticket:read'], clientAccess: { mode: 'all' as const }, canSearchTicketOrigins: true };
      const page = await runSearchPage({ knex: db, tenant: fixture.tenantId, query: 'SR-77421', allowedTypes: ['ticket'], acl });
      expect(page.hits.map((hit) => hit.id)).toContain(ticket.ticket_id);
      const deniedAcl = { ...acl, canSearchTicketOrigins: false };
      const denied = await runSearchPage({ knex: db, tenant: fixture.tenantId, query: 'SR-77421', allowedTypes: ['ticket'], acl: deniedAcl });
      expect(denied.hits).toEqual([]);
      expect(denied.countsByType.ticket ?? 0).toBe(0);
      const byTitle = await runSearchPage({ knex: db, tenant: fixture.tenantId, query: 'Quoted by its old number', allowedTypes: ['ticket'], acl: deniedAcl });
      expect(byTitle.hits.map(hit => hit.id)).toContain(ticket.ticket_id);
      expect(JSON.stringify(byTitle)).not.toContain('SR-77421');
      const doc = await ticketIndexer.loadOne(db, fixture.tenantId, ticket.ticket_id);
      expect(doc?.subtitle).toContain('SR-77421');
      expect(doc?.metadata).toMatchObject({ identifier: ticket.ticket_number, originIdentifier: 'SR-77421' });
      const batch = await ticketIndexer.loadBatch(db, fixture.tenantId, null, 50);
      expect(batch.find((entry) => entry.objectId === ticket.ticket_id)?.subtitle).toContain('SR-77421');
      // A private origin cannot enter any shared search field or query result.
      await tenantTable(fixture.tenantId, 'external_entity_links').where({ entity_id: ticket.ticket_id }).update({ portal_visible: false });
      const privateDoc = await ticketIndexer.loadOne(db, fixture.tenantId, ticket.ticket_id);
      expect(JSON.stringify(privateDoc)).not.toContain('SR-77421');
      await upsertSearchDoc(db, privateDoc!);
      const hiddenPage = await runSearchPage({ knex: db, tenant: fixture.tenantId, query: 'SR-77421', allowedTypes: ['ticket'] });
      expect(hiddenPage.hits).toEqual([]);

    }, HOOK_TIMEOUT);

    it('keeps the transaction usable when another writer claims the source identity after the pre-check', async () => {
      const fixture = await createFixture();
      const { migrationJobId } = await applyHistory(fixture, 'source-race',
        historyRows({ title: 'Race winner', created_at: '2024-07-01T08:00:00Z' }));
      const winner = await tenantTable(fixture.tenantId, 'tickets').first();
      const { result: secondResult } = await applyHistory(fixture, 'source-race-second', {
        tickets: [{ package_record_id: 'second-ticket', source_record_id: 'second-ticket',
          external_identifier_namespace: NS, title: 'Race loser', status_name: 'Open', priority_name: 'High' }],
      });
      const loser = await tenantTable(fixture.tenantId, 'tickets').where({ title: 'Race loser' }).first();
      const context = new ApplierContext(fixture.tenantId, migrationJobId, 1, fixture.ownerUserId, {}, {} as any, undefined, 'fixture');
      await db.transaction(async trx => {
        // Pause the insert boundary, after both advisory reads, to commit a
        // competing writer on a different connection against an existing ticket.
        const execute = (trx.client as any)._query;
        const intercept = vi.spyOn(trx.client as any, '_query').mockImplementation(async function(this: any, conn: any, query: any) {
          if (query.sql.startsWith('insert into "external_entity_links"')) {
            intercept.mockRestore();
            await db.transaction(other => recordSourceTicketNumber(other, context, winner.ticket_id, 'RACE-42', NS));
          }
          return execute.call(this, conn, query);
        });
        try {
          expect(await recordSourceTicketNumber(trx, context, loser.ticket_id, 'RACE-42', NS)).toEqual(['SOURCE_NUMBER_CONFLICT']);
          // This would fail with 25P02 after a caught PostgreSQL uniqueness error.
          expect(await trx('tickets').where({ tenant: fixture.tenantId, ticket_id: loser.ticket_id }).first()).toBeDefined();
        } finally { intercept.mockRestore(); }
      });
      expect(await tenantTable(fixture.tenantId, 'external_entity_links').where({ external_id: 'RACE-42' })).toHaveLength(1);
      expect(secondResult.failed).toBe(0);
    }, HOOK_TIMEOUT);

    it('records the close-rule bypass for a ticket imported already closed on a gated board', async () => {
      const fixture = await createFixture();
      await tenantTable(fixture.tenantId, 'board_close_rules').insert({
        tenant: fixture.tenantId,
        board_id: fixture.boardId,
        require_resolution_comment: true,
      });
      await applyHistory(
        fixture,
        'close-bypass',
        historyRows({
          title: 'Closed in the old system',
          status_name: 'Closed',
          created_at: '2024-08-01T08:00:00Z',
          closed_at: '2024-08-02T08:00:00Z',
        })
      );
      const audit = await tenantTable(fixture.tenantId, 'ticket_audit_logs')
        .where({ event_type: 'TICKET_CLOSE_RULES_BYPASSED' })
        .first();
      expect(audit).toBeDefined();
      expect(typeof audit.details === 'string' ? JSON.parse(audit.details) : audit.details).toMatchObject({
        bypass_source: 'import',
      });
    }, HOOK_TIMEOUT);

    it('writes no events, notifications or SLA rows for imported tickets and comments', async () => {
      const fixture = await createFixture();
      await applyHistory(
        fixture,
        'silent-import',
        historyRows({ title: 'Imported silently', created_at: '2024-09-01T08:00:00Z' }, [
          { body: 'From the requester', author_package_record_id: 'contact-jane', created_at: '2024-09-01T09:00:00Z' },
        ])
      );

      const ticket = await tenantTable(fixture.tenantId, 'tickets').where({ title: 'Imported silently' }).first();
      // A client comment normally flips the response state and starts the
      // first-response clock; an imported one must not.
      expect(ticket.response_state).toBeNull();

      // No TICKET_COMMENT_ADDED intent: a published comment that would fan out
      // carries a publication payload and event id. An imported one has neither.
      const comment = await tenantTable(fixture.tenantId, 'comments').first();
      expect(comment.comment_publication_payload).toBeNull();
      expect(comment.scheduled_publish_event_id).toBeNull();
      expect(comment.schedule_job_id).toBeNull();

      // No SLA clocks or notifications were recorded for the imported records.
      for (const table of ['sla_audit_log', 'sla_notifications_sent', 'notification_logs']) {
        if (!(await db.schema.hasTable(table))) continue;
        const row = await tenantTable(fixture.tenantId, table).count({ count: '*' }).first();
        expect(Number((row as { count: string | number }).count)).toBe(0);
      }

      // The only ticket activity an import writes is the close-rule bypass on a
      // gated board; this board has no gates, so there is none at all.
      expect(await tenantTable(fixture.tenantId, 'ticket_audit_logs').select('event_type')).toEqual([]);
    }, HOOK_TIMEOUT);

    it('stays as silent for a client comment it could not date', async () => {
      const fixture = await createFixture();
      // Response-state tracking is on for this tenant, so the silence below is
      // the import's doing and not a disabled feature.
      expect(await isResponseStateTrackingEnabled(fixture.tenantId, db)).toBe(true);

      // The ticket's own date is impossible, so it falls back to the import
      // time — which makes every source comment date earlier than the ticket
      // and pushes the comments onto their fallback too.
      const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const { migrationJobId, result } = await applyHistory(
        fixture,
        'undated-client-comments',
        historyRows({ title: 'Undated history', created_at: future }, [
          // Carries no date at all, as a generic CSV comments sheet may not.
          { body: 'From the requester, undated', author_package_record_id: 'contact-jane' },
          // Carries a date the model refuses once the ticket has fallen back.
          {
            body: 'From the requester, dated before the ticket',
            author_package_record_id: 'contact-jane',
            created_at: '2024-01-01T09:00:00Z',
          },
        ])
      );
      expect(result).toMatchObject({ failed: 0 });

      const ticket = await tenantTable(fixture.tenantId, 'tickets').where({ title: 'Undated history' }).first();
      // A live client comment flips the ticket to awaiting-response and
      // publishes TICKET_RESPONSE_STATE_CHANGED; an imported one never does,
      // whatever date it ended up with.
      expect(ticket.response_state).toBeNull();

      const comments = await tenantTable(fixture.tenantId, 'comments').select(
        'author_type',
        'comment_publication_payload',
        'scheduled_publish_event_id'
      );
      expect(comments).toHaveLength(2);
      expect(comments.map((row: any) => row.author_type)).toEqual(['client', 'client']);
      expect(comments.every((row: any) => row.comment_publication_payload === null)).toBe(true);
      expect(comments.every((row: any) => row.scheduled_publish_event_id === null)).toBe(true);

      // Only the comment with an unusable stamp is reported; the undated one
      // had nothing to carry.
      const warnings = await outcomeWarnings(fixture.tenantId, migrationJobId, 'ticket_comments');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toBe('COMMENT_SOURCE_DATE_UNUSABLE');
    }, HOOK_TIMEOUT);

    it('re-running a carried-history import changes nothing', async () => {
      const fixture = await createFixture();
      const rows = historyRows(
        {
          title: 'Imported once',
          status_name: 'Closed',
          created_at: '2024-10-01T08:00:00Z',
          closed_at: '2024-10-02T08:00:00Z',
          source_ticket_number: 'SR-90001',
        },
        [{ body: 'One comment', author_name: 'Alex Burke', created_at: '2024-10-01T09:00:00Z' }]
      );
      const { migrationJobId, result } = await applyHistory(fixture, 'idempotent-history', rows);
      expect(result).toMatchObject({ created: 4, skipped: 0, failed: 0 });

      const before = {
        tickets: await tenantTable(fixture.tenantId, 'tickets').select('ticket_id', 'entered_at', 'closed_at'),
        comments: await tenantTable(fixture.tenantId, 'comments').select('comment_id', 'created_at'),
        links: await tenantTable(fixture.tenantId, 'external_entity_links').select('link_id', 'external_id'),
        references: await tenantTable(fixture.tenantId, 'collaboration_actor_references').select('actor_reference_id'),
      };

      const second = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
        migrationJobId,
        fixture.ownerUserId
      );
      expect(second).toMatchObject({ created: 0, skipped: 4, failed: 0 });
      expect(await tenantTable(fixture.tenantId, 'tickets').select('ticket_id', 'entered_at', 'closed_at')).toEqual(before.tickets);
      expect(await tenantTable(fixture.tenantId, 'comments').select('comment_id', 'created_at')).toEqual(before.comments);
      expect(await tenantTable(fixture.tenantId, 'external_entity_links').select('link_id', 'external_id')).toEqual(before.links);
      expect(await tenantTable(fixture.tenantId, 'collaboration_actor_references').select('actor_reference_id')).toEqual(before.references);
    }, HOOK_TIMEOUT);
  });
});
