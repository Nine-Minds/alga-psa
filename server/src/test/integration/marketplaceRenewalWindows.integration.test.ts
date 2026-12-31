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
  type MarketplaceRenewalWindowDueEventPayload,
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
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
  MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
  MarketplaceRenewalWindowError,
  createMarketplaceRenewalWindowRule,
  deliverMarketplaceWorkflowOccurrence,
  evaluateAndDeliverRenewalWindowsForTenant,
  insertMarketplaceConnection,
  insertMarketplaceObservation,
  insertMarketplaceSource,
  listMarketplaceRenewalScanTenants,
  listMarketplaceWorkflowOccurrences,
  marketplaceRenewalWindowTables,
  resolveAuthorizedMarketplaceRenewalReference,
  updateMarketplaceRenewalWindowRuleStatus,
  upsertAccountMapping,
  upsertMarketplaceExternalIdentity,
  upsertSubscriptionMapping,
  type MarketplaceWorkflowOccurrenceRow,
} from '@ee/lib/integrations/marketplace';
import { marketplaceRenewalWindowScanHandler } from '../../lib/jobs/handlers/marketplaceRenewalWindowScanHandler';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T015 — Workflows can trigger ahead of marketplace subscription renewal or
 * cancellation deadlines against real PostgreSQL (plan pl-1c2265e9, slice S15,
 * features F030, F031).
 *
 * Exercises:
 *   1. Populated-DB migration `down -> up -> down -> up` + validation migration,
 *      cross-tenant composite FK isolation (`23503`), CHECK constraints (`23514`),
 *      and partial unique active rule enforcement (`23505`).
 *   2. End-to-end T015 test-clock scenario against real DB & Workflow Runtime v2
 *      using a real published workflow (`control.if` + `notifications.send_in_app`
 *      writing real `internal_notifications` rows):
 *      - Before lead window (`now < scheduledFor` in `America/New_York`): stages
 *        pending occurrence, 0 due deliveries, 0 workflow runs, 0 notifications.
 *      - Cross cancellation-deadline lead window in `America/New_York`: prefers
 *        `cancellation_deadline_at`, delivers 1 occurrence -> 1 workflow run ->
 *        1 real `internal_notifications` row with expected dates and link.
 *      - Repeated sweeps, delivery retries & concurrent `launchPublishedWorkflowRun`
 *        race -> 0 new occurrences, 0 duplicate runs, still 1 notification.
 *      - Downtime catch-up: advance clock past `scheduledFor` while still before
 *        `effectiveDeadlineAt` -> fires 1 catch-up notification (`isCatchUp: true`);
 *        after `effectiveDeadlineAt` passes, expired term fires 0 notifications and
 *        invalidates pending occurrence (`window_expired`).
 *      - Changed term & cancelled term invalidation:
 *        (a) Change cancellation/renewal dates on a staged term -> old pending
 *            occurrence transitions to `invalidated` (`term_changed`) and never
 *            delivers while the new term fires cleanly at its new window.
 *        (b) Cancel/remove a subscription with a pending occurrence -> transitions
 *            to `invalidated` (`subscription_removed` / `term_cancelled`) and never
 *            delivers even after crossing the old window.
 *        (c) Already-delivered occurrence stays immutable (`delivered`) after term
 *            changes/cancellation.
 *      - Renewal-only fallback: `cancellation_deadline_at = null` + `renewal_at != null`
 *        triggers with `deadlineBasis: 'renewal_date_fallback'`, labelled fallback
 *        reason, and expected notification row.
 *   3. Authorized record reference resolution (owning tenant succeeds; cross-tenant
 *      fails fast with `cross_tenant_forbidden`).
 *   4. Real-DB `system_event_catalog` visibility under `marketplace-core` OFF vs ON,
 *      plus `listMarketplaceRenewalScanTenants` and `marketplaceRenewalWindowScanHandler`.
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceRenewalWindows.integration.test.ts --coverage.enabled=false
 */

const testState = vi.hoisted(() => ({
  db: null as Knex | null,
  authTenant: null as string | null,
  authUserId: null as string | null,
  publishedStreamEvents: [] as Array<Record<string, unknown>>,
  temporalStartCount: 0,
  executedRunIds: [] as string[],
  executionErrors: [] as string[],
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

        if (event.eventType === 'MARKETPLACE_RENEWAL_WINDOW_DUE') {
          EventSchemas.MARKETPLACE_RENEWAL_WINDOW_DUE.parse({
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
        try {
          await executePinnedWorkflowRunAgainstDb(params);
        } catch (err) {
          testState.executionErrors.push(
            err instanceof Error ? err.message : String(err)
          );
          throw err;
        }
        return {
          workflowId: `workflow-runtime-v2:run:${params.runId}`,
          firstExecutionRunId: `temporal-exec-${params.runId}`,
        };
      }
    ),
  };
});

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
  '20261218080000_create_marketplace_renewal_window_scheduling.cjs';
const EE_VALIDATE_MIGRATION_FILENAME =
  '20261218080200_validate_marketplace_renewal_window_constraints.cjs';
const CE_CATALOG_MIGRATION_FILENAME =
  '20261218080100_upsert_marketplace_renewal_window_workflow_event.cjs';
const RULES_TABLE = 'marketplace_renewal_window_rules';

const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s15_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s15-migrations-')
  );
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    if (entry.isFile() && entry.name > EE_VALIDATE_MIGRATION_FILENAME) continue;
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

async function setTenantTimezone(conn: Knex, tenant: string, timezone: string): Promise<void> {
  const scoped = tenantDb(conn, tenant);
  const existing = await scoped.table('tenant_settings').first();
  if (existing) {
    const prev =
      typeof existing.settings === 'string'
        ? JSON.parse(existing.settings)
        : (existing.settings ?? {});
    await scoped
      .table('tenant_settings')
      .update({ settings: JSON.stringify({ ...prev, timezone }) });
  } else {
    await scoped.table('tenant_settings').insert({
      tenant,
      settings: JSON.stringify({ timezone }),
    });
  }
}

