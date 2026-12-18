import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { upsertVendorProductCore } from '@alga-psa/inventory/lib/vendorProducts';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceMappingError,
  autoMatchAccountToClient,
  autoMatchOfferToProduct,
  autoMatchSubjectToProduct,
  getAccountMapping,
  getMappingReview,
  getSubjectMapping,
  getSupplierOffer,
  insertMarketplaceConnection,
  insertMarketplaceExternalIdentity,
  insertMarketplaceObservation,
  insertMarketplaceSource,
  listMappingReviews,
  listOfferCostEntries,
  listSubjectMappings,
  listSupplierOffersForProduct,
  listSupplierOffersForVendor,
  marketplaceCatalogTables,
  recordManualSupplierCost,
  recordSupplierOfferCost,
  replayRetainedObservationsForMappedSubject,
  resolveEffectiveCostsForProduct,
  resolveEffectiveOfferCost,
  resolveMappingReview,
  setSupplierOfferCostAuthorityPolicy,
  summarizeObligationCosts,
  upsertAccountMapping,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T004 — Supplier offers, dated supplier costs, independent account/subscription/pool
 * mappings, and unmapped/ambiguous review + replay
 * (plan pl-1c2265e9, slice S4, features F010, F011, F012).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceCatalogMapping.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const MIGRATION_FILENAME = '20261218030000_create_marketplace_catalog_mapping.cjs';
const S4_TABLES = [
  'marketplace_supplier_offers',
  'marketplace_offer_costs',
  'marketplace_account_mappings',
  'marketplace_subject_mappings',
  'marketplace_mapping_reviews',
] as const;

const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s4_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s4-migrations-'));
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    // Only include EE migrations up through S4 so later slices' FKs on S4 tables
    // do not block S4's isolated down/up roundtrip test.
    if (/^\d+_/.test(entry.name) && entry.name > MIGRATION_FILENAME) continue;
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

async function seedCatalogFixture(
  conn: Knex,
  tenant: string,
  suffix: string
): Promise<{
  serviceTypeId: string;
  vendorAId: string;
  vendorBId: string;
  productId: string;
  productSku: string;
}> {
  const serviceTypeId = randomUUID();
  await tenantDb(conn, tenant).table('service_types').insert({
    id: serviceTypeId,
    tenant,
    name: `SaaS Type ${suffix}`,
    is_active: true,
    description: 'Recurring SaaS products',
    order_number: 1,
    standard_service_type_id: null,
  });

  const vendorAId = randomUUID();
  const vendorBId = randomUUID();
  await tenantDb(conn, tenant).table('vendors').insert([
    {
      tenant,
      vendor_id: vendorAId,
      vendor_name: `Distributor Alpha ${suffix}`,
      is_active: true,
    },
    {
      tenant,
      vendor_id: vendorBId,
      vendor_name: `Distributor Beta ${suffix}`,
      is_active: true,
    },
  ]);

  const productSku = `M365-BP-${suffix.toUpperCase()}`;
  const product = await conn.transaction((trx) =>
    createProductCore(trx, tenant, {
      service_name: `Microsoft 365 Business Premium ${suffix}`,
      sku: productSku,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 2200,
    })
  );

  return {
    serviceTypeId,
    vendorAId,
    vendorBId,
    productId: product.serviceId,
    productSku,
  };
}

