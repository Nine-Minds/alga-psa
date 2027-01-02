import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace')
);

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceReaderError,
  acknowledgeMarketplaceBillingIssue,
  applyIdentityPartitionResolver,
  assignProductPricingPolicy,
  createContractItemBinding,
  createMarketplaceConnectionAndSources,
  createMarketplaceProviderRegistry,
  createPricingPolicy,
  evaluateClientBillingHoldsForPeriod,
  getMarketplaceBillingIssueDetail,
  inspectMarketplaceSourceRun,
  insertMarketplaceObservationDeduplicated,
  linkSubscriptionToPool,
  listMarketplaceBillingIssueQueue,
  listMarketplaceSyncHealthOverview,
  mapAndReEvaluateMarketplaceIssue,
  recordMappingReview,
  recordSupplierOfferCost,
  resolveMarketplaceBillingIssue,
  retryMarketplaceSourceIngestion,
  runMarketplaceReader,
  syncReconciliationIssuesForBinding,
  updateMarketplaceConnectionConfig,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  type MarketplaceProviderRegistration,
  type MarketplaceReaderRequest,
  type MarketplaceReaderResponse,
} from '@ee/lib/integrations/marketplace';
import { ensureTestAppRole, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T016 Real-PostgreSQL Integration Suite (plan pl-1c2265e9, slice S16, F032 & F035).
 *
 * Exercises:
 * 1. Connection setup with tenant-scoped secret references (rejecting raw secrets)
 * 2. Inspecting a failed/aborted staged page + stale/partial coverage + row rejection
 * 3. Retrying the failed page through the CAS runner without duplicating committed observations
 * 4. Billing issue queue with expected pool residual separated from actionable exceptions,
 *    links to source evidence, client contract, and affected draft invoices
 * 5. Acknowledge (with reason, preserving active billing hold) & Resolve (with audit history)
 * 6. Map action repairing an unmapped subject/offer and updating ONLY the affected binding/issue
 *    while leaving an unrelated client's binding and draft invoice completely untouched
 * 7. Strict cross-tenant isolation
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceOperationsS16.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s16_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s16-migrations-')
  );
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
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
    pool: { min: 0, max: 3 },
  });
}

async function seedContractAndDraftInvoice(
  conn: Knex,
  tenant: string,
  params: {
    clientId: string;
    serviceId: string;
    contractName: string;
    invoiceNumber: string;
    currencyCode: string;
    totalAmountMinorUnits: number;
    quantity: number;
    periodStart: string;
    periodEnd: string;
  }
): Promise<{
  contractId: string;
  clientContractId: string;
  contractLineId: string;
  invoiceId: string;
}> {
  const scoped = tenantDb(conn, tenant);
  const contractId = randomUUID();
  const clientContractId = randomUUID();
  const contractLineId = randomUUID();
  const invoiceId = randomUUID();

  await scoped.table('contracts').insert({
    tenant,
    contract_id: contractId,
    contract_name: params.contractName,
    billing_frequency: 'monthly',
    is_active: true,
    status: 'active',
    is_template: false,
    currency_code: params.currencyCode,
    owner_client_id: params.clientId,
  });

  await scoped.table('client_contracts').insert({
    tenant,
    client_contract_id: clientContractId,
    client_id: params.clientId,
    contract_id: contractId,
    start_date: params.periodStart.slice(0, 10),
    end_date: null,
    is_active: true,
    status: 'pending',
  });

  await scoped.table('contract_lines').insert({
    tenant,
    contract_line_id: contractLineId,
    contract_line_name: `${params.contractName} — Seats`,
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
    service_id: params.serviceId,
    quantity: params.quantity,
    custom_rate: null,
  });

  await scoped.table('contract_line_service_configuration').insert({
    tenant,
    config_id: randomUUID(),
    contract_line_id: contractLineId,
    service_id: params.serviceId,
    configuration_type: 'Fixed',
    quantity: params.quantity,
    custom_rate: null,
  });

  await scoped.table('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    invoice_number: params.invoiceNumber,
    invoice_date: params.periodStart,
    due_date: params.periodEnd,
    total_amount: params.totalAmountMinorUnits,
    subtotal: params.totalAmountMinorUnits,
    tax: 0,
    status: 'draft',
    client_id: params.clientId,
    client_contract_id: clientContractId,
    currency_code: params.currencyCode,
    billing_period_start: params.periodStart.slice(0, 10),
    billing_period_end: params.periodEnd.slice(0, 10),
  });

  await scoped.table('invoice_items').insert({
    tenant,
    item_id: randomUUID(),
    invoice_id: invoiceId,
    service_id: params.serviceId,
    client_contract_id: clientContractId,
    description: params.contractName,
    quantity: params.quantity,
    unit_price: Math.round(params.totalAmountMinorUnits / Math.max(params.quantity, 1)),
    total_price: params.totalAmountMinorUnits,
    net_amount: params.totalAmountMinorUnits,
    is_manual: false,
    is_discount: false,
    is_taxable: false,
  });

  return { contractId, clientContractId, contractLineId, invoiceId };
}

