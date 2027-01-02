import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import ExcelJS from 'exceljs';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';

import { featureFlags } from '@alga-psa/core/server';
import { StorageService } from '@alga-psa/storage/StorageService';
import { getUploadPolicy, validateSystemArtifact } from '@alga-psa/storage/config/storage';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { MigrationApplyInterruptedError } from '@alga-psa/jobs/lib/migrations/apply/interruption';
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { withPackageFile } from '@alga-psa/jobs/lib/migrations/packageFile';
import { readCatalogRateRevision, runWithTenant, tenantDb } from '@alga-psa/db';
import { buildUnifiedTicketTimeline } from '@alga-psa/shared/lib/ticketActivity';
import { isResponseStateTrackingEnabled } from '@alga-psa/shared/lib/tickets/responseState';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { convertPriceBookSpreadsheet, convertSpreadsheets, inferPriceBookMapping, inferSpreadsheetMapping } from '@alga-psa/migration-connectors/csv';
import { createServiceCore } from '@alga-psa/billing/lib/catalog/serviceCatalogCore';
import Quote from '@alga-psa/billing/models/quote';
import QuoteItem from '@alga-psa/billing/models/quoteItem';
import { activateDuePriceBookItems, discardDraftPriceBook, findOrCreateDraftPriceBook, loadCatalogAsOf, withdrawScheduledPriceBook } from '@alga-psa/billing/lib/catalog/priceBooks';
import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';
import { downloadPriceBookCsvAction, makePriceBookActiveAgainAction, previewMakePriceBookActiveAgainAction } from '@alga-psa/billing/actions/priceBookActions';
import { getTenantLocalToday } from '@alga-psa/shared/billingClients';
import { buildSamplePackage, sampleEntityRows } from '@alga-psa/migration-sdk';
import { runSearchPage } from '@alga-psa/search/query';
import { prepareSearchVisibility } from '@alga-psa/search/acl';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { ticketIndexer } from '@alga-psa/search/indexers/ticket';
import { AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY, type AmpPackageRows } from '@alga-psa/migration-spec';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import {
  executeMigrationJob, getMigrationJobDetails, getMigrationReportCsv, loadMigrationConfigurationOptions,
  preflightMigrationJob, saveMigrationConfiguration,
} from '../../lib/migrations/migrationActions';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import { ENTITY_APPLIERS } from '../../lib/migrations/appliers/entityAppliers';
import { TicketService } from '../../lib/api/services/TicketService';
import { recordSourceTicketNumber } from '../../lib/migrations/appliers/carriedHistory';
import { ApplierContext } from '../../lib/migrations/appliers/context';
import { MigrationReportService } from '../../lib/migrations/MigrationReportService';
import { configurationForPriceBookJob } from '../../lib/migrations/priceBookJobIdentity';
import { spreadsheetImportNamespace } from '@alga-psa/jobs/lib/migrations/spreadsheetNamespace';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';
import { createFixedPlanAssignment, createTestService, setLineProvenance } from '../../../test-utils/billingTestHelpers';
import { loadFixedLineRateInputs, toResolverInput } from '@alga-psa/billing/lib/billing/pricing/loadFixedLineRateInputs';
import { resolveFixedLineRate } from '@alga-psa/billing/lib/billing/pricing/resolveFixedLineRate';
import { writeServiceCatalogPricing } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';

vi.unmock('redis');

const HOOK_TIMEOUT = 180_000;

// The price book appliers re-check RBAC. The fixture user has no roles, so the
// permission answer is a per-test allow list rather than a seeded role graph.
const permissionGrants = vi.hoisted(() => ({ allowed: new Set<string>(), asked: [] as string[] }));
const sessionUser = vi.hoisted(() => ({ value: null as null | { user_id: string; tenant: string } }));
const withSessionUser = vi.hoisted(() => vi.fn((handler: any) => async (...args: any[]) => {
  if (!sessionUser.value) throw new Error('Test session user is not configured');
  return handler({ user_type: 'internal', ...sessionUser.value }, { tenant: sessionUser.value.tenant }, ...args);
}));
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/user-composition/actions')>()),
  getCurrentUser: vi.fn(async () => sessionUser.value),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: withSessionUser,
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => permissionGrants.allowed.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/withAuth')>()),
  withAuth: withSessionUser,
}));
vi.mock('@alga-psa/core/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/server')>()),
  featureFlags: { isEnabled: vi.fn(async () => true) },
}));
vi.mock('next/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/cache')>()),
  revalidatePath: vi.fn(),
}));
// Evaluate the commercial-read rule against the same grant set as hasPermission (service:read or billing:read).
vi.mock('@alga-psa/auth/lib/commercialAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/lib/commercialAccess')>()),
  hasCommercialReadPermission: vi.fn(async () =>
    permissionGrants.allowed.has('service:read') || permissionGrants.allowed.has('billing:read')),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => {
    permissionGrants.asked.push(`${resource}:${action}`);
    return permissionGrants.allowed.has(`${resource}:${action}`);
  }),
}));

// The shared catalog query checks permissions here. Honour the per-test allow list on top of the real role grants
// that the appliers rely on.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/rbac')>();
  return {
    ...actual,
    hasPermission: vi.fn(async (...args: Parameters<typeof actual.hasPermission>) =>
      permissionGrants.allowed.has(`${args[1]}:${args[2]}`) || actual.hasPermission(...args)),
  };
});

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
  await tenantTable(tenantId, 'migration_mapping_profiles').del();
  await tenantTable(tenantId, 'asset_type_registry').del();
  await tenantTable(tenantId, 'vendor_products').del();
  await tenantTable(tenantId, 'product_inventory_settings').del();
  await tenantTable(tenantId, 'vendors').del();
  await tenantTable(tenantId, 'service_prices').del();
  await tenantTable(tenantId, 'catalog_price_books').del();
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
  await tenantTable(tenantId, 'time_entries').del();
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
  await tenantTable(tenantId, 'contract_line_unit_pricing_revisions').del();
  await tenantTable(tenantId, 'contract_pricing_schedules').del();
  await tenantTable(tenantId, 'contract_line_services').del();
  await tenantTable(tenantId, 'contract_line_service_fixed_config').del();
  await tenantTable(tenantId, 'user_type_rates').del();
  await tenantTable(tenantId, 'contract_line_service_rate_tiers').del();
  await tenantTable(tenantId, 'contract_line_service_hourly_configs').del();
  await tenantTable(tenantId, 'contract_line_service_usage_config').del();
  await tenantTable(tenantId, 'recurring_service_periods').del();
  await tenantTable(tenantId, 'invoices').del();
  await tenantTable(tenantId, 'contract_line_service_configuration').del();
  if (await db.schema.hasTable('client_contract_lines')) {
    await tenantTable(tenantId, 'client_contract_lines').del();
  }
  await tenantTable(tenantId, 'contract_lines').del();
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
  // StorageService.deleteFile soft-deletes artifacts and retains uploader/deleter FKs.
  await tenantTable(tenantId, 'external_files').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

async function applyMigrationThroughIsolatedTemporal(fixture: Fixture, migrationJobId: string, expectedFailure?: RegExp): Promise<void> {
  const token = `mc3-${uuidv4().slice(0, 8)}`;
  const envNames = ['REDIS_HOST', 'REDIS_PORT', 'REDIS_PREFIX', 'REDIS_EVENT_STREAM_PREFIX',
    'REDIS_EVENT_CONSUMER_GROUP', 'REDIS_PASSWORD', 'redis_password', 'SECRET_READ_CHAIN'] as const;
  const priorEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  let containerId: string | undefined;
  let environment: TestWorkflowEnvironment | undefined;
  let runner: { stop(): Promise<void> } | undefined;
  let resetRunner: (() => void) | undefined;
  let eventBus: { close(): Promise<void> } | undefined;
  try {
    // Earlier tests in this file may have initialized the process-wide EventBus
    // singleton against the default Redis endpoint; close and clear it before
    // resetting modules so this test binds cleanly to its isolated Redis container.
    const eventBusKey = Symbol.for('alga.eventBus.v1');
    const existingBus = (globalThis as Record<symbol, { close?: () => Promise<void> } | undefined>)[eventBusKey];
    if (existingBus?.close) {
      await existingBus.close().catch(() => undefined);
    }
    delete (globalThis as Record<symbol, unknown>)[eventBusKey];

    // Native domain writes still publish events. Keep those off shared Redis,
    // even though migration_apply no longer forwards through the event bus.
    vi.resetModules();
    containerId = execFileSync('docker', ['run', '--detach', '--rm', '--name', `amp-native-redis-${token}`,
      '--publish', '127.0.0.1::6379', 'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no'], { encoding: 'utf8' }).trim();
    const mapping = execFileSync('docker', ['port', containerId, '6379/tcp'], { encoding: 'utf8' }).trim().split('\n')[0];
    const port = mapping?.match(/:(\d+)$/)?.[1];
    if (!port) throw new Error('Could not read isolated Redis port');
    Object.assign(process.env, {
      REDIS_HOST: '127.0.0.1', REDIS_PORT: port, REDIS_PREFIX: `amp-${token}:`,
      REDIS_EVENT_STREAM_PREFIX: `amp-events-${token}:`, REDIS_EVENT_CONSUMER_GROUP: `amp-${token}`,
      REDIS_PASSWORD: '', redis_password: '', SECRET_READ_CHAIN: 'env',
    });
    const usePackagedWorker = process.env.AMP_PACKAGED_TEMPORAL_WORKER === '1';
    const workerActivitiesPath = fileURLToPath(new URL(usePackagedWorker
      ? '../../../../ee/temporal-workflows/dist/ee/temporal-workflows/src/activities/job-activities.js'
      : '../../../../ee/temporal-workflows/src/activities/job-activities.ts', import.meta.url));
    const activities = await import(workerActivitiesPath);
    const { Worker } = await import('@temporalio/worker');
    const { TemporalJobRunner } = await import('@alga-psa/jobs/runners/TemporalJobRunner');
    resetRunner = () => TemporalJobRunner.reset();
    eventBus = (await import('@alga-psa/event-bus')).getEventBus();
    environment = await TestWorkflowEnvironment.createLocal({ server: { namespace: `amp-native-${token}`, executable: { type: 'cached-download', version: 'v1.5.1' } } });
    await activities.initializeJobHandlersForWorker();
    const temporalRunner = await TemporalJobRunner.create({ address: environment.address, namespace: environment.namespace, taskQueue: 'alga-jobs' });
    runner = temporalRunner;
    temporalRunner.registerHandler({ name: 'migration_apply', handler: async () => {}, timeoutMs: 60 * 60 * 1000, workflowExecutionTimeoutMs: 13 * 60 * 60 * 1000 });
    await temporalRunner.start();
    const queuedAt = new Date().toISOString();
    await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).update({ state: 'queued', queued_at: queuedAt });
    const scheduled = await temporalRunner.scheduleJob('migration_apply', { tenantId: fixture.tenantId, userId: fixture.ownerUserId, migrationJobId, migrationQueuedAt: queuedAt });
    if (!scheduled.externalId) throw new Error('Temporal schedule did not return its workflow ID');
    const worker = await Worker.create({
      connection: environment.nativeConnection, namespace: environment.namespace, taskQueue: 'alga-jobs',
      workflowsPath: fileURLToPath(new URL(usePackagedWorker
        ? '../../../../ee/temporal-workflows/dist/ee/temporal-workflows/src/workflows/generic-job-workflow.js'
        : '../../../../ee/temporal-workflows/src/workflows/generic-job-workflow.ts', import.meta.url)),
      activities: { executeJobHandler: activities.executeJobHandler, updateJobStatus: activities.updateJobStatus, createJobDetail: activities.createJobDetail },
    });
    const completion = worker.runUntil(environment.client.workflow.getHandle(scheduled.externalId).result());
    if (expectedFailure) {
      await expect(completion).rejects.toBeDefined();
    } else {
      expect((await completion).success).toBe(true);
    }
    const row = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
    expect(row.state).toBe(expectedFailure ? 'failed' : 'completed');
    if (expectedFailure) expect(String(row.error)).toMatch(expectedFailure);
    const runnerRow = await tenantTable(fixture.tenantId, 'jobs').where({ job_id: scheduled.jobId }).first();
    const metadata = typeof runnerRow.metadata === 'string' ? JSON.parse(runnerRow.metadata) : runnerRow.metadata;
    expect(metadata?.serverExecution).toBeUndefined();
  } finally {
    await eventBus?.close().catch(() => undefined);
    await runner?.stop().catch(() => undefined);
    resetRunner?.();
    await environment?.teardown().catch(() => undefined);
    vi.resetModules();
    try {
      if (containerId) execFileSync('docker', ['stop', containerId], { stdio: 'ignore' });
    } finally {
      for (const name of envNames) {
        if (priorEnv[name] === undefined) delete process.env[name];
        else process.env[name] = priorEnv[name];
      }
    }
  }
}

// Keep main's price-book scenarios unchanged; their historical helper name
// now executes the native activity and asserts that no server forwarding ran.
const applyMigrationThroughIsolatedTemporalAndEventBus = applyMigrationThroughIsolatedTemporal;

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
  await grantUserPermissions(db, tenantId, ownerUserId, [
    { resource: 'contact', action: 'create' },
    // Importing time on a ticket needs ticket:read, like logging it.
    { resource: 'ticket', action: 'read' },
  ]);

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

/**
 * The original six-entity sample. The catalog entities (products, services,
 * their catalog_prices and vendor offers) need a service type and reference each
 * other, so they have their own tests; dropping a parent drops its dependants.
 */
