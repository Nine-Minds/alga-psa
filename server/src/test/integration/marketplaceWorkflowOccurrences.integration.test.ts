import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  EventSchemas,
  convertToWorkflowEvent,
  type MarketplaceIssueOpenedEventPayload,
} from '@alga-psa/event-schemas';
import {
  getActionRegistryV2,
  initializeWorkflowRuntimeV2,
} from '@alga-psa/workflows/runtime/core';
import { evaluateWorkflowExpression } from '../../../../shared/workflow/runtime/expressionEngine';
import { resolveInputMapping } from '../../../../shared/workflow/runtime/utils/mappingResolver';
import {
  WorkflowDefinitionVersionModelV2,
  WorkflowRunModelV2,
} from '@alga-psa/workflows/persistence';
import {
  buildEventTriggerFireKey,
  launchPublishedWorkflowRun,
} from '@alga-psa/workflows/lib/workflowRunLauncher';
import {
  MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
  MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceWorkflowOccurrenceError,
  acknowledgeReconciliationIssue,
  createContractItemBinding,
  deliverMarketplaceWorkflowOccurrence,
  deliverPendingMarketplaceWorkflowOccurrences,
  getMarketplaceWorkflowOccurrence,
  insertMarketplaceConnection,
  insertMarketplaceSource,
  listMarketplaceWorkflowOccurrences,
  marketplaceWorkflowOccurrenceTables,
  reopenReconciliationIssue,
  resolveAuthorizedMarketplaceIssueReference,
  resolveReconciliationIssue,
  syncReconciliationIssuesForBinding,
  upsertMarketplaceExternalIdentity,
  upsertSubscriptionMapping,
  type MarketplaceWorkflowOccurrenceRow,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import {
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
} from '../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { getSecret } from '../../lib/utils/getSecret';
import { useNativeCoManagedVerdict } from '../../../../shared/workflow/runtime/actions/__tests__/helpers/nativeCoManagedVerdict';

/**
 * T014 — Workflows can trigger on a newly opened marketplace reconciliation
 * issue against real PostgreSQL (plan pl-1c2265e9, slice S14, features F029, F031).
 *
 * Exercises:
 *   1. Populated-DB migration `down -> up -> down -> up`, composite FK isolation
 *      (`23503`), CHECK invariants (`23514`), and tenant-inclusive unique keys (`23505`).
 *   2. End-to-end T014 workflow execution against real DB tables:
 *      - S9 issue sync -> atomic occurrence commit -> post-commit delivery via
 *        `publishBuiltWorkflowPayload` -> `WorkflowRuntimeV2EventStreamWorker`
 *        ingestion & `launchPublishedWorkflowRun` (`triggerFireKey`) ->
 *        pinned published workflow (`control.if` condition filter + `tickets.create`)
 *        writing real rows to `tickets`.
 *      - Persistent `open` / `acknowledged` refresh + repeated delivery / replay
 *        + concurrent `launchPublishedWorkflowRun` race -> 0 new occurrences,
 *        0 duplicate runs, still 1 ticket.
 *      - Resolve -> recurrence (`reopened`) -> 2nd durable occurrence with
 *        distinct identity -> 1 additional ticket (2 tickets total).
 *      - Non-matching workflow condition filter on same event -> 0 tickets created,
 *        no `trigger_fire_key` collision with the matching workflow.
 *   3. Atomic rollback of issue + history + occurrence when transactional hook throws.
 *   4. Authorized record reference resolution (owning tenant succeeds; cross-tenant
 *      lookup fails fast with `cross_tenant_forbidden`).
 *   5. Real-DB `system_event_catalog` visibility under `marketplace-core` flag OFF
 *      (hidden) vs ON (visible with `payload.MarketplaceIssueOpened.v1`).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceWorkflowOccurrences.integration.test.ts --coverage.enabled=false
 */

const testState = vi.hoisted(() => ({
  db: null as Knex | null,
  authTenant: null as string | null,
  authUserId: null as string | null,
  publishedStreamEvents: [] as Array<Record<string, unknown>>,
  temporalStartCount: 0,
  executedRunIds: [] as string[],
}));

vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace')
);

vi.mock('@shared/db/admin.js', () => ({
  getAdminConnection: async () => {
    if (!testState.db) throw new Error('Test DB not initialized');
    return testState.db;
  },
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async (tenantOverride?: string) => {
      if (!testState.db) throw new Error('Test DB not initialized');
      return {
        knex: testState.db,
        tenant: tenantOverride ?? testState.authTenant ?? '',
      };
    },
  };
});

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth:
      (action: any) =>
      async (...args: unknown[]) =>
        action(
          {
            user_id: testState.authUserId ?? '00000000-0000-4000-8000-000000000001',
            tenant: testState.authTenant ?? '',
            roles: [],
          },
          { tenant: testState.authTenant ?? '' },
          ...args
        ),
    hasPermission: async () => true,
  };
});