describeDb('T016: Marketplace Sync Health & Billing Issue Queue (Real PostgreSQL)', () => {
  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    const admin = await createAdminKnex('postgres');
    try {
      await ensureTestAppRole(admin);
      await admin.raw(`CREATE DATABASE "${databaseName}"`);
    } finally {
      await admin.destroy();
    }

    db = await createAdminKnex(databaseName);
    await db.migrate.latest();
  }, 180_000);

  afterAll(async () => {
    if (db) {
      await db.destroy().catch(() => undefined);
    }
    const admin = await createAdminKnex('postgres').catch(() => null);
    if (admin) {
      try {
        await admin.raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [databaseName]
        );
        await admin.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await admin.destroy().catch(() => undefined);
      }
    }
    if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('T016 end-to-end: inspects failed page & retries to recovery, separates expected pool residuals, preserves hold on acknowledge, and repairs only affected client on Map', async () => {
    const tenant1 = await createTenant(db, { name: 'S16 MSP Primary' });
    const tenant2 = await createTenant(db, { name: 'S16 MSP Isolated' });

    const periodStart = '2026-10-27T00:00:00.000Z';
    const periodEnd = '2026-11-26T00:00:00.000Z';
    const observedAt = '2026-11-05T10:00:00.000Z';

    // 1. Register a deterministic two-page procurement fixture where page 2 fails once then recovers on retry
    let failPage2 = true;
    const registry = createMarketplaceProviderRegistry();
    const providerReg: MarketplaceProviderRegistration = {
      providerKey: 's16-fixture-dist',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'S16 Synthetic Distributor',
      readerKinds: ['procurement'],
      feedModes: ['snapshot'],
      removalSemantics: ['complete_snapshot_absence'],
      measures: [
        {
          measure: 'purchased_seats',
          displayName: 'Purchased Seats',
          entityFamilies: ['subscription_term'],
          valueType: 'integer_seat',
          supportedUnits: ['seat'],
          currencyRequirement: 'none',
        },
      ],
      streams: [
        {
          streamKey: 'subscriptions',
          readerKind: 'procurement',
          displayName: 'Distributor Subscriptions',
          entityFamilies: ['subscription_term'],
          feedModes: ['snapshot'],
          removalSemantics: 'complete_snapshot_absence',
          measures: ['purchased_seats'],
        },
      ],
      credentialRequirements: [
        {
          key: 'client_secret',
          label: 'OAuth Secret',
          required: true,
          storageMode: 'tenant_secret_ref',
          secretKind: 'oauth_client_secret',
          description: 'Tenant secret reference for S16 fixture distributor.',
        },
      ],
      readers: {
        procurement: {
          kind: 'procurement',
          readPage: async (req: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> => {
            if (req.checkpoint === null) {
              return {
                records: [
                  {
                    entityFamily: 'subscription_term',
                    subject: {
                      accountScope: req.accountScope,
                      providerNamespace: req.providerNamespace,
                      entityFamily: 'subscription_term',
                      externalId: 'sub-pool-main',
                      displayName: 'M365 Shared Pool Subscription',
                    },
                    measure: 'purchased_seats',
                    unit: 'seat',
                    quantityValue: '40',
                    effective: {
                      effectiveAt: '2026-10-27T00:00:00.000Z',
                      effectiveDateBasis: 'source_effective',
                    },
                    observedAt,
                    sourceEvidenceRef: 's16-page-1:row-1',
                    sourceRevision: 'rev-1',
                    contentFingerprint: 'fp-s16-sub-1',
                    valueStatus: 'present',
                  },
                ],
                nextCheckpoint: 'cursor-page-2',
                coverage: {
                  accountScope: req.accountScope,
                  providerNamespace: req.providerNamespace,
                  streamKey: req.streamKey,
                  windowStart: periodStart,
                  windowEnd: periodEnd,
                  authoritative: true,
                },
                mode: 'snapshot',
                completeness: 'partial',
                rowRejections: [
                  {
                    code: 'row_rejection',
                    sourceEvidenceRef: 's16-page-1:row-2',
                    externalId: 'sub-bad',
                    entityFamily: 'subscription_term',
                    reason: 'Negative seat balance rejected',
                    field: 'quantityValue',
                  },
                ],
              };
            }

            if (failPage2) {
              throw new MarketplaceReaderError({
                code: 'retryable',
                message: 'Transient distributor timeout on page 2',
              });
            }

            return {
              records: [
                {
                  entityFamily: 'subscription_term',
                  subject: {
                    accountScope: req.accountScope,
                    providerNamespace: req.providerNamespace,
                    entityFamily: 'subscription_term',
                    externalId: 'sub-addon',
                    displayName: 'Defender Add-on Subscription',
                  },
                  measure: 'purchased_seats',
                  unit: 'seat',
                  quantityValue: '10',
                  effective: {
                    effectiveAt: '2026-10-27T00:00:00.000Z',
                    effectiveDateBasis: 'source_effective',
                  },
                  observedAt: '2026-11-05T10:05:00.000Z',
                  sourceEvidenceRef: 's16-page-2:row-1',
                  sourceRevision: 'rev-1',
                  contentFingerprint: 'fp-s16-sub-2',
                  valueStatus: 'present',
                },
              ],
              nextCheckpoint: null,
              coverage: {
                accountScope: req.accountScope,
                providerNamespace: req.providerNamespace,
                streamKey: req.streamKey,
                windowStart: periodStart,
                windowEnd: periodEnd,
                authoritative: true,
              },
              mode: 'snapshot',
              completeness: 'complete',
              rowRejections: [],
            };
          },
        },
      },
    };
    registry.register(providerReg);

    // Raw secret field rejected on connection creation
    await expect(
      createMarketplaceConnectionAndSources(
        db,
        tenant1,
        {
          providerKey: 's16-fixture-dist',
          displayName: 'Bad Raw Secret Connection',
          credentialSecretRefs: { secretValue: 'do-not-store-raw' },
        },
        { registry }
      )
    ).rejects.toMatchObject({ code: 'raw_credential_rejected' });

    // Create connection + source with tenant-scoped secret ref
    const { connection, sources } = await createMarketplaceConnectionAndSources(
      db,
      tenant1,
      {
        providerKey: 's16-fixture-dist',
        displayName: 'Primary Distributor Feed',
        credentialSecretRefs: { client_secret: 'tenant/s16/dist-oauth-ref' },
        sources: [
          {
            accountScope: 'reseller-main',
            providerNamespace: 'prod',
            readerKind: 'procurement',
            streamKey: 'subscriptions',
            feedMode: 'snapshot',
            removalSemantics: 'complete_snapshot_absence',
          },
        ],
      },
      { registry }
    );
    const source = sources[0];

    // 2. Run ingestion with failing page 2 -> page 1 commits, run ends failed_retryable with partial coverage
    const failedRun = await runMarketplaceReader({
      conn: db,
      tenant: tenant1,
      connectionId: connection.connection_id,
      sourceId: source.source_id,
      registry,
      resolveSecret: async () => 'resolved-ephemeral-token',
      maxRetries: 0,
      sleep: async () => undefined,
      now: () => new Date('2026-11-05T10:00:00.000Z'),
    });
    expect(failedRun.status).toBe('failed_retryable');
    expect(failedRun.recordsAccepted).toBe(1);
    expect(failedRun.recordsRejected).toBe(1);

    // Record an aborted staged page to verify staged-page inspection & retry
    const [abortedPage] = await tenantDb(db, tenant1)
      .table('marketplace_ingestion_staged_pages')
      .insert({
        tenant: tenant1,
        connection_id: connection.connection_id,
        source_id: source.source_id,
        run_id: failedRun.runId,
        page_sequence: 2,
        requested_checkpoint: 'cursor-page-2',
        expected_checkpoint_version: '1',
        next_checkpoint: null,
        feed_mode: 'snapshot',
        completeness: 'partial',
        coverage_scope: JSON.stringify({ windowStart: periodStart, windowEnd: periodEnd }),
        record_count: 1,
        status: 'aborted',
        abort_reason: 'Transient distributor timeout on page 2',
      })
      .returning('*');

    // Inspect sync health overview & drill-down
    const overviewBefore = await listMarketplaceSyncHealthOverview(db, tenant1, {
      registry,
      asOfNow: '2026-11-06T12:00:00.000Z',
      staleAfterMs: 3600_000,
    });
    expect(overviewBefore.connections).toHaveLength(1);
    expect(overviewBefore.connections[0].sources[0].coverageStatus).toBe('partial');
    expect(overviewBefore.connections[0].sources[0].failedPageCount).toBe(1);
    expect(overviewBefore.connections[0].sources[0].rowRejectionCount).toBe(1);
    expect(overviewBefore.connections[0].sources[0].isStale).toBe(true);

    const inspectBefore = await inspectMarketplaceSourceRun(
      db,
      tenant1,
      connection.connection_id,
      source.source_id,
      { runId: failedRun.runId, registry }
    );
    expect(inspectBefore.stagedPages.some((p) => p.stagedPageId === abortedPage.staged_page_id && p.status === 'aborted')).toBe(true);
    expect(inspectBefore.rowRejections).toHaveLength(1);
    expect(inspectBefore.rowRejections[0].reason).toBe('Negative seat balance rejected');

    // 3. Recover page 2 and retry via retryMarketplaceSourceIngestion
    failPage2 = false;
    const retryResult = await retryMarketplaceSourceIngestion(
      db,
      tenant1,
      {
        connectionId: connection.connection_id,
        sourceId: source.source_id,
        stagedPageId: abortedPage.staged_page_id,
        actor: 'admin@msp.test',
      },
      {
        registry,
        resolveSecret: async () => 'resolved-ephemeral-token',
        now: () => new Date('2026-11-05T10:05:00.000Z'),
        sleep: async () => undefined,
      }
    );
    expect(retryResult.runResult.status).toBe('completed');
    expect(retryResult.retriedStagedPageId).toBe(abortedPage.staged_page_id);
    expect(retryResult.health.latestCompleteness).toBe('complete');
    expect(retryResult.health.isStale).toBe(false);

    // Verify page 1 observation was NOT duplicated
    const obsCount = await tenantDb(db, tenant1)
      .table('marketplace_observations')
      .where({ connection_id: connection.connection_id, source_id: source.source_id })
      .count('* as cnt')
      .first();
    expect(Number(obsCount?.cnt)).toBe(2);

    // 4. Set up two clients in tenant1:
    //    Client A -> assigned binding with unmapped offer/missing price evidence + draft invoice DRAFT-A
    //    Client B -> independent healthy binding + draft invoice DRAFT-B + expected unused pool residual
    const clientA = await createClient(db, tenant1, 'Alpha Medical Group');
    const clientB = await createClient(db, tenant1, 'Beta Logistics LLC');

    const serviceTypeId = randomUUID();
    await tenantDb(db, tenant1).table('service_types').insert({
      id: serviceTypeId,
      tenant: tenant1,
      name: 'SaaS Seat License',
      is_active: true,
      description: 'Recurring SaaS seat licenses',
      order_number: 1,
      standard_service_type_id: null,
    });

    const product = await db.transaction((trx) =>
      createProductCore(trx, tenant1, {
        service_name: 'Microsoft 365 Business Premium',
        sku: 'M365-BP',
        custom_service_type_id: serviceTypeId,
        cost_currency: 'EUR',
        currency_code: 'EUR',
        default_rate: 2200,
        unit_of_measure: 'seat',
      })
    );

    const productB = await db.transaction((trx) =>
      createProductCore(trx, tenant1, {
        service_name: 'Microsoft Defender for Business',
        sku: 'MDB-SEAT',
        custom_service_type_id: serviceTypeId,
        cost_currency: 'EUR',
        currency_code: 'EUR',
        default_rate: 800,
        unit_of_measure: 'seat',
      })
    );

    // Also seed an active 'service' catalogue item so lookupOptions.products includes both products and services
    const serviceCatalogItemId = randomUUID();
    await tenantDb(db, tenant1).table('service_catalog').insert({
      tenant: tenant1,
      service_id: serviceCatalogItemId,
      service_name: 'Managed Seat Add-on Service',
      sku: 'SVC-SEAT-ADDON',
      item_kind: 'service',
      billing_method: 'usage',
      is_active: true,
      default_rate: 1500,
      unit_of_measure: 'seat',
      custom_service_type_id: serviceTypeId,
    });

    const contractA = await seedContractAndDraftInvoice(db, tenant1, {
      clientId: clientA,
      serviceId: product.serviceId,
      contractName: 'Alpha Annual MSP Agreement',
      invoiceNumber: 'DRAFT-ALPHA-001',
      currencyCode: 'EUR',
      totalAmountMinorUnits: 44000,
      quantity: 20,
      periodStart,
      periodEnd,
    });

    // Second contract for the SAME client sharing the SAME product, plus an unrelated empty draft
    await seedContractAndDraftInvoice(db, tenant1, {
      clientId: clientA,
      serviceId: product.serviceId,
      contractName: 'Alpha Branch Office Agreement',
      invoiceNumber: 'DRAFT-ALPHA-SECOND',
      currencyCode: 'EUR',
      totalAmountMinorUnits: 11000,
      quantity: 5,
      periodStart,
      periodEnd,
    });
    await tenantDb(db, tenant1).table('invoices').insert({
      tenant: tenant1,
      invoice_id: randomUUID(),
      invoice_number: 'DRAFT-ALPHA-EMPTY',
      invoice_date: periodStart,
      due_date: periodEnd,
      total_amount: 0,
      subtotal: 0,
      tax: 0,
      status: 'draft',
      client_id: clientA,
      client_contract_id: null,
      currency_code: 'EUR',
      billing_period_start: periodStart.slice(0, 10),
      billing_period_end: periodEnd.slice(0, 10),
    });

    const contractB = await seedContractAndDraftInvoice(db, tenant1, {
      clientId: clientB,
      serviceId: productB.serviceId,
      contractName: 'Beta Standard MSP Agreement',
      invoiceNumber: 'DRAFT-BETA-002',
      currencyCode: 'EUR',
      totalAmountMinorUnits: 12800,
      quantity: 16,
      periodStart,
      periodEnd,
    });

    // Map the procured subscription and create a shared pool with 40 seats funded, 36 assigned (20 Alpha + 16 Beta -> 4 unused residual)
    const subIdentity = await tenantDb(db, tenant1)
      .table('marketplace_external_identities')
      .where({ connection_id: connection.connection_id, external_id: 'sub-pool-main' })
      .first();

    const poolIdentity = await upsertMarketplaceExternalIdentity(db, tenant1, {
      connectionId: connection.connection_id,
      accountScope: 'reseller-main',
      providerNamespace: 'prod',
      entityFamily: 'pool',
      externalId: 'pool-m365-shared',
      displayName: 'Shared M365 Pool',
    });

    // Create an unmapped supplier offer & mapping review for Client A's derived pricing
    const unmappedOffer = await upsertSupplierOffer(db, tenant1, {
      connectionId: connection.connection_id,
      offerKey: 's16-dist::M365-BP-UNMAPPED',
      vendorSku: 'DIST-M365-UNMAPPED',
      offerName: 'Distributor M365 BP Unmapped Offer',
      billingTerm: 'monthly',
      commitmentTerm: 'annual',
      costAuthorityPolicy: 'provider_api',
      mappingStatus: 'unmapped',
    });

    await recordSupplierOfferCost(db, tenant1, {
      supplierOfferId: unmappedOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unitCost: '16.000000',
      currencyCode: 'EUR',
      unit: 'seat',
      effectiveStart: '2026-10-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt,
      sourceEvidenceRef: 's16-cost-ev-1',
      contentFingerprint: 'fp-s16-cost-1',
    });

    const openReview = await recordMappingReview(db, tenant1, {
      subjectKind: 'offer',
      subjectKey: 's16-dist::M365-BP-UNMAPPED',
      reviewStatus: 'unmapped',
      connectionId: connection.connection_id,
      supplierOfferId: unmappedOffer.supplier_offer_id,
      accountScope: 'reseller-main',
      externalSku: 'DIST-M365-UNMAPPED',
      displayName: 'Distributor M365 BP Unmapped Offer',
      reasonCode: 'no_product_match',
      reasonDetail: 'Supplier offer DIST-M365-UNMAPPED is not yet linked to an Alga product.',
      candidates: [],
      retainedEvidenceRefs: ['s16-cost-ev-1'],
      seenAt: observedAt,
    });

    const subMapping = await upsertSubscriptionMapping(db, tenant1, {
      connectionId: connection.connection_id,
      externalIdentityId: subIdentity.identity_id,
      serviceId: product.serviceId,
      unitOfMeasure: 'seat',
      mappingStatus: 'mapped',
    });

    const poolMapping = await upsertPoolMapping(db, tenant1, {
      connectionId: connection.connection_id,
      externalIdentityId: poolIdentity.identity_id,
      serviceId: product.serviceId,
      unitOfMeasure: 'seat',
      mappingStatus: 'mapped',
    });

    await linkSubscriptionToPool(db, tenant1, {
      poolSubjectMappingId: poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: subMapping.subject_mapping_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Allocate 20 seats to Client A and 16 seats to Client B (4 unused residual at pool scope)
    await applyIdentityPartitionResolver(db, tenant1, {
      poolSubjectMappingId: poolMapping.subject_mapping_id,
      effectiveAt: '2026-10-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt,
      subjects: [
        {
          allocationSubjectKey: 'alpha-users',
          quantity: '20.000000',
          unit: 'seat',
          sourceEvidenceRef: 's16-alloc-alpha',
        },
        {
          allocationSubjectKey: 'beta-users',
          quantity: '16.000000',
          unit: 'seat',
          sourceEvidenceRef: 's16-alloc-beta',
        },
      ],
      resolver: {
        resolverKey: 's16-fixture-partition',
        resolvePartition: async () => [
          {
            allocationSubjectKey: 'alpha-users',
            status: 'unique',
            clientId: clientA,
            partitionRuleRef: 'rule-alpha',
          },
          {
            allocationSubjectKey: 'beta-users',
            status: 'unique',
            clientId: clientB,
            partitionRuleRef: 'rule-beta',
          },
        ],
      },
    });

    // Create an independent mapped offer for Client B on productB so Client B is healthy & unrelated
    const mappedOfferB = await upsertSupplierOffer(db, tenant1, {
      connectionId: connection.connection_id,
      offerKey: 's16-dist::MDB-MAPPED-B',
      vendorSku: 'DIST-MDB-MAPPED-B',
      offerName: 'Distributor Defender Mapped Offer',
      serviceId: productB.serviceId,
      billingTerm: 'monthly',
      commitmentTerm: 'annual',
      costAuthorityPolicy: 'provider_api',
      mappingStatus: 'mapped',
    });
    await recordSupplierOfferCost(db, tenant1, {
      supplierOfferId: mappedOfferB.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unitCost: '6.000000',
      currencyCode: 'EUR',
      unit: 'seat',
      effectiveStart: '2026-10-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt,
      sourceEvidenceRef: 's16-cost-b',
      contentFingerprint: 'fp-s16-cost-b',
    });

    const policy = await createPricingPolicy(db, tenant1, {
      policyKey: 's16-markup-25',
      policyName: 'S16 25% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.250000',
        currencyCode: 'EUR',
        unitOfMeasure: 'seat',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignProductPricingPolicy(db, tenant1, {
      serviceId: product.serviceId,
      policyId: policy.policy.policy_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const bindingA = await createContractItemBinding(db, tenant1, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: product.serviceId,
      subjectMappingId: poolMapping.subject_mapping_id,
      supplierOfferId: null,
      costAuthorityPolicy: 'provider_api',
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const bindingB = await createContractItemBinding(db, tenant1, {
      clientContractId: contractB.clientContractId,
      contractLineId: contractB.contractLineId,
      serviceId: productB.serviceId,
      subjectMappingId: null,
      supplierOfferId: mappedOfferB.supplier_offer_id,
      costAuthorityPolicy: 'provider_api',
      quantityAuthority: 'cost_only',
      measure: 'purchased_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Also seed a second actionable issue on Client B (e.g., billed_quantity_variance via different billed qty) or keep Client B completely clean!
    // Let's keep Client B completely clean so we verify Client B stays untouched!
    const syncA = await syncReconciliationIssuesForBinding(db, tenant1, {
      bindingId: bindingA.binding_id,
      periodStart,
      periodEnd,
      asOfNow: '2026-11-05T10:10:00.000Z',
      targetCurrencyCode: 'EUR',
    });
    expect(syncA.openedIssues.length).toBeGreaterThanOrEqual(1);
    const issueA = syncA.openedIssues[0];
    expect(issueA.supplier_offer_id).toBeNull();

    const syncB = await syncReconciliationIssuesForBinding(db, tenant1, {
      bindingId: bindingB.binding_id,
      periodStart,
      periodEnd,
      asOfNow: '2026-11-05T10:10:00.000Z',
      targetCurrencyCode: 'EUR',
    });
    expect(syncB.openedIssues).toHaveLength(0);

    // 5. Inspect Billing Issue Queue
    const queue = await listMarketplaceBillingIssueQueue(db, tenant1, {
      asOfNow: '2026-11-05T10:10:00.000Z',
      registry,
    });
    expect(queue.issues.length).toBeGreaterThanOrEqual(1);
    const queuedIssueA = queue.issues.find((i) => i.issueId === issueA.issue_id)!;
    expect(queuedIssueA.clientName).toBe('Alpha Medical Group');
    expect(queuedIssueA.contractName).toBe('Alpha Annual MSP Agreement');
    expect(queuedIssueA.serviceName).toBe('Microsoft 365 Business Premium');
    expect(queuedIssueA.subjectExternalIdentityId).toBe(poolIdentity.identity_id);
    expect(queuedIssueA.subjectFamily).toBe('pool');
    expect(queuedIssueA.subjectConnectionId).toBe(connection.connection_id);
    expect(queuedIssueA.links.contractHref).toContain(contractA.clientContractId);
    expect(queuedIssueA.links.affectedDraftInvoices.map((d) => d.invoiceNumber)).toEqual([
      'DRAFT-ALPHA-001',
    ]);
    // Both 'product' and 'service' active catalogue items appear in lookupOptions.products
    expect(queue.lookupOptions.products.map((p) => p.serviceId)).toEqual(
      expect.arrayContaining([product.serviceId, serviceCatalogItemId])
    );

    // Expected unused pool capacity (4 seats) is separated cleanly from actionable exceptions
    expect(
      queue.expectedVariances.some(
        (ev) => ev.code === 'expected_pool_residual' && ev.poolResidualQuantity === '4.000000'
      )
    ).toBe(true);
    expect(queue.mappingReviews.some((r) => r.reviewId === openReview.review_id)).toBe(true);

    // 6. Acknowledge Client A's issue -> status becomes acknowledged, hold MUST remain active!
    await acknowledgeMarketplaceBillingIssue(db, tenant1, {
      issueId: issueA.issue_id,
      actor: 'billing-op@msp.test',
      reason: 'Reviewing unmapped distributor offer before release',
    });
    const holdAfterAck = await evaluateClientBillingHoldsForPeriod(db, tenant1, {
      clientId: clientA,
      periodStart,
      periodEnd,
      asOfNow: '2026-11-05T10:10:00.000Z',
      targetCurrencyCode: 'EUR',
    });
    expect(holdAfterAck.heldCount).toBe(1);

    const detailAfterAck = await getMarketplaceBillingIssueDetail(db, tenant1, issueA.issue_id, {
      registry,
      asOfNow: '2026-11-05T10:10:00.000Z',
    });
    expect(detailAfterAck.issue.status).toBe('acknowledged');
    expect(detailAfterAck.history.map((h) => h.eventType)).toEqual(['opened', 'acknowledged']);

    // Snapshot Client B draft invoice before Map repair
    const draftBBefore = await tenantDb(db, tenant1)
      .table('invoices')
      .where({ invoice_id: contractB.invoiceId })
      .first();

    // 7. Repair unmapped offer via Map action WITHOUT passing periodStart/periodEnd (mirroring UI submission)
    //    on a non-current-month 27th-26th billing cycle -> infers actual period via affected bindings & resolves issueA
    const mapResult = await mapAndReEvaluateMarketplaceIssue(
      db,
      tenant1,
      {
        mode: 'mapping_review',
        reviewId: openReview.review_id,
        targetKind: 'product',
        targetId: product.serviceId,
        actor: 'billing-op@msp.test',
        resolutionNote: 'Mapped DIST-M365-UNMAPPED to Microsoft 365 Business Premium',
      },
      { asOfNow: '2026-12-19T10:15:00.000Z' }
    );
    expect(mapResult.resolvedReview?.review_status).toBe('resolved');
    expect(mapResult.reEvaluation?.periodStart).toBe(periodStart);
    expect(mapResult.reEvaluation?.periodEnd).toBe(periodEnd);
    expect(mapResult.reEvaluation?.evaluatedBindingIds).toEqual([bindingA.binding_id]);
    expect(mapResult.reEvaluation?.evaluatedBindingIds).not.toContain(bindingB.binding_id);

    const detailAfterMap = await getMarketplaceBillingIssueDetail(db, tenant1, issueA.issue_id, {
      registry,
      asOfNow: '2026-11-05T10:15:00.000Z',
    });
    expect(detailAfterMap.issue.status).toBe('resolved');
    expect(detailAfterMap.issue.resolutionKind).toBe('mapping_repaired');

    // Client B's draft invoice is completely untouched
    const draftBAfter = await tenantDb(db, tenant1)
      .table('invoices')
      .where({ invoice_id: contractB.invoiceId })
      .first();
    expect(draftBAfter).toEqual(draftBBefore);

    // 8. Exercise explicit operator Resolve on an issue (open a stale/missing issue via disabling connection)
    await updateMarketplaceConnectionConfig(
      db,
      tenant1,
      connection.connection_id,
      { status: 'disabled' },
      { registry }
    );
    const staleSync = await syncReconciliationIssuesForBinding(db, tenant1, {
      bindingId: bindingA.binding_id,
      periodStart,
      periodEnd,
      asOfNow: '2026-11-05T10:20:00.000Z',
      targetCurrencyCode: 'EUR',
    });
    expect(staleSync.openedIssues.length).toBeGreaterThanOrEqual(1);
    const staleIssue = staleSync.openedIssues[0];
    await resolveMarketplaceBillingIssue(db, tenant1, {
      issueId: staleIssue.issue_id,
      actor: 'billing-admin@msp.test',
      reason: 'Connection intentionally disabled during distributor migration',
    });
    const resolvedDetail = await getMarketplaceBillingIssueDetail(db, tenant1, staleIssue.issue_id, {
      registry,
    });
    expect(resolvedDetail.issue.status).toBe('resolved');
    expect(resolvedDetail.issue.resolutionKind).toBe('operator_resolved');
    expect(resolvedDetail.history.map((h) => h.eventType)).toEqual(['opened', 'resolved']);

    // 9. Cross-tenant isolation: tenant2 sees zero connections, issues, or reviews from tenant1
    const tenant2Overview = await listMarketplaceSyncHealthOverview(db, tenant2, { registry });
    expect(tenant2Overview.connections).toEqual([]);
    const tenant2Queue = await listMarketplaceBillingIssueQueue(db, tenant2, { registry });
    expect(tenant2Queue.issues).toEqual([]);
    expect(tenant2Queue.mappingReviews).toEqual([]);
  }, 60_000);
});
