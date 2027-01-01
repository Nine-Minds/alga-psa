import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { convertToWorkflowEvent, type MarketplaceIssueOpenedEventPayload } from '@alga-psa/event-schemas';
import { initializeWorkflowRuntimeV2 } from '@alga-psa/workflows/runtime/core';

import { createPDFGenerationService } from '@alga-psa/billing/services';
import { syncRecurringServicePeriodsForContractLine } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { applyMarketplaceContractItemQuantity } from '@ee/lib/integrations/marketplace/quantityApplicationService';
import { browserPoolService } from '../../../packages/billing/src/services/browserPoolService';
import {
  downloadClientInvoicePdf,
  getClientInvoiceLicenceBreakdown,
} from '../../../packages/client-portal/src/actions/client-portal-actions/client-billing';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
  FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
  MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
  deliverMarketplaceWorkflowOccurrence,
  applyIdentityPartitionResolver,
  assignContractItemPricingPolicy,
  computeMarketplaceBoundInvoiceVersionStamp,
  computeMarketplaceContentFingerprint,
  createContractItemBinding,
  createPricingPolicy,
  evaluateMarketplacePricing,
  getMarketplaceScopeHealth,
  createConsumptionFixtureProvider,
  createMarketplaceProviderRegistry,
  createProcurementFixtureProvider,
  insertMarketplaceConnection,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  readClientPoolAllocationsAsOf,
  readPoolAllocationAsOf,
  reconcileContractItemBindingForPeriod,
  replayRetainedObservationsForMappedSubject,
  resolvePoolAllocationConflict,
  syncReconciliationIssuesForBinding,
  runMarketplaceReader,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  type MarketplaceNormalizedRecord,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../server/test-utils/dbConfig';
import { getSecret } from '../../../server/src/lib/utils/getSecret';
import { describeWithDb } from '../../../server/test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../server/test-utils/testDataFactory';
import {
  ensureDefaultBillingSettings,
  generateInvoiceForCycle,
  setupClientTaxConfiguration,
  unwrapInvoiceResult,
} from '../../../server/test-utils/billingTestHelpers';
import { grantUserPermissions } from '../../../server/test-utils/rbacTestHelpers';
import { useNativeCoManagedVerdict } from '../../../shared/workflow/runtime/actions/__tests__/helpers/nativeCoManagedVerdict';
import { seedBillingCycle } from '../../../server/test-utils/billingProfileTestHelpers';

interface InvoiceActor {
  user_id: string;
  tenant: string;
  user_type: 'client' | 'internal';
  contact_id: string | null;
}

const context = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  actor: null as InvoiceActor | null,
  delivered: [] as unknown[],
  executeRun: null as
    | ((params: {
        runId: string;
        tenantId?: string | null;
        workflowId: string;
        workflowVersion: number;
      }) => Promise<void>)
    | null,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth:
      (action: (...args: any[]) => unknown) =>
      (...args: unknown[]) =>
        action(context.actor, { tenant: context.tenant }, ...args),
  };
});

vi.mock('@enterprise/lib/integrations/marketplace', async () => import('@ee/lib/integrations/marketplace'));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    getConnection: async () => context.db,
    createTenantKnex: async (tenant = context.tenant) => ({ knex: context.db, tenant }),
  };
});
// Keep event transport isolated from the running workspace workers.
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/event-bus/publishers')>()),
  publishEvent: async () => undefined,
  publishWorkflowEvent: async () => undefined,
  publishBuiltWorkflowPayload: async (
    event: {
      eventType: typeof MARKETPLACE_ISSUE_OPENED_EVENT_TYPE;
      payload: MarketplaceIssueOpenedEventPayload;
    },
    { eventId }: { eventId: string },
  ) => {
    context.delivered.push(
      convertToWorkflowEvent({
        id: eventId,
        eventType: event.eventType,
        payload: event.payload,
        timestamp: event.payload.occurredAt,
      }),
    );
  },
}));

vi.mock('@shared/db/admin.js', () => ({ getAdminConnection: async () => context.db }));
vi.mock('@alga-psa/db/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/admin')>()),
  getAdminConnection: async () => context.db,
}));
vi.mock('@alga-psa/workflows/lib/workflowRuntimeV2Temporal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/workflows/lib/workflowRuntimeV2Temporal')>()),
  startWorkflowRuntimeV2TemporalRun: async (
    params: Parameters<NonNullable<typeof context.executeRun>>[0],
  ) => {
    if (!context.executeRun) throw new Error('No workflow activity fixture');
    await context.executeRun(params);
    return { workflowId: params.runId, firstExecutionRunId: params.runId };
  },
}));

const start = '2026-11-27T00:00:00.000Z';
const transfer = '2026-12-12T00:00:00.000Z';
const end = '2026-12-27T00:00:00.000Z';
const namespace = 'cutover';