vi.mock('../../../../shared/workflow/runtime/actions/businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../../shared/workflow/runtime/actions/businessOperations/shared')
  >();
  return { ...actual, requirePermission: async () => undefined };
});

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/event-bus/publishers')>();
  return {
    ...actual,
    publishEvent: vi.fn(async () => undefined),
    publishWorkflowEvent: vi.fn(async () => undefined),
    publishBuiltWorkflowPayload: vi.fn(
      async (
        event: { eventType: string; payload: Record<string, unknown> },
        options?: { eventId?: string }
      ) => {
        const eventId = options?.eventId ?? randomUUID();
        const timestamp =
          typeof event.payload?.occurredAt === 'string'
            ? event.payload.occurredAt
            : new Date().toISOString();

        if (event.eventType === 'MARKETPLACE_ISSUE_OPENED') {
          // Validate the real EventSchemas entry on the wire before converting.
          EventSchemas.MARKETPLACE_ISSUE_OPENED.parse({
            id: eventId,
            eventType: event.eventType,
            timestamp,
            payload: event.payload,
          });
        }

        const streamEvent = convertToWorkflowEvent({
          id: eventId,
          eventType: event.eventType as any,
          timestamp,
          payload: event.payload as any,
        } as any);
        testState.publishedStreamEvents.push(streamEvent);
      }
    ),
  };
});

vi.mock('@alga-psa/workflows/lib/workflowRuntimeV2Temporal', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@alga-psa/workflows/lib/workflowRuntimeV2Temporal')
  >();
  return {
    ...actual,
    startWorkflowRuntimeV2TemporalRun: vi.fn(
      async (params: {
        runId: string;
        tenantId?: string | null;
        workflowId: string;
        workflowVersion: number;
      }) => {
        testState.temporalStartCount += 1;
        testState.executedRunIds.push(params.runId);
        await executePinnedWorkflowRunAgainstDb(params);
        return {
          workflowId: `workflow-runtime-v2:run:${params.runId}`,
          firstExecutionRunId: `temporal-exec-${params.runId}`,
        };
      }
    ),
  };
});

/**
 * In-process executor for a real pinned `WorkflowDefinition` stored in
 * `workflow_definition_versions`. Evaluates `control.if` via the real
 * `evaluateWorkflowExpression`, resolves `action.call` input mappings via the
 * real `resolveInputMapping`, and invokes the real registered action handler
 * (e.g. `tickets.create`) against the live PostgreSQL test database.
 */
async function executePinnedWorkflowRunAgainstDb(params: {
  runId: string;
  tenantId?: string | null;
  workflowId: string;
  workflowVersion: number;
}): Promise<void> {
  const conn = testState.db;
  if (!conn) throw new Error('Test DB not initialized');
  const tenant = params.tenantId ?? '';
  const run = await WorkflowRunModelV2.getById(conn, params.runId, tenant);
  if (!run) throw new Error(`Run ${params.runId} not found`);

  const versionRecord = await WorkflowDefinitionVersionModelV2.getByWorkflowAndVersion(
    conn,
    params.workflowId,
    params.workflowVersion,
    tenant
  );
  if (!versionRecord) {
    throw new Error(
      `Workflow definition ${params.workflowId} v${params.workflowVersion} not found`
    );
  }

  const definition = versionRecord.definition_json as { steps?: any[] };
  const payload = (
    typeof run.input_json === 'string' ? JSON.parse(run.input_json) : run.input_json
  ) as Record<string, unknown>;

  const expressionContext: Record<string, unknown> = {
    payload,
    vars: {},
    local: {},
    system: {
      runId: params.runId,
      workflowId: params.workflowId,
      workflowVersion: params.workflowVersion,
      tenantId: tenant,
    },
  };

  const executeSteps = async (steps: any[], pathPrefix: string): Promise<void> => {
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const stepPath = `${pathPrefix}[${i}]`;
      if (step.type === 'control.if') {
        const condResult = await evaluateWorkflowExpression(
          step.condition,
          expressionContext
        );
        const branch = condResult ? (step.then ?? []) : (step.else ?? []);
        await executeSteps(branch, `${stepPath}.${condResult ? 'then' : 'else'}.steps`);
      } else if (step.type === 'action.call') {
        const actionId = step.config?.actionId ?? step.actionId;
        const version = step.config?.version ?? step.version ?? 1;
        const inputMapping = step.config?.inputMapping ?? step.inputMapping ?? {};
        const resolvedInput = await resolveInputMapping(inputMapping, {
          expressionContext,
        });
        const action = getActionRegistryV2().get(actionId, version);
        if (!action) {
          throw new Error(`Action ${actionId}@${version} is not registered`);
        }
        const parsedInput = action.inputSchema.parse(resolvedInput);
        await action.handler(parsedInput, {
          runId: params.runId,
          stepPath,
          idempotencyKey: `${params.runId}:${stepPath}`,
          attempt: 1,
          nowIso: () => new Date().toISOString(),
          env: {},
          tenantId: tenant,
          knex: conn,
        } as any);
      }
    }
  };

  await executeSteps(definition.steps ?? [], 'root.steps');
  await WorkflowRunModelV2.update(
    conn,
    params.runId,
    { status: 'SUCCEEDED', completed_at: new Date().toISOString() },
    tenant
  );
}

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const EE_MIGRATION_FILENAME =
  '20261218070000_create_marketplace_workflow_occurrences.cjs';
const CE_CATALOG_MIGRATION_FILENAME =
  '20261218070100_upsert_marketplace_issue_opened_workflow_event.cjs';
const OCCURRENCES_TABLE = 'marketplace_workflow_occurrences';

const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s14_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s14-migrations-')
  );
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    if (entry.isFile() && entry.name > EE_MIGRATION_FILENAME) continue;
    const src = path.join(eeDir, entry.name);
    const dst = path.join(tempDir, entry.name);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }
  return tempDir;
}

async function createAdminKnex(database: string): Promise<Knex> {
  return knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
      database,
    },
    migrations: { directory: mergedMigrationsDir },
    pool: { min: 0, max: 2 },
  });
}

