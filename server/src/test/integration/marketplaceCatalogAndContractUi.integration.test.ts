import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  extractMarketplaceRowsFromSpreadsheet,
  inferPriceBookMapping,
  inspectSpreadsheet,
} from '@alga-psa/migration-connectors/csv';
import {
  applyCatalogPricingPublication,
  applyContractItemPricingPublication,
  applyMarketplaceSpreadsheetImport,
  assignContractItemPricingPolicy,
  assignProductPricingPolicy,
  createContractItemBinding,
  createPricingPolicy,
  insertMarketplaceConnection,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  listOfferCostEntries,
  listPricingPublications,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  previewCatalogPricingPublication,
  previewContractItemPricingPublication,
  previewMarketplaceSpreadsheetImport,
  readClientPoolAllocationsAsOf,
  readClientPoolAllocationsForPeriod,
  reconcileContractItemBindingForPeriod,
  recordManualSupplierCost,
  recordPoolAllocationOutcomes,
  recordSupplierOfferCost,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T017 — Billing Admins Map Supplier Offers, Set Price Rules, and Preview
 * Contract Bindings (plan pl-1c2265e9, slice S17, features F033, F034).
 *
 * Exercises against real migrated PostgreSQL:
 *  1. Extended CSV spreadsheet with wholesale buy cost, suggested retail (MSRP),
 *     and MSP sell price columns with labelled destinations.
 *  2. Competing CSV-vs-API cost source-of-authority enforcement & preservation.
 *  3. Reusable product & contract-item pricing policies + catalogue/contract
 *     first-eligible-period previews.
 *  4. Client-scoped shared-pool allocation reads (no cross-client leak, no residual attribution).
 *  5. Idempotent double-apply asserting zero duplicates and exact equality
 *     between previewed and persisted catalogue & contract prices.
 *  6. Manual dated cost attribution, fixed-rate immunity, and default-off `marketplace-subscriptions` flag.
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s17_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let tempCsvDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s17-migrations-'));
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
    pool: { min: 0, max: 2 },
  });
}

async function seedTenantEnvironment(conn: Knex, tenant: string, currencyCode: string) {
  const dbT = tenantDb(conn, tenant);
  const serviceTypeId = randomUUID();
  const vendorId = randomUUID();

  await dbT.table('service_types').insert({
    id: serviceTypeId,
    tenant,
    name: 'Cloud Subscriptions',
    is_active: true,
    description: 'Recurring cloud licences',
    order_number: 1,
    standard_service_type_id: null,
  });

  await dbT.table('vendors').insert({
    vendor_id: vendorId,
    tenant,
    vendor_name: 'Pax8',
    is_active: true,
    created_at: conn.fn.now(),
    updated_at: conn.fn.now(),
  });

  const createdProduct = await conn.transaction((trx) => createProductCore(trx, tenant, {
    service_name: 'Microsoft 365 Business Premium',
    sku: 'M365-BP',
    description: 'M365 Business Premium seat licence',
    custom_service_type_id: serviceTypeId,
    unit_of_measure: 'seat',
    prices: [{ currency_code: currencyCode, rate: 2200 }],
  }));

  return {
    serviceTypeId,
    vendorId,
    product: { service_id: createdProduct.serviceId, ...createdProduct.row },
  };
}