function legacySampleRows(): AmpPackageRows {
  const rows = sampleEntityRows();
  delete rows.products;
  delete rows.services;
  delete rows.catalog_prices;
  delete rows.vendor_products;
  delete rows.checkouts;
  delete rows.licenses;
  delete rows.stock_locations;
  delete rows.product_stock;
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

const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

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

  it('T015 resumes an interrupted worker-entry apply through the ledger without double-writing', async () => {
    const fixture = await createFixture();
    const jobId = await stageAndConfigure(fixture, buildPackage('native-resume-mc3'));
    const queuedAt = new Date().toISOString();
    const runnerId = uuidv4();
    await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).update({ state: 'queued', queued_at: queuedAt });
    const message = { id: runnerId, data: { tenantId: fixture.tenantId, userId: fixture.ownerUserId, migrationJobId: jobId, migrationQueuedAt: queuedAt } } as any;
    const original = (MigrationDomainApplier.prototype as any).applyEntity;
    const interrupted = vi.spyOn(MigrationDomainApplier.prototype as any, 'applyEntity').mockImplementationOnce(async function(this: MigrationDomainApplier, ...args: any[]) {
      await original.apply(this, args);
      // The first entity's transactions and ledger are committed. Simulate
      // losing the activity before its next entity checkpoint.
      throw new MigrationApplyInterruptedError('forced interruption after committed entity');
    });
    try {
      await expect(handleMigrationApplyJob(message, { signal: new AbortController().signal })).rejects.toThrow('Migration activity interrupted');
    } finally { interrupted.mockRestore(); }
    expect((await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).first()).state).toBe('applying');
    await handleMigrationApplyJob(message, { signal: new AbortController().signal });
    expect((await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).first()).state).toBe('completed');
    const identities = await tenantTable(fixture.tenantId, 'migration_identity_mappings').where({ migration_job_id: jobId });
    const expected = legacySampleRows();
    for (const entity of ALL_ENTITY_TYPES) {
      const mappings = identities.filter(row => row.entity_type === entity);
      expect(mappings).toHaveLength(expected[entity]!.length);
      expect(new Set(mappings.map(row => row.target_entity_id)).size).toBe(mappings.length);
    }
    const created = await tenantTable(fixture.tenantId, 'migration_record_outcomes').where({ migration_job_id: jobId, action: 'created' });
    expect(new Set(created.map(row => row.migration_staged_record_id)).size).toBe(created.length);
    const skipped = await tenantTable(fixture.tenantId, 'migration_record_outcomes').where({ migration_job_id: jobId, action: 'skipped' });
    expect(skipped.length).toBeGreaterThan(0);
    // A repeated successful activity delivery performs no further writes.
    await handleMigrationApplyJob(message, { signal: new AbortController().signal });
    expect(await tenantTable(fixture.tenantId, 'migration_identity_mappings').where({ migration_job_id: jobId })).toHaveLength(identities.length);
  }, 180_000);

  it('rejects a deleted interaction type when a resumed apply reuses its mapping', async () => {
    const fixture = await createFixture();
    const { tenantId: tenant, ownerUserId } = fixture;
    const migration_job_id = await createJob(fixture);
    await tenantTable(tenant, 'migration_jobs').where({ migration_job_id }).update({
      created_target: true,
      target_policies: { createTargetTenant: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true },
    });
    const staged = { tenant, migration_job_id, namespace: 'workspace', validation_state: 'valid' };
    await tenantTable(tenant, 'migration_staged_records').insert({
      ...staged, entity_type: 'interaction_kinds', package_record_id: 'call', source_record_id: 'call',
      payload: { name: 'Imported call' },
    });
    const apply = () => new MigrationDomainApplier(db, tenant).applyJob(migration_job_id, ownerUserId);
    expect(await apply()).toMatchObject({ created: 1, failed: 0 });
    const mapping = await tenantTable(tenant, 'migration_identity_mappings')
      .where({ migration_job_id, entity_type: 'interaction_kinds' }).first();
    expect(await tenantTable(tenant, 'interaction_types').where({ type_id: mapping.target_entity_id }).del()).toBe(1);

    const migration_staged_record_id = uuidv4();
    await tenantTable(tenant, 'migration_staged_records').insert({
      ...staged, migration_staged_record_id, entity_type: 'interactions', package_record_id: 'note', source_record_id: 'note',
      payload: { title: 'Call notes', kind_package_record_id: 'call' },
    });
    expect(await apply()).toMatchObject({ skipped: 1, created: 0, failed: 1 });
    expect(await tenantTable(tenant, 'migration_record_outcomes').where({ migration_staged_record_id }).first())
      .toMatchObject({ action: 'failed', errors: ['INTERACTION_TYPE_MISSING'] });
    expect(await tenantTable(tenant, 'interactions').where({ type_id: mapping.target_entity_id })).toHaveLength(0);
    expect(await tenantTable(tenant, 'migration_identity_mappings').where({ migration_job_id, entity_type: 'interactions' })).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('T015 honors cancel_requested_at through the native package handler', async () => {
    const fixture = await createFixture();
    const jobId = await stageAndConfigure(fixture, buildPackage('native-cancel-mc3'));
    const queuedAt = new Date().toISOString();
    await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).update({ state: 'queued', queued_at: queuedAt, cancel_requested_at: new Date() });
    await handleMigrationApplyJob({ id: uuidv4(), data: { tenantId: fixture.tenantId, userId: fixture.ownerUserId, migrationJobId: jobId, migrationQueuedAt: queuedAt } } as any, { signal: new AbortController().signal });
    expect((await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).first()).state).toBe('cancelled');
    expect(await tenantTable(fixture.tenantId, 'migration_identity_mappings').where({ migration_job_id: jobId })).toHaveLength(0);
  }, 180_000);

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
        expect(await stagedCountsByEntity(fixture.tenantId, jobId)).toEqual(
          Object.fromEntries(Object.entries(baseline.stagedCounts).filter(([, count]) => count !== 0))
        );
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

  it('remembers confirmed mappings at job start and reuses them for matching spreadsheets only', async () => {
    const { tenantId, ownerUserId } = await createFixture();
    const other = await createFixture();
    const { POST: inspect } = await import('../../app/api/migrations/jobs/inspect/route');
    const { POST: start } = await import('../../app/api/migrations/jobs/route');
    const scheduleJob = vi.fn();
    const testRunner = { scheduleJob } as unknown as Awaited<ReturnType<typeof import('../../lib/jobs/JobRunnerFactory').getJobRunner>>;
    const initialize = vi.spyOn(await import('../../lib/jobs/initializeJobRunner'), 'initializeJobRunner').mockResolvedValue(testRunner);
    const runner = vi.spyOn(await import('../../lib/jobs/JobRunnerFactory'), 'getJobRunner').mockResolvedValue(testRunner);
    const previousPermissions = permissionGrants.allowed;
    permissionGrants.allowed = new Set(['import_export:manage']);
    sessionUser.value = { tenant: tenantId, user_id: ownerUserId };

    const profiles = () => tenantTable(tenantId, 'migration_mapping_profiles');
    const uploads = () => tenantTable(tenantId, 'document_upload_sessions');
    const storedIds: string[] = [];
    const spreadsheet = 'Name,Email,__proto__,Extra\nAlex,alex@example.invalid,555-1234,ignored\n';
    const readColumns = async (body: string | Uint8Array<ArrayBuffer>, entityType = 'contacts') => {
      const response = await inspect(new Request('http://test/api/migrations/jobs/inspect', {
        method: 'POST', body,
        headers: {
          'x-amp-entity-type': entityType,
          'x-amp-file-name': typeof body === 'string' ? 'contacts.csv' : 'contacts.xlsx',
        },
      }));
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(200);
      return result;
    };
    const confirm = async (
      fileId: string,
      columnMapping?: Record<string, string>,
      columns?: { headers: string[]; sourceHeaders: string[] },
    ) => {
      const response = await start(new Request('http://test/api/migrations/jobs', {
        method: 'POST',
        body: JSON.stringify({
          fileIds: [fileId], sourceType: 'generic', entityType: 'contacts', columnMapping,
          spreadsheetHeaders: columns?.headers, spreadsheetSourceHeaders: columns?.sourceHeaders,
        }),
      }));
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(201);
      expect(scheduleJob).toHaveBeenLastCalledWith('migration_prepare', expect.objectContaining({
        migrationJobId: result.migrationJobId, tenantId,
      }));
      return result.migrationJobId as string;
    };
    const completedUpload = async (fileName: string, body: string | Uint8Array<ArrayBuffer>) => {
      const mime = typeof body === 'string' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      const bytes = Buffer.from(body);
      const source = path.join(packageDir, fileName);
      fs.writeFileSync(source, bytes);
      const stored = await runWithTenant(tenantId, () =>
        StorageService.uploadStream(tenantId, fs.createReadStream(source), fileName, {
          size: bytes.length, mime_type: mime, uploaded_by_id: ownerUserId, origin: 'system-artifact',
        }));
      storedIds.push(stored.file_id);
      await uploads().insert({
        tenant: tenantId, session_id: uuidv4(), uploaded_by: ownerUserId, file_id: stored.file_id,
        file_name: fileName, mime_type: mime, declared_size: bytes.length, committed_offset: bytes.length,
        chunk_size: bytes.length, write_handle: {}, storage_path: fileName,
        status: 'completed', purpose: 'migration-source', expires_at: new Date(),
      });
      return stored.file_id;
    };

    try {
      const inferred = { Name: 'full_name', Email: 'email' };
      const inspection = await readColumns(spreadsheet);
      expect(inspection.mapping).toEqual(inferred);
      expect(await profiles()).toEqual([]);
      const fileId = await completedUpload('contacts.csv', spreadsheet);
      await confirm(fileId);
      expect(await profiles()).toEqual([]);

      const firstMapping = { Name: 'first_name', Email: 'email', ['__proto__']: 'phone' };
      await confirm(fileId, firstMapping, inspection);
      const [saved] = await profiles();
      expect(saved).toMatchObject({ tenant: tenantId, entity_type: 'contacts' });
      expect(await readColumns(spreadsheet)).toMatchObject({
        proposalSource: 'saved', mapping: firstMapping, inferredMapping: inferred,
      });
      expect(await readColumns(spreadsheet.replace('Name,Email', ' name ,EMAIL'))).toMatchObject({
        proposalSource: 'saved', mapping: { ' name ': 'first_name', EMAIL: 'email', ['__proto__']: 'phone' },
      });
      expect(await readColumns(spreadsheet, 'organizations')).not.toHaveProperty('proposalSource');
      expect(await readColumns(spreadsheet.replace('Extra', 'Other'))).not.toHaveProperty('proposalSource');
      expect(await readColumns(spreadsheet.replace('Name,Email', 'Email,Name'))).not.toHaveProperty('proposalSource');

      sessionUser.value = { tenant: other.tenantId, user_id: other.ownerUserId };
      expect(await readColumns(spreadsheet)).toMatchObject({ mapping: inferred });
      expect(await readColumns(spreadsheet)).not.toHaveProperty('proposalSource');
      sessionUser.value = { tenant: tenantId, user_id: ownerUserId };

      const revised = { Name: 'last_name', Email: 'email' };
      await confirm(fileId, revised, inspection);
      expect(await profiles()).toEqual([expect.objectContaining({
        migration_mapping_profile_id: saved.migration_mapping_profile_id,
      })]);
      expect(await readColumns(spreadsheet)).toMatchObject({ proposalSource: 'saved', mapping: revised });

      const staleProfile = {
        tenant: tenantId, entity_type: 'contacts', source_signature: saved.source_signature,
        created_by: ownerUserId, updated_at: '2099-01-01T00:00:00Z',
      };
      await profiles().insert([
        { ...staleProfile, name: 'stale headers', mapping: JSON.stringify({ Removed: 'phone' }) },
        { ...staleProfile, name: 'malformed', mapping: JSON.stringify('not a mapping') },
      ]);
      expect(await readColumns(spreadsheet)).toMatchObject({ proposalSource: 'saved', mapping: revised });

      await profiles().where({ name: saved.name }).update({ mapping: JSON.stringify({ '88': 'phone', '0': 'obsolete' }) });
      expect(await readColumns(spreadsheet)).toMatchObject({ mapping: inferred });
      expect(await readColumns(spreadsheet)).not.toHaveProperty('proposalSource');

      const repeated = 'Name,Name,Email\nAlex,Sample,alex@example.invalid\n';
      const repeatedColumns = await readColumns(repeated);
      const repeatedId = await completedUpload('repeated.csv', repeated);
      const workbookMapping = { Name: 'first_name', Name_1: 'last_name', Email: 'email' };
      await confirm(repeatedId, workbookMapping, repeatedColumns);
      expect(await readColumns(repeated.replace('Name,Name,Email', 'Name,name,Email'))).toMatchObject({
        proposalSource: 'saved', mapping: { Name: 'first_name', name: 'last_name', Email: 'email' },
      });
      for (const literal of ['Name,Name_1,Email', 'Email,Name,Name']) {
        expect(await readColumns(repeated.replace('Name,Name,Email', literal))).not.toHaveProperty('proposalSource');
      }

      const workbook = new ExcelJS.Workbook();
      workbook.addWorksheet('Contacts').addRows([
        ['Name', 'Name', 'Email'],
        ['Alex', 'Sample', 'alex@example.invalid'],
      ]);
      const xlsx = new Uint8Array(await workbook.xlsx.writeBuffer());
      const inspectedWorkbook = await readColumns(xlsx);
      expect(inspectedWorkbook).toMatchObject({
        headers: ['Name', 'Name_1', 'Email'], sourceHeaders: ['Name', 'Name', 'Email'],
        sampleRows: [{ Name: 'Alex', Name_1: 'Sample', Email: 'alex@example.invalid' }],
        proposalSource: 'saved', mapping: workbookMapping,
      });
      const workbookId = await completedUpload('contacts.xlsx', xlsx);
      const migrationJobId = await confirm(workbookId, inspectedWorkbook.mapping, inspectedWorkbook);
      await handleMigrationPrepareJob(uuidv4(), { tenantId, userId: ownerUserId, migrationJobId });
      const prepared = await tenantTable(tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
      if (prepared.source_file_id) storedIds.push(prepared.source_file_id);
      expect(prepared.state).toBe('needs_configuration');
      expect(await tenantTable(tenantId, 'migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: 'contacts' }).select('payload')).toEqual([
        { payload: expect.objectContaining({ first_name: 'Alex', last_name: 'Sample', email: 'alex@example.invalid' }) },
      ]);
    } finally {
      sessionUser.value = null;
      permissionGrants.allowed = previousPermissions;
      initialize.mockRestore();
      runner.mockRestore();
      await uploads().del();
      await tenantTable(tenantId, 'migration_jobs').update({ source_file_id: null });
      await runWithTenant(tenantId, async () => {
        for (const id of storedIds) await StorageService.deleteFile(id, ownerUserId);
      });
    }
  }, HOOK_TIMEOUT);

  it('T018 stores and stages a converted package beyond the former size and row caps', async () => {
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

  it.each([
    ['nable-msp-manager', true],
    ['connectwise-psa', true],
    ['connectwise-psa', false],
  ] as const)('checks %s catalog access without Price Books and reports exclusions (prices present: %s)', async (source, hasPrices) => {
    const fixture = await createFixture();
    const { tenantId, ownerUserId } = fixture;
    const product = source === 'connectwise-psa';
    const fileCount = product ? 1001 : 1;
    const packagePath = path.join(packageDir, 'external-prices.amp');
    const ns = { external_identifier_namespace: source };
    const configuration = fullConfiguration(fixture);
    if (product) {
      const id = uuidv4();
      await tenantTable(tenantId, 'service_types').insert({ tenant: tenantId, id, name: 'Hardware', is_active: true });
      configuration.products = { serviceTypeId: id };
    }
    buildSamplePackage(packagePath, { source_system: source }, {
      ...legacySampleRows(),
      products: product ? [{ ...ns, package_record_id: 'router', source_record_id: '1', name: 'Router', sku: 'RTR', cost_currency: 'EUR' }] : [],
      catalog_prices: hasPrices ? [{ ...ns, package_record_id: 'price', source_record_id: '1', rate_minor: 1250, currency: 'EUR',
        ...(product ? { name: 'Router', item_kind: 'product' as const, product_package_record_id: 'router', sku: 'RTR' }
          : { name: 'Travel', item_kind: 'service' as const }) }] : [],
      exclusions: Array.from({ length: fileCount }, (_, index) => ({
        package_record_id: `attachment-${index + 1}`, entity_type: 'tickets' as const, entity_package_record_id: 'ticket-1001',
        reason: 'attachment_unreadable' as const, detail: `Ticket 1001 — report-${index + 1}.txt (100 bytes)`,
      })),
    });
    const job = await createJob(fixture);
    await new MigrationStager(db, tenantId).stage(job, packagePath);
    const previous = permissionGrants.allowed;
    sessionUser.value = { user_id: ownerUserId, tenant: tenantId };
    permissionGrants.allowed = new Set(['import_export:read', 'import_export:manage']);
    vi.mocked(featureFlags.isEnabled).mockResolvedValue(false);
    try {
      await runWithTenant(tenantId, async () => {
        expect((await getMigrationJobDetails(job)).state).toBe('needs_configuration');
        await saveMigrationConfiguration(job, configuration);
        const plan = await preflightMigrationJob(job);
        expect(plan.state).toBe('ready');
        expect(plan.issues.some(issue => issue.code === 'CATALOG_PRICES_DEFERRED')).toBe(hasPrices);
        if (hasPrices) {
          await expect(getMigrationReportCsv(job, 'prices')).rejects.toThrow(/billing:read is required/);
          permissionGrants.allowed.add('billing:read');
          expect(await getMigrationReportCsv(job, 'prices')).toContain(product ? 'product,RTR,Router,12.50,EUR' : 'service,,Travel,12.50,EUR');
          permissionGrants.allowed.delete('billing:read');
        }
        expect(plan.issues.find(issue => issue.code === 'ATTACHMENT_FILES_EXCLUDED')?.recordCount).toBe(fileCount);
        const csv = await getMigrationReportCsv(job, 'exclusions');
        expect(csv.split('\n')).toHaveLength(fileCount + 1);
        expect(new Set(csv.match(/report-\d+\.txt/g)).size).toBe(fileCount);
        const inspection = await tenantTable(tenantId, 'migration_reports')
          .where({ migration_job_id: job, report_type: 'inspection' }).first();
        expect(inspection.summary.exclusions).toHaveLength(product ? 0 : 1);
        expect(inspection.summary.exclusionPages).toBe(product ? 3 : 0);
        const applier = new MigrationDomainApplier(db, tenantId);
        if (product) {
          await expect(executeMigrationJob(job)).rejects.toThrow(/service:create/);
          await expect(applier.applyJob(job, ownerUserId)).rejects.toThrow(/service:create/);
          permissionGrants.allowed.add('service:create');
        }
        // Exercise execute authorization without scheduling a runner.
        await tenantTable(tenantId, 'migration_jobs').where({ migration_job_id: job }).update({ state: 'applying' });
        await expect(executeMigrationJob(job)).rejects.toThrow(/Only a ready job/);
        expect(await applier.applyJob(job, ownerUserId)).toMatchObject({ created: product ? 7 : 6, skipped: hasPrices ? 1 : 0, failed: 0 });
        expect(await tenantTable(tenantId, 'service_prices').where({ rate: 1250 })).toHaveLength(0);
        if (!hasPrices) return;
        const skipped = await tenantTable(tenantId, 'migration_record_outcomes').where({ migration_job_id: job, action: 'skipped' }).first();
        expect(JSON.stringify(skipped.warnings)).toContain('CATALOG_PRICES_DEFERRED');
      });
    } finally {
      vi.mocked(featureFlags.isEnabled).mockResolvedValue(true);
      sessionUser.value = null;
      permissionGrants.allowed = previous;
    }
  });

  it('keeps ordinary price imports gated and distinguishes an operator skip from deferral', async () => {
    const fixture = await createFixture();
    const { tenantId, ownerUserId } = fixture;
    const job = await stageAndConfigure(fixture, buildPackage('ordinary-prices', {
      catalog_prices: [{ package_record_id: 'price', source_record_id: '1', external_identifier_namespace: 'ordinary',
        name: 'Travel', item_kind: 'service', rate_minor: 1250, currency: 'EUR' }],
    }));
    await tenantTable(tenantId, 'migration_staged_records').where({ migration_job_id: job })
      .update({ planned_outcome: 'skipped', conflict_resolution: JSON.stringify({ action: 'skip' }) });
    const previous = permissionGrants.allowed;
    sessionUser.value = { user_id: ownerUserId, tenant: tenantId };
    permissionGrants.allowed = new Set(['import_export:read', 'import_export:manage', 'billing:read', 'service:update']);
    const applier = new MigrationDomainApplier(db, tenantId);
    try {
      vi.mocked(featureFlags.isEnabled).mockResolvedValue(false);
      await runWithTenant(tenantId, async () => {
        await expect(getMigrationJobDetails(job)).rejects.toThrow(/Price books are not enabled/);
        await expect(applier.applyJob(job, ownerUserId)).rejects.toThrow(/Price books are not enabled/);
        vi.mocked(featureFlags.isEnabled).mockResolvedValue(true);
        expect(await applier.applyJob(job, ownerUserId)).toMatchObject({ skipped: 1, failed: 0 });
        const skipped = await tenantTable(tenantId, 'migration_record_outcomes').where({ migration_job_id: job }).first();
        expect(JSON.stringify(skipped.warnings)).not.toContain('CATALOG_PRICES_DEFERRED');
      });
    } finally {
      vi.mocked(featureFlags.isEnabled).mockResolvedValue(true);
      sessionUser.value = null;
      permissionGrants.allowed = previous;
    }
  });

  it('imports selected ConnectWise history, then adds assets without duplicating history', async () => {
    const fixture = await createFixture();
    const { tenantId, ownerUserId } = fixture;
    const csv: Record<string, string> = {
      'companies.csv': 'Company_RecID,Company_Name,Website_URL,PhoneNbr\n101,Northwind Dental,,',
      'sites.csv': 'Site_RecID,Company_RecID,Site_Name,Address_Line1,Address_Line2,City,State_ID,Zip,Country\n201,101,Main,100 Main St,,Springfield,IL,62701,US',
      'contacts.csv': 'Contact_RecID,Company_RecID,First_Name,Last_Name,Email,Phone,Title\n301,101,Dana,Whitfield,dana@example.org,,',
      'service_tickets.csv': 'SR_Service_RecID,Company_RecID,Contact_RecID,Summary,Detail_Description,Status_Description,Urgency,SR_Board_Name,Date_Entered_UTC,Last_Update_UTC,Date_Closed_UTC,Config_RecID\n401,101,301,Offline,Check WAN,Open,High,Service,1/5/2026 9:30,1/5/2026 10:15,,601',
      'ticket_notes.csv': 'SR_Detail_RecID,SR_Service_RecID,Contact_RecID,Detail_Notes,Internal_Flag,Date_Created_UTC\n501,401,301,Rebooted,N,1/5/2026 9:35',
      'configurations.csv': 'Config_RecID,Company_RecID,Config_Name,Config_Type,Serial_Nbr,Manufacturer_Name,Model_Nbr,Purchase_Date\n601,101,Gateway,Firewall,NW-601,Acme,G1,3/15/2023',
      'time_entries.csv': 'Time_RecID,SR_Service_RecID,Member_RecID,Time_Start_UTC,Hours_Actual,AGR_Header_RecID\n701,401,tech,1/5/2026 9:40,0.5,801',
      'agreements.csv': 'AGR_Header_RecID,Company_RecID,AGR_Name,Status\n801,101,Support,active',
    };
    await runWithTenant(tenantId, async () => {
      const stored: string[] = [];
      const jobs: string[] = [];
      const previous = permissionGrants.allowed;
      permissionGrants.allowed = new Set(['import_export:manage', 'time_entry:create']);
      try {
        for (const excludeRecordTypes of [['assets', 'contracts'], ['contracts']]) {
          const fileIds: string[] = [];
          for (const [name, contents] of Object.entries(csv)) {
            const input = path.join(packageDir, name);
            fs.writeFileSync(input, contents);
            const file = await StorageService.uploadStream(tenantId, fs.createReadStream(input), name, {
              size: Buffer.byteLength(contents), mime_type: 'text/csv', uploaded_by_id: ownerUserId, origin: 'system-artifact',
            });
            stored.push(file.file_id);
            fileIds.push(file.file_id);
          }
          const job = await createJob(fixture);
          jobs.push(job);
          const jobRow = () => tenantTable(tenantId, 'migration_jobs').where({ migration_job_id: job });
          await jobRow().update({
            state: 'uploaded', source_type: 'connectwise-psa-csv', source_account_key: 'northwind',
            source_file_ids: JSON.stringify(fileIds), pull_options: JSON.stringify({ excludeRecordTypes }),
          });
          await handleMigrationPrepareJob(uuidv4(), { tenantId, userId: ownerUserId, migrationJobId: job });
          const prepared = await jobRow().first();
          if (prepared.source_file_id) stored.push(prepared.source_file_id);
          expect(prepared.state).toBe('needs_configuration');
          const counts = await stagedCountsByEntity(tenantId, job);
          expect(counts).toMatchObject({ tickets: 1, time_entries: 1 });
          expect(counts.contracts).toBeUndefined();
          const first = excludeRecordTypes.includes('assets');
          if (first) {
            expect(counts.assets).toBeUndefined();
            const report = await tenantTable(tenantId, 'migration_reports')
              .where({ migration_job_id: job, report_type: 'conversion' }).first();
            const notes = typeof report.summary === 'string' ? JSON.parse(report.summary) : report.summary;
            for (const target of ['assets', 'contracts']) {
              expect(notes.diagnostics).toContainEqual(expect.objectContaining({
                severity: 'warning', code: 'EXCLUDED_REFERENCE_CLEARED', params: expect.objectContaining({ target }),
              }));
            }
            const ticket = await tenantTable(tenantId, 'migration_staged_records')
              .where({ migration_job_id: job, entity_type: 'tickets' }).first();
            expect(JSON.stringify(ticket.custom_field_values)).not.toContain('Config_RecID');
          }
          await configureJob(fixture, job, { ...fullConfiguration(fixture), technicians: { userMapping: { tech: ownerUserId } } });
          const preview = await new MigrationPlanner(db, tenantId).preflight(job);
          expect(preview.state).toBe('ready');
          expect(preview.excludedRecordTypes?.map(item => item.type)).toEqual(excludeRecordTypes);
          const result = await new MigrationDomainApplier(db, tenantId).applyJob(job, ownerUserId);
          expect(result.failed).toBe(0);
          if (!first) expect(result).toMatchObject({ created: 1, skipped: 6 });
          expect(await tenantTable(tenantId, 'tickets')).toHaveLength(1);
          expect(await tenantTable(tenantId, 'time_entries')).toHaveLength(1);
          expect(await tenantTable(tenantId, 'assets')).toHaveLength(first ? 0 : 1);
          expect(await tenantTable(tenantId, 'contracts')).toHaveLength(0);
        }
      } finally {
        permissionGrants.allowed = previous;
        await tenantTable(tenantId, 'migration_jobs').whereIn('migration_job_id', jobs).update({ source_file_id: null });
        for (const id of stored) await StorageService.deleteFile(id, ownerUserId);
      }
    });
  }, 180_000);

  it.each([
    { starts_on: '2025-02-03', ends_on: '2027-02-03' },
    { starts_on: null, ends_on: null },
  ])('stages draft agreements ($starts_on) and nonbillable MSP work and skips unmapped technicians', async ({ starts_on, ends_on }) => {
    const fixture = await createFixture();
    const { tenantId, ownerUserId } = fixture;
    const rows = legacySampleRows();
    const identity = { external_identifier_namespace: 'support' };
    rows.contracts = [{ ...identity, package_record_id: 'agreement', source_record_id: 'a1',
      organization_package_record_id: 'org-acme', name: 'Support', status: 'active', currency: 'EUR',
      starts_on, ends_on }];
    rows.time_entries = ['tech', 'unmapped'].map(key => ({
      ...identity, package_record_id: key, source_record_id: key, technician_external_identifier: key,
      ticket_package_record_id: 'ticket-1001', starts_at: '2026-02-11T10:00:00Z', duration_minutes: 30, billable: 1, notes: 'Internal MSP notes',
    }));
    const job = await stageAndConfigure(fixture, buildPackage('external-support', rows));
    const options = await loadMigrationConfigurationOptions(tenantDb(db, tenantId), db, job, tenantId);
    expect(options.packageTechnicians.map(user => user.key)).toEqual(['tech', 'unmapped']);
    const planner = new MigrationPlanner(db, tenantId);
    const first = await planner.preflight(job);
    expect(first.issues).toContainEqual(expect.objectContaining({ code: 'TIME_ENTRY_TECHNICIAN_UNMAPPED', recordCount: 2 }));
    await configureJob(fixture, job, { ...fullConfiguration(fixture), technicians: { userMapping: { tech: ownerUserId } } });
    const plan = await planner.preflight(job);
    expect(plan.state).toBe('ready');
    expect(plan.plan).toContainEqual(expect.objectContaining({ entityType: 'time_entries', toCreate: 1, toSkipIdentityMapped: 1 }));
    expect(plan.issues).toContainEqual(expect.objectContaining({ code: 'TIME_ENTRY_TECHNICIAN_UNMAPPED', sampleRecordIds: ['unmapped'] }));
    const applier = new MigrationDomainApplier(db, tenantId);
    const priorGrants = permissionGrants.allowed;
    try {
      permissionGrants.allowed = new Set(['import_export:manage']);
      await expect(applier.applyJob(job, ownerUserId)).rejects.toThrow('AMP_PERMISSION_DENIED:billing:create');
      permissionGrants.allowed.add('billing:create');
      await expect(applier.applyJob(job, ownerUserId)).rejects.toThrow('AMP_PERMISSION_DENIED:time_entry:create');
      expect(await tenantTable(tenantId, 'migration_record_outcomes').where({ migration_job_id: job })).toHaveLength(0);
      permissionGrants.allowed.add('time_entry:create');
      expect(await applier.applyJob(job, ownerUserId)).toMatchObject({ failed: 0, created: 8, skipped: 1 });
      expect(await applier.applyJob(job, ownerUserId)).toMatchObject({ failed: 0, created: 0, skipped: 9 });
    } finally {
      permissionGrants.allowed = priorGrants;
    }
    const skipped = await tenantTable(tenantId, 'migration_record_outcomes').where({ migration_job_id: job, action: 'skipped', attempt: 1 }).first();
    expect(JSON.stringify(skipped.warnings)).toContain('TIME_ENTRY_TECHNICIAN_UNMAPPED');
    const clientId = await migratedClientId(tenantId);
    const contracts = await tenantTable(tenantId, 'contracts');
    expect(contracts).toMatchObject([{
      owner_client_id: clientId, status: 'draft', is_active: false, currency_code: 'EUR',
    }]);
    expect(contracts[0].start_date?.toISOString().slice(0, 10) ?? null).toBe(starts_on);
    expect(contracts[0].end_date?.toISOString().slice(0, 10) ?? null).toBe(ends_on);
    const contractId = contracts[0].contract_id;
    expect(await tenantTable(tenantId, 'client_contracts')).toMatchObject([{
      client_id: clientId, contract_id: contractId, is_active: false,
    }]);
    const previous = permissionGrants.allowed;
    sessionUser.value = { user_id: ownerUserId, tenant: tenantId };
    permissionGrants.allowed = new Set(['billing:create', 'billing:update']);
    try {
      await runWithTenant(tenantId, async () => {
        const { getDraftContractForResume } = await import('@alga-psa/billing/actions/contractWizardActions');
        expect(await getDraftContractForResume(contractId)).toMatchObject({
          contract_id: contractId, client_id: clientId, contract_name: 'Support', is_draft: true,
          start_date: starts_on ?? await getTenantLocalToday(db, tenantId), end_date: ends_on ?? undefined, currency_code: 'EUR',
        });
      });
    } finally {
      sessionUser.value = null;
      permissionGrants.allowed = previous;
    }
    const ticket = await tenantTable(tenantId, 'tickets').first();
    const work = await tenantTable(tenantId, 'time_entries');
    expect(work).toMatchObject([{ user_id: ownerUserId, work_item_id: ticket.ticket_id, work_item_type: 'ticket',
      billing_mode: 'commercial', billable_duration: 0, service_id: null, time_sheet_id: null, contract_line_id: null }]);
    const timeline = (operationalTimeOnly: boolean) => buildUnifiedTicketTimeline(db, tenantId, ticket.ticket_id, {
      includeTimeEntries: true, operationalTimeOnly,
    });
    expect((await timeline(false)).filter(row => row.type === 'time_entry')).toMatchObject([
      { timeEntry: { user_id: ownerUserId, notes: 'Internal MSP notes', billable_duration: 0 } },
    ]);
    expect((await timeline(true)).filter(row => row.type === 'time_entry')).toEqual([]);
    expect(new Date(work[0].end_time).toISOString()).toBe('2026-02-11T10:30:00.000Z');
  });

  it('blocks new time when a prior ticket mapping no longer points to a live ticket', async () => {
    const fixture = await createFixture();
    const rows = legacySampleRows();
    rows.time_entries = [{
      external_identifier_namespace: 'support', package_record_id: 'work', source_record_id: 'work',
      technician_external_identifier: 'tech', ticket_package_record_id: 'ticket-1001',
      starts_at: '2026-02-11T10:00:00Z', duration_minutes: 30,
    }];
    const job = await stageAndConfigure(fixture, buildPackage('missing-ticket', rows));
    await configureJob(fixture, job, { ...fullConfiguration(fixture), technicians: { userMapping: { tech: fixture.ownerUserId } } });
    const source = await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: job, entity_type: 'tickets', package_record_id: 'ticket-1001' })
      .first('namespace', 'source_record_id');
    await tenantTable(fixture.tenantId, 'migration_identity_mappings').insert({
      ...source, tenant: fixture.tenantId, migration_job_id: job, entity_type: 'tickets',
      target_entity_type: 'ticket', target_entity_id: uuidv4(),
    });
    const plan = await new MigrationPlanner(db, fixture.tenantId).preflight(job);
    expect(plan.state).toBe('blocked');
    expect(plan.issues).toContainEqual(expect.objectContaining({
      code: 'TIME_ENTRY_TICKET_UNAVAILABLE', sampleRecordIds: ['work'],
    }));
  });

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
      services: 0,
      catalog_prices: 0,
      vendor_products: 0,
      checkouts: 0,
      licenses: 0,
      stock_locations: 0,
      product_stock: 0,
      contracts: 0,
      time_entries: 0,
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

  it('persists typed custom asset fields through isolated native Temporal execution', async () => {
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
    await applyMigrationThroughIsolatedTemporal(fixture, migrationJobId);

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

  it('saves the umlauts of a Windows-1252 clients file with semicolons', async () => {
    const fixture = await createFixture();
    const inputPath = path.join(packageDir, `clients-${uuidv4()}.csv`);
    const packagePath = path.join(packageDir, `clients-${uuidv4()}.amp`);
    await fs.promises.writeFile(inputPath, Buffer.from('client_name;notes\nMüller & Söhne;Büro\n', 'latin1'));
    const { diagnostics } = await convertSpreadsheets({
      outputPath: packagePath, namespace: `windows-1252:${fixture.tenantId}`, sourceSystem: 'csv-upload',
      files: [{ entityType: 'organizations', path: inputPath, mapping: await inferSpreadsheetMapping(inputPath, 'organizations') }],
    }, packageDir);
    expect(diagnostics).toContainEqual(expect.objectContaining({
      code: 'CSV_FILE_FORMAT', params: expect.objectContaining({ encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' }),
    }));
    const jobId = await stageAndConfigure(fixture, packagePath);
    expect(await new MigrationDomainApplier(db, fixture.tenantId).applyJob(jobId, fixture.ownerUserId)).toMatchObject({ created: 1, failed: 0 });
    expect(await tenantTable(fixture.tenantId, 'clients').where('client_name', 'like', 'M%ller%').pluck('client_name')).toEqual(['Müller & Söhne']);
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
    beforeEach(() => {
      permissionGrants.allowed = new Set(['import_export:manage', 'service:create']);
    });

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

    it('ordinary AMP creations stay out of older downloads and restorations, then appear on their creation date', async () => {
      const fixture = await createFixture();
      const serviceTypeId = await productFixture(fixture);
      const existingId = await seedExistingProduct(fixture, serviceTypeId);
      const migrationJobId = await stageProducts(fixture, {
        products: [{ package_record_id: 'p-new', source_record_id: 'src-p-new', external_identifier_namespace: NS, name: 'New Switch', sku: 'NEW-1', price_minor: 1500 }],
        vendor_products: [],
      }, serviceTypeId);
      const preview = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
      expect(preview.state).toBe('ready');
      const applied = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
      expect(applied).toEqual({ cancelled: false, created: 1, skipped: 0, failed: 0 });

      const created = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'NEW-1' }).first();
      expect(created).toBeTruthy();
      const creationDate = '2025-03-15';
      const previousDate = '2025-03-14';
      // Fix the recorded event and effective row to a known date so this test
      // proves the exact before/on-date boundary regardless of execution day.
      await tenantTable(fixture.tenantId, 'migration_record_outcomes')
        .where({ migration_job_id: migrationJobId, target_entity_id: created.service_id, action: 'created' })
        .update({ created_at: `${creationDate}T12:00:00.000Z` });
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: created.service_id })
        .update({ effective_date: creationDate });

      const before = await loadCatalogAsOf(db, fixture.tenantId, previousDate, null);
      const onDate = await loadCatalogAsOf(db, fixture.tenantId, creationDate, null);
      expect(before.some((row) => row.serviceId === created.service_id)).toBe(false);
      expect(onDate.find((row) => row.serviceId === created.service_id)).toMatchObject({ currency: 'JPY', rateMinor: 1500 });

      const oldBookId = uuidv4();
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: existingId })
        .update({ created_at: `${previousDate}T00:00:00.000Z` });
      await tenantTable(fixture.tenantId, 'catalog_price_books').insert({
        tenant: fixture.tenantId, price_book_id: oldBookId, name: 'Before AMP creation',
        effective_date: previousDate, status: 'superseded',
      });
      await tenantTable(fixture.tenantId, 'service_prices').insert({
        price_id: uuidv4(), tenant: fixture.tenantId, service_id: existingId, currency_code: 'JPY', rate: 0,
        effective_date: previousDate, display_order: 0, price_book_id: oldBookId,
      });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['billing:read', 'service:update']);
      try {
        const downloaded = await downloadPriceBookCsvAction(oldBookId);
        expect('csv' in downloaded).toBe(true);
        if (!('csv' in downloaded)) throw new Error('Expected a pricebook CSV download');
        expect(downloaded.csv).not.toContain('NEW-1');
        expect(downloaded.csv).toContain(existingId);

        const restorationDate = new Date();
        restorationDate.setUTCDate(restorationDate.getUTCDate() + 30);
        const restorationEffectiveDate = restorationDate.toISOString().slice(0, 10);
        const restorePreview = await previewMakePriceBookActiveAgainAction(oldBookId, restorationEffectiveDate);
        expect('previewToken' in restorePreview).toBe(true);
        if (!('previewToken' in restorePreview)) throw new Error('Expected a restoration preview');
        const restored = await makePriceBookActiveAgainAction(oldBookId, {
          effectiveDate: restorationEffectiveDate,
          previewToken: restorePreview.previewToken,
        });
        expect('priceBookId' in restored).toBe(true);
        if (!('priceBookId' in restored)) throw new Error('Expected a restored price book');
        expect(await tenantTable(fixture.tenantId, 'service_prices').where({
          service_id: created.service_id, price_book_id: restored.priceBookId,
        })).toHaveLength(0);
      } finally {
        sessionUser.value = null;
      }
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
  describe('price book import (pricebooks CSV, T3–T8, T15)', () => {
    const FUTURE_DATE = (() => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + 60);
      return d.toISOString().slice(0, 10);
    })();
    let uniqueName = 0;

    beforeEach(() => {
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update', 'service:create']);
      permissionGrants.asked = [];
    });

    it('the staged-price migration is retryable and restores all composite foreign keys after distribution setup', async () => {
      const migration = await import('../../../migrations/20261210120200_pricebook_job_identity_and_staged_prices.cjs');
      await migration.up(db);
      await migration.up(db);
      const constraints = await db.raw(`
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'catalog_price_book_staged_prices'::regclass AND contype = 'f'
        ORDER BY conname
      `);
      expect((constraints.rows as Array<{ conname: string }>).map((row) => row.conname)).toEqual([
        'catalog_price_book_staged_prices_book_fk',
        'catalog_price_book_staged_prices_job_fk',
        'catalog_price_book_staged_prices_service_fk',
      ]);

      // Simulate an interruption after table creation but before index creation.
      await db.raw('DROP INDEX IF EXISTS catalog_price_book_stage_job_rate_uidx');
      await migration.up(db);
      const indexes = await db('pg_indexes').where({
        schemaname: 'public',
        tablename: 'catalog_price_book_staged_prices',
        indexname: 'catalog_price_book_stage_job_rate_uidx',
      });
      expect(indexes).toHaveLength(1);
    }, HOOK_TIMEOUT);

    async function tenantWith(fixture: Fixture, currency: string | null) {
      const serviceTypeId = uuidv4();
      await tenantTable(fixture.tenantId, 'service_types').insert({ tenant: fixture.tenantId, id: serviceTypeId, name: `Type ${serviceTypeId.slice(0, 6)}`, is_active: true });
      if (currency) {
        await tenantTable(fixture.tenantId, 'default_billing_settings').insert({ tenant: fixture.tenantId, default_currency_code: currency });
      }
      return serviceTypeId;
    }

    const seedProduct = (fixture: Fixture, serviceTypeId: string, sku: string, name: string, cad = 1000) =>
      db.transaction((trx) => createProductCore(trx, fixture.tenantId, {
        service_name: name, custom_service_type_id: serviceTypeId, sku, cost_currency: 'CAD', default_rate: cad,
        prices: [{ currency_code: 'CAD', rate: cad }],
      })).then((r) => r.serviceId);

    const seedService = (fixture: Fixture, serviceTypeId: string, name: string, cad = 2000) =>
      db.transaction((trx) => createServiceCore(trx, fixture.tenantId, {
        service_name: name, custom_service_type_id: serviceTypeId, billing_method: 'fixed', item_kind: 'service',
        prices: [{ currency_code: 'CAD', rate: cad }],
      })).then((r) => r.serviceId);

    interface ImportOptions {
      serviceTypeId?: string | null;
      name?: string;
      date?: string;
      jobCurrency?: string;
      mapping?: Record<string, string>;
      billingMethod?: 'fixed' | 'hourly' | 'usage';
    }

    /** Mirrors the upload route: convert with the job/tenant currency, stage, create the draft book, configure. */
    async function stageImport(fixture: Fixture, csv: string, options: ImportOptions = {}) {
      const inputPath = path.join(packageDir, `pb-${uuidv4()}.csv`);
      const packagePath = path.join(packageDir, `pb-${uuidv4()}.amp`);
      await fs.promises.writeFile(inputPath, csv);
      const mapping = options.mapping ?? (await inferPriceBookMapping(inputPath));
      const name = options.name ?? `Book ${++uniqueName}`;
      const effectiveDate = options.date ?? FUTURE_DATE;
      const { priceBook } = await db.transaction((trx) => findOrCreateDraftPriceBook(trx, fixture.tenantId, {
        name, effectiveDate, createdBy: fixture.ownerUserId,
      }));
      const tenantCurrency = (await tenantTable(fixture.tenantId, 'default_billing_settings').first('default_currency_code'))?.default_currency_code;
      const resolvedCurrency = options.jobCurrency ?? tenantCurrency ?? null;
      const sourceDigest = createHash('sha256').update(csv).digest('hex');
      const identityDigest = createHash('sha256').update(JSON.stringify({
        sourceDigest,
        priceBookId: priceBook.price_book_id,
        mapping: Object.entries(mapping).sort(([a], [b]) => a.localeCompare(b)),
        resolvedImportCurrency: resolvedCurrency,
      })).digest('hex');
      await convertPriceBookSpreadsheet({
        outputPath: packagePath,
        namespace: spreadsheetImportNamespace(fixture.tenantId, identityDigest),
        sourceSystem: 'csv-upload',
        defaultCurrency: resolvedCurrency ?? undefined,
        path: inputPath,
        mapping,
      }, packageDir);
      const migrationJobId = await createJob(fixture);
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).update({
        price_book_id: priceBook.price_book_id,
        price_book_currency_code: resolvedCurrency,
      });
      const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
      expect(staging.rejected).toBe(false);
      await configureJob(fixture, migrationJobId, {
        priceBook: { priceBookId: priceBook.price_book_id, effectiveDate, currency: resolvedCurrency },
        ...(options.serviceTypeId ? { products: { serviceTypeId: options.serviceTypeId }, services: { serviceTypeId: options.serviceTypeId, billingMethod: options.billingMethod ?? 'fixed' } } : {}),
      });
      return { migrationJobId, priceBookId: priceBook.price_book_id };
    }

    async function stageServiceOnlyImport(fixture: Fixture, serviceTypeId: string) {
      const sourceRows = sampleEntityRows();
      const rows = { services: sourceRows.services } satisfies AmpPackageRows;
      const packagePathForJob = buildPackage('service-only-pricebook-gate', rows);
      const migrationJobId = await createJob(fixture);
      const staged = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePathForJob);
      expect(staged.rejected).toBe(false);
      await configureJob(fixture, migrationJobId, { services: { serviceTypeId, billingMethod: 'fixed' } });
      await preflight(fixture, migrationJobId);
      return migrationJobId;
    }

    const preflight = (fixture: Fixture, jobId: string) => new MigrationPlanner(db, fixture.tenantId).preflight(jobId);
    const reviewForWorker = async (fixture: Fixture, jobId: string) => {
      const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).first();
      const configuration = await configurationForPriceBookJob(db, fixture.tenantId, job);
      if (!configuration?.priceBook) return;
      const plan = await new MigrationReportService(db, fixture.tenantId).getCatalogPricePlan(jobId);
      const changes = (plan?.rows ?? []).filter((row) =>
        ['create', 'update'].includes(row.outcome) && row.matchedItemId && row.currency && row.newRateMinor !== null && !row.alreadyApplied,
      ).map((row) => ({ serviceId: row.matchedItemId!, currency: row.currency!, newRateCents: row.newRateMinor! }));
      const impact = await previewCatalogPriceChanges(db, fixture.tenantId, changes, plan!.effectiveDate!);
      const catalog = await loadCatalogAsOf(db, fixture.tenantId, plan!.effectiveDate!, null);
      const rates = new Map(catalog.map((row) => [`${row.serviceId}|${row.currency}`, row.rateMinor]));
      const reviewedCatalog = {
        effectiveDate: plan!.effectiveDate,
        configuration,
        rows: (plan?.rows ?? []).map((row) => ({
          packageRecordId: row.packageRecordId,
          outcome: row.outcome,
          itemAction: row.itemAction,
          matchedItemId: row.matchedItemId,
          currency: row.currency,
          currentRateMinor: row.matchedItemId && row.currency ? rates.get(`${row.matchedItemId}|${row.currency}`) ?? null : null,
          newRateMinor: row.newRateMinor,
          alreadyApplied: row.alreadyApplied,
        })),
        changes,
      };
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: jobId }).update({
        reviewed_preview_fingerprint: createHash('sha256').update(JSON.stringify(reviewedCatalog)).digest('hex'),
        reviewed_catalog_snapshot: JSON.stringify(reviewedCatalog),
        reviewed_impact_snapshot: JSON.stringify(impact),
      });
    };
    const apply = async (fixture: Fixture, jobId: string) => {
      await reviewForWorker(fixture, jobId);
      return new MigrationDomainApplier(db, fixture.tenantId).applyJob(jobId, fixture.ownerUserId);
    };
    const planOf = async (fixture: Fixture, jobId: string) => (await new MigrationReportService(db, fixture.tenantId).getCatalogPricePlan(jobId))!;
    const pricesOf = (fixture: Fixture, serviceId: string) =>
      tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId }).orderBy(['currency_code', 'effective_date']);
    const countPrices = async (fixture: Fixture) => Number((await tenantTable(fixture.tenantId, 'service_prices').count({ c: '*' }).first())!.c);

    it('names a cost with two meanings in the preview and in the report, and creates the item without it', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'EUR');
      const { migrationJobId } = await stageImport(fixture,
        'SKU;Name;Cost;Price\nCOST-1;Router;1.234;1500,00\nCOST-2;Kabel;1,50;5\n', { serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      expect((await planOf(fixture, migrationJobId)).rows.map(({ sourceRow, outcome, newRateMinor, refusedCost }) =>
        [sourceRow, outcome, newRateMinor, refusedCost])).toEqual([
        [2, 'create', 150000, { text: '1.234', reason: 'ambiguous' }], [3, 'create', 500, undefined],
      ]);

      await apply(fixture, migrationJobId);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report.map(({ sourceRow, result }) => [sourceRow, result])).toEqual([[2, 'created'], [3, 'created']]);
      expect(report[0].message).toContain('Cost "1.234" was not imported.');
      expect(report[1].message ?? '').not.toContain('Cost');
      const items = await tenantTable(fixture.tenantId, 'service_catalog').whereIn('sku', ['COST-1', 'COST-2']).orderBy('sku').select('cost');
      expect(items.map(({ cost }) => cost === null ? null : Number(cost))).toEqual([null, 150]);
    }, HOOK_TIMEOUT);

    it('interrupts a real same-day apply after one row without exposing it, then discards safely', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const firstId = await seedProduct(fixture, typeId, 'ATOMIC-1', 'Atomic one', 1000);
      const secondId = await seedProduct(fixture, typeId, 'ATOMIC-2', 'Atomic two', 2000);
      await tenantTable(fixture.tenantId, 'service_prices').whereIn('service_id', [firstId, secondId]).update({ effective_date: '2020-01-01' });
      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId, priceBookId } = await stageImport(fixture,
        'SKU,Name,Price\nATOMIC-1,Atomic one,15.00\nATOMIC-2,Atomic two,25.00\n',
        { name: 'Interrupted atomic book', date: today, serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);

      const { ENTITY_APPLIERS: currentAppliers } = await import('../../lib/migrations/appliers/entityAppliers');
      const priceApplier = currentAppliers.catalog_prices;
      const applyOne = priceApplier.apply.bind(priceApplier);
      let processed = 0;
      const spy = vi.spyOn(priceApplier, 'apply').mockImplementation(async (...args) => {
        const result = await applyOne(...args);
        processed += 1;
        if (processed === 1) {
          await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
            .update({ cancel_requested_at: db.fn.now() });
        }
        return result;
      });
      try {
        expect(await apply(fixture, migrationJobId)).toMatchObject({ cancelled: true, created: 1 });
      } finally {
        spy.mockRestore();
      }

      expect(await tenantTable(fixture.tenantId, 'catalog_price_book_staged_prices').where({ migration_job_id: migrationJobId })).toHaveLength(1);
      expect(await tenantTable(fixture.tenantId, 'service_prices').whereIn('service_id', [firstId, secondId])).toHaveLength(2);
      expect(Number((await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: firstId }).first())?.default_rate)).toBe(1000);
      const fromSecondConnection = await db.transaction((trx) => loadCatalogAsOf(trx, fixture.tenantId, today, null));
      expect(fromSecondConnection.find((row) => row.serviceId === firstId)?.rateMinor).toBe(1000);
      expect(fromSecondConnection.find((row) => row.serviceId === secondId)?.rateMinor).toBe(2000);

      await db.transaction((trx) => discardDraftPriceBook(trx, fixture.tenantId, priceBookId, fixture.ownerUserId));
      expect(await tenantTable(fixture.tenantId, 'catalog_price_book_staged_prices').where({ migration_job_id: migrationJobId })).toHaveLength(0);
      expect(Number((await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: firstId }).first())?.default_rate)).toBe(1000);
      expect((await db.transaction((trx) => loadCatalogAsOf(trx, fixture.tenantId, today, null))).find((row) => row.serviceId === firstId)?.rateMinor).toBe(1000);
    }, HOOK_TIMEOUT);

    it('re-preflights an interrupted two-price Apply and publishes both reviewed rows exactly once', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const firstId = await seedProduct(fixture, typeId, 'RESUME-1', 'Resume one', 1000);
      const secondId = await seedProduct(fixture, typeId, 'RESUME-2', 'Resume two', 2000);
      await tenantTable(fixture.tenantId, 'service_prices').whereIn('service_id', [firstId, secondId]).update({ effective_date: '2020-01-01' });
      const revisionBefore = BigInt(await readCatalogRateRevision(db, fixture.tenantId));
      const { migrationJobId, priceBookId } = await stageImport(fixture,
        'SKU,Name,Price\nRESUME-1,Resume one,15.00\nRESUME-2,Resume two,25.00\n',
        { name: 'Resumable two price revision', date: FUTURE_DATE, serviceTypeId: typeId },
      );
      await preflight(fixture, migrationJobId);
      const { ENTITY_APPLIERS: currentAppliers } = await import('../../lib/migrations/appliers/entityAppliers');
      const priceApplier = currentAppliers.catalog_prices;
      const applyOne = priceApplier.apply.bind(priceApplier);
      let processed = 0;
      const stopAfterFirst = vi.spyOn(priceApplier, 'apply').mockImplementation(async (...args) => {
        const result = await applyOne(...args);
        processed += 1;
        if (processed === 1) await tenantTable(fixture.tenantId, 'migration_jobs')
          .where({ migration_job_id: migrationJobId }).update({ cancel_requested_at: db.fn.now() });
        return result;
      });
      try {
        expect(await apply(fixture, migrationJobId)).toMatchObject({ cancelled: true, failed: 0 });
      } finally {
        stopAfterFirst.mockRestore();
      }
      expect(await tenantTable(fixture.tenantId, 'catalog_price_book_staged_prices').where({ migration_job_id: migrationJobId })).toHaveLength(1);
      expect(BigInt(await readCatalogRateRevision(db, fixture.tenantId))).toBe(revisionBefore);
      // The background worker owns the terminal job transition after the
      // applier reports cancellation; model that persisted transition before
      // exercising the public resume preflight action.
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
        .update({ state: 'cancelled', updated_at: db.fn.now() });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      const { preflightMigrationJob } = await import('../../lib/migrations/migrationActions');
      const resumedPreflight = await preflightMigrationJob(migrationJobId);
      expect(resumedPreflight.state).toBe('ready');
      expect((await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first('cancel_requested_at')).cancel_requested_at).toBeNull();
      expect((await planOf(fixture, migrationJobId)).rows).toHaveLength(2);
      expect((await planOf(fixture, migrationJobId)).rows.every((row) => !row.alreadyApplied)).toBe(true);
      const resumed = await apply(fixture, migrationJobId);
      expect(resumed).toMatchObject({ cancelled: false, failed: 0 });
      expect(BigInt(await readCatalogRateRevision(db, fixture.tenantId))).toBe(revisionBefore + 1n);
      expect(await tenantTable(fixture.tenantId, 'catalog_price_book_staged_prices').where({ migration_job_id: migrationJobId })).toHaveLength(0);
      for (const [id, rate] of [[firstId, 1500], [secondId, 2500]] as const) {
        const published = await pricesOf(fixture, id).where({ price_book_id: priceBookId, effective_date: FUTURE_DATE });
        expect(published).toHaveLength(1);
        expect(Number(published[0].rate)).toBe(rate);
      }
      sessionUser.value = null;
    }, HOOK_TIMEOUT);

    it('discards interrupted product and service creations without leaving provisional catalog entries', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId, priceBookId } = await stageImport(fixture,
        'Type,SKU,Name,Price\nproduct,INTERRUPT-P,Interrupted product,11.00\nservice,,Interrupted service,12.00\n',
        { name: 'Interrupted new items', date: today, serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      const { ENTITY_APPLIERS: currentAppliers } = await import('../../lib/migrations/appliers/entityAppliers');
      const priceApplier = currentAppliers.catalog_prices;
      const applyOne = priceApplier.apply.bind(priceApplier);
      let processed = false;
      const spy = vi.spyOn(priceApplier, 'apply').mockImplementation(async (...args) => {
        const result = await applyOne(...args);
        if (!processed) {
          processed = true;
          await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
            .update({ cancel_requested_at: db.fn.now() });
        }
        return result;
      });
      try {
        expect(await apply(fixture, migrationJobId)).toMatchObject({ cancelled: true });
      } finally {
        spy.mockRestore();
      }
      const products = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'INTERRUPT-P' }).select('service_id', 'is_active');
      const services = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Interrupted service' }).select('service_id', 'is_active');
      expect(products).toHaveLength(1);
      expect(services).toHaveLength(1);
      expect([...products, ...services].every((row: any) => !row.is_active)).toBe(true);
      const interruptedIds = [...products, ...services].map((item: any) => String(item.service_id));
      const interruptedSnapshot = await loadCatalogAsOf(db, fixture.tenantId, today, null);
      expect(interruptedSnapshot.filter((row) => interruptedIds.includes(row.serviceId))).toEqual([]);
      await db.transaction((trx) => discardDraftPriceBook(trx, fixture.tenantId, priceBookId, fixture.ownerUserId));
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'INTERRUPT-P' })).toHaveLength(0);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Interrupted service' })).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('preserves completed item-only creations, including deliberately inactive items, when discarding their empty draft', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId, priceBookId } = await stageImport(fixture,
        'Type,SKU,Name,Is Active\nproduct,COMPLETE-A,Completed active,yes\nproduct,COMPLETE-I,Completed inactive,no\n',
        { name: 'Completed item-only creations', date: today, serviceTypeId: typeId });
      const stagedProducts = await tenantTable(fixture.tenantId, 'migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: 'products' })
        .orderBy('package_record_id').select('migration_staged_record_id');
      const committedProducts = await Promise.all([
        db.transaction((trx) => createProductCore(trx, fixture.tenantId, {
          service_name: 'Completed active', custom_service_type_id: typeId, sku: 'COMPLETE-A',
          cost_currency: 'CAD', default_rate: 0, prices: [], is_active: true,
        })),
        db.transaction((trx) => createProductCore(trx, fixture.tenantId, {
          service_name: 'Completed inactive', custom_service_type_id: typeId, sku: 'COMPLETE-I',
          cost_currency: 'CAD', default_rate: 0, prices: [], is_active: false,
        })),
      ]);
      for (const [index, product] of committedProducts.entries()) {
        await tenantTable(fixture.tenantId, 'migration_record_outcomes').insert({
          tenant: fixture.tenantId,
          migration_job_id: migrationJobId,
          migration_staged_record_id: stagedProducts[index].migration_staged_record_id,
          attempt: 1,
          action: 'created',
          target_entity_type: 'product',
          target_entity_id: product.serviceId,
        });
      }
      // These outcomes model item-only records committed by the earlier behavior.
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).update({ state: 'completed' });

      const completed = await tenantTable(fixture.tenantId, 'service_catalog')
        .whereIn('sku', ['COMPLETE-A', 'COMPLETE-I']).select('sku', 'is_active', 'service_id');
      expect(completed).toHaveLength(2);
      expect(completed.map((row: any) => [row.sku, row.is_active]).sort()).toEqual([
        ['COMPLETE-A', true], ['COMPLETE-I', false],
      ]);
      expect(await tenantTable(fixture.tenantId, 'service_prices').where({ price_book_id: priceBookId })).toHaveLength(0);

      await db.transaction((trx) => discardDraftPriceBook(trx, fixture.tenantId, priceBookId, fixture.ownerUserId));
      const afterDiscard = await tenantTable(fixture.tenantId, 'service_catalog')
        .whereIn('sku', ['COMPLETE-A', 'COMPLETE-I']).select('sku', 'is_active');
      expect(afterDiscard.map((row: any) => [row.sku, row.is_active]).sort()).toEqual([
        ['COMPLETE-A', true], ['COMPLETE-I', false],
      ]);
    }, HOOK_TIMEOUT);

    it('T3: a matched product SKU gets a new price at the price book date; the old row and the product stay', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const productId = await seedProduct(fixture, typeId, 'EXIST-1', 'Existing Router', 1000);
      const before = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: productId }).first();

      const { migrationJobId, priceBookId } = await stageImport(fixture, 'SKU,Name,Price,Is Active\nEXIST-1,Renamed By File,15.50,no\n', { serviceTypeId: typeId });
      const result = await preflight(fixture, migrationJobId);
      expect(result.state).toBe('ready');
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.counts.update).toBe(1);
      expect(plan.rows[0]).toMatchObject({ outcome: 'update', currentRateMinor: 1000, newRateMinor: 1550, currency: 'CAD' });
      expect(plan.rows[0].warnings.join(' ')).toMatch(/inactive/i);
      expect(await countPrices(fixture)).toBe(1); // a dry run writes nothing

      const applied = await apply(fixture, migrationJobId);
      expect(applied.failed).toBe(0);
      const rows = (await pricesOf(fixture, productId)).map((r: any) => [Number(r.rate), String(new Date(r.effective_date).toISOString().slice(0, 10)), r.price_book_id]);
      expect(rows).toEqual([[1000, new Date().toISOString().slice(0, 10), null], [1550, FUTURE_DATE, priceBookId]]);
      const after = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: productId }).first();
      expect(after.service_name).toBe(before.service_name);
      expect(after.is_active).toBe(before.is_active);
      expect(Number(after.default_rate)).toBe(Number(before.default_rate)); // a future price does not move default_rate
      const book = await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priceBookId }).first();
      expect(book.status).toBe('scheduled');
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report).toEqual([expect.objectContaining({ sourceRow: 2, result: 'updated', oldRateMinor: 1000, newRateMinor: 1550, currency: 'CAD' })]);
    }, HOOK_TIMEOUT);

    it('keeps a legacy service CAD primary across EUR-first and CAD publications, preview, and report', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const serviceId = await seedService(fixture, typeId, 'Legacy CAD Service', 1000);
      // Reproduce a pre-service_prices catalog item: the default rate is CAD 10.00,
      // but there is no explicit price row from which publication can infer currency.
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId }).del();
      const today = new Date().toISOString().slice(0, 10);
      const first = await stageImport(
        fixture,
        'Name,Price,Currency,Type\nLegacy CAD Service,8.00,EUR,service\n',
        { name: 'Legacy EUR first', date: today, serviceTypeId: typeId },
      );
      await preflight(fixture, first.migrationJobId);
      expect((await planOf(fixture, first.migrationJobId)).rows[0]).toMatchObject({
        outcome: 'create', currentRateMinor: null, newRateMinor: 800, currency: 'EUR',
      });

      expect(await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId })).toHaveLength(0);
      expect(Number((await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: serviceId }).first())?.default_rate)).toBe(1000);

      const firstApplied = await apply(fixture, first.migrationJobId);
      expect(firstApplied.failed).toBe(0);
      const eur = await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId, currency_code: 'EUR', effective_date: today }).first();
      expect(eur).toMatchObject({ price_book_id: first.priceBookId });
      expect(eur.display_order).toBeGreaterThan(0);
      expect(Number(eur.rate)).toBe(800);
      expect(Number((await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: serviceId }).first())?.default_rate)).toBe(1000);

      const nextDay = addDays(today, 1);
      const second = await stageImport(
        fixture,
        'Name,Price,Currency,Type\nLegacy CAD Service,12.50,CAD,service\n',
        { name: 'Legacy CAD explicit', date: nextDay, serviceTypeId: typeId },
      );
      await preflight(fixture, second.migrationJobId);
      expect((await planOf(fixture, second.migrationJobId)).rows[0]).toMatchObject({
        outcome: 'update', currentRateMinor: 1000, newRateMinor: 1250, currency: 'CAD',
      });

      const secondApplied = await apply(fixture, second.migrationJobId);
      expect(secondApplied.failed).toBe(0);
      const cadRows = await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId, currency_code: 'CAD' }).orderBy('effective_date');
      expect(cadRows.map((row: any) => [Number(row.rate), String(new Date(row.effective_date).toISOString().slice(0, 10)), row.display_order]))
        .toEqual([[1000, '1970-01-01', 0], [1250, nextDay, 0]]);
      expect(Number((await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: serviceId }).first())?.default_rate)).toBe(1000);
      expect((await loadCatalogAsOf(db, fixture.tenantId, nextDay, second.priceBookId)).find((row) => row.serviceId === serviceId))
        .toMatchObject({ currency: 'CAD', rateMinor: 1250, priceBookId: second.priceBookId });
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(second.migrationJobId);
      expect(report).toEqual([expect.objectContaining({ sourceRow: 2, result: 'updated', oldRateMinor: 1000, newRateMinor: 1250, currency: 'CAD' })]);
    }, HOOK_TIMEOUT);

    it('does not treat default_rate as CAD legacy history after EUR is established primary', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const serviceId = await seedService(fixture, typeId, 'EUR primary service', 1000);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId }).del();
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: serviceId }).update({ default_rate: 800 });
      await tenantTable(fixture.tenantId, 'service_prices').insert({
        price_id: uuidv4(), tenant: fixture.tenantId, service_id: serviceId, currency_code: 'EUR', rate: 800,
        effective_date: '1970-01-01', display_order: 0, price_book_id: null,
      });

      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId, priceBookId } = await stageImport(
        fixture,
        'Name,Price,Currency,Type\nEUR primary service,12.50,CAD,service\n',
        { name: 'CAD secondary price', date: today, serviceTypeId: typeId },
      );
      await preflight(fixture, migrationJobId);
      expect((await planOf(fixture, migrationJobId)).rows[0]).toMatchObject({
        outcome: 'create', currentRateMinor: null, newRateMinor: 1250, currency: 'CAD',
      });
      const applied = await apply(fixture, migrationJobId);
      expect(applied.failed).toBe(0);

      const cadRows = await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId, currency_code: 'CAD' });
      expect(cadRows.map((row: any) => [Number(row.rate), String(new Date(row.effective_date).toISOString().slice(0, 10)), row.price_book_id]))
        .toEqual([[1250, today, priceBookId]]);
      const eur = await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId, currency_code: 'EUR' }).first();
      const cad = cadRows[0];
      expect(eur.display_order).toBe(0);
      expect(cad.display_order).toBeGreaterThan(0);
      expect(Number((await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: serviceId }).first())?.default_rate)).toBe(800);
    }, HOOK_TIMEOUT);

    it('reports unchanged legacy prices with the same old and new amounts as preview', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const serviceId = await seedService(fixture, typeId, 'Unchanged legacy service', 1000);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: serviceId }).del();
      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId } = await stageImport(
        fixture,
        'Name,Price,Currency,Type\nUnchanged legacy service,10.00,CAD,service\n',
        { name: 'Unchanged legacy CAD', date: today, serviceTypeId: typeId },
      );
      await preflight(fixture, migrationJobId);
      expect((await planOf(fixture, migrationJobId)).rows[0]).toMatchObject({
        outcome: 'unchanged', currentRateMinor: 1000, newRateMinor: 1000, currency: 'CAD',
      });

      const applied = await apply(fixture, migrationJobId);
      expect(applied.failed).toBe(0);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report).toEqual([expect.objectContaining({
        sourceRow: 2, result: 'unchanged', oldRateMinor: 1000, newRateMinor: 1000, currency: 'CAD',
      })]);
    }, HOOK_TIMEOUT);

    it('T4: a service is matched by name; two services with one name are ambiguous, listed, and nothing is written', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const helpDesk = await seedService(fixture, typeId, 'Help Desk', 2000);
      const dupA = await seedService(fixture, typeId, 'Managed Backup', 3000);
      const dupB = await seedService(fixture, typeId, ' managed backup ', 3500);
      const { migrationJobId } = await stageImport(fixture, 'Name,Price,Type\nHELP DESK,25.00,service\nManaged Backup,40.00,service\n', { serviceTypeId: typeId });

      const result = await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((r) => r.outcome)).toEqual(['update', 'ambiguous']);
      expect(plan.rows[1].candidates).toHaveLength(2);
      expect(plan.rows[1].candidates.join(' ')).toMatch(/Managed Backup/i);
      expect(plan.rows[1].candidates).toEqual(expect.arrayContaining([
        expect.stringMatching(/30\.00/),
        expect.stringMatching(/35\.00/),
      ]));
      expect(plan.rows[1].code).toBe('CATALOG_ITEM_AMBIGUOUS');
      expect(result.state).toBe('ready'); // blocked rows do not stop the rest

      await apply(fixture, migrationJobId);
      expect((await pricesOf(fixture, helpDesk)).map((r: any) => Number(r.rate))).toEqual([2000, 2500]);
      expect(await pricesOf(fixture, dupA)).toHaveLength(1);
      expect(await pricesOf(fixture, dupB)).toHaveLength(1);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report.map((r) => r.result)).toEqual(['updated', 'blocked:CATALOG_ITEM_AMBIGUOUS']);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ item_kind: 'service' })).toHaveLength(3); // no service was created for the ambiguous row
    }, HOOK_TIMEOUT);

    it('T5: an item ref and a SKU that disagree are a conflict; duplicate item+currency rows are both blocked', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const a = await seedProduct(fixture, typeId, 'A-1', 'Product A');
      await seedProduct(fixture, typeId, 'B-1', 'Product B');
      const csv = `Item ref,SKU,Name,Price\n${a},B-1,Whatever,9.00\n,A-1,Product A,11.00\n,A-1,Product A,12.00\n`;
      const { migrationJobId } = await stageImport(fixture, csv, { serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((r) => [r.sourceRow, r.outcome, r.code])).toEqual([
        [2, 'conflict', 'CATALOG_ITEM_CONFLICT'],
        [3, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [4, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
      ]);
      expect(plan.rows[1].message).toMatch(/Rows 3, 4/);
      await apply(fixture, migrationJobId);
      expect(await countPrices(fixture)).toBe(2); // only the two seeded rows
    }, HOOK_TIMEOUT);

    it('blocks a service item ref that disagrees with a uniquely matched name, while a valid neighbour publishes', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const referenced = await seedService(fixture, typeId, 'Referenced Service', 1000);
      const named = await seedService(fixture, typeId, 'Named Service', 2000);
      const csv = `Item ref,Name,Price\n${referenced},Named Service,12.00\n${named},Named Service,14.00\n`;
      const { migrationJobId } = await stageImport(fixture, csv, { serviceTypeId: typeId, name: 'Ref and name disagree' });
      await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((row) => [row.sourceRow, row.outcome, row.code])).toEqual([
        [2, 'conflict', 'CATALOG_ITEM_CONFLICT'],
        [3, 'update', null],
      ]);
      expect(plan.rows[0].message).toMatch(/different service|points at/i);
      await apply(fixture, migrationJobId);
      // The conflicting row writes nothing; the neighbouring valid row publishes.
      expect((await pricesOf(fixture, referenced)).map((row: any) => Number(row.rate))).toEqual([1000]);
      expect((await pricesOf(fixture, named)).map((row: any) => Number(row.rate))).toEqual([2000, 1400]);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report.map((row) => row.result)).toEqual(['blocked:CATALOG_ITEM_CONFLICT', 'updated']);
    }, HOOK_TIMEOUT);

    it('blocks two mapped identifier columns that disagree, while a valid neighbour publishes', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const valid = await seedService(fixture, typeId, 'Identifier conflict valid', 1000);
      const csv = `Ref A,Ref B,Name,Price\n${uuidv4()},${uuidv4()},Ambiguous item,9.00\n${valid},,Identifier conflict valid,12.00\n`;
      const mapping = { 'Ref A': 'item_ref', 'Ref B': 'item_ref', Name: 'name', Price: 'price' };
      const { migrationJobId } = await stageImport(fixture, csv, { serviceTypeId: typeId, mapping, name: 'Identifier columns disagree' });
      await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((row) => [row.sourceRow, row.outcome, row.code])).toEqual([
        [2, 'conflict', 'CATALOG_IDENTIFIER_CONFLICT'],
        [3, 'update', null],
      ]);
      expect(plan.rows[0].message).toMatch(/item_ref columns disagree/i);
      await apply(fixture, migrationJobId);
      expect((await pricesOf(fixture, valid)).map((row: any) => Number(row.rate))).toEqual([1000, 1200]);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report.map((row) => [row.sourceRow, row.result.startsWith('blocked:') ? row.result : row.result])).toEqual([
        [2, 'blocked:CATALOG_IDENTIFIER_CONFLICT'],
        [3, 'updated'],
      ]);
    }, HOOK_TIMEOUT);

    it('blocks new service proposals with the same name even when their SKUs differ', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId } = await stageImport(fixture,
        'Type,SKU,Name,Price\nservice,DUP-A,Same Named Service,10.00\nservice,DUP-B,Same Named Service,12.00\nservice,OK-S,Unrelated Valid Service,15.00\n',
        { name: 'Same name distinct SKU proposals', serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((row) => [row.sourceRow, row.outcome, row.code])).toEqual([
        [2, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [3, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [4, 'create', null],
      ]);
      expect(plan.rows[0].message).toMatch(/Rows 2, 3 propose the same new catalog item/);
      await apply(fixture, migrationJobId);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').whereRaw("lower(btrim(service_name)) = 'same named service'")).toHaveLength(0);
      const valid = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'OK-S' }).first();
      expect(valid).toBeDefined();
      expect((await pricesOf(fixture, valid.service_id)).map((row: any) => Number(row.rate))).toContain(1500);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report.map((row) => row.result.startsWith('blocked:') ? row.result : row.result)).toEqual([
        'blocked:CATALOG_PRICE_DUPLICATE_ROW',
        'blocked:CATALOG_PRICE_DUPLICATE_ROW',
        'created',
      ]);
    }, HOOK_TIMEOUT);

    it('starts a default-rate-only edit on the edit date for imported products and services, with earlier reads unpriced', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId } = await stageImport(fixture,
        'Type,SKU,Name,Price\nproduct,PROV-P,Imported provenance product,20.00\nservice,,Imported provenance service,20.00\n',
        {
          name: 'Imported provenance book',
          serviceTypeId: typeId,
          mapping: { Type: 'item_kind', SKU: 'sku', Name: 'name', Price: 'price' },
        });
      await preflight(fixture, migrationJobId);
      await apply(fixture, migrationJobId);
      const product = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'PROV-P' }).first();
      const service = await tenantTable(fixture.tenantId, 'service_catalog').where({ item_kind: 'service', service_name: 'Imported provenance service' }).first();
      expect(product).toBeDefined();
      expect(service).toBeDefined();
      const today = new Date().toISOString().slice(0, 10);
      const yesterday = addDays(today, -1);

      for (const item of [product, service]) {
        expect((await loadCatalogAsOf(db, fixture.tenantId, yesterday, null, [item.service_id]))
          .some((row) => row.serviceId === item.service_id)).toBe(false);

        await db.transaction((trx) => writeServiceCatalogPricing(trx, fixture.tenantId, item.service_id, { defaultRate: 5000 }));

        const rows = await pricesOf(fixture, item.service_id);
        expect(rows.some((row: any) => new Date(row.effective_date).toISOString().slice(0, 10) === '1970-01-01')).toBe(false);
        expect(rows.some((row: any) => new Date(row.effective_date).toISOString().slice(0, 10) === today
          && Number(row.rate) === 5000 && row.price_book_id === null)).toBe(true);
        expect((await loadCatalogAsOf(db, fixture.tenantId, yesterday, null, [item.service_id]))
          .some((row) => row.serviceId === item.service_id)).toBe(false);
      }
    }, HOOK_TIMEOUT);

    it('resumes an orphaned queued Apply from the saved ledger with exactly one publication', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const existing = await seedProduct(fixture, typeId, 'QUEUED-1', 'Queued item', 1000);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: existing }).update({ effective_date: '2020-01-01' });
      const { migrationJobId, priceBookId } = await stageImport(fixture,
        'SKU,Name,Price\nQUEUED-1,Queued item,15.00\n', { name: 'Orphaned queued book', serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      await reviewForWorker(fixture, migrationJobId);
      const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
      expect(job.reviewed_preview_fingerprint).toBeTruthy();
      // Simulate a fresh in-flight queued reservation before job_id is recorded:
      // recovery polling and resume must NOT treat it as orphaned.
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
        .update({ state: 'queued', job_id: null, queued_at: db.fn.now() });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      const runnerJobId = uuidv4();
      const runner = {
        scheduleJob: vi.fn(async () => {
          await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
          return { jobId: runnerJobId };
        }),
      };
      const runnerModule = await import('../../lib/jobs/JobRunnerFactory');
      const initModule = await import('../../lib/jobs/initializeJobRunner');
      const getRunner = vi.spyOn(runnerModule, 'getJobRunner').mockResolvedValue(runner as never);
      const init = vi.spyOn(initModule, 'initializeJobRunner').mockResolvedValue(undefined as never);
      try {
        const { getPriceBookImportReport, resumePriceBookImport } = await import('../../lib/migrations/priceBookImportActions');
        const { ORPHANED_QUEUED_DISPATCH_STALE_MS } = await import('../../lib/migrations/queuedDispatchGuard');
        const freshReport = await getPriceBookImportReport(migrationJobId);
        expect(freshReport).toMatchObject({ jobState: 'queued', runnerJobId: null, queuedWithoutRunner: false });
        expect(await resumePriceBookImport(migrationJobId)).toMatchObject({ error: expect.stringMatching(/still in progress/i) });
        expect(runner.scheduleJob).not.toHaveBeenCalled();

        // Backdate queued_at beyond the staleness window so the crash-orphaned
        // reservation is detected as queuedWithoutRunner and resumed cleanly.
        await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
          .update({ queued_at: new Date(Date.now() - ORPHANED_QUEUED_DISPATCH_STALE_MS - 30_000) });
        const staleReport = await getPriceBookImportReport(migrationJobId);
        expect(staleReport).toMatchObject({ jobState: 'queued', runnerJobId: null, queuedWithoutRunner: true });
        expect(await resumePriceBookImport(migrationJobId)).toEqual({ jobId: runnerJobId });
        expect(runner.scheduleJob).toHaveBeenCalledTimes(1);
      } finally {
        getRunner.mockRestore();
        init.mockRestore();
        sessionUser.value = null;
      }

      const book = await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priceBookId }).first();
      expect(book.status).toBe('scheduled');
      expect(await pricesOf(fixture, existing).where({ price_book_id: priceBookId })).toHaveLength(1);
      expect(await tenantTable(fixture.tenantId, 'catalog_price_book_staged_prices').where({ price_book_id: priceBookId })).toHaveLength(0);
      const outcomes = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
        .where({ migration_job_id: migrationJobId, target_entity_type: 'service_price' });
      expect(outcomes).toHaveLength(1);
    }, HOOK_TIMEOUT);

    it('preserves cancellation on a queued apply before job_id is recorded and refuses concurrent/orphan reclaim', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const existing = await seedProduct(fixture, typeId, 'CANCEL-Q1', 'Cancelled queued item', 1000);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: existing }).update({ effective_date: '2020-01-01' });
      const { migrationJobId } = await stageImport(fixture,
        'SKU,Name,Price\nCANCEL-Q1,Cancelled queued item,15.00\n', { name: 'Cancelled queued book', serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      await reviewForWorker(fixture, migrationJobId);
      const jobBefore = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      let rejectSchedule!: (err: Error) => void;
      const schedulePromise = new Promise<{ jobId: string }>((_resolve, reject) => { rejectSchedule = reject; });
      const runner = { scheduleJob: vi.fn(() => schedulePromise) };
      const runnerModule = await import('../../lib/jobs/JobRunnerFactory');
      const initModule = await import('../../lib/jobs/initializeJobRunner');
      const getRunner = vi.spyOn(runnerModule, 'getJobRunner').mockResolvedValue(runner as never);
      const init = vi.spyOn(initModule, 'initializeJobRunner').mockResolvedValue(undefined as never);
      try {
        const { cancelMigrationJob, executeMigrationJob } = await import('../../lib/migrations/migrationActions');
        const { getPriceBookImportReport, resumePriceBookImport } = await import('../../lib/migrations/priceBookImportActions');
        const { ORPHANED_QUEUED_DISPATCH_STALE_MS } = await import('../../lib/migrations/queuedDispatchGuard');

        const firstDispatch = executeMigrationJob(migrationJobId, String(jobBefore.reviewed_preview_fingerprint));
        await vi.waitFor(() => expect(runner.scheduleJob).toHaveBeenCalledTimes(1));

        // While scheduleJob is pending, concurrent dispatch & recovery must not reclaim.
        await expect(executeMigrationJob(migrationJobId, String(jobBefore.reviewed_preview_fingerprint))).rejects.toThrow(/Only a ready job/);
        expect(await getPriceBookImportReport(migrationJobId)).toMatchObject({ jobState: 'queued', runnerJobId: null, queuedWithoutRunner: false });
        expect(await resumePriceBookImport(migrationJobId)).toMatchObject({ error: expect.stringMatching(/still in progress/i) });

        // Cancel before job_id is recorded: recovery and resume must refuse to reclaim it.
        await cancelMigrationJob(migrationJobId);
        expect(await getPriceBookImportReport(migrationJobId)).toMatchObject({ jobState: 'queued', runnerJobId: null, queuedWithoutRunner: false });
        expect(await resumePriceBookImport(migrationJobId)).toMatchObject({ error: expect.stringMatching(/cancellation/i) });
        await expect(executeMigrationJob(migrationJobId, String(jobBefore.reviewed_preview_fingerprint))).rejects.toThrow(/Only a ready job/);
        expect(runner.scheduleJob).toHaveBeenCalledTimes(1);

        // First dispatch fails after cancel_requested_at was set; cancellation is preserved.
        rejectSchedule(new Error('runner unavailable'));
        await expect(firstDispatch).rejects.toThrow('runner unavailable');
        const persisted = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
        expect(persisted.cancel_requested_at).toBeTruthy();
        expect(persisted.state).toBe('cancelled');

        // Even if a cancelled queued job is backdated past the staleness window,
        // it must never be treated as an uncancelled orphan or reclaimed.
        await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
          .update({ state: 'queued', job_id: null, queued_at: new Date(Date.now() - ORPHANED_QUEUED_DISPATCH_STALE_MS - 30_000) });
        expect(await getPriceBookImportReport(migrationJobId)).toMatchObject({ jobState: 'queued', runnerJobId: null, queuedWithoutRunner: false });
        expect(await resumePriceBookImport(migrationJobId)).toMatchObject({ error: expect.stringMatching(/cancellation/i) });
        await expect(executeMigrationJob(migrationJobId, String(jobBefore.reviewed_preview_fingerprint))).rejects.toThrow(/Only a ready job/);
        expect(runner.scheduleJob).toHaveBeenCalledTimes(1);
        const stillCancelled = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
        expect(stillCancelled.cancel_requested_at).toBeTruthy();
      } finally {
        getRunner.mockRestore();
        init.mockRestore();
        sessionUser.value = null;
      }
    }, HOOK_TIMEOUT);

    it('blocks duplicate proposals for a new item across currencies but accepts one row with multiple currencies', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const duplicate = await stageImport(fixture,
        // Both duplicate rows carry a usable price in a different currency, so
        // only the cross-row identity rule can block them.
        'SKU,Name,Price CAD,Price EUR\nDUP-1,Duplicate proposal,10.00,\nDUP-1,Duplicate proposal,,9.00\nOK-1,Valid proposal,12.00,\n',
        { name: 'Duplicate new item proposals', serviceTypeId: typeId });
      await preflight(fixture, duplicate.migrationJobId);
      const duplicatePlan = await planOf(fixture, duplicate.migrationJobId);
      expect(duplicatePlan.rows.map((row) => [row.sourceRow, row.currency, row.outcome, row.code])).toEqual([
        [2, 'CAD', 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [3, 'EUR', 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [4, 'CAD', 'create', null],
      ]);
      expect(duplicatePlan.rows[0].message).toMatch(/Rows 2, 3 propose the same new catalog item/);
      await apply(fixture, duplicate.migrationJobId);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'DUP-1' })).toHaveLength(0);
      const duplicateReport = await new MigrationReportService(db, fixture.tenantId).getPriceReport(duplicate.migrationJobId);
      expect(duplicateReport.map((row) => [row.sourceRow, row.result.startsWith('blocked:') ? row.result : 'not blocked', row.published])).toEqual([
        [2, 'blocked:CATALOG_PRICE_DUPLICATE_ROW', false],
        [3, 'blocked:CATALOG_PRICE_DUPLICATE_ROW', false],
        [4, 'not blocked', true],
      ]);
      const valid = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'OK-1' }).first();
      expect(valid).toBeDefined();
      expect((await pricesOf(fixture, valid.service_id)).map((row: any) => [row.currency_code, Number(row.rate)])).toContainEqual(['CAD', 1200]);

      const multi = await stageImport(fixture,
        'SKU,Name,Price CAD,Price EUR\nMULTI-1,Multi currency item,13.00,11.00\n',
        { name: 'Single row multi currency', date: addDays(FUTURE_DATE, 1), serviceTypeId: typeId });
      await preflight(fixture, multi.migrationJobId);
      await apply(fixture, multi.migrationJobId);
      const created = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'MULTI-1' });
      expect(created).toHaveLength(1);
      expect((await pricesOf(fixture, created[0].service_id)).map((row: any) => [row.currency_code, Number(row.rate)]).sort()).toEqual([
        ['CAD', 1300], ['EUR', 1100],
      ]);
    }, HOOK_TIMEOUT);

    it('blocks two new-service creation proposals sharing a SKU with distinct names while publishing unrelated valid rows', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId, priceBookId } = await stageImport(
        fixture,
        [
          'Type,SKU,Name,Price',
          'service,SVC-SAME-SKU,Alpha Managed Service,15.00',
          'service,SVC-SAME-SKU,Beta Managed Service,25.00',
          'service,SVC-VALID-SKU,Gamma Valid Service,35.00',
        ].join('\n') + '\n',
        { name: 'Duplicate new service SKU book', serviceTypeId: typeId },
      );
      await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((row) => [row.sourceRow, row.itemName, row.outcome, row.code])).toEqual([
        [2, 'Alpha Managed Service', 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [3, 'Beta Managed Service', 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [4, 'Gamma Valid Service', 'create', null],
      ]);
      expect(plan.rows[0].message).toMatch(/Rows 2, 3 propose the same new catalog item/);

      await apply(fixture, migrationJobId);
      // Neither colliding service may be created during Apply.
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'SVC-SAME-SKU' })).toHaveLength(0);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').whereIn('service_name', ['Alpha Managed Service', 'Beta Managed Service'])).toHaveLength(0);
      // The unrelated valid service still publishes cleanly.
      const valid = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'SVC-VALID-SKU' }).first();
      expect(valid).toBeDefined();
      expect((await pricesOf(fixture, valid.service_id)).map((row: any) => [row.currency_code, Number(row.rate), row.price_book_id])).toContainEqual([
        'CAD', 3500, priceBookId,
      ]);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report.map((row) => [row.sourceRow, row.result, row.published])).toEqual([
        [2, 'blocked:CATALOG_PRICE_DUPLICATE_ROW', false],
        [3, 'blocked:CATALOG_PRICE_DUPLICATE_ROW', false],
        [4, 'created', true],
      ]);
    }, HOOK_TIMEOUT);

    it('keeps an identifier-free populated price row in preview and the downloaded report', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const validId = await seedProduct(fixture, typeId, 'IDENTIFIED', 'Identified row', 1000);
      const { migrationJobId } = await stageImport(fixture,
        'SKU,Name,Price\n,,9.99\nIDENTIFIED,Identified row,12.00\n',
        { name: 'Missing price identifier', serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      expect((await planOf(fixture, migrationJobId)).rows.map((row) => [row.sourceRow, row.outcome, row.code, row.message])).toEqual([
        [2, 'invalid', 'CATALOG_PRICE_MISSING_IDENTIFIER', 'Add an item reference, SKU, or name so this price can be matched to a catalog item.'],
        [3, 'update', null, null],
      ]);
      await apply(fixture, migrationJobId);
      const { getPriceBookImportReportCsv } = await import('../../lib/migrations/priceBookImportActions');
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const csv = await getPriceBookImportReportCsv(migrationJobId);
        expect(csv).toContain('2,,service,,CAD,blocked:CATALOG_PRICE_MISSING_IDENTIFIER');
      } finally {
        sessionUser.value = null;
      }
      expect((await pricesOf(fixture, validId)).map((row: any) => Number(row.rate))).toContain(1200);
    }, HOOK_TIMEOUT);

    it('blocks generic Price column collisions and service SKU/name conflicts in preview and worker apply', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const one = await seedService(fixture, typeId, 'Service One', 1000);
      const two = await seedService(fixture, typeId, 'Service Two', 2000);
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: one }).update({ sku: 'ONE' });
      const csv = [
        'Type,SKU,Name,Offer,Street Price,Price',
        'service,ONE,Service Two,,,9.00',
        'service,ONE,Service One,8.00,12.00,',
      ].join('\n');
      const mapping = { Type: 'item_kind', SKU: 'sku', Name: 'name', Offer: 'price', 'Street Price': 'price', Price: 'price' };
      const { migrationJobId } = await stageImport(fixture, csv, { serviceTypeId: typeId, mapping });
      await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((row) => [row.sourceRow, row.outcome, row.code])).toEqual([
        [2, 'conflict', 'CATALOG_ITEM_CONFLICT'],
        [3, 'conflict', 'CATALOG_PRICE_COLUMN_CONFLICT'],
        [3, 'conflict', 'CATALOG_PRICE_COLUMN_CONFLICT'],
      ]);
      expect(plan.rows[0].message).toMatch(/SKU|name|different/i);
      expect(plan.rows[1].message).toMatch(/Multiple populated CSV columns/);
      expect(plan.rows[1].message).toContain('8.00 / 12.00');
      expect(plan.rows[2].message).toContain('8.00 / 12.00');

      await apply(fixture, migrationJobId);
      expect((await pricesOf(fixture, one)).map((row: any) => Number(row.rate))).toEqual([1000]);
      expect((await pricesOf(fixture, two)).map((row: any) => Number(row.rate))).toEqual([2000]);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report.map((row) => row.result)).toEqual([
        'blocked:CATALOG_ITEM_CONFLICT',
        'blocked:CATALOG_PRICE_COLUMN_CONFLICT', 'blocked:CATALOG_PRICE_COLUMN_CONFLICT',
      ]);
    }, HOOK_TIMEOUT);

    it('preserves inferred conflicting amounts, blocks same-currency columns, and publishes an unrelated row', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const inferred = await stageImport(fixture,
        'SKU,Name,Price,Unit Price\nINF-1,Inferred collision,10.00,12.00\nGOOD-1,Valid inferred row,8.00,\n',
        { name: 'Inferred competing prices', serviceTypeId: typeId });
      await preflight(fixture, inferred.migrationJobId);
      const inferredPlan = await planOf(fixture, inferred.migrationJobId);
      expect(inferredPlan.rows.map((row) => [row.sourceRow, row.outcome, row.code])).toEqual([
        [2, 'conflict', 'CATALOG_PRICE_COLUMN_CONFLICT'],
        [2, 'conflict', 'CATALOG_PRICE_COLUMN_CONFLICT'],
        [3, 'create', null],
      ]);
      expect(inferredPlan.rows[0].message).toContain('10.00 / 12.00');
      expect(inferredPlan.rows[1].message).toContain('10.00 / 12.00');
      await apply(fixture, inferred.migrationJobId);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'INF-1' })).toHaveLength(0);
      const valid = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'GOOD-1' }).first();
      expect(valid).toBeDefined();
      expect((await pricesOf(fixture, valid.service_id)).map((row: any) => [row.currency_code, Number(row.rate)])).toContainEqual(['CAD', 800]);

      const sameRowCollision = await stageImport(fixture,
        'SKU,Name,Price,Price CAD,Currency\nSAME-1,Same currency collision,10.00,12.00,CAD\n',
        { name: 'Same row same currency collision', date: addDays(FUTURE_DATE, 1), serviceTypeId: typeId });
      await preflight(fixture, sameRowCollision.migrationJobId);
      expect((await planOf(fixture, sameRowCollision.migrationJobId)).rows.map((row) => [row.outcome, row.code])).toEqual([
        ['conflict', 'CATALOG_PRICE_COLUMN_CONFLICT'],
        ['conflict', 'CATALOG_PRICE_COLUMN_CONFLICT'],
      ]);
    }, HOOK_TIMEOUT);

    it('a malformed UUID-shaped item ref blocks only its row while a valid referenced row still previews and applies', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const goodId = await seedProduct(fixture, typeId, 'UUID-OK', 'Valid ref item', 1000);
      const malformed = '00000000-0000-0000-0000-00000000000g';
      const csv = `Item ref,Type,Name,Price\n${malformed},product,Malformed ref,9.00\n${goodId},product,Valid ref item,15.00\n`;
      const { migrationJobId } = await stageImport(fixture, csv, { serviceTypeId: typeId });
      const preflightResult = await preflight(fixture, migrationJobId);
      expect(preflightResult.state).toBe('ready');
      expect((await planOf(fixture, migrationJobId)).rows.map((row) => [row.outcome, row.code])).toEqual([
        ['unmatched', 'CATALOG_PRICE_UNMATCHED'],
        ['update', null],
      ]);

      const applied = await apply(fixture, migrationJobId);
      expect(applied.failed).toBe(0);
      expect((await pricesOf(fixture, goodId)).map((row: any) => Number(row.rate))).toEqual([1000, 1500]);
    }, HOOK_TIMEOUT);

    it('an all-item-only blank-price file creates and activates items per CSV is_active without publishing or reserving today\'s book date', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId, priceBookId } = await stageImport(
        fixture,
        'Type,SKU,Name,Price,Active\nproduct,EMPTY-PRODUCT,Empty product,,true\nservice,,Empty service,,true\nproduct,EMPTY-INACTIVE,Empty inactive product,,false\n',
        { name: 'Empty item-only book', date: today, serviceTypeId: typeId },
      );
      const before = await countPrices(fixture);
      const preflightResult = await preflight(fixture, migrationJobId);
      expect(preflightResult.state).toBe('ready');
      expect((await planOf(fixture, migrationJobId)).rows).toMatchObject([
        { outcome: 'create', code: null, itemAction: 'create', currency: null, newRateMinor: null, itemName: 'Empty product' },
        { outcome: 'create', code: null, itemAction: 'create', currency: null, newRateMinor: null, itemName: 'Empty service' },
        { outcome: 'create', code: null, itemAction: 'create', currency: null, newRateMinor: null, itemName: 'Empty inactive product' },
      ]);
      const applied = await apply(fixture, migrationJobId);
      expect(applied.failed).toBe(0);
      const book = await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priceBookId }).first();
      expect(book.status).toBe('draft');
      expect(await countPrices(fixture)).toBe(before);
      const createdProduct = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'EMPTY-PRODUCT' }).first();
      const createdService = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Empty service' }).first();
      const createdInactive = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'EMPTY-INACTIVE' }).first();
      expect(createdProduct).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(createdService).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(createdInactive).toMatchObject({ is_active: false, available_from: null, available_from_price_book_id: null });
      expect(await pricesOf(fixture, createdProduct.service_id)).toHaveLength(0);
      expect(await pricesOf(fixture, createdService.service_id)).toHaveLength(0);
      expect(await pricesOf(fixture, createdInactive.service_id)).toHaveLength(0);
      const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
      expect(job.error).toMatch(/contained no prices\. No price revision was published/i);
      expect(job.price_book_published_at).toBeNull();
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const { getPriceBookImportReport } = await import('../../lib/migrations/priceBookImportActions');
        const report = await getPriceBookImportReport(migrationJobId);
        expect(report).toMatchObject({
          revisionPublished: false,
          bookStatus: 'draft',
          publicationMessage: 'This file created or matched catalog items but contained no prices. No price revision was published; the active price book is unchanged.',
          rows: [
            { itemName: 'Empty product', itemAction: 'create', currency: null, newRateMinor: null, published: false, message: 'Item created; no price written.' },
            { itemName: 'Empty service', itemAction: 'create', currency: null, newRateMinor: null, published: false, message: 'Item created; no price written.' },
            { itemName: 'Empty inactive product', itemAction: 'create', currency: null, newRateMinor: null, published: false, message: 'Item created; no price written.' },
          ],
        });
      } finally {
        sessionUser.value = null;
      }

      // Discarding the empty draft after completion preserves all created items, including inactive ones.
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).update({ state: 'completed' });
      await db.transaction((trx) => discardDraftPriceBook(trx, fixture.tenantId, priceBookId, fixture.ownerUserId));
      expect(await tenantTable(fixture.tenantId, 'service_catalog').whereIn('service_id', [
        createdProduct.service_id, createdService.service_id, createdInactive.service_id,
      ])).toHaveLength(3);

      // Because the draft book never reserved today's date, a priced book publishes on today.
      const validId = await seedProduct(fixture, typeId, 'VALID-SAME-DATE', 'Valid same-date item', 500);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: validId }).update({ effective_date: '2020-01-01' });
      const validSameDate = await stageImport(fixture, 'SKU,Name,Price\nVALID-SAME-DATE,Valid same-date item,7.50\n', {
        name: 'Valid same-date book', date: today, serviceTypeId: typeId,
      });
      await preflight(fixture, validSameDate.migrationJobId);
      await apply(fixture, validSameDate.migrationJobId);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: validSameDate.priceBookId }).first()).status)
        .toBe('scheduled');
      expect((await pricesOf(fixture, validId).where({ currency_code: 'CAD', price_book_id: validSameDate.priceBookId })).map((row: any) => Number(row.rate)))
        .toContain(750);
    }, HOOK_TIMEOUT);

    it('populates candidates with current prices for blank-price ambiguous and conflicting rows in preview', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      await seedService(fixture, typeId, 'Shared Support', 3000);
      await seedService(fixture, typeId, ' shared support ', 3500);
      const prodA = await seedProduct(fixture, typeId, 'CONF-A', 'Conflict Product A', 1200);
      await seedProduct(fixture, typeId, 'CONF-B', 'Conflict Product B', 1800);
      const csv = [
        'Item ref,SKU,Name,Type,Price',
        ',,Shared Support,service,',
        `${prodA},CONF-B,Conflict Product B,product,`,
      ].join('\n');
      const { migrationJobId } = await stageImport(fixture, csv, {
        name: 'Blank-price ambiguous and conflict candidates',
        serviceTypeId: typeId,
      });

      const preflightResult = await preflight(fixture, migrationJobId);
      expect(preflightResult.state).toBe('ready');
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((row) => [row.sourceRow, row.outcome, row.code, row.currency, row.newRateMinor])).toEqual([
        [2, 'ambiguous', 'CATALOG_ITEM_AMBIGUOUS', null, null],
        [3, 'conflict', 'CATALOG_ITEM_CONFLICT', null, null],
      ]);

      expect(plan.rows[0].candidates).toHaveLength(2);
      expect(plan.rows[0].candidates).toEqual(expect.arrayContaining([
        expect.stringMatching(/Shared Support.*Current CAD price:.*30\.00/),
        expect.stringMatching(/shared support.*Current CAD price:.*35\.00/),
      ]));

      expect(plan.rows[1].candidates).toHaveLength(2);
      expect(plan.rows[1].candidates).toEqual(expect.arrayContaining([
        expect.stringMatching(/Conflict Product A.*SKU CONF-A.*Current CAD price:.*12\.00/),
        expect.stringMatching(/Conflict Product B.*SKU CONF-B.*Current CAD price:.*18\.00/),
      ]));
    }, HOOK_TIMEOUT);

    it('reports the publication of each revision and each CSV row independently', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const options = { name: 'Revision report', serviceTypeId: typeId };
      const original = await stageImport(fixture, 'SKU,Name,Price\nREPORT,Report product,12.00\n', options);
      await preflight(fixture, original.migrationJobId);
      await apply(fixture, original.migrationJobId);
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      const { getPriceBookImportReport, getPriceBookImportReportCsv } = await import('../../lib/migrations/priceBookImportActions');
      try {
        const blocked = 'missing-item,Missing,10.00';
        const header = 'Item ref,Name,Price';
        const failed = await stageImport(fixture, [header, blocked].join('\n'), options);
        await preflight(fixture, failed.migrationJobId);
        await apply(fixture, failed.migrationJobId);
        const unpublished = await getPriceBookImportReport(failed.migrationJobId);
        expect(unpublished).toMatchObject({ bookStatus: 'scheduled', revisionPublished: false, rows: [{ published: false }] });
        expect((await getPriceBookImportReportCsv(failed.migrationJobId)).toString()).toContain(',unpublished,');
        const item = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'REPORT' }).first();
        const mixed = await stageImport(fixture, [header, `${item.service_id},Report product,14.00`, blocked].join('\n'), options);
        await preflight(fixture, mixed.migrationJobId);
        await apply(fixture, mixed.migrationJobId);
        const report = await getPriceBookImportReport(mixed.migrationJobId);
        expect(report).toMatchObject({ bookStatus: 'scheduled', revisionPublished: true, rows: [{ published: true }, { published: false }] });
        const csv = await getPriceBookImportReportCsv(mixed.migrationJobId);
        if (typeof csv !== 'string') throw Error(csv.error);
        expect(csv.split('\n')[1]).toContain(',published,');
        expect(csv.split('\n')[2]).toContain(',unpublished,');
      } finally {
        sessionUser.value = null;
      }
    }, HOOK_TIMEOUT);

    it('T6: new products and new services are created in one pass, each with its price book price', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId, priceBookId } = await stageImport(
        fixture,
        'Type,SKU,Name,Price,Cost\nproduct,NEW-P,New Switch,99.00,60.00\nservice,,New Monitoring,30.00,\n',
        { serviceTypeId: typeId },
      );
      const result = await preflight(fixture, migrationJobId);
      expect(result.state).toBe('ready');
      expect((await planOf(fixture, migrationJobId)).counts.create).toBe(2);
      const applied = await apply(fixture, migrationJobId);
      expect(applied.failed).toBe(0);
      const product = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'NEW-P' }).first();
      const service = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'New Monitoring' }).first();
      expect(product.item_kind).toBe('product');
      expect(service.item_kind).toBe('service');
      expect(service.billing_method).toBe('fixed');
      expect(product.is_active).toBe(false);
      expect(service.is_active).toBe(false);
      expect(calendarDateFromSqlDate(product.available_from)).toBe(FUTURE_DATE);
      expect(service.available_from_price_book_id).toBe(priceBookId);
      for (const [id, rate] of [[product.service_id, 9900], [service.service_id, 3000]] as const) {
        const rows = await pricesOf(fixture, id);
        expect(rows.map((r: any) => [r.currency_code, Number(r.rate), r.price_book_id])).toEqual([['CAD', rate, priceBookId]]);
      }
      await db.transaction((trx) => activateDuePriceBookItems(trx, fixture.tenantId, FUTURE_DATE));
      const activatedProduct = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: product.service_id }).first();
      const activatedService = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: service.service_id }).first();
      expect(activatedProduct).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(activatedService).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
    }, HOOK_TIMEOUT);

    it('creates blank-price items per plan §6 while keeping provisional default_rate unpriced across quotes, billing, preview, snapshots, and later edits', async () => {
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update', 'service:create']);
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId } = await stageImport(
        fixture,
        'Type,SKU,Name,Price\nproduct,NO-PRICE-1,No price product,\nservice,,No price service,\n',
        { name: 'Blank price invariants', date: today, serviceTypeId: typeId },
      );
      const preview = await preflight(fixture, migrationJobId);
      expect(preview.state).toBe('ready');
      expect((await planOf(fixture, migrationJobId)).rows).toMatchObject([
        { itemName: 'No price product', outcome: 'create', code: null, itemAction: 'create', currency: null, newRateMinor: null, message: 'Creates a new item without writing a price.' },
        { itemName: 'No price service', outcome: 'create', code: null, itemAction: 'create', currency: null, newRateMinor: null, message: 'Creates a new item without writing a price.' },
      ]);

      await apply(fixture, migrationJobId);
      const createdProduct = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'NO-PRICE-1' }).first();
      const createdService = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'No price service' }).first();
      expect(createdProduct).toMatchObject({ is_active: true, default_rate: '0' });
      expect(createdService).toMatchObject({ is_active: true, default_rate: '0' });
      expect(await pricesOf(fixture, createdProduct.service_id)).toHaveLength(0);
      expect(await pricesOf(fixture, createdService.service_id)).toHaveLength(0);

      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report).toMatchObject([
        { itemName: 'No price product', itemAction: 'create', currency: null, newRateMinor: null, published: false, message: 'Item created; no price written.' },
        { itemName: 'No price service', itemAction: 'create', currency: null, newRateMinor: null, published: false, message: 'Item created; no price written.' },
      ]);

      // 1. Quote picker & QuoteItem.create: unpriced unless unit_price is explicitly passed (including explicit 0)
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const { searchServiceCatalogForPicker } = await import('@alga-psa/billing/actions/serviceActions');
        const { createDraftQuoteItemFromService } = await import('../../../../packages/billing/src/components/billing-dashboard/quotes/quoteLineItemDraft');
        const catalog = await searchServiceCatalogForPicker({ search: 'No price', currency_code: 'CAD' });
        expect(catalog.items.map((item) => [item.service_name, item.currency_rate,
          createDraftQuoteItemFromService(item, 'CAD').needs_price]).sort()).toEqual([
          ['No price product', null, true],
          ['No price service', null, true],
        ]);
      } finally {
        sessionUser.value = null;
      }
      const quote = await Quote.create(db, fixture.tenantId, {
        client_id: fixture.clientId, title: 'Blank-price item quote guard',
        quote_date: new Date().toISOString(), valid_until: new Date(Date.now() + 86_400_000).toISOString(),
        currency_code: 'CAD', subtotal: 0, discount_total: 0, tax: 0, total_amount: 0, is_template: false,
      } as any);
      try {
        for (const item of [createdProduct, createdService]) {
          const itemInput = {
            quote_id: quote.quote_id, service_id: item.service_id, description: item.service_name, quantity: 1,
            is_optional: false, is_selected: true, is_recurring: false, is_discount: false, is_taxable: false,
          } as any;
          await expect(QuoteItem.create(db, fixture.tenantId, itemInput)).rejects.toThrow(/Set an explicit price in the quote currency/i);
          await expect(QuoteItem.create(db, fixture.tenantId, { ...itemInput, unit_price: 0 })).resolves.toMatchObject({ unit_price: 0 });
        }
      } finally {
        await tenantTable(fixture.tenantId, 'quotes').where({ quote_id: quote.quote_id }).del();
      }

      // 2. Absent from loadCatalogAsOf snapshot
      const snapshot = await loadCatalogAsOf(db, fixture.tenantId, today, null, [createdProduct.service_id, createdService.service_id]);
      expect(snapshot).toHaveLength(0);

      // 3. Excluded from legacy default_rate resolution in billing & preview (never silently billed at $0.00)
      const billingFixture = { ...fixture, db };
      const assignment = await createFixedPlanAssignment(billingFixture as never, createdService.service_id, {
        planName: 'Blank price inherited contract', baseRateCents: 0, quantity: 1, startDate: today, billingTiming: 'advance',
      });
      await tenantTable(fixture.tenantId, 'contracts').where({ contract_id: assignment.contractId }).update({ currency_code: 'CAD' });
      await tenantTable(fixture.tenantId, 'clients').where({ client_id: fixture.clientId }).update({ default_currency_code: 'CAD' });
      await setLineProvenance(billingFixture as never, assignment.contractLineId, 'inherited');
      await tenantTable(fixture.tenantId, 'contract_line_service_fixed_config')
        .whereIn('config_id', tenantTable(fixture.tenantId, 'contract_line_service_configuration')
          .select('config_id').where({ contract_line_id: assignment.contractLineId }))
        .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });
      const bundle = (await loadFixedLineRateInputs(db, fixture.tenantId, [assignment.contractLineId])).get(assignment.contractLineId)!;
      const resolved = resolveFixedLineRate(toResolverInput(bundle, { start: today, end: today }));
      expect(resolved.perService.values().next().value).toMatchObject({ rateCents: null, source: null });
      const impact = await previewCatalogPriceChanges(db, fixture.tenantId, [
        { serviceId: createdService.service_id, currency: 'CAD', newRateCents: 2500 },
      ], today);
      expect(impact.willChange.find((row) => row.contractLineId === assignment.contractLineId)).toMatchObject({
        currentRateCents: null, newRateCents: 2500,
      });
      const { BillingEngine } = await import('@alga-psa/billing/lib/billing/billingEngine');
      const { seedBillingCycle } = await import('../../../test-utils/billingProfileTestHelpers');
      const nextMonth = new Date(`${today}T00:00:00.000Z`);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
      const periodEnd = nextMonth.toISOString().slice(0, 10);
      const cycleId = uuidv4();
      await seedBillingCycle(db, fixture.tenantId, {
        billing_cycle_id: cycleId, client_id: fixture.clientId,
        billing_cycle: 'monthly', effective_date: today, period_start_date: today, period_end_date: periodEnd,
      });
      try {
        const billingResult = await db.transaction((trx) =>
          BillingEngine.forTransaction(trx, fixture.tenantId).calculateBilling(fixture.clientId, today, periodEnd, cycleId));
        expect(billingResult.charges).toEqual([]);
        expect((billingResult as any).fixedLineBlockers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'FIXED_LINE_RATE_UNRESOLVED',
              contractLineId: assignment.contractLineId,
            }),
          ]),
        );
      } finally {
        await tenantTable(fixture.tenantId, 'client_billing_cycles').where({ billing_cycle_id: cycleId }).del();
      }

      // 4. Excluded from 1970-01-01 epoch $0.00 materialization on later ordinary edits and later pricebook publications
      await db.transaction((trx) => writeServiceCatalogPricing(trx, fixture.tenantId, createdService.service_id, {
        current: [{ currency_code: 'CAD', rate: 2500 }], actorUserId: fixture.ownerUserId, today,
      }));
      const serviceRowsAfterEdit = await pricesOf(fixture, createdService.service_id);
      expect(serviceRowsAfterEdit.map((row: any) => [calendarDateFromSqlDate(row.effective_date), Number(row.rate)])).toEqual([
        [today, 2500],
      ]);

      const laterBook = await stageImport(fixture, 'SKU,Name,Price,Currency\nNO-PRICE-1,No price product,19.00,CAD\n', {
        name: 'Later priced book for blank product', date: FUTURE_DATE, serviceTypeId: typeId,
      });
      await preflight(fixture, laterBook.migrationJobId);
      await apply(fixture, laterBook.migrationJobId);
      const productRowsAfterBook = await pricesOf(fixture, createdProduct.service_id);
      expect(productRowsAfterBook.map((row: any) => [calendarDateFromSqlDate(row.effective_date), Number(row.rate)])).toEqual([
        [FUTURE_DATE, 1900],
      ]);
    }, HOOK_TIMEOUT);

    it('creates blank-price items without publishing, reserving the book date, or altering the active price book', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const priorItem = await seedProduct(fixture, typeId, 'PRIOR-BOOK', 'Prior active book item', 1000);
      const today = new Date().toISOString().slice(0, 10);
      const priorBookId = uuidv4();
      await tenantTable(fixture.tenantId, 'catalog_price_books').insert({
        tenant: fixture.tenantId, price_book_id: priorBookId, name: 'Prior active book', effective_date: today, status: 'scheduled',
      });
      const priorRate = await pricesOf(fixture, priorItem).where({ currency_code: 'CAD' }).first('price_id');
      await tenantTable(fixture.tenantId, 'service_prices').where({ price_id: priorRate.price_id }).update({
        effective_date: today, price_book_id: priorBookId,
      });
      const priorBookStatus = await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priorBookId }).first('status');

      const itemOnly = await stageImport(fixture,
        'Type,SKU,Name,Price\nproduct,ITEM-ONLY-P,Product without price,\nservice,,Service without price,\n',
        { name: 'Items only', date: FUTURE_DATE, serviceTypeId: typeId });
      await preflight(fixture, itemOnly.migrationJobId);
      await apply(fixture, itemOnly.migrationJobId);
      const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: itemOnly.migrationJobId }).first();
      const book = await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: itemOnly.priceBookId }).first();
      expect(job.price_book_published_at).toBeNull();
      expect(job.error).toMatch(/contained no prices\. No price revision was published/i);
      expect(book.status).toBe('draft');
      expect(await tenantTable(fixture.tenantId, 'catalog_price_book_staged_prices').where({ migration_job_id: itemOnly.migrationJobId })).toHaveLength(0);
      expect(await pricesOf(fixture, priorItem).where({ price_book_id: priorBookId })).toHaveLength(1);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priorBookId }).first()).status).toBe(priorBookStatus.status);
      const createdProduct = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'ITEM-ONLY-P' }).first();
      const createdService = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Service without price' }).first();
      expect(createdProduct).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(createdService).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(await pricesOf(fixture, createdProduct.service_id)).toHaveLength(0);
      expect(await pricesOf(fixture, createdService.service_id)).toHaveLength(0);

      const priced = await stageImport(fixture, 'SKU,Name,Price\nPRIOR-BOOK,Prior active book item,12.00\n', {
        name: 'Priced same date', date: FUTURE_DATE, serviceTypeId: typeId,
      });
      await preflight(fixture, priced.migrationJobId);
      await apply(fixture, priced.migrationJobId);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priced.priceBookId }).first()).status).toBe('scheduled');
    }, HOOK_TIMEOUT);

    it('blocks duplicate blank-price new-item rows and mixed priced+blank-price duplicate new-item rows even when currency is null', async () => {
      // Bare tenant (no default currency) + no job currency: duplicate blank-price new-item rows still collide on create keys.
      const bare = await createFixture();
      const bareType = await tenantWith(bare, null);
      const dupBlank = await stageImport(
        bare,
        'Type,SKU,Name,Price\nproduct,DUP-BLANK-1,Dup Blank Product,\nproduct,DUP-BLANK-1,Dup Blank Product Copy,\nservice,,Dup Blank Service,\nservice,,  dup blank service  ,\n',
        { name: 'Duplicate blank creates', date: FUTURE_DATE, serviceTypeId: bareType },
      );
      await preflight(bare, dupBlank.migrationJobId);
      expect((await planOf(bare, dupBlank.migrationJobId)).rows.map((row) => [row.sourceRow, row.outcome, row.code, row.currency])).toEqual([
        [2, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW', null],
        [3, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW', null],
        [4, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW', null],
        [5, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW', null],
      ]);
      await apply(bare, dupBlank.migrationJobId);
      expect(await tenantTable(bare.tenantId, 'service_catalog').where({ sku: 'DUP-BLANK-1' })).toHaveLength(0);
      expect(await tenantTable(bare.tenantId, 'service_catalog').whereILike('service_name', '%dup blank service%')).toHaveLength(0);

      // Priced row + blank-price row proposing the same new item: both are blocked.
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const dupMixed = await stageImport(
        fixture,
        'Type,SKU,Name,Price,Currency\nproduct,DUP-MIX-1,Dup Mixed Product,10.00,CAD\nproduct,DUP-MIX-1,Dup Mixed Product,,\n',
        { name: 'Duplicate mixed priced and blank', date: FUTURE_DATE, serviceTypeId: typeId },
      );
      await preflight(fixture, dupMixed.migrationJobId);
      expect((await planOf(fixture, dupMixed.migrationJobId)).rows.map((row) => [row.sourceRow, row.outcome, row.code])).toEqual([
        [2, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
        [3, 'invalid', 'CATALOG_PRICE_DUPLICATE_ROW'],
      ]);
      await apply(fixture, dupMixed.migrationJobId);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'DUP-MIX-1' })).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('keeps historically committed item-only imports unpriced in the ordinary quote picker', async () => {
      permissionGrants.allowed = new Set(['billing:read', 'service:update']);
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const legacyImport = await stageImport(fixture,
        'Type,SKU,Name,Price\nproduct,LEGACY-ITEM-ONLY,Historical product,\nservice,,Historical service,\n',
        { name: 'Previously committed item-only import', serviceTypeId: typeId });
      const stagedRows = await tenantTable(fixture.tenantId, 'migration_staged_records')
        .where({ migration_job_id: legacyImport.migrationJobId, entity_type: 'catalog_prices' })
        .select('migration_staged_record_id');
      expect(stagedRows).toHaveLength(2);

      const productId = (await db.transaction((trx) => createProductCore(trx, fixture.tenantId, {
        service_name: 'Historical product', custom_service_type_id: typeId, sku: 'LEGACY-ITEM-ONLY',
        cost_currency: 'CAD', default_rate: 0, prices: [], is_active: false,
      }))).serviceId;
      const serviceId = (await db.transaction((trx) => createServiceCore(trx, fixture.tenantId, {
        service_name: 'Historical service', custom_service_type_id: typeId,
        billing_method: 'fixed', default_rate: 0, prices: [], is_active: false,
      } as any))).serviceId;
      for (const [index, [id, kind]] of [[productId, 'product'], [serviceId, 'service']].entries()) {
        await tenantTable(fixture.tenantId, 'migration_record_outcomes').insert({
          tenant: fixture.tenantId,
          migration_job_id: legacyImport.migrationJobId,
          migration_staged_record_id: stagedRows[index].migration_staged_record_id,
          attempt: 1,
          action: 'created',
          target_entity_type: kind,
          target_entity_id: id,
        });
      }

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const { searchServiceCatalogForPicker } = await import('@alga-psa/billing/actions/serviceActions');
        const { createDraftQuoteItemFromService } = await import('../../../../packages/billing/src/components/billing-dashboard/quotes/quoteLineItemDraft');
        const catalog = await searchServiceCatalogForPicker({ search: 'Historical', currency_code: 'CAD' });
        expect(catalog.items.map((item) => [item.service_name, item.currency_rate,
          createDraftQuoteItemFromService(item, 'CAD').needs_price]).sort()).toEqual([
          ['Historical product', null, true],
          ['Historical service', null, true],
        ]);
      } finally {
        sessionUser.value = null;
      }
      expect(await tenantTable(fixture.tenantId, 'service_catalog').whereIn('service_id', [productId, serviceId]).select('is_active'))
        .toEqual([{ is_active: false }, { is_active: false }]);

      const quote = await Quote.create(db, fixture.tenantId, {
        client_id: fixture.clientId,
        title: 'Historical item-only quote guard',
        quote_date: new Date().toISOString(),
        valid_until: new Date(Date.now() + 86_400_000).toISOString(),
        currency_code: 'CAD',
        subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
        is_template: false,
      } as any);
      const itemInput = {
        quote_id: quote.quote_id, service_id: productId, description: 'Historical product', quantity: 1,
        is_optional: false, is_selected: true, is_recurring: false, is_discount: false, is_taxable: false,
      } as any;
      await expect(QuoteItem.create(db, fixture.tenantId, itemInput)).rejects.toThrow(/Set an explicit price in the quote currency/i);
      await expect(QuoteItem.create(db, fixture.tenantId, { ...itemInput, unit_price: 0 })).resolves.toMatchObject({ unit_price: 0 });
      await tenantTable(fixture.tenantId, 'quotes').where({ quote_id: quote.quote_id }).del();
    }, HOOK_TIMEOUT);

    it('scopes picker currency_rate and has_currency_prices to the caller tenant for overlapping service IDs', async () => {
      permissionGrants.allowed = new Set(['billing:read', 'service:update']);
      const caller = await createFixture();
      const otherTenant = await createFixture();
      const callerType = await tenantWith(caller, 'CAD');
      const otherType = await tenantWith(otherTenant, 'CAD');
      const sharedServiceId = uuidv4();
      const callerRate = 1425;

      await db.transaction((trx) => createProductCore(trx, caller.tenantId, {
        service_id: sharedServiceId,
        service_name: 'Overlapping tenant price item',
        custom_service_type_id: callerType,
        sku: 'OVERLAP-CALLER',
        cost_currency: 'CAD',
        default_rate: callerRate,
        prices: [{ currency_code: 'CAD', rate: callerRate }],
      }));
      await db.transaction((trx) => createProductCore(trx, otherTenant.tenantId, {
        service_id: sharedServiceId,
        service_name: 'Overlapping tenant price item',
        custom_service_type_id: otherType,
        sku: 'OVERLAP-OTHER',
        cost_currency: 'CAD',
        default_rate: 0,
        prices: [],
      }));
      await tenantTable(otherTenant.tenantId, 'service_catalog')
        .where({ service_id: sharedServiceId }).update({ default_rate: null });

      const { searchServiceCatalogForPicker } = await import('@alga-psa/billing/actions/serviceActions');
      sessionUser.value = { user_id: caller.ownerUserId, tenant: caller.tenantId };
      let callerItems;
      try {
        callerItems = (await searchServiceCatalogForPicker({ search: 'Overlapping tenant price', currency_code: 'CAD' })).items;
      } finally {
        sessionUser.value = null;
      }
      sessionUser.value = { user_id: otherTenant.ownerUserId, tenant: otherTenant.tenantId };
      let otherItems;
      try {
        otherItems = (await searchServiceCatalogForPicker({ search: 'Overlapping tenant price', currency_code: 'CAD' })).items;
      } finally {
        sessionUser.value = null;
      }

      expect(callerItems).toMatchObject([
        { service_id: sharedServiceId, currency_rate: callerRate, has_currency_prices: true },
      ]);
      expect(otherItems).toMatchObject([
        { service_id: sharedServiceId, currency_rate: null, has_currency_prices: false },
      ]);
    }, HOOK_TIMEOUT);

    it('carries requested product activation into a replacement import after a future book is withdrawn', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const csv = 'Type,SKU,Name,Price,Active\nproduct,REPLACED-FUTURE,Future product,14.00,true\n';
      const original = await stageImport(fixture, csv, { name: 'Withdrawn activation', date: FUTURE_DATE, serviceTypeId: typeId });
      await preflight(fixture, original.migrationJobId);
      await apply(fixture, original.migrationJobId);
      const product = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'REPLACED-FUTURE' }).first();
      expect(product).toMatchObject({ is_active: false, available_from_price_book_id: original.priceBookId, available_requested_active: true });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const { withdrawPriceBookAction } = await import('@alga-psa/billing/actions/priceBookActions');
        expect(await withdrawPriceBookAction(original.priceBookId)).toMatchObject({ removedPrices: 1 });
      } finally {
        sessionUser.value = null;
      }
      const withdrawn = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: product.service_id }).first();
      expect(withdrawn).toMatchObject({ is_active: false, available_from_price_book_id: null, available_requested_active: true });

      const replacement = await stageImport(fixture, csv, { name: 'Replacement activation', date: FUTURE_DATE, serviceTypeId: typeId });
      await preflight(fixture, replacement.migrationJobId);
      expect((await planOf(fixture, replacement.migrationJobId)).rows[0]).toMatchObject({ outcome: 'create', itemAction: 'match', matchedItemId: product.service_id });
      await apply(fixture, replacement.migrationJobId);
      const republished = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: product.service_id }).first();
      expect(republished).toMatchObject({ is_active: false, available_from_price_book_id: replacement.priceBookId, available_requested_active: true });
      expect(calendarDateFromSqlDate(republished.available_from)).toBe(FUTURE_DATE);
      await db.transaction((trx) => activateDuePriceBookItems(trx, fixture.tenantId, FUTURE_DATE));
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: product.service_id }).first()).toMatchObject({ is_active: true, available_from_price_book_id: null });
    }, HOOK_TIMEOUT);

    it('makes the sole replacement currency primary for a price-book-created item in another tenant currency', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const csv = 'Type,SKU,Name,Price,Currency,Active\nproduct,REPLACED-EUR,Future product,14.00,EUR,true\n';
      const original = await stageImport(fixture, csv, { name: 'Withdrawn EUR activation', date: FUTURE_DATE, serviceTypeId: typeId });
      await preflight(fixture, original.migrationJobId);
      await apply(fixture, original.migrationJobId);
      const product = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'REPLACED-EUR' }).first();
      expect(product).toMatchObject({ is_active: false, available_from_price_book_id: original.priceBookId, available_requested_active: true });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const { withdrawPriceBookAction } = await import('@alga-psa/billing/actions/priceBookActions');
        expect(await withdrawPriceBookAction(original.priceBookId)).toMatchObject({ removedPrices: 1 });
      } finally {
        sessionUser.value = null;
      }

      const replacement = await stageImport(fixture, csv, { name: 'Replacement EUR activation', date: FUTURE_DATE, serviceTypeId: typeId });
      await preflight(fixture, replacement.migrationJobId);
      expect((await planOf(fixture, replacement.migrationJobId)).rows[0]).toMatchObject({ outcome: 'create', itemAction: 'match', matchedItemId: product.service_id });
      await apply(fixture, replacement.migrationJobId);
      await db.transaction((trx) => activateDuePriceBookItems(trx, fixture.tenantId, FUTURE_DATE));

      const item = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: product.service_id }).first();
      const rates = await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: product.service_id });
      expect({
        active: item.is_active,
        defaultRate: Number(item.default_rate),
        rates: rates.map((row: any) => [row.currency_code, Number(row.rate), Number(row.display_order)]),
      }).toEqual({ active: true, defaultRate: 1400, rates: [['EUR', 1400, 0]] });
    }, HOOK_TIMEOUT);

    it('applies retained activation requests immediately on a same-day replacement and preserves inactive intent', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const csv = 'Type,SKU,Name,Price,Active\nproduct,REPLACE-NOW-ON,Replacement active,14.00,true\nproduct,REPLACE-NOW-OFF,Replacement inactive,15.00,false\n';
      const original = await stageImport(fixture, csv, { name: 'Withdrawn same-day activation', date: FUTURE_DATE, serviceTypeId: typeId });
      await preflight(fixture, original.migrationJobId);
      await apply(fixture, original.migrationJobId);
      const originalItems = await tenantTable(fixture.tenantId, 'service_catalog').whereIn('sku', ['REPLACE-NOW-ON', 'REPLACE-NOW-OFF']);
      expect(originalItems).toHaveLength(2);

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const { withdrawPriceBookAction } = await import('@alga-psa/billing/actions/priceBookActions');
        expect(await withdrawPriceBookAction(original.priceBookId)).toMatchObject({ removedPrices: 2 });
      } finally {
        sessionUser.value = null;
      }

      const today = new Date().toISOString().slice(0, 10);
      const replacement = await stageImport(fixture, csv, { name: 'Same-day replacement activation', date: today, serviceTypeId: typeId });
      await preflight(fixture, replacement.migrationJobId);
      await apply(fixture, replacement.migrationJobId);
      const republished = await tenantTable(fixture.tenantId, 'service_catalog').whereIn('sku', ['REPLACE-NOW-ON', 'REPLACE-NOW-OFF']);
      expect(republished.find((item: any) => item.sku === 'REPLACE-NOW-ON')).toMatchObject({
        is_active: true, available_from: null, available_from_price_book_id: null, available_requested_active: null,
      });
      expect(republished.find((item: any) => item.sku === 'REPLACE-NOW-OFF')).toMatchObject({
        is_active: false, available_from: null, available_from_price_book_id: null, available_requested_active: null,
      });
      expect(republished.map((item: any) => item.service_id).sort()).toEqual(originalItems.map((item: any) => item.service_id).sort());
    }, HOOK_TIMEOUT);

    it('rejects a reviewed blank-price create row if a competing writer adds its SKU after review', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId } = await stageImport(fixture,
        'Type,SKU,Name,Price\nproduct,ITEM-ONLY-RACE,Item-only race,\n',
        { name: 'Item-only reviewed race', date: FUTURE_DATE, serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      await reviewForWorker(fixture, migrationJobId);
      const competing = await seedProduct(fixture, typeId, 'ITEM-ONLY-RACE', 'Item-only race', 1700);

      await expect(new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId))
        .rejects.toThrow(/resolved to a different match after review/i);
      expect(await pricesOf(fixture, competing)).toMatchObject([
        expect.objectContaining({ currency_code: 'CAD', rate: 1700, price_book_id: null }),
      ]);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: (await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first()).price_book_id }).first()).status).toBe('draft');
    }, HOOK_TIMEOUT);

    it('matches a named item-only row without writing or retiring any price', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const matchedId = await seedProduct(fixture, typeId, 'ITEM-ONLY-MATCH', 'Existing item only', 1400);
      const before = await pricesOf(fixture, matchedId).select('currency_code', 'rate', 'effective_date', 'is_retired');
      const { migrationJobId, priceBookId } = await stageImport(
        fixture, 'Type,SKU,Name,Price\nproduct,ITEM-ONLY-MATCH,Existing item only,\n', { name: 'Match only', date: FUTURE_DATE, serviceTypeId: typeId },
      );
      const preview = await preflight(fixture, migrationJobId);
      expect(preview.state).toBe('ready');
      expect((await planOf(fixture, migrationJobId)).rows).toMatchObject([
        { outcome: 'unchanged', itemAction: 'match', matchedItemId: matchedId, message: 'Existing item matched; no price will be written.' },
      ]);
      await apply(fixture, migrationJobId);
      const after = await pricesOf(fixture, matchedId).select('currency_code', 'rate', 'effective_date', 'is_retired');
      expect(after).toEqual(before);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report).toMatchObject([{ itemAction: 'match', message: 'Item matched; no price written.' }]);

      // A file that publishes zero rates never schedules its book or reserves its date.
      const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
      expect(job.price_book_published_at).toBeNull();
      expect(job.error).toMatch(/contained no prices\. No price revision was published/);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priceBookId }).first()).status).toBe('draft');
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        const { getPriceBookImportReport } = await import('../../lib/migrations/priceBookImportActions');
        expect(await getPriceBookImportReport(migrationJobId)).toMatchObject({
          revisionPublished: false,
          publicationMessage: expect.stringMatching(/contained no prices/),
        });
      } finally {
        sessionUser.value = null;
      }
      const priced = await stageImport(fixture, 'SKU,Name,Price\nITEM-ONLY-MATCH,Existing item only,16.00\n', {
        name: 'Priced after match only', date: FUTURE_DATE, serviceTypeId: typeId,
      });
      await preflight(fixture, priced.migrationJobId);
      await apply(fixture, priced.migrationJobId);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priced.priceBookId }).first()).status)
        .toBe('scheduled');
      expect((await pricesOf(fixture, matchedId).where({ price_book_id: priced.priceBookId })).map((row: any) => Number(row.rate))).toEqual([1600]);
    }, HOOK_TIMEOUT);

    it('withdrawal before effect keeps a future priced creation unavailable and removes its revision price', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId, priceBookId } = await stageImport(
        fixture, 'SKU,Name,Price\nWITHDRAW-NEW,Withdrawn future item,15.00\n', { serviceTypeId: typeId },
      );
      await preflight(fixture, migrationJobId);
      await apply(fixture, migrationJobId);
      const created = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'WITHDRAW-NEW' }).first();
      expect(created).toMatchObject({ is_active: false, available_from_price_book_id: priceBookId });
      const withdrawn = await db.transaction((trx) => withdrawScheduledPriceBook(trx, fixture.tenantId, priceBookId, fixture.ownerUserId));
      expect(withdrawn.removedPrices).toBe(1);
      const after = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: created.service_id }).first();
      expect(after).toMatchObject({ is_active: false, available_from: null, available_from_price_book_id: null });
      expect(await pricesOf(fixture, created.service_id)).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('creates and immediately activates blank-price products and services alongside a valid future price update', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const existingProductId = await seedProduct(fixture, typeId, 'MIXED-PRICE-1', 'Mixed priced item', 1000);
      const { migrationJobId, priceBookId } = await stageImport(fixture,
        'Type,SKU,Name,Price,Currency\nproduct,MIXED-PRICE-1,Renamed,15.00,CAD\nproduct,BLANK-P,Blank product,,CAD\nservice,,Blank service,,CAD\n',
        { serviceTypeId: typeId, date: FUTURE_DATE });
      const preview = await preflight(fixture, migrationJobId);
      expect(preview.state).toBe('ready');
      expect((await planOf(fixture, migrationJobId)).rows).toMatchObject([
        { outcome: 'update', matchedItemId: existingProductId, newRateMinor: 1500, currency: 'CAD' },
        { outcome: 'create', code: null, itemAction: 'create', itemName: 'Blank product', currency: null, newRateMinor: null },
        { outcome: 'create', code: null, itemAction: 'create', itemName: 'Blank service', currency: null, newRateMinor: null },
      ]);

      await apply(fixture, migrationJobId);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: priceBookId }).first()).status).toBe('scheduled');
      const blankProduct = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'BLANK-P' }).first();
      const blankService = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Blank service' }).first();
      // Blank-price items are activated immediately per CSV is_active even on a future-dated book.
      expect(blankProduct).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(blankService).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(await pricesOf(fixture, blankProduct.service_id)).toHaveLength(0);
      expect(await pricesOf(fixture, blankService.service_id)).toHaveLength(0);
      expect((await pricesOf(fixture, existingProductId).where({ currency_code: 'CAD' })).some((row: any) => Number(row.rate) === 1500)).toBe(true);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(migrationJobId);
      expect(report).toMatchObject([
        { itemName: 'Mixed priced item', result: 'updated', currency: 'CAD', newRateMinor: 1500, published: true },
        { itemName: 'Blank product', result: 'unchanged', itemAction: 'create', currency: null, newRateMinor: null, published: false, message: 'Item created; no price written.' },
        { itemName: 'Blank service', result: 'unchanged', itemAction: 'create', currency: null, newRateMinor: null, published: false, message: 'Item created; no price written.' },
      ]);
    }, HOOK_TIMEOUT);

    it('publishes EUR-only new items with EUR catalog defaults when the CAD job currency is absent', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const carriedForwardId = await seedProduct(fixture, typeId, 'CARRIED-CAD', 'Carried forward CAD', 1600);
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: carriedForwardId }).update({ created_at: '2020-01-01T12:00:00.000Z' });
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: carriedForwardId }).update({ effective_date: '2020-01-01' });
      const legacyId = (await db.transaction((trx) => createProductCore(trx, fixture.tenantId, {
        service_name: 'Genuine legacy CAD', custom_service_type_id: typeId, sku: 'LEGACY-CAD',
        cost_currency: 'CAD', default_rate: 700, prices: [],
      }))).serviceId;
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: legacyId }).update({ created_at: '2020-01-01T12:00:00.000Z' });
      const today = new Date().toISOString().slice(0, 10);
      const { migrationJobId, priceBookId } = await stageImport(
        fixture,
        'Type,SKU,Name,Price,Currency\nproduct,EUR-ONLY-P,EUR Only Product,12.50,EUR\nservice,,EUR Only Service,8.00,EUR\n',
        { name: 'EUR-only new items', date: today, serviceTypeId: typeId, jobCurrency: 'CAD' },
      );

      const preview = await preflight(fixture, migrationJobId);
      expect(preview.state).toBe('ready');
      expect((await planOf(fixture, migrationJobId)).counts.create).toBe(2);
      const applied = await apply(fixture, migrationJobId);
      expect(applied.failed).toBe(0);

      const product = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'EUR-ONLY-P' }).first();
      const service = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'EUR Only Service' }).first();
      expect(product.item_kind).toBe('product');
      expect(service.item_kind).toBe('service');
      expect(product.is_active).toBe(true);
      expect(service.is_active).toBe(true);
      for (const [item, rate] of [[product, 1250], [service, 800]] as const) {
        const price = await tenantTable(fixture.tenantId, 'service_prices')
          .where({ service_id: item.service_id, currency_code: 'EUR', effective_date: today, price_book_id: priceBookId })
          .first();
        expect(Number(price?.rate)).toBe(rate);
        expect(Number(price?.display_order)).toBe(0);
        expect(Number(item.default_rate)).toBe(rate);
      }

      // The saved price-book snapshot follows billing's as-of currency rule:
      // an effective foreign primary row owns display order zero, so its
      // untagged `default_rate` mirror cannot invent a CAD amount. Keep both a
      // genuine legacy CAD amount and a previously published CAD rate visible.
      const snapshot = await loadCatalogAsOf(db, fixture.tenantId, today, priceBookId);
      for (const item of [product, service]) {
        expect(snapshot.filter((row) => row.serviceId === item.service_id).map((row) => [row.currency, row.rateMinor]))
          .toEqual([['EUR', item.item_kind === 'product' ? 1250 : 800]]);
      }
      expect(snapshot.find((row) => row.serviceId === legacyId)).toMatchObject({
        currency: 'CAD', rateMinor: 700, provenance: 'legacy default',
      });
      expect(snapshot.find((row) => row.serviceId === carriedForwardId)).toMatchObject({
        currency: 'CAD', rateMinor: 1600, provenance: 'carried forward',
      });

      const yesterdayDate = new Date(`${today}T00:00:00.000Z`);
      yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
      const yesterday = yesterdayDate.toISOString().slice(0, 10);
      const priorSnapshot = await loadCatalogAsOf(db, fixture.tenantId, yesterday, null);
      for (const item of [product, service]) {
        expect(priorSnapshot.some((row) => row.serviceId === item.service_id)).toBe(false);
      }
      expect(priorSnapshot.find((row) => row.serviceId === legacyId)).toMatchObject({
        currency: 'CAD', rateMinor: 700, provenance: 'legacy default',
      });
      expect(priorSnapshot.find((row) => row.serviceId === carriedForwardId)).toMatchObject({
        currency: 'CAD', rateMinor: 1600, provenance: 'carried forward',
      });

      // Exercise the rows written by the real AMP publication through the same
      // resolver used by preview and invoice billing. The untagged mirror must
      // not make an EUR-only item billable in the tenant's CAD currency.
      const billingFixture = { ...fixture, db };
      for (const item of [product, service]) {
        const ratesByCurrency = new Map<string, { rateCents: number | null; source: string | null }>();
        for (const currency of ['CAD', 'EUR']) {
          const assignment = await createFixedPlanAssignment(billingFixture as never, item.service_id, {
            planName: `${item.service_name ?? item.sku} ${currency} inherited contract`,
          });
          await tenantTable(fixture.tenantId, 'contracts')
            .where({ contract_id: assignment.contractId }).update({ currency_code: currency });
          await setLineProvenance(billingFixture as never, assignment.contractLineId, 'inherited');
          await tenantTable(fixture.tenantId, 'contract_line_service_fixed_config')
            .whereIn('config_id', tenantTable(fixture.tenantId, 'contract_line_service_configuration')
              .select('config_id').where({ contract_line_id: assignment.contractLineId }))
            .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });

          const bundle = (await loadFixedLineRateInputs(db, fixture.tenantId, [assignment.contractLineId]))
            .get(assignment.contractLineId);
          if (!bundle) throw new Error('Expected a loaded inherited contract line');
          const result = resolveFixedLineRate(toResolverInput(bundle, { start: today, end: today }));
          const member = result.perService.values().next().value;
          ratesByCurrency.set(currency, {
            rateCents: member?.rateCents ?? null,
            source: member?.source ?? null,
          });
        }

        const expectedRate = item.item_kind === 'product' ? 1250 : 800;
        expect(ratesByCurrency.get('EUR')).toEqual({ rateCents: expectedRate, source: 'catalog' });
        expect(ratesByCurrency.get('CAD')).toEqual({ rateCents: null, source: null });
      }
    }, HOOK_TIMEOUT);

    it(
      'preflights and publishes a price-book job through the Temporal worker',
      async () => {
        const fixture = await createFixture();
        const typeId = await tenantWith(fixture, 'CAD');
        const today = new Date().toISOString().slice(0, 10);
        const imported = await stageImport(
          fixture,
          'Type,SKU,Name,Price,Currency\nproduct,PACKAGED-WORKER-1,Packaged worker product,21.25,CAD\n',
          { name: 'Packaged worker publication', date: today, serviceTypeId: typeId },
        );

        const preview = await preflight(fixture, imported.migrationJobId);
        expect(preview.state).toBe('ready');
        const job = await tenantTable(fixture.tenantId, 'migration_jobs')
          .where({ migration_job_id: imported.migrationJobId }).first('configuration');
        const configuration = typeof job.configuration === 'string' ? JSON.parse(job.configuration) : job.configuration;
        const planner = process.env.AMP_PACKAGED_TEMPORAL_WORKER === '1'
          ? await import(pathToFileURL(path.resolve(__dirname, '../../../node_modules/.cache/pricebooks/catalogPricePlan.packaged.mjs')).href)
          : await import('../../lib/migrations/catalogPricePlan');
        const packagedPlan = await planner.planCatalogPrices(db, fixture.tenantId, imported.migrationJobId, configuration);
        expect(packagedPlan.plan.rows).toMatchObject([
          { outcome: 'create', newRateMinor: 2125, currency: 'CAD' },
        ]);
        expect((await planOf(fixture, imported.migrationJobId)).rows).toMatchObject([
          { outcome: 'create', newRateMinor: 2125, currency: 'CAD' },
        ]);

        sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
        permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update', 'service:create']);
        const actions = await import('../../lib/migrations/migrationActions');
        const dispatch = vi.spyOn(actions, 'executeMigrationJob').mockImplementation(async jobId => ({ jobId }));
        try {
          const { previewPriceBookImport, applyPriceBookImport } = await import('../../lib/migrations/priceBookImportActions');
          const reviewed = await previewPriceBookImport(imported.migrationJobId);
          if ('error' in reviewed) throw new Error(reviewed.error);
          expect(reviewed.createsItems).toBe(true);
          expect(await applyPriceBookImport(imported.migrationJobId, reviewed.previewFingerprint)).toEqual({ jobId: imported.migrationJobId });
        } finally {
          dispatch.mockRestore();
          sessionUser.value = null;
        }
        await tenantTable(fixture.tenantId, 'migration_jobs')
          .where({ migration_job_id: imported.migrationJobId }).update({ state: 'queued' });
        await applyMigrationThroughIsolatedTemporalAndEventBus(fixture, imported.migrationJobId);

        const item = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'PACKAGED-WORKER-1' }).first();
        expect(item).toBeDefined();
        expect(item.is_active).toBe(true);
        expect(Number(item.default_rate)).toBe(2125);
        expect(await tenantTable(fixture.tenantId, 'service_prices').where({
          service_id: item.service_id, currency_code: 'CAD', rate: 2125,
          effective_date: today, price_book_id: imported.priceBookId,
        })).toHaveLength(1);
        expect((await tenantTable(fixture.tenantId, 'catalog_price_books')
          .where({ price_book_id: imported.priceBookId }).first()).status).toBe('scheduled');
        expect((await tenantTable(fixture.tenantId, 'migration_jobs')
          .where({ migration_job_id: imported.migrationJobId }).first()).state).toBe('completed');
      },
      HOOK_TIMEOUT,
    );

    it(
      'stores an actionable stale-review error in the saved price-book report after worker dispatch',
      async () => {
        const fixture = await createFixture();
        const typeId = await tenantWith(fixture, 'CAD');
        const productId = await seedProduct(fixture, typeId, 'PACKAGED-STALE', 'Packaged stale review product', 1000);
        const imported = await stageImport(fixture,
          'Type,SKU,Name,Price,Currency\nproduct,PACKAGED-STALE,Packaged stale review product,15.00,CAD\n',
          { name: 'Packaged stale review', date: FUTURE_DATE, serviceTypeId: typeId });
        expect((await preflight(fixture, imported.migrationJobId)).state).toBe('ready');

        sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
        permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
        const actions = await import('../../lib/migrations/migrationActions');
        const dispatch = vi.spyOn(actions, 'executeMigrationJob').mockImplementation(async jobId => ({ jobId }));
        try {
          const { previewPriceBookImport, applyPriceBookImport } = await import('../../lib/migrations/priceBookImportActions');
          const reviewed = await previewPriceBookImport(imported.migrationJobId);
          if ('error' in reviewed) throw new Error(reviewed.error);
          expect(await applyPriceBookImport(imported.migrationJobId, reviewed.previewFingerprint)).toEqual({ jobId: imported.migrationJobId });
        } finally {
          dispatch.mockRestore();
          sessionUser.value = null;
        }

        // The source rate changes after the reviewed job is queued but before
        // the packaged worker rechecks the authoritative snapshot.
        await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId, currency_code: 'CAD' }).update({ rate: 1100 });
        await tenantTable(fixture.tenantId, 'migration_jobs')
          .where({ migration_job_id: imported.migrationJobId }).update({ state: 'queued' });
        await applyMigrationThroughIsolatedTemporalAndEventBus(fixture, imported.migrationJobId, /changed after this price book was reviewed/i);

        sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
        try {
          const { getPriceBookImportReport, getPriceBookImportReportCsv } = await import('../../lib/migrations/priceBookImportActions');
          const report = await getPriceBookImportReport(imported.migrationJobId);
          expect(report).toMatchObject({ jobState: 'failed', revisionPublished: false });
          expect(report.publicationMessage).toMatch(/catalog rate changed after this price book was reviewed.*Re-preview before publishing/i);
          const csv = await getPriceBookImportReportCsv(imported.migrationJobId);
          expect(csv).toContain(',unpublished,');
        } finally {
          sessionUser.value = null;
        }
        expect(await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId, price_book_id: imported.priceBookId })).toHaveLength(0);
      },
      HOOK_TIMEOUT,
    );

    it('publishes an explicitly inactive new catalog item with its reviewed price', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId, priceBookId } = await stageImport(
        fixture,
        'Type,SKU,Name,Price,Is Active\nproduct,INACTIVE-P,Inactive Switch,19.00,false\n',
        { serviceTypeId: typeId },
      );
      await preflight(fixture, migrationJobId);
      await apply(fixture, migrationJobId);
      const product = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'INACTIVE-P' }).first();
      expect(product.is_active).toBe(false);
      expect(await pricesOf(fixture, product.service_id)).toMatchObject([
        expect.objectContaining({ currency_code: 'CAD', rate: 1900, price_book_id: priceBookId }),
      ]);
    }, HOOK_TIMEOUT);

    it('rejects cancellation after publication has committed even while the runner still says applying', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId } = await stageImport(fixture,
        'SKU,Name,Price\nCANCEL-AFTER-PUBLISH,Cancel marker,12.00\n', { serviceTypeId: typeId });
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
        .update({ state: 'applying', price_book_published_at: db.fn.now() });
      const { cancelMigrationJob } = await import('../../lib/migrations/migrationActions');
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      try {
        await expect(cancelMigrationJob(migrationJobId)).rejects.toThrow(/already committed/i);
      } finally {
        sessionUser.value = null;
      }
      expect((await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first())?.cancel_requested_at).toBeNull();
    }, HOOK_TIMEOUT);

    it('T7: Price USD + Price CAD columns make two prices, a blank currency takes a non-USD tenant default, and no currency at all blocks the job', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const seeded = await seedProduct(fixture, typeId, 'MC-1', 'Multi Currency', 1000);
      const { migrationJobId } = await stageImport(fixture, 'SKU,Name,Price USD,Price CAD\nMC-1,Multi Currency,8.00,11.00\n', { serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      const plan = await planOf(fixture, migrationJobId);
      expect(plan.rows.map((r) => [r.currency, r.outcome]).sort()).toEqual([['CAD', 'update'], ['USD', 'create']]);
      await apply(fixture, migrationJobId);
      expect((await pricesOf(fixture, seeded)).map((r: any) => [r.currency_code, Number(r.rate)]).sort()).toEqual([['CAD', 1000], ['CAD', 1100], ['USD', 800]]);

      // Blank currency cell: the tenant default (CAD), never USD.
      const blank = await stageImport(fixture, 'SKU,Name,Price,Currency\nMC-1,Multi Currency,12.00,\n', { serviceTypeId: typeId, date: addDays(FUTURE_DATE, 30) });
      await preflight(fixture, blank.migrationJobId);
      expect((await planOf(fixture, blank.migrationJobId)).rows[0]).toMatchObject({ currency: 'CAD', newRateMinor: 1200, outcome: 'update' });

      // JPY job currency: parsed with 0 decimals.
      const jpy = await stageImport(fixture, 'SKU,Name,Price\nMC-1,Multi Currency,1500\n', { serviceTypeId: typeId, jobCurrency: 'JPY', date: addDays(FUTURE_DATE, 60) });
      await preflight(fixture, jpy.migrationJobId);
      expect((await planOf(fixture, jpy.migrationJobId)).rows[0]).toMatchObject({ currency: 'JPY', newRateMinor: 1500 });

      // No tenant default, no currency column, no job currency: the job is blocked.
      const bare = await createFixture();
      const bareType = await tenantWith(bare, null);
      const none = await stageImport(bare, 'Name,Price,Type\nNew Thing,5.00,service\n', { serviceTypeId: bareType });
      const blocked = await preflight(bare, none.migrationJobId);
      expect(blocked.state).toBe('blocked');
      expect(blocked.issues.map((i) => i.code)).toContain('CONFIG_TENANT_CURRENCY_MISSING');
    }, HOOK_TIMEOUT);

    it('T8: uploading the same file again writes nothing and every row reports unchanged (already applied)', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      await seedProduct(fixture, typeId, 'RE-1', 'Re-upload', 1000);
      const csv = 'SKU,Name,Price\nRE-1,Re-upload,20.00\n,Brand New Service,30.00\n';
      const options = { serviceTypeId: typeId, name: 'Same book' };
      const first = await stageImport(fixture, csv, options);
      await preflight(fixture, first.migrationJobId);
      await apply(fixture, first.migrationJobId);
      const pricesAfterFirst = await countPrices(fixture);
      const servicesAfterFirst = (await tenantTable(fixture.tenantId, 'service_catalog')).length;

      const second = await stageImport(fixture, csv, options);
      expect(second.priceBookId).toBe(first.priceBookId); // the same book is reused
      const result = await preflight(fixture, second.migrationJobId);
      expect(result.state).toBe('ready');
      const applied = await apply(fixture, second.migrationJobId);
      expect(applied).toMatchObject({ created: 0, failed: 0 });
      expect(await countPrices(fixture)).toBe(pricesAfterFirst);
      expect((await tenantTable(fixture.tenantId, 'service_catalog')).length).toBe(servicesAfterFirst);
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(second.migrationJobId);
      expect(report.map((r) => r.result)).toEqual(['unchanged (already applied)', 'unchanged (already applied)']);
    }, HOOK_TIMEOUT);

    it('retry identity is scoped to the book and confirmed column mapping, including after withdrawal', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const productId = await seedProduct(fixture, typeId, 'IDENTITY-1', 'Identity item', 1000);
      const csv = 'SKU,Name,Price\nIDENTITY-1,Identity item,20.00\n';
      const first = await stageImport(fixture, csv, { serviceTypeId: typeId, name: 'Identity book A', date: FUTURE_DATE });
      await preflight(fixture, first.migrationJobId);
      await apply(fixture, first.migrationJobId);

      const secondDate = addDays(FUTURE_DATE, 30);
      const second = await stageImport(fixture, csv, { serviceTypeId: typeId, name: 'Identity book B', date: secondDate });
      expect(second.priceBookId).not.toBe(first.priceBookId);
      await preflight(fixture, second.migrationJobId);
      expect((await planOf(fixture, second.migrationJobId)).rows[0]).toMatchObject({ outcome: 'unchanged', alreadyApplied: false });
      await apply(fixture, second.migrationJobId);
      expect((await pricesOf(fixture, productId)).map((row: any) => [Number(row.rate), row.price_book_id])).toEqual([
        [1000, null], [2000, first.priceBookId], [2000, second.priceBookId],
      ]);

      // The exact same source bytes with a corrected mapping must get a fresh
      // identity. Here the selected mapping routes the SKU cell to Item ref,
      // which is invalid, so the row is blocked instead of inherited as a skip.
      const corrected = await stageImport(fixture, csv, {
        serviceTypeId: typeId,
        name: 'Identity book A',
        date: FUTURE_DATE,
        mapping: { SKU: 'item_ref', Name: 'name', Price: 'price' },
      });
      expect(corrected.priceBookId).toBe(first.priceBookId);
      await preflight(fixture, corrected.migrationJobId);
      expect((await planOf(fixture, corrected.migrationJobId)).rows[0]).toMatchObject({ outcome: 'unmatched', alreadyApplied: false });

      // Withdraw and replace the same dated book: a new book identity makes the
      // byte-identical retry eligible to write the rows again.
      await db.transaction((trx) => withdrawScheduledPriceBook(trx, fixture.tenantId, first.priceBookId, fixture.ownerUserId));
      const replacement = await stageImport(fixture, csv, { serviceTypeId: typeId, name: 'Identity book A', date: FUTURE_DATE });
      expect(replacement.priceBookId).not.toBe(first.priceBookId);
      await preflight(fixture, replacement.migrationJobId);
      expect((await planOf(fixture, replacement.migrationJobId)).rows[0]).toMatchObject({ outcome: 'update', alreadyApplied: false });
      await apply(fixture, replacement.migrationJobId);
      expect((await pricesOf(fixture, productId)).some((row: any) => row.price_book_id === replacement.priceBookId && Number(row.rate) === 2000)).toBe(true);
    }, HOOK_TIMEOUT);

    it('racing same-date drafts expose only the winner prices after publication', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const productId = await seedProduct(fixture, typeId, 'RACE-ONE', 'Shared race item', 1000);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId }).update({ effective_date: '2020-01-01' });
      const today = new Date().toISOString().slice(0, 10);
      const a = await stageImport(fixture, 'SKU,Name,Price\nRACE-ONE,Shared race item,15.00\n', { name: 'Race book A', date: today, serviceTypeId: typeId });
      const b = await stageImport(fixture, 'SKU,Name,Price\nRACE-ONE,Shared race item,25.00\n', { name: 'Race book B', date: today, serviceTypeId: typeId });
      await Promise.all([preflight(fixture, a.migrationJobId), preflight(fixture, b.migrationJobId)]);

      const outcomes = await Promise.allSettled([apply(fixture, a.migrationJobId), apply(fixture, b.migrationJobId)]);
      const successful = outcomes.filter((result) => result.status === 'fulfilled' && result.value.failed === 0);
      expect(successful).toHaveLength(1);
      const books = await tenantTable(fixture.tenantId, 'catalog_price_books')
        .whereIn('price_book_id', [a.priceBookId, b.priceBookId]);
      const winner = books.find((book: any) => book.status === 'scheduled');
      const loser = books.find((book: any) => book.status === 'draft');
      expect(winner).toBeDefined();
      expect(loser).toBeDefined();

      const rates = await loadCatalogAsOf(db, fixture.tenantId, today, null);
      const resolved = rates.find((row) => row.serviceId === productId);
      expect(resolved?.rateMinor).toBe(winner.price_book_id === a.priceBookId ? 1500 : 2500);
      expect(resolved?.priceBookId).toBe(winner.price_book_id);
      expect(await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId, effective_date: today })).toHaveLength(1);
    }, HOOK_TIMEOUT);

    it('concurrent jobs that share one draft publish their staged rows together without overwriting each other', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const firstId = await seedProduct(fixture, typeId, 'SHARED-1', 'Shared one', 1000);
      const secondId = await seedProduct(fixture, typeId, 'SHARED-2', 'Shared two', 2000);
      const bookOptions = { name: 'Shared draft', date: FUTURE_DATE, serviceTypeId: typeId };
      const first = await stageImport(fixture, 'SKU,Name,Price\nSHARED-1,Shared one,15.00\n', bookOptions);
      const second = await stageImport(fixture, 'SKU,Name,Price\nSHARED-2,Shared two,25.00\n', bookOptions);
      expect(second.priceBookId).toBe(first.priceBookId);
      await Promise.all([preflight(fixture, first.migrationJobId), preflight(fixture, second.migrationJobId)]);
      const results = await Promise.all([apply(fixture, first.migrationJobId), apply(fixture, second.migrationJobId)]);
      expect(results.map((result) => result.failed)).toEqual([0, 0]);
      expect((await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: first.priceBookId }).first()).status).toBe('scheduled');
      const published = await loadCatalogAsOf(db, fixture.tenantId, FUTURE_DATE, first.priceBookId);
      expect(published.find((row) => row.serviceId === firstId)?.rateMinor).toBe(1500);
      expect(published.find((row) => row.serviceId === secondId)?.rateMinor).toBe(2500);
      expect(await tenantTable(fixture.tenantId, 'service_prices').where({ price_book_id: first.priceBookId, effective_date: FUTURE_DATE })).toHaveLength(2);
    }, HOOK_TIMEOUT);

    it('a different file for the same date revises a not-yet-effective price book row, and refuses one that is already in effect', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const productId = await seedProduct(fixture, typeId, 'REV-1', 'Revisable', 1000);
      const options = { serviceTypeId: typeId, name: 'Revisions' };
      const first = await stageImport(fixture, 'SKU,Name,Price\nREV-1,Revisable,20.00\n', options);
      await preflight(fixture, first.migrationJobId);
      await apply(fixture, first.migrationJobId);
      const second = await stageImport(fixture, 'SKU,Name,Price\nREV-1,Revisable,22.00\n', options);
      await preflight(fixture, second.migrationJobId);
      expect((await planOf(fixture, second.migrationJobId)).rows[0]).toMatchObject({ outcome: 'update', currentRateMinor: 2000 });
      await apply(fixture, second.migrationJobId);
      expect((await pricesOf(fixture, productId)).map((r: any) => Number(r.rate))).toEqual([1000, 2200]);
    }, HOOK_TIMEOUT);

    it('T15: the server actions need billing:read to preview and service:update to apply, and refuse before touching the job', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId } = await stageImport(fixture, 'SKU,Name,Price\nNEW-ACT,Action Item,5.00\n', { serviceTypeId: typeId });
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      const { previewPriceBookImport, applyPriceBookImport } = await import('../../lib/migrations/priceBookImportActions');

      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update', 'service:create']);
      await preflight(fixture, migrationJobId);
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:read', 'billing:read']);
      const { getMigrationOutcomeSummary } = await import('../../lib/migrations/migrationActions');
      await expect(getMigrationOutcomeSummary(migrationJobId)).rejects.toThrow(/import_export:manage/);
      permissionGrants.allowed = new Set(['import_export:manage']);
      expect(await previewPriceBookImport(migrationJobId)).toEqual({ error: expect.stringMatching(/billing:read/) });
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read']);
      expect(await applyPriceBookImport(migrationJobId)).toEqual({ error: expect.stringMatching(/service:update/) });
      // A job that creates items also needs service:create.
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      expect(await applyPriceBookImport(migrationJobId)).toEqual({ error: expect.stringMatching(/service:create/) });
      const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
      expect(job.state).not.toBe('queued');
      sessionUser.value = null;
    }, HOOK_TIMEOUT);

    it('public preview and Apply require creation setup and service:create for a mixed valid update plus blank-price new product', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const existingId = await seedProduct(fixture, typeId, 'MIXED-PUBLIC-UPDATE', 'Mixed public update', 1000);
      const imported = await stageImport(fixture,
        'Type,SKU,Name,Price,Currency\nproduct,MIXED-PUBLIC-UPDATE,Mixed public update,15.00,CAD\nproduct,MIXED-PUBLIC-BLANK,New blank product,,CAD\n',
        { name: 'Mixed public update and blank create', date: FUTURE_DATE });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      const actions = await import('../../lib/migrations/migrationActions');
      const dispatch = vi.spyOn(actions, 'executeMigrationJob').mockImplementation(async (jobId) => ({ jobId }));
      try {
        const { previewPriceBookImport, applyPriceBookImport, updatePriceBookJobConfiguration } = await import('../../lib/migrations/priceBookImportActions');
        let preview = await previewPriceBookImport(imported.migrationJobId);
        if ('error' in preview) throw new Error(preview.error);
        expect(preview.state).toBe('blocked');
        expect(preview.issues.map((issue) => issue.code)).toContain('CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED');
        expect(preview.rows.map((row) => [row.outcome, row.currency])).toEqual([['update', 'CAD'], ['create', null]]);
        expect(preview.createsItems).toBe(true);

        expect(await updatePriceBookJobConfiguration(imported.migrationJobId, { products: { serviceTypeId: typeId } }))
          .toEqual({ success: true });
        preview = await previewPriceBookImport(imported.migrationJobId);
        if ('error' in preview) throw new Error(preview.error);
        expect(preview.state).toBe('ready');
        expect(preview.createsItems).toBe(true);

        expect(await applyPriceBookImport(imported.migrationJobId, preview.previewFingerprint))
          .toEqual({ error: expect.stringMatching(/service:create/) });
        expect(dispatch).not.toHaveBeenCalled();

        permissionGrants.allowed.add('service:create');
        expect(await applyPriceBookImport(imported.migrationJobId, preview.previewFingerprint))
          .toEqual({ jobId: imported.migrationJobId });
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        dispatch.mockRestore();
        sessionUser.value = null;
      }

      const result = await apply(fixture, imported.migrationJobId);
      expect(result).toMatchObject({ cancelled: false, failed: 0 });
      const created = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'MIXED-PUBLIC-BLANK' }).first();
      expect(created).toMatchObject({ is_active: true, available_from: null, available_from_price_book_id: null });
      expect(await pricesOf(fixture, created.service_id)).toHaveLength(0);
      expect((await pricesOf(fixture, existingId).where({ currency_code: 'CAD', price_book_id: imported.priceBookId }))
        .map((row: any) => Number(row.rate))).toContain(1500);
    }, HOOK_TIMEOUT);

    it('public preview and Apply allow a valid update beside a genuinely blocked invalid-price create row without creation setup or service:create', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const existingId = await seedProduct(fixture, typeId, 'MIXED-INVALID-UPDATE', 'Mixed invalid update', 1000);
      const imported = await stageImport(fixture,
        'Type,SKU,Name,Price,Currency\nproduct,MIXED-INVALID-UPDATE,Mixed invalid update,15.00,CAD\nproduct,MIXED-INVALID-NEW,Invalid price product,-5.00,CAD\n',
        { name: 'Mixed public update and invalid price', date: FUTURE_DATE });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      const actions = await import('../../lib/migrations/migrationActions');
      const dispatch = vi.spyOn(actions, 'executeMigrationJob').mockImplementation(async (jobId) => ({ jobId }));
      try {
        const { previewPriceBookImport, applyPriceBookImport } = await import('../../lib/migrations/priceBookImportActions');
        const preview = await previewPriceBookImport(imported.migrationJobId);
        if ('error' in preview) throw new Error(preview.error);
        expect(preview.state).toBe('ready');
        expect(preview.issues.map((issue) => issue.code)).not.toContain('CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED');
        expect(preview.rows.map((row) => [row.outcome, row.code])).toEqual([['update', null], ['invalid', 'CATALOG_PRICE_INVALID']]);
        expect(preview.createsItems).toBe(false);

        expect(await applyPriceBookImport(imported.migrationJobId, preview.previewFingerprint))
          .toEqual({ jobId: imported.migrationJobId });
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        dispatch.mockRestore();
        sessionUser.value = null;
      }

      const result = await apply(fixture, imported.migrationJobId);
      expect(result).toMatchObject({ cancelled: false, failed: 0 });
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'MIXED-INVALID-NEW' })).toHaveLength(0);
      expect((await pricesOf(fixture, existingId).where({ currency_code: 'CAD', price_book_id: imported.priceBookId }))
        .map((row: any) => Number(row.rate))).toContain(1500);
    }, HOOK_TIMEOUT);

    it('still requires product setup and create permission for a genuinely new priced product', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const imported = await stageImport(fixture,
        'Type,SKU,Name,Price,Currency\nproduct,NEW-PUBLIC-PRICED,New public priced product,12.50,CAD\n',
        { name: 'New priced product requirements', date: FUTURE_DATE });

      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      const { previewPriceBookImport, applyPriceBookImport, updatePriceBookJobConfiguration } = await import('../../lib/migrations/priceBookImportActions');
      let preview = await previewPriceBookImport(imported.migrationJobId);
      if ('error' in preview) throw new Error(preview.error);
      expect(preview.state).toBe('blocked');
      expect(preview.issues.map((issue) => issue.code)).toContain('CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED');
      expect(preview.createsItems).toBe(true);

      expect(await updatePriceBookJobConfiguration(imported.migrationJobId, { products: { serviceTypeId: typeId } }))
        .toEqual({ success: true });
      preview = await previewPriceBookImport(imported.migrationJobId);
      if ('error' in preview) throw new Error(preview.error);
      expect(preview.state).toBe('ready');
      expect(preview.createsItems).toBe(true);

      const actions = await import('../../lib/migrations/migrationActions');
      const dispatch = vi.spyOn(actions, 'executeMigrationJob').mockImplementation(async (jobId) => ({ jobId }));
      try {
        expect(await applyPriceBookImport(imported.migrationJobId, preview.previewFingerprint))
          .toEqual({ error: expect.stringMatching(/service:create/) });
        expect(dispatch).not.toHaveBeenCalled();

        permissionGrants.allowed.add('service:create');
        expect(await applyPriceBookImport(imported.migrationJobId, preview.previewFingerprint))
          .toEqual({ jobId: imported.migrationJobId });
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        dispatch.mockRestore();
        sessionUser.value = null;
      }

      const result = await apply(fixture, imported.migrationJobId);
      expect(result).toMatchObject({ cancelled: false, failed: 0 });
      const created = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'NEW-PUBLIC-PRICED' }).first();
      expect(created).toBeDefined();
      expect((await pricesOf(fixture, created.service_id).where({ price_book_id: imported.priceBookId }))
        .map((row: any) => Number(row.rate))).toContain(1250);
    }, HOOK_TIMEOUT);

    it('requires a fresh reviewed impact when contract quantities or prior catalog rates change', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const billingFixture = { ...fixture, db };
      const productId = await createTestService(billingFixture as never, { service_name: 'Stale impact item', billing_method: 'fixed', default_rate: 1000, currency_code: 'CAD' });
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: productId }).update({ sku: 'STALE-IMPACT' });
      const assignment = await createFixedPlanAssignment(billingFixture as never, productId, { planName: 'Stale impact contract' });
      await tenantTable(fixture.tenantId, 'contracts').where({ contract_id: assignment.contractId }).update({ currency_code: 'CAD' });
      await setLineProvenance(billingFixture as never, assignment.contractLineId, 'inherited');
      await tenantTable(fixture.tenantId, 'contract_line_service_fixed_config')
        .whereIn('config_id', tenantTable(fixture.tenantId, 'contract_line_service_configuration')
          .select('config_id').where({ contract_line_id: assignment.contractLineId }))
        .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });
      await tenantTable(fixture.tenantId, 'recurring_service_periods').insert({
        tenant: fixture.tenantId,
        record_id: uuidv4(),
        schedule_key: `reviewed-impact:${assignment.contractLineId}`,
        period_key: `period:${FUTURE_DATE}:${addDays(FUTURE_DATE, 30)}`,
        revision: 1,
        obligation_id: assignment.contractLineId,
        charge_family: 'fixed',
        cadence_owner: 'contract',
        due_position: 'arrears',
        lifecycle_state: 'generated',
        service_period_start: FUTURE_DATE,
        service_period_end: addDays(FUTURE_DATE, 30),
        invoice_window_start: FUTURE_DATE,
        invoice_window_end: addDays(FUTURE_DATE, 30),
        provenance_kind: 'generated',
        source_rule_version: '1.0.0',
      });

      const { migrationJobId } = await stageImport(fixture, 'Type,SKU,Name,Price\nservice,STALE-IMPACT,Stale impact item,15.00\n', {
        serviceTypeId: typeId, date: FUTURE_DATE,
      });
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      const { previewPriceBookImport, applyPriceBookImport } = await import('../../lib/migrations/priceBookImportActions');

      const reviewed = await previewPriceBookImport(migrationJobId);
      if ('error' in reviewed) throw new Error(reviewed.error);
      expect(reviewed.impact.willChange).toHaveLength(1);
      await tenantTable(fixture.tenantId, 'contract_line_service_configuration')
        .where({ contract_line_id: assignment.contractLineId, service_id: productId }).update({ quantity: 2 });
      const staleContract = await applyPriceBookImport(migrationJobId, reviewed.previewFingerprint);
      expect(staleContract).toEqual({ error: expect.stringMatching(/changed after the preview/i) });
      expect(await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId, effective_date: FUTURE_DATE })).toHaveLength(0);

      const reviewedAgain = await previewPriceBookImport(migrationJobId);
      if ('error' in reviewedAgain) throw new Error(reviewedAgain.error);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId, currency_code: 'CAD' }).update({ rate: 1100 });
      const staleCatalog = await applyPriceBookImport(migrationJobId, reviewedAgain.previewFingerprint);
      expect(staleCatalog).toEqual({ error: expect.stringMatching(/changed after the preview/i) });
      expect(await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId, effective_date: FUTURE_DATE })).toHaveLength(0);
      sessionUser.value = null;
    }, HOOK_TIMEOUT);

    it('persists the canonical Apply impact snapshot through JSONB and the packaged domain finalizer', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const billingFixture = { ...fixture, db };
      const serviceId = await createTestService(billingFixture as never, {
        service_name: 'Snapshot parity service', billing_method: 'fixed', default_rate: 1000, currency_code: 'CAD',
      });
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: serviceId }).update({ sku: 'SNAPSHOT-PARITY' });
      const assignment = await createFixedPlanAssignment(billingFixture as never, serviceId, { planName: 'Snapshot parity contract' });
      await tenantTable(fixture.tenantId, 'contracts').where({ contract_id: assignment.contractId }).update({ currency_code: 'CAD' });
      await setLineProvenance(billingFixture as never, assignment.contractLineId, 'inherited');
      await tenantTable(fixture.tenantId, 'contract_line_service_fixed_config')
        .whereIn('config_id', tenantTable(fixture.tenantId, 'contract_line_service_configuration')
          .select('config_id').where({ contract_line_id: assignment.contractLineId }))
        .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });
      await tenantTable(fixture.tenantId, 'recurring_service_periods').insert({
        tenant: fixture.tenantId, record_id: uuidv4(), schedule_key: `snapshot:${assignment.contractLineId}`,
        period_key: `period:${FUTURE_DATE}:${addDays(FUTURE_DATE, 30)}`, revision: 1,
        obligation_id: assignment.contractLineId, charge_family: 'fixed', cadence_owner: 'contract',
        due_position: 'arrears', lifecycle_state: 'generated', service_period_start: FUTURE_DATE,
        service_period_end: addDays(FUTURE_DATE, 30), invoice_window_start: FUTURE_DATE,
        invoice_window_end: addDays(FUTURE_DATE, 30), provenance_kind: 'generated', source_rule_version: '1.0.0',
      });
      const firstEnd = addDays(FUTURE_DATE, 30);
      const fixedPeriods = tenantTable(fixture.tenantId, 'recurring_service_periods').where({ obligation_id: assignment.contractLineId });
      const invoiced = await fixedPeriods.clone().first();
      const invoiceId = uuidv4();
      await tenantTable(fixture.tenantId, 'invoices').insert({
        tenant: fixture.tenantId, invoice_id: invoiceId, client_id: fixture.clientId,
        invoice_number: 'SNAPSHOT', invoice_date: FUTURE_DATE, due_date: firstEnd,
        subtotal: 1000, total_amount: 1000, tax: 0, status: 'draft', currency_code: 'CAD',
      });
      await fixedPeriods.update({ lifecycle_state: 'billed', invoice_id: invoiceId, invoice_linked_at: db.fn.now() });
      await tenantTable(fixture.tenantId, 'recurring_service_periods').insert({
        ...invoiced, record_id: uuidv4(), period_key: `snapshot:${firstEnd}`,
        service_period_start: firstEnd, service_period_end: addDays(firstEnd, 30),
        invoice_window_start: firstEnd, invoice_window_end: addDays(firstEnd, 30),
      });
      const csv = ['Type,SKU,Name,Price', 'service,SNAPSHOT-PARITY,Snapshot parity service,15.00'];
      for (const method of ['hourly', 'usage'] as const) {
        const name = `Snapshot ${method}`;
        const member = await createTestService(billingFixture as never, {
          service_name: name, billing_method: method, default_rate: 1000, currency_code: 'CAD',
        });
        const line = await createFixedPlanAssignment(billingFixture as never, member, {
          planName: name, startDate: FUTURE_DATE,
        });
        const lineType = method === 'hourly' ? 'Hourly' : 'Usage';
        await tenantTable(fixture.tenantId, 'contracts').where({ contract_id: line.contractId }).update({ currency_code: 'CAD' });
        await tenantTable(fixture.tenantId, 'contract_lines').where({ contract_line_id: line.contractLineId }).update({ contract_line_type: lineType });
        const [config] = await tenantTable(fixture.tenantId, 'contract_line_service_configuration')
          .where({ contract_line_id: line.contractLineId, service_id: member })
          .update({ configuration_type: lineType, custom_rate: null }).returning('config_id');
        if (method === 'hourly') {
          await tenantTable(fixture.tenantId, 'contract_line_service_hourly_configs').insert({
            tenant: fixture.tenantId, config_id: config.config_id, hourly_rate: 1700, minimum_billable_time: 0, round_up_to_nearest: 0,
          });
          await tenantTable(fixture.tenantId, 'user_type_rates').insert({
            tenant: fixture.tenantId, config_id: config.config_id, user_type: 'technician', rate: 1600,
          });
        } else {
          await tenantTable(fixture.tenantId, 'contract_line_service_usage_config').insert({
            tenant: fixture.tenantId, config_id: config.config_id, unit_of_measure: 'unit', enable_tiered_pricing: true, minimum_usage: 0,
          });
          await tenantTable(fixture.tenantId, 'contract_line_service_rate_tiers').insert({
            tenant: fixture.tenantId, config_id: config.config_id, min_quantity: 0, max_quantity: 10, rate: 1400,
          });
        }
        csv.push(`service,,${name},15.00`);
      }
      const { migrationJobId } = await stageImport(fixture,
        csv.join('\n'),
        { serviceTypeId: typeId, date: FUTURE_DATE },
      );
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      await preflight(fixture, migrationJobId);
      const migrationActions = await import('../../lib/migrations/migrationActions');
      const dispatch = vi.spyOn(migrationActions, 'executeMigrationJob').mockImplementation(async (jobId) => ({ jobId }));
      try {
        const { previewPriceBookImport, applyPriceBookImport } = await import('../../lib/migrations/priceBookImportActions');
        const reviewed = await previewPriceBookImport(migrationJobId);
        if ('error' in reviewed) throw new Error(reviewed.error);
        expect(reviewed.impact.willChange).toHaveLength(1);
        expect(reviewed.impact.willChange[0].skippedInvoicedPeriods).toContainEqual({ start: FUTURE_DATE, end: firstEnd });
        const metered = reviewed.impact.custom.flatMap(row => row.rateImpacts ?? []);
        expect(metered).toEqual(expect.arrayContaining([
          expect.objectContaining({ serviceName: 'Snapshot hourly', newRateMinor: 1700, userTypeRates: [{ userType: 'technician', rateMinor: 1600 }] }),
          expect.objectContaining({ serviceName: 'Snapshot usage', tierRates: [{ minQuantity: 0, maxQuantity: 10, rateMinor: 1400 }] }),
        ]));
        const queued = await applyPriceBookImport(migrationJobId, reviewed.previewFingerprint);
        expect(queued).toEqual({ jobId: migrationJobId });
        const persisted = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
        const storedImpact = typeof persisted.reviewed_impact_snapshot === 'string'
          ? JSON.parse(persisted.reviewed_impact_snapshot)
          : persisted.reviewed_impact_snapshot;
        expect(storedImpact.willChange[0]).toHaveProperty('contractLineId', assignment.contractLineId);
        const result = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
        expect(result).toMatchObject({ cancelled: false, failed: 0 });
        expect(await tenantTable(fixture.tenantId, 'catalog_price_books').where({ price_book_id: persisted.price_book_id }).first('status'))
          .toMatchObject({ status: 'scheduled' });
      } finally {
        dispatch.mockRestore();
        sessionUser.value = null;
      }
    }, HOOK_TIMEOUT);

    it('requires a fresh preview if a reviewed item creation becomes a SKU match before Apply', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId } = await stageImport(fixture,
        'Type,SKU,Name,Price\nproduct,CREATE-RACE,Proposed product,42.00\n',
        { serviceTypeId: typeId },
      );
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update', 'service:create']);
      await preflight(fixture, migrationJobId);
      const { previewPriceBookImport, applyPriceBookImport } = await import('../../lib/migrations/priceBookImportActions');
      const reviewed = await previewPriceBookImport(migrationJobId);
      if ('error' in reviewed) throw new Error(reviewed.error);
      expect(reviewed.rows).toMatchObject([{ itemAction: 'create', outcome: 'create', newRateMinor: 4200 }]);
      const competitor = await seedProduct(fixture, typeId, 'CREATE-RACE', 'Competing product', 500);
      const applied = await applyPriceBookImport(migrationJobId, reviewed.previewFingerprint);
      expect(applied).toEqual({ error: expect.stringMatching(/changed after the preview/i) });
      expect(Number((await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: competitor }).first()).default_rate)).toBe(500);
      expect(await pricesOf(fixture, competitor).where({ effective_date: FUTURE_DATE })).toHaveLength(0);
      sessionUser.value = null;
    }, HOOK_TIMEOUT);

    it('rechecks the restoration proposal after waiting for a concurrent catalog writer', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const item = await seedProduct(fixture, typeId, 'RESTORE-RACE', 'Restore race', 500);
      const source = await stageImport(fixture, 'SKU,Name,Price\nRESTORE-RACE,Restore race,42.00\n', { serviceTypeId: typeId });
      await preflight(fixture, source.migrationJobId);
      await apply(fixture, source.migrationJobId);
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      const effectiveDate = addDays(FUTURE_DATE, 7);
      const preview = await previewMakePriceBookActiveAgainAction(source.priceBookId, effectiveDate);
      if (!('previewToken' in preview)) throw Error(JSON.stringify(preview));
      const writer = await db.transaction();
      try {
        const { lockTenantBilling } = await import('@alga-psa/billing/lib/billing/billingMutationLock');
        await lockTenantBilling(writer, fixture.tenantId);
        const pending = makePriceBookActiveAgainAction(source.priceBookId, { effectiveDate, previewToken: preview.previewToken });
        const deadline = Date.now() + 10000;
        while (!(await writer.raw('select exists(select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))) as waiting')).rows[0].waiting) {
          if (Date.now() > deadline) throw Error('Apply did not reach the catalog lock');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        await writer('service_prices').where({ tenant: fixture.tenantId, service_id: item, price_book_id: source.priceBookId }).update({ rate: 4300 });
        await writer.commit();
        expect(JSON.stringify(await pending)).toMatch(/changed after the preview/i);
        expect(await tenantTable(fixture.tenantId, 'catalog_price_books').where({ copied_from_price_book_id: source.priceBookId })).toHaveLength(0);
      } finally {
        if (!writer.isCompleted()) await writer.rollback();
        sessionUser.value = null;
      }
    }, HOOK_TIMEOUT);

    it('rejects an item created by another writer after dispatch and preserves its original price', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId, priceBookId } = await stageImport(fixture,
        'Type,SKU,Name,Price\nproduct,QUEUED-RACE,Proposed product,42.00\n', { serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);
      await reviewForWorker(fixture, migrationJobId);
      const existing = await seedProduct(fixture, typeId, 'QUEUED-RACE', 'Competing product', 500);
      await expect(new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId))
        .rejects.toThrow(/different match after review/i);
      expect((await pricesOf(fixture, existing)).map((price: any) => Number(price.rate))).toEqual([500]);
      expect(await tenantTable(fixture.tenantId, 'service_prices').where({ price_book_id: priceBookId })).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('retains one reservation and artifact when exact uploads overlap and the first owner expires', async () => {
      const fixture = await createFixture();
      await tenantWith(fixture, 'CAD');
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read']);
      const { StorageService } = await import('@alga-psa/storage/StorageService');
      const { POST } = await import('../../app/api/migrations/price-books/route');
      const csv = 'Type,SKU,Name,Price\nproduct,UPLOAD-RACE,Upload test,5.00\n';
      const request = () => new Request('http://localhost/api/migrations/price-books', {
        method: 'POST', body: csv, headers: {
          'x-amp-file-name': 'race.csv', 'x-amp-file-size': String(Buffer.byteLength(csv)),
          'x-amp-import-profile': 'price_book', 'x-amp-price-book-name': 'Concurrent upload',
          'x-amp-price-book-effective-date': FUTURE_DATE, 'x-amp-job-currency': 'CAD',
        },
      });
      let entered!: () => void;
      const storing = new Promise<void>(resolve => { entered = resolve; });
      let resume!: () => void;
      const release = new Promise<void>(resolve => { resume = resolve; });
      const files: string[] = [];
      const upload = vi.spyOn(StorageService, 'uploadStream').mockImplementation(async (_tenant, stream) => {
        for await (const _chunk of stream) { /* consume the artifact */ }
        const file_id = uuidv4();
        files.push(file_id);
        if (files.length === 1) { entered(); await release; }
        return { file_id } as Awaited<ReturnType<typeof StorageService.uploadStream>>;
      });
      const deleted = vi.spyOn(StorageService, 'deleteFile').mockResolvedValue(undefined);
      const first = POST(request());
      try {
        await Promise.race([storing, first.then(async result => { throw Error(await result.text()); })]);
        const second = await POST(request());
        const inspecting = await second.json();
        expect(inspecting).toMatchObject({ reused: true, state: 'inspecting' });
        expect(upload).toHaveBeenCalledTimes(1);
        const job = tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: inspecting.migrationJobId });
        await job.clone().update({ price_book_upload_started_at: '2000-01-01' });
        const recovered = await POST(request());
        expect(await recovered.json()).toMatchObject({ migrationJobId: inspecting.migrationJobId, state: 'needs_configuration' });
        resume();
        expect((await first).status).toBe(400);
        expect(deleted.mock.calls.map(call => call[0])).toEqual([files[0]]);
        expect(await job.clone().first()).toMatchObject({ source_file_id: files[1], price_book_upload_token: null });
        expect(await tenantTable(fixture.tenantId, 'migration_jobs').where({ price_book_id: inspecting.priceBookId })).toHaveLength(1);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(addDays(FUTURE_DATE, 1)));
        const reopened = await POST(request());
        expect(await reopened.json()).toMatchObject({ reused: true, migrationJobId: inspecting.migrationJobId });
        expect(upload).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        resume();
        await first;
        upload.mockRestore();
        deleted.mockRestore();
        sessionUser.value = null;
      }
    }, HOOK_TIMEOUT);

    it('invalidates dispatch when another session changes the reviewed service creation options', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const { migrationJobId } = await stageImport(fixture, 'Type,Name,Price\nservice,Option race,42.00\n', { serviceTypeId: typeId });
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      const actions = await import('../../lib/migrations/migrationActions');
      const { previewPriceBookImport, applyPriceBookImport, updatePriceBookJobConfiguration } = await import('../../lib/migrations/priceBookImportActions');
      const preview = await previewPriceBookImport(migrationJobId);
      if ('error' in preview) throw Error(preview.error);
      let dispatchEntered!: () => void;
      const entered = new Promise<void>(resolve => { dispatchEntered = resolve; });
      let releaseDispatch!: () => void;
      const release = new Promise<void>(resolve => { releaseDispatch = resolve; });
      const originalDispatch = actions.executeMigrationJob;
      const dispatch = vi.spyOn(actions, 'executeMigrationJob').mockImplementation(async (...args) => {
        dispatchEntered();
        await release;
        return originalDispatch(...args);
      });
      const applying = applyPriceBookImport(migrationJobId, preview.previewFingerprint);
      try {
        await Promise.race([entered, applying.then(value => { throw Error(JSON.stringify(value)); })]);
        expect(await updatePriceBookJobConfiguration(migrationJobId, { services: { serviceTypeId: typeId, billingMethod: 'usage' } }))
          .toEqual({ success: true });
        const revised = await previewPriceBookImport(migrationJobId);
        if ('error' in revised) throw Error(revised.error);
        expect(revised.previewFingerprint).not.toBe(preview.previewFingerprint);
        releaseDispatch();
        await expect(applying).rejects.toThrow(/latest reviewed preview/i);
        expect(await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first())
          .toMatchObject({ state: 'ready', reviewed_catalog_snapshot: null, job_id: null });
        expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Option race' })).toHaveLength(0);
      } finally {
        releaseDispatch();
        await applying.catch(() => undefined);
        dispatch.mockRestore();
        sessionUser.value = null;
      }
    }, HOOK_TIMEOUT);

    it('keeps a newer preflight result when an older controlled request completes last', async () => {
      const fixture = await createFixture();
      const migrationJobId = await createJob(fixture);
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).update({ state: 'ready' });
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage']);
      const { preflightMigrationJob } = await import('../../lib/migrations/migrationActions');
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
      let releaseFirst!: () => void;
      const release = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const { MigrationPlanner: CurrentMigrationPlanner } = await import('../../lib/migrations/MigrationPlanner');
      const plannerPrototype = CurrentMigrationPlanner.prototype as any;
      const originalResetBlocks = plannerPrototype.resetRecordBlocks;
      let firstPlannerPaused = false;
      const resetBlocks = vi.spyOn(plannerPrototype, 'resetRecordBlocks').mockImplementation(async function (this: unknown, jobId: string) {
        if (!firstPlannerPaused) {
          firstPlannerPaused = true;
          enteredResolve();
          await release;
        }
        return originalResetBlocks.call(this, jobId);
      });
      const first = preflightMigrationJob(migrationJobId);
      const firstResult = first.then((value) => ({ value }), (error) => ({ error }));
      await entered;
      try {
        await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId })
          .update({ updated_at: '2000-01-01T00:00:00.000Z' });
        const newer = await preflightMigrationJob(migrationJobId);
        expect(newer.state).toBe('ready');
      } finally {
        releaseFirst();
        resetBlocks.mockRestore();
      }
      const settledFirst = await firstResult;
      expect(settledFirst).toHaveProperty('error');
      expect(String((settledFirst as { error: unknown }).error)).toMatch(/superseded/i);
      expect(await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first('state'))
        .toMatchObject({ state: 'ready' });
      sessionUser.value = null;
    }, HOOK_TIMEOUT);

    it('a price book row that is already in effect is CATALOG_PRICE_ALREADY_EFFECTIVE in the preview, the applier and the report', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const productId = await seedProduct(fixture, typeId, 'EFF-1', 'In effect', 1000);
      await tenantTable(fixture.tenantId, 'service_prices').where({ service_id: productId }).update({ effective_date: '2020-01-01' });
      const today = new Date().toISOString().slice(0, 10);
      const options = { serviceTypeId: typeId, name: 'Starts today', date: today };
      const first = await stageImport(fixture, 'SKU,Name,Price\nEFF-1,In effect,20.00\n', options);
      await preflight(fixture, first.migrationJobId);
      await apply(fixture, first.migrationJobId);

      // A different file for the same book: the row dated today is already in effect.
      const second = await stageImport(fixture, 'SKU,Name,Price\nEFF-1,In effect,25.00\n', options);
      await preflight(fixture, second.migrationJobId);
      expect((await planOf(fixture, second.migrationJobId)).rows[0]).toMatchObject({ outcome: 'invalid', code: 'CATALOG_PRICE_ALREADY_EFFECTIVE' });
      const planned = await new MigrationReportService(db, fixture.tenantId).getPriceReport(second.migrationJobId);
      expect(planned[0].result).toBe('blocked:CATALOG_PRICE_ALREADY_EFFECTIVE');

      // The applier refuses it with the same code even when the planner's block is bypassed.
      await tenantTable(fixture.tenantId, 'migration_staged_records').where({ migration_job_id: second.migrationJobId }).update({ validation_state: 'valid', validation_errors: '[]' });
      const applied = await apply(fixture, second.migrationJobId);
      expect(applied.failed).toBe(1);
      const priceRecord = await tenantTable(fixture.tenantId, 'migration_staged_records')
        .where({ migration_job_id: second.migrationJobId, entity_type: 'catalog_prices' }).first();
      const outcome = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
        .where({ migration_job_id: second.migrationJobId, migration_staged_record_id: priceRecord.migration_staged_record_id }).first();
      expect(JSON.stringify(outcome.errors)).toContain('CATALOG_PRICE_ALREADY_EFFECTIVE');
      const report = await new MigrationReportService(db, fixture.tenantId).getPriceReport(second.migrationJobId);
      expect(report[0].result).toBe('blocked:CATALOG_PRICE_ALREADY_EFFECTIVE');
      expect((await pricesOf(fixture, productId)).map((r: any) => Number(r.rate))).toEqual([1000, 2000]);
    }, HOOK_TIMEOUT);

    it('T15: the applier checks service:update independently before writing any price or item', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      await seedProduct(fixture, typeId, 'RB-1', 'RBAC Router', 1000);
      const csv = 'SKU,Name,Price\nRB-1,RBAC Router,15.00\nNEW-RB,Created Item,5.00\n';
      const { migrationJobId } = await stageImport(fixture, csv, { serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);

      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:create']);
      await expect(apply(fixture, migrationJobId)).rejects.toThrow(/service:update/);
      expect(await countPrices(fixture)).toBe(1);
      expect((await pricesOf(fixture, (await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'RB-1' }).first()).service_id)).map((r: any) => Number(r.rate))).toEqual([1000]);
    }, HOOK_TIMEOUT);

    it('T15: the applier checks service:create independently before writing any price or item', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const productId = await seedProduct(fixture, typeId, 'RB-2', 'RBAC Router Create', 1000);
      const csv = 'SKU,Name,Price\nRB-2,RBAC Router Create,15.00\nNEW-RB2,Created Item,5.00\n';
      const { migrationJobId } = await stageImport(fixture, csv, { serviceTypeId: typeId });
      await preflight(fixture, migrationJobId);

      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:update']);
      await expect(apply(fixture, migrationJobId)).rejects.toThrow(/service:create/);
      expect((await pricesOf(fixture, productId)).map((r: any) => Number(r.rate))).toEqual([1000]);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'NEW-RB2' })).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('T15: generic execute actions require service:create for a standalone services job', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const migrationJobId = await stageServiceOnlyImport(fixture, typeId);
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read']);

      const { executeMigrationJob } = await import('../../lib/migrations/migrationActions');
      await expect(executeMigrationJob(migrationJobId)).rejects.toThrow(/service:create/);
      const job = await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).first();
      expect(job.state).toBe('ready');
      expect(job.job_id).toBeNull();
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Managed Onboarding' })).toHaveLength(0);
      sessionUser.value = null;
    }, HOOK_TIMEOUT);

    it('T15: generic execute actions allow a matched update-only service job without service:create', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      await tenantTable(fixture.tenantId, 'service_types').where({ id: typeId }).update({ name: 'Professional Services' });
      const existingServiceId = await seedService(fixture, typeId, 'Managed Onboarding');
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: existingServiceId }).update({ sku: 'SVC-ONB' });
      const migrationJobId = await stageServiceOnlyImport(fixture, typeId);
      // Stop before scheduling after the access check, so this test exercises
      // the server action gate without relying on a live job runner.
      await tenantTable(fixture.tenantId, 'migration_jobs').where({ migration_job_id: migrationJobId }).update({ state: 'applying' });
      sessionUser.value = { user_id: fixture.ownerUserId, tenant: fixture.tenantId };
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read']);

      const { executeMigrationJob } = await import('../../lib/migrations/migrationActions');
      await expect(executeMigrationJob(migrationJobId)).rejects.toThrow(/Only a ready job/);
      sessionUser.value = null;
    }, HOOK_TIMEOUT);

    it('T15: the async worker independently requires service:create for a standalone services job', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const migrationJobId = await stageServiceOnlyImport(fixture, typeId);
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read']);

      await expect(new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId))
        .rejects.toThrow(/service:create/);
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Managed Onboarding' })).toHaveLength(0);
      expect(await tenantTable(fixture.tenantId, 'migration_record_outcomes').where({ migration_job_id: migrationJobId })).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('T15: a matched update-only service job applies without service:create', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      await tenantTable(fixture.tenantId, 'service_types').where({ id: typeId }).update({ name: 'Professional Services' });
      const existingServiceId = await seedService(fixture, typeId, 'Managed Onboarding');
      await tenantTable(fixture.tenantId, 'service_catalog').where({ service_id: existingServiceId }).update({ sku: 'SVC-ONB' });
      const migrationJobId = await stageServiceOnlyImport(fixture, typeId);
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read']);

      const applied = await apply(fixture, migrationJobId);
      expect(applied).toMatchObject({ created: 0, skipped: 1, failed: 0, cancelled: false });
      expect(permissionGrants.asked).not.toContain('service:create');
      expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Managed Onboarding' })).toHaveLength(1);
    }, HOOK_TIMEOUT);

    it('T15: the service applier rechecks service:create at the actual create point', async () => {
      const fixture = await createFixture();
      const typeId = await tenantWith(fixture, 'CAD');
      const migrationJobId = await stageServiceOnlyImport(fixture, typeId);
      permissionGrants.allowed = new Set(['import_export:manage', 'billing:read', 'service:create']);
      let createChecks = 0;
      const permissionSpy = vi.spyOn(permissionGrants.allowed, 'has').mockImplementation((permission) => {
        if (permission === 'service:create') return ++createChecks === 1;
        return true;
      });

      try {
        const applied = await apply(fixture, migrationJobId);
        expect(createChecks).toBe(2);
        expect(applied.failed).toBe(1);
        expect(await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Managed Onboarding' })).toHaveLength(0);
      } finally {
        permissionSpy.mockRestore();
      }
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
      const acl = { userId: fixture.ownerUserId, tenant: fixture.tenantId, permissions: ['ticket:read'], clientAccess: { mode: 'all' as const }, canSearchTicketOrigins: true };
      await prepareSearchVisibility(db, acl, { user_id: fixture.ownerUserId, tenant: fixture.tenantId, user_type: 'internal', roles: [] } as any, ['ticket']);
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
