import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  MarketplacePricingError,
  assignContractItemPricingPolicy,
  assignProductPricingPolicy,
  createPricingPolicy,
  createPricingPolicyVersion,
  evaluateMarketplacePricing,
  findPricingDecisionByFingerprint,
  findPricingPolicyByKey,
  getEffectivePolicyVersion,
  getPricingDecision,
  listPricingDecisions,
  listPricingPolicyAssignments,
  listPricingPolicyVersions,
  marketplacePricingTables,
  recordMarketplacePricingDecision,
  recordSupplierOfferCost,
  resolveEffectivePricingAssignment,
  upsertSupplierOffer,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T006 — Reusable effective-dated markup and target margin rules, client-scoped
 * contract-item overrides, fixed-rate immunity, renewal-only vs next-boundary
 * timing, policy version immutability, idempotent decision replay, and dark posture
 * (plan pl-1c2265e9, slice S6, features F015, F016, F018).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplacePricingPolicy.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const MIGRATION_FILENAME = '20261218040000_create_marketplace_pricing_policies.cjs';
const S6_TABLES = [
  'marketplace_pricing_policies',
  'marketplace_pricing_policy_versions',
  'marketplace_pricing_policy_assignments',
  'marketplace_pricing_decisions',
] as const;

const FK_VIOLATION = '23503';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s6_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s6-migrations-'));
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    // Only include EE migrations up through S6 so later slices' FKs on S6 tables
    // do not block S6's isolated down/up roundtrip test.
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