describeDb('Marketplace catalog mapping & dated costs S4 (T004, real PostgreSQL)', () => {
  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName,
      migrationsDir: mergedMigrationsDir,
      runSeeds: false,
    });
  }, 180_000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    const admin = await createAdminKnex('postgres');
    try {
      await admin.raw(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
        [databaseName]
      );
      await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    } finally {
      await admin.destroy().catch(() => undefined);
    }
    if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  });

  it('migrates a populated database cleanly (down -> populate -> up -> down -> up) preserving service_catalog and vendor_products', async () => {
    const admin = await createAdminKnex(databaseName);
    try {
      await admin.migrate.down({ name: MIGRATION_FILENAME });
      for (const table of S4_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }

      const tenant = await createTenant(db, `Populated MSP ${randomUUID().slice(0, 6)}`);
      const fixture = await seedCatalogFixture(db, tenant, randomUUID().slice(0, 6));

      await tenantDb(db, tenant).table('product_inventory_settings').insert({
        tenant,
        service_id: fixture.productId,
        preferred_vendor_id: fixture.vendorAId,
      });

      await db.transaction((trx) =>
        upsertVendorProductCore(trx, tenant, {
          vendor_id: fixture.vendorAId,
          service_id: fixture.productId,
          vendor_sku: `LEG-${fixture.productSku}`,
          unit_cost: 1760,
          cost_currency: 'USD',
          is_preferred: true,
        })
      );

      // Apply up -> down -> up on populated database.
      await admin.migrate.up({ name: MIGRATION_FILENAME });
      for (const table of S4_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }

      await admin.migrate.down({ name: MIGRATION_FILENAME });
      for (const table of S4_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }

      await admin.migrate.up({ name: MIGRATION_FILENAME });
      for (const table of S4_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }

      // Existing rows survived untouched.
      const productRow = await tenantDb(db, tenant)
        .table('service_catalog')
        .where({ service_id: fixture.productId })
        .first();
      const vendorProductRow = await tenantDb(db, tenant)
        .table('vendor_products')
        .where({ vendor_id: fixture.vendorAId, service_id: fixture.productId })
        .first();
      const invSettingsRow = await tenantDb(db, tenant)
        .table('product_inventory_settings')
        .where({ service_id: fixture.productId })
        .first();

      expect(productRow?.sku).toBe(fixture.productSku);
      expect(Number(vendorProductRow?.unit_cost)).toBe(1760);
      expect(vendorProductRow?.is_preferred).toBe(true);
      expect(invSettingsRow?.preferred_vendor_id).toBe(fixture.vendorAId);
    } finally {
      if (!(await admin.schema.hasTable('marketplace_supplier_offers'))) {
        await admin.migrate.up({ name: MIGRATION_FILENAME });
      }
      await admin.destroy();
    }
  });

  it('maps monthly and annual offers from Vendor A plus Vendor B to one canonical product while preserving legacy vendor_products and preferred-vendor reads (F010)', async () => {
    const tenant = await createTenant(db, `Offers MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedCatalogFixture(db, tenant, randomUUID().slice(0, 6));

    // Seed legacy preferred vendor in vendor_products + product_inventory_settings.
    await tenantDb(db, tenant).table('product_inventory_settings').insert({
      tenant,
      service_id: fixture.productId,
      preferred_vendor_id: fixture.vendorAId,
    });
    await db.transaction((trx) =>
      upsertVendorProductCore(trx, tenant, {
        vendor_id: fixture.vendorAId,
        service_id: fixture.productId,
        vendor_sku: 'LEGACY-ALPHA-SKU',
        unit_cost: 1800,
        cost_currency: 'USD',
        is_preferred: true,
      })
    );

    const productBefore = await tenantDb(db, tenant)
      .table('service_catalog')
      .where({ service_id: fixture.productId })
      .first();

    const connection = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-distributor',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Distributor Alpha Connection',
    });

    const alphaMonthlyId = await insertMarketplaceExternalIdentity(db, tenant, {
      connectionId: connection.connection_id,
      accountScope: 'acct-alpha',
      providerNamespace: 'alpha.csp',
      entityFamily: 'offer',
      externalId: 'offer-m365-bp-monthly',
      displayName: 'M365 BP Monthly Commit',
    });
    const alphaAnnualId = await insertMarketplaceExternalIdentity(db, tenant, {
      connectionId: connection.connection_id,
      accountScope: 'acct-alpha',
      providerNamespace: 'alpha.csp',
      entityFamily: 'offer',
      externalId: 'offer-m365-bp-annual',
      displayName: 'M365 BP Annual Commit',
    });

    // Map TWO distinct term variants from Vendor A + ONE offer from Vendor B to the SAME canonical product.
    const offerAlphaMonthly = await upsertSupplierOffer(db, tenant, {
      vendorId: fixture.vendorAId,
      serviceId: fixture.productId,
      connectionId: connection.connection_id,
      externalIdentityId: alphaMonthlyId.identity_id,
      vendorSku: 'ALPHA-M365-BP-M',
      offerName: 'M365 Business Premium — Monthly',
      billingTerm: 'monthly',
      commitmentTerm: 'P1M',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
      resolvedBy: 'admin-user',
      resolutionNote: 'Mapped monthly distributor variant',
    });
    const offerAlphaAnnual = await upsertSupplierOffer(db, tenant, {
      vendorId: fixture.vendorAId,
      serviceId: fixture.productId,
      connectionId: connection.connection_id,
      externalIdentityId: alphaAnnualId.identity_id,
      vendorSku: 'ALPHA-M365-BP-A',
      offerName: 'M365 Business Premium — Annual',
      billingTerm: 'annual',
      commitmentTerm: 'P1Y',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
      resolvedBy: 'admin-user',
      resolutionNote: 'Mapped annual distributor variant',
    });
    const offerBetaAnnual = await upsertSupplierOffer(db, tenant, {
      offerKey: `manual:${fixture.vendorBId}:BETA-M365-BP-A:P1Y`,
      vendorId: fixture.vendorBId,
      serviceId: fixture.productId,
      vendorSku: 'BETA-M365-BP-A',
      offerName: 'M365 Business Premium — Beta Annual',
      billingTerm: 'annual',
      commitmentTerm: 'P1Y',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
      resolvedBy: 'admin-user',
    });

    const productOffers = await listSupplierOffersForProduct(db, tenant, fixture.productId);
    expect(productOffers).toHaveLength(3);
    expect(productOffers.map((o) => o.supplier_offer_id).sort()).toEqual(
      [
        offerAlphaMonthly.supplier_offer_id,
        offerAlphaAnnual.supplier_offer_id,
        offerBetaAnnual.supplier_offer_id,
      ].sort()
    );

    const alphaOffers = await listSupplierOffersForVendor(db, tenant, fixture.vendorAId, {
      serviceId: fixture.productId,
    });
    expect(alphaOffers).toHaveLength(2);
    expect(alphaOffers.map((o) => o.commitment_term).sort()).toEqual(['P1M', 'P1Y']);

    // Regression: re-upserting an already-mapped offer while omitting serviceId & mappingStatus
    // (e.g. provider sync refreshing offerName/vendorSku/billingTerm) must preserve its mapping
    // and never violate marketplace_supplier_offers_service_link_check.
    const refreshedMonthly = await upsertSupplierOffer(db, tenant, {
      vendorId: fixture.vendorAId,
      connectionId: connection.connection_id,
      externalIdentityId: alphaMonthlyId.identity_id,
      vendorSku: 'ALPHA-M365-BP-M-V2',
      offerName: 'M365 Business Premium — Monthly (Refreshed)',
      billingTerm: 'monthly',
      commitmentTerm: 'P1M',
    });
    expect(refreshedMonthly.supplier_offer_id).toBe(offerAlphaMonthly.supplier_offer_id);
    expect(refreshedMonthly.service_id).toBe(fixture.productId);
    expect(refreshedMonthly.mapping_status).toBe('mapped');
    expect(refreshedMonthly.vendor_sku).toBe('ALPHA-M365-BP-M-V2');
    expect(refreshedMonthly.offer_name).toBe('M365 Business Premium — Monthly (Refreshed)');

    // Explicitly passing mappingStatus: 'unmapped' while leaving existing mapped serviceId intact
    // must fail fast with invalid_mapping_state (not hit a raw DB CHECK error).
    await expect(
      upsertSupplierOffer(db, tenant, {
        connectionId: connection.connection_id,
        externalIdentityId: alphaMonthlyId.identity_id,
        offerName: 'M365 Business Premium — Monthly (Bad Unmap)',
        mappingStatus: 'unmapped',
      })
    ).rejects.toMatchObject({ name: 'MarketplaceMappingError', code: 'invalid_mapping_state' });

    // Legacy vendor_products upsert and preferred-vendor reads remain completely intact!
    await db.transaction((trx) =>
      upsertVendorProductCore(trx, tenant, {
        vendor_id: fixture.vendorAId,
        service_id: fixture.productId,
        vendor_sku: 'LEGACY-ALPHA-SKU',
        unit_cost: 1825,
        cost_currency: 'USD',
        is_preferred: true,
      })
    );
    const legacyVendorProducts = await tenantDb(db, tenant)
      .table('vendor_products')
      .where({ service_id: fixture.productId });
    expect(legacyVendorProducts).toHaveLength(1);
    expect(legacyVendorProducts[0]).toMatchObject({
      vendor_id: fixture.vendorAId,
      vendor_sku: 'LEGACY-ALPHA-SKU',
      is_preferred: true,
    });
    expect(Number(legacyVendorProducts[0].unit_cost)).toBe(1825);

    const invSettings = await tenantDb(db, tenant)
      .table('product_inventory_settings')
      .where({ service_id: fixture.productId })
      .first();
    expect(invSettings?.preferred_vendor_id).toBe(fixture.vendorAId);

    // Canonical product fields (SKU, unit, tax, category) untouched.
    const productAfter = await tenantDb(db, tenant)
      .table('service_catalog')
      .where({ service_id: fixture.productId })
      .first();
    expect(productAfter.sku).toBe(productBefore.sku);
    expect(productAfter.unit_of_measure).toBe(productBefore.unit_of_measure);
    expect(productAfter.tax_rate_id).toBe(productBefore.tax_rate_id);
    expect(productAfter.category_id).toBe(productBefore.category_id);

    // Reject mapping an offer to a non-product service row (`item_kind = 'service'`).
    const nonProductServiceId = randomUUID();
    await tenantDb(db, tenant).table('service_catalog').insert({
      tenant,
      service_id: nonProductServiceId,
      service_name: 'Managed Helpdesk Labor',
      billing_method: 'hourly',
      custom_service_type_id: fixture.serviceTypeId,
      item_kind: 'service',
      default_rate: 15000,
    });
    await expect(
      upsertSupplierOffer(db, tenant, {
        offerKey: 'invalid-non-product-offer',
        vendorId: fixture.vendorAId,
        serviceId: nonProductServiceId,
        offerName: 'Should Fail',
      })
    ).rejects.toMatchObject({ name: 'MarketplaceMappingError', code: 'invalid_product' });
  });

  it('records dated full-precision costs, replays idempotently, resolves dual-source authority policy, reconciles estimated vs final statements, and supports manual attributed cost (F011)', async () => {
    const tenant = await createTenant(db, `Costs MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedCatalogFixture(db, tenant, randomUUID().slice(0, 6));

    const offerA = await upsertSupplierOffer(db, tenant, {
      offerKey: `offer-a:${fixture.vendorAId}:M365-M`,
      vendorId: fixture.vendorAId,
      serviceId: fixture.productId,
      vendorSku: 'ALPHA-M365-M',
      offerName: 'M365 BP Monthly (Alpha)',
      billingTerm: 'monthly',
      commitmentTerm: 'P1M',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
    });
    const offerB = await upsertSupplierOffer(db, tenant, {
      offerKey: `offer-b:${fixture.vendorBId}:M365-A`,
      vendorId: fixture.vendorBId,
      serviceId: fixture.productId,
      vendorSku: 'BETA-M365-A',
      offerName: 'M365 BP Annual (Beta)',
      billingTerm: 'annual',
      commitmentTerm: 'P1Y',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
    });

    // 1. Record Nov rate -> Dec rate -> idempotent replay -> Dec revision -> late Oct rate.
    const novRate = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '80.125',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:2026-11:row-1',
      sourceRevision: 'rev-nov',
      contentFingerprint: 'fp-nov-80.125',
    });
    expect(novRate.created).toBe(true);
    expect(novRate.entry.unit_cost).toBe('80.125000');

    const decRate1 = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '84.375500',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:2026-12:row-1',
      sourceRevision: 'rev-dec-1',
      contentFingerprint: 'fp-dec-84.3755',
    });
    expect(decRate1.created).toBe(true);
    expect(decRate1.closedEntryIds).toEqual([novRate.entry.cost_entry_id]);

    // Exact replay of Dec rate is idempotent.
    const decReplay = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '84.375500',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:2026-12:row-1',
      sourceRevision: 'rev-dec-1',
      contentFingerprint: 'fp-dec-84.3755',
    });
    expect(decReplay.created).toBe(false);
    expect(decReplay.entry.cost_entry_id).toBe(decRate1.entry.cost_entry_id);

    // Revised Dec rate at same effectiveStart supersedes decRate1 while preserving history.
    const decRate2 = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '85.000125',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-02T01:00:00.000Z',
      sourceEvidenceRef: 'api:2026-12:row-1-rev2',
      sourceRevision: 'rev-dec-2',
      contentFingerprint: 'fp-dec-85.000125',
    });
    expect(decRate2.created).toBe(true);
    expect(decRate2.supersededEntryIds).toEqual([decRate1.entry.cost_entry_id]);

    // Late out-of-order Oct rate auto-bounds its effective_end to Nov 1.
    const octLateRate = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '78.500000',
      effectiveStart: '2026-10-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-03T01:00:00.000Z',
      sourceEvidenceRef: 'api:2026-10:backfill',
      contentFingerprint: 'fp-oct-78.5',
    });
    expect(new Date(octLateRate.entry.effective_end as string).toISOString()).toBe(
      '2026-11-01T00:00:00.000Z'
    );

    // Verify historical as-of reads across Oct, Nov, and Dec.
    const asOfOct = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      asOf: '2026-10-15T00:00:00.000Z',
    });
    const asOfNov = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      asOf: '2026-11-15T00:00:00.000Z',
    });
    const asOfDec = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      asOf: '2026-12-15T00:00:00.000Z',
    });
    expect(asOfOct.effectiveCost?.unit_cost).toBe('78.500000');
    expect(asOfNov.effectiveCost?.unit_cost).toBe('80.125000');
    expect(asOfDec.effectiveCost?.unit_cost).toBe('85.000125');

    // Superseded Dec rate remains inspectable when includeSuperseded = true.
    const allAuditRows = await listOfferCostEntries(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      includeSuperseded: true,
    });
    const supersededRow = allAuditRows.find(
      (r) => r.cost_entry_id === decRate1.entry.cost_entry_id
    );
    expect(supersededRow?.status).toBe('superseded');
    expect(supersededRow?.superseded_by_cost_entry_id).toBe(decRate2.entry.cost_entry_id);

    // 2. Dual-source preservation (CSV + API) & explicit authority policy.
    const decCsv = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'csv_import',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '83.500000',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-04T01:00:00.000Z',
      sourceEvidenceRef: 'csv:dec-import:row-4',
      contentFingerprint: 'fp-csv-dec-83.5',
    });
    expect(decCsv.created).toBe(true);
    expect(decCsv.supersededEntryIds).toEqual([]);
    expect(decCsv.closedEntryIds).toEqual([]);

    // Without authority policy -> explicit authority_conflict, neither clobbered!
    const dualConflict = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      asOf: '2026-12-15T00:00:00.000Z',
    });
    expect(dualConflict.status).toBe('authority_conflict');
    expect(dualConflict.competingSources).toEqual(['csv_import', 'provider_api']);
    expect(dualConflict.candidates).toHaveLength(2);

    // Set explicit policy to provider_api -> resolves API & preserves CSV in alternateEntries.
    await setSupplierOfferCostAuthorityPolicy(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      costAuthorityPolicy: 'provider_api',
    });
    const apiResolved = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      asOf: '2026-12-15T00:00:00.000Z',
    });
    expect(apiResolved.status).toBe('resolved');
    expect(apiResolved.effectiveCost?.unit_cost).toBe('85.000125');
    expect(apiResolved.alternateEntries).toHaveLength(1);
    expect(apiResolved.alternateEntries[0].source_kind).toBe('csv_import');

    // Switch explicit policy to csv_import -> resolves CSV & preserves API in alternateEntries.
    await setSupplierOfferCostAuthorityPolicy(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      costAuthorityPolicy: 'csv_import',
    });
    const csvResolved = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      asOf: '2026-12-15T00:00:00.000Z',
    });
    expect(csvResolved.status).toBe('resolved');
    expect(csvResolved.effectiveCost?.unit_cost).toBe('83.500000');
    expect(csvResolved.alternateEntries[0].source_kind).toBe('provider_api');

    // 3. Final statement charge alongside estimated offer cost -> no double counting!
    const decStatement = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '84.500000',
      quantity: '40.000000',
      totalAmount: '3380.000000',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveEnd: '2027-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-28T00:00:00.000Z',
      statementPeriodStart: '2026-12-01T00:00:00.000Z',
      statementPeriodEnd: '2027-01-01T00:00:00.000Z',
      obligationKey: 'sub-alpha-2026-12',
      sourceEvidenceRef: 'stmt:2026-12:line-1',
      contentFingerprint: 'fp-stmt-dec-3380',
    });
    expect(decStatement.entry.finality).toBe('final');

    const withStatement = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      asOf: '2026-12-15T00:00:00.000Z',
      preferFinalOverEstimated: true,
    });
    expect(withStatement.status).toBe('resolved');
    expect(withStatement.effectiveCost?.cost_entry_id).toBe(decStatement.entry.cost_entry_id);
    expect(withStatement.coveredEstimatedEntries).toHaveLength(2);

    const obligationSummary = await summarizeObligationCosts(db, tenant, {
      supplierOfferId: offerA.supplier_offer_id,
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2027-01-01T00:00:00.000Z',
    });
    expect(obligationSummary.finalEntries).toHaveLength(1);
    expect(obligationSummary.coveredEstimatedEntries).toHaveLength(2);
    expect(obligationSummary.uncoveredEstimatedEntries).toHaveLength(0);
    expect(obligationSummary.effectiveTotalByCurrency).toEqual({ USD: '3380.000000' });

    // Regression: standalone final statement (no estimated entries covering the period)
    // still resolves monotonically under cost_authority_policy = 'provider_api'.
    const offerStatementOnly = await upsertSupplierOffer(db, tenant, {
      offerKey: `offer-stmt-only:${fixture.vendorAId}:M365`,
      vendorId: fixture.vendorAId,
      serviceId: fixture.productId,
      offerName: 'M365 Statement-Only Period Offer',
      costAuthorityPolicy: 'provider_api',
    });
    const standaloneStmt = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerStatementOnly.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '86.000000',
      quantity: '10.000000',
      totalAmount: '860.000000',
      effectiveStart: '2027-01-01T00:00:00.000Z',
      effectiveEnd: '2027-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2027-02-02T00:00:00.000Z',
      statementPeriodStart: '2027-01-01T00:00:00.000Z',
      statementPeriodEnd: '2027-02-01T00:00:00.000Z',
      sourceEvidenceRef: 'stmt:2027-01:line-1',
      contentFingerprint: 'fp-stmt-standalone-jan-860',
    });
    const resolvedStandaloneStmt = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: offerStatementOnly.supplier_offer_id,
      asOf: '2027-01-15T00:00:00.000Z',
      preferFinalOverEstimated: true,
    });
    expect(resolvedStandaloneStmt.status).toBe('resolved');
    expect(resolvedStandaloneStmt.governingSource).toBe('statement');
    expect(resolvedStandaloneStmt.effectiveCost?.cost_entry_id).toBe(
      standaloneStmt.entry.cost_entry_id
    );
    expect(resolvedStandaloneStmt.coveredEstimatedEntries).toHaveLength(0);

    // 4. Manual attributed cost (requires attribution; supports first_observed without backdating).
    await expect(
      recordSupplierOfferCost(db, tenant, {
        supplierOfferId: offerB.supplier_offer_id,
        sourceKind: 'manual',
        finality: 'estimated',
        unit: 'seat_month',
        currencyCode: 'USD',
        unitCost: '79.250000',
        effectiveStart: '2026-12-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-05T00:00:00.000Z',
        sourceEvidenceRef: 'manual:no-attr',
        contentFingerprint: 'fp-manual-missing-attr',
      })
    ).rejects.toMatchObject({ name: 'MarketplaceMappingError', code: 'missing_attribution' });

    const manualCost = await recordManualSupplierCost(db, tenant, {
      supplierOfferId: offerB.supplier_offer_id,
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '79.250500',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      observedAt: '2026-12-05T00:00:00.000Z',
      attributedBy: 'finance-ops@msp.test',
      attributionNote: 'Distributor quote #Q-2026-12 while API cost feed unavailable',
      sourceEvidenceRef: 'quote:Q-2026-12',
    });
    expect(manualCost.entry.attributed_by).toBe('finance-ops@msp.test');
    expect(manualCost.entry.unit_cost).toBe('79.250500');

    // first_observed without effectiveStart uses observedAt (never backdates).
    const firstObservedCost = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offerB.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'EUR',
      unitCost: '74.100000',
      effectiveStart: null,
      effectiveDateBasis: 'first_observed',
      observedAt: '2026-12-10T14:30:00.000Z',
      sourceEvidenceRef: 'api:first-poll',
      contentFingerprint: 'fp-first-obs-eur',
    });
    expect(new Date(firstObservedCost.entry.effective_start as string).toISOString()).toBe(
      '2026-12-10T14:30:00.000Z'
    );

    // Product-level as-of read across all mapped offers (explicit currency filter).
    const productCosts = await resolveEffectiveCostsForProduct(db, tenant, {
      serviceId: fixture.productId,
      asOf: '2026-12-15T00:00:00.000Z',
      currencyCode: 'USD',
      entryKind: 'unit_cost',
    });
    expect(productCosts).toHaveLength(3);
    const byOffer = new Map(
      productCosts.map((item) => [item.offer.supplier_offer_id, item.resolution])
    );
    expect(byOffer.get(offerA.supplier_offer_id)?.effectiveCost?.unit_cost).toBe('83.500000');
    expect(byOffer.get(offerB.supplier_offer_id)?.effectiveCost?.unit_cost).toBe('79.250500');
    expect(byOffer.get(offerStatementOnly.supplier_offer_id)?.status).toBe('missing');
  });

  it('maps supplier accounts, procurement subscriptions, and pools independently, retains unmapped/ambiguous items for operator resolution, and replays observations idempotently (F012)', async () => {
    const tenant = await createTenant(db, `Mapping MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedCatalogFixture(db, tenant, randomUUID().slice(0, 6));
    const clientA = await createClient(db, tenant, `Acme Corp ${randomUUID().slice(0, 6)}`);
    const secondProduct = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: `Microsoft 365 E3 ${randomUUID().slice(0, 6)}`,
        sku: `M365-E3-${randomUUID().slice(0, 6).toUpperCase()}`,
        custom_service_type_id: fixture.serviceTypeId,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 3600,
      })
    );

    const procConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Procurement Conn',
    });
    const consConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-consumption',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Consumption Directory Conn',
    });
    const procSource = await insertMarketplaceSource(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-shared-pool',
      providerNamespace: 'dist.csp',
      readerKind: 'procurement',
      streamKey: 'offers',
      feedMode: 'snapshot',
    });

    // 1. Independent supplier account mappings: client-scoped AND shared-pool-scoped.
    const clientAcct = await upsertAccountMapping(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-acme-direct',
      providerNamespace: 'dist.csp',
      scopeKind: 'client',
      clientId: clientA,
      vendorId: fixture.vendorAId,
      resolvedBy: 'ops-admin',
    });
    const sharedPoolAcct = await upsertAccountMapping(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-shared-pool',
      providerNamespace: 'dist.csp',
      scopeKind: 'shared_pool',
      vendorId: fixture.vendorAId,
      resolvedBy: 'ops-admin',
    });
    expect(clientAcct.scope_kind).toBe('client');
    expect(clientAcct.client_id).toBe(clientA);
    expect(sharedPoolAcct.scope_kind).toBe('shared_pool');
    expect(sharedPoolAcct.client_id).toBeNull();

    const fetchedShared = await getAccountMapping(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-shared-pool',
      providerNamespace: 'dist.csp',
    });
    expect(fetchedShared?.account_mapping_id).toBe(sharedPoolAcct.account_mapping_id);

    // 2. Independent procurement subscription mapping & consumption pool mapping.
    const subIdentity = await insertMarketplaceExternalIdentity(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-shared-pool',
      providerNamespace: 'dist.csp',
      entityFamily: 'subscription_term',
      externalId: 'sub-001',
      displayName: 'M365 BP Procurement Sub',
    });
    const poolIdentity = await insertMarketplaceExternalIdentity(db, tenant, {
      connectionId: consConn.connection_id,
      accountScope: 'dir-shared-tenant',
      providerNamespace: 'entra.directory',
      entityFamily: 'pool',
      externalId: 'sku-pool-m365-bp',
      displayName: 'M365 BP Directory Licence Pool',
    });

    const mappedOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'mapped-offer-sub-001',
      vendorId: fixture.vendorAId,
      serviceId: fixture.productId,
      offerName: 'M365 BP Annual Offer',
      billingTerm: 'annual',
      commitmentTerm: 'P1Y',
    });

    // Map subscription without requiring any pool; map pool without requiring any subscription.
    const subMapping = await upsertSubscriptionMapping(db, tenant, {
      connectionId: procConn.connection_id,
      externalIdentityId: subIdentity.identity_id,
      supplierOfferId: mappedOffer.supplier_offer_id,
      unitOfMeasure: 'seat',
      billingTerm: 'annual',
      commitmentTerm: 'P1Y',
      resolvedBy: 'ops-admin',
    });
    const poolMapping = await upsertPoolMapping(db, tenant, {
      connectionId: consConn.connection_id,
      externalIdentityId: poolIdentity.identity_id,
      serviceId: fixture.productId,
      unitOfMeasure: 'seat',
      billingTerm: 'monthly',
      resolvedBy: 'ops-admin',
    });

    expect(subMapping.subject_family).toBe('subscription_term');
    expect(subMapping.service_id).toBe(fixture.productId);
    expect(subMapping.supplier_offer_id).toBe(mappedOffer.supplier_offer_id);
    expect(poolMapping.subject_family).toBe('pool');
    expect(poolMapping.service_id).toBe(fixture.productId);
    expect(poolMapping.supplier_offer_id).toBeNull();

    // Reject entity family mismatch (trying to map a pool identity as a subscription_term).
    await expect(
      upsertSubscriptionMapping(db, tenant, {
        connectionId: consConn.connection_id,
        externalIdentityId: poolIdentity.identity_id,
        serviceId: fixture.productId,
      })
    ).rejects.toMatchObject({ name: 'MarketplaceMappingError', code: 'invalid_entity_family' });

    const allMappings = await listSubjectMappings(db, tenant, { serviceId: fixture.productId });
    expect(allMappings).toHaveLength(2);
    expect(
      (await getSubjectMapping(db, tenant, consConn.connection_id, poolIdentity.identity_id))
        ?.subject_family
    ).toBe('pool');

    // 3. Unmapped SKU retained for review (never auto-creates product) -> operator resolves -> deterministic idempotent replay!
    const unmappedOfferIdentity = await insertMarketplaceExternalIdentity(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-shared-pool',
      providerNamespace: 'dist.csp',
      entityFamily: 'offer',
      externalId: 'ext-offer-unmapped-999',
      displayName: 'Distributor Unmatched SKU Offer',
    });

    // Retain dated cost observations (present, explicit_zero, and missing) in S1 marketplace_observations BEFORE mapping exists!
    await insertMarketplaceObservation(db, tenant, {
      connectionId: procConn.connection_id,
      sourceId: procSource.source_id,
      identityId: unmappedOfferIdentity.identity_id,
      entityFamily: 'offer',
      measure: 'unit_wholesale_cost',
      unit: 'seat_month',
      unitAmount: '80.000000',
      currencyCode: 'USD',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T02:00:00.000Z',
      sourceEvidenceRef: 'offer-page-1:row-99',
      contentFingerprint: 'fp-retained-nov-80',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await insertMarketplaceObservation(db, tenant, {
      connectionId: procConn.connection_id,
      sourceId: procSource.source_id,
      identityId: unmappedOfferIdentity.identity_id,
      entityFamily: 'offer',
      measure: 'unit_wholesale_cost',
      unit: 'seat_month',
      unitAmount: '84.250000',
      currencyCode: 'USD',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-01T02:00:00.000Z',
      sourceEvidenceRef: 'offer-page-2:row-99',
      contentFingerprint: 'fp-retained-dec-84.25',
      valueStatus: 'present',
      completeness: 'complete',
    });
    // Regression: explicit_zero monetary observation must be replayed (distinct from missing/unsupported).
    await insertMarketplaceObservation(db, tenant, {
      connectionId: procConn.connection_id,
      sourceId: procSource.source_id,
      identityId: unmappedOfferIdentity.identity_id,
      entityFamily: 'offer',
      measure: 'unit_wholesale_cost',
      unit: 'seat_month',
      unitAmount: '0.000000',
      currencyCode: 'USD',
      effectiveStart: '2027-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2027-01-01T02:00:00.000Z',
      sourceEvidenceRef: 'offer-page-3:row-99-zero',
      contentFingerprint: 'fp-retained-jan-explicit-zero',
      valueStatus: 'explicit_zero',
      completeness: 'complete',
    });
    await insertMarketplaceObservation(db, tenant, {
      connectionId: procConn.connection_id,
      sourceId: procSource.source_id,
      identityId: unmappedOfferIdentity.identity_id,
      entityFamily: 'offer',
      measure: 'unit_wholesale_cost',
      unit: 'seat_month',
      unitAmount: null,
      currencyCode: 'USD',
      effectiveStart: '2027-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2027-02-01T02:00:00.000Z',
      sourceEvidenceRef: 'offer-page-4:row-99-missing',
      contentFingerprint: 'fp-retained-feb-missing',
      valueStatus: 'missing',
      completeness: 'partial',
    });

    const productsCountBefore = Number(
      (
        await tenantDb(db, tenant)
          .table('service_catalog')
          .where({ item_kind: 'product' })
          .count('* as count')
          .first()
      )?.count
    );

    const unmappedOffer = await upsertSupplierOffer(db, tenant, {
      vendorId: fixture.vendorAId,
      connectionId: procConn.connection_id,
      externalIdentityId: unmappedOfferIdentity.identity_id,
      vendorSku: 'UNKNOWN-DIST-SKU-999',
      offerName: 'Distributor Unmatched SKU Offer',
      billingTerm: 'monthly',
      commitmentTerm: 'P1M',
    });

    const autoUnmapped = await autoMatchOfferToProduct(db, tenant, {
      supplierOfferId: unmappedOffer.supplier_offer_id,
      retainedEvidenceRefs: ['offer-page-1:row-99', 'offer-page-2:row-99'],
    });
    expect(autoUnmapped.outcome).toBe('unmapped');
    expect(autoUnmapped.offer.mapping_status).toBe('unmapped');
    expect(autoUnmapped.offer.service_id).toBeNull();
    expect(autoUnmapped.review?.review_status).toBe('unmapped');
    expect(autoUnmapped.review?.reason_code).toBe('no_product_match');
    expect(autoUnmapped.review?.retained_evidence_refs).toEqual([
      'offer-page-1:row-99',
      'offer-page-2:row-99',
    ]);

    // Must never silently create a product.
    const productsCountAfter = Number(
      (
        await tenantDb(db, tenant)
          .table('service_catalog')
          .where({ item_kind: 'product' })
          .count('* as count')
          .first()
      )?.count
    );
    expect(productsCountAfter).toBe(productsCountBefore);

    // 4. Ambiguous match (>1 candidates) retained explicitly with candidate IDs until operator decides.
    const ambiguousOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'ambiguous-offer-001',
      vendorId: fixture.vendorBId,
      vendorSku: 'AMBIG-M365',
      offerName: 'Microsoft 365 Bundle',
    });
    const autoAmbiguous = await autoMatchOfferToProduct(db, tenant, {
      supplierOfferId: ambiguousOffer.supplier_offer_id,
      explicitCandidates: [
        {
          targetId: fixture.productId,
          targetKind: 'product',
          label: 'M365 BP',
          matchedOn: 'alias',
        },
        {
          targetId: secondProduct.serviceId,
          targetKind: 'product',
          label: 'M365 E3',
          matchedOn: 'alias',
        },
      ],
      retainedEvidenceRefs: ['csv:row-12'],
    });
    expect(autoAmbiguous.outcome).toBe('ambiguous');
    expect(autoAmbiguous.offer.mapping_status).toBe('ambiguous');
    expect(autoAmbiguous.offer.service_id).toBeNull();
    expect(autoAmbiguous.review?.review_status).toBe('ambiguous');
    expect(autoAmbiguous.review?.candidate_ids.sort()).toEqual(
      [fixture.productId, secondProduct.serviceId].sort()
    );

    // Unmapped account & ambiguous pool also flow through review queue.
    const unmappedAccount = await autoMatchAccountToClient(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-unknown-999',
      providerNamespace: 'dist.csp',
      matchClientName: 'Nonexistent Client Co',
    });
    expect(unmappedAccount.outcome).toBe('unmapped');
    expect(unmappedAccount.review?.review_status).toBe('unmapped');

    const unmappedPoolIdentity = await insertMarketplaceExternalIdentity(db, tenant, {
      connectionId: consConn.connection_id,
      accountScope: 'dir-shared-tenant',
      providerNamespace: 'entra.directory',
      entityFamily: 'pool',
      externalId: 'pool-ambiguous-001',
      displayName: 'Ambiguous Pool',
    });
    const ambiguousPool = await autoMatchSubjectToProduct(db, tenant, {
      connectionId: consConn.connection_id,
      externalIdentityId: unmappedPoolIdentity.identity_id,
      subjectFamily: 'pool',
      explicitCandidates: [
        { targetId: fixture.productId, targetKind: 'product', label: 'M365 BP', matchedOn: 'sku' },
        { targetId: secondProduct.serviceId, targetKind: 'product', label: 'M365 E3', matchedOn: 'sku' },
      ],
    });
    expect(ambiguousPool.outcome).toBe('ambiguous');

    // Operator lists open review items across unmapped & ambiguous statuses.
    const openReviews = await listMappingReviews(db, tenant, {
      reviewStatus: ['unmapped', 'ambiguous'],
    });
    expect(openReviews).toHaveLength(4);

    // Operator resolves the unmapped offer and the ambiguous offer with explicit provenance.
    const resolvedUnmapped = await resolveMappingReview(db, tenant, {
      reviewId: autoUnmapped.review!.review_id,
      targetKind: 'product',
      targetId: fixture.productId,
      resolvedBy: 'ops-operator@msp.test',
      resolutionNote: 'Confirmed distributor SKU maps to canonical M365 BP product',
    });
    expect(resolvedUnmapped.review.review_status).toBe('resolved');
    expect(resolvedUnmapped.offer?.mapping_status).toBe('mapped');
    expect(resolvedUnmapped.offer?.service_id).toBe(fixture.productId);
    expect(resolvedUnmapped.offer?.resolved_by).toBe('ops-operator@msp.test');

    const resolvedAmbiguous = await resolveMappingReview(db, tenant, {
      reviewId: autoAmbiguous.review!.review_id,
      targetKind: 'product',
      targetId: secondProduct.serviceId,
      resolvedBy: 'ops-operator@msp.test',
      resolutionNote: 'Disambiguated to M365 E3',
    });
    expect(resolvedAmbiguous.offer?.service_id).toBe(secondProduct.serviceId);

    // Replay retained S1 observations for the newly mapped offer TWICE -> deterministic & idempotent!
    const replay1 = await replayRetainedObservationsForMappedSubject(db, tenant, {
      subjectKind: 'offer',
      mappingId: unmappedOffer.supplier_offer_id,
      reviewId: autoUnmapped.review!.review_id,
    });
    expect(replay1.observationsEvaluated).toBe(4);
    expect(replay1.createdCostEntries).toBe(3); // 2 present + 1 explicit_zero
    expect(replay1.deduplicatedCostEntries).toBe(0);
    expect(replay1.skippedObservations).toBe(1); // 1 missing

    const replay2 = await replayRetainedObservationsForMappedSubject(db, tenant, {
      subjectKind: 'offer',
      mappingId: unmappedOffer.supplier_offer_id,
      reviewId: autoUnmapped.review!.review_id,
    });
    expect(replay2.observationsEvaluated).toBe(4);
    expect(replay2.createdCostEntries).toBe(0);
    expect(replay2.deduplicatedCostEntries).toBe(3);
    expect(replay2.skippedObservations).toBe(1);

    // Replayed historical, current, and explicit_zero costs are now immediately readable as-of!
    const replayedNov = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: unmappedOffer.supplier_offer_id,
      asOf: '2026-11-15T00:00:00.000Z',
    });
    const replayedDec = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: unmappedOffer.supplier_offer_id,
      asOf: '2026-12-15T00:00:00.000Z',
    });
    const replayedJanZero = await resolveEffectiveOfferCost(db, tenant, {
      supplierOfferId: unmappedOffer.supplier_offer_id,
      asOf: '2027-01-15T00:00:00.000Z',
    });
    expect(replayedNov.effectiveCost?.unit_cost).toBe('80.000000');
    expect(replayedDec.effectiveCost?.unit_cost).toBe('84.250000');
    expect(replayedJanZero.effectiveCost?.unit_cost).toBe('0.000000');

    // Regression: subsequent unambiguous autoMatchAccountToClient and autoMatchSubjectToProduct
    // must automatically transition their previously open review rows to 'resolved'.
    const autoResolvedAccount = await autoMatchAccountToClient(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-unknown-999',
      providerNamespace: 'dist.csp',
      explicitCandidates: [
        { targetId: clientA, targetKind: 'client', label: 'Acme Corp', matchedOn: 'entra_tenant_id' },
      ],
      actor: 'auto_match_sync',
    });
    expect(autoResolvedAccount.outcome).toBe('mapped');
    expect(autoResolvedAccount.review?.review_id).toBe(unmappedAccount.review!.review_id);
    expect(autoResolvedAccount.review?.review_status).toBe('resolved');
    expect(autoResolvedAccount.review?.resolved_target_kind).toBe('client');
    expect(autoResolvedAccount.review?.resolved_target_id).toBe(clientA);
    expect(autoResolvedAccount.review?.resolved_by).toBe('auto_match_sync');

    const autoResolvedPool = await autoMatchSubjectToProduct(db, tenant, {
      connectionId: consConn.connection_id,
      externalIdentityId: unmappedPoolIdentity.identity_id,
      subjectFamily: 'pool',
      explicitCandidates: [
        { targetId: fixture.productId, targetKind: 'product', label: 'M365 BP', matchedOn: 'sku' },
      ],
      actor: 'auto_match_sync',
    });
    expect(autoResolvedPool.outcome).toBe('mapped');
    expect(autoResolvedPool.review?.review_id).toBe(ambiguousPool.review!.review_id);
    expect(autoResolvedPool.review?.review_status).toBe('resolved');
    expect(autoResolvedPool.review?.resolved_target_kind).toBe('product');
    expect(autoResolvedPool.review?.resolved_target_id).toBe(fixture.productId);
    expect(autoResolvedPool.review?.resolved_by).toBe('auto_match_sync');

    // All 4 previously open reviews are now resolved!
    expect(
      await listMappingReviews(db, tenant, { reviewStatus: ['unmapped', 'ambiguous'] })
    ).toHaveLength(0);

    const updatedReview = await getMappingReview(db, tenant, autoUnmapped.review!.review_id);
    expect(updatedReview?.replay_count).toBe(2);
    expect(updatedReview?.last_replayed_at).not.toBeNull();

    const refreshedOffer = await getSupplierOffer(db, tenant, unmappedOffer.supplier_offer_id);
    expect(refreshedOffer?.last_replayed_at).not.toBeNull();
  });

  it('enforces tenant isolation, rejects cross-tenant and cross-connection FKs (23503), and enforces uniqueness constraints (23505)', async () => {
    const tenantA = await createTenant(db, `Iso S4 A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `Iso S4 B ${randomUUID().slice(0, 6)}`);

    const fixA = await seedCatalogFixture(db, tenantA, 'isoa');
    const fixB = await seedCatalogFixture(db, tenantB, 'isob');
    const clientA = await createClient(db, tenantA, 'Iso Client A');

    const connAX = await insertMarketplaceConnection(db, tenantA, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Tenant A Conn X',
    });
    const connAY = await insertMarketplaceConnection(db, tenantA, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Tenant A Conn Y',
    });
    const connB = await insertMarketplaceConnection(db, tenantB, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Tenant B Conn',
    });

    const idAX = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: connAX.connection_id,
      accountScope: 'acct-shared',
      providerNamespace: 'ns-shared',
      entityFamily: 'offer',
      externalId: 'shared-offer-ext-id',
    });
    const idAY = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: connAY.connection_id,
      accountScope: 'acct-shared',
      providerNamespace: 'ns-shared',
      entityFamily: 'subscription_term',
      externalId: 'shared-sub-ext-id',
    });

    // Identical offer_key across Tenant A and Tenant B succeeds and stays isolated.
    const offerA = await upsertSupplierOffer(db, tenantA, {
      offerKey: 'shared-offer-key-001',
      vendorId: fixA.vendorAId,
      serviceId: fixA.productId,
      connectionId: connAX.connection_id,
      externalIdentityId: idAX.identity_id,
      offerName: 'Tenant A Offer',
    });
    const offerB = await upsertSupplierOffer(db, tenantB, {
      offerKey: 'shared-offer-key-001',
      vendorId: fixB.vendorAId,
      serviceId: fixB.productId,
      offerName: 'Tenant B Offer',
    });

    expect(
      (await marketplaceCatalogTables(db, tenantA).supplierOffers().select('*')).map(
        (r) => r.offer_name
      )
    ).toEqual(['Tenant A Offer']);
    expect(
      (await marketplaceCatalogTables(db, tenantB).supplierOffers().select('*')).map(
        (r) => r.offer_name
      )
    ).toEqual(['Tenant B Offer']);
    expect(await getSupplierOffer(db, tenantB, offerA.supplier_offer_id)).toBeNull();

    // (a) Cross-tenant FK rejections (SQLSTATE 23503)
    await expect(
      db('marketplace_supplier_offers').insert({
        tenant: tenantB,
        offer_key: 'cross-tenant-service',
        service_id: fixA.productId,
        offer_name: 'Cross Tenant Service',
        mapping_status: 'mapped',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_supplier_offers').insert({
        tenant: tenantB,
        offer_key: 'cross-tenant-vendor',
        vendor_id: fixA.vendorAId,
        offer_name: 'Cross Tenant Vendor',
        mapping_status: 'unmapped',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_offer_costs').insert({
        tenant: tenantB,
        supplier_offer_id: offerA.supplier_offer_id,
        source_kind: 'provider_api',
        finality: 'estimated',
        entry_kind: 'unit_cost',
        unit: 'seat_month',
        currency_code: 'USD',
        unit_cost: '10.000000',
        effective_start: new Date('2026-12-01T00:00:00.000Z'),
        effective_date_basis: 'source_effective',
        observed_at: new Date('2026-12-01T00:00:00.000Z'),
        source_evidence_ref: 'cross-tenant-cost',
        content_fingerprint: 'fp-cross-tenant-cost',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_account_mappings').insert({
        tenant: tenantB,
        connection_id: connB.connection_id,
        account_scope: 'acct-cross-client',
        provider_namespace: 'ns',
        scope_kind: 'client',
        client_id: clientA,
        mapping_status: 'mapped',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // (b) Cross-connection FK rejection within the SAME tenant (SQLSTATE 23503)
    await expect(
      db('marketplace_subject_mappings').insert({
        tenant: tenantA,
        connection_id: connAX.connection_id,
        external_identity_id: idAY.identity_id, // belongs to connAY, not connAX!
        subject_family: 'subscription_term',
        service_id: fixA.productId,
        mapping_status: 'mapped',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // (c) Uniqueness constraints (SQLSTATE 23505)
    await expect(
      db('marketplace_supplier_offers').insert({
        tenant: tenantA,
        offer_key: 'shared-offer-key-001',
        offer_name: 'Duplicate Offer Key',
        mapping_status: 'unmapped',
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    await recordSupplierOfferCost(db, tenantB, {
      supplierOfferId: offerB.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '50.000000',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-01T00:00:00.000Z',
      sourceEvidenceRef: 'ref-1',
      contentFingerprint: 'fp-unique-1',
    });
    await expect(
      db('marketplace_offer_costs').insert({
        tenant: tenantB,
        supplier_offer_id: offerB.supplier_offer_id,
        source_kind: 'provider_api',
        finality: 'estimated',
        entry_kind: 'unit_cost',
        unit: 'seat_month',
        currency_code: 'USD',
        unit_cost: '50.000000',
        effective_start: new Date('2026-12-01T00:00:00.000Z'),
        effective_date_basis: 'source_effective',
        observed_at: new Date('2026-12-01T00:00:00.000Z'),
        source_evidence_ref: 'ref-dup',
        content_fingerprint: 'fp-unique-1',
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    await expect(
      db('marketplace_mapping_reviews').insert({
        tenant: tenantA,
        subject_kind: 'offer',
        subject_key: 'dup-review-key',
        review_status: 'unmapped',
        reason_code: 'no_product_match',
        reason_detail: 'First',
      })
    ).resolves.toBeDefined();
    await expect(
      db('marketplace_mapping_reviews').insert({
        tenant: tenantA,
        subject_kind: 'offer',
        subject_key: 'dup-review-key',
        review_status: 'unmapped',
        reason_code: 'no_product_match',
        reason_detail: 'Duplicate',
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));
  });

  it('loads and executes directly from ee/server/migrations/ without a local utils/ directory (unmerged multi-dir runner compatibility)', async () => {
    const directEeMigrationPath = path.join(repoRoot, 'ee/server/migrations', MIGRATION_FILENAME);
    expect(fs.existsSync(path.join(repoRoot, 'ee/server/migrations/utils'))).toBe(false);

    const directMigration = require(directEeMigrationPath) as {
      up: (knex: Knex) => Promise<void>;
      down: (knex: Knex) => Promise<void>;
    };

    const admin = await createAdminKnex(databaseName);
    try {
      await directMigration.down(admin);
      for (const table of S4_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }
      await directMigration.up(admin);
      for (const table of S4_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }
    } finally {
      await admin.destroy();
    }
  });
});