async function seedClientContractLine(
  conn: Knex,
  tenant: string,
  params: {
    clientId: string;
    serviceId: string;
    currencyCode: string;
    quantity: number;
    unitRateMinor: number;
    startDate: string;
    renewalDate: string;
  }
) {
  const dbT = tenantDb(conn, tenant);
  const contractId = randomUUID();
  const clientContractId = randomUUID();
  const contractLineId = randomUUID();
  const configId = randomUUID();

  await dbT.table('contracts').insert({
    contract_id: contractId,
    tenant,
    contract_name: `Managed Licensing ${params.clientId.slice(0, 6)}`,
    billing_frequency: 'monthly',
    currency_code: params.currencyCode,
    is_active: true,
    status: 'pending',
    is_template: false,
    owner_client_id: params.clientId,
  });

  await dbT.table('contract_lines').insert({
    contract_line_id: contractLineId,
    tenant,
    contract_id: contractId,
    contract_line_name: 'M365 Seat Licensing',
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    billing_timing: 'arrears',
    enable_proration: true,
    billing_cycle_alignment: 'start',
    cadence_owner: 'contract',
    rate_provenance: 'custom',
    custom_rate: params.unitRateMinor,
    is_active: true,
    is_template: false,
  });

  await dbT.table('contract_line_services').insert({
    tenant,
    contract_line_id: contractLineId,
    service_id: params.serviceId,
    quantity: params.quantity,
    custom_rate: params.unitRateMinor,
  });

  await dbT.table('contract_line_service_configuration').insert({
    config_id: configId,
    tenant,
    contract_line_id: contractLineId,
    service_id: params.serviceId,
    configuration_type: 'Fixed',
    custom_rate: params.unitRateMinor,
    quantity: params.quantity,
  });

  await dbT.table('contract_line_service_fixed_config').insert({
    config_id: configId,
    tenant,
    base_rate: params.unitRateMinor,
    base_rate_basis: 'per_unit',
    rate_provenance: 'custom',
    pricing_basis: 'unit',
  });

  await dbT.table('client_contracts').insert({
    client_contract_id: clientContractId,
    tenant,
    client_id: params.clientId,
    contract_id: contractId,
    start_date: params.startDate,
    end_date: params.renewalDate,
    renewal_cycle_end: params.renewalDate,
    is_active: true,
    status: 'pending',
  });

  return { contractId, clientContractId, contractLineId, configId };
}