async function seedTenantTicketingAndContractFixture(conn: Knex, label: string) {
  const tenant = await createTenant(conn, `S14 ${label} ${randomUUID().slice(0, 6)}`);
  const actorId = await createUser(conn, tenant);
  const scoped = tenantDb(conn, tenant);

  const boardId = randomUUID();
  await scoped.table('boards').insert({
    tenant,
    board_id: boardId,
    board_name: 'Billing Operations',
    is_default: true,
  });
  const statusId = randomUUID();
  await scoped.table('statuses').insert({
    tenant,
    status_id: statusId,
    board_id: boardId,
    name: 'New',
    status_type: 'ticket',
    item_type: 'ticket',
    order_number: 1,
    is_default: true,
    is_closed: false,
  });
  const priorityId = randomUUID();
  await scoped.table('priorities').insert({
    tenant,
    priority_id: priorityId,
    priority_name: 'High',
    item_type: 'ticket',
    order_number: 1,
    color: '#ef4444',
    created_by: actorId,
  });

  const serviceTypeId = randomUUID();
  await scoped.table('service_types').insert({
    id: serviceTypeId,
    tenant,
    name: `Marketplace SaaS ${label}`,
    is_active: true,
    description: 'Marketplace SaaS services',
    order_number: 1,
    standard_service_type_id: null,
  });

  const product = await conn.transaction((trx) =>
    createProductCore(trx, tenant, {
      service_name: `M365 E3 ${label}`,
      sku: `M365-E3-${label.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 2500,
    })
  );

  const clientId = await createClient(conn, tenant, `Acme ${label}`);
  await ensureDefaultBillingSettings({ db: conn, tenantId: tenant, clientId } as any);
  await ensureClientPlanBundlesTable({ db: conn, tenantId: tenant, clientId } as any);
  await seedBillingCycle(conn, tenant, {
    billing_cycle_id: randomUUID(),
    tenant,
    client_id: clientId,
    billing_cycle: 'monthly',
    effective_date: '2026-07-01T00:00:00Z',
    period_start_date: '2026-07-01T00:00:00Z',
    period_end_date: '2026-08-01T00:00:00Z',
    created_at: conn.fn.now(),
    updated_at: conn.fn.now(),
  });

  const contractId = randomUUID();
  const clientContractId = randomUUID();
  const contractLineId = randomUUID();
  const configId = randomUUID();

  await scoped.table('contracts').insert({
    tenant,
    contract_id: contractId,
    contract_name: `Managed M365 ${label}`,
    billing_frequency: 'monthly',
    is_active: true,
    status: 'active',
    is_template: false,
    currency_code: 'USD',
    owner_client_id: clientId,
  });
  await scoped.table('client_contracts').insert({
    tenant,
    client_contract_id: clientContractId,
    client_id: clientId,
    contract_id: contractId,
    start_date: '2026-01-01',
    end_date: null,
    is_active: true,
    status: 'pending',
  });
  await scoped.table('contract_lines').insert({
    tenant,
    contract_line_id: contractLineId,
    contract_line_name: 'M365 E3 Seats',
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    contract_id: contractId,
    is_active: true,
    billing_timing: 'arrears',
    enable_proration: false,
    billing_cycle_alignment: 'start',
    cadence_owner: 'client',
  });
  await scoped.table('contract_line_services').insert({
    tenant,
    contract_line_id: contractLineId,
    service_id: product.serviceId,
    quantity: 10,
    custom_rate: null,
  });
  await scoped.table('contract_line_service_configuration').insert({
    tenant,
    config_id: configId,
    contract_line_id: contractLineId,
    service_id: product.serviceId,
    configuration_type: 'fixed',
    quantity: 10,
    custom_rate: null,
  });

  const connection = await insertMarketplaceConnection(conn, tenant, {
    providerKey: 'synthetic-distributor',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: 'Synthetic Distributor Feed',
    credentialSecretRefs: { client_secret: 'tenant-secret-dist-token' },
  });
  const source = await insertMarketplaceSource(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: 'distributor-acct-1',
    providerNamespace: 'dist-sim',
    readerKind: 'procurement',
    streamKey: 'subscriptions',
    feedMode: 'snapshot',
    removalSemantics: 'complete_snapshot_absence',
  });
  const subIdentity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: 'distributor-acct-1',
    providerNamespace: 'dist-sim',
    entityFamily: 'subscription_term',
    externalId: `sub-m365-e3-${label}`,
    displayName: 'M365 E3 Subscription',
  });
  const subMapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: connection.connection_id,
    externalIdentityId: subIdentity.identity_id,
    serviceId: product.serviceId,
    unitOfMeasure: 'seat',
  });

  // Procured-quantity binding with no procurement observations yet -> triggers
  // a single actionable `missing_evidence` (blocking) issue on sync.
  const binding = await createContractItemBinding(conn, tenant, {
    clientContractId,
    contractLineId,
    serviceId: product.serviceId,
    configId,
    subjectMappingId: subMapping.subject_mapping_id,
    quantityAuthority: 'procured',
    measure: 'purchased_seats',
    unitOfMeasure: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
  });

  return {
    tenant,
    actorId,
    boardId,
    statusId,
    priorityId,
    clientId,
    product,
    contractId,
    clientContractId,
    contractLineId,
    configId,
    connection,
    source,
    subMapping,
    binding,
  };
}

async function seedPublishedIssueTicketWorkflow(
  conn: Knex,
  input: {
    tenant: string;
    actorId: string;
    name: string;
    conditionExpr: string;
    boardId: string;
    statusId: string;
    priorityId: string;
    titleExpr: string;
    descriptionExpr: string;
  }
): Promise<{ workflowId: string }> {
  const workflowId = randomUUID();
  const now = new Date().toISOString();
  const trigger = {
    type: 'event',
    eventName: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
  };
  const definitionJson = {
    id: workflowId,
    version: 1,
    name: input.name,
    payloadSchemaRef: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
    trigger,
    steps: [
      {
        id: 'filter_issue',
        type: 'control.if',
        condition: { $expr: input.conditionExpr },
        then: [
          {
            id: 'create_issue_ticket',
            type: 'action.call',
            config: {
              actionId: 'tickets.create',
              version: 1,
              inputMapping: {
                client_id: { $expr: 'payload.clientId' },
                title: { $expr: input.titleExpr },
                description: { $expr: input.descriptionExpr },
                board_id: input.boardId,
                status_id: input.statusId,
                priority_id: input.priorityId,
              },
            },
          },
        ],
        else: [],
      },
    ],
  };

  const scoped = tenantDb(conn, input.tenant);
  await scoped.table('workflow_definitions').insert({
    workflow_id: workflowId,
    tenant: input.tenant,
    name: input.name,
    description: 'Automated ticket creation for opened marketplace reconciliation issues',
    payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
    trigger: JSON.stringify(trigger),
    draft_definition: JSON.stringify(definitionJson),
    draft_version: 1,
    status: 'published',
    is_paused: false,
    created_by: input.actorId,
    updated_by: input.actorId,
    created_at: now,
    updated_at: now,
  });

  await scoped.table('workflow_definition_versions').insert({
    version_id: randomUUID(),
    workflow_id: workflowId,
    tenant: input.tenant,
    version: 1,
    definition_json: JSON.stringify(definitionJson),
    payload_schema_json: JSON.stringify({}),
    published_by: input.actorId,
    published_at: now,
    created_at: now,
    updated_at: now,
  });

  return { workflowId };
}

describeDb('Marketplace workflow occurrences & T014 real workflow trigger (real PostgreSQL)', () => {
  useNativeCoManagedVerdict();

  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName,
      migrationsDir: mergedMigrationsDir,
      runSeeds: false,
    });
    testState.db = db;
    initializeWorkflowRuntimeV2();
    if (!getActionRegistryV2().get('tickets.create', 1)) {
      const { registerTicketActions } = await import(
        '../../../../shared/workflow/runtime/actions/businessOperations/tickets'
      );
      registerTicketActions();
    }
  }, 180_000);

  beforeEach(() => {
    testState.publishedStreamEvents.length = 0;
    testState.temporalStartCount = 0;
    testState.executedRunIds.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;
  });

  afterAll(async () => {
    testState.db = null;
    await db?.destroy().catch(() => undefined);
    const admin = await createAdminKnex('postgres');
    try {
      await admin.raw(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
        [databaseName]
      );
      await admin.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.destroy();
      if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
        fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  it('migrates cleanly on a populated DB (down -> up -> down -> up), enforces cross-tenant FKs (23503), unique keys (23505), and CHECKs (23514)', async () => {
    const req = createRequire(__filename);
    const eeMigration = req(
      path.join(repoRoot, 'ee/server/migrations', EE_MIGRATION_FILENAME)
    );
    const ceCatalogMigration = req(
      path.join(repoRoot, 'server/migrations', CE_CATALOG_MIGRATION_FILENAME)
    );

    // 1. Roll back both S14 migrations cleanly
    await eeMigration.down(db);
    await ceCatalogMigration.down(db);
    expect(await db.schema.hasTable(OCCURRENCES_TABLE)).toBe(false);
    const catalogRowDown = await db('system_event_catalog')
      .where({ event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE })
      .first();
    expect(catalogRowDown).toBeUndefined();

    // 2. Populate parent tables (tenants, S8 bindings) on pre-S14 DB
    const fxA = await seedTenantTicketingAndContractFixture(db, 'mig-a');
    const fxB = await seedTenantTicketingAndContractFixture(db, 'mig-b');

    // 3. Re-apply S14 migrations on populated DB and verify down -> up roundtrip
    await eeMigration.up(db);
    await ceCatalogMigration.up(db);
    expect(await db.schema.hasTable(OCCURRENCES_TABLE)).toBe(true);
    await eeMigration.down(db);
    expect(await db.schema.hasTable(OCCURRENCES_TABLE)).toBe(false);
    await eeMigration.up(db);
    expect(await db.schema.hasTable(OCCURRENCES_TABLE)).toBe(true);

    const catalogRow = await db('system_event_catalog')
      .where({ event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE })
      .first();
    expect(catalogRow).toMatchObject({
      event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
      payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
      category: 'Integrations',
    });

    // Seed one real issue in tenant A so we can test cross-tenant FK rejection
    const syncedA = await syncReconciliationIssuesForBinding(db, fxA.tenant, {
      bindingId: fxA.binding.binding_id,
      periodStart: '2026-07-01T00:00:00.000Z',
      periodEnd: '2026-08-01T00:00:00.000Z',
      occurredAt: '2026-07-10T10:00:00.000Z',
    });
    expect(syncedA.committedOccurrences).toHaveLength(1);
    const occA = syncedA.committedOccurrences[0]!;

    // 4. Cross-tenant composite FK rejection (23503)
    await expect(
      marketplaceWorkflowOccurrenceTables(db, fxB.tenant).occurrences().insert({
        tenant: fxB.tenant,
        occurrence_kind: 'issue_opened',
        event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
        occurrence_key: 'issue_opened:cross-tenant',
        event_id: randomUUID(),
        issue_id: occA.issue_id, // belongs to fxA.tenant!
        history_id: occA.history_id,
        issue_sequence_number: 1,
        transition_kind: 'opened',
        occurred_at: '2026-07-10T10:00:00.000Z',
        payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
        payload_snapshot: JSON.stringify({}),
        record_reference: JSON.stringify({}),
        delivery_status: 'pending',
        delivery_attempts: 0,
      } as any)
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // 5. Tenant-inclusive unique constraint enforcement on (tenant, occurrence_key) (23505)
    await expect(
      marketplaceWorkflowOccurrenceTables(db, fxA.tenant).occurrences().insert({
        tenant: fxA.tenant,
        occurrence_kind: 'issue_opened',
        event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
        occurrence_key: occA.occurrence_key, // duplicate key in same tenant
        event_id: randomUUID(),
        issue_id: occA.issue_id,
        history_id: occA.history_id,
        issue_sequence_number: 1,
        transition_kind: 'opened',
        occurred_at: '2026-07-10T10:00:00.000Z',
        payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
        payload_snapshot: JSON.stringify({}),
        record_reference: JSON.stringify({}),
        delivery_status: 'pending',
        delivery_attempts: 0,
      } as any)
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    // 6. CHECK constraint rejects delivered without delivered_at (23514)
    await expect(
      marketplaceWorkflowOccurrenceTables(db, fxA.tenant).occurrences().insert({
        tenant: fxA.tenant,
        occurrence_kind: 'issue_opened',
        event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
        occurrence_key: 'issue_opened:bad-delivered-check',
        event_id: randomUUID(),
        issue_id: occA.issue_id,
        history_id: occA.history_id,
        issue_sequence_number: 1,
        transition_kind: 'opened',
        occurred_at: '2026-07-10T10:00:00.000Z',
        payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
        payload_snapshot: JSON.stringify({}),
        record_reference: JSON.stringify({}),
        delivery_status: 'delivered',
        delivered_at: null,
        delivery_attempts: 1,
      } as any)
    ).rejects.toMatchObject(sqlstate(CHECK_VIOLATION));
  });

  it('T014: opens -> creates 1 ticket, persistent sync/ack/retry/race -> still 1 ticket, resolve -> reopen -> 2nd ticket, non-matching filter -> 0 tickets', async () => {
    const fx = await seedTenantTicketingAndContractFixture(db, 't014');
    const otherTenant = await createTenant(db, `S14 Isolation ${randomUUID().slice(0, 6)}`);

    // Workflow 1 (MATCHING): triggers on MARKETPLACE_ISSUE_OPENED where
    // severity = 'blocking' and issueCode = 'missing_evidence' and
    // providerKey = 'synthetic-distributor', creates a real ticket referencing
    // issue fields and authorized recordReference URI/path.
    const matchingWf = await seedPublishedIssueTicketWorkflow(db, {
      tenant: fx.tenant,
      actorId: fx.actorId,
      name: 'Marketplace Blocking Issue -> Create Ticket',
      conditionExpr:
        "payload.severity = 'blocking' and payload.issueCode = 'missing_evidence' and payload.providerKey = 'synthetic-distributor' and payload.affectsQuantityMutation = true",
      boardId: fx.boardId,
      statusId: fx.statusId,
      priorityId: fx.priorityId,
      titleExpr: "'[Marketplace ' & payload.transitionKind & '] ' & payload.issueCode",
      descriptionExpr:
        "payload.summary & ' | Ref: ' & payload.recordReference.recordUri & ' | Path: ' & payload.recordReference.appPath",
    });

    // Workflow 2 (NON-MATCHING): triggers on the same MARKETPLACE_ISSUE_OPENED
    // event, proving multiple workflows don't collide on trigger_fire_key AND a
    // non-matching condition creates 0 tickets.
    const nonMatchingWf = await seedPublishedIssueTicketWorkflow(db, {
      tenant: fx.tenant,
      actorId: fx.actorId,
      name: 'Currency Mismatch Only -> Create Ticket',
      conditionExpr: "payload.issueCode = 'currency_mismatch'",
      boardId: fx.boardId,
      statusId: fx.statusId,
      priorityId: fx.priorityId,
      titleExpr: "'[Currency] ' & payload.issueCode",
      descriptionExpr: 'payload.summary',
    });

    const workerModulePath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'services',
      'workflow-worker',
      'src',
      'v2',
      'WorkflowRuntimeV2EventStreamWorker.ts'
    );
    const { WorkflowRuntimeV2EventStreamWorker } = await import(workerModulePath);
    const worker = new WorkflowRuntimeV2EventStreamWorker('s14-t014-worker', {
      recordLaunch: vi.fn(),
      recordLaunchSkip: vi.fn(),
    } as any);
    const processEvent = (event: Record<string, unknown>) =>
      (worker as unknown as { processEvent: (raw: unknown) => Promise<void> }).processEvent(
        event
      );

    const periodStart = '2026-07-01T00:00:00.000Z';
    const periodEnd = '2026-08-01T00:00:00.000Z';

    // ── Step 1: First opening (`opened`) ────────────────────────────────────
    const firstSync = await syncReconciliationIssuesForBinding(db, fx.tenant, {
      bindingId: fx.binding.binding_id,
      periodStart,
      periodEnd,
      occurredAt: '2026-07-10T09:00:00.000Z',
    });

    expect(firstSync.openedIssues).toHaveLength(1);
    expect(firstSync.openedTransitions).toHaveLength(1);
    expect(firstSync.committedOccurrences).toHaveLength(1);
    const firstIssue = firstSync.openedIssues[0]!;
    const firstOccurrence = firstSync.committedOccurrences[0]!;
    expect(firstOccurrence.occurrence_kind).toBe('issue_opened');
    expect(firstOccurrence.transition_kind).toBe('opened');
    expect(firstOccurrence.delivery_status).toBe('pending');
    expect(firstOccurrence.issue_id).toBe(firstIssue.issue_id);

    // Deliver post-commit via the durable delivery service
    const firstDelivery = await deliverPendingMarketplaceWorkflowOccurrences(
      db,
      fx.tenant
    );
    expect(firstDelivery.delivered).toHaveLength(1);
    expect(firstDelivery.failed).toHaveLength(0);
    expect(testState.publishedStreamEvents).toHaveLength(1);

    const updatedOcc1 = await getMarketplaceWorkflowOccurrence(
      db,
      fx.tenant,
      firstOccurrence.occurrence_id
    );
    expect(updatedOcc1?.delivery_status).toBe('delivered');
    expect(updatedOcc1?.delivery_attempts).toBe(1);
    expect(updatedOcc1?.delivered_at).not.toBeNull();

    // Feed the published stream event through the real WorkflowRuntimeV2EventStreamWorker
    const streamEvent1 = testState.publishedStreamEvents[0]!;
    expect(streamEvent1.event_id).toBe(firstOccurrence.event_id);
    await processEvent(streamEvent1);

    // Both workflows launched with distinct trigger_fire_keys (no collision),
    // and ONLY the matching workflow created a ticket (1 ticket total).
    const runsAfterFirst = await tenantDb(db, fx.tenant)
      .table('workflow_runs')
      .orderBy('started_at', 'asc');
    expect(runsAfterFirst).toHaveLength(2);
    expect(new Set(runsAfterFirst.map((r: any) => r.workflow_id))).toEqual(
      new Set([matchingWf.workflowId, nonMatchingWf.workflowId])
    );
    const matchingRun1 = runsAfterFirst.find(
      (r: any) => r.workflow_id === matchingWf.workflowId
    );
    expect(matchingRun1.trigger_fire_key).toBe(
      buildEventTriggerFireKey({
        tenantId: fx.tenant,
        workflowId: matchingWf.workflowId,
        eventId: firstOccurrence.event_id,
        payload: { occurrenceId: firstOccurrence.occurrence_id },
      })
    );

    const ticketsAfterFirst = await tenantDb(db, fx.tenant)
      .table('tickets')
      .orderBy('entered_at', 'asc');
    expect(ticketsAfterFirst).toHaveLength(1);
    expect(ticketsAfterFirst[0].client_id).toBe(fx.clientId);
    expect(ticketsAfterFirst[0].title).toBe('[Marketplace opened] missing_evidence');
    const firstTicketAttrs =
      typeof ticketsAfterFirst[0].attributes === 'string'
        ? JSON.parse(ticketsAfterFirst[0].attributes)
        : ticketsAfterFirst[0].attributes;
    expect(firstTicketAttrs?.description).toContain(
      `alga://tenant/${fx.tenant}/marketplace/reconciliation-issues/${firstIssue.issue_id}`
    );
    expect(firstTicketAttrs?.description).toContain(
      `/msp/billing/marketplace/issues/${firstIssue.issue_id}`
    );

    // ── Step 2: Persistent sync + acknowledge + replay/retry + concurrent race ──
    const repeatSync = await syncReconciliationIssuesForBinding(db, fx.tenant, {
      bindingId: fx.binding.binding_id,
      periodStart,
      periodEnd,
      occurredAt: '2026-07-11T09:00:00.000Z',
    });
    expect(repeatSync.openedIssues).toHaveLength(0);
    expect(repeatSync.reopenedIssues).toHaveLength(0);
    expect(repeatSync.refreshedIssues).toHaveLength(1);
    expect(repeatSync.committedOccurrences).toHaveLength(0);

    await acknowledgeReconciliationIssue(db, fx.tenant, {
      issueId: firstIssue.issue_id,
      actor: 'ops-user',
      reason: 'Investigating missing feed',
      occurredAt: '2026-07-11T10:00:00.000Z',
    });

    const repeatSyncWhileAck = await syncReconciliationIssuesForBinding(db, fx.tenant, {
      bindingId: fx.binding.binding_id,
      periodStart,
      periodEnd,
      occurredAt: '2026-07-12T09:00:00.000Z',
    });
    expect(repeatSyncWhileAck.refreshedIssues).toHaveLength(1);
    expect(repeatSyncWhileAck.refreshedIssues[0]!.status).toBe('acknowledged');
    expect(repeatSyncWhileAck.committedOccurrences).toHaveLength(0);

    // Re-running delivery for already-delivered occurrence is a no-op
    const alreadyResult = await deliverMarketplaceWorkflowOccurrence(
      db,
      fx.tenant,
      firstOccurrence.occurrence_id
    );
    expect(alreadyResult.status).toBe('already_delivered');
    expect(alreadyResult.published).toBe(false);

    // Forced redelivery + replaying the same event through the worker dedupes at event ingestion
    const forcedResult = await deliverMarketplaceWorkflowOccurrence(
      db,
      fx.tenant,
      firstOccurrence.occurrence_id,
      { forceRedeliver: true }
    );
    expect(forcedResult.published).toBe(true);
    await processEvent(testState.publishedStreamEvents[testState.publishedStreamEvents.length - 1]!);

    // Even if a duplicate delivery arrived with a brand-new event_id (bypassing
    // workflow_runtime_events event_id dedupe), trigger_fire_key dedupes at run creation!
    const syntheticDuplicateEvent = {
      ...streamEvent1,
      event_id: randomUUID(),
    };
    await processEvent(syntheticDuplicateEvent);

    // Direct concurrent launchPublishedWorkflowRun race on the same triggerFireKey
    const firstPayload = firstOccurrence.payload_snapshot as MarketplaceIssueOpenedEventPayload;
    const raceFireKey = buildEventTriggerFireKey({
      tenantId: fx.tenant,
      workflowId: matchingWf.workflowId,
      eventId: firstOccurrence.event_id,
      payload: firstPayload as unknown as Record<string, unknown>,
    });
    const [raceA, raceB] = await Promise.all([
      launchPublishedWorkflowRun(db, {
        workflowId: matchingWf.workflowId,
        workflowVersion: 1,
        payload: firstPayload as unknown as Record<string, unknown>,
        tenantId: fx.tenant,
        triggerType: 'event',
        triggerFireKey: raceFireKey,
        eventType: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
      }),
      launchPublishedWorkflowRun(db, {
        workflowId: matchingWf.workflowId,
        workflowVersion: 1,
        payload: firstPayload as unknown as Record<string, unknown>,
        tenantId: fx.tenant,
        triggerType: 'event',
        triggerFireKey: raceFireKey,
        eventType: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
      }),
    ]);
    expect(raceA.created).toBe(false);
    expect(raceB.created).toBe(false);
    expect(raceA.runId).toBe(matchingRun1.run_id);
    expect(raceB.runId).toBe(matchingRun1.run_id);

    // Still 1 occurrence, 2 runs (1 per workflow), and STILL 1 ticket!
    expect(
      await listMarketplaceWorkflowOccurrences(db, fx.tenant, {
        issueId: firstIssue.issue_id,
      })
    ).toHaveLength(1);
    expect(await tenantDb(db, fx.tenant).table('workflow_runs')).toHaveLength(2);
    expect(await tenantDb(db, fx.tenant).table('tickets')).toHaveLength(1);

    // ── Step 3: Resolve -> recurrence (`reopened`) -> 2nd occurrence & 2nd ticket ──
    await resolveReconciliationIssue(db, fx.tenant, {
      issueId: firstIssue.issue_id,
      actor: 'ops-user',
      reason: 'Operator marked resolved pending next sync',
      occurredAt: '2026-07-13T09:00:00.000Z',
    });

    const reopenSync = await syncReconciliationIssuesForBinding(db, fx.tenant, {
      bindingId: fx.binding.binding_id,
      periodStart,
      periodEnd,
      occurredAt: '2026-07-14T09:00:00.000Z',
    });
    expect(reopenSync.reopenedIssues).toHaveLength(1);
    expect(reopenSync.committedOccurrences).toHaveLength(1);
    const secondOccurrence = reopenSync.committedOccurrences[0]!;
    expect(secondOccurrence.transition_kind).toBe('reopened');
    expect(secondOccurrence.occurrence_id).not.toBe(firstOccurrence.occurrence_id);
    expect(secondOccurrence.occurrence_key).not.toBe(firstOccurrence.occurrence_key);
    expect(secondOccurrence.event_id).not.toBe(firstOccurrence.event_id);

    const secondDelivery = await deliverPendingMarketplaceWorkflowOccurrences(
      db,
      fx.tenant
    );
    expect(secondDelivery.delivered).toHaveLength(1);
    expect(secondDelivery.delivered[0]!.occurrence_id).toBe(
      secondOccurrence.occurrence_id
    );

    await processEvent(
      testState.publishedStreamEvents[testState.publishedStreamEvents.length - 1]!
    );

    const ticketsAfterReopen = await tenantDb(db, fx.tenant)
      .table('tickets')
      .orderBy('entered_at', 'asc');
    expect(ticketsAfterReopen).toHaveLength(2);
    expect(ticketsAfterReopen.map((t: any) => t.title)).toEqual([
      '[Marketplace opened] missing_evidence',
      '[Marketplace reopened] missing_evidence',
    ]);

    // Also verify operator reopen commits a durable occurrence atomically
    await resolveReconciliationIssue(db, fx.tenant, {
      issueId: firstIssue.issue_id,
      actor: 'ops-user',
      reason: 'Resolve before explicit reopen check',
      occurredAt: '2026-07-15T09:00:00.000Z',
    });
    const operatorReopen = await reopenReconciliationIssue(db, fx.tenant, {
      issueId: firstIssue.issue_id,
      actor: 'ops-user',
      reason: 'Reopened manually by operator',
      occurredAt: '2026-07-15T10:00:00.000Z',
    });
    expect(operatorReopen.committedOccurrence.transition_kind).toBe('reopened');
    expect(
      await listMarketplaceWorkflowOccurrences(db, fx.tenant, {
        issueId: firstIssue.issue_id,
      })
    ).toHaveLength(3);

    // ── Step 4: Authorized record reference resolution & cross-tenant isolation ──
    const resolvedByRef = await resolveAuthorizedMarketplaceIssueReference(
      db,
      fx.tenant,
      firstPayload.recordReference
    );
    expect(resolvedByRef.issue.issue_id).toBe(firstIssue.issue_id);
    expect(resolvedByRef.history.length).toBeGreaterThanOrEqual(4);
    expect(resolvedByRef.recordReference.recordUri).toBe(
      firstPayload.recordReference.recordUri
    );

    const resolvedByUri = await resolveAuthorizedMarketplaceIssueReference(
      db,
      fx.tenant,
      firstPayload.recordReference.recordUri
    );
    expect(resolvedByUri.issue.issue_id).toBe(firstIssue.issue_id);

    await expect(
      resolveAuthorizedMarketplaceIssueReference(
        db,
        otherTenant,
        firstPayload.recordReference
      )
    ).rejects.toMatchObject({ code: 'cross_tenant_forbidden' });

    await expect(
      resolveAuthorizedMarketplaceIssueReference(
        db,
        otherTenant,
        firstPayload.recordReference.recordUri
      )
    ).rejects.toMatchObject({ code: 'cross_tenant_forbidden' });
  });

  it('rolls back issue, history, AND workflow occurrence atomically if transactional hook throws', async () => {
    const fx = await seedTenantTicketingAndContractFixture(db, 'rollback');

    await expect(
      syncReconciliationIssuesForBinding(db, fx.tenant, {
        bindingId: fx.binding.binding_id,
        periodStart: '2026-07-01T00:00:00.000Z',
        periodEnd: '2026-08-01T00:00:00.000Z',
        occurredAt: '2026-07-10T09:00:00.000Z',
        onIssueOpenedTransition: async () => {
          throw new Error('Simulated downstream transactional failure');
        },
      })
    ).rejects.toThrow('Simulated downstream transactional failure');

    expect(
      await tenantDb(db, fx.tenant).table('marketplace_reconciliation_issues')
    ).toHaveLength(0);
    expect(
      await tenantDb(db, fx.tenant).table('marketplace_reconciliation_issue_history')
    ).toHaveLength(0);
    expect(
      await listMarketplaceWorkflowOccurrences(db, fx.tenant)
    ).toHaveLength(0);
  });

  it('hides MARKETPLACE_ISSUE_OPENED in real DB event catalog actions when marketplace-core is OFF and exposes it when ON', async () => {
    const fx = await seedTenantTicketingAndContractFixture(db, 'flag-gate');
    testState.authTenant = fx.tenant;
    testState.authUserId = fx.actorId;

    const {
      buildTriggerForCatalogEvent,
      listEventCatalogOptionsV2Action,
      listEventCatalogWithMetricsAction,
      listSchemaRegistryRefsAction,
    } = await import(
      '../../../../ee/packages/workflows/src/actions/workflow-event-catalog-v2-actions'
    );
    const {
      getEventCatalogEntries,
      getEventCatalogEntryByEventType,
    } = await import('../../../../ee/packages/workflows/src/actions/event-catalog-actions');

    vi.stubEnv('DISABLE_FEATURE_FLAGS', 'false');
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', 'false');
    vi.stubEnv('NEXT_PUBLIC_FORCE_FEATURE_FLAGS', '');
    delete process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;

    // 1. Flag OFF (default): completely hidden across designer, catalog, schema refs, run dialog
    const offOptions = await listEventCatalogOptionsV2Action({
      search: 'MARKETPLACE_ISSUE_OPENED',
      limit: 100,
    });
    expect(offOptions.events).toHaveLength(0);

    const offMetrics = await listEventCatalogWithMetricsAction({
      search: 'MARKETPLACE_ISSUE_OPENED',
      limit: 50,
    });
    expect(offMetrics.events).toHaveLength(0);
    expect(offMetrics.total).toBe(0);

    const offRefs = await listSchemaRegistryRefsAction();
    expect(offRefs.refs).not.toContain(MARKETPLACE_ISSUE_OPENED_SCHEMA_REF);

    const offRunDialogEntries = await getEventCatalogEntries({ limit: 500 });
    expect(
      offRunDialogEntries.some(
        (e: any) => e.event_type === MARKETPLACE_ISSUE_OPENED_EVENT_TYPE
      )
    ).toBe(false);
    expect(
      await getEventCatalogEntryByEventType(MARKETPLACE_ISSUE_OPENED_EVENT_TYPE)
    ).toBeNull();
    await expect(
      buildTriggerForCatalogEvent({ eventName: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE })
    ).rejects.toThrow('Unknown workflow event');

    // 2. Flag ON via server tenant targeting (`FEATURE_FLAG_TENANTS__MARKETPLACE_CORE`)
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', fx.tenant);

    const onOptions = await listEventCatalogOptionsV2Action({
      search: 'MARKETPLACE_ISSUE_OPENED',
      limit: 100,
    });
    expect(onOptions.events).toHaveLength(1);
    expect(onOptions.events[0]).toMatchObject({
      event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
      payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
      payload_schema_ref_status: 'known',
      category: 'Integrations',
    });

    const onMetrics = await listEventCatalogWithMetricsAction({
      search: 'MARKETPLACE_ISSUE_OPENED',
      limit: 50,
    });
    expect(onMetrics.events).toHaveLength(1);
    expect(onMetrics.total).toBe(1);

    const onRefs = await listSchemaRegistryRefsAction();
    expect(onRefs.refs).toContain(MARKETPLACE_ISSUE_OPENED_SCHEMA_REF);

    const onRunDialogEntries = await getEventCatalogEntries({ limit: 500 });
    expect(
      onRunDialogEntries.some(
        (e: any) => e.event_type === MARKETPLACE_ISSUE_OPENED_EVENT_TYPE
      )
    ).toBe(true);
    expect(
      await getEventCatalogEntryByEventType(MARKETPLACE_ISSUE_OPENED_EVENT_TYPE)
    ).toMatchObject({
      event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
      payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
    });

    const builtTrigger = await buildTriggerForCatalogEvent({
      eventName: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
    });
    expect(builtTrigger).toEqual({
      payloadSchemaRef: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
      trigger: { type: 'event', eventName: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE },
      dateSourceId: null,
    });
  });
});