async function seedTenantMarketplaceFixture(conn: Knex, label: string, timezone = 'America/New_York') {
  const tenant = await createTenant(conn, `S15 ${label} ${randomUUID().slice(0, 6)}`);
  const actorId = await createUser(conn, tenant);
  const clientId = await createClient(conn, tenant, `Acme ${label}`);
  await setTenantTimezone(conn, tenant, timezone);

  const scoped = tenantDb(conn, tenant);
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

  const connection = await insertMarketplaceConnection(conn, tenant, {
    providerKey: 'synthetic-distributor',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Distributor ${label}`,
    credentialSecretRefs: { api_key: `marketplace/${label}/key` },
  });
  const source = await insertMarketplaceSource(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: `acct-${label}`,
    providerNamespace: 'dist-sim',
    readerKind: 'procurement',
    streamKey: 'subscriptions',
    feedMode: 'snapshot',
    removalSemantics: 'complete_snapshot_absence',
  });

  await upsertAccountMapping(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: `acct-${label}`,
    providerNamespace: 'dist-sim',
    scopeKind: 'client',
    clientId,
  });

  return {
    tenant,
    actorId,
    clientId,
    product,
    connection,
    source,
    accountScope: `acct-${label}`,
  };
}

async function seedSubscriptionWithTerm(
  conn: Knex,
  fixture: Awaited<ReturnType<typeof seedTenantMarketplaceFixture>>,
  input: {
    externalId: string;
    displayName: string;
    cancellationDeadlineAt: string | null;
    renewalAt: string | null;
    observedAt: string;
    billingTerm?: string;
    commitmentTerm?: string;
    valueStatus?: 'present' | 'removed' | 'missing';
    payloadMetadata?: Record<string, unknown>;
  }
) {
  const identity = await upsertMarketplaceExternalIdentity(conn, fixture.tenant, {
    connectionId: fixture.connection.connection_id,
    accountScope: fixture.accountScope,
    providerNamespace: 'dist-sim',
    entityFamily: 'subscription_term',
    externalId: input.externalId,
    displayName: input.displayName,
  });

  const subMapping = await upsertSubscriptionMapping(conn, fixture.tenant, {
    connectionId: fixture.connection.connection_id,
    externalIdentityId: identity.identity_id,
    serviceId: fixture.product.serviceId,
    unitOfMeasure: 'seat',
  });

  const obs = await insertMarketplaceObservation(conn, fixture.tenant, {
    connectionId: fixture.connection.connection_id,
    sourceId: fixture.source.source_id,
    identityId: identity.identity_id,
    entityFamily: 'subscription_term',
    measure: 'purchased_seats',
    unit: 'seat',
    quantityValue: '25',
    billingTerm: input.billingTerm ?? 'monthly',
    commitmentTerm: input.commitmentTerm ?? 'P1Y',
    cancellationDeadlineAt: input.cancellationDeadlineAt,
    renewalAt: input.renewalAt,
    effectiveAt: input.observedAt,
    effectiveDateBasis: 'source_effective',
    observedAt: input.observedAt,
    sourceEvidenceRef: `dist:${input.externalId}:${input.observedAt}`,
    contentFingerprint: `fp:${input.externalId}:${input.observedAt}:${randomUUID()}`,
    valueStatus: input.valueStatus ?? 'present',
    completeness: 'complete',
    payloadMetadata: input.payloadMetadata ?? {},
  });

  return { identity, subMapping, observation: obs };
}

async function seedPublishedRenewalNotificationWorkflow(
  conn: Knex,
  input: {
    tenant: string;
    actorId: string;
    name: string;
    conditionExpr: string;
    titleExpr: string;
    bodyExpr: string;
  }
): Promise<{ workflowId: string }> {
  const workflowId = randomUUID();
  const now = new Date().toISOString();
  const trigger = {
    type: 'event',
    eventName: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
  };
  const definitionJson = {
    id: workflowId,
    version: 1,
    name: input.name,
    payloadSchemaRef: MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
    trigger,
    steps: [
      {
        id: 'filter_renewal',
        type: 'control.if',
        condition: { $expr: input.conditionExpr },
        then: [
          {
            id: 'notify_renewal',
            type: 'action.call',
            config: {
              actionId: 'notifications.send_in_app',
              version: 1,
              inputMapping: {
                recipients: { user_ids: [input.actorId] },
                title: { $expr: input.titleExpr },
                body: { $expr: input.bodyExpr },
                severity: 'warning',
                link: { $expr: 'payload.recordReference.appPath' },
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
    description: 'Automated notification ahead of marketplace subscription renewal/cancellation deadlines',
    payload_schema_ref: MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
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

async function dispatchPublishedEventsThroughWorkflowWorker(
  events: Array<Record<string, unknown>>
): Promise<void> {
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
  const worker = new WorkflowRuntimeV2EventStreamWorker('s15-t015-worker', {
    recordLaunch: vi.fn(),
    recordLaunchSkip: vi.fn(),
  } as any);
  for (const event of events) {
    await (worker as unknown as { processEvent: (raw: unknown) => Promise<void> }).processEvent(
      event
    );
  }
}

describeDb('Marketplace renewal-window scheduling & delivery integration (S15 / F030 / T015)', () => {
  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    const adminDb = await createAdminKnex('postgres');
    try {
      await adminDb.raw(`CREATE DATABASE "${databaseName}"`);
    } finally {
      await adminDb.destroy();
    }

    db = await createAdminKnex(databaseName);
    await db.migrate.latest({ directory: mergedMigrationsDir });
    testState.db = db;

    initializeWorkflowRuntimeV2();
    if (!getActionRegistryV2().get('notifications.send_in_app', 1)) {
      const { registerNotificationActions } = await import(
        '../../../../shared/workflow/runtime/actions/businessOperations/notifications'
      );
      registerNotificationActions();
    }
  }, 180_000);

  beforeEach(() => {
    testState.publishedStreamEvents = [];
    testState.temporalStartCount = 0;
    testState.executedRunIds = [];
    testState.executionErrors = [];
  });

  afterEach(() => {
    testState.authTenant = null;
    testState.authUserId = null;
  });

  afterAll(async () => {
    testState.db = null;
    if (db) {
      await db.destroy().catch(() => undefined);
    }
    const adminDb = await createAdminKnex('postgres').catch(() => null);
    if (adminDb) {
      try {
        await adminDb.raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [databaseName]
        );
        await adminDb.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await adminDb.destroy();
      }
    }
    if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('migrates populated DB down -> up -> down -> up and enforces cross-tenant FKs (23503), CHECKs (23514), and active-rule uniqueness (23505)', async () => {
    const req = createRequire(fileURLToPath(import.meta.url));
    const eeMigration = req(
      path.join(repoRoot, 'ee/server/migrations', EE_MIGRATION_FILENAME)
    );
    const eeValidateMigration = req(
      path.join(repoRoot, 'ee/server/migrations', EE_VALIDATE_MIGRATION_FILENAME)
    );
    const ceCatalogMigration = req(
      path.join(repoRoot, 'server/migrations', CE_CATALOG_MIGRATION_FILENAME)
    );

    // 1. Roll back S15 migrations cleanly
    await eeValidateMigration.down(db);
    await eeMigration.down(db);
    await ceCatalogMigration.down(db);
    expect(await db.schema.hasTable(RULES_TABLE)).toBe(false);
    expect(
      await db.schema.hasColumn(
        'marketplace_workflow_occurrences',
        'renewal_window_rule_id'
      )
    ).toBe(false);
    expect(
      await db('system_event_catalog')
        .where({ event_type: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE })
        .first()
    ).toBeUndefined();

    // 2. Populate parent tables on pre-S15 DB
    const fxA = await seedTenantMarketplaceFixture(db, 'mig-a');
    const fxB = await seedTenantMarketplaceFixture(db, 'mig-b');

    // 3. Re-apply S15 migrations on populated DB and verify down -> up roundtrip
    await eeMigration.up(db);
    await eeValidateMigration.up(db);
    await ceCatalogMigration.up(db);
    expect(await db.schema.hasTable(RULES_TABLE)).toBe(true);
    expect(
      await db.schema.hasColumn(
        'marketplace_workflow_occurrences',
        'renewal_window_rule_id'
      )
    ).toBe(true);

    await eeMigration.down(db);
    expect(await db.schema.hasTable(RULES_TABLE)).toBe(false);
    await eeMigration.up(db);
    await eeValidateMigration.up(db);
    expect(await db.schema.hasTable(RULES_TABLE)).toBe(true);

    const catalogRow = await db('system_event_catalog')
      .where({ event_type: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE })
      .first();
    expect(catalogRow).toMatchObject({
      event_type: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
      payload_schema_ref: MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
      category: 'Integrations',
    });

    // 4. Cross-tenant composite FK rejection (23503)
    await expect(
      marketplaceRenewalWindowTables(db, fxB.tenant).rules().insert({
        tenant: fxB.tenant,
        scope_kind: 'connection',
        connection_id: fxA.connection.connection_id, // belongs to fxA!
        lead_days: 30,
        local_trigger_time: '00:00',
        status: 'active',
      } as any)
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // 5. Scope coherence CHECK constraint rejection (23514)
    await expect(
      marketplaceRenewalWindowTables(db, fxA.tenant).rules().insert({
        tenant: fxA.tenant,
        scope_kind: 'tenant',
        connection_id: fxA.connection.connection_id, // invalid for scope_kind='tenant'
        lead_days: 15,
        local_trigger_time: '00:00',
        status: 'active',
      } as any)
    ).rejects.toMatchObject(sqlstate(CHECK_VIOLATION));

    // 6. Partial unique index rejects duplicate active rule for same scope + lead_days (23505)
    const rule1 = await createMarketplaceRenewalWindowRule(db, fxA.tenant, {
      scopeKind: 'connection',
      connectionId: fxA.connection.connection_id,
      leadDays: 30,
    });
    await expect(
      marketplaceRenewalWindowTables(db, fxA.tenant).rules().insert({
        tenant: fxA.tenant,
        scope_kind: 'connection',
        connection_id: fxA.connection.connection_id,
        lead_days: 30,
        local_trigger_time: '00:00',
        status: 'active',
      } as any)
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    // Disabling rule1 allows a fresh active rule with the same lead_days
    await updateMarketplaceRenewalWindowRuleStatus(
      db,
      fxA.tenant,
      rule1.rule_id,
      'disabled'
    );
    const rule2 = await createMarketplaceRenewalWindowRule(db, fxA.tenant, {
      scopeKind: 'connection',
      connectionId: fxA.connection.connection_id,
      leadDays: 30,
    });
    expect(rule2.status).toBe('active');
  });

  it('T015: drives test clock across cancellation window (non-UTC tz), downtime catch-up, expiry, term change/cancel invalidation, renewal-only fallback, and retry-safe workflow notifications', async () => {
    const fx = await seedTenantMarketplaceFixture(db, 't015', 'America/New_York');
    const otherTenant = await createTenant(db, `S15 Isolation ${randomUUID().slice(0, 6)}`);

    // Publish a real workflow triggered by MARKETPLACE_RENEWAL_WINDOW_DUE sending
    // an in-app notification for every 14-day lead-window trigger.
    const matchingWf = await seedPublishedRenewalNotificationWorkflow(db, {
      tenant: fx.tenant,
      actorId: fx.actorId,
      name: 'Marketplace Renewal Window -> Notify Account Manager',
      conditionExpr: "payload.leadWindowDays = 14 and payload.providerKey = 'synthetic-distributor'",
      titleExpr:
        "'Renewal window (' & payload.deadlineBasis & '): ' & payload.externalSubscriptionId",
      bodyExpr:
        "'Deadline ' & payload.effectiveDeadlineLocalDate & ' (' & payload.businessTimezone & ') catchUp=' & (payload.isCatchUp ? 'true' : 'false') & ' | ' & payload.reason",
    });

    // Non-matching workflow (30-day filter) verifies zero spurious runs.
    await seedPublishedRenewalNotificationWorkflow(db, {
      tenant: fx.tenant,
      actorId: fx.actorId,
      name: 'Marketplace 30-Day Only Workflow',
      conditionExpr: 'payload.leadWindowDays = 30',
      titleExpr: "'Should not fire'",
      bodyExpr: "'Should not fire'",
    });

    // Create a 14-day tenant-scoped renewal window rule (inherits tenant America/New_York tz).
    const rule14 = await createMarketplaceRenewalWindowRule(db, fx.tenant, {
      scopeKind: 'tenant',
      leadDays: 14,
      localTriggerTime: '00:00',
      name: '14-day renewal notice',
    });

    // Subscription 1 (Cancellation deadline preferred over renewal date):
    // cancellation_deadline_at = 2026-07-25T03:00:00Z -> 2026-07-24 23:00 EDT (America/New_York)!
    // 14-day lead window opens on 2026-07-10 00:00 EDT = 2026-07-10T04:00:00.000Z.
    const subCancelPref = await seedSubscriptionWithTerm(db, fx, {
      externalId: 'sub-cancel-pref-001',
      displayName: 'M365 E3 Cancellation Window',
      cancellationDeadlineAt: '2026-07-25T03:00:00.000Z',
      renewalAt: '2026-08-01T04:00:00.000Z',
      observedAt: '2026-07-01T12:00:00.000Z',
    });

    // ── Step 1: Before lead window (2026-07-10T03:30:00Z = July 9 23:30 EDT) ──
    const beforeRes = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-07-10T03:30:00.000Z',
      externalIdentityIds: [subCancelPref.identity.identity_id],
    });
    expect(beforeRes.stagedPending).toHaveLength(1);
    expect(beforeRes.dueOccurrences).toHaveLength(0);
    expect(beforeRes.deliveredOccurrences).toHaveLength(0);
    expect(testState.publishedStreamEvents).toHaveLength(0);

    // Direct delivery attempt before scheduled_for must refuse (not_yet_due)
    const earlyDirect = await deliverMarketplaceWorkflowOccurrence(
      db,
      fx.tenant,
      beforeRes.stagedPending[0]!.occurrence_id,
      { now: '2026-07-10T03:30:00.000Z' }
    );
    expect(earlyDirect.status).toBe('not_yet_due');
    expect(earlyDirect.published).toBe(false);

    // ── Step 2: Cross cancellation-deadline lead window in America/New_York ──
    const openRes = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-07-10T04:05:00.000Z', // 00:05 EDT on July 10
      externalIdentityIds: [subCancelPref.identity.identity_id],
    });
    expect(openRes.dueOccurrences).toHaveLength(1);
    expect(openRes.deliveredOccurrences).toHaveLength(1);
    expect(openRes.failedDeliveries).toHaveLength(0);
    expect(testState.publishedStreamEvents).toHaveLength(1);

    const emittedCancelEvent = testState.publishedStreamEvents[0]!;
    await dispatchPublishedEventsThroughWorkflowWorker([emittedCancelEvent]);
    expect(testState.executionErrors).toEqual([]);

    const notifsAfterStep2 = await tenantDb(db, fx.tenant)
      .table('internal_notifications')
      .orderBy('created_at', 'asc');
    expect(notifsAfterStep2).toHaveLength(1);
    expect(notifsAfterStep2[0].title).toBe(
      'Renewal window (cancellation_deadline): sub-cancel-pref-001'
    );
    expect(notifsAfterStep2[0].message).toContain('Deadline 2026-07-24 (America/New_York)');
    expect(notifsAfterStep2[0].message).toContain('catchUp=false');
    expect(notifsAfterStep2[0].link).toBe(
      `/msp/billing/marketplace/subscriptions/${subCancelPref.identity.identity_id}`
    );

    const firstDeliveredOcc = openRes.deliveredOccurrences[0]!;
    expect(firstDeliveredOcc.delivery_status).toBe('delivered');
    const firstPayload = firstDeliveredOcc.payload_snapshot as MarketplaceRenewalWindowDueEventPayload;
    expect(firstPayload.deadlineBasis).toBe('cancellation_deadline');
    expect(firstPayload.cancellationDeadlineAt).toBe('2026-07-25T03:00:00.000Z');
    expect(firstPayload.renewalAt).toBe('2026-08-01T04:00:00.000Z');
    expect(firstPayload.clientId).toBe(fx.clientId);
    expect(firstPayload.attributionScope).toBe('client');

    // ── Step 3: Repeated sweeps, forced redelivery & concurrent launch race ──
    testState.publishedStreamEvents = [];
    const repeatRes = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-07-11T12:00:00.000Z',
      externalIdentityIds: [subCancelPref.identity.identity_id],
    });
    expect(repeatRes.createdOccurrences).toHaveLength(0);
    expect(repeatRes.deliveredOccurrences).toHaveLength(0);
    expect(testState.publishedStreamEvents).toHaveLength(0);

    // Forced redelivery reuses exact event_id / occurrenceId -> deduplicated at worker & launcher
    await deliverMarketplaceWorkflowOccurrence(
      db,
      fx.tenant,
      firstDeliveredOcc.occurrence_id,
      { forceRedeliver: true, now: '2026-07-11T12:00:00.000Z' }
    );
    expect(testState.publishedStreamEvents).toHaveLength(1);
    await dispatchPublishedEventsThroughWorkflowWorker(testState.publishedStreamEvents);

    // Concurrent launchPublishedWorkflowRun race with same triggerFireKey
    const fireKey = buildEventTriggerFireKey({
      tenantId: fx.tenant,
      workflowId: matchingWf.workflowId,
      eventId: firstDeliveredOcc.event_id,
      payload: firstPayload as unknown as Record<string, unknown>,
    });
    const raceResults = await Promise.all([
      launchPublishedWorkflowRun(db, {
        tenantId: fx.tenant,
        workflowId: matchingWf.workflowId,
        workflowVersion: 1,
        payload: firstPayload as unknown as Record<string, unknown>,
        triggerType: 'event',
        triggerFireKey: fireKey,
        eventType: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
      }),
      launchPublishedWorkflowRun(db, {
        tenantId: fx.tenant,
        workflowId: matchingWf.workflowId,
        workflowVersion: 1,
        payload: firstPayload as unknown as Record<string, unknown>,
        triggerType: 'event',
        triggerFireKey: fireKey,
        eventType: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
      }),
    ]);
    expect(raceResults.every((r) => r.created === false)).toBe(true);

    // Still exactly 1 notification for sub-cancel-pref-001
    const notifsAfterRetry = await tenantDb(db, fx.tenant).table('internal_notifications');
    expect(notifsAfterRetry).toHaveLength(1);

    // ── Step 4: Downtime catch-up (missed window still actionable) & Expiry ──
    testState.publishedStreamEvents = [];
    // Subscription 2: cancellation deadline 2026-08-20T23:59:59Z (2026-08-20 EDT)
    // 14-day window opens 2026-08-06T04:00:00Z. Simulate downtime until 2026-08-09T16:00:00Z!
    const subCatchUp = await seedSubscriptionWithTerm(db, fx, {
      externalId: 'sub-catchup-002',
      displayName: 'M365 E5 Catch-Up',
      cancellationDeadlineAt: '2026-08-20T23:59:59.000Z',
      renewalAt: '2026-08-27T23:59:59.000Z',
      observedAt: '2026-07-01T12:00:00.000Z',
    });

    const catchUpRes = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-08-09T16:00:00.000Z', // 3 days late, still 11 days before deadline!
      externalIdentityIds: [subCatchUp.identity.identity_id],
    });
    expect(catchUpRes.deliveredOccurrences).toHaveLength(1);
    const catchUpPayload = catchUpRes.deliveredOccurrences[0]!
      .payload_snapshot as MarketplaceRenewalWindowDueEventPayload;
    expect(catchUpPayload.isCatchUp).toBe(true);
    expect(testState.publishedStreamEvents).toHaveLength(1);
    await dispatchPublishedEventsThroughWorkflowWorker(testState.publishedStreamEvents);

    const catchUpNotifs = await tenantDb(db, fx.tenant)
      .table('internal_notifications')
      .where('title', 'like', '%sub-catchup-002%');
    expect(catchUpNotifs).toHaveLength(1);
    expect(catchUpNotifs[0].message).toContain('catchUp=true');

    // Subscription 3 (Expired past deadline): stage before window, then jump clock past deadline -> invalidated (window_expired), 0 notifications!
    testState.publishedStreamEvents = [];
    const subExpired = await seedSubscriptionWithTerm(db, fx, {
      externalId: 'sub-expired-003',
      displayName: 'Expired Subscription',
      cancellationDeadlineAt: '2026-07-15T23:59:59.000Z',
      renewalAt: '2026-07-22T23:59:59.000Z',
      observedAt: '2026-06-20T12:00:00.000Z',
    });
    const stageExpRes = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-06-25T12:00:00.000Z', // before 2026-07-01 window
      externalIdentityIds: [subExpired.identity.identity_id],
    });
    expect(stageExpRes.stagedPending).toHaveLength(1);
    const expiredOccId = stageExpRes.stagedPending[0]!.occurrence_id;

    // Jump clock past deadline (2026-07-16T05:00:00Z)
    const afterExpRes = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-07-16T05:00:00.000Z',
      externalIdentityIds: [subExpired.identity.identity_id],
    });
    expect(afterExpRes.deliveredOccurrences).toHaveLength(0);
    expect(afterExpRes.skippedExpired).toBe(1);
    expect(afterExpRes.invalidatedOccurrences).toHaveLength(1);
    expect(afterExpRes.invalidatedOccurrences[0]!.occurrence_id).toBe(expiredOccId);
    expect(afterExpRes.invalidatedOccurrences[0]!.delivery_status).toBe('invalidated');
    expect(afterExpRes.invalidatedOccurrences[0]!.invalidation_reason).toBe('window_expired');
    expect(testState.publishedStreamEvents).toHaveLength(0);

    // ── Step 5a: Changed term invalidates old pending occurrence & schedules new term ──
    testState.publishedStreamEvents = [];
    const subChanged = await seedSubscriptionWithTerm(db, fx, {
      externalId: 'sub-changed-004',
      displayName: 'Changed Term Subscription',
      cancellationDeadlineAt: '2026-09-20T23:59:59.000Z', // window opens 2026-09-06T04:00Z
      renewalAt: '2026-09-27T23:59:59.000Z',
      observedAt: '2026-08-01T12:00:00.000Z',
    });
    const stagedChanged = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-08-15T12:00:00.000Z',
      externalIdentityIds: [subChanged.identity.identity_id],
    });
    expect(stagedChanged.stagedPending).toHaveLength(1);
    const oldTermOccId = stagedChanged.stagedPending[0]!.occurrence_id;

    // Term dates shift out to 2026-10-20 (new window opens 2026-10-06T04:00Z)
    await insertMarketplaceObservation(db, fx.tenant, {
      connectionId: fx.connection.connection_id,
      sourceId: fx.source.source_id,
      identityId: subChanged.identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '25',
      billingTerm: 'monthly',
      commitmentTerm: 'P1Y',
      cancellationDeadlineAt: '2026-10-20T23:59:59.000Z',
      renewalAt: '2026-10-27T23:59:59.000Z',
      effectiveAt: '2026-08-20T12:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-08-20T12:00:00.000Z',
      sourceEvidenceRef: 'dist:sub-changed-004:term-b',
      contentFingerprint: `fp:sub-changed-004:term-b:${randomUUID()}`,
      valueStatus: 'present',
      completeness: 'complete',
    });

    // Sweep on old window date (2026-09-07): old occurrence invalidated (`term_changed`), new term is still upcoming!
    const oldWindowSweep = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-09-07T12:00:00.000Z',
      externalIdentityIds: [subChanged.identity.identity_id],
    });
    expect(oldWindowSweep.deliveredOccurrences).toHaveLength(0);
    expect(oldWindowSweep.invalidatedOccurrences).toHaveLength(1);
    expect(oldWindowSweep.invalidatedOccurrences[0]!.occurrence_id).toBe(oldTermOccId);
    expect(oldWindowSweep.invalidatedOccurrences[0]!.invalidation_reason).toBe('term_changed');
    expect(oldWindowSweep.stagedPending).toHaveLength(1);
    expect(oldWindowSweep.stagedPending[0]!.occurrence_id).not.toBe(oldTermOccId);

    // Direct delivery on invalidated old occurrence is refused
    const directInvalid = await deliverMarketplaceWorkflowOccurrence(
      db,
      fx.tenant,
      oldTermOccId,
      { now: '2026-09-07T12:00:00.000Z' }
    );
    expect(directInvalid.status).toBe('invalidated');
    expect(directInvalid.published).toBe(false);

    // Advance clock to new window (2026-10-06T04:05:00Z): fires cleanly once!
    const newWindowSweep = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-10-06T04:05:00.000Z',
      externalIdentityIds: [subChanged.identity.identity_id],
    });
    expect(newWindowSweep.deliveredOccurrences).toHaveLength(1);
    await dispatchPublishedEventsThroughWorkflowWorker(testState.publishedStreamEvents);
    const changedNotifs = await tenantDb(db, fx.tenant)
      .table('internal_notifications')
      .where('title', 'like', '%sub-changed-004%');
    expect(changedNotifs).toHaveLength(1);
    expect(changedNotifs[0].message).toContain('Deadline 2026-10-20 (America/New_York)');

    // ── Step 5b: Cancelled / removed subscription invalidates pending occurrence ──
    testState.publishedStreamEvents = [];
    const subCancelled = await seedSubscriptionWithTerm(db, fx, {
      externalId: 'sub-cancelled-005',
      displayName: 'Cancelled Subscription',
      cancellationDeadlineAt: '2026-11-20T23:59:59.000Z',
      renewalAt: '2026-11-27T23:59:59.000Z',
      observedAt: '2026-10-01T12:00:00.000Z',
    });
    const stagedCancel = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-10-15T12:00:00.000Z',
      externalIdentityIds: [subCancelled.identity.identity_id],
    });
    expect(stagedCancel.stagedPending).toHaveLength(1);
    const cancelOccId = stagedCancel.stagedPending[0]!.occurrence_id;

    // Cancel subscription via observation with value_status='removed'
    await insertMarketplaceObservation(db, fx.tenant, {
      connectionId: fx.connection.connection_id,
      sourceId: fx.source.source_id,
      identityId: subCancelled.identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: null,
      cancellationDeadlineAt: null,
      renewalAt: null,
      effectiveAt: '2026-10-20T12:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-10-20T12:00:00.000Z',
      sourceEvidenceRef: 'dist:sub-cancelled-005:removed',
      contentFingerprint: `fp:sub-cancelled-005:removed:${randomUUID()}`,
      valueStatus: 'removed',
      completeness: 'complete',
    });

    // Sweep after crossing the old window (2026-11-07) -> invalidated, never delivered
    const cancelSweep = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-11-07T12:00:00.000Z',
      externalIdentityIds: [subCancelled.identity.identity_id],
    });
    expect(cancelSweep.deliveredOccurrences).toHaveLength(0);
    expect(cancelSweep.invalidatedOccurrences).toHaveLength(1);
    expect(cancelSweep.invalidatedOccurrences[0]!.occurrence_id).toBe(cancelOccId);
    expect(cancelSweep.invalidatedOccurrences[0]!.invalidation_reason).toBe(
      'subscription_removed'
    );
    expect(testState.publishedStreamEvents).toHaveLength(0);

    // ── Step 5c: Already-delivered occurrence stays immutable after later cancellation ──
    await insertMarketplaceObservation(db, fx.tenant, {
      connectionId: fx.connection.connection_id,
      sourceId: fx.source.source_id,
      identityId: subCancelPref.identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: null,
      cancellationDeadlineAt: null,
      renewalAt: null,
      effectiveAt: '2026-07-15T12:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-07-15T12:00:00.000Z',
      sourceEvidenceRef: 'dist:sub-cancel-pref-001:cancelled-later',
      contentFingerprint: `fp:sub-cancel-pref-001:cancelled-later:${randomUUID()}`,
      valueStatus: 'removed',
      completeness: 'complete',
    });
    await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-07-16T12:00:00.000Z',
      externalIdentityIds: [subCancelPref.identity.identity_id],
    });
    const occHistory = await listMarketplaceWorkflowOccurrences(db, fx.tenant, {
      occurrenceKind: 'renewal_window',
      externalIdentityId: subCancelPref.identity.identity_id,
    });
    expect(occHistory).toHaveLength(1);
    expect(occHistory[0]!.delivery_status).toBe('delivered');
    expect(occHistory[0]!.invalidated_at).toBeNull();

    // ── Step 6: Renewal-only fallback (cancellation_deadline_at = null) ──
    testState.publishedStreamEvents = [];
    const subRenewalOnly = await seedSubscriptionWithTerm(db, fx, {
      externalId: 'sub-renewal-only-006',
      displayName: 'Adobe Creative Cloud Renewal Only',
      cancellationDeadlineAt: null,
      renewalAt: '2026-12-15T18:00:00.000Z', // 2026-12-15 EST; 14-day window = 2026-12-01 00:00 EST = 2026-12-01T05:00:00Z
      observedAt: '2026-11-01T12:00:00.000Z',
    });

    const fallbackRes = await evaluateAndDeliverRenewalWindowsForTenant(db, fx.tenant, {
      now: '2026-12-01T05:05:00.000Z',
      externalIdentityIds: [subRenewalOnly.identity.identity_id],
    });
    expect(fallbackRes.deliveredOccurrences).toHaveLength(1);
    const fbPayload = fallbackRes.deliveredOccurrences[0]!
      .payload_snapshot as MarketplaceRenewalWindowDueEventPayload;
    expect(fbPayload.deadlineBasis).toBe('renewal_date_fallback');
    expect(fbPayload.cancellationDeadlineAt).toBeNull();
    expect(fbPayload.renewalAt).toBe('2026-12-15T18:00:00.000Z');
    expect(fbPayload.effectiveDeadlineAt).toBe('2026-12-15T18:00:00.000Z');
    expect(fbPayload.reason.toLowerCase()).toContain('fallback');

    await dispatchPublishedEventsThroughWorkflowWorker(testState.publishedStreamEvents);
    const fallbackNotifs = await tenantDb(db, fx.tenant)
      .table('internal_notifications')
      .where('title', 'like', '%sub-renewal-only-006%');
    expect(fallbackNotifs).toHaveLength(1);
    expect(fallbackNotifs[0].title).toBe(
      'Renewal window (renewal_date_fallback): sub-renewal-only-006'
    );
    expect(fallbackNotifs[0].message.toLowerCase()).toContain('fallback');

    // ── Step 7: Authorized record reference resolution & cross-tenant isolation ──
    const resolvedOwn = await resolveAuthorizedMarketplaceRenewalReference(
      db,
      fx.tenant,
      fbPayload.recordReference
    );
    expect(resolvedOwn.deadlineBasis).toBe('renewal_date_fallback');
    expect(resolvedOwn.attributionScope).toBe('client');
    expect(resolvedOwn.recordReference.clientId).toBe(fx.clientId);
    expect(resolvedOwn.recordReference.externalIdentityId).toBe(
      subRenewalOnly.identity.identity_id
    );

    const resolvedOwnByUri = await resolveAuthorizedMarketplaceRenewalReference(
      db,
      fx.tenant,
      fbPayload.recordReference.recordUri
    );
    expect(resolvedOwnByUri.recordReference.externalIdentityId).toBe(
      subRenewalOnly.identity.identity_id
    );

    await expect(
      resolveAuthorizedMarketplaceRenewalReference(
        db,
        otherTenant,
        fbPayload.recordReference
      )
    ).rejects.toMatchObject({ code: 'cross_tenant_forbidden' });

    // Confirm tenant selector & background scan handler see fx.tenant (active rule) and NOT otherTenant
    const scanTenants = await listMarketplaceRenewalScanTenants(tenantDb(db, fx.tenant));
    expect(scanTenants.map((r) => r.tenant)).toContain(fx.tenant);
    expect(scanTenants.map((r) => r.tenant)).not.toContain(otherTenant);

    const prevEdition = process.env.EDITION;
    try {
      process.env.EDITION = 'enterprise';
      const handlerResult = await marketplaceRenewalWindowScanHandler(
        { tenantId: fx.tenant, now: '2026-12-01T05:10:00.000Z' },
        { conn: db }
      );
      expect(handlerResult).not.toBeNull();
      // Already delivered -> 0 duplicate deliveries
      expect(handlerResult!.deliveredOccurrences).toHaveLength(0);
    } finally {
      if (prevEdition === undefined) delete process.env.EDITION;
      else process.env.EDITION = prevEdition;
    }

    // Verify rule_id link on occurrences
    const ruleOccs = await listMarketplaceWorkflowOccurrences(db, fx.tenant, {
      occurrenceKind: 'renewal_window',
      renewalWindowRuleId: rule14.rule_id,
    });
    expect(ruleOccs.length).toBeGreaterThanOrEqual(5);
  });

  it('refreshes scheduled_for and attribution on staged pending occurrences across timezone changes, detects multi-measure lifecycleStatus=revoked cancellation, and invalidates direct delivery on inactive connection/source', async () => {
    // (a) Timezone & attribution refresh on staged pending occurrences (both upcoming & direct-to-due)
    const fxTz = await seedTenantMarketplaceFixture(db, 'tz-refresh', 'UTC');
    // Remove initial account mapping so the subscription starts unattributed
    await tenantDb(db, fxTz.tenant)
      .table('marketplace_account_mappings')
      .where({ connection_id: fxTz.connection.connection_id })
      .del();

    await createMarketplaceRenewalWindowRule(db, fxTz.tenant, {
      scopeKind: 'tenant',
      leadDays: 14,
      localTriggerTime: '00:00',
      name: '14-day TZ refresh rule',
    });

    // 2026-07-20T06:00:00Z is 2026-07-20 in BOTH UTC and Pacific/Auckland (+12 NZST),
    // so effectiveDeadlineLocalDate & occurrence_key stay identical while scheduled_for
    // shifts 12 hours earlier (2026-07-06T00:00:00Z -> 2026-07-05T12:00:00Z).
    const subTzUpcoming = await seedSubscriptionWithTerm(db, fxTz, {
      externalId: 'sub-tz-upcoming-001',
      displayName: 'TZ Refresh Upcoming',
      cancellationDeadlineAt: '2026-07-20T06:00:00.000Z',
      renewalAt: '2026-07-27T06:00:00.000Z',
      observedAt: '2026-07-01T00:00:00.000Z',
    });
    const subTzDirectDue = await seedSubscriptionWithTerm(db, fxTz, {
      externalId: 'sub-tz-direct-due-002',
      displayName: 'TZ Refresh Direct Due',
      cancellationDeadlineAt: '2026-07-20T06:00:00.000Z',
      renewalAt: '2026-07-27T06:00:00.000Z',
      observedAt: '2026-07-01T00:00:00.000Z',
    });

    // Stage both under UTC at 2026-07-04T12:00:00Z
    const stagedUtc = await evaluateAndDeliverRenewalWindowsForTenant(db, fxTz.tenant, {
      now: '2026-07-04T12:00:00.000Z',
    });
    expect(stagedUtc.stagedPending).toHaveLength(2);
    for (const row of stagedUtc.stagedPending) {
      expect(new Date(row.scheduled_for!).toISOString()).toBe('2026-07-06T00:00:00.000Z');
      expect(row.client_id).toBeNull();
    }

    // Switch tenant timezone to Pacific/Auckland AND add client account attribution
    await setTenantTimezone(db, fxTz.tenant, 'Pacific/Auckland');
    await upsertAccountMapping(db, fxTz.tenant, {
      connectionId: fxTz.connection.connection_id,
      accountScope: fxTz.accountScope,
      providerNamespace: 'dist-sim',
      scopeKind: 'client',
      clientId: fxTz.clientId,
    });

    // First sub: sweep while STILL upcoming under Pacific/Auckland (2026-07-05T06:00:00Z < 12:00:00Z)
    const refreshedUpcoming = await evaluateAndDeliverRenewalWindowsForTenant(
      db,
      fxTz.tenant,
      {
        now: '2026-07-05T06:00:00.000Z',
        externalIdentityIds: [subTzUpcoming.identity.identity_id],
      }
    );
    expect(refreshedUpcoming.stagedPending).toHaveLength(1);
    expect(refreshedUpcoming.deliveredOccurrences).toHaveLength(0);
    expect(
      new Date(refreshedUpcoming.stagedPending[0]!.scheduled_for!).toISOString()
    ).toBe('2026-07-05T12:00:00.000Z');
    expect(refreshedUpcoming.stagedPending[0]!.client_id).toBe(fxTz.clientId);
    const upcomingSnap = refreshedUpcoming.stagedPending[0]!
      .payload_snapshot as MarketplaceRenewalWindowDueEventPayload;
    expect(upcomingSnap.businessTimezone).toBe('Pacific/Auckland');
    expect(upcomingSnap.attributionScope).toBe('client');
    expect(upcomingSnap.clientId).toBe(fxTz.clientId);

    // Advance to 2026-07-05T12:05:00Z (due under Pacific/Auckland, 12h BEFORE old UTC scheduled_for!)
    // Both subTzUpcoming (refreshed while upcoming) AND subTzDirectDue (jumped directly from UTC staged -> NZST due) must deliver!
    const deliveredNz = await evaluateAndDeliverRenewalWindowsForTenant(db, fxTz.tenant, {
      now: '2026-07-05T12:05:00.000Z',
    });
    expect(deliveredNz.deliveredOccurrences).toHaveLength(2);
    expect(deliveredNz.failedDeliveries).toHaveLength(0);
    for (const occ of deliveredNz.deliveredOccurrences) {
      expect(new Date(occ.scheduled_for!).toISOString()).toBe('2026-07-05T12:00:00.000Z');
      expect(occ.client_id).toBe(fxTz.clientId);
      const snap = occ.payload_snapshot as MarketplaceRenewalWindowDueEventPayload;
      expect(snap.businessTimezone).toBe('Pacific/Auckland');
      expect(snap.isCatchUp).toBe(false);
      expect(snap.clientId).toBe(fxTz.clientId);
    }

    // (b) Multi-measure cancellation via lifecycleStatus: 'revoked' invalidates pending work
    const subMultiMeasure = await seedSubscriptionWithTerm(db, fxTz, {
      externalId: 'sub-revoked-lifecycle-003',
      displayName: 'Multi-Measure Revoked Subscription',
      cancellationDeadlineAt: '2026-09-20T06:00:00.000Z',
      renewalAt: '2026-09-27T06:00:00.000Z',
      observedAt: '2026-08-01T00:00:00.000Z',
    });
    const stagedRevoked = await evaluateAndDeliverRenewalWindowsForTenant(db, fxTz.tenant, {
      now: '2026-08-10T00:00:00.000Z',
      externalIdentityIds: [subMultiMeasure.identity.identity_id],
    });
    expect(stagedRevoked.stagedPending).toHaveLength(1);
    const revokedOccId = stagedRevoked.stagedPending[0]!.occurrence_id;

    // Emit a separate measure observation carrying lifecycleStatus: 'revoked'
    await insertMarketplaceObservation(db, fxTz.tenant, {
      connectionId: fxTz.connection.connection_id,
      sourceId: fxTz.source.source_id,
      identityId: subMultiMeasure.identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'subscription_lifecycle',
      unit: 'state',
      quantityValue: null,
      cancellationDeadlineAt: null,
      renewalAt: null,
      effectiveAt: '2026-08-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-08-15T00:00:00.000Z',
      sourceEvidenceRef: 'dist:sub-revoked-lifecycle-003:revoked',
      contentFingerprint: `fp:revoked:${randomUUID()}`,
      valueStatus: 'present',
      completeness: 'complete',
      payloadMetadata: { lifecycleStatus: 'revoked' },
    });

    const afterRevoked = await evaluateAndDeliverRenewalWindowsForTenant(db, fxTz.tenant, {
      now: '2026-09-07T00:00:00.000Z',
      externalIdentityIds: [subMultiMeasure.identity.identity_id],
    });
    expect(afterRevoked.deliveredOccurrences).toHaveLength(0);
    expect(afterRevoked.invalidatedOccurrences).toHaveLength(1);
    expect(afterRevoked.invalidatedOccurrences[0]!.occurrence_id).toBe(revokedOccId);
    expect(afterRevoked.invalidatedOccurrences[0]!.delivery_status).toBe('invalidated');
    expect(afterRevoked.invalidatedOccurrences[0]!.invalidation_reason).toBe('term_cancelled');

    // (c) Direct delivery refuses and invalidates (`source_inactive`) when source or connection is disabled
    // Case 1: disabled source
    const fxSrc = await seedTenantMarketplaceFixture(db, 'inactive-src', 'UTC');
    await createMarketplaceRenewalWindowRule(db, fxSrc.tenant, {
      scopeKind: 'tenant',
      leadDays: 14,
      localTriggerTime: '00:00',
    });
    const subInactiveSrc = await seedSubscriptionWithTerm(db, fxSrc, {
      externalId: 'sub-inactive-src-001',
      displayName: 'Inactive Source Sub',
      cancellationDeadlineAt: '2026-10-20T12:00:00.000Z',
      renewalAt: '2026-10-27T12:00:00.000Z',
      observedAt: '2026-09-01T00:00:00.000Z',
    });
    const stagedSrc = await evaluateAndDeliverRenewalWindowsForTenant(db, fxSrc.tenant, {
      now: '2026-09-15T00:00:00.000Z',
      externalIdentityIds: [subInactiveSrc.identity.identity_id],
    });
    expect(stagedSrc.stagedPending).toHaveLength(1);
    const srcOccId = stagedSrc.stagedPending[0]!.occurrence_id;

    // Disable source without running evaluator, then invoke direct delivery at due time
    await tenantDb(db, fxSrc.tenant)
      .table('marketplace_sources')
      .where({
        connection_id: fxSrc.connection.connection_id,
        source_id: fxSrc.source.source_id,
      })
      .update({ status: 'disabled' });

    testState.publishedStreamEvents = [];
    const directSrcResult = await deliverMarketplaceWorkflowOccurrence(
      db,
      fxSrc.tenant,
      srcOccId,
      { now: '2026-10-06T01:00:00.000Z' }
    );
    expect(directSrcResult.status).toBe('invalidated');
    expect(directSrcResult.published).toBe(false);
    expect(directSrcResult.occurrence.delivery_status).toBe('invalidated');
    expect(directSrcResult.occurrence.invalidation_reason).toBe('source_inactive');
    expect(testState.publishedStreamEvents).toHaveLength(0);

    // Case 2: disabled connection
    const fxConn = await seedTenantMarketplaceFixture(db, 'inactive-conn', 'UTC');
    await createMarketplaceRenewalWindowRule(db, fxConn.tenant, {
      scopeKind: 'tenant',
      leadDays: 14,
      localTriggerTime: '00:00',
    });
    const subInactiveConn = await seedSubscriptionWithTerm(db, fxConn, {
      externalId: 'sub-inactive-conn-001',
      displayName: 'Inactive Connection Sub',
      cancellationDeadlineAt: '2026-10-20T12:00:00.000Z',
      renewalAt: '2026-10-27T12:00:00.000Z',
      observedAt: '2026-09-01T00:00:00.000Z',
    });
    const stagedConn = await evaluateAndDeliverRenewalWindowsForTenant(db, fxConn.tenant, {
      now: '2026-09-15T00:00:00.000Z',
      externalIdentityIds: [subInactiveConn.identity.identity_id],
    });
    expect(stagedConn.stagedPending).toHaveLength(1);
    const connOccId = stagedConn.stagedPending[0]!.occurrence_id;

    // Disable connection without running evaluator, then invoke direct delivery at due time
    await tenantDb(db, fxConn.tenant)
      .table('marketplace_connections')
      .where({ connection_id: fxConn.connection.connection_id })
      .update({ status: 'disabled' });

    testState.publishedStreamEvents = [];
    const directConnResult = await deliverMarketplaceWorkflowOccurrence(
      db,
      fxConn.tenant,
      connOccId,
      { now: '2026-10-06T01:00:00.000Z' }
    );
    expect(directConnResult.status).toBe('invalidated');
    expect(directConnResult.published).toBe(false);
    expect(directConnResult.occurrence.delivery_status).toBe('invalidated');
    expect(directConnResult.occurrence.invalidation_reason).toBe('source_inactive');
    expect(testState.publishedStreamEvents).toHaveLength(0);
  });

  it('hides MARKETPLACE_RENEWAL_WINDOW_DUE in real-DB event catalog actions when marketplace-core is OFF and exposes it when ON', async () => {
    const fx = await seedTenantMarketplaceFixture(db, 'catalog-flag');
    testState.authTenant = fx.tenant;
    testState.authUserId = fx.actorId;

    const {
      buildTriggerForCatalogEvent,
      listEventCatalogOptionsV2Action,
      listSchemaRegistryRefsAction,
    } = await import('@alga-psa/workflows/actions/workflow-event-catalog-v2-actions');
    const {
      getEventCatalogEntries,
      getEventCatalogEntryByEventType,
    } = await import('@alga-psa/workflows/actions/event-catalog-actions');

    const prevForce = process.env.NEXT_PUBLIC_FORCE_FEATURE_FLAGS;
    const prevDisable = process.env.DISABLE_FEATURE_FLAGS;
    const prevTargets = process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;

    try {
      process.env.DISABLE_FEATURE_FLAGS = 'false';
      process.env.NEXT_PUBLIC_FORCE_FEATURE_FLAGS = '';
      delete process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;

      // Flag OFF (default)
      const offOptions = await listEventCatalogOptionsV2Action({ limit: 500 });
      expect(
        offOptions.events.map((e: any) => e.event_type)
      ).not.toContain(MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE);
      const offRefs = await listSchemaRegistryRefsAction();
      expect(offRefs.refs).not.toContain(MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF);
      const offLegacy = await getEventCatalogEntries();
      expect(
        offLegacy.map((e: any) => e.event_type)
      ).not.toContain(MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE);
      expect(
        await getEventCatalogEntryByEventType(MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE)
      ).toBeNull();
      await expect(
        buildTriggerForCatalogEvent({
          eventName: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
        })
      ).rejects.toThrow(`Unknown workflow event: ${MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE}`);

      // Flag ON (tenant-targeted via env)
      process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE = fx.tenant;
      const onOptions = await listEventCatalogOptionsV2Action({ limit: 500 });
      expect(
        onOptions.events.map((e: any) => e.event_type)
      ).toContain(MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE);
      const onRefs = await listSchemaRegistryRefsAction();
      expect(onRefs.refs).toContain(MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF);
      const onEntry = await getEventCatalogEntryByEventType(
        MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE
      );
      expect(onEntry).toMatchObject({
        event_type: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
        payload_schema_ref: MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
      });
      const trigger = await buildTriggerForCatalogEvent({
        eventName: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
      });
      expect(trigger).toMatchObject({
        payloadSchemaRef: MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
        trigger: {
          type: 'event',
          eventName: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
        },
      });
    } finally {
      if (prevForce === undefined) delete process.env.NEXT_PUBLIC_FORCE_FEATURE_FLAGS;
      else process.env.NEXT_PUBLIC_FORCE_FEATURE_FLAGS = prevForce;
      if (prevDisable === undefined) delete process.env.DISABLE_FEATURE_FLAGS;
      else process.env.DISABLE_FEATURE_FLAGS = prevDisable;
      if (prevTargets === undefined) delete process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;
      else process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE = prevTargets;
    }
  });
});