describeDb('Slice S17 — Marketplace Catalog, Spreadsheet Import, Client Allocations & Contract Binding Preview (T017)', () => {
  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    tempCsvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-s17-csv-'));

    db = await createTestDbConnection({
      databaseName,
      migrationsDir: mergedMigrationsDir,
      useAdmin: true,
    });
  }, 180_000);

  afterAll(async () => {
    if (db) await db.destroy().catch(() => undefined);
    const postgresAdmin = await createAdminKnex('postgres').catch(() => null);
    if (postgresAdmin) {
      try {
        await postgresAdmin.raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [databaseName]
        );
        await postgresAdmin.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await postgresAdmin.destroy().catch(() => undefined);
      }
    }
    if (mergedMigrationsDir) fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    if (tempCsvDir) fs.rmSync(tempCsvDir, { recursive: true, force: true });
  }, 60_000);

  it('T017 end-to-end: imports buy/retail/sell CSV, resolves competing API/CSV authority, applies product & contract policies, previews bindings with holds/last-good evidence, and applies twice idempotently', async () => {
    const tenantId = await createTenant(db, 'S17 Marketplace MSP');
    const actorUserId = randomUUID();
    const { vendorId, product } = await seedTenantEnvironment(db, tenantId, 'CAD');

    const clientA = await createClient(db, tenantId, 'Maple Leaf Logistics');
    const clientB = await createClient(db, tenantId, 'Northern Timber Co');

    // Seed an existing provider_api offer + API wholesale cost observation (18.00 CAD)
    const apiOffer = await upsertSupplierOffer(db, tenantId, {
      offerKey: 'api:pax8:pax8-m365-bp-ann:annual-monthly',
      serviceId: product.service_id,
      vendorId,
      vendorSku: 'PAX8-M365-BP-ANN',
      offerName: 'Microsoft 365 Business Premium (Annual/Monthly)',
      billingTerm: 'monthly',
      commitmentTerm: 'annual',
      unitOfMeasure: 'seat',
      currencyCode: 'CAD',
      resolvedBy: actorUserId,
    });

    await recordSupplierOfferCost(db, tenantId, {
      supplierOfferId: apiOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'CAD',
      unitCost: '18.000000',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-01T08:00:00.000Z',
      sourceEvidenceRef: 'pax8:api:offer-cost:v1',
      contentFingerprint: 'pax8:api:offer-cost:v1:18.000000',
    });

    // 1. Write a real CSV with Wholesale Cost, MSRP (reference-only), and MSP Sell Price in CAD
    const csvPath = path.join(tempCsvDir, 'pax8-cad-pricebook.csv');
    fs.writeFileSync(
      csvPath,
      [
        'SKU,Name,Vendor,Offer Code,Commitment Term,Billing Term,Unit,Wholesale Cost,MSRP,MSP Sell Price,Currency,Effective Date',
        'M365-BP,Microsoft 365 Business Premium,Pax8,PAX8-M365-BP-ANN,annual,monthly,seat,20.00,24.00,26.00,CAD,2026-07-01',
      ].join('\n') + '\n',
      'utf8'
    );

    const inspection = await inspectSpreadsheet(csvPath, { includeMarketplace: true });
    expect(inspection.monetaryDestinations).toEqual([
      expect.objectContaining({
        header: 'Wholesale Cost',
        destinationKind: 'wholesale_cost',
        writesToSupplierOfferCost: true,
        writesToCatalogSellPrice: false,
      }),
      expect.objectContaining({
        header: 'MSRP',
        destinationKind: 'suggested_retail_reference',
        writesToSupplierOfferCost: false,
        writesToCatalogSellPrice: false,
      }),
      expect.objectContaining({
        header: 'MSP Sell Price',
        destinationKind: 'catalog_sell_price',
        writesToCatalogSellPrice: true,
        writesToSupplierOfferCost: false,
      }),
    ]);

    const extracted = await extractMarketplaceRowsFromSpreadsheet(csvPath, inspection.mapping, {
      defaultCurrency: 'CAD',
      defaultEffectiveDate: '2026-07-01',
    });

    const baseJobConfig = {
      sourceDigest: 'sha256:t017-csv-digest-1',
      fileName: 'pax8-cad-pricebook.csv',
      defaultEffectiveDate: '2026-07-01',
      defaultCurrency: 'CAD',
      monetaryDestinations: extracted.monetaryDestinations,
      rows: extracted.rows,
    };

    // Preview detects competing API vs CSV cost on the matched offer and requires explicit authority policy
    const conflictPreview = await previewMarketplaceSpreadsheetImport(db, tenantId, baseJobConfig);
    expect(conflictPreview.summary.matchedProducts).toBe(1);
    expect(conflictPreview.hasUnresolvedAuthorityConflicts).toBe(true);
    expect(conflictPreview.rows[0].requiresAuthorityChoice).toBe(true);
    expect(conflictPreview.rows[0].competingSources).toEqual(['csv_import', 'provider_api']);

    // Applying without explicit authority choice fails fast
    await expect(
      applyMarketplaceSpreadsheetImport(db, tenantId, actorUserId, baseJobConfig, {
        publishCatalogSellPrices: true,
        today: '2026-07-01',
      })
    ).rejects.toMatchObject({ code: 'authority_policy_required' });

    // Select explicit source-of-authority = csv_import, re-preview, and apply TWICE idempotently
    const resolvedJobConfig = {
      ...baseJobConfig,
      defaultCostAuthorityPolicy: 'csv_import' as const,
    };
    const readyPreview = await previewMarketplaceSpreadsheetImport(db, tenantId, resolvedJobConfig);
    expect(readyPreview.hasUnresolvedAuthorityConflicts).toBe(false);
    expect(readyPreview.rows[0].selectedAuthorityPolicy).toBe('csv_import');

    const apply1 = await applyMarketplaceSpreadsheetImport(
      db,
      tenantId,
      actorUserId,
      resolvedJobConfig,
      { publishCatalogSellPrices: true, today: '2026-07-01' }
    );
    expect(apply1.appliedWholesaleCount).toBe(1);
    expect(apply1.publishedSellPriceCount).toBe(1);

    const apply2 = await applyMarketplaceSpreadsheetImport(
      db,
      tenantId,
      actorUserId,
      resolvedJobConfig,
      { publishCatalogSellPrices: true, today: '2026-07-01' }
    );
    expect(apply2.appliedWholesaleCount).toBe(0);
    expect(apply2.reusedWholesaleCount).toBe(1);
    expect(apply2.publishedSellPriceCount).toBe(0);

    // Verify BOTH API and CSV cost observations are preserved for reconciliation,
    // and MSRP (2400) was NEVER written as a catalogue sell price (only 2600 was)
    const offerCosts = await listOfferCostEntries(db, tenantId, {
      supplierOfferId: apiOffer.supplier_offer_id,
    });
    expect(offerCosts).toHaveLength(2);
    expect(offerCosts.map((c) => `${c.source_kind}:${c.unit_cost}`).sort()).toEqual([
      'csv_import:20.000000',
      'provider_api:18.000000',
    ]);

    const julyPrices = await tenantDb(db, tenantId)
      .table('service_prices')
      .where({ service_id: product.service_id, effective_date: '2026-07-01', currency_code: 'CAD' })
      .select('rate');
    expect(julyPrices).toHaveLength(1);
    expect(Number(julyPrices[0].rate)).toBe(2600);

    // 2. Create scoped pricing policies:
    //    - Product policy: 20% target gross margin -> 20.00 / 0.80 = 25.00 CAD (2500 minor units)
    //    - Contract-item override: 35% markup -> 20.00 * 1.35 = 27.00 CAD (2700 minor units)
    const productPolicy = await createPricingPolicy(db, tenantId, {
      policyKey: 'target-margin-20-cad',
      policyName: 'Standard 20% Target Margin (CAD)',
      createdBy: actorUserId,
      initialVersion: {
        pricingMode: 'target_margin',
        rateDecimal: '0.200000',
        currencyCode: 'CAD',
        unitOfMeasure: 'seat',
        repricingTiming: 'next_service_period_boundary',
        autoApply: false,
        effectiveStart: '2026-06-01T00:00:00.000Z',
        createdBy: actorUserId,
      },
    });
    await assignProductPricingPolicy(db, tenantId, {
      serviceId: product.service_id,
      policyId: productPolicy.policy.policy_id,
      supplierOfferId: apiOffer.supplier_offer_id,
      effectiveStart: '2026-06-01T00:00:00.000Z',
      assignedBy: actorUserId,
    });

    // Catalogue preview & idempotent double-apply
    const catalogPreview = await previewCatalogPricingPublication(db, tenantId, {
      serviceId: product.service_id,
      asOf: '2026-08-01T00:00:00.000Z',
      today: '2026-07-15',
      targetCurrencyCode: 'CAD',
      schedule: {
        servicePeriodBoundaries: ['2026-08-01'],
        earliestEligibleBoundary: '2026-08-01',
      },
    });
    expect(catalogPreview.status).toBe('ready');
    expect(catalogPreview.sellUnitRateMinorUnits).toBe(2500);
    expect(catalogPreview.currencyCode).toBe('CAD');

    const catApply1 = await applyCatalogPricingPublication(db, tenantId, {
      serviceId: product.service_id,
      asOf: '2026-08-01T00:00:00.000Z',
      today: '2026-07-15',
      targetCurrencyCode: 'CAD',
      schedule: {
        servicePeriodBoundaries: ['2026-08-01'],
        earliestEligibleBoundary: '2026-08-01',
      },
      expectedPreviewToken: catalogPreview.previewToken,
      authorization: { mode: 'manual_authorized', authorized: true, actorUserId },
    });
    expect(catApply1.status).toBe('applied');
    expect(catApply1.alreadyApplied).toBe(false);
    expect(catApply1.sellUnitRateMinorUnits).toBe(2500);

    const catApply2 = await applyCatalogPricingPublication(db, tenantId, {
      serviceId: product.service_id,
      asOf: '2026-08-01T00:00:00.000Z',
      today: '2026-07-15',
      targetCurrencyCode: 'CAD',
      schedule: {
        servicePeriodBoundaries: ['2026-08-01'],
        earliestEligibleBoundary: '2026-08-01',
      },
      expectedPreviewToken: catalogPreview.previewToken,
      authorization: { mode: 'manual_authorized', authorized: true, actorUserId },
    });
    expect(catApply2.status).toBe('applied');
    expect(catApply2.alreadyApplied).toBe(true);
    expect(catApply2.reusedExisting).toBe(true);

    const augPrices = await tenantDb(db, tenantId)
      .table('service_prices')
      .where({ service_id: product.service_id, effective_date: '2026-08-01', currency_code: 'CAD' })
      .select('rate');
    expect(augPrices).toHaveLength(1);
    expect(Number(augPrices[0].rate)).toBe(catalogPreview.sellUnitRateMinorUnits);

    // 3. Seed Client A contract line (10 seats @ 22.00 CAD) + shared pool with 12 seats for Client A,
    //    5 seats for Client B, 1 held conflicting seat (A/B), and 4 residual seats (22 funded - 18 assigned)
    const contractA = await seedClientContractLine(db, tenantId, {
      clientId: clientA,
      serviceId: product.service_id,
      currencyCode: 'CAD',
      quantity: 10,
      unitRateMinor: 2200,
      startDate: '2026-01-01',
      renewalDate: '2027-01-01',
    });

    const procConn = await insertMarketplaceConnection(db, tenantId, {
      providerKey: 'pax8-fixture',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Pax8 Procurement',
      credentialSecretRefs: { api_key: 'ref-pax8' },
    });
    const procSource = await insertMarketplaceSource(db, tenantId, {
      connectionId: procConn.connection_id,
      accountScope: 'shared-tenant',
      providerNamespace: 'pax8',
      readerKind: 'procurement',
      streamKey: 'subscriptions',
      feedMode: 'snapshot',
    });
    const subIdentity = await upsertMarketplaceExternalIdentity(db, tenantId, {
      connectionId: procConn.connection_id,
      accountScope: 'shared-tenant',
      providerNamespace: 'pax8',
      entityFamily: 'subscription_term',
      externalId: 'sub-m365-bp-01',
      displayName: 'Pax8 M365 BP Subscription',
    });
    await tenantDb(db, tenantId).table('marketplace_observations').insert({
      observation_id: randomUUID(),
      tenant: tenantId,
      connection_id: procConn.connection_id,
      source_id: procSource.source_id,
      identity_id: subIdentity.identity_id,
      entity_family: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantity_value: '22.000000',
      effective_at: '2026-07-01T00:00:00.000Z',
      effective_start: '2026-07-01T00:00:00.000Z',
      effective_date_basis: 'source_effective',
      observed_at: '2026-07-01T00:05:00.000Z',
      source_evidence_ref: 'pax8:sub:obs-1',
      source_revision: 'rev-1',
      content_fingerprint: 'fp-sub-1',
      value_status: 'present',
      completeness: 'complete',
    });

    const consConn = await insertMarketplaceConnection(db, tenantId, {
      providerKey: 'entra-fixture',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Entra Directory',
      credentialSecretRefs: { api_token: 'ref-entra' },
    });
    const poolIdentity = await upsertMarketplaceExternalIdentity(db, tenantId, {
      connectionId: consConn.connection_id,
      accountScope: 'shared-tenant',
      providerNamespace: 'entra',
      entityFamily: 'pool',
      externalId: 'pool-m365-bp',
      displayName: 'M365 BP Shared Pool',
    });

    const subMap = await upsertSubscriptionMapping(db, tenantId, {
      connectionId: procConn.connection_id,
      externalIdentityId: subIdentity.identity_id,
      serviceId: product.service_id,
      supplierOfferId: apiOffer.supplier_offer_id,
      unitOfMeasure: 'seat',
      resolvedBy: actorUserId,
    });
    const poolMap = await upsertPoolMapping(db, tenantId, {
      connectionId: consConn.connection_id,
      externalIdentityId: poolIdentity.identity_id,
      serviceId: product.service_id,
      unitOfMeasure: 'seat',
      resolvedBy: actorUserId,
    });
    await linkSubscriptionToPool(db, tenantId, {
      poolSubjectMappingId: poolMap.subject_mapping_id,
      subscriptionSubjectMappingId: subMap.subject_mapping_id,
      unitOfMeasure: 'seat',
      effectiveStart: '2026-06-01T00:00:00.000Z',
    });

    await recordPoolAllocationOutcomes(db, tenantId, {
      poolSubjectMappingId: poolMap.subject_mapping_id,
      resolverKey: 'entra-domain-partition',
      effectiveAt: '2026-07-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-07-01T00:10:00.000Z',
      subjects: [
        { allocationSubjectKey: 'group-a', quantity: '12', unit: 'seat' },
        { allocationSubjectKey: 'group-b', quantity: '5', unit: 'seat' },
        { allocationSubjectKey: 'ambiguous-user@shared.ca', quantity: '1', unit: 'seat' },
      ],
      outcomes: [
        {
          allocationSubjectKey: 'group-a',
          status: 'unique',
          clientId: clientA,
          confidence: { score: '0.9900', level: 'high' },
        },
        {
          allocationSubjectKey: 'group-b',
          status: 'unique',
          clientId: clientB,
          confidence: { score: '0.9900', level: 'high' },
        },
        {
          allocationSubjectKey: 'ambiguous-user@shared.ca',
          status: 'conflicting',
          clientId: null,
          candidateClientIds: [clientA, clientB],
          isHeld: true,
          reasonCode: 'multiple_matching_client_partitions',
        },
      ],
    });

    // Verify F034 client-detail reads: isolated per client, zero residual attribution, held conflict surfaced
    const clientAAlloc = await readClientPoolAllocationsAsOf(db, tenantId, {
      clientId: clientA,
      asOf: '2026-07-15T00:00:00.000Z',
    });
    expect(clientAAlloc).toHaveLength(1);
    expect(clientAAlloc[0].allocatedQuantity).toBe('12.000000');
    expect(clientAAlloc[0].hasHeldConflictsForClient).toBe(true);
    expect(clientAAlloc[0].heldConflictCountForClient).toBe(1);
    expect(JSON.stringify(clientAAlloc[0])).not.toContain(clientB);

    const clientBPeriod = await readClientPoolAllocationsForPeriod(db, tenantId, {
      clientId: clientB,
      periodStart: '2026-07-01T00:00:00.000Z',
      periodEnd: '2026-08-01T00:00:00.000Z',
    });
    expect(clientBPeriod).toHaveLength(1);
    expect(clientBPeriod[0].segments[0].allocation.allocatedQuantity).toBe('5.000000');
    expect(JSON.stringify(clientBPeriod[0])).not.toContain(clientA);

    // 4. Configure contract-item quantity-authority binding (`assigned`) AND independent
    //    contract-item pricing override (`Markup 35%` -> 27.00 CAD)
    const binding = await createContractItemBinding(db, tenantId, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: product.service_id,
      configId: contractA.configId,
      subjectMappingId: poolMap.subject_mapping_id,
      supplierOfferId: apiOffer.supplier_offer_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-07-01T00:00:00.000Z',
      boundBy: actorUserId,
    });

    const contractOverridePolicy = await createPricingPolicy(db, tenantId, {
      policyKey: 'vip-markup-35-cad',
      policyName: 'VIP 35% Markup (CAD)',
      createdBy: actorUserId,
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.350000',
        currencyCode: 'CAD',
        unitOfMeasure: 'seat',
        repricingTiming: 'next_service_period_boundary',
        autoApply: false,
        effectiveStart: '2026-06-01T00:00:00.000Z',
        createdBy: actorUserId,
      },
    });
    await assignContractItemPricingPolicy(db, tenantId, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: product.service_id,
      configId: contractA.configId,
      pricingOverrideMode: 'policy',
      policyId: contractOverridePolicy.policy.policy_id,
      supplierOfferId: apiOffer.supplier_offer_id,
      effectiveStart: '2026-06-01T00:00:00.000Z',
      assignedBy: actorUserId,
    });

    // First-eligible-period combined preview: reconciliation + pricing publication
    const recon = await reconcileContractItemBindingForPeriod(db, tenantId, {
      bindingId: binding.binding_id,
      periodStart: '2026-08-01T00:00:00.000Z',
      periodEnd: '2026-09-01T00:00:00.000Z',
      targetCurrencyCode: 'CAD',
    });
    expect(recon.quantityAuthority).toBe('assigned');
    expect(recon.contractedQuantity).toBe('10.000000');
    expect(recon.assignedQuantity).toBe('12.000000');
    expect(recon.poolResidualQuantity).toBe('4.000000');
    expect(recon.holdDecision.isHeld).toBe(true);
    expect(recon.holdDecision.holdReasons.some((r) => r.code === 'conflicting_identity_claim')).toBe(
      true
    );

    const contractPricingPreview = await previewContractItemPricingPublication(db, tenantId, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: product.service_id,
      configId: contractA.configId,
      asOf: '2026-08-01T00:00:00.000Z',
      today: '2026-07-15',
      targetCurrencyCode: 'CAD',
      schedule: {
        servicePeriodBoundaries: ['2026-08-01'],
        earliestEligibleBoundary: '2026-08-01',
        renewalDate: '2027-01-01',
      },
    });
    expect(contractPricingPreview.status).toBe('ready');
    expect(contractPricingPreview.sellUnitRateMinorUnits).toBe(2700);
    expect(contractPricingPreview.currencyCode).toBe('CAD');
    expect(contractPricingPreview.standingQuantity).toBe(10);
    expect(contractPricingPreview.evaluation?.precedenceSource).toBe('contract_item_override');

    // Apply contract pricing TWICE idempotently and compare DB state to preview
    const cApply1 = await applyContractItemPricingPublication(db, tenantId, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: product.service_id,
      configId: contractA.configId,
      asOf: '2026-08-01T00:00:00.000Z',
      today: '2026-07-15',
      targetCurrencyCode: 'CAD',
      schedule: {
        servicePeriodBoundaries: ['2026-08-01'],
        earliestEligibleBoundary: '2026-08-01',
        renewalDate: '2027-01-01',
      },
      expectedPreviewToken: contractPricingPreview.previewToken,
      authorization: { mode: 'manual_authorized', authorized: true, actorUserId },
    });
    expect(cApply1.status).toBe('applied');
    expect(cApply1.alreadyApplied).toBe(false);
    expect(cApply1.sellUnitRateMinorUnits).toBe(2700);

    const cApply2 = await applyContractItemPricingPublication(db, tenantId, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: product.service_id,
      configId: contractA.configId,
      asOf: '2026-08-01T00:00:00.000Z',
      today: '2026-07-15',
      targetCurrencyCode: 'CAD',
      schedule: {
        servicePeriodBoundaries: ['2026-08-01'],
        earliestEligibleBoundary: '2026-08-01',
        renewalDate: '2027-01-01',
      },
      expectedPreviewToken: contractPricingPreview.previewToken,
      authorization: { mode: 'manual_authorized', authorized: true, actorUserId },
    });
    expect(cApply2.status).toBe('applied');
    expect(cApply2.alreadyApplied).toBe(true);
    expect(cApply2.reusedExisting).toBe(true);

    const revisions = await tenantDb(db, tenantId)
      .table('contract_line_unit_pricing_revisions')
      .where({
        contract_line_id: contractA.contractLineId,
        service_id: product.service_id,
        effective_period_start: '2026-08-01',
      })
      .select('unit_rate_cents', 'quantity', 'price_policy');
    expect(revisions).toHaveLength(1);
    expect(Number(revisions[0].unit_rate_cents)).toBe(contractPricingPreview.sellUnitRateMinorUnits);
    expect(Number(revisions[0].quantity)).toBe(10);
    expect(revisions[0].price_policy).toBe('override');

    const pubs = await listPricingPublications(db, tenantId, {
      scopeKind: 'contract_item',
      serviceId: product.service_id,
    });
    expect(pubs).toHaveLength(1);
  });

  it('finds the offers of items without a Latin name again, and says which amounts it leaves out', async () => {
    const tenantId = await createTenant(db, 'S17 Row Key MSP');
    const actorUserId = randomUUID();
    const { serviceTypeId } = await seedTenantEnvironment(db, tenantId, 'EUR');
    const names = ['Лицензия', 'ライセンス'];
    const serviceIds: string[] = [];
    await db.transaction(async (trx) => {
      for (const serviceName of names) {
        const product = await createProductCore(trx, tenantId, {
          service_name: serviceName,
          custom_service_type_id: serviceTypeId,
          unit_of_measure: 'unit',
          prices: [{ currency_code: 'EUR', rate: 100 }],
        });
        serviceIds.push(product.serviceId);
      }
    });
    const mapping = { Name: 'name', Cost: 'wholesale_cost', MSRP: 'suggested_retail' };
    const config = async (file: string, costs: [string, string][], effectiveDate: string) => {
      const csvPath = path.join(tempCsvDir, file);
      fs.writeFileSync(csvPath, `Name;Cost;MSRP\n${names.map((name, index) => `${name};${costs[index].join(';')}`).join('\n')}\n`);
      const extracted = await extractMarketplaceRowsFromSpreadsheet(csvPath, mapping, { defaultCurrency: 'EUR', defaultEffectiveDate: effectiveDate });
      return { sourceDigest: `sha256:${file}`, defaultEffectiveDate: effectiveDate, ...extracted };
    };
    const offers = () => tenantDb(db, tenantId).table('marketplace_supplier_offers').orderBy('offer_key').select('offer_key', 'service_id', 'supplier_offer_id');

    // A job saved when `sourceRow` counted the rows with data.
    const first = await config('offers-1.csv', [['1,50', '2'], ['3', '4']], '2026-07-01');
    const saved = { ...first, rows: first.rows.map(({ dataRow, ...row }) => ({ ...row, sourceRow: dataRow })) };
    await applyMarketplaceSpreadsheetImport(db, tenantId, actorUserId, saved);
    const before = await offers();
    expect(before.map(({ offer_key, service_id }) => [offer_key, service_id])).toEqual([
      ['csv:default-vendor:row-1:standard', serviceIds[0]], ['csv:default-vendor:row-2:standard', serviceIds[1]],
    ]);

    const second = await config('offers-2.csv', [['1,75', '1.234'], ['3,25', '4']], '2026-08-01');
    const preview = await previewMarketplaceSpreadsheetImport(db, tenantId, second);
    expect(preview.rows.map(({ sourceRow, offerKey, existingOfferId, validationError }) => [sourceRow, offerKey, existingOfferId, validationError])).toEqual([
      [2, 'csv:default-vendor:row-1:standard', before[0].supplier_offer_id, null],
      [3, 'csv:default-vendor:row-2:standard', before[1].supplier_offer_id, null],
    ]);
    expect(preview.rows.map(({ refusedSuggestedRetail }) => refusedSuggestedRetail)).toEqual([{ text: '1.234', reason: 'ambiguous' }, undefined]);
    await applyMarketplaceSpreadsheetImport(db, tenantId, actorUserId, second);
    expect(await offers()).toEqual(before);
    const costs = await listOfferCostEntries(db, tenantId, { supplierOfferId: before[0].supplier_offer_id });
    expect(costs.map(({ unit_cost }) => unit_cost).sort()).toEqual(['1.500000', '1.750000']);

    const unclear = await previewMarketplaceSpreadsheetImport(db, tenantId, await config('offers-3.csv', [['1.234', ''], ['3', '']], '2026-09-01'));
    expect(unclear.rows.map(({ refusedWholesaleCost }) => refusedWholesaleCost)).toEqual([{ text: '1.234', reason: 'ambiguous' }, undefined]);
    expect(unclear.summary.invalidRows).toBe(1);
  });

  it('supports attributed manual dated costs, fixed-rate independence, and defaults marketplace-subscriptions flag off', async () => {
    const tenantId = await createTenant(db, 'S17 Manual Cost MSP');
    const actorUserId = randomUUID();
    const { vendorId, product } = await seedTenantEnvironment(db, tenantId, 'EUR');

    // Flag defaults to false when untargeted
    featureFlags.clearOverride('marketplace-subscriptions');
    featureFlags.clearCache();
    expect(await featureFlags.isEnabled('marketplace-subscriptions', { tenantId })).toBe(false);

    // Flag-off CSV inference keeps legacy mapping untouched
    const legacyCsv = path.join(tempCsvDir, 'legacy-check.csv');
    fs.writeFileSync(legacyCsv, 'SKU,Name,Buy Price,MSRP,Sell Price\nM365-BP,M365,10.00,15.00,18.00\n');
    expect(await inferPriceBookMapping(legacyCsv)).toMatchObject({
      'Buy Price': 'cost',
      MSRP: 'price',
      'Sell Price': 'price',
    });

    // Attributed dated manual cost for a feed lacking cost
    const manualOffer = await upsertSupplierOffer(db, tenantId, {
      offerKey: 'manual:pax8:m365-eur:monthly',
      serviceId: product.service_id,
      vendorId,
      vendorSku: 'PAX8-M365-EUR',
      offerName: 'M365 EUR Manual Feed',
      billingTerm: 'monthly',
      commitmentTerm: 'monthly',
      unitOfMeasure: 'seat',
      currencyCode: 'EUR',
      costAuthorityPolicy: 'manual',
      resolvedBy: actorUserId,
    });

    const recorded = await recordManualSupplierCost(db, tenantId, {
      supplierOfferId: manualOffer.supplier_offer_id,
      unit: 'seat',
      currencyCode: 'EUR',
      unitCost: '16.500000',
      effectiveStart: '2026-07-01T00:00:00.000Z',
      attributedBy: actorUserId,
      attributionNote: 'Distributor email quote #8821',
      sourceEvidenceRef: 'manual:quote-8821',
    });
    expect(recorded.created).toBe(true);
    expect(recorded.entry.attributed_by).toBe(actorUserId);
    expect(recorded.entry.attribution_note).toBe('Distributor email quote #8821');
    expect(recorded.entry.currency_code).toBe('EUR');
  });
});
