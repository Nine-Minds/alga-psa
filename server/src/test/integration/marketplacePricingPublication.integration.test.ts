import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import knex, { type Knex } from 'knex';
import { readCatalogRateRevision, tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  createDraftPriceBook,
  markPriceBookApplied,
} from '@alga-psa/billing/lib/catalog/priceBooks';
import { writeServiceCatalogPricing } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import {
  resolveEffectiveRecurringUnitPricingInTransaction,
  scheduleRecurringUnitRevisionInTransaction,
} from '@alga-psa/billing/lib/billing/seatRevisions';
import {
  applyCatalogPricingPublication,
  applyContractItemPricingPublication,
  archivePricingPolicy,
  assignContractItemPricingPolicy,
  assignProductPricingPolicy,
  createPricingPolicy,
  createPricingPolicyVersion,
  deactivatePricingPolicyAssignment,
  listPricingPublications,
  listPricingReviewIssues,
  marketplacePricingPublicationTables,
  previewCatalogPricingPublication,
  previewContractItemPricingPublication,
  recordMarketplacePricingDecision,
  recordPricingReviewIssue,
  recordSupplierOfferCost,
  resolvePricingReviewIssue,
  upsertSupplierOffer,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T007 — Price rules publish through catalogue (`previewCatalogPriceChanges` +
 * `writeServiceCatalogPricing`) and dated contract pricing
 * (`scheduleRecurringUnitRevisionInTransaction`) with durable conflict/failure
 * review issues, concurrency guards, client-assignment isolation, fixed-price
 * preservation, and zero-duplicate idempotent replay
 * (plan pl-1c2265e9, slice S7, features F017, F018, F019).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplacePricingPublication.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const MIGRATION_FILENAME = '20261218050000_create_marketplace_pricing_publication.cjs';
const S7_TABLES = [
  'marketplace_pricing_publications',
  'marketplace_pricing_review_issues',
] as const;

const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s7_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s7-migrations-'));
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    // Filter EE migrations to <= S7 so later slices' FKs never block S7's isolated down/up roundtrip.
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

async function seedTenantBase(conn: Knex, tenant: string, suffix: string) {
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

  const vendorId = randomUUID();
  await tenantDb(conn, tenant).table('vendors').insert({
    tenant,
    vendor_id: vendorId,
    vendor_name: `Distributor ${suffix}`,
    is_active: true,
  });

  const product = await conn.transaction((trx) =>
    createProductCore(trx, tenant, {
      service_name: `M365 E3 ${suffix}`,
      sku: `M365-E3-${suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 9500,
    })
  );

  // Replace the today-dated opening price with a historical 2026-01-01 price so
  // tests can cleanly exercise both future-dated and effective-today boundaries.
  await tenantDb(conn, tenant)
    .table('service_prices')
    .where({ service_id: product.serviceId })
    .del();
  await tenantDb(conn, tenant).table('service_prices').insert({
    tenant,
    price_id: randomUUID(),
    service_id: product.serviceId,
    currency_code: 'USD',
    rate: 9500,
    effective_date: '2026-01-01',
    display_order: 0,
    is_retired: false,
  });

  return { serviceTypeId, vendorId, productId: product.serviceId };
}

async function seedClientContractForProduct(
  conn: Knex,
  tenant: string,
  params: {
    clientName: string;
    productId: string;
    currencyCode?: string;
    quantity?: number;
    customRateCents?: number | null;
    rateProvenance?: 'inherited' | 'custom';
    startDate?: string;
    endDate?: string;
    renewalDate?: string;
    materializePeriods?: Array<{ start: string; end: string; lifecycleState?: string }>;
  }
) {
  const clientId = await createClient(conn, tenant, params.clientName);
  const contractId = randomUUID();
  const currencyCode = params.currencyCode ?? 'USD';

  await tenantDb(conn, tenant).table('contracts').insert({
    tenant,
    contract_id: contractId,
    contract_name: `Contract ${params.clientName}`,
    billing_frequency: 'monthly',
    is_active: true,
    status: 'active',
    is_template: false,
    currency_code: currencyCode,
    owner_client_id: clientId,
  });

  const contractLineId = randomUUID();
  await tenantDb(conn, tenant).table('contract_lines').insert({
    tenant,
    contract_line_id: contractLineId,
    contract_line_name: `M365 Line ${params.clientName}`,
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    contract_id: contractId,
    is_active: true,
    is_template: false,
    billing_timing: 'arrears',
    enable_proration: true,
    billing_cycle_alignment: 'start',
    cadence_owner: 'contract',
    rate_provenance: 'inherited',
    custom_rate: null,
  });

  await tenantDb(conn, tenant).table('contract_line_services').insert({
    tenant,
    contract_line_id: contractLineId,
    service_id: params.productId,
    quantity: params.quantity ?? 10,
    custom_rate: params.customRateCents ?? null,
  });

  const configId = randomUUID();
  await tenantDb(conn, tenant).table('contract_line_service_configuration').insert({
    tenant,
    config_id: configId,
    service_id: params.productId,
    contract_line_id: contractLineId,
    configuration_type: 'Fixed',
    quantity: params.quantity ?? 10,
    custom_rate: params.customRateCents ?? null,
  });

  await tenantDb(conn, tenant).table('contract_line_service_fixed_config').insert({
    tenant,
    config_id: configId,
    base_rate: params.customRateCents ?? null,
    base_rate_basis: params.customRateCents != null ? 'per_unit' : null,
    rate_provenance: params.customRateCents != null ? 'custom' : 'inherited',
    pricing_basis: 'unit',
  });

  const clientContractId = randomUUID();
  await tenantDb(conn, tenant).table('client_contracts').insert({
    tenant,
    client_contract_id: clientContractId,
    client_id: clientId,
    contract_id: contractId,
    start_date: params.startDate ?? '2026-01-01',
    end_date: params.endDate ?? '2027-12-31',
    renewal_cycle_end: params.renewalDate ?? '2027-07-01',
    is_active: true,
    status: 'pending',
  });

  if (params.materializePeriods && params.materializePeriods.length > 0) {
    for (const p of params.materializePeriods) {
      await tenantDb(conn, tenant).table('recurring_service_periods').insert({
        tenant,
        schedule_key: `contract:${contractLineId}`,
        period_key: `${p.start}/${p.end}`,
        revision: 1,
        obligation_id: contractLineId,
        charge_family: 'product',
        cadence_owner: 'contract',
        due_position: 'arrears',
        service_period_start: p.start,
        service_period_end: p.end,
        invoice_window_start: p.start,
        invoice_window_end: p.end,
        lifecycle_state: p.lifecycleState ?? 'generated',
        provenance_kind: 'generated',
        source_rule_version: 'contract_cadence:v1',
      });
    }
  }

  return { clientId, contractId, contractLineId, configId, clientContractId };
}

describeDb('Marketplace pricing publication & conflict review S7 (T007, real PostgreSQL)', () => {
  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName,
      migrationsDir: mergedMigrationsDir,
      useAdmin: true,
    });
  }, 180_000);

  afterAll(async () => {
    if (db) {
      await db.destroy().catch(() => undefined);
    }
    const adminDb = await createAdminKnex('postgres').catch(() => null);
    if (adminDb) {
      await adminDb
        .raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [databaseName]
        )
        .catch(() => undefined);
      await adminDb.raw(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => undefined);
      await adminDb.destroy().catch(() => undefined);
    }
    if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('supports populated-DB migration down -> up roundtrip, unmerged EE require, and strict cross-tenant isolation', async () => {
    const requireFromTest = createRequire(__filename);
    const unmergedMigrationPath = path.join(
      repoRoot,
      'ee/server/migrations',
      MIGRATION_FILENAME
    );
    const unmergedMod = requireFromTest(unmergedMigrationPath);
    expect(typeof unmergedMod.up).toBe('function');
    expect(typeof unmergedMod.down).toBe('function');
    expect(unmergedMod.config).toEqual({ transaction: false });

    const tenantA = await createTenant(db, 'S7 Migration Tenant A');
    const tenantB = await createTenant(db, 'S7 Migration Tenant B');
    const baseA = await seedTenantBase(db, tenantA, 'mig-a');
    const baseB = await seedTenantBase(db, tenantB, 'mig-b');

    // Create a valid S6 policy + offer + cost + decision in Tenant A, then publish to populate S7 tables.
    const offerA = await upsertSupplierOffer(db, tenantA, {
      offerKey: 'offer-mig-a',
      offerName: 'Offer Mig A',
      vendorId: baseA.vendorId,
      serviceId: baseA.productId,
      mappingStatus: 'mapped',
      costAuthorityPolicy: 'provider_api',
    });
    await recordSupplierOfferCost(db, tenantA, {
      supplierOfferId: offerA.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-01T00:00:00.000Z',
      sourceEvidenceRef: 'mig:cost:1',
      contentFingerprint: 'fp:mig:1',
    });
    const { policy: policyA } = await createPricingPolicy(db, tenantA, {
      policyKey: 'mig-margin-20',
      policyName: 'Mig 20% Margin',
      initialVersion: {
        pricingMode: 'target_margin',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignProductPricingPolicy(db, tenantA, {
      serviceId: baseA.productId,
      policyId: policyA.policy_id,
      supplierOfferId: offerA.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const evalA = await recordMarketplacePricingDecision(db, tenantA, {
      scopeKind: 'product',
      serviceId: baseA.productId,
      asOf: '2026-06-15T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
    });

    // Cross-tenant FK check (23503): Tenant B cannot reference Tenant A's decision or product.
    await expect(
      marketplacePricingPublicationTables(db, tenantB)
        .publications()
        .insert({
          tenant: tenantB,
          publication_fingerprint: 'sha256:cross-tenant-test',
          decision_id: evalA.decision!.decision_id,
          decision_fingerprint: evalA.decision!.decision_fingerprint,
          scope_kind: 'product',
          target_kind: 'catalog_price',
          service_id: baseB.productId,
          authorization_mode: 'manual_authorized',
          resolved_effective_date: '2026-07-01',
          currency_code: 'USD',
          sell_unit_rate_minor_units: 10000,
          status: 'applied',
        })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // Duplicate fingerprint rejection (23505) within the same tenant.
    const dupFp = `sha256:dup-${randomUUID()}`;
    await marketplacePricingPublicationTables(db, tenantA)
      .publications()
      .insert({
        tenant: tenantA,
        publication_fingerprint: dupFp,
        decision_id: evalA.decision!.decision_id,
        decision_fingerprint: evalA.decision!.decision_fingerprint,
        scope_kind: 'product',
        target_kind: 'catalog_price',
        service_id: baseA.productId,
        authorization_mode: 'manual_authorized',
        resolved_effective_date: '2026-07-01',
        currency_code: 'USD',
        sell_unit_rate_minor_units: 10000,
        status: 'applied',
      });
    await expect(
      marketplacePricingPublicationTables(db, tenantA)
        .publications()
        .insert({
          tenant: tenantA,
          publication_fingerprint: dupFp,
          decision_id: evalA.decision!.decision_id,
          decision_fingerprint: evalA.decision!.decision_fingerprint,
          scope_kind: 'product',
          target_kind: 'catalog_price',
          service_id: baseA.productId,
          authorization_mode: 'manual_authorized',
          resolved_effective_date: '2026-07-01',
          currency_code: 'USD',
          sell_unit_rate_minor_units: 10000,
          status: 'applied',
        })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    // Populated-DB down -> up roundtrip on S7 migration.
    const adminDb = await createAdminKnex(databaseName);
    try {
      await adminDb.migrate.down({ name: MIGRATION_FILENAME });
      for (const table of S7_TABLES) {
        expect(await adminDb.schema.hasTable(table)).toBe(false);
      }
      await adminDb.migrate.up({ name: MIGRATION_FILENAME });
      for (const table of S7_TABLES) {
        expect(await adminDb.schema.hasTable(table)).toBe(true);
      }
    } finally {
      await adminDb.destroy();
    }
  });

  it('publishes catalogue-wide rules through previewCatalogPriceChanges + writeServiceCatalogPricing with scoped impact, default_rate safety, auto_apply gating, and zero-duplicate replay', async () => {
    const tenant = await createTenant(db, 'S7 Catalogue Publication Tenant');
    const { vendorId, productId } = await seedTenantBase(db, tenant, 'cat-pub');

    // Client A inherits catalogue pricing; Client B has a fixed custom override ($90.00).
    const clientA = await seedClientContractForProduct(db, tenant, {
      clientName: 'Client Alpha Inherited',
      productId,
      quantity: 10,
      customRateCents: null,
      rateProvenance: 'inherited',
    });
    const clientB = await seedClientContractForProduct(db, tenant, {
      clientName: 'Client Beta Custom',
      productId,
      quantity: 5,
      customRateCents: 9000,
      rateProvenance: 'custom',
    });

    const offer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'cat-pub-offer',
      offerName: 'M365 E3 Wholesale Offer',
      vendorId,
      serviceId: productId,
      mappingStatus: 'mapped',
      costAuthorityPolicy: 'provider_api',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-01T00:00:00.000Z',
      sourceEvidenceRef: 'cat:cost:80',
      contentFingerprint: 'fp:cat:80',
    });

    const { policy, initialVersion } = await createPricingPolicy(db, tenant, {
      policyKey: 'cat-margin-20',
      policyName: 'Catalogue 20% Target Margin',
      initialVersion: {
        pricingMode: 'target_margin',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        autoApply: false,
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignProductPricingPolicy(db, tenant, {
      serviceId: productId,
      policyId: policy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // 1. Preview future-dated change ($80 / 0.8 = $100.00 = 10000 cents effective 2026-07-01, today=2026-06-15).
    const preview = await previewCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
    });
    expect(preview.status).toBe('ready');
    expect(preview.resolvedEffectiveDate).toBe('2026-07-01');
    expect(preview.sellUnitRateMinorUnits).toBe(10000);
    expect(preview.wouldUpdateDefaultRate).toBe(false);
    expect(preview.autoApplyEligible).toBe(false);
    expect(preview.previewToken).toMatch(/^sha256:/);
    expect(preview.impact).not.toBeNull();
    // Client A inherits catalogue and will change (+$5 * 10 seats = +5000 cents); Client B stays custom!
    expect(preview.impact!.willChange.some((r) => r.contractLineId === clientA.contractLineId)).toBe(
      true
    );
    expect(preview.impact!.custom.some((r) => r.contractLineId === clientB.contractLineId)).toBe(
      true
    );
    expect(preview.impact!.totalMonthlyDeltaByCurrency.USD).toBe(5000);

    const beforePublication = BigInt(await readCatalogRateRevision(db, tenant));
    // 2. Unauthorized auto_apply must be blocked when policyVersion.auto_apply === false.
    const blockedAuto = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
      authorization: { mode: 'auto_apply', authorized: true, actorUserId: 'auto-runner' },
      expectedPreviewToken: preview.previewToken,
    });
    expect(blockedAuto.status).toBe('blocked');
    expect(BigInt(await readCatalogRateRevision(db, tenant))).toBe(beforePublication);
    expect(blockedAuto.issues[0].issue_code).toBe('unauthorized_auto_apply');
    const pricesAfterBlocked = await tenantDb(db, tenant)
      .table('service_prices')
      .where({ service_id: productId });
    expect(pricesAfterBlocked).toHaveLength(1); // only historical 2026-01-01 row

    // 3. Apply with manual_authorized: writes future-dated service_prices row, preserves default_rate!
    const applied = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
      authorization: {
        mode: 'manual_authorized',
        authorized: true,
        actorUserId: randomUUID(),
      },
      expectedPreviewToken: preview.previewToken,
      expectedPolicyVersionId: initialVersion!.policy_version_id,
    });
    expect(applied.status).toBe('applied');
    expect(applied.alreadyApplied).toBe(false);
    expect(applied.reusedExisting).toBe(false);
    expect(applied.defaultRateUpdated).toBe(false);
    expect(BigInt(await readCatalogRateRevision(db, tenant))).toBe(beforePublication + 1n);
    expect(applied.publication?.service_price_id).toBeTruthy();

    // Future-dated write MUST NOT move service_catalog.default_rate (stays 9500).
    const catalogAfterFuture = await tenantDb(db, tenant)
      .table('service_catalog')
      .where({ service_id: productId })
      .first('default_rate');
    expect(Number(catalogAfterFuture.default_rate)).toBe(9500);

    // Client B's custom rate in contract_line_service_configuration is untouched (9000).
    const clientBCfg = await tenantDb(db, tenant)
      .table('contract_line_service_configuration')
      .where({ config_id: clientB.configId })
      .first('custom_rate');
    expect(Number(clientBCfg.custom_rate)).toBe(9000);

    // 4. Replay exact same apply (with original previewToken) -> zero duplicates!
    const replayed = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
      expectedPreviewToken: preview.previewToken,
    });
    expect(replayed.status).toBe('applied');
    expect(replayed.alreadyApplied).toBe(true);
    expect(replayed.reusedExisting).toBe(true);
    expect(replayed.publication?.publication_id).toBe(applied.publication?.publication_id);
    expect(replayed.writtenPrices).toEqual([]);
    expect(BigInt(await readCatalogRateRevision(db, tenant))).toBe(beforePublication + 1n);

    const pricesAfterReplay = await tenantDb(db, tenant)
      .table('service_prices')
      .where({ service_id: productId })
      .orderBy('effective_date', 'asc');
    expect(pricesAfterReplay).toHaveLength(2); // 2026-01-01 (9500) + 2026-07-01 (10000)
    expect(Number(pricesAfterReplay[1].rate)).toBe(10000);

    const pubsAfterReplay = await listPricingPublications(db, tenant, { serviceId: productId });
    expect(pubsAfterReplay).toHaveLength(1);

    // 4b. Clear future unaffiliated scheduled price via writeServiceCatalogPricing({ scheduled: [] })
    //     and re-apply the exact same decision: must cleanly re-create the service_prices row and
    //     update the existing publication ledger row in place without a 23505 duplicate-key error.
    await db.transaction(async (trx) => {
      await writeServiceCatalogPricing(trx, tenant, productId, {
        scheduled: [],
        today: '2026-06-15',
      });
    });
    expect(
      await tenantDb(db, tenant)
        .table('service_prices')
        .where({ service_id: productId, effective_date: '2026-07-01' })
        .first()
    ).toBeUndefined();

    const reappliedAfterClear = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(reappliedAfterClear.status).toBe('applied');
    expect(reappliedAfterClear.alreadyApplied).toBe(false);
    expect(reappliedAfterClear.reusedExisting).toBe(false);
    expect(reappliedAfterClear.publication?.publication_id).toBe(
      applied.publication?.publication_id
    );
    expect(reappliedAfterClear.publication?.service_price_id).toBeTruthy();
    expect(reappliedAfterClear.publication?.service_price_id).not.toBe(
      applied.publication?.service_price_id
    );
    expect(await listPricingPublications(db, tenant, { serviceId: productId })).toHaveLength(1);

    const replayedAfterReapply = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(replayedAfterReapply.status).toBe('applied');
    expect(replayedAfterReapply.alreadyApplied).toBe(true);
    expect(replayedAfterReapply.reusedExisting).toBe(true);

    // 5. Effective-today auto_apply: append v2 with autoApply: true and new cost $84 -> $105 effective today (2026-07-15).
    await createPricingPolicyVersion(db, tenant, {
      policyId: policy.policy_id,
      pricingMode: 'target_margin',
      rateDecimal: '0.20',
      currencyCode: 'USD',
      unitOfMeasure: 'seat_month',
      autoApply: true,
      effectiveStart: '2026-07-10T00:00:00.000Z',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '84.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-07-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-07-15T00:00:00.000Z',
      sourceEvidenceRef: 'cat:cost:84',
      contentFingerprint: 'fp:cat:84',
    });

    const appliedToday = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-07-15T00:00:00.000Z',
      today: '2026-07-15',
      schedule: { servicePeriodBoundaries: ['2026-07-15', '2026-08-01'] },
      authorization: { mode: 'auto_apply', authorized: true, actorUserId: 'auto-runner' },
    });
    expect(appliedToday.status).toBe('applied');
    expect(appliedToday.resolvedEffectiveDate).toBe('2026-07-15');
    expect(appliedToday.sellUnitRateMinorUnits).toBe(10500);
    expect(appliedToday.defaultRateUpdated).toBe(true);
    expect(appliedToday.servicePatch.default_rate).toBe(10500);

    const catalogAfterToday = await tenantDb(db, tenant)
      .table('service_catalog')
      .where({ service_id: productId })
      .first('default_rate');
    expect(Number(catalogAfterToday.default_rate)).toBe(10500);
  });

  it('publishes contract-item rules through scheduleRecurringUnitRevisionInTransaction preserving quantity, fixed-rate immunity, shared-template isolation, and zero-duplicate replay', async () => {
    const tenant = await createTenant(db, 'S7 Contract Item Tenant');
    const { vendorId, productId } = await seedTenantBase(db, tenant, 'ci-pub');

    // Client A: dedicated contract line with standing quantity 15 seats.
    const clientA = await seedClientContractForProduct(db, tenant, {
      clientName: 'Client A Override',
      productId,
      quantity: 15,
      customRateCents: null,
      materializePeriods: [
        { start: '2026-06-01', end: '2026-07-01', lifecycleState: 'generated' },
        { start: '2026-07-01', end: '2026-08-01', lifecycleState: 'generated' },
        { start: '2026-08-01', end: '2026-09-01', lifecycleState: 'generated' },
      ],
    });
    // Client B: separate contract line (must remain untouched by Client A's contract override).
    const clientB = await seedClientContractForProduct(db, tenant, {
      clientName: 'Client B Fixed',
      productId,
      quantity: 22,
      customRateCents: 9500,
      materializePeriods: [
        { start: '2026-06-01', end: '2026-07-01', lifecycleState: 'generated' },
        { start: '2026-07-01', end: '2026-08-01', lifecycleState: 'generated' },
      ],
    });

    const offer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'ci-offer',
      offerName: 'CI Wholesale Offer',
      vendorId,
      serviceId: productId,
      mappingStatus: 'mapped',
      costAuthorityPolicy: 'provider_api',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-01T00:00:00.000Z',
      sourceEvidenceRef: 'ci:cost:80',
      contentFingerprint: 'fp:ci:80',
    });

    const { policy: markupPolicy } = await createPricingPolicy(db, tenant, {
      policyKey: 'ci-markup-20',
      policyName: 'Contract 20% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      pricingOverrideMode: 'policy',
      policyId: markupPolicy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Preview & apply Client A ($80 * 1.20 = $96.00 = 9600 cents at 2026-07-01, preserving quantity 15).
    const previewA = await previewContractItemPricingPublication(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      asOf: '2026-06-15T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
    });
    expect(previewA.status).toBe('ready');
    expect(previewA.sellUnitRateMinorUnits).toBe(9600);
    expect(previewA.standingQuantity).toBe(15);
    expect(previewA.resolvedEffectiveDate).toBe('2026-07-01');

    const beforeContractPublication = await readCatalogRateRevision(db, tenant);
    const applyA = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      asOf: '2026-06-15T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true, actorUserId: 'billing-op' },
      expectedPreviewToken: previewA.previewToken,
    });
    expect(applyA.status).toBe('applied');
    expect(await readCatalogRateRevision(db, tenant)).toBe(beforeContractPublication);
    expect(applyA.alreadyApplied).toBe(false);
    expect(applyA.preservedQuantity).toBe(15);
    expect(Number(applyA.revision?.quantity)).toBe(15);
    expect(Number(applyA.revision?.unit_rate_cents)).toBe(9600);
    expect(applyA.revision?.price_policy).toBe('override');

    // Catalogue prices and Client B revisions must remain completely unaffected.
    const catalogPrices = await tenantDb(db, tenant)
      .table('service_prices')
      .where({ service_id: productId });
    expect(catalogPrices).toHaveLength(1);
    expect(Number(catalogPrices[0].rate)).toBe(9500);
    const clientBRevs = await tenantDb(db, tenant)
      .table('contract_line_unit_pricing_revisions')
      .where({ contract_line_id: clientB.contractLineId });
    expect(clientBRevs).toHaveLength(0);

    // Replay exact same apply -> zero duplicate revisions, zero spurious revision history!
    const replayA = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      asOf: '2026-06-15T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01', '2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true, actorUserId: 'billing-op' },
      expectedPreviewToken: previewA.previewToken,
    });
    expect(replayA.status).toBe('applied');
    expect(replayA.alreadyApplied).toBe(true);
    expect(replayA.reusedExisting).toBe(true);
    expect(replayA.publication?.publication_id).toBe(applyA.publication?.publication_id);

    const revCountA = await tenantDb(db, tenant)
      .table('contract_line_unit_pricing_revisions')
      .where({ contract_line_id: clientA.contractLineId });
    expect(revCountA).toHaveLength(1);
    const histCountA = await tenantDb(db, tenant)
      .table('contract_line_unit_pricing_revision_history')
      .where({ contract_line_id: clientA.contractLineId });
    expect(histCountA).toHaveLength(0);

    // Fixed-rate agreement on Client B ($95.00): already matches standing $95.00,
    // stays fixed across wholesale cost increases ($80 -> $84) with zero spurious writes.
    await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: clientB.clientContractId,
      contractLineId: clientB.contractLineId,
      serviceId: productId,
      configId: clientB.configId,
      pricingOverrideMode: 'fixed_rate',
      fixedUnitPrice: '95.00',
      fixedCurrencyCode: 'USD',
      fixedUnitOfMeasure: 'seat_month',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '84.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-06-20T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-20T00:00:00.000Z',
      sourceEvidenceRef: 'ci:cost:84',
      contentFingerprint: 'fp:ci:84',
    });

    const fixedPreview = await previewContractItemPricingPublication(db, tenant, {
      clientContractId: clientB.clientContractId,
      contractLineId: clientB.contractLineId,
      serviceId: productId,
      configId: clientB.configId,
      asOf: '2026-06-25T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
    });
    expect(fixedPreview.status).toBe('noop_fixed');
    expect(fixedPreview.previewToken).toMatch(/^sha256:/);

    // Stale expectedPreviewToken on noop_fixed must block with concurrent_policy_edit.
    const fixedStaleBlocked = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientB.clientContractId,
      contractLineId: clientB.contractLineId,
      serviceId: productId,
      configId: clientB.configId,
      asOf: '2026-06-25T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
      expectedPreviewToken: 'sha256:stale-noop-fixed-token',
    });
    expect(fixedStaleBlocked.status).toBe('blocked');
    expect(fixedStaleBlocked.issues[0].issue_code).toBe('concurrent_policy_edit');

    const fixedApply = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientB.clientContractId,
      contractLineId: clientB.contractLineId,
      serviceId: productId,
      configId: clientB.configId,
      asOf: '2026-06-25T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
      expectedPreviewToken: fixedPreview.previewToken,
    });
    expect(fixedApply.status).toBe('noop_fixed');
    expect(fixedApply.alreadyApplied).toBe(false);
    expect(fixedApply.revision).toBeNull();
    expect(
      await tenantDb(db, tenant)
        .table('contract_line_unit_pricing_revisions')
        .where({ contract_line_id: clientB.contractLineId })
    ).toHaveLength(0);

    // Replaying noop_fixed with original token reuses existing publication; stale token still blocks.
    const fixedReplay = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientB.clientContractId,
      contractLineId: clientB.contractLineId,
      serviceId: productId,
      configId: clientB.configId,
      asOf: '2026-06-25T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
      expectedPreviewToken: fixedPreview.previewToken,
    });
    expect(fixedReplay.status).toBe('noop_fixed');
    expect(fixedReplay.alreadyApplied).toBe(true);
    expect(fixedReplay.reusedExisting).toBe(true);
    expect(fixedReplay.publication?.publication_id).toBe(fixedApply.publication?.publication_id);

    const fixedReplayStale = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientB.clientContractId,
      contractLineId: clientB.contractLineId,
      serviceId: productId,
      configId: clientB.configId,
      asOf: '2026-06-25T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
      expectedPreviewToken: 'sha256:stale-after-noop-apply',
    });
    expect(fixedReplayStale.status).toBe('blocked');
    expect(fixedReplayStale.issues[0].issue_code).toBe('concurrent_policy_edit');

    // Shared-template client-assignment isolation guard: add a second active client_contract
    // to Client A's contract_id and verify contract-item apply blocks with `shared_template_conflict`.
    const clientCId = await createClient(db, tenant, 'Client C Shared');
    await tenantDb(db, tenant).table('client_contracts').insert({
      tenant,
      client_contract_id: randomUUID(),
      client_id: clientCId,
      contract_id: clientA.contractId,
      start_date: '2026-01-01',
      end_date: '2027-12-31',
      is_active: true,
      status: 'pending',
    });
    const sharedBlocked = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      asOf: '2026-07-15T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(sharedBlocked.status).toBe('blocked');
    expect(sharedBlocked.issues[0].issue_code).toBe('shared_template_conflict');
  });

  it('blocks and records durable review issues for competing price book, pending manual revision, concurrent policy edit, and billed period protection', async () => {
    const tenant = await createTenant(db, 'S7 Conflict Review Tenant');
    const { vendorId, productId } = await seedTenantBase(db, tenant, 'conflicts');
    const clientA = await seedClientContractForProduct(db, tenant, {
      clientName: 'Client Conflicts',
      productId,
      quantity: 12,
      materializePeriods: [
        { start: '2026-06-01', end: '2026-07-01', lifecycleState: 'billed' },
        { start: '2026-07-01', end: '2026-08-01', lifecycleState: 'generated' },
        { start: '2026-08-01', end: '2026-09-01', lifecycleState: 'generated' },
      ],
    });

    const offer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'conflict-offer',
      offerName: 'Conflict Offer',
      vendorId,
      serviceId: productId,
      mappingStatus: 'mapped',
      costAuthorityPolicy: 'provider_api',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-05-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-05-01T00:00:00.000Z',
      sourceEvidenceRef: 'conflict:cost:80',
      contentFingerprint: 'fp:conflict:80',
    });

    const { policy: prodPolicy } = await createPricingPolicy(db, tenant, {
      policyKey: 'conflict-prod-policy',
      policyName: 'Conflict Product Policy',
      initialVersion: {
        pricingMode: 'target_margin',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignProductPricingPolicy(db, tenant, {
      serviceId: productId,
      policyId: prodPolicy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // 1. Competing price-book import at 2026-08-01 ($98.00 vs policy $100.00).
    const bookId = await db.transaction(async (trx) => {
      const book = await createDraftPriceBook(
        trx,
        tenant,
        { name: 'Q3 2026 Vendor Import', effectiveDate: '2026-08-01' },
        '2026-06-15'
      );
      await writeServiceCatalogPricing(trx, tenant, productId, {
        appendAt: {
          effectiveDate: '2026-08-01',
          priceBookId: book.price_book_id,
          prices: [{ currency_code: 'USD', rate: 9800 }],
        },
        today: '2026-06-15',
      });
      await markPriceBookApplied(trx, tenant, book.price_book_id, null, '2026-06-15');
      return book.price_book_id;
    });

    const competing1 = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(competing1.status).toBe('blocked');
    expect(competing1.issues).toHaveLength(1);
    expect(competing1.issues[0].issue_code).toBe('competing_price_book');
    expect(competing1.issues[0].conflicting_entity_type).toBe('catalog_price_book');
    expect(competing1.issues[0].conflicting_entity_id).toBe(bookId);
    expect(competing1.issues[0].occurrence_count).toBe(1);

    // Replay same conflict -> increments occurrence_count on SAME open issue (zero duplicate open issues).
    const competing2 = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(competing2.status).toBe('blocked');
    expect(competing2.issues[0].issue_id).toBe(competing1.issues[0].issue_id);
    expect(competing2.issues[0].occurrence_count).toBe(2);

    // Price book row remains completely untouched ($98.00).
    const bookPrice = await tenantDb(db, tenant)
      .table('service_prices')
      .where({ service_id: productId, effective_date: '2026-08-01' })
      .first();
    expect(Number(bookPrice.rate)).toBe(9800);
    expect(bookPrice.price_book_id).toBe(bookId);

    // 2. Concurrent policy edit between preview and apply on 2026-07-01.
    const cleanPreview = await previewCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
    });
    expect(cleanPreview.status).toBe('ready');

    // Another operator appends policy v2 (25% target margin) before apply!
    const v2 = await createPricingPolicyVersion(db, tenant, {
      policyId: prodPolicy.policy_id,
      pricingMode: 'target_margin',
      rateDecimal: '0.25',
      currencyCode: 'USD',
      unitOfMeasure: 'seat_month',
      effectiveStart: '2026-06-10T00:00:00.000Z',
    });

    const staleApply = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
      expectedPreviewToken: cleanPreview.previewToken,
    });
    expect(staleApply.status).toBe('blocked');
    expect(staleApply.issues[0].issue_code).toBe('concurrent_policy_edit');
    expect(staleApply.issues[0].conflicting_entity_id).toBe(v2.policy_version_id);
    // Zero catalog price written at 2026-07-01.
    expect(
      await tenantDb(db, tenant)
        .table('service_prices')
        .where({ service_id: productId, effective_date: '2026-07-01' })
        .first()
    ).toBeUndefined();

    // 3. Pending manual contract revision at 2026-08-01.
    const { policy: contractPolicy } = await createPricingPolicy(db, tenant, {
      policyKey: 'conflict-contract-policy',
      policyName: 'Conflict Contract Policy',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      pricingOverrideMode: 'policy',
      policyId: contractPolicy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const manualRev = await db.transaction(async (trx) => {
      const res = await scheduleRecurringUnitRevisionInTransaction({
        trx,
        tenant,
        userId: 'manual-operator',
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        kind: 'product',
        quantity: 12,
        pricePolicy: 'override',
        unitRateCents: 9900,
        effectivePeriodStart: '2026-08-01',
        expectedVersion: null,
      });
      if (!res.ok) throw new Error(res.error);
      return res.revision;
    });

    const manualConflict = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      asOf: '2026-07-15T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-08-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(manualConflict.status).toBe('blocked');
    expect(manualConflict.issues[0].issue_code).toBe('pending_manual_revision');
    expect(manualConflict.issues[0].conflicting_entity_id).toBe(manualRev.revision_id);

    // Manual revision must remain untouched at version 1 / rate 9900 with zero history entries.
    const liveManual = await tenantDb(db, tenant)
      .table('contract_line_unit_pricing_revisions')
      .where({ revision_id: manualRev.revision_id })
      .first();
    expect(Number(liveManual.version)).toBe(1);
    expect(Number(liveManual.unit_rate_cents)).toBe(9900);
    expect(
      await tenantDb(db, tenant)
        .table('contract_line_unit_pricing_revision_history')
        .where({ revision_id: manualRev.revision_id })
    ).toHaveLength(0);

    // 4. Billed period protection (2026-06-01 is billed).
    const billedBlocked = await applyContractItemPricingPublication(db, tenant, {
      clientContractId: clientA.clientContractId,
      contractLineId: clientA.contractLineId,
      serviceId: productId,
      configId: clientA.configId,
      asOf: '2026-06-01T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-06-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(billedBlocked.status).toBe('blocked');
    expect(billedBlocked.issues[0].issue_code).toBe('billed_period_protected');
  });

  it('publishes at the boundary of a period released by a deleted draft and resolves its earlier billed-period issue', async () => {
    const tenant = await createTenant(db, 'S7 Released Period Tenant');
    const { vendorId, productId } = await seedTenantBase(db, tenant, 'released');
    const client = await seedClientContractForProduct(db, tenant, {
      clientName: 'Client Released',
      productId,
      quantity: 12,
      materializePeriods: [
        { start: '2026-06-01', end: '2026-07-01', lifecycleState: 'billed' },
        { start: '2026-07-01', end: '2026-08-01', lifecycleState: 'generated' },
      ],
    });
    const offer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'released-offer',
      offerName: 'Released Offer',
      vendorId,
      serviceId: productId,
      mappingStatus: 'mapped',
      costAuthorityPolicy: 'provider_api',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-05-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-05-01T00:00:00.000Z',
      sourceEvidenceRef: 'released:cost:80',
      contentFingerprint: 'fp:released:80',
    });
    const { policy } = await createPricingPolicy(db, tenant, {
      policyKey: 'released-policy',
      policyName: 'Released Policy',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: client.clientContractId,
      contractLineId: client.contractLineId,
      serviceId: productId,
      configId: client.configId,
      pricingOverrideMode: 'policy',
      policyId: policy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const publishJune = () => applyContractItemPricingPublication(db, tenant, {
      clientContractId: client.clientContractId,
      contractLineId: client.contractLineId,
      serviceId: productId,
      configId: client.configId,
      asOf: '2026-06-01T00:00:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-06-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });

    const blocked = await publishJune();
    expect(blocked.status).toBe('blocked');
    expect(blocked.issues[0]).toMatchObject({ issue_code: 'billed_period_protected', status: 'open' });
    // An open issue for another date must survive the June publication.
    const { issue: otherDateIssue } = await recordPricingReviewIssue(db, tenant, {
      issueCode: 'billed_period_protected',
      scopeKind: 'contract_item',
      serviceId: productId,
      clientContractId: client.clientContractId,
      contractLineId: client.contractLineId,
      configId: client.configId,
      assignmentId: null,
      policyId: null,
      policyVersionId: null,
      decisionId: null,
      supplierOfferId: null,
      costEntryId: null,
      effectiveDate: '2026-05-01',
      currencyCode: 'USD',
      conflictingEntityType: null,
      conflictingEntityId: null,
      summary: 'May is billed.',
      remediationGuidance: 'Choose a later boundary.',
      details: {},
    });

    // What deleting the draft invoice writes to the period.
    await tenantDb(db, tenant)
      .table('recurring_service_periods')
      .where({ obligation_id: client.contractLineId, service_period_start: '2026-06-01' })
      .update({ lifecycle_state: 'locked' });
    // Two more seats from 16 June, recorded at the price before publication.
    const midPeriod = await db.transaction(async (trx) => {
      const scope = { trx, tenant, contractLineId: client.contractLineId, serviceId: productId, configId: client.configId, kind: 'product' as const };
      const current = await resolveEffectiveRecurringUnitPricingInTransaction({ ...scope, boundary: '2026-06-01' });
      return scheduleRecurringUnitRevisionInTransaction({
        ...scope, userId: null, quantity: 14, pricePolicy: current.pricePolicy,
        unitRateCents: current.pricePolicy === 'override' ? current.unitRateCents : null,
        effectivePeriodStart: '2026-07-01', allowMidPeriod: true, midPeriodEffectiveDate: '2026-06-16', expectedVersion: null,
      });
    });
    expect(midPeriod).toMatchObject({ ok: true });
    const trueUp = () => tenantDb(db, tenant).table('contract_recurring_unit_adjustments')
      .where({ contract_line_id: client.contractLineId }).first();
    expect(Number((await trueUp()).unit_rate_cents)).not.toBe(9600);

    const published = await publishJune();
    expect(published.status).toBe('applied');
    // 2 seats x 9600 x 15/30 days: the true-up follows the published price.
    const repriced = await trueUp();
    expect([Number(repriced.unit_rate_cents), Number(repriced.amount_cents)]).toEqual([9600, 9600]);
    expect(published.issues).toEqual([]);
    expect(published.sellUnitRateMinorUnits).toBe(9600);

    const [resolved] = await listPricingReviewIssues(db, tenant, {
      issueCode: 'billed_period_protected',
      contractLineId: client.contractLineId,
      status: 'resolved',
    });
    expect(resolved.issue_id).toBe(blocked.issues[0].issue_id);
    expect(resolved.resolved_at).not.toBeNull();
    const stillOpen = await listPricingReviewIssues(db, tenant, {
      contractLineId: client.contractLineId,
      status: 'open',
    });
    expect(stillOpen.map((issue) => issue.issue_id)).toEqual([otherDateIssue.issue_id]);
  });

  it('produces actionable durable review issues for missing cost, currency mismatch, unit mismatch, 100% margin, and ambiguous authority with zero billing writes', async () => {
    const tenant = await createTenant(db, 'S7 Failure Diagnostics Tenant');
    const { vendorId, productId } = await seedTenantBase(db, tenant, 'diag');

    const { policy } = await createPricingPolicy(db, tenant, {
      policyKey: 'diag-margin-20',
      policyName: 'Diag 20% Margin',
      initialVersion: {
        pricingMode: 'target_margin',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignProductPricingPolicy(db, tenant, {
      serviceId: productId,
      policyId: policy.policy_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // 1. Missing cost (no mapped offers / no cost observations).
    const missingCostRes = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(missingCostRes.status).toBe('blocked');
    expect(missingCostRes.issues[0].issue_code).toBe('missing_cost');

    // 2. 100% target margin (`invalid_margin`).
    const margin100Res = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      candidatePolicyOverride: {
        pricingMode: 'target_margin',
        rateDecimal: '1.00',
        currencyCode: 'USD',
      },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(margin100Res.status).toBe('blocked');
    expect(margin100Res.issues[0].issue_code).toBe('invalid_margin');

    // 3. Currency mismatch (cost in EUR, policy requires USD — never infer FX).
    const offer1 = await upsertSupplierOffer(db, tenant, {
      offerKey: 'diag-offer-1',
      offerName: 'Diag Offer 1',
      vendorId,
      serviceId: productId,
      mappingStatus: 'mapped',
      costAuthorityPolicy: null,
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer1.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '75.000000',
      currencyCode: 'EUR',
      unit: 'seat_month',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-01T00:00:00.000Z',
      sourceEvidenceRef: 'diag:eur',
      contentFingerprint: 'fp:diag:eur',
    });

    const currencyMismatchRes = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(currencyMismatchRes.status).toBe('blocked');
    expect(currencyMismatchRes.issues[0].issue_code).toBe('currency_mismatch');

    // 4. Unit mismatch (cost in USD but unit is `device_month` instead of `seat_month`).
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer1.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'device_month',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-01T00:00:00.000Z',
      sourceEvidenceRef: 'diag:unit',
      contentFingerprint: 'fp:diag:unit',
    });

    const unitMismatchRes = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(unitMismatchRes.status).toBe('blocked');
    expect(unitMismatchRes.issues[0].issue_code).toBe('unit_mismatch');

    // 5. Ambiguous cost authority: competing `provider_api` and `csv_import` USD `seat_month` costs without authority policy.
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer1.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-01T00:00:00.000Z',
      sourceEvidenceRef: 'diag:api',
      contentFingerprint: 'fp:diag:api',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer1.supplier_offer_id,
      sourceKind: 'csv_import',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '82.000000',
      currencyCode: 'USD',
      unit: 'seat_month',
      effectiveStart: '2026-06-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-06-02T00:00:00.000Z',
      sourceEvidenceRef: 'diag:csv',
      contentFingerprint: 'fp:diag:csv',
    });

    const ambiguousSourceRes = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(ambiguousSourceRes.status).toBe('blocked');
    expect(ambiguousSourceRes.issues[0].issue_code).toBe('ambiguous_authority');

    // 6. Ambiguous cost basis: two mapped offers on the same product without explicit supplierOfferId.
    await upsertSupplierOffer(db, tenant, {
      offerKey: 'diag-offer-2',
      offerName: 'Diag Offer 2',
      vendorId,
      serviceId: productId,
      mappingStatus: 'mapped',
      costAuthorityPolicy: 'provider_api',
    });
    const ambiguousOfferRes = await applyCatalogPricingPublication(db, tenant, {
      serviceId: productId,
      asOf: '2026-06-15T00:00:00.000Z',
      today: '2026-06-15',
      schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      authorization: { mode: 'manual_authorized', authorized: true },
    });
    expect(ambiguousOfferRes.status).toBe('blocked');
    expect(ambiguousOfferRes.issues[0].issue_code).toBe('ambiguous_authority');

    // Zero catalog price writes occurred across all six failure scenarios!
    const allPrices = await tenantDb(db, tenant)
      .table('service_prices')
      .where({ service_id: productId });
    expect(allPrices).toHaveLength(1); // only opening 2026-01-01 row

    const openIssues = await listPricingReviewIssues(db, tenant, {
      serviceId: productId,
      status: 'open',
    });
    const openCodes = new Set(openIssues.map((i) => i.issue_code));
    expect(openCodes.has('missing_cost')).toBe(true);
    expect(openCodes.has('invalid_margin')).toBe(true);
    expect(openCodes.has('currency_mismatch')).toBe(true);
    expect(openCodes.has('unit_mismatch')).toBe(true);
    expect(openCodes.has('ambiguous_authority')).toBe(true);

    // Resolve one issue and verify resolution provenance is persisted.
    const resolved = await resolvePricingReviewIssue(db, tenant, missingCostRes.issues[0].issue_id, {
      status: 'resolved',
      resolvedBy: 'billing-admin',
      resolutionNote: 'Mapped distributor offer and imported baseline wholesale cost.',
    });
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolved_by).toBe('billing-admin');
    expect(resolved.resolved_at).not.toBeNull();
  });

  it('serializes catalog apply with concurrent S6 policy/assignment mutations so provenance never mixes and stale previews surface concurrent_policy_edit', async () => {
    const tenant = await createTenant(db, 'S7 Catalog Concurrency Tenant');
    const { vendorId, productId } = await seedTenantBase(db, tenant, 'cat-conc');
    const peerDb = await createAdminKnex(databaseName);

    try {
      const offer = await upsertSupplierOffer(db, tenant, {
        offerKey: 'cat-conc-offer',
        offerName: 'Catalog Concurrency Offer',
        vendorId,
        serviceId: productId,
        mappingStatus: 'mapped',
        costAuthorityPolicy: 'provider_api',
      });
      await recordSupplierOfferCost(db, tenant, {
        supplierOfferId: offer.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '80.000000',
        currencyCode: 'USD',
        unit: 'seat_month',
        effectiveStart: '2026-06-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-06-01T00:00:00.000Z',
        sourceEvidenceRef: 'cat:conc:80',
        contentFingerprint: 'fp:cat:conc:80',
      });

      const { policy, initialVersion: v1 } = await createPricingPolicy(db, tenant, {
        policyKey: 'cat-conc-policy',
        policyName: 'Catalog Concurrency 20% Margin',
        initialVersion: {
          pricingMode: 'target_margin',
          rateDecimal: '0.20',
          currencyCode: 'USD',
          unitOfMeasure: 'seat_month',
          effectiveStart: '2026-01-01T00:00:00.000Z',
        },
      });
      const assignment1 = await assignProductPricingPolicy(db, tenant, {
        serviceId: productId,
        policyId: policy.policy_id,
        supplierOfferId: offer.supplier_offer_id,
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });

      // 1. Concurrent policy version edit starts FIRST (holding FOR UPDATE on the policy row),
      //    apply starts with v1 preview token, blocks on policy FOR SHARE until v2 commits,
      //    then sees v2 coherently and reports concurrent_policy_edit with zero billing writes.
      const preview1 = await previewCatalogPricingPublication(db, tenant, {
        serviceId: productId,
        asOf: '2026-06-15T00:00:00.000Z',
        today: '2026-06-15',
        schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      });
      expect(preview1.status).toBe('ready');
      expect(preview1.sellUnitRateMinorUnits).toBe(10000);

      let markV2Locked!: () => void;
      const v2Locked = new Promise<void>((resolve) => {
        markV2Locked = resolve;
      });
      let releaseV2Commit!: () => void;
      const allowV2Commit = new Promise<void>((resolve) => {
        releaseV2Commit = resolve;
      });

      const v2Promise = peerDb.transaction(async (editTrx) => {
        const createdV2 = await createPricingPolicyVersion(editTrx, tenant, {
          policyId: policy.policy_id,
          pricingMode: 'target_margin',
          rateDecimal: '0.25',
          currencyCode: 'USD',
          unitOfMeasure: 'seat_month',
          effectiveStart: '2026-06-10T00:00:00.000Z',
        });
        markV2Locked();
        await allowV2Commit;
        return createdV2;
      });
      await v2Locked;

      let applySettled = false;
      const applyRacedPromise = applyCatalogPricingPublication(db, tenant, {
        serviceId: productId,
        asOf: '2026-06-15T00:00:00.000Z',
        today: '2026-06-15',
        schedule: { servicePeriodBoundaries: ['2026-07-01'] },
        authorization: { mode: 'manual_authorized', authorized: true },
        expectedPreviewToken: preview1.previewToken,
        expectedPolicyVersionId: v1!.policy_version_id,
      }).finally(() => {
        applySettled = true;
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(applySettled).toBe(false);

      releaseV2Commit();
      const [v2, applyRaced] = await Promise.all([v2Promise, applyRacedPromise]);

      expect(applyRaced.status).toBe('blocked');
      expect(applyRaced.issues[0].issue_code).toBe('concurrent_policy_edit');
      expect(applyRaced.issues[0].conflicting_entity_id).toBe(v2.policy_version_id);
      expect(applyRaced.decision?.policy_version_id).toBe(v2.policy_version_id);
      expect(Number(applyRaced.decision?.sell_unit_rate_minor_units)).toBe(10667);
      expect(applyRaced.publication).toBeNull();
      expect(
        await tenantDb(db, tenant)
          .table('service_prices')
          .where({ service_id: productId, effective_date: '2026-07-01' })
          .first()
      ).toBeUndefined();

      // 2. Apply holds FOR SHARE on the governing policy while a concurrent v3 edit tries to
      //    commit mid-apply: v3 MUST block until apply commits, and decision/publication/price
      //    rows must all share one coherent v2 provenance (never mixing v2 rate with v3 decision).
      const preview2 = await previewCatalogPricingPublication(db, tenant, {
        serviceId: productId,
        asOf: '2026-06-15T00:00:00.000Z',
        today: '2026-06-15',
        schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      });
      expect(preview2.status).toBe('ready');
      expect(preview2.sellUnitRateMinorUnits).toBe(10667);

      let markApplyDoneBeforeCommit!: () => void;
      const applyDoneBeforeCommit = new Promise<void>((resolve) => {
        markApplyDoneBeforeCommit = resolve;
      });
      let releaseApplyCommit!: () => void;
      const allowApplyCommit = new Promise<void>((resolve) => {
        releaseApplyCommit = resolve;
      });

      const heldApplyPromise = db.transaction(async (applyTrx) => {
        const res = await applyCatalogPricingPublication(applyTrx, tenant, {
          serviceId: productId,
          asOf: '2026-06-15T00:00:00.000Z',
          today: '2026-06-15',
          schedule: { servicePeriodBoundaries: ['2026-07-01'] },
          authorization: { mode: 'manual_authorized', authorized: true },
          expectedPreviewToken: preview2.previewToken,
          expectedPolicyVersionId: v2.policy_version_id,
        });
        markApplyDoneBeforeCommit();
        await allowApplyCommit;
        return res;
      });
      await applyDoneBeforeCommit;

      let v3Settled = false;
      const v3Promise = createPricingPolicyVersion(peerDb, tenant, {
        policyId: policy.policy_id,
        pricingMode: 'target_margin',
        rateDecimal: '0.30',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-06-12T00:00:00.000Z',
      }).finally(() => {
        v3Settled = true;
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(v3Settled).toBe(false);

      releaseApplyCommit();
      const [appliedV2, v3] = await Promise.all([heldApplyPromise, v3Promise]);

      expect(appliedV2.status).toBe('applied');
      expect(v3.version_number).toBe(3);
      expect(appliedV2.decision?.policy_version_id).toBe(v2.policy_version_id);
      expect(appliedV2.decision?.policy_version_number).toBe(2);
      expect(Number(appliedV2.decision?.sell_unit_rate_minor_units)).toBe(10667);
      expect(appliedV2.publication?.decision_id).toBe(appliedV2.decision?.decision_id);
      expect(appliedV2.publication?.decision_fingerprint).toBe(
        appliedV2.decision?.decision_fingerprint
      );
      expect(appliedV2.publication?.policy_version_id).toBe(v2.policy_version_id);
      expect(appliedV2.publication?.policy_version_number).toBe(2);
      expect(Number(appliedV2.publication?.sell_unit_rate_minor_units)).toBe(10667);
      const writtenPrice = await tenantDb(db, tenant)
        .table('service_prices')
        .where({ service_id: productId, effective_date: '2026-07-01' })
        .first();
      expect(Number(writtenPrice.rate)).toBe(10667);

      // 3. Concurrent archivePolicy after preview must block with concurrent_policy_edit
      //    when optimistic concurrency guards are passed.
      const preview3 = await previewCatalogPricingPublication(db, tenant, {
        serviceId: productId,
        asOf: '2026-06-15T00:00:00.000Z',
        today: '2026-06-15',
        schedule: { servicePeriodBoundaries: ['2026-08-01'] },
      });
      expect(preview3.status).toBe('ready');

      await archivePricingPolicy(db, tenant, policy.policy_id);
      const archivedApply = await applyCatalogPricingPublication(db, tenant, {
        serviceId: productId,
        asOf: '2026-06-15T00:00:00.000Z',
        today: '2026-06-15',
        schedule: { servicePeriodBoundaries: ['2026-08-01'] },
        authorization: { mode: 'manual_authorized', authorized: true },
        expectedPreviewToken: preview3.previewToken,
        expectedPolicyVersionId: v3.policy_version_id,
      });
      expect(archivedApply.status).toBe('blocked');
      expect(archivedApply.issues[0].issue_code).toBe('concurrent_policy_edit');

      // 4. Concurrent deactivatePricingPolicyAssignment after preview must block with
      //    concurrent_policy_edit rather than silently returning noop_no_policy.
      await deactivatePricingPolicyAssignment(db, tenant, assignment1.assignment_id);
      const deactivatedApply = await applyCatalogPricingPublication(db, tenant, {
        serviceId: productId,
        asOf: '2026-06-15T00:00:00.000Z',
        today: '2026-06-15',
        schedule: { servicePeriodBoundaries: ['2026-08-01'] },
        authorization: { mode: 'manual_authorized', authorized: true },
        expectedPreviewToken: preview3.previewToken,
        expectedAssignmentId: assignment1.assignment_id,
      });
      expect(deactivatedApply.status).toBe('blocked');
      expect(deactivatedApply.issues[0].issue_code).toBe('concurrent_policy_edit');
    } finally {
      await peerDb.destroy();
    }
  });

  it('serializes contract-item apply with concurrent S6 policy/assignment mutations so provenance never mixes and stale previews surface concurrent_policy_edit', async () => {
    const tenant = await createTenant(db, 'S7 Contract Concurrency Tenant');
    const { vendorId, productId } = await seedTenantBase(db, tenant, 'ci-conc');
    const clientA = await seedClientContractForProduct(db, tenant, {
      clientName: 'Client Concurrency A',
      productId,
      quantity: 14,
      materializePeriods: [
        { start: '2026-06-01', end: '2026-07-01', lifecycleState: 'generated' },
        { start: '2026-07-01', end: '2026-08-01', lifecycleState: 'generated' },
        { start: '2026-08-01', end: '2026-09-01', lifecycleState: 'generated' },
      ],
    });
    const peerDb = await createAdminKnex(databaseName);

    try {
      const offer = await upsertSupplierOffer(db, tenant, {
        offerKey: 'ci-conc-offer',
        offerName: 'Contract Concurrency Offer',
        vendorId,
        serviceId: productId,
        mappingStatus: 'mapped',
        costAuthorityPolicy: 'provider_api',
      });
      await recordSupplierOfferCost(db, tenant, {
        supplierOfferId: offer.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '80.000000',
        currencyCode: 'USD',
        unit: 'seat_month',
        effectiveStart: '2026-06-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-06-01T00:00:00.000Z',
        sourceEvidenceRef: 'ci:conc:80',
        contentFingerprint: 'fp:ci:conc:80',
      });

      // Product-level baseline policy (inherited if contract-item override is deactivated).
      const { policy: prodPolicy } = await createPricingPolicy(db, tenant, {
        policyKey: 'ci-conc-prod',
        policyName: 'Baseline Product Policy',
        initialVersion: {
          pricingMode: 'markup',
          rateDecimal: '0.15',
          currencyCode: 'USD',
          unitOfMeasure: 'seat_month',
          effectiveStart: '2026-01-01T00:00:00.000Z',
        },
      });
      await assignProductPricingPolicy(db, tenant, {
        serviceId: productId,
        policyId: prodPolicy.policy_id,
        supplierOfferId: offer.supplier_offer_id,
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });

      const { policy: ciPolicy, initialVersion: ciV1 } = await createPricingPolicy(db, tenant, {
        policyKey: 'ci-conc-override',
        policyName: 'Contract Override 20% Markup',
        initialVersion: {
          pricingMode: 'markup',
          rateDecimal: '0.20',
          currencyCode: 'USD',
          unitOfMeasure: 'seat_month',
          effectiveStart: '2026-01-01T00:00:00.000Z',
        },
      });
      const ciAssignment1 = await assignContractItemPricingPolicy(db, tenant, {
        clientContractId: clientA.clientContractId,
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        pricingOverrideMode: 'policy',
        policyId: ciPolicy.policy_id,
        supplierOfferId: offer.supplier_offer_id,
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });

      // 1. Concurrent policy version edit holds FOR UPDATE on ciPolicy while contract-item
      //    apply runs with v1's preview token -> apply blocks until v2 commits, then surfaces
      //    concurrent_policy_edit with coherent v2 decision and zero revision writes.
      const preview1 = await previewContractItemPricingPublication(db, tenant, {
        clientContractId: clientA.clientContractId,
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        asOf: '2026-06-15T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      });
      expect(preview1.status).toBe('ready');
      expect(preview1.sellUnitRateMinorUnits).toBe(9600);

      let markV2Locked!: () => void;
      const v2Locked = new Promise<void>((resolve) => {
        markV2Locked = resolve;
      });
      let releaseV2Commit!: () => void;
      const allowV2Commit = new Promise<void>((resolve) => {
        releaseV2Commit = resolve;
      });

      const v2Promise = peerDb.transaction(async (editTrx) => {
        const createdV2 = await createPricingPolicyVersion(editTrx, tenant, {
          policyId: ciPolicy.policy_id,
          pricingMode: 'markup',
          rateDecimal: '0.30',
          currencyCode: 'USD',
          unitOfMeasure: 'seat_month',
          effectiveStart: '2026-06-10T00:00:00.000Z',
        });
        markV2Locked();
        await allowV2Commit;
        return createdV2;
      });
      await v2Locked;

      let applySettled = false;
      const applyRacedPromise = applyContractItemPricingPublication(db, tenant, {
        clientContractId: clientA.clientContractId,
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        asOf: '2026-06-15T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2026-07-01'] },
        authorization: { mode: 'manual_authorized', authorized: true },
        expectedPreviewToken: preview1.previewToken,
        expectedPolicyVersionId: ciV1!.policy_version_id,
      }).finally(() => {
        applySettled = true;
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(applySettled).toBe(false);

      releaseV2Commit();
      const [ciV2, applyRaced] = await Promise.all([v2Promise, applyRacedPromise]);

      expect(applyRaced.status).toBe('blocked');
      expect(applyRaced.issues[0].issue_code).toBe('concurrent_policy_edit');
      expect(applyRaced.issues[0].conflicting_entity_id).toBe(ciV2.policy_version_id);
      expect(applyRaced.decision?.policy_version_id).toBe(ciV2.policy_version_id);
      expect(Number(applyRaced.decision?.sell_unit_rate_minor_units)).toBe(10400);
      expect(applyRaced.revision).toBeNull();
      expect(
        await tenantDb(db, tenant)
          .table('contract_line_unit_pricing_revisions')
          .where({ contract_line_id: clientA.contractLineId })
      ).toHaveLength(0);

      // 2. Contract-item apply holds assignment scope lock + policy FOR SHARE while a
      //    concurrent assignContractItemPricingPolicy tries to replace the assignment:
      //    the assignment write MUST block until apply commits, and decision/publication/revision
      //    carry one coherent v2 provenance ($104.00, 14 seats).
      const preview2 = await previewContractItemPricingPublication(db, tenant, {
        clientContractId: clientA.clientContractId,
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        asOf: '2026-06-15T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2026-07-01'] },
      });
      expect(preview2.status).toBe('ready');
      expect(preview2.sellUnitRateMinorUnits).toBe(10400);

      let markApplyDoneBeforeCommit!: () => void;
      const applyDoneBeforeCommit = new Promise<void>((resolve) => {
        markApplyDoneBeforeCommit = resolve;
      });
      let releaseApplyCommit!: () => void;
      const allowApplyCommit = new Promise<void>((resolve) => {
        releaseApplyCommit = resolve;
      });

      const heldApplyPromise = db.transaction(async (applyTrx) => {
        const res = await applyContractItemPricingPublication(applyTrx, tenant, {
          clientContractId: clientA.clientContractId,
          contractLineId: clientA.contractLineId,
          serviceId: productId,
          configId: clientA.configId,
          asOf: '2026-06-15T00:00:00.000Z',
          schedule: { servicePeriodBoundaries: ['2026-07-01'] },
          authorization: { mode: 'manual_authorized', authorized: true },
          expectedPreviewToken: preview2.previewToken,
          expectedPolicyVersionId: ciV2.policy_version_id,
          expectedAssignmentId: ciAssignment1.assignment_id,
        });
        markApplyDoneBeforeCommit();
        await allowApplyCommit;
        return res;
      });
      await applyDoneBeforeCommit;

      let assignSettled = false;
      const assignPromise = assignContractItemPricingPolicy(peerDb, tenant, {
        clientContractId: clientA.clientContractId,
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '112.00',
        fixedCurrencyCode: 'USD',
        fixedUnitOfMeasure: 'seat_month',
        effectiveStart: '2026-06-12T00:00:00.000Z',
      }).finally(() => {
        assignSettled = true;
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(assignSettled).toBe(false);

      releaseApplyCommit();
      const [appliedV2, replacementAssignment] = await Promise.all([
        heldApplyPromise,
        assignPromise,
      ]);

      expect(appliedV2.status).toBe('applied');
      expect(appliedV2.decision?.policy_version_id).toBe(ciV2.policy_version_id);
      expect(appliedV2.decision?.assignment_id).toBe(ciAssignment1.assignment_id);
      expect(Number(appliedV2.decision?.sell_unit_rate_minor_units)).toBe(10400);
      expect(appliedV2.publication?.decision_id).toBe(appliedV2.decision?.decision_id);
      expect(appliedV2.publication?.decision_fingerprint).toBe(
        appliedV2.decision?.decision_fingerprint
      );
      expect(appliedV2.publication?.policy_version_id).toBe(ciV2.policy_version_id);
      expect(appliedV2.publication?.assignment_id).toBe(ciAssignment1.assignment_id);
      expect(Number(appliedV2.publication?.sell_unit_rate_minor_units)).toBe(10400);
      expect(Number(appliedV2.revision?.unit_rate_cents)).toBe(10400);
      expect(Number(appliedV2.revision?.quantity)).toBe(14);

      // 3. Deactivating the replacement assignment after preview causes scope to fall back
      //    to inherited product_policy; apply with expectedPreviewToken/expectedAssignmentId
      //    must block with concurrent_policy_edit instead of silently returning noop_inherited_product_policy.
      const preview3 = await previewContractItemPricingPublication(db, tenant, {
        clientContractId: clientA.clientContractId,
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        asOf: '2026-06-15T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2026-08-01'] },
      });
      expect(preview3.status).toBe('ready');
      expect(preview3.sellUnitRateMinorUnits).toBe(11200);

      await deactivatePricingPolicyAssignment(db, tenant, replacementAssignment.assignment_id);

      const fallbackBlocked = await applyContractItemPricingPublication(db, tenant, {
        clientContractId: clientA.clientContractId,
        contractLineId: clientA.contractLineId,
        serviceId: productId,
        configId: clientA.configId,
        asOf: '2026-06-15T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2026-08-01'] },
        authorization: { mode: 'manual_authorized', authorized: true },
        expectedPreviewToken: preview3.previewToken,
        expectedAssignmentId: replacementAssignment.assignment_id,
      });
      expect(fallbackBlocked.status).toBe('blocked');
      expect(fallbackBlocked.issues[0].issue_code).toBe('concurrent_policy_edit');
    } finally {
      await peerDb.destroy();
    }
  });
});