function costRecord(unitAmount: string, effectiveAt: string): MarketplaceNormalizedRecord {
  const record = {
    entityFamily: 'offer',
    subject: {
      accountScope: 'supplier',
      providerNamespace: namespace,
      entityFamily: 'offer',
      externalId: 'annual-offer',
    },
    measure: 'unit_wholesale_cost',
    unit: 'seat',
    currencyCode: 'USD',
    unitAmount,
    effective: { effectiveAt, effectiveDateBasis: 'source_effective' },
    observedAt: effectiveAt,
    sourceEvidenceRef: `annual-offer:${effectiveAt}`,
    sourceRevision: effectiveAt,
    valueStatus: 'present',
  } as const;
  return { ...record, contentFingerprint: computeMarketplaceContentFingerprint(record) };
}
const repoRoot = path.resolve(__dirname, '../../..');
const databaseName = `marketplace_s20_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

function seatRecord(
  accountScope: string,
  entityFamily: 'subscription_term' | 'pool' | 'assignment',
  externalId: string,
  quantity: number,
  effectiveAt = start,
): MarketplaceNormalizedRecord {
  const record = {
    entityFamily,
    subject: { accountScope, providerNamespace: namespace, entityFamily, externalId },
    measure: entityFamily === 'subscription_term' ? 'purchased_seats' : 'assigned_seats',
    unit: 'seat',
    quantityValue: String(quantity),
    effective: { effectiveAt, effectiveDateBasis: 'source_effective' },
    observedAt: effectiveAt,
    sourceEvidenceRef: `${externalId}:${effectiveAt}`,
    sourceRevision: effectiveAt,
    valueStatus: quantity === 0 ? 'explicit_zero' : 'present',
  } as const;
  return {
    ...record,
    contentFingerprint: computeMarketplaceContentFingerprint(record),
  } as MarketplaceNormalizedRecord;
}

if (!process.env.CI && !process.env.TEST_DB_PORT) process.env.TEST_DB_PORT = '5432';
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

describeDb('T020 shared-pool cutover rehearsal', () => {
  useNativeCoManagedVerdict();
  let db: Knex;
  let migrationsDir: string;

  beforeAll(async () => {
    migrationsDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s20-migrations-'));
    for (const dir of ['server/migrations', 'ee/server/migrations']) {
      fs.cpSync(path.join(repoRoot, dir), migrationsDir, {
        recursive: true,
        filter: (src) => path.basename(src) !== '__tests__',
      });
    }
    db = await createTestDbConnection({ databaseName, migrationsDir, runSeeds: false });
  }, 180_000);

  afterAll(async () => {
    try {
      vi.unstubAllEnvs();
      vi.useRealTimers();
      await browserPoolService.cleanup();
      await db?.destroy();
      const admin = knex({
        client: 'pg',
        connection: {
          host: process.env.DB_HOST || '127.0.0.1',
          port: Number(process.env.DB_PORT || 5432),
          user: process.env.DB_USER_ADMIN || 'postgres',
          password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN'),
          database: 'postgres',
        },
      });
      try {
        await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
      } finally {
        await admin.destroy();
      }
    } finally {
      if (migrationsDir) fs.rmSync(migrationsDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('reconciles, bills and replays a 27th–26th shared pool from independent synthetic sources', async () => {
    vi.setSystemTime(new Date(end));
    const tenant = await createTenant(db, 'Synthetic Cutover MSP');
    context.db = db;
    context.tenant = tenant;
    const actorId = await createUser(db, tenant);
    context.actor = { user_id: actorId, tenant, user_type: 'internal', contact_id: null };
    vi.stubEnv('EDITION', 'enterprise');
    await grantUserPermissions(db, tenant, actorId, [
      { resource: 'invoice', action: 'create' },
      { resource: 'invoice', action: 'update' },
      { resource: 'billing', action: 'read' },
      { resource: 'ticket', action: 'create' },
    ]);
    const scoped = tenantDb(db, tenant);
    const alpha = await createClient(db, tenant, 'Cutover Alpha');
    const beta = await createClient(db, tenant, 'Cutover Beta');
    const typeId = randomUUID();
    await scoped.table('service_types').insert({
      tenant,
      id: typeId,
      name: 'Cutover recurring product',
      is_active: true,
      order_number: 1,
    });
    const product = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'Cutover pooled licence',
        sku: 'CUTOVER-SEAT',
        custom_service_type_id: typeId,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 10000,
      }),
    );

    const cost80At = '2026-11-26T00:00:00.000Z';
    const procurement = [
      costRecord('80', cost80At),
      seatRecord('supplier', 'subscription_term', 'annual-25', 25),
      seatRecord('supplier', 'subscription_term', 'monthly-15', 15),
    ];
    let consumption = [
      seatRecord('directory', 'pool', 'shared', 36),
      seatRecord('directory', 'assignment', 'alpha', 19),
      seatRecord('directory', 'assignment', 'beta', 16),
      seatRecord('directory', 'assignment', 'transfer-seat', 1),
    ];
    const delayedCheckpoint = `${FIXTURE_PROCUREMENT_SNAPSHOT_STREAM}:offset:1`;
    const registry = createMarketplaceProviderRegistry();
    const delayedPage = { remaining: 1 };
    const supplier = createProcurementFixtureProvider({
      getRecordsForStream: () => procurement,
      faults: { transientFailuresByCheckpoint: { [delayedCheckpoint]: delayedPage } },
    });
    const directory = createConsumptionFixtureProvider({ getRecordsForStream: () => consumption });
    registry.register({
      ...supplier,
      measures: supplier.measures.map((measure) =>
        measure.measure === 'unit_wholesale_cost'
          ? { ...measure, supportedUnits: ['seat', ...measure.supportedUnits] }
          : measure,
      ),
    });
    registry.register(directory);

    async function connect(
      providerKey: string,
      accountScope: string,
      readerKind: 'procurement' | 'consumption',
      streamKey: string,
      credentialKey: string,
    ) {
      const connection = await insertMarketplaceConnection(db, tenant, {
        providerKey,
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: accountScope,
        credentialSecretRefs: { [credentialKey]: 'synthetic-cutover-ref' },
      });
      const source = await insertMarketplaceSource(db, tenant, {
        connectionId: connection.connection_id,
        accountScope,
        providerNamespace: namespace,
        readerKind,
        streamKey,
        feedMode: 'snapshot',
        removalSemantics: 'complete_snapshot_absence',
      });
      return { connectionId: connection.connection_id, sourceId: source.source_id };
    }

    const supply = await connect(
      supplier.providerKey,
      'supplier',
      'procurement',
      FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      'distributor_api_key',
    );
    const usage = await connect(
      directory.providerKey,
      'directory',
      'consumption',
      FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
      'directory_read_token',
    );
    const sync = (source: typeof supply, now: string, pageSize: number) =>
      runMarketplaceReader({
        conn: db,
        tenant,
        ...source,
        registry,
        pageSize,
        maxRetries: 0,
        resolveSecret: async () => 'synthetic-cutover-token',
        now: () => new Date(now),
      });
    const identity = async (source: typeof supply, externalId: string) => {
      const row = await scoped
        .table('marketplace_external_identities')
        .where({ connection_id: source.connectionId, external_id: externalId })
        .first();
      if (!row) throw new Error(`Missing identity from reader: ${externalId}`);
      return row;
    };

    expect(await sync(supply, start, 1)).toMatchObject({
      status: 'failed_retryable',
      recordsAccepted: 1,
      inferredRemovals: 0,
      committedCheckpoint: delayedCheckpoint,
    });
    expect(
      await getMarketplaceScopeHealth(db, tenant, supply.connectionId, supply.sourceId, {
        asOfNow: start,
      }),
    ).toMatchObject({ latestCompleteness: 'partial', latestRunStatus: 'failed_retryable' });
    expect(await sync(usage, start, 10)).toMatchObject({ status: 'completed', recordsAccepted: 4 });
    const poolIdentity = await identity(usage, 'shared');
    const pool = await upsertPoolMapping(db, tenant, {
      connectionId: usage.connectionId,
      externalIdentityId: poolIdentity.identity_id,
      serviceId: product.serviceId,
      unitOfMeasure: 'seat',
    });
    const poolSubjectMappingId = pool.subject_mapping_id;

    async function linkOffer(externalId: string, commitmentTerm: 'annual' | 'monthly') {
      const subscription = await upsertMarketplaceExternalIdentity(db, tenant, {
        connectionId: supply.connectionId,
        accountScope: 'supplier',
        providerNamespace: namespace,
        entityFamily: 'subscription_term',
        externalId,
      });
      const offerIdentity = commitmentTerm === 'annual' ? await identity(supply, 'annual-offer') : null;
      const offer = await upsertSupplierOffer(db, tenant, {
        connectionId: supply.connectionId,
        serviceId: product.serviceId,
        offerKey: externalId,
        externalIdentityId: offerIdentity?.identity_id,
        offerName: `Synthetic wholesale ${commitmentTerm}`,
        billingTerm: 'monthly',
        commitmentTerm,
        unitOfMeasure: 'seat',
        costAuthorityPolicy: 'provider_api',
      });
      const mapping = await upsertSubscriptionMapping(db, tenant, {
        connectionId: supply.connectionId,
        externalIdentityId: subscription.identity_id,
        serviceId: product.serviceId,
        supplierOfferId: offer.supplier_offer_id,
        unitOfMeasure: 'seat',
        billingTerm: 'monthly',
        commitmentTerm,
      });
      await linkSubscriptionToPool(db, tenant, {
        poolSubjectMappingId,
        subscriptionSubjectMappingId: mapping.subject_mapping_id,
        effectiveStart: start,
      });
      return offer;
    }

    const applyAttribution = async (effectiveAt: string, assignments: Record<string, string | string[]>) => {
      const subjects = await Promise.all(
        Object.keys(assignments).map(async (externalId) => {
          const row = await identity(usage, externalId);
          const observation = await scoped
            .table('marketplace_observations')
            .where({ identity_id: row.identity_id, connection_id: usage.connectionId })
            .orderBy('observed_at', 'desc')
            .first();
          if (!observation) throw new Error(`Missing evidence from directory reader: ${externalId}`);
          return {
            allocationSubjectKey: externalId,
            quantity: observation.quantity_value,
            unit: observation.unit,
            connectionId: usage.connectionId,
            assignmentIdentityId: row.identity_id,
            sourceObservationId: observation.observation_id,
            sourceEvidenceRef: observation.source_evidence_ref,
          };
        }),
      );
      return applyIdentityPartitionResolver(db, tenant, {
        poolSubjectMappingId,
        effectiveAt,
        observedAt: effectiveAt,
        effectiveDateBasis: 'source_effective',
        subjects,
        resolver: {
          resolverKey: 'cutover-directory',
          resolvePartition: ({ subjects }) =>
            subjects.map(({ allocationSubjectKey }) => {
              const match = assignments[allocationSubjectKey];
              return typeof match === 'string'
                ? { allocationSubjectKey, status: 'unique', clientId: match }
                : {
                    allocationSubjectKey,
                    status: 'conflicting',
                    clientId: null,
                    candidateClientIds: match,
                    reasonCode: 'duplicate_client_claim',
                    isHeld: true,
                  };
            }),
        },
      });
    };
    const readPool = (asOf: string) => readPoolAllocationAsOf(db, tenant, { poolSubjectMappingId, asOf });
    const clientQuantity = async (clientId: string, asOf: string) => {
      const rows = await readClientPoolAllocationsAsOf(db, tenant, { clientId, asOf });
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty('residualQuantity');
      return rows[0].allocatedQuantity;
    };

    const annualOffer = await linkOffer('annual-25', 'annual');
    await linkOffer('monthly-15', 'monthly');
    await applyAttribution(start, { alpha, beta, 'transfer-seat': alpha });
    expect(await readPool(start)).toMatchObject({
      totalFundedQuantity: null,
      totalAssignedQuantity: '36.000000',
      residualQuantity: null,
    });

    expect(await sync(supply, start, 1)).toMatchObject({
      status: 'completed',
      recordsAccepted: 2,
      inferredRemovals: 0,
      startingCheckpoint: delayedCheckpoint,
    });
    expect(await sync(supply, start, 1)).toMatchObject({
      status: 'completed',
      recordsAccepted: 0,
      inferredRemovals: 0,
    });

    const initial = await readPool(start);
    expect(initial).toMatchObject({
      fundingSubscriptionCount: 2,
      totalFundedQuantity: '40.000000',
      totalAssignedQuantity: '36.000000',
      residualQuantity: '4.000000',
    });
    expect(await clientQuantity(alpha, start)).toBe('20.000000');
    expect(await clientQuantity(beta, start)).toBe('16.000000');

    consumption = consumption.map((record) =>
      record.subject.externalId === 'transfer-seat'
        ? seatRecord('directory', 'assignment', 'transfer-seat', 1, transfer)
        : record,
    );
    expect(await sync(usage, transfer, 10)).toMatchObject({ status: 'completed', recordsAccepted: 1 });
    await applyAttribution(transfer, { 'transfer-seat': beta });

    expect(await clientQuantity(alpha, '2026-12-11T23:59:59.999Z')).toBe('20.000000');
    expect(await clientQuantity(beta, '2026-12-11T23:59:59.999Z')).toBe('16.000000');
    expect(await clientQuantity(alpha, transfer)).toBe('19.000000');
    expect(await clientQuantity(beta, transfer)).toBe('17.000000');
    expect(await readPool(end)).toMatchObject({
      totalFundedQuantity: '40.000000',
      totalAssignedQuantity: '36.000000',
      residualQuantity: '4.000000',
      hasConflicts: false,
    });
    const cycleStart = start.slice(0, 10);
    const cycleEnd = end.slice(0, 10);
    const serviceId = product.serviceId;
    const supplierOfferId = annualOffer.supplier_offer_id;
    const projectCosts = () =>
      replayRetainedObservationsForMappedSubject(db, tenant, {
        subjectKind: 'offer',
        mappingId: supplierOfferId,
      });

    async function seedAgreement(
      clientId: string,
      quantity: number,
      rate: number,
      prorates: boolean,
      existingCycleId?: string,
    ) {
      await scoped.table('clients').where({ client_id: clientId }).update({
        billing_cycle: 'monthly',
        is_tax_exempt: true,
        default_currency_code: 'USD',
      });
      const fixture = { db, tenantId: tenant, clientId } as Parameters<
        typeof ensureDefaultBillingSettings
      >[0];
      await ensureDefaultBillingSettings(fixture);
      await setupClientTaxConfiguration(fixture, { taxPercentage: 0 });
      const cycleId = existingCycleId ?? randomUUID();
      if (!existingCycleId) {
        await scoped.table('client_billing_settings').insert({
          tenant,
          client_id: clientId,
          billing_cycle_anchor_day_of_month: 27,
          zero_dollar_invoice_handling: 'normal',
          suppress_zero_dollar_invoices: false,
        });
        await seedBillingCycle(db, tenant, {
          billing_cycle_id: cycleId,
          tenant,
          client_id: clientId,
          billing_cycle: 'monthly',
          effective_date: start,
          period_start_date: start,
          period_end_date: end,
        });
      }

      const contractId = randomUUID();
      const clientContractId = randomUUID();
      const contractLineId = randomUUID();
      const configId = randomUUID();
      await scoped.table('contracts').insert({
        tenant,
        contract_id: contractId,
        contract_name: `Cutover agreement ${rate}`,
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
        start_date: cycleStart,
        is_active: true,
        status: 'pending',
      });
      await scoped.table('contract_lines').insert({
        tenant,
        contract_line_id: contractLineId,
        contract_id: contractId,
        contract_line_name: 'Cutover pooled seats',
        contract_line_type: 'Fixed',
        billing_frequency: 'monthly',
        is_active: true,
        billing_timing: 'advance',
        enable_proration: prorates,
        cadence_owner: 'client',
      });
      const item = {
        tenant,
        contract_line_id: contractLineId,
        service_id: product.serviceId,
        quantity,
        custom_rate: rate,
      };
      await scoped.table('contract_line_services').insert(item);
      await scoped.table('contract_line_service_configuration').insert({
        ...item,
        config_id: configId,
        configuration_type: 'Fixed',
      });
      await scoped.table('contract_line_service_fixed_config').insert({
        tenant,
        config_id: configId,
        base_rate: 0,
        pricing_basis: 'unit',
        rate_provenance: 'custom',
        base_rate_basis: 'per_unit',
      });
      return { serviceId, clientContractId, contractLineId, configId, cycleId, clientId };
    }

    const alphaAgreement = await seedAgreement(alpha, 20, 10000, true);
    const betaAgreement = await seedAgreement(beta, 16, 9600, false);
    const fixedAgreement = await seedAgreement(beta, 40, 9250, false, betaAgreement.cycleId);
    // The fixed-price control activates in the next cycle and is not an allocation from the pool.
    await scoped
      .table('client_contracts')
      .where({ client_contract_id: fixedAgreement.clientContractId })
      .update({ start_date: cycleEnd });

    const pricingSchedule = { billingCycle: 'monthly' as const, billingAnchor: { dayOfMonth: 27 } };
    expect(await projectCosts()).toMatchObject({ createdCostEntries: 1 });
    for (const [agreement, pricingMode] of [
      [alphaAgreement, 'target_margin'],
      [betaAgreement, 'markup'],
    ] as const) {
      const { policy } = await createPricingPolicy(db, tenant, {
        policyKey: `cutover-${pricingMode}`,
        policyName: `Cutover ${pricingMode}`,
        initialVersion: {
          pricingMode,
          rateDecimal: '0.20',
          currencyCode: 'USD',
          unitOfMeasure: 'seat',
          costAuthorityPolicy: 'provider_api',
          repricingTiming: 'next_service_period_boundary',
          effectiveStart: cost80At,
        },
      });
      await assignContractItemPricingPolicy(db, tenant, {
        ...agreement,
        pricingOverrideMode: 'policy',
        policyId: policy.policy_id,
        supplierOfferId,
        effectiveStart: cost80At,
      });
    }
    await assignContractItemPricingPolicy(db, tenant, {
      ...fixedAgreement,
      pricingOverrideMode: 'fixed_rate',
      fixedUnitPrice: '92.50',
      fixedCurrencyCode: 'USD',
      fixedUnitOfMeasure: 'seat',
      effectiveStart: cost80At,
    });
    const pricesAt = (asOf: string) =>
      Promise.all(
        [alphaAgreement, betaAgreement, fixedAgreement].map(
          async (agreement) =>
            (
              await evaluateMarketplacePricing(db, tenant, {
                ...agreement,
                scopeKind: 'contract_item',
                asOf,
                schedule: pricingSchedule,
                expectedUnitOfMeasure: 'seat',
                targetCurrencyCode: 'USD',
              })
            ).computation?.sellUnitRateMinorUnits,
        ),
      );
    expect(await pricesAt(start)).toEqual([10000, 9600, 9250]);

    async function bind(agreement: typeof alphaAgreement) {
      const binding = await createContractItemBinding(db, tenant, {
        ...agreement,
        subjectMappingId: poolSubjectMappingId,
        supplierOfferId,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: start,
      });
      return binding.binding_id;
    }
    const issued = new Map<string, string>();
    const bindings = new Map<string, string>();
    for (const [agreement, expectedTotal] of [
      [alphaAgreement, 195000],
      [betaAgreement, 153600],
    ] as const) {
      const bindingId = await bind(agreement);
      bindings.set(agreement.clientId, bindingId);
      const previewAndApply = await applyMarketplaceContractItemQuantity(db, tenant, {
        bindingId,
        periodStart: cycleStart,
        periodEnd: cycleEnd,
        asOf: transfer,
        asOfNow: transfer,
        recalculateSettledDrafts: false,
        actorUserId: actorId,
      });
      expect(previewAndApply).toMatchObject(
        agreement.clientId === alpha
          ? {
              status: 'applied',
              standingQuantity: 19,
              canonicalBoundary: cycleEnd,
              totalAdjustmentCents: -5000,
            }
          : {
              status: 'applied',
              standingQuantity: 17,
              canonicalBoundary: cycleEnd,
              totalAdjustmentCents: 0,
            },
      );
      await db.transaction((trx) =>
        syncRecurringServicePeriodsForContractLine(trx, {
          tenant,
          contractLineId: agreement.contractLineId,
          sourceRunPrefix: 'marketplace-cutover',
        }),
      );
      const draft = unwrapInvoiceResult(
        await generateInvoiceForCycle(agreement.cycleId, { invoiceDate: cycleEnd }),
      );
      const draftRow = await scoped.table('invoices').where({ invoice_id: draft.invoice_id }).first();
      expect(draftRow?.status).toBe('draft');
      expect(Number(draftRow?.total_amount)).toBe(expectedTotal);
      const version = await computeMarketplaceBoundInvoiceVersionStamp(db, tenant, {
        invoiceId: draft.invoice_id,
      });
      expect(version.hasBoundItems).toBe(true);
      await finalizeInvoiceWithKnex(draft.invoice_id, db, tenant, actorId, {
        internalValidation: true,
        finalizedAt: end,
        marketplaceVersionExpectation: { versionToken: version.stamp!.versionToken },
      });
      const finalizedRow = await scoped.table('invoices').where({ invoice_id: draft.invoice_id }).first();
      expect(finalizedRow).toMatchObject({
        status: 'sent',
        finalized_at: expect.anything(),
      });
      expect(Number(finalizedRow?.total_amount)).toBe(expectedTotal);
      issued.set(agreement.clientId, draft.invoice_id);
    }
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', tenant);
    const roleId = randomUUID();
    const permissionId = randomUUID();
    await scoped
      .table('roles')
      .insert({ tenant, role_id: roleId, role_name: 'Cutover client billing', msp: false, client: true });
    await scoped
      .table('permissions')
      .insert({
        tenant,
        permission_id: permissionId,
        resource: 'billing',
        action: 'read',
        msp: false,
        client: true,
      });
    await scoped.table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });

    async function portalActor(clientId: string, label: string): Promise<InvoiceActor> {
      const contactId = randomUUID();
      await scoped.table('contacts').insert({
        tenant,
        contact_name_id: contactId,
        client_id: clientId,
        full_name: label,
        email: `${label}@example.test`,
      });
      const userId = await createUser(db, tenant, { user_type: 'client', contact_id: contactId });
      await scoped.table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
      return { user_id: userId, tenant, user_type: 'client', contact_id: contactId };
    }
    const alphaPortal = await portalActor(alpha, 'alpha-cutover');
    const betaPortal = await portalActor(beta, 'beta-cutover');

    async function readIssued(invoiceId: string, actor: InvoiceActor) {
      context.actor = actor;
      const portal = await getClientInvoiceLicenceBreakdown(invoiceId);
      if (!portal || !('segments' in portal)) {
        throw new Error('Issued invoice did not produce a portal licence breakdown');
      }
      const pdf = await createPDFGenerationService(tenant).generatePDF({
        invoiceId,
        userId: actor.user_id,
        actor,
      });
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      const pdfText = execFileSync('pdftotext', ['-layout', '-', '-'], { input: pdf, encoding: 'utf8' });
      const appendixStart = pdfText.indexOf('Licence Breakdown');
      expect(appendixStart).toBeGreaterThanOrEqual(0);
      const appendix = pdfText.slice(appendixStart);
      const usDate = (value: string) => {
        const [year, month, day] = value.split('-');
        return `${month}/${day}/${year}`;
      };
      for (const segment of portal.segments) {
        expect(appendix).toContain(segment.productName);
        expect(appendix).toContain(`${usDate(segment.segmentStart)} – ${usDate(segment.segmentEnd)}`);
        expect(appendix).toContain(`${Number(segment.quantity)} ${segment.unitOfMeasure}`);
        expect(appendix).toContain(
          (segment.sellNetAmountMinorUnits / 100).toLocaleString('en-US', {
            style: 'currency',
            currency: segment.currencyCode,
          }),
        );
        expect(segment).not.toHaveProperty('costUnitRate');
      }
      expect(JSON.stringify(portal)).not.toMatch(/supplierOffer|wholesale|margin|poolResidual|costBasis/i);
      expect(pdfText).not.toMatch(/synthetic wholesale|target_margin|pool residual|\$(?:80|84)\.00/i);
      return { portal, pdfText };
    }

    const alphaInvoice = issued.get(alpha)!;
    const betaInvoice = issued.get(beta)!;
    const alphaBefore = await readIssued(alphaInvoice, alphaPortal);
    const betaBefore = await readIssued(betaInvoice, betaPortal);
    expect(alphaBefore.portal.segments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          segmentKind: 'contract_change',
          segmentStart: '2026-12-12',
          coveredDays: 15,
          periodDays: 30,
          sellNetAmountMinorUnits: -5000,
        }),
      ]),
    );
    expect(betaBefore.portal.segments).toHaveLength(1);
    expect(betaBefore.portal.segments[0]).toMatchObject({
      quantity: '16.000000',
      sellNetAmountMinorUnits: 153600,
    });
    context.actor = alphaPortal;
    expect(await getClientInvoiceLicenceBreakdown(betaInvoice)).toHaveProperty('actionError');
    expect(await downloadClientInvoicePdf(betaInvoice)).toHaveProperty('actionError');

    const cost84At = end;
    const followingBoundary = '2027-01-27T00:00:00.000Z';
    // Use the next-cycle fixed-rate control to check the procurement-dependent
    // quantity guard independently from the two issued assignment-based invoices.
    const procurementProbe = await createContractItemBinding(db, tenant, {
      ...fixedAgreement,
      subjectMappingId: poolSubjectMappingId,
      supplierOfferId,
      quantityAuthority: 'procured',
      measure: 'purchased_seats',
      unitOfMeasure: 'seat',
      effectiveStart: end,
    });
    const reconcileProcurement = () =>
      reconcileContractItemBindingForPeriod(db, tenant, {
        bindingId: procurementProbe.binding_id,
        periodStart: end,
        periodEnd: followingBoundary,
        asOf: end,
        asOfNow: end,
      });
    procurement.push(costRecord('84', cost84At));
    delayedPage.remaining = 1;
    expect(await sync(supply, cost84At, 1)).toMatchObject({
      status: 'failed_retryable',
      recordsAccepted: 0,
      inferredRemovals: 0,
    });
    expect(await projectCosts()).toMatchObject({ createdCostEntries: 0 });
    expect(await pricesAt(cost84At)).toEqual([10000, 9600, 9250]);
    expect(await reconcileProcurement()).toMatchObject({
      authoritativeQuantityStatus: 'incomplete',
      proposedQuantity: null,
      holdDecision: { quantityMutationHeld: true },
    });
    expect(await sync(supply, cost84At, 1)).toMatchObject({
      status: 'completed',
      recordsAccepted: 1,
      inferredRemovals: 0,
    });
    expect(await projectCosts()).toMatchObject({ createdCostEntries: 1 });
    expect(await pricesAt(cost84At)).toEqual([10500, 10080, 9250]);
    expect(await reconcileProcurement()).toMatchObject({
      authoritativeQuantityStatus: 'available',
      authoritativeQuantity: '40.000000',
      holdDecision: { quantityMutationHeld: false },
    });
    expect(await projectCosts()).toMatchObject({ createdCostEntries: 0 });
    // A duplicate directory claim arrives after issuance. Preserve the conflict interval
    // and clear it with an effective-dated resolution before the next eligible window.
    const conflictAt = '2026-12-28T00:00:00.000Z';
    const repeatedSyncAt = '2026-12-28T12:00:00.000Z';
    const resolvedAt = '2026-12-29T00:00:00.000Z';
    consumption = consumption.map((record) =>
      record.subject.externalId === 'transfer-seat'
        ? seatRecord('directory', 'assignment', 'transfer-seat', 1, conflictAt)
        : record,
    );
    expect(await sync(usage, conflictAt, 10)).toMatchObject({ status: 'completed', recordsAccepted: 1 });
    await applyAttribution(conflictAt, { 'transfer-seat': [alpha, beta] });
    expect(await readPool(conflictAt)).toMatchObject({
      totalAssignedQuantity: '36.000000',
      conflicting: { totalQuantity: '1.000000' },
      residualQuantity: '4.000000',
    });

    const boardId = randomUUID();
    const statusId = randomUUID();
    const priorityId = randomUUID();
    await scoped
      .table('boards')
      .insert({ tenant, board_id: boardId, board_name: 'Cutover Operations', is_default: true });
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
    await scoped.table('priorities').insert({
      tenant,
      priority_id: priorityId,
      priority_name: 'High',
      item_type: 'ticket',
      order_number: 1,
      color: '#ef4444',
      created_by: actorId,
    });
    const workflowId = randomUUID();
    const trigger = { type: 'event', eventName: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE };
    // Both bindings are reconciled with the same occurrence time for this directory claim.
    // A later opening in the same period gets a different action key.
    const ticketKey = {
      $expr: [
        '"s20-pool-conflict"',
        'payload.subjectMappingId',
        'payload.issueCode',
        'payload.periodStart',
        'payload.periodEnd',
        'payload.occurredAt',
      ].join(' & ":" & '),
    };
    const step = {
      id: 'create_ticket',
      type: 'action.call' as const,
      config: {
        actionId: 'tickets.create',
        version: 1,
        idempotencyKey: ticketKey,
        inputMapping: {
          client_id: { $expr: 'payload.clientId' },
          title: 'S20 overlapping directory attribution',
          description: { $expr: 'payload.summary' },
          board_id: boardId,
          status_id: statusId,
          priority_id: priorityId,
        },
      },
    };
    const definition = {
      id: workflowId,
      version: 1,
      name: 'Cutover attribution review',
      payloadSchemaRef: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
      trigger,
      steps: [step],
    };
    await scoped.table('workflow_definitions').insert({
      tenant,
      workflow_id: workflowId,
      name: definition.name,
      payload_schema_ref: definition.payloadSchemaRef,
      trigger: JSON.stringify(trigger),
      draft_definition: JSON.stringify(definition),
      draft_version: 1,
      status: 'published',
      created_by: actorId,
      updated_by: actorId,
    });
    await scoped.table('workflow_definition_versions').insert({
      tenant,
      version_id: randomUUID(),
      workflow_id: workflowId,
      version: 1,
      definition_json: JSON.stringify(definition),
      payload_schema_json: JSON.stringify({}),
      published_by: actorId,
      published_at: conflictAt,
    });

    const {
      executeWorkflowRuntimeV2ActionStep,
      loadWorkflowRuntimeV2PinnedDefinition,
      completeWorkflowRuntimeV2Run,
    } = await import('../../temporal-workflows/src/activities/workflow-runtime-v2-activities');
    const { WorkflowRuntimeV2EventStreamWorker } =
      await import('../../../services/workflow-worker/src/v2/WorkflowRuntimeV2EventStreamWorker');
    initializeWorkflowRuntimeV2();
    const worker = new WorkflowRuntimeV2EventStreamWorker('marketplace-cutover', {
      recordLaunch: vi.fn(),
      recordLaunchSkip: vi.fn(),
    } as ConstructorParameters<typeof WorkflowRuntimeV2EventStreamWorker>[1]);
    const processEvent = (event: unknown) =>
      (worker as unknown as { processEvent(raw: unknown): Promise<void> }).processEvent(event);

    // Execute the real pinned action activity in-process instead of targeting the
    // workspace Temporal worker, whose connections point at the shared database.
    context.executeRun = async (run) => {
      const pinned = await loadWorkflowRuntimeV2PinnedDefinition(run);
      const action = pinned.definition.steps[0];
      if (action.type !== 'action.call') throw new Error('Expected the pinned ticket action');
      await executeWorkflowRuntimeV2ActionStep({
        runId: run.runId,
        tenantId: tenant,
        stepId: action.id,
        stepPath: 'root.steps[0]',
        step: { type: action.type, config: action.config },
        scopes: pinned.initialScopes,
      });
      await completeWorkflowRuntimeV2Run({ runId: run.runId, tenantId: tenant, status: 'SUCCEEDED' });
    };
    const syncIssues = (periodStart: string, periodEnd: string, asOf: string) =>
      Promise.all(
        [alpha, beta].map((clientId) =>
          syncReconciliationIssuesForBinding(db, tenant, {
            bindingId: bindings.get(clientId)!,
            periodStart,
            periodEnd,
            asOf,
            asOfNow: asOf,
            occurredAt: asOf,
          }),
        ),
      );
    const conflictCode = 'conflicting_identity_claim';
    const opened = await syncIssues(end, followingBoundary, conflictAt);
    for (const result of opened) {
      expect(result.openedIssues.map((issue) => issue.issue_code)).toContain(conflictCode);
    }
    const conflicts = opened
      .flatMap((result) => result.committedOccurrences)
      .filter((row) => (row.payload_snapshot as { issueCode?: string }).issueCode === conflictCode);
    const payloads = conflicts.map((row) => row.payload_snapshot as MarketplaceIssueOpenedEventPayload);
    expect(payloads.map((payload) => payload.bindingId).sort()).toEqual(
      [bindings.get(alpha), bindings.get(beta)].sort(),
    );
    const { evaluateExpressionSource } = await import('../../../shared/workflow/runtime/expressionEngine');
    const sharedKey = [
      's20-pool-conflict',
      poolSubjectMappingId,
      conflictCode,
      end,
      followingBoundary,
      conflictAt,
    ].join(':');
    for (const payload of payloads) {
      expect(await evaluateExpressionSource(ticketKey.$expr, { payload })).toBe(sharedKey);
    }
    expect(
      await evaluateExpressionSource(ticketKey.$expr, {
        payload: { ...payloads[0], occurredAt: '2026-12-30T00:00:00.000Z' },
      }),
    ).not.toBe(sharedKey);

    const deliverConflicts = async (forceRedeliver: boolean) => {
      const offset = context.delivered.length;
      for (const conflict of conflicts) {
        await deliverMarketplaceWorkflowOccurrence(db, tenant, conflict.occurrence_id, { forceRedeliver });
      }
      const delivered = context.delivered.slice(offset);
      expect(delivered).toHaveLength(conflicts.length);
      for (const event of delivered) await processEvent(event);
    };
    const runs = () => scoped.table('workflow_runs').where({ workflow_id: workflowId }).orderBy('run_id');
    const tickets = () => scoped.table('tickets').orderBy('ticket_id');

    await deliverConflicts(false);
    const initialRuns = await runs();
    const initialTickets = await tickets();
    expect(initialRuns).toHaveLength(conflicts.length);
    expect(initialRuns.map((run) => run.status)).toEqual(initialRuns.map(() => 'SUCCEEDED'));

    expect(await sync(usage, repeatedSyncAt, 10)).toMatchObject({ status: 'completed', recordsAccepted: 0 });
    for (const replayed of await syncIssues(end, followingBoundary, repeatedSyncAt)) {
      expect(replayed.committedOccurrences).toHaveLength(0);
    }
    await deliverConflicts(true);
    expect((await runs()).map((run) => run.run_id)).toEqual(initialRuns.map((run) => run.run_id));
    expect((await tickets()).map((ticket) => ticket.ticket_id)).toEqual(
      initialTickets.map((ticket) => ticket.ticket_id),
    );

    await resolvePoolAllocationConflict(db, tenant, {
      poolSubjectMappingId,
      allocationSubjectKey: 'transfer-seat',
      clientId: beta,
      effectiveAt: resolvedAt,
      resolvedBy: actorId,
    });
    expect(await readPool(resolvedAt)).toMatchObject({
      totalFundedQuantity: '40.000000',
      totalAssignedQuantity: '36.000000',
      residualQuantity: '4.000000',
      hasConflicts: false,
    });
    for (const recovered of await syncIssues(resolvedAt, followingBoundary, resolvedAt)) {
      expect(recovered.openedIssues.map((issue) => issue.issue_code)).not.toContain(conflictCode);
    }
    expect(await readIssued(alphaInvoice, alphaPortal)).toEqual(alphaBefore);
    expect(await readIssued(betaInvoice, betaPortal)).toEqual(betaBefore);

    expect(
      await scoped.table('workflow_action_invocations').where({ action_id: 'tickets.create' }),
    ).toMatchObject([{ status: 'SUCCEEDED', idempotency_key: `${tenant}:${sharedKey}` }]);
    const created = await tickets();
    expect(created.map((ticket) => ticket.title)).toEqual(['S20 overlapping directory attribution']);
  }, 60_000);
});