async function seedPricingFixture(
  conn: Knex,
  tenant: string,
  suffix: string
): Promise<{
  vendorId: string;
  productId: string;
  sharedContractId: string;
  sharedContractLineId: string;
  sharedConfigId: string;
  clientAId: string;
  clientBId: string;
  clientContractAId: string;
  clientContractBId: string;
  servicePriceId: string;
}> {
  const serviceTypeId = randomUUID();
  await tenantDb(conn, tenant).table('service_types').insert({
    id: serviceTypeId,
    tenant,
    name: `SaaS Pricing Type ${suffix}`,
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
      service_name: `M365 E3 Seat ${suffix}`,
      sku: `M365-E3-${suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 9500,
    })
  );

  const servicePriceId = randomUUID();
  await tenantDb(conn, tenant).table('service_prices').insert({
    tenant,
    price_id: servicePriceId,
    service_id: product.serviceId,
    currency_code: 'USD',
    rate: 9500,
    effective_date: '2026-01-01',
    display_order: 0,
    is_retired: false,
  });

  const clientAId = await createClient(conn, tenant, `Client Alpha ${suffix}`);
  const clientBId = await createClient(conn, tenant, `Client Beta ${suffix}`);

  // Single reusable contract template + contract line + service configuration
  // assigned to TWO distinct client_contracts to verify zero cross-client leakage.
  const sharedContractId = randomUUID();
  await tenantDb(conn, tenant).table('contracts').insert({
    tenant,
    contract_id: sharedContractId,
    contract_name: `Shared M365 Agreement ${suffix}`,
    billing_frequency: 'monthly',
    is_active: true,
    status: 'active',
    is_template: true,
    currency_code: 'USD',
  });

  const sharedContractLineId = randomUUID();
  await tenantDb(conn, tenant).table('contract_lines').insert({
    tenant,
    contract_line_id: sharedContractLineId,
    contract_line_name: `M365 Licences ${suffix}`,
    billing_frequency: 'monthly',
    contract_id: sharedContractId,
    is_active: true,
    is_template: true,
    billing_timing: 'arrears',
    enable_proration: true,
    billing_cycle_alignment: 'start',
    cadence_owner: 'client',
  });

  const sharedConfigId = randomUUID();
  await tenantDb(conn, tenant).table('contract_line_service_configuration').insert({
    tenant,
    config_id: sharedConfigId,
    service_id: product.serviceId,
    contract_line_id: sharedContractLineId,
    configuration_type: 'fixed',
    quantity: 20,
  });

  const clientContractAId = randomUUID();
  const clientContractBId = randomUUID();
  await tenantDb(conn, tenant).table('client_contracts').insert([
    {
      tenant,
      client_contract_id: clientContractAId,
      client_id: clientAId,
      contract_id: sharedContractId,
      start_date: '2026-01-01',
      end_date: '2027-07-01',
      renewal_cycle_end: '2027-07-01',
      is_active: true,
      status: 'pending',
    },
    {
      tenant,
      client_contract_id: clientContractBId,
      client_id: clientBId,
      contract_id: sharedContractId,
      start_date: '2026-01-01',
      end_date: '2027-09-01',
      renewal_cycle_end: '2027-09-01',
      is_active: true,
      status: 'pending',
    },
  ]);

  return {
    vendorId,
    productId: product.serviceId,
    sharedContractId,
    sharedContractLineId,
    sharedConfigId,
    clientAId,
    clientBId,
    clientContractAId,
    clientContractBId,
    servicePriceId,
  };
}

describeDb('Marketplace pricing policies & evaluation S6 (T006, real PostgreSQL)', () => {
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

  it('migrates a populated database cleanly (down -> populate -> up -> down -> up) and resolves unmerged EE helper paths', async () => {
    // Unmerged EE migration resolution check
    const req = createRequire(import.meta.url);
    const unmergedPath = path.join(repoRoot, 'ee/server/migrations', MIGRATION_FILENAME);
    const migrationModule = req(unmergedPath) as {
      up: (k: Knex) => Promise<void>;
      down: (k: Knex) => Promise<void>;
      config: { transaction: boolean };
    };
    expect(typeof migrationModule.up).toBe('function');
    expect(typeof migrationModule.down).toBe('function');
    expect(migrationModule.config).toEqual({ transaction: false });

    const admin = await createAdminKnex(databaseName);
    try {
      await admin.migrate.down({ name: MIGRATION_FILENAME });
      for (const table of S6_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }

      const tenant = await createTenant(db, `Populated S6 MSP ${randomUUID().slice(0, 6)}`);
      const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

      await admin.migrate.up({ name: MIGRATION_FILENAME });
      for (const table of S6_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }

      await admin.migrate.down({ name: MIGRATION_FILENAME });
      for (const table of S6_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }

      await admin.migrate.up({ name: MIGRATION_FILENAME });
      for (const table of S6_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }

      // Existing catalogue & contract rows survived untouched.
      const priceRow = await tenantDb(db, tenant)
        .table('service_prices')
        .where({ price_id: fixture.servicePriceId })
        .first();
      expect(Number(priceRow?.rate)).toBe(9500);
    } finally {
      if (!(await admin.schema.hasTable('marketplace_pricing_policies'))) {
        await admin.migrate.up({ name: MIGRATION_FILENAME });
      }
      await admin.destroy();
    }
  });

  it('evaluates $80 -> $84 at 20% markup (9600 -> 10080), 20% target margin (10000 -> 10500), client-scoped override without template leakage, fixed-rate immunity, and renewal-only vs next-boundary timing (T006, F015, F016, F018)', async () => {
    const tenant = await createTenant(db, `T006 MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

    // Dark posture baseline counts before any S6 operations
    const servicePricesBefore = await tenantDb(db, tenant)
      .table('service_prices')
      .where({ service_id: fixture.productId })
      .orderBy('price_id', 'asc');
    const contractLineBefore = await tenantDb(db, tenant)
      .table('contract_lines')
      .where({ contract_line_id: fixture.sharedContractLineId })
      .first();
    const unitPricingRevsBefore = await tenantDb(db, tenant)
      .table('contract_line_unit_pricing_revisions')
      .where({ contract_line_id: fixture.sharedContractLineId });

    // Dark fallback when no marketplace pricing policy is bound
    const unboundEval = await evaluateMarketplacePricing(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-11-12T10:00:00.000Z',
      schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 27 } },
    });
    expect(unboundEval.precedenceSource).toBe('catalog_default');
    expect(unboundEval.pricingMode).toBe('catalog_price');
    expect(unboundEval.decision).toBeNull();

    // Seed S4 mapped offer + dated costs: $80.00 (Nov 1) -> $84.00 (Dec 1)
    const offer = await upsertSupplierOffer(db, tenant, {
      offerKey: `t006-offer:${fixture.vendorId}:M365-E3`,
      vendorId: fixture.vendorId,
      serviceId: fixture.productId,
      vendorSku: 'DIST-M365-E3',
      offerName: 'M365 E3 Monthly Wholesale',
      billingTerm: 'monthly',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
      costAuthorityPolicy: 'provider_api',
    });

    const cost80 = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'dist:2026-11:e3',
      contentFingerprint: 'fp-t006-80',
    });
    const cost84 = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '84.000000',
      effectiveStart: '2026-12-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-01T01:00:00.000Z',
      sourceEvidenceRef: 'dist:2026-12:e3',
      contentFingerprint: 'fp-t006-84',
    });

    // Create reusable 20% markup policy (product default, next_service_period_boundary)
    const markupPolicy = await createPricingPolicy(db, tenant, {
      policyKey: 'std-20pct-markup',
      policyName: 'Standard 20% Markup',
      createdBy: 'billing-admin',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      },
    });

    // Create reusable 20% target margin policy (renewal_only)
    const marginPolicy = await createPricingPolicy(db, tenant, {
      policyKey: 'std-20pct-margin-renewal',
      policyName: 'Standard 20% Target Margin (Renewal Only)',
      createdBy: 'billing-admin',
      initialVersion: {
        pricingMode: 'target_margin',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        repricingTiming: 'renewal_only',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      },
    });

    // Assign 20% markup policy to canonical product
    const productAssignment = await assignProductPricingPolicy(db, tenant, {
      serviceId: fixture.productId,
      policyId: markupPolicy.policy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
      assignedBy: 'billing-admin',
    });
    expect(productAssignment.scope_kind).toBe('product');

    // Assign 20% target margin (renewal_only) override ONLY to Client A on the shared template line!
    const clientAOverride = await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      serviceId: fixture.productId,
      configId: fixture.sharedConfigId,
      pricingOverrideMode: 'policy',
      policyId: marginPolicy.policy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
      assignedBy: 'billing-admin',
    });
    expect(clientAOverride.scope_kind).toBe('contract_item');

    const cycle27 = {
      billingCycle: 'monthly' as const,
      billingAnchor: { dayOfMonth: 27 },
    };

    // 1. Product-level & Client B (inherits product 20% markup; Client A override does NOT leak!)
    //    $80 -> $96.00 (9600) effective 2026-11-27; $84 -> $100.80 (10080) effective 2026-12-27
    const clientB80 = await recordMarketplacePricingDecision(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractBId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-11-12T10:00:00.000Z',
      schedule: cycle27,
      quantityPolicyContext: { quantityAuthority: 'assigned' },
    });
    expect(clientB80.precedenceSource).toBe('product_policy');
    expect(clientB80.pricingMode).toBe('markup');
    expect(clientB80.computation?.unitCost).toBe('80.000000');
    expect(clientB80.computation?.computedUnitPrice).toBe('96.000000');
    expect(clientB80.computation?.sellUnitRateMinorUnits).toBe(9600);
    expect(clientB80.timing?.resolvedEffectiveDate).toBe('2026-11-27');
    expect(clientB80.reusedExisting).toBe(false);
    expect(clientB80.decision?.cost_entry_id).toBe(cost80.entry.cost_entry_id);
    expect(clientB80.decision?.policy_version_id).toBe(
      markupPolicy.initialVersion?.policy_version_id
    );

    const clientB84 = await recordMarketplacePricingDecision(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractBId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-12-05T10:00:00.000Z',
      schedule: cycle27,
      quantityPolicyContext: { quantityAuthority: 'contracted' },
    });
    expect(clientB84.precedenceSource).toBe('product_policy');
    expect(clientB84.computation?.unitCost).toBe('84.000000');
    expect(clientB84.computation?.computedUnitPrice).toBe('100.800000');
    expect(clientB84.computation?.sellUnitRateMinorUnits).toBe(10080);
    expect(clientB84.timing?.resolvedEffectiveDate).toBe('2026-12-27');
    expect(clientB84.decision?.cost_entry_id).toBe(cost84.entry.cost_entry_id);

    // 2. Client A (contract_item_override -> 20% target margin + renewal_only):
    //    $80 -> $100.00 (10000), $84 -> $105.00 (10500), deferred to Client A's renewal date 2027-07-01!
    const clientA80 = await recordMarketplacePricingDecision(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-11-12T10:00:00.000Z',
      schedule: cycle27, // omits renewalDate -> resolves from client_contracts.renewal_cycle_end (2027-07-01)
    });
    expect(clientA80.precedenceSource).toBe('contract_item_override');
    expect(clientA80.pricingMode).toBe('target_margin');
    expect(clientA80.computation?.computedUnitPrice).toBe('100.000000');
    expect(clientA80.computation?.sellUnitRateMinorUnits).toBe(10000);
    expect(clientA80.timing?.repricingTiming).toBe('renewal_only');
    expect(clientA80.timing?.resolvedEffectiveDate).toBe('2027-07-01');
    expect(clientA80.timing?.basis).toBe('client_contract_renewal_date');

    const clientA84 = await recordMarketplacePricingDecision(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-12-05T10:00:00.000Z',
      schedule: { ...cycle27, renewalDate: '2027-07-01' },
    });
    expect(clientA84.precedenceSource).toBe('contract_item_override');
    expect(clientA84.computation?.computedUnitPrice).toBe('105.000000');
    expect(clientA84.computation?.sellUnitRateMinorUnits).toBe(10500);
    expect(clientA84.timing?.resolvedEffectiveDate).toBe('2027-07-01');

    // 3. Idempotent replay: re-evaluating the exact same observation (even at a later asOf
    //    within the same period) returns the original persisted decision with reusedExisting: true.
    const clientB84Replay = await recordMarketplacePricingDecision(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractBId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-12-10T15:00:00.000Z',
      schedule: cycle27,
    });
    expect(clientB84Replay.reusedExisting).toBe(true);
    expect(clientB84Replay.decision?.decision_id).toBe(clientB84.decision?.decision_id);
    expect(clientB84Replay.decisionFingerprint).toBe(clientB84.decisionFingerprint);

    const fetchedByFp = await findPricingDecisionByFingerprint(
      db,
      tenant,
      clientB84.decisionFingerprint!
    );
    expect(fetchedByFp?.decision_id).toBe(clientB84.decision?.decision_id);

    // 4. Fixed-rate agreement override on Client A (effective 2026-11-01, closes prior open-ended override):
    //    Stays fixed at $92.50 (9250) across both $80 and $84 wholesale costs!
    await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      serviceId: fixture.productId,
      configId: fixture.sharedConfigId,
      pricingOverrideMode: 'fixed_rate',
      fixedUnitPrice: '92.50',
      fixedCurrencyCode: 'USD',
      fixedUnitOfMeasure: 'seat_month',
      repricingTimingOverride: 'renewal_only',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      assignedBy: 'account-mgr',
      assignmentNote: 'Negotiated 12-month fixed rate lock',
    });

    const fixedAt80 = await recordMarketplacePricingDecision(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-11-12T10:00:00.000Z',
      schedule: { ...cycle27, renewalDate: '2027-07-01' },
      quantityPolicyContext: { quantityAuthority: 'procured' },
    });
    const fixedAt84 = await recordMarketplacePricingDecision(db, tenant, {
      scopeKind: 'contract_item',
      serviceId: fixture.productId,
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      configId: fixture.sharedConfigId,
      asOf: '2026-12-05T10:00:00.000Z',
      schedule: { ...cycle27, renewalDate: '2027-07-01' },
      quantityPolicyContext: { quantityAuthority: 'assigned' },
    });
    expect(fixedAt80.precedenceSource).toBe('contract_item_fixed');
    expect(fixedAt80.pricingMode).toBe('fixed_rate');
    expect(fixedAt80.computation?.sellUnitRateMinorUnits).toBe(9250);
    expect(fixedAt84.precedenceSource).toBe('contract_item_fixed');
    expect(fixedAt84.computation?.sellUnitRateMinorUnits).toBe(9250);
    // Fixed-rate decision is unaffected by the $80 -> $84 wholesale cost jump -> idempotent!
    expect(fixedAt84.reusedExisting).toBe(true);
    expect(fixedAt84.decision?.decision_id).toBe(fixedAt80.decision?.decision_id);

    // 5. Policy version immutability: creating v2 (25% markup effective 2027-01-01) does NOT
    //    mutate v1 or historical v1 decisions.
    const markupV2 = await createPricingPolicyVersion(db, tenant, {
      policyId: markupPolicy.policy.policy_id,
      pricingMode: 'markup',
      rateDecimal: '0.25',
      currencyCode: 'USD',
      unitOfMeasure: 'seat_month',
      repricingTiming: 'next_service_period_boundary',
      effectiveStart: '2027-01-01T00:00:00.000Z',
      createdBy: 'billing-admin',
    });
    expect(markupV2.version_number).toBe(2);

    const versions = await listPricingPolicyVersions(db, tenant, markupPolicy.policy.policy_id);
    expect(versions).toHaveLength(2);
    expect(versions[0].version_number).toBe(1);
    expect(versions[0].rate_decimal).toBe('0.200000');
    expect(versions[1].version_number).toBe(2);
    expect(versions[1].rate_decimal).toBe('0.250000');

    const activeInDec = await getEffectivePolicyVersion(
      db,
      tenant,
      markupPolicy.policy.policy_id,
      '2026-12-15T00:00:00.000Z'
    );
    const activeInJan = await getEffectivePolicyVersion(
      db,
      tenant,
      markupPolicy.policy.policy_id,
      '2027-01-10T00:00:00.000Z'
    );
    expect(activeInDec?.version_number).toBe(1);
    expect(activeInJan?.version_number).toBe(2);

    // Historical v1 decision provenance remains completely intact.
    const historicalV1Decision = await getPricingDecision(
      db,
      tenant,
      clientB84.decision!.decision_id
    );
    expect(historicalV1Decision?.policy_version_number).toBe(1);
    expect(historicalV1Decision?.rate_decimal).toBe('0.200000');
    expect(Number(historicalV1Decision?.sell_unit_rate_minor_units)).toBe(10080);

    // Dark-posture assertion: existing billing tables remain 100% untouched!
    const servicePricesAfter = await tenantDb(db, tenant)
      .table('service_prices')
      .where({ service_id: fixture.productId })
      .orderBy('price_id', 'asc');
    const contractLineAfter = await tenantDb(db, tenant)
      .table('contract_lines')
      .where({ contract_line_id: fixture.sharedContractLineId })
      .first();
    const unitPricingRevsAfter = await tenantDb(db, tenant)
      .table('contract_line_unit_pricing_revisions')
      .where({ contract_line_id: fixture.sharedContractLineId });

    expect(servicePricesAfter).toEqual(servicePricesBefore);
    expect(contractLineAfter).toEqual(contractLineBefore);
    expect(unitPricingRevsAfter).toEqual(unitPricingRevsBefore);
  });

  it('rejects multi-offer ambiguity unless an explicit supplierOfferId basis is selected, and rejects currency/unit/authority conflicts', async () => {
    const tenant = await createTenant(db, `MultiOffer MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

    const offer1 = await upsertSupplierOffer(db, tenant, {
      offerKey: `mo-1:${fixture.vendorId}:M365-M`,
      vendorId: fixture.vendorId,
      serviceId: fixture.productId,
      offerName: 'M365 Monthly',
      billingTerm: 'monthly',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
    });
    const offer2 = await upsertSupplierOffer(db, tenant, {
      offerKey: `mo-2:${fixture.vendorId}:M365-A`,
      vendorId: fixture.vendorId,
      serviceId: fixture.productId,
      offerName: 'M365 Annual',
      billingTerm: 'annual',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
    });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer1.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:o1',
      contentFingerprint: 'fp-o1-80',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer2.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'EUR',
      unitCost: '72.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:o2',
      contentFingerprint: 'fp-o2-72-eur',
    });

    const policy = await createPricingPolicy(db, tenant, {
      policyKey: 'mo-markup-20',
      policyName: 'Multi-offer 20% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      },
    });

    // Assign without pinning supplierOfferId -> ambiguous across offer1 & offer2!
    await assignProductPricingPolicy(db, tenant, {
      serviceId: fixture.productId,
      policyId: policy.policy.policy_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });

    await expect(
      evaluateMarketplacePricing(db, tenant, {
        scopeKind: 'product',
        serviceId: fixture.productId,
        asOf: '2026-11-15T00:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      })
    ).rejects.toMatchObject({
      name: 'MarketplacePricingError',
      code: 'ambiguous_cost_basis',
    });

    // Selecting offer2 (EUR cost vs USD policy) -> explicit currency_mismatch!
    await expect(
      evaluateMarketplacePricing(db, tenant, {
        scopeKind: 'product',
        serviceId: fixture.productId,
        supplierOfferId: offer2.supplier_offer_id,
        asOf: '2026-11-15T00:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      })
    ).rejects.toMatchObject({
      name: 'MarketplacePricingError',
      code: 'currency_mismatch',
    });

    // Selecting offer1 (USD, seat_month) succeeds!
    const ok = await evaluateMarketplacePricing(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
      supplierOfferId: offer1.supplier_offer_id,
      asOf: '2026-11-15T00:00:00.000Z',
      schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
    });
    expect(ok.computation?.sellUnitRateMinorUnits).toBe(9600);
    expect(ok.timing?.resolvedEffectiveDate).toBe('2026-12-01');

    // Competing CSV cost on offer1 without cost_authority_policy -> ambiguous_cost_authority!
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer1.supplier_offer_id,
      sourceKind: 'csv_import',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '79.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-02T01:00:00.000Z',
      sourceEvidenceRef: 'csv:o1',
      contentFingerprint: 'fp-o1-csv-79',
    });

    await expect(
      evaluateMarketplacePricing(db, tenant, {
        scopeKind: 'product',
        serviceId: fixture.productId,
        supplierOfferId: offer1.supplier_offer_id,
        asOf: '2026-11-15T00:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      })
    ).rejects.toMatchObject({
      name: 'MarketplacePricingError',
      code: 'ambiguous_cost_authority',
    });

    // Passing explicit costAuthorityOverride: 'csv_import' resolves CSV ($79 * 1.2 = $94.80 -> 9480)
    const csvResolved = await evaluateMarketplacePricing(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
      supplierOfferId: offer1.supplier_offer_id,
      costAuthorityOverride: 'csv_import',
      asOf: '2026-11-15T00:00:00.000Z',
      schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
    });
    expect(csvResolved.computation?.sellUnitRateMinorUnits).toBe(9480);
    expect(csvResolved.costBasis?.governingSource).toBe('csv_import');
  });

  it('enforces multi-tenant isolation on reads and rejects cross-tenant FK references with SQLSTATE 23503', async () => {
    const tenantA = await createTenant(db, `Tenant A S6 ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `Tenant B S6 ${randomUUID().slice(0, 6)}`);
    const fixtureA = await seedPricingFixture(db, tenantA, randomUUID().slice(0, 6));
    const fixtureB = await seedPricingFixture(db, tenantB, randomUUID().slice(0, 6));

    const policyA = await createPricingPolicy(db, tenantA, {
      policyKey: 'shared-key-per-tenant',
      policyName: 'Tenant A 20% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    // Same policyKey allowed in Tenant B without collision
    const policyB = await createPricingPolicy(db, tenantB, {
      policyKey: 'shared-key-per-tenant',
      policyName: 'Tenant B 30% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.30',
        currencyCode: 'USD',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(policyA.policy.policy_id).not.toBe(policyB.policy.policy_id);

    // Cross-tenant FK attempt: Tenant B row referencing Tenant A policy_id -> SQLSTATE 23503
    await expect(
      marketplacePricingTables(db, tenantB).policyVersions().insert({
        tenant: tenantB,
        policy_id: policyA.policy.policy_id,
        version_number: 1,
        pricing_mode: 'markup',
        rate_decimal: '0.100000',
        repricing_timing: 'next_service_period_boundary',
        auto_apply: false,
        effective_start: '2026-01-01T00:00:00.000Z',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // Cross-tenant FK attempt: Tenant B assignment referencing Tenant A service_id -> SQLSTATE 23503
    await expect(
      marketplacePricingTables(db, tenantB).assignments().insert({
        tenant: tenantB,
        scope_kind: 'product',
        service_id: fixtureA.productId,
        pricing_override_mode: 'policy',
        policy_id: policyB.policy.policy_id,
        effective_start: '2026-01-01T00:00:00.000Z',
        status: 'active',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // Tenant-scoped reads are isolated
    await assignProductPricingPolicy(db, tenantA, {
      serviceId: fixtureA.productId,
      policyId: policyA.policy.policy_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const tenantBResolved = await resolveEffectivePricingAssignment(db, tenantB, {
      scopeKind: 'product',
      serviceId: fixtureB.productId,
      asOf: '2026-06-01T00:00:00.000Z',
    });
    expect(tenantBResolved.precedenceSource).toBe('catalog_default');
    expect(await listPricingDecisions(db, tenantB)).toEqual([]);
  });

  it('rejects unmapped and ambiguous offers on assignment and evaluation (invalid_offer)', async () => {
    const tenant = await createTenant(db, `UnmappedOffer MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

    const unmappedOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: `unmapped:${fixture.vendorId}:M365`,
      vendorId: fixture.vendorId,
      serviceId: null,
      mappingStatus: 'unmapped',
      offerName: 'Unmapped M365 Offer',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
    });
    const ambiguousOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: `ambiguous:${fixture.vendorId}:M365`,
      vendorId: fixture.vendorId,
      serviceId: null,
      mappingStatus: 'ambiguous',
      offerName: 'Ambiguous M365 Offer',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
    });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: unmappedOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:unmapped',
      contentFingerprint: 'fp-unmapped-80',
    });

    const policy = await createPricingPolicy(db, tenant, {
      policyKey: 'unmapped-check-policy',
      policyName: '20% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      },
    });

    // Reject unmapped and ambiguous offers on product & contract-item assignment.
    await expect(
      assignProductPricingPolicy(db, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        supplierOfferId: unmappedOffer.supplier_offer_id,
        effectiveStart: '2026-10-01T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ name: 'MarketplacePricingError', code: 'invalid_offer' });

    await expect(
      assignProductPricingPolicy(db, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        supplierOfferId: ambiguousOffer.supplier_offer_id,
        effectiveStart: '2026-10-01T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ name: 'MarketplacePricingError', code: 'invalid_offer' });

    await expect(
      assignContractItemPricingPolicy(db, tenant, {
        clientContractId: fixture.clientContractAId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: fixture.sharedConfigId,
        pricingOverrideMode: 'policy',
        policyId: policy.policy.policy_id,
        supplierOfferId: unmappedOffer.supplier_offer_id,
        effectiveStart: '2026-10-01T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ name: 'MarketplacePricingError', code: 'invalid_offer' });

    // Assign without pinned offer, then reject unmapped/ambiguous offers passed to evaluation.
    await assignProductPricingPolicy(db, tenant, {
      serviceId: fixture.productId,
      policyId: policy.policy.policy_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });

    await expect(
      evaluateMarketplacePricing(db, tenant, {
        scopeKind: 'product',
        serviceId: fixture.productId,
        supplierOfferId: unmappedOffer.supplier_offer_id,
        asOf: '2026-11-15T00:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      })
    ).rejects.toMatchObject({ name: 'MarketplacePricingError', code: 'invalid_offer' });

    await expect(
      evaluateMarketplacePricing(db, tenant, {
        scopeKind: 'product',
        serviceId: fixture.productId,
        supplierOfferId: ambiguousOffer.supplier_offer_id,
        asOf: '2026-11-15T00:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      })
    ).rejects.toMatchObject({ name: 'MarketplacePricingError', code: 'invalid_offer' });
  });

  it('filters S4 cost resolution by constrained unit on multi-unit offers and surfaces unit_mismatch when only incompatible units exist', async () => {
    const tenant = await createTenant(db, `MultiUnit MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

    const multiUnitOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: `multi-unit:${fixture.vendorId}:M365`,
      vendorId: fixture.vendorId,
      serviceId: fixture.productId,
      offerName: 'Multi-Unit M365 Offer',
      currencyCode: 'USD',
      costAuthorityPolicy: 'provider_api',
    });

    // Record seat_month first, then a newer seat_year entry on the same offer so naive
    // unit-blind resolution would select seat_year and spuriously fail with unit_mismatch.
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: multiUnitOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:multi-unit:month',
      contentFingerprint: 'fp-multi-unit-month-80',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: multiUnitOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_year',
      currencyCode: 'USD',
      unitCost: '900.000000',
      effectiveStart: '2026-11-05T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-05T01:00:00.000Z',
      sourceEvidenceRef: 'api:multi-unit:year',
      contentFingerprint: 'fp-multi-unit-year-900',
    });

    // Second offer with ONLY an incompatible unit (`seat_year`) active at asOf.
    const yearOnlyOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: `year-only:${fixture.vendorId}:M365`,
      vendorId: fixture.vendorId,
      serviceId: fixture.productId,
      offerName: 'Year-Only M365 Offer',
      currencyCode: 'USD',
      costAuthorityPolicy: 'provider_api',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: yearOnlyOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_year',
      currencyCode: 'USD',
      unitCost: '900.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:year-only:year',
      contentFingerprint: 'fp-year-only-900',
    });

    const monthlyPolicy = await createPricingPolicy(db, tenant, {
      policyKey: 'seat-month-20pct-markup',
      policyName: '20% Markup (seat_month)',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      },
    });
    await assignProductPricingPolicy(db, tenant, {
      serviceId: fixture.productId,
      policyId: monthlyPolicy.policy.policy_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });

    // 1. Multi-unit offer resolves the matching seat_month cost ($80 -> $96.00 / 9600).
    const matched = await evaluateMarketplacePricing(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
      supplierOfferId: multiUnitOffer.supplier_offer_id,
      asOf: '2026-11-15T00:00:00.000Z',
      schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
    });
    expect(matched.computation?.unitOfMeasure).toBe('seat_month');
    expect(matched.computation?.unitCost).toBe('80.000000');
    expect(matched.computation?.sellUnitRateMinorUnits).toBe(9600);

    // 2. Conflicting expectedUnitOfMeasure vs policy unit_of_measure fails fast with unit_mismatch.
    await expect(
      evaluateMarketplacePricing(db, tenant, {
        scopeKind: 'product',
        serviceId: fixture.productId,
        supplierOfferId: multiUnitOffer.supplier_offer_id,
        expectedUnitOfMeasure: 'seat_year',
        asOf: '2026-11-15T00:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      })
    ).rejects.toMatchObject({ name: 'MarketplacePricingError', code: 'unit_mismatch' });

    // 3. Offer with ONLY an incompatible unit surfaces unit_mismatch (not missing_cost).
    await expect(
      evaluateMarketplacePricing(db, tenant, {
        scopeKind: 'product',
        serviceId: fixture.productId,
        supplierOfferId: yearOnlyOffer.supplier_offer_id,
        asOf: '2026-11-15T00:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      })
    ).rejects.toMatchObject({ name: 'MarketplacePricingError', code: 'unit_mismatch' });
  });

  it('rolls back multi-statement writes atomically in createPricingPolicy, assignProductPricingPolicy, and assignContractItemPricingPolicy', async () => {
    const tenant = await createTenant(db, `TxAtomic MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

    const policy1 = await createPricingPolicy(db, tenant, {
      policyKey: 'atomic-policy-1',
      policyName: 'Atomic Policy 1',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      },
    });

    // 1. Failing initialVersion insert (colliding policyVersionId) rolls back the parent policy insert.
    await expect(
      createPricingPolicy(db, tenant, {
        policyKey: 'atomic-policy-should-rollback',
        policyName: 'Should Rollback',
        initialVersion: {
          policyVersionId: policy1.initialVersion!.policy_version_id,
          pricingMode: 'markup',
          rateDecimal: '0.15',
          currencyCode: 'USD',
          effectiveStart: '2026-10-01T00:00:00.000Z',
        },
      })
    ).rejects.toThrow();
    expect(await findPricingPolicyByKey(db, tenant, 'atomic-policy-should-rollback')).toBeNull();

    // 2. Failing assignProductPricingPolicy insert (duplicate assignmentId) rolls back closing of prior open-ended assignment.
    const priorProductAssignment = await assignProductPricingPolicy(db, tenant, {
      serviceId: fixture.productId,
      policyId: policy1.policy.policy_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });
    expect(priorProductAssignment.effective_end).toBeNull();

    await expect(
      assignProductPricingPolicy(db, tenant, {
        assignmentId: priorProductAssignment.assignment_id,
        serviceId: fixture.productId,
        policyId: policy1.policy.policy_id,
        effectiveStart: '2026-11-01T00:00:00.000Z',
      })
    ).rejects.toThrow();

    const productAssignmentsAfter = await listPricingPolicyAssignments(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
    });
    expect(productAssignmentsAfter).toHaveLength(1);
    expect(productAssignmentsAfter[0].assignment_id).toBe(priorProductAssignment.assignment_id);
    expect(productAssignmentsAfter[0].effective_end).toBeNull();

    // 3. Failing assignContractItemPricingPolicy insert (duplicate assignmentId) rolls back closing of prior open-ended assignment.
    const priorContractAssignment = await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      serviceId: fixture.productId,
      configId: fixture.sharedConfigId,
      pricingOverrideMode: 'policy',
      policyId: policy1.policy.policy_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });
    expect(priorContractAssignment.effective_end).toBeNull();

    await expect(
      assignContractItemPricingPolicy(db, tenant, {
        assignmentId: priorContractAssignment.assignment_id,
        clientContractId: fixture.clientContractAId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: fixture.sharedConfigId,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '90.00',
        fixedCurrencyCode: 'USD',
        effectiveStart: '2026-11-01T00:00:00.000Z',
      })
    ).rejects.toThrow();

    const contractAssignmentsAfter = await listPricingPolicyAssignments(db, tenant, {
      scopeKind: 'contract_item',
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      serviceId: fixture.productId,
    });
    expect(contractAssignmentsAfter).toHaveLength(1);
    expect(contractAssignmentsAfter[0].assignment_id).toBe(priorContractAssignment.assignment_id);
    expect(contractAssignmentsAfter[0].effective_end).toBeNull();
  });

  it('serializes concurrent product and contract-item assignment writes across distinct effective_start dates without overlapping active intervals', async () => {
    const tenant = await createTenant(db, `ConcurrentAssign MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

    const policy = await createPricingPolicy(db, tenant, {
      policyKey: 'concurrent-assign-policy',
      policyName: 'Concurrent Assign 20% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });

    const assertNoActiveOverlap = (
      rows: Array<{ effective_start: Date | string; effective_end: Date | string | null }>
    ) => {
      const sorted = [...rows].sort(
        (a, b) => new Date(a.effective_start).getTime() - new Date(b.effective_start).getTime()
      );
      for (let i = 0; i < sorted.length - 1; i += 1) {
        expect(sorted[i].effective_end).not.toBeNull();
        expect(new Date(sorted[i].effective_end!).getTime()).toBeLessThanOrEqual(
          new Date(sorted[i + 1].effective_start).getTime()
        );
      }
    };

    // 1. Deterministic held-transaction proof for assignProductPricingPolicy:
    //    Seed open-ended Oct 1; trx1 closes Oct 1 -> Nov 15 and inserts Nov 15..null;
    //    while trx1 is uncommitted, a concurrent writer tries Nov 1..null and must
    //    block on the scope lock until trx1 commits, then fail with overlapping_assignment.
    await assignProductPricingPolicy(db, tenant, {
      serviceId: fixture.productId,
      policyId: policy.policy.policy_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });

    const productTrx1 = await db.transaction();
    let productTrx1Settled = false;
    try {
      await assignProductPricingPolicy(productTrx1, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        effectiveStart: '2026-11-15T00:00:00.000Z',
      });

      let secondSettledBeforeCommit = false;
      const concurrentProductWrite = assignProductPricingPolicy(db, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        effectiveStart: '2026-11-01T00:00:00.000Z',
      }).finally(() => {
        if (!productTrx1Settled) {
          secondSettledBeforeCommit = true;
        }
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(secondSettledBeforeCommit).toBe(false);

      productTrx1Settled = true;
      await productTrx1.commit();

      await expect(concurrentProductWrite).rejects.toMatchObject({
        name: 'MarketplacePricingError',
        code: 'overlapping_assignment',
      });
    } catch (err) {
      if (!productTrx1Settled) {
        await productTrx1.rollback().catch(() => undefined);
      }
      throw err;
    }

    const productRowsAfterHeld = await listPricingPolicyAssignments(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
      status: 'active',
    });
    expect(productRowsAfterHeld).toHaveLength(2);
    assertNoActiveOverlap(productRowsAfterHeld);

    // 2. Parallel burst race on assignProductPricingPolicy with distinct effectiveStart dates
    //    (both closePriorOpenEnded=true and a separate product with closePriorOpenEnded=false).
    const productBurstResults = await Promise.allSettled([
      assignProductPricingPolicy(db, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        effectiveStart: '2026-12-01T00:00:00.000Z',
      }),
      assignProductPricingPolicy(db, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        effectiveStart: '2026-12-05T00:00:00.000Z',
      }),
      assignProductPricingPolicy(db, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        effectiveStart: '2026-12-10T00:00:00.000Z',
      }),
      assignProductPricingPolicy(db, tenant, {
        serviceId: fixture.productId,
        policyId: policy.policy.policy_id,
        effectiveStart: '2026-12-15T00:00:00.000Z',
      }),
    ]);
    const productBurstFulfilled = productBurstResults.filter((r) => r.status === 'fulfilled');
    const productBurstRejected = productBurstResults.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(productBurstFulfilled.length).toBeGreaterThanOrEqual(1);
    for (const rejected of productBurstRejected) {
      expect(rejected.reason).toBeInstanceOf(MarketplacePricingError);
      expect((rejected.reason as MarketplacePricingError).code).toBe('overlapping_assignment');
    }

    const productRowsAfterBurst = await listPricingPolicyAssignments(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
      status: 'active',
    });
    assertNoActiveOverlap(productRowsAfterBurst);

    // 3. Deterministic held-transaction proof + parallel burst for assignContractItemPricingPolicy
    //    (including both configId-scoped and no-config scopes).
    await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      serviceId: fixture.productId,
      configId: fixture.sharedConfigId,
      pricingOverrideMode: 'policy',
      policyId: policy.policy.policy_id,
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });

    const contractTrx1 = await db.transaction();
    let contractTrx1Settled = false;
    try {
      await assignContractItemPricingPolicy(contractTrx1, tenant, {
        clientContractId: fixture.clientContractAId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: fixture.sharedConfigId,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '92.00',
        fixedCurrencyCode: 'USD',
        effectiveStart: '2026-11-20T00:00:00.000Z',
      });

      let secondContractSettledBeforeCommit = false;
      const concurrentContractWrite = assignContractItemPricingPolicy(db, tenant, {
        clientContractId: fixture.clientContractAId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: fixture.sharedConfigId,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '91.00',
        fixedCurrencyCode: 'USD',
        effectiveStart: '2026-11-05T00:00:00.000Z',
      }).finally(() => {
        if (!contractTrx1Settled) {
          secondContractSettledBeforeCommit = true;
        }
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(secondContractSettledBeforeCommit).toBe(false);

      contractTrx1Settled = true;
      await contractTrx1.commit();

      await expect(concurrentContractWrite).rejects.toMatchObject({
        name: 'MarketplacePricingError',
        code: 'overlapping_assignment',
      });
    } catch (err) {
      if (!contractTrx1Settled) {
        await contractTrx1.rollback().catch(() => undefined);
      }
      throw err;
    }

    const contractRowsAfterHeld = await listPricingPolicyAssignments(db, tenant, {
      scopeKind: 'contract_item',
      clientContractId: fixture.clientContractAId,
      contractLineId: fixture.sharedContractLineId,
      serviceId: fixture.productId,
      configId: fixture.sharedConfigId,
      status: 'active',
    });
    expect(contractRowsAfterHeld).toHaveLength(2);
    assertNoActiveOverlap(contractRowsAfterHeld);

    // Parallel burst on contract-item (configId = null) with closePriorOpenEnded = false:
    // overlapping open-ended assignments with distinct starts -> strictly 1 succeeds, 3 fail cleanly.
    const noCfgBurst = await Promise.allSettled([
      assignContractItemPricingPolicy(db, tenant, {
        clientContractId: fixture.clientContractBId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: null,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '90.00',
        fixedCurrencyCode: 'USD',
        effectiveStart: '2026-11-01T00:00:00.000Z',
        closePriorOpenEnded: false,
      }),
      assignContractItemPricingPolicy(db, tenant, {
        clientContractId: fixture.clientContractBId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: null,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '91.00',
        fixedCurrencyCode: 'USD',
        effectiveStart: '2026-11-05T00:00:00.000Z',
        closePriorOpenEnded: false,
      }),
      assignContractItemPricingPolicy(db, tenant, {
        clientContractId: fixture.clientContractBId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: null,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '92.00',
        fixedCurrencyCode: 'USD',
        effectiveStart: '2026-11-10T00:00:00.000Z',
        closePriorOpenEnded: false,
      }),
      assignContractItemPricingPolicy(db, tenant, {
        clientContractId: fixture.clientContractBId,
        contractLineId: fixture.sharedContractLineId,
        serviceId: fixture.productId,
        configId: null,
        pricingOverrideMode: 'fixed_rate',
        fixedUnitPrice: '93.00',
        fixedCurrencyCode: 'USD',
        effectiveStart: '2026-11-15T00:00:00.000Z',
        closePriorOpenEnded: false,
      }),
    ]);
    expect(noCfgBurst.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const noCfgRejected = noCfgBurst.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(noCfgRejected).toHaveLength(3);
    for (const rejected of noCfgRejected) {
      expect(rejected.reason).toBeInstanceOf(MarketplacePricingError);
      expect((rejected.reason as MarketplacePricingError).code).toBe('overlapping_assignment');
    }

    const contractBRows = await listPricingPolicyAssignments(db, tenant, {
      scopeKind: 'contract_item',
      clientContractId: fixture.clientContractBId,
      contractLineId: fixture.sharedContractLineId,
      serviceId: fixture.productId,
      status: 'active',
    });
    expect(contractBRows).toHaveLength(1);
    assertNoActiveOverlap(contractBRows);
  });

  it('serializes concurrent createPricingPolicyVersion appends with FOR UPDATE, preserves prior versions, and maps 23505 to duplicate_conflict', async () => {
    const tenant = await createTenant(db, `ConcurrentVer MSP ${randomUUID().slice(0, 6)}`);

    const created = await createPricingPolicy(db, tenant, {
      policyKey: 'concurrent-version-policy',
      policyName: 'Concurrent Version Policy',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    const policyId = created.policy.policy_id;
    const v1Id = created.initialVersion!.policy_version_id;

    // 1. Deterministic held-transaction proof: trx1 locks policy row FOR UPDATE and inserts v2;
    //    concurrent caller blocks until trx1 commits and then cleanly receives version_number = 3.
    const verTrx1 = await db.transaction();
    let verTrx1Settled = false;
    try {
      const v2 = await createPricingPolicyVersion(verTrx1, tenant, {
        policyId,
        pricingMode: 'markup',
        rateDecimal: '0.22',
        currencyCode: 'USD',
        effectiveStart: '2026-02-01T00:00:00.000Z',
      });
      expect(v2.version_number).toBe(2);

      let v3SettledBeforeCommit = false;
      const v3Promise = createPricingPolicyVersion(db, tenant, {
        policyId,
        pricingMode: 'markup',
        rateDecimal: '0.24',
        currencyCode: 'USD',
        effectiveStart: '2026-03-01T00:00:00.000Z',
      }).finally(() => {
        if (!verTrx1Settled) {
          v3SettledBeforeCommit = true;
        }
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(v3SettledBeforeCommit).toBe(false);

      verTrx1Settled = true;
      await verTrx1.commit();

      const v3 = await v3Promise;
      expect(v3.version_number).toBe(3);
    } catch (err) {
      if (!verTrx1Settled) {
        await verTrx1.rollback().catch(() => undefined);
      }
      throw err;
    }

    // 2. Parallel burst of 6 concurrent appends: all 6 succeed with contiguous version numbers 4..9.
    const burst = await Promise.all(
      [4, 5, 6, 7, 8, 9].map((idx) =>
        createPricingPolicyVersion(db, tenant, {
          policyId,
          pricingMode: 'markup',
          rateDecimal: `0.${20 + idx}`,
          currencyCode: 'USD',
          effectiveStart: `2026-0${idx}-01T00:00:00.000Z`,
        })
      )
    );
    expect(burst.map((v) => v.version_number).sort((a, b) => a - b)).toEqual([4, 5, 6, 7, 8, 9]);

    // Prior v1 remains immutable.
    const allVersions = await listPricingPolicyVersions(db, tenant, policyId);
    expect(allVersions).toHaveLength(9);
    expect(allVersions[0].policy_version_id).toBe(v1Id);
    expect(allVersions[0].version_number).toBe(1);
    expect(allVersions[0].rate_decimal).toBe('0.200000');

    // 3. Explicit duplicate_conflict mapping for duplicate policyVersionId (pkey 23505).
    await expect(
      createPricingPolicyVersion(db, tenant, {
        policyId,
        policyVersionId: v1Id,
        pricingMode: 'markup',
        rateDecimal: '0.35',
        currencyCode: 'USD',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      })
    ).rejects.toMatchObject({
      name: 'MarketplacePricingError',
      code: 'duplicate_conflict',
    });

    // 4. Deterministic 23505 on marketplace_pricing_policy_versions_policy_num_ux (via a
    //    REPEATABLE READ snapshot racing with an out-of-band direct version insert) maps to
    //    MarketplacePricingError('duplicate_conflict') instead of leaking a raw PostgreSQL error.
    const rrTrx = await db.transaction({ isolationLevel: 'repeatable read' });
    try {
      // Pin the REPEATABLE READ snapshot before the out-of-band insert commits.
      await rrTrx.raw('SELECT 1');

      await marketplacePricingTables(db, tenant).policyVersions().insert({
        tenant,
        policy_id: policyId,
        version_number: 10,
        pricing_mode: 'markup',
        rate_decimal: '0.310000',
        repricing_timing: 'next_service_period_boundary',
        auto_apply: false,
        effective_start: '2026-10-15T00:00:00.000Z',
      });

      await expect(
        createPricingPolicyVersion(rrTrx, tenant, {
          policyId,
          pricingMode: 'markup',
          rateDecimal: '0.32',
          currencyCode: 'USD',
          effectiveStart: '2026-10-20T00:00:00.000Z',
        })
      ).rejects.toMatchObject({
        name: 'MarketplacePricingError',
        code: 'duplicate_conflict',
      });
    } finally {
      await rrTrx.rollback().catch(() => undefined);
    }
  });

  it('handles concurrent decision fingerprint collisions inside a caller-supplied transaction without aborting it, and treats costAuthorityOverride: null as inheriting configured authority', async () => {
    const tenant = await createTenant(db, `TxDecisionNullAuth MSP ${randomUUID().slice(0, 6)}`);
    const fixture = await seedPricingFixture(db, tenant, randomUUID().slice(0, 6));

    const offer = await upsertSupplierOffer(db, tenant, {
      offerKey: `tx-null-auth:${fixture.vendorId}:M365`,
      vendorId: fixture.vendorId,
      serviceId: fixture.productId,
      offerName: 'M365 Dual-Source Offer',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
      costAuthorityPolicy: 'provider_api',
    });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-01T01:00:00.000Z',
      sourceEvidenceRef: 'api:tx-null-auth',
      contentFingerprint: 'fp-tx-null-auth-api-80',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      sourceKind: 'csv_import',
      finality: 'estimated',
      unit: 'seat_month',
      currencyCode: 'USD',
      unitCost: '75.000000',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-02T01:00:00.000Z',
      sourceEvidenceRef: 'csv:tx-null-auth',
      contentFingerprint: 'fp-tx-null-auth-csv-75',
    });

    const policy = await createPricingPolicy(db, tenant, {
      policyKey: 'tx-null-auth-policy',
      policyName: '20% Markup (provider_api)',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.20',
        currencyCode: 'USD',
        unitOfMeasure: 'seat_month',
        costAuthorityPolicy: 'provider_api',
        effectiveStart: '2026-10-01T00:00:00.000Z',
      },
    });
    await assignProductPricingPolicy(db, tenant, {
      serviceId: fixture.productId,
      policyId: policy.policy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      costAuthorityPolicy: 'provider_api',
      effectiveStart: '2026-10-01T00:00:00.000Z',
    });

    // 1. costAuthorityOverride: null inherits assignment/policy/offer authority ('provider_api' -> $80 * 1.2 = $96.00)
    //    rather than suppressing it into ambiguous_cost_authority.
    const withNullOverride = await evaluateMarketplacePricing(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
      costAuthorityOverride: null,
      asOf: '2026-11-15T00:00:00.000Z',
      schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      persist: false,
    });
    expect(withNullOverride.costBasis?.governingSource).toBe('provider_api');
    expect(withNullOverride.computation?.sellUnitRateMinorUnits).toBe(9600);

    // Explicit string override still wins ('csv_import' -> $75 * 1.2 = $90.00).
    const withExplicitOverride = await evaluateMarketplacePricing(db, tenant, {
      scopeKind: 'product',
      serviceId: fixture.productId,
      costAuthorityOverride: 'csv_import',
      asOf: '2026-11-15T00:00:00.000Z',
      schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 1 } },
      persist: false,
    });
    expect(withExplicitOverride.costBasis?.governingSource).toBe('csv_import');
    expect(withExplicitOverride.computation?.sellUnitRateMinorUnits).toBe(9000);

    // 2. Concurrent identical decision inside a caller-supplied transaction:
    //    trx1 inserts the decision first (uncommitted); trx2 enters recordMarketplacePricingDecision
    //    and blocks on ON CONFLICT DO NOTHING until trx1 commits; trx2 must reuse trx1's decision
    //    WITHOUT aborting trx2 (subsequent queries + commit inside trx2 succeed).
    const evalInput = {
      scopeKind: 'product' as const,
      serviceId: fixture.productId,
      costAuthorityOverride: null,
      asOf: '2026-11-15T00:00:00.000Z',
      schedule: { billingCycle: 'monthly' as const, billingAnchor: { dayOfMonth: 1 } },
    };

    const trx1 = await db.transaction();
    const trx2 = await db.transaction();
    let trx1Done = false;
    let trx2Done = false;
    try {
      const first = await recordMarketplacePricingDecision(trx1, tenant, evalInput);
      expect(first.reusedExisting).toBe(false);
      expect(first.decision).not.toBeNull();

      let secondSettledBeforeCommit = false;
      const secondPromise = recordMarketplacePricingDecision(trx2, tenant, evalInput).finally(
        () => {
          if (!trx1Done) {
            secondSettledBeforeCommit = true;
          }
        }
      );

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(secondSettledBeforeCommit).toBe(false);

      trx1Done = true;
      await trx1.commit();

      const second = await secondPromise;
      expect(second.reusedExisting).toBe(true);
      expect(second.decision?.decision_id).toBe(first.decision!.decision_id);

      // Verify trx2 is NOT in an aborted state (25P02): another query + commit succeed.
      const stillAlive = await getPricingDecision(trx2, tenant, first.decision!.decision_id);
      expect(stillAlive?.decision_id).toBe(first.decision!.decision_id);
      trx2Done = true;
      await trx2.commit();
    } catch (err) {
      if (!trx1Done) await trx1.rollback().catch(() => undefined);
      if (!trx2Done) await trx2.rollback().catch(() => undefined);
      throw err;
    }
  });
});
