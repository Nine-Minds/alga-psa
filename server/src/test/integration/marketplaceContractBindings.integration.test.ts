import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// In server/vitest.config.ts `@enterprise` aliases to the CE stub (`packages/ee/src`)
// by default. Forward `@enterprise/lib/integrations/marketplace` to the real EE
// implementation (`@ee/...`) here so BillingEngine exercises the live EE hold gate
// against PostgreSQL just as it does in Next.js EE builds.
vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace')
);
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { BillingEngine } from '@alga-psa/billing/services';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceContractBindingError,
  applyIdentityPartitionResolver,
  assignContractItemPricingPolicy,
  closeContractItemBinding,
  createContractItemBinding,
  createPricingPolicy,
  evaluateClientBillingHoldsForPeriod,
  evaluateContractItemBillingHold,
  getContractItemBinding,
  insertMarketplaceConnection,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  listContractItemBindings,
  marketplaceContractBindingTables,
  marketplaceTables,
  reconcileClientBindingsForPeriod,
  reconcileContractItemBindingForPeriod,
  recordMarketplacePricingDecision,
  recordSupplierOfferCost,
  resolveEffectiveContractItemBindings,
  updateContractItemBindingStatus,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  type MarketplaceIdentityPartitionResolver,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import {
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
} from '../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T008 — Contract-item quantity-authority bindings, period reconciliation, and
 * dependent-only billing holds against real PostgreSQL + BillingEngine
 * (plan pl-1c2265e9, slice S8, features F020, F021, F024).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceContractBindings.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const MIGRATION_FILENAME = '20261218050000_create_marketplace_contract_bindings.cjs';
const S8_TABLE = 'marketplace_contract_item_bindings';

const FK_VIOLATION = '23503';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s8_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s8-migrations-')
  );
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    // Include EE migrations up through S8 so later slices' FKs never block S8's roundtrip test.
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

async function seedServiceTypeAndVendor(
  conn: Knex,
  tenant: string,
  suffix: string
): Promise<{ serviceTypeId: string; vendorId: string }> {
  const serviceTypeId = randomUUID();
  await tenantDb(conn, tenant).table('service_types').insert({
    id: serviceTypeId,
    tenant,
    name: `Marketplace SaaS ${suffix}`,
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

  return { serviceTypeId, vendorId };
}

async function seedBillableClient(
  conn: Knex,
  tenant: string,
  name: string,
  periodStart: string,
  periodEnd: string
): Promise<{ clientId: string; cycleId: string }> {
  const clientId = randomUUID();
  await tenantDb(conn, tenant).table('clients').insert({
    tenant,
    client_id: clientId,
    client_name: name,
    billing_cycle: 'monthly',
    is_tax_exempt: true,
    default_currency_code: 'USD',
    created_at: conn.fn.now(),
    updated_at: conn.fn.now(),
  });

  await tenantDb(conn, tenant).table('client_locations').insert({
    location_id: randomUUID(),
    tenant,
    client_id: clientId,
    location_name: 'Primary Billing',
    address_line1: '100 Main St',
    city: 'Austin',
    state_province: 'TX',
    postal_code: '78701',
    country_code: 'US',
    country_name: 'United States',
    email: `${clientId.slice(0, 8)}@billing.test`,
    is_default: true,
    is_billing_address: true,
    created_at: conn.fn.now(),
    updated_at: conn.fn.now(),
  });

  const fixture = { db: conn, tenantId: tenant, clientId } as any;
  await ensureDefaultBillingSettings(fixture);
  await ensureClientPlanBundlesTable(fixture);

  const cycleId = randomUUID();
  await seedBillingCycle(conn, tenant, {
    billing_cycle_id: cycleId,
    tenant,
    client_id: clientId,
    billing_cycle: 'monthly',
    effective_date: `${periodStart}T00:00:00Z`,
    period_start_date: `${periodStart}T00:00:00Z`,
    period_end_date: `${periodEnd}T00:00:00Z`,
    created_at: conn.fn.now(),
    updated_at: conn.fn.now(),
  });

  return { clientId, cycleId };
}

async function seedSharedTemplateFixture(
  conn: Knex,
  tenant: string,
  suffix: string
) {
  const { serviceTypeId, vendorId } = await seedServiceTypeAndVendor(conn, tenant, suffix);

  const product = await conn.transaction((trx) =>
    createProductCore(trx, tenant, {
      service_name: `M365 E3 Seat ${suffix}`,
      sku: `M365-E3-${suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 10000,
    })
  );

  const clientAId = await createClient(conn, tenant, `Client Alpha ${suffix}`);
  const clientBId = await createClient(conn, tenant, `Client Beta ${suffix}`);

  const sharedContractId = randomUUID();
  await tenantDb(conn, tenant).table('contracts').insert({
    tenant,
    contract_id: sharedContractId,
    contract_name: `Shared Template Contract ${suffix}`,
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
    contract_line_name: `Shared M365 Line ${suffix}`,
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
      end_date: '2027-01-01',
      renewal_cycle_end: '2027-01-01',
      is_active: true,
      status: 'pending',
    },
    {
      tenant,
      client_contract_id: clientContractBId,
      client_id: clientBId,
      contract_id: sharedContractId,
      start_date: '2026-01-01',
      end_date: '2027-01-01',
      renewal_cycle_end: '2027-01-01',
      is_active: true,
      status: 'pending',
    },
  ]);

  const procConn = await insertMarketplaceConnection(conn, tenant, {
    providerKey: 'synthetic-distributor',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Distributor Conn ${suffix}`,
    credentialSecretRefs: { client_secret: `ref-${suffix}` },
  });
  const consConn = await insertMarketplaceConnection(conn, tenant, {
    providerKey: 'synthetic-directory',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Directory Conn ${suffix}`,
    credentialSecretRefs: { api_token: `tok-${suffix}` },
  });

  const procSource = await insertMarketplaceSource(conn, tenant, {
    connectionId: procConn.connection_id,
    accountScope: `dist-acct-${suffix}`,
    providerNamespace: 'dist-ns',
    readerKind: 'procurement',
    streamKey: 'subscriptions',
    feedMode: 'snapshot',
  });
  const consSource = await insertMarketplaceSource(conn, tenant, {
    connectionId: consConn.connection_id,
    accountScope: `dir-tenant-${suffix}`,
    providerNamespace: 'entra-ns',
    readerKind: 'consumption',
    streamKey: 'assignments',
    feedMode: 'snapshot',
  });

  const poolIdentity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: consConn.connection_id,
    accountScope: `dir-tenant-${suffix}`,
    providerNamespace: 'entra-ns',
    entityFamily: 'pool',
    externalId: `pool-m365-${suffix}`,
  });

  const poolMapping = await upsertPoolMapping(conn, tenant, {
    connectionId: consConn.connection_id,
    externalIdentityId: poolIdentity.identity_id,
    serviceId: product.serviceId,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    resolvedBy: 'ops-test',
  });

  const offer1 = await upsertSupplierOffer(conn, tenant, {
    vendorId,
    serviceId: product.serviceId,
    offerKey: `offer-1-${suffix}`,
    offerName: `Offer 1 Annual ${suffix}`,
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    costAuthorityPolicy: 'provider_api',
  });
  const offer2 = await upsertSupplierOffer(conn, tenant, {
    vendorId,
    serviceId: product.serviceId,
    offerKey: `offer-2-${suffix}`,
    offerName: `Offer 2 Monthly ${suffix}`,
    billingTerm: 'monthly',
    commitmentTerm: 'monthly',
    costAuthorityPolicy: 'provider_api',
  });

  const sub1Identity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: procConn.connection_id,
    accountScope: `dist-acct-${suffix}`,
    providerNamespace: 'dist-ns',
    entityFamily: 'subscription_term',
    externalId: `sub-1-${suffix}`,
  });
  const sub2Identity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: procConn.connection_id,
    accountScope: `dist-acct-${suffix}`,
    providerNamespace: 'dist-ns',
    entityFamily: 'subscription_term',
    externalId: `sub-2-${suffix}`,
  });

  const sub1Mapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: procConn.connection_id,
    externalIdentityId: sub1Identity.identity_id,
    serviceId: product.serviceId,
    supplierOfferId: offer1.supplier_offer_id,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    resolvedBy: 'ops-test',
  });
  const sub2Mapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: procConn.connection_id,
    externalIdentityId: sub2Identity.identity_id,
    serviceId: product.serviceId,
    supplierOfferId: offer2.supplier_offer_id,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'monthly',
    resolvedBy: 'ops-test',
  });

  await linkSubscriptionToPool(conn, tenant, {
    poolSubjectMappingId: poolMapping.subject_mapping_id,
    subscriptionSubjectMappingId: sub1Mapping.subject_mapping_id,
    unitOfMeasure: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
  });
  await linkSubscriptionToPool(conn, tenant, {
    poolSubjectMappingId: poolMapping.subject_mapping_id,
    subscriptionSubjectMappingId: sub2Mapping.subject_mapping_id,
    unitOfMeasure: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
  });

  return {
    serviceTypeId,
    vendorId,
    productId: product.serviceId,
    clientAId,
    clientBId,
    sharedContractId,
    sharedContractLineId,
    sharedConfigId,
    clientContractAId,
    clientContractBId,
    procConn,
    consConn,
    procSource,
    consSource,
    poolIdentity,
    poolMapping,
    offer1,
    offer2,
    sub1Identity,
    sub2Identity,
    sub1Mapping,
    sub2Mapping,
  };
}

describeDb('Marketplace contract bindings, reconciliation & billing holds S8 (T008, real PostgreSQL)', () => {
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
      await admin.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.destroy();
      if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
        fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  it('migrates cleanly on a populated DB (down -> populate -> up -> down -> up), enforces cross-tenant/cross-contract FKs, and rejects overlapping active bindings under concurrency', async () => {
    const req = createRequire(__filename);
    const migration = req(path.join(repoRoot, 'ee/server/migrations', MIGRATION_FILENAME));

    // 1. Roll back S8 migration
    await migration.down(db);
    expect(await db.schema.hasTable(S8_TABLE)).toBe(false);

    // 2. Populate parent tables on pre-S8 DB
    const tenantA = await createTenant(db, 'S8 Roundtrip Tenant A');
    const tenantB = await createTenant(db, 'S8 Roundtrip Tenant B');
    const fxA = await seedSharedTemplateFixture(db, tenantA, 'rt-a');
    const fxB = await seedSharedTemplateFixture(db, tenantB, 'rt-b');

    // 3. Apply S8 migration on populated DB, verify roundtrip down -> up
    await migration.up(db);
    expect(await db.schema.hasTable(S8_TABLE)).toBe(true);
    await migration.down(db);
    expect(await db.schema.hasTable(S8_TABLE)).toBe(false);
    await migration.up(db);
    expect(await db.schema.hasTable(S8_TABLE)).toBe(true);

    // 4. Cross-tenant FK rejection (SQLSTATE 23503)
    await expect(
      marketplaceContractBindingTables(db, tenantB).bindings().insert({
        tenant: tenantB,
        client_contract_id: fxA.clientContractAId, // belongs to tenantA!
        contract_line_id: fxB.sharedContractLineId,
        service_id: fxB.productId,
        config_id: fxB.sharedConfigId,
        subject_mapping_id: fxB.poolMapping.subject_mapping_id,
        supplier_offer_id: null,
        cost_authority_policy: null,
        quantity_authority: 'assigned',
        measure: 'assigned_seats',
        unit_of_measure: 'seat',
        stale_after_ms: null,
        effective_start: '2026-01-01T00:00:00.000Z',
        effective_end: null,
        status: 'active',
        bound_by: 'test',
        binding_note: null,
        metadata: '{}' as unknown as Record<string, unknown>,
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // 5. Cross-contract line mismatch validation
    const otherContractId = randomUUID();
    const otherLineId = randomUUID();
    await tenantDb(db, tenantA).table('contracts').insert({
      tenant: tenantA,
      contract_id: otherContractId,
      contract_name: 'Unrelated Contract',
      billing_frequency: 'monthly',
      is_active: true,
      status: 'active',
      currency_code: 'USD',
    });
    await tenantDb(db, tenantA).table('contract_lines').insert({
      tenant: tenantA,
      contract_line_id: otherLineId,
      contract_line_name: 'Unrelated Line',
      billing_frequency: 'monthly',
      contract_id: otherContractId,
      is_active: true,
    });
    await expect(
      createContractItemBinding(db, tenantA, {
        clientContractId: fxA.clientContractAId,
        contractLineId: otherLineId,
        serviceId: fxA.productId,
        subjectMappingId: fxA.poolMapping.subject_mapping_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'invalid_contract_item' });

    // 6. Contiguous handoff [2026-01-01, 2026-02-01) -> [2026-02-01, null) succeeds
    const first = await createContractItemBinding(db, tenantA, {
      clientContractId: fxA.clientContractAId,
      contractLineId: fxA.sharedContractLineId,
      serviceId: fxA.productId,
      configId: fxA.sharedConfigId,
      subjectMappingId: fxA.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      boundBy: 'ops',
    });
    const second = await createContractItemBinding(db, tenantA, {
      clientContractId: fxA.clientContractAId,
      contractLineId: fxA.sharedContractLineId,
      serviceId: fxA.productId,
      configId: fxA.sharedConfigId,
      subjectMappingId: fxA.poolMapping.subject_mapping_id,
      quantityAuthority: 'procured',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-02-01T00:00:00.000Z',
      effectiveEnd: null,
      boundBy: 'ops',
    });
    expect(await getContractItemBinding(db, tenantA, first.binding_id)).not.toBeNull();
    expect(await getContractItemBinding(db, tenantA, second.binding_id)).not.toBeNull();

    // 7. Sequential overlap rejected with overlapping_authority
    await expect(
      createContractItemBinding(db, tenantA, {
        clientContractId: fxA.clientContractAId,
        contractLineId: fxA.sharedContractLineId,
        serviceId: fxA.productId,
        configId: fxA.sharedConfigId,
        subjectMappingId: fxA.poolMapping.subject_mapping_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-15T00:00:00.000Z',
        effectiveEnd: '2026-02-15T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'overlapping_authority' });

    // 8. Concurrent overlapping writes on the same scope serialize: exactly 1 succeeds, 1 rejects with overlapping_authority
    const raceResults = await Promise.allSettled([
      createContractItemBinding(db, tenantB, {
        clientContractId: fxB.clientContractAId,
        contractLineId: fxB.sharedContractLineId,
        serviceId: fxB.productId,
        configId: fxB.sharedConfigId,
        subjectMappingId: fxB.poolMapping.subject_mapping_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-03-01T00:00:00.000Z',
        effectiveEnd: '2026-04-01T00:00:00.000Z',
      }),
      createContractItemBinding(db, tenantB, {
        clientContractId: fxB.clientContractAId,
        contractLineId: fxB.sharedContractLineId,
        serviceId: fxB.productId,
        configId: fxB.sharedConfigId,
        subjectMappingId: fxB.poolMapping.subject_mapping_id,
        quantityAuthority: 'procured',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-03-10T00:00:00.000Z',
        effectiveEnd: '2026-04-10T00:00:00.000Z',
      }),
    ]);

    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(MarketplaceContractBindingError);
    expect((rejected[0].reason as MarketplaceContractBindingError).code).toBe(
      'overlapping_authority'
    );

    // Close + status lifecycle sanity
    const closed = await closeContractItemBinding(db, tenantA, {
      bindingId: second.binding_id,
      effectiveEnd: '2026-03-01T00:00:00.000Z',
    });
    expect(new Date(closed.effective_end!).toISOString()).toBe('2026-03-01T00:00:00.000Z');
    const archived = await updateContractItemBindingStatus(db, tenantA, {
      bindingId: closed.binding_id,
      status: 'archived',
    });
    expect(archived.status).toBe('archived');
  });

  it('isolates independent bindings per client_contract_id when two clients share the same contract template/line', async () => {
    const tenant = await createTenant(db, 'S8 Template Isolation Tenant');
    const fx = await seedSharedTemplateFixture(db, tenant, 'iso');

    const bindingA = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const bindingB = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractBId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const listA = await listContractItemBindings(db, tenant, { clientId: fx.clientAId });
    const listB = await listContractItemBindings(db, tenant, { clientId: fx.clientBId });
    expect(listA.map((b) => b.binding_id)).toEqual([bindingA.binding_id]);
    expect(listA[0].quantity_authority).toBe('assigned');
    expect(listB.map((b) => b.binding_id)).toEqual([bindingB.binding_id]);
    expect(listB[0].quantity_authority).toBe('contracted');

    const effA = await resolveEffectiveContractItemBindings(db, tenant, {
      clientId: fx.clientAId,
      asOf: '2026-01-15T00:00:00.000Z',
    });
    expect(effA.bindings).toHaveLength(1);
    expect(effA.bindings[0].client_contract_id).toBe(fx.clientContractAId);
    expect(effA.hasOverlappingAuthority).toBe(false);
  });

  it('reconciles a multi-offer shared pool (40 procured, 36 assigned -> 4 expected unused capacity) and classifies billed variances and over-allocation as actionable (F021)', async () => {
    const tenant = await createTenant(db, 'S8 Pool Reconciliation Tenant');
    const fx = await seedSharedTemplateFixture(db, tenant, 'recon');

    // Fund pool via two separate procurement subscriptions: 25 + 15 = 40 seats (no double counting)
    await insertMarketplaceObservationDeduplicated(db, tenant, {
      connectionId: fx.procConn.connection_id,
      sourceId: fx.procSource.source_id,
      identityId: fx.sub1Identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '25.000000',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'dist-sub1:jan',
      sourceRevision: 'rev-1',
      contentFingerprint: 'fp-sub1-jan',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await insertMarketplaceObservationDeduplicated(db, tenant, {
      connectionId: fx.procConn.connection_id,
      sourceId: fx.procSource.source_id,
      identityId: fx.sub2Identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '15.000000',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'dist-sub2:jan',
      sourceRevision: 'rev-1',
      contentFingerprint: 'fp-sub2-jan',
      valueStatus: 'present',
      completeness: 'complete',
    });

    // Allocate 36 seats across Client A (20) and Client B (16) -> 4 unused seats remain at pool scope
    const resolver: MarketplaceIdentityPartitionResolver = {
      resolverKey: 'synthetic-directory-partition',
      resolvePartition: (req) =>
        req.subjects.map((subj) => ({
          allocationSubjectKey: subj.allocationSubjectKey,
          status: 'unique',
          clientId: subj.allocationSubjectKey.startsWith('alpha-')
            ? fx.clientAId
            : fx.clientBId,
          confidence: { score: '1.0000', level: 'high' },
        })),
    };

    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      resolver,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T02:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: 'alpha-group',
          quantity: '20.000000',
          unit: 'seat',
          sourceEvidenceRef: 'entra:alpha-20',
        },
        {
          allocationSubjectKey: 'beta-group',
          quantity: '16.000000',
          unit: 'seat',
          sourceEvidenceRef: 'entra:beta-16',
        },
      ],
    });

    // Seed billed invoice for Client A matching 20 seats (in sync with assigned=20 and contracted=20)
    const invAId = randomUUID();
    const itemAId = randomUUID();
    await tenantDb(db, tenant).table('invoices').insert({
      tenant,
      invoice_id: invAId,
      invoice_number: 'INV-S8-ALPHA-001',
      invoice_date: '2026-01-31T00:00:00.000Z',
      due_date: '2026-02-28T00:00:00.000Z',
      total_amount: 200000,
      status: 'sent',
      billing_period_start: '2026-01-01',
      billing_period_end: '2026-02-01',
      subtotal: 200000,
      tax: 0,
      is_manual: false,
      is_prepayment: false,
      client_id: fx.clientAId,
      currency_code: 'USD',
      invoice_type: 'standard',
      client_contract_id: fx.clientContractAId,
    });
    await tenantDb(db, tenant).table('invoice_charges').insert({
      tenant,
      item_id: itemAId,
      invoice_id: invAId,
      service_id: fx.productId,
      description: 'M365 E3 Seats',
      quantity: 20,
      unit_price: 10000,
      total_price: 200000,
      tax_rate: 0,
      is_manual: false,
      is_manual_credit: false,
      client_contract_id: fx.clientContractAId,
    });
    await tenantDb(db, tenant).table('invoice_charge_details').insert({
      tenant,
      item_detail_id: randomUUID(),
      item_id: itemAId,
      service_id: fx.productId,
      config_id: fx.sharedConfigId,
      quantity: 20,
      rate: 10000,
      service_period_start: '2026-01-01',
      service_period_end: '2026-01-31',
      billing_timing: 'arrears',
    });

    const bindingA = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const reconA = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: bindingA.binding_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    expect(reconA.procuredQuantity).toBe('40.000000');
    expect(reconA.poolTotalAssignedQuantity).toBe('36.000000');
    expect(reconA.poolResidualQuantity).toBe('4.000000');
    expect(reconA.assignedQuantity).toBe('20.000000');
    expect(reconA.contractedQuantity).toBe('20.000000');
    expect(reconA.billedQuantity).toBe('20.000000');
    expect(reconA.quantityDeltaFromContracted).toBe('0.000000');
    expect(reconA.quantityDeltaFromBilled).toBe('0.000000');
    expect(reconA.outcomeCategory).toBe('expected_unused_capacity');
    expect(reconA.actionableVariances).toEqual([]);
    expect(reconA.expectedVariances.map((v) => v.code)).toEqual([
      'expected_pool_residual',
    ]);
    expect(reconA.holdDecision.isHeld).toBe(false);
    expect(reconA.holdDecision.eligibleForBilling).toBe(true);

    // Client B has 16 assigned vs 20 contracted (shared template config) and 14 billed -> actionable billed_quantity_variance
    const invBId = randomUUID();
    const itemBId = randomUUID();
    await tenantDb(db, tenant).table('invoices').insert({
      tenant,
      invoice_id: invBId,
      invoice_number: 'INV-S8-BETA-001',
      invoice_date: '2026-01-31T00:00:00.000Z',
      due_date: '2026-02-28T00:00:00.000Z',
      total_amount: 140000,
      status: 'draft',
      billing_period_start: '2026-01-01',
      billing_period_end: '2026-02-01',
      subtotal: 140000,
      tax: 0,
      is_manual: false,
      is_prepayment: false,
      client_id: fx.clientBId,
      currency_code: 'USD',
      invoice_type: 'standard',
      client_contract_id: fx.clientContractBId,
    });
    await tenantDb(db, tenant).table('invoice_charges').insert({
      tenant,
      item_id: itemBId,
      invoice_id: invBId,
      service_id: fx.productId,
      description: 'M365 E3 Seats',
      quantity: 14,
      unit_price: 10000,
      total_price: 140000,
      tax_rate: 0,
      is_manual: false,
      is_manual_credit: false,
      client_contract_id: fx.clientContractBId,
    });
    await tenantDb(db, tenant).table('invoice_charge_details').insert({
      tenant,
      item_detail_id: randomUUID(),
      item_id: itemBId,
      service_id: fx.productId,
      config_id: fx.sharedConfigId,
      quantity: 14,
      rate: 10000,
      service_period_start: '2026-01-01',
      service_period_end: '2026-01-31',
      billing_timing: 'arrears',
    });

    const bindingB = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractBId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const reconB = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: bindingB.binding_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    expect(reconB.outcomeCategory).toBe('actionable_variance');
    expect(reconB.assignedQuantity).toBe('16.000000');
    expect(reconB.billedQuantity).toBe('14.000000');
    expect(reconB.proposedQuantity).toBe('16.000000');
    expect(reconB.quantityDeltaFromBilled).toBe('2.000000');
    expect(reconB.quantityDeltaFromContracted).toBe('-4.000000');
    expect(reconB.actionableVariances.map((v) => v.code)).toContain(
      'billed_quantity_variance'
    );

    // Over-allocation scenario: push pool assignments to 45 > 40 procured
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      resolver,
      effectiveAt: '2026-01-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-15T02:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: 'alpha-overflow',
          quantity: '9.000000',
          unit: 'seat',
          sourceEvidenceRef: 'entra:alpha-overflow-9',
        },
      ],
    });

    const reconOver = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: bindingA.binding_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    expect(reconOver.poolTotalAssignedQuantity).toBe('45.000000');
    expect(reconOver.poolOverAllocatedQuantity).toBe('5.000000');
    expect(reconOver.actionableVariances.map((v) => v.code)).toEqual(
      expect.arrayContaining(['over_allocated', 'billed_quantity_variance'])
    );
  });

  it('T008 end-to-end: holds only dependent assigned/derived-priced item on missing price evidence + duplicate identity claims + stale evidence while cost_only fixed bundle and unrelated items bill normally via BillingEngine', async () => {
    const prevEdition = process.env.EDITION;
    process.env.EDITION = 'enterprise';

    try {
      const tenant = await createTenant(db, 'S8 T008 BillingEngine Tenant');
      const { serviceTypeId, vendorId } = await seedServiceTypeAndVendor(
        db,
        tenant,
        't008'
      );

      // Products:
      // 1. Fixed Bundle product (bound with quantity_authority = 'cost_only')
      // 2. M365 Assignment-Priced product (bound with quantity_authority = 'assigned' + 20% markup policy)
      // 3. Unrelated Support Add-on product (unbound, bills normally on Client A)
      // 4. Client C unrelated product (unbound, bills normally on Client C)
      const [bundleProd, assignedProd, unrelatedProd, clientCProd] =
        await db.transaction(async (trx) => {
          const p1 = await createProductCore(trx, tenant, {
            service_name: 'Managed Workplace Fixed Bundle',
            sku: 'MW-BUNDLE-T008',
            custom_service_type_id: serviceTypeId,
            cost_currency: 'USD',
            currency_code: 'USD',
            default_rate: 150000,
          });
          const p2 = await createProductCore(trx, tenant, {
            service_name: 'M365 E3 Assignment Seat',
            sku: 'M365-E3-T008',
            custom_service_type_id: serviceTypeId,
            cost_currency: 'USD',
            currency_code: 'USD',
            default_rate: 10000,
          });
          const p3 = await createProductCore(trx, tenant, {
            service_name: 'Email Archiving Addon',
            sku: 'ARCHIVE-T008',
            custom_service_type_id: serviceTypeId,
            cost_currency: 'USD',
            currency_code: 'USD',
            default_rate: 5000,
          });
          const p4 = await createProductCore(trx, tenant, {
            service_name: 'Endpoint Backup Seat',
            sku: 'BACKUP-T008',
            custom_service_type_id: serviceTypeId,
            cost_currency: 'USD',
            currency_code: 'USD',
            default_rate: 3000,
          });
          return [p1, p2, p3, p4];
        });

      // Seed active USD service_prices for BillingEngine
      await tenantDb(db, tenant).table('service_prices').insert([
        {
          tenant,
          price_id: randomUUID(),
          service_id: bundleProd.serviceId,
          currency_code: 'USD',
          rate: 150000,
          effective_date: '2025-01-01',
          display_order: 0,
          is_retired: false,
        },
        {
          tenant,
          price_id: randomUUID(),
          service_id: assignedProd.serviceId,
          currency_code: 'USD',
          rate: 10000,
          effective_date: '2025-01-01',
          display_order: 0,
          is_retired: false,
        },
        {
          tenant,
          price_id: randomUUID(),
          service_id: unrelatedProd.serviceId,
          currency_code: 'USD',
          rate: 5000,
          effective_date: '2025-01-01',
          display_order: 0,
          is_retired: false,
        },
        {
          tenant,
          price_id: randomUUID(),
          service_id: clientCProd.serviceId,
          currency_code: 'USD',
          rate: 3000,
          effective_date: '2025-01-01',
          display_order: 0,
          is_retired: false,
        },
      ]);

      const PERIOD_START_DATE = '2026-01-01';
      const PERIOD_END_DATE = '2026-02-01';
      const PERIOD_START_ISO = '2026-01-01T00:00:00.000Z';
      const PERIOD_END_ISO = '2026-02-01T00:00:00.000Z';

      const clientA = await seedBillableClient(
        db,
        tenant,
        'Client A (Bound + Fixed Bundle + Unrelated)',
        PERIOD_START_DATE,
        PERIOD_END_DATE
      );
      const clientBId = await createClient(db, tenant, 'Client B (Conflicting Candidate)');
      const clientC = await seedBillableClient(
        db,
        tenant,
        'Client C (Unaffected)',
        PERIOD_START_DATE,
        PERIOD_END_DATE
      );

      // Client A contract with 2 lines:
      // - Line 1 (Fixed): bundleProd ($1,500.00 flat bundle) -> bound as `cost_only`
      // - Line 2 (Product): assignedProd (20 seats × $100) + unrelatedProd (5 seats × $50)
      const contractAId = randomUUID();
      await tenantDb(db, tenant).table('contracts').insert({
        tenant,
        contract_id: contractAId,
        contract_name: 'Client A Master Agreement',
        billing_frequency: 'monthly',
        is_active: true,
        status: 'active',
        is_template: false,
        currency_code: 'USD',
        owner_client_id: clientA.clientId,
      });
      const clientContractAId = randomUUID();
      await tenantDb(db, tenant).table('client_contracts').insert({
        tenant,
        client_contract_id: clientContractAId,
        client_id: clientA.clientId,
        contract_id: contractAId,
        start_date: '2025-12-01',
        end_date: null,
        is_active: true,
        status: 'pending',
      });

      const bundleLineId = randomUUID();
      const bundleConfigId = randomUUID();
      await tenantDb(db, tenant).table('contract_lines').insert({
        tenant,
        contract_line_id: bundleLineId,
        contract_line_name: 'Managed Workplace Bundle',
        contract_line_type: 'Fixed',
        billing_frequency: 'monthly',
        contract_id: contractAId,
        is_active: true,
        custom_rate: 150000,
        billing_timing: 'arrears',
        enable_proration: false,
        billing_cycle_alignment: 'start',
        cadence_owner: 'client',
      });
      await tenantDb(db, tenant).table('contract_line_services').insert({
        tenant,
        contract_line_id: bundleLineId,
        service_id: bundleProd.serviceId,
        quantity: 1,
        custom_rate: 150000,
      });
      await tenantDb(db, tenant).table('contract_line_service_configuration').insert({
        tenant,
        config_id: bundleConfigId,
        contract_line_id: bundleLineId,
        service_id: bundleProd.serviceId,
        configuration_type: 'fixed',
        quantity: 1,
        custom_rate: null,
      });
      await tenantDb(db, tenant).table('contract_line_service_fixed_config').insert({
        tenant,
        config_id: bundleConfigId,
        base_rate: 1500,
        pricing_basis: 'bundle',
        rate_provenance: 'custom',
        base_rate_basis: 'share',
      });

      const productsLineId = randomUUID();
      const assignedConfigId = randomUUID();
      const unrelatedConfigId = randomUUID();
      await tenantDb(db, tenant).table('contract_lines').insert({
        tenant,
        contract_line_id: productsLineId,
        contract_line_name: 'Cloud Products Line',
        contract_line_type: 'Fixed',
        billing_frequency: 'monthly',
        contract_id: contractAId,
        is_active: true,
        billing_timing: 'arrears',
        enable_proration: false,
        billing_cycle_alignment: 'start',
        cadence_owner: 'client',
      });
      await tenantDb(db, tenant).table('contract_line_services').insert([
        {
          tenant,
          contract_line_id: productsLineId,
          service_id: assignedProd.serviceId,
          quantity: 20,
          custom_rate: null,
        },
        {
          tenant,
          contract_line_id: productsLineId,
          service_id: unrelatedProd.serviceId,
          quantity: 5,
          custom_rate: null,
        },
      ]);
      await tenantDb(db, tenant).table('contract_line_service_configuration').insert([
        {
          tenant,
          config_id: assignedConfigId,
          contract_line_id: productsLineId,
          service_id: assignedProd.serviceId,
          configuration_type: 'fixed',
          quantity: 20,
          custom_rate: null,
        },
        {
          tenant,
          config_id: unrelatedConfigId,
          contract_line_id: productsLineId,
          service_id: unrelatedProd.serviceId,
          configuration_type: 'fixed',
          quantity: 5,
          custom_rate: null,
        },
      ]);

      // Client C contract (completely unaffected)
      const contractCId = randomUUID();
      const clientContractCId = randomUUID();
      const clientCLineId = randomUUID();
      const clientCConfigId = randomUUID();
      await tenantDb(db, tenant).table('contracts').insert({
        tenant,
        contract_id: contractCId,
        contract_name: 'Client C Standard Agreement',
        billing_frequency: 'monthly',
        is_active: true,
        status: 'active',
        is_template: false,
        currency_code: 'USD',
        owner_client_id: clientC.clientId,
      });
      await tenantDb(db, tenant).table('client_contracts').insert({
        tenant,
        client_contract_id: clientContractCId,
        client_id: clientC.clientId,
        contract_id: contractCId,
        start_date: '2025-12-01',
        end_date: null,
        is_active: true,
        status: 'pending',
      });
      await tenantDb(db, tenant).table('contract_lines').insert({
        tenant,
        contract_line_id: clientCLineId,
        contract_line_name: 'Client C Backup Line',
        contract_line_type: 'Fixed',
        billing_frequency: 'monthly',
        contract_id: contractCId,
        is_active: true,
        billing_timing: 'arrears',
        enable_proration: false,
        billing_cycle_alignment: 'start',
        cadence_owner: 'client',
      });
      await tenantDb(db, tenant).table('contract_line_services').insert({
        tenant,
        contract_line_id: clientCLineId,
        service_id: clientCProd.serviceId,
        quantity: 10,
        custom_rate: null,
      });
      await tenantDb(db, tenant).table('contract_line_service_configuration').insert({
        tenant,
        config_id: clientCConfigId,
        contract_line_id: clientCLineId,
        service_id: clientCProd.serviceId,
        configuration_type: 'fixed',
        quantity: 10,
        custom_rate: null,
      });

      // Marketplace connections, offers, pool, and S6 derived markup pricing policy
      const procConn = await insertMarketplaceConnection(db, tenant, {
        providerKey: 'synthetic-distributor',
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: 'T008 Distributor',
        credentialSecretRefs: { client_secret: 't008-sec' },
      });
      const consConn = await insertMarketplaceConnection(db, tenant, {
        providerKey: 'synthetic-directory',
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: 'T008 Directory',
        credentialSecretRefs: { api_token: 't008-tok' },
      });
      const procSource = await insertMarketplaceSource(db, tenant, {
        connectionId: procConn.connection_id,
        accountScope: 't008-dist',
        providerNamespace: 'dist',
        readerKind: 'procurement',
        streamKey: 'subscriptions',
        feedMode: 'snapshot',
      });
      const consSource = await insertMarketplaceSource(db, tenant, {
        connectionId: consConn.connection_id,
        accountScope: 't008-dir',
        providerNamespace: 'entra',
        readerKind: 'consumption',
        streamKey: 'assignments',
        feedMode: 'snapshot',
      });

      const bundleOffer = await upsertSupplierOffer(db, tenant, {
        vendorId,
        serviceId: bundleProd.serviceId,
        offerKey: 't008-bundle-offer',
        offerName: 'Bundle Wholesale Offer (Missing Cost)',
        costAuthorityPolicy: 'provider_api',
      });
      const assignedOffer = await upsertSupplierOffer(db, tenant, {
        vendorId,
        serviceId: assignedProd.serviceId,
        offerKey: 't008-m365-offer',
        offerName: 'M365 E3 Wholesale Offer',
        costAuthorityPolicy: 'provider_api',
      });

      // Record a PRIOR December cost (ended 2026-01-01) and a persisted S6 decision as last-good price evidence,
      // while OMITTING any cost entry covering January 2026!
      await recordSupplierOfferCost(db, tenant, {
        supplierOfferId: assignedOffer.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '80.000000',
        currencyCode: 'USD',
        unit: 'seat',
        effectiveStart: '2025-12-01T00:00:00.000Z',
        effectiveEnd: '2026-01-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2025-12-01T00:00:00.000Z',
        sourceEvidenceRef: 'dist-cost:dec-2025',
        contentFingerprint: 'fp-t008-dec-cost-80',
      });

      const { policy } = await createPricingPolicy(db, tenant, {
        policyKey: 't008-markup-20',
        policyName: 'T008 20% Markup',
        initialVersion: {
          pricingMode: 'markup',
          rateDecimal: '0.200000',
          currencyCode: 'USD',
          unitOfMeasure: 'seat',
          costAuthorityPolicy: 'provider_api',
          effectiveStart: '2025-12-01T00:00:00.000Z',
        },
      });
      await assignContractItemPricingPolicy(db, tenant, {
        clientContractId: clientContractAId,
        contractLineId: productsLineId,
        serviceId: assignedProd.serviceId,
        configId: assignedConfigId,
        pricingOverrideMode: 'policy',
        policyId: policy.policy_id,
        supplierOfferId: assignedOffer.supplier_offer_id,
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });

      // Persist December's valid pricing decision so `lastGoodEvidence.price` is populated in January
      await recordMarketplacePricingDecision(db, tenant, {
        scopeKind: 'contract_item',
        serviceId: assignedProd.serviceId,
        clientContractId: clientContractAId,
        contractLineId: productsLineId,
        configId: assignedConfigId,
        asOf: '2025-12-15T00:00:00.000Z',
        targetCurrencyCode: 'USD',
        expectedUnitOfMeasure: 'seat',
        schedule: { servicePeriodBoundaries: ['2025-12-01', '2026-01-01'] },
      });

      // Shared pool with valid unique shares + a DUPLICATE/CONFLICTING identity claim involving Client A & Client B
      const poolIdentity = await upsertMarketplaceExternalIdentity(db, tenant, {
        connectionId: consConn.connection_id,
        accountScope: 't008-dir',
        providerNamespace: 'entra',
        entityFamily: 'pool',
        externalId: 't008-m365-pool',
      });
      const poolMapping = await upsertPoolMapping(db, tenant, {
        connectionId: consConn.connection_id,
        externalIdentityId: poolIdentity.identity_id,
        serviceId: assignedProd.serviceId,
        unitOfMeasure: 'seat',
        resolvedBy: 'ops',
      });

      const subIdentity = await upsertMarketplaceExternalIdentity(db, tenant, {
        connectionId: procConn.connection_id,
        accountScope: 't008-dist',
        providerNamespace: 'dist',
        entityFamily: 'subscription_term',
        externalId: 't008-m365-sub',
      });
      const subMapping = await upsertSubscriptionMapping(db, tenant, {
        connectionId: procConn.connection_id,
        externalIdentityId: subIdentity.identity_id,
        serviceId: assignedProd.serviceId,
        supplierOfferId: assignedOffer.supplier_offer_id,
        unitOfMeasure: 'seat',
        resolvedBy: 'ops',
      });
      await linkSubscriptionToPool(db, tenant, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        subscriptionSubjectMappingId: subMapping.subject_mapping_id,
        unitOfMeasure: 'seat',
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });

      // Record an earlier valid observation and then a stale observation on a separate subscription
      // to verify stale-evidence lastGoodEvidence retention as well.
      await insertMarketplaceObservationDeduplicated(db, tenant, {
        connectionId: procConn.connection_id,
        sourceId: procSource.source_id,
        identityId: subIdentity.identity_id,
        entityFamily: 'subscription_term',
        measure: 'purchased_seats',
        unit: 'seat',
        quantityValue: '30.000000',
        effectiveAt: '2025-12-15T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2025-12-15T01:00:00.000Z',
        sourceEvidenceRef: 'dist:dec-30',
        sourceRevision: 'dec-1',
        contentFingerprint: 'fp-t008-dec-30',
        valueStatus: 'present',
        completeness: 'complete',
      });

      // Also record an earlier good pool observation for lastGoodQuantity retention
      await insertMarketplaceObservationDeduplicated(db, tenant, {
        connectionId: consConn.connection_id,
        sourceId: consSource.source_id,
        identityId: poolIdentity.identity_id,
        entityFamily: 'pool',
        measure: 'assigned_seats',
        unit: 'seat',
        quantityValue: '20.000000',
        effectiveAt: '2025-12-15T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2025-12-15T01:00:00.000Z',
        sourceEvidenceRef: 'entra:dec-20',
        sourceRevision: 'dec-1',
        contentFingerprint: 'fp-t008-pool-dec-20',
        valueStatus: 'present',
        completeness: 'complete',
      });

      const conflictResolver: MarketplaceIdentityPartitionResolver = {
        resolverKey: 't008-conflict-resolver',
        resolvePartition: (req) =>
          req.subjects.map((subj) =>
            subj.allocationSubjectKey === 'ambiguous-user@shared.test'
              ? {
                  allocationSubjectKey: subj.allocationSubjectKey,
                  status: 'conflicting',
                  clientId: null,
                  candidateClientIds: [clientA.clientId, clientBId],
                  isHeld: true,
                  reasonCode: 'duplicate_identity_claim',
                  reasonDetail: 'User matched both Client A and Client B partitions.',
                }
              : {
                  allocationSubjectKey: subj.allocationSubjectKey,
                  status: 'unique',
                  clientId: clientA.clientId,
                  confidence: { score: '1.0000', level: 'high' },
                }
          ),
      };

      await applyIdentityPartitionResolver(db, tenant, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        resolver: conflictResolver,
        effectiveAt: PERIOD_START_ISO,
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-02T00:00:00.000Z',
        subjects: [
          {
            allocationSubjectKey: 'alpha-valid-users',
            quantity: '19.000000',
            unit: 'seat',
            sourceEvidenceRef: 'entra:jan-alpha-19',
          },
          {
            allocationSubjectKey: 'ambiguous-user@shared.test',
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: 'entra:jan-dup-1',
          },
        ],
      });

      // Bind (1) Fixed bundle for `cost_only` (with missing offer cost) and
      //      (2) Assignment-priced client item (`assigned` + missing January price + conflicting claim)
      const costOnlyBinding = await createContractItemBinding(db, tenant, {
        clientContractId: clientContractAId,
        contractLineId: bundleLineId,
        serviceId: bundleProd.serviceId,
        configId: bundleConfigId,
        supplierOfferId: bundleOffer.supplier_offer_id,
        quantityAuthority: 'cost_only',
        measure: 'bundle_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });

      const assignedBinding = await createContractItemBinding(db, tenant, {
        clientContractId: clientContractAId,
        contractLineId: productsLineId,
        serviceId: assignedProd.serviceId,
        configId: assignedConfigId,
        subjectMappingId: poolMapping.subject_mapping_id,
        supplierOfferId: assignedOffer.supplier_offer_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });

      // Snapshot existing contract configuration & revisions before running reconciliation/billing
      const configsBefore = await tenantDb(db, tenant)
        .table('contract_line_service_configuration')
        .orderBy('config_id', 'asc');
      const revisionsBefore = await tenantDb(db, tenant)
        .table('contract_line_unit_pricing_revisions')
        .orderBy('revision_id', 'asc');

      // 1. Reconciliation & hold gate checks
      const clientARecon = await reconcileClientBindingsForPeriod(db, tenant, {
        clientId: clientA.clientId,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        targetCurrencyCode: 'USD',
      });
      expect(clientARecon.bindingCount).toBe(2);
      expect(clientARecon.heldCount).toBe(1);

      const costOnlyRecon = clientARecon.results.find(
        (r) => r.bindingId === costOnlyBinding.binding_id
      )!;
      expect(costOnlyRecon.holdDecision.isHeld).toBe(false);
      expect(costOnlyRecon.holdDecision.derivedChargeHeld).toBe(false);
      expect(costOnlyRecon.holdDecision.eligibleForBilling).toBe(true);
      // Missing wholesale cost is still surfaced for cost-attribution review
      expect(costOnlyRecon.actionableVariances.map((v) => v.code)).toContain(
        'missing_price_evidence'
      );

      const assignedRecon = clientARecon.results.find(
        (r) => r.bindingId === assignedBinding.binding_id
      )!;
      expect(assignedRecon.holdDecision.isHeld).toBe(true);
      expect(assignedRecon.holdDecision.quantityMutationHeld).toBe(true);
      expect(assignedRecon.holdDecision.derivedChargeHeld).toBe(true);
      expect(assignedRecon.holdDecision.eligibleForBilling).toBe(false);
      expect(assignedRecon.holdDecision.holdReasons.map((r) => r.code)).toEqual(
        expect.arrayContaining(['conflicting_identity_claim', 'missing_price_evidence'])
      );
      expect(assignedRecon.lastGoodEvidence.price?.unitCost).toBe('80.000000');
      expect(assignedRecon.lastGoodEvidence.price?.computedUnitPrice).toBe('96.000000');
      expect(assignedRecon.lastGoodEvidence.quantity?.quantity).toBe('20.000000');

      const holdsResult = await evaluateClientBillingHoldsForPeriod(db, tenant, {
        clientId: clientA.clientId,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        targetCurrencyCode: 'USD',
      });
      expect(holdsResult.heldCount).toBe(1);
      expect(holdsResult.heldBindings[0].bindingId).toBe(assignedBinding.binding_id);

      // 2. Real BillingEngine.calculateBilling for Client A & Client C
      const billingResultA = await db.transaction(async (trx) => {
        const engine = BillingEngine.forTransaction(trx, tenant);
        return engine.calculateBilling(
          clientA.clientId,
          PERIOD_START_DATE,
          PERIOD_END_DATE,
          clientA.cycleId
        );
      });
      expect(billingResultA.error).toBeUndefined();

      const billedServiceIdsA = billingResultA.charges
        .map((c) => (c as { serviceId?: string }).serviceId)
        .filter((id): id is string => Boolean(id));

      // Fixed cost_only bundle AND unrelated unbound product BOTH billed normally!
      expect(billedServiceIdsA).toContain(bundleProd.serviceId);
      expect(billedServiceIdsA).toContain(unrelatedProd.serviceId);
      // Held assignment-priced product was WITHHELD from billable charges!
      expect(billedServiceIdsA).not.toContain(assignedProd.serviceId);

      // Expected total for Client A: $1,500.00 fixed bundle + 5 × $50.00 unrelated addon = $1,750.00 (175,000 cents)
      expect(billingResultA.finalAmount).toBe(175000);
      expect(billingResultA.marketplaceBillingHolds).toHaveLength(1);
      expect(billingResultA.marketplaceBillingHolds![0].bindingId).toBe(
        assignedBinding.binding_id
      );
      expect(
        billingResultA.marketplaceBillingHolds![0].holdReasons.map((r) => r.code)
      ).toEqual(
        expect.arrayContaining(['conflicting_identity_claim', 'missing_price_evidence'])
      );

      // Client C (unrelated client) bills completely unaffected with zero holds
      const billingResultC = await db.transaction(async (trx) => {
        const engine = BillingEngine.forTransaction(trx, tenant);
        return engine.calculateBilling(
          clientC.clientId,
          PERIOD_START_DATE,
          PERIOD_END_DATE,
          clientC.cycleId
        );
      });
      expect(billingResultC.error).toBeUndefined();
      expect(billingResultC.finalAmount).toBe(30000); // 10 × $30.00
      expect(billingResultC.marketplaceBillingHolds).toBeUndefined();

      // Verify full-ISO timestamps in billingPeriod normalize cleanly (no malformed ...ZT00:00:00.000Z)
      const isoWindowFilter = await db.transaction(async (trx) => {
        const engine = BillingEngine.forTransaction(trx, tenant) as unknown as {
          filterHeldMarketplaceObligationsAndCharges: (
            clientId: string,
            billingPeriod: { startDate: string; endDate: string },
            billingCurrency: string,
            obligations: unknown[],
            supplementalCharges: unknown[]
          ) => Promise<{ activeDerivedHolds: Array<{ bindingId: string }> }>;
        };
        return engine.filterHeldMarketplaceObligationsAndCharges(
          clientA.clientId,
          {
            startDate: '2026-01-01T00:00:00.000Z',
            endDate: '2026-02-01T00:00:00.000Z',
          },
          'USD',
          [],
          []
        );
      });
      expect(isoWindowFilter.activeDerivedHolds.map((h) => h.bindingId)).toEqual([
        assignedBinding.binding_id,
      ]);

      // 3. Stale evidence check on a procured subscription binding preserves last-good evidence (30 seats) without lowering to 0
      await insertMarketplaceObservationDeduplicated(db, tenant, {
        connectionId: procConn.connection_id,
        sourceId: procSource.source_id,
        identityId: subIdentity.identity_id,
        entityFamily: 'subscription_term',
        measure: 'purchased_seats',
        unit: 'seat',
        quantityValue: null,
        effectiveAt: '2026-01-10T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-10T01:00:00.000Z',
        sourceEvidenceRef: 'dist:jan-stale',
        sourceRevision: 'jan-stale-1',
        contentFingerprint: 'fp-t008-jan-stale',
        valueStatus: 'stale',
        completeness: 'partial',
      });
      const staleBinding = await createContractItemBinding(db, tenant, {
        clientContractId: clientContractAId,
        contractLineId: productsLineId,
        serviceId: assignedProd.serviceId,
        configId: assignedConfigId,
        subjectMappingId: subMapping.subject_mapping_id,
        quantityAuthority: 'procured',
        measure: 'purchased_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });
      const staleHold = await evaluateContractItemBillingHold(db, tenant, {
        bindingId: staleBinding.binding_id,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        targetCurrencyCode: 'USD',
      });
      expect(staleHold.isHeld).toBe(true);
      expect(staleHold.quantityMutationHeld).toBe(true);
      expect(staleHold.derivedChargeHeld).toBe(true);
      expect(staleHold.holdReasons.map((r) => r.code)).toContain('stale_evidence');
      expect(staleHold.lastGoodEvidence.quantity?.quantity).toBe('30.000000');

      // 4. Verify ZERO existing contract configuration or revision rows were mutated
      const configsAfter = await tenantDb(db, tenant)
        .table('contract_line_service_configuration')
        .orderBy('config_id', 'asc');
      const revisionsAfter = await tenantDb(db, tenant)
        .table('contract_line_unit_pricing_revisions')
        .orderBy('revision_id', 'asc');
      expect(configsAfter).toEqual(configsBefore);
      expect(revisionsAfter).toEqual(revisionsBefore);
    } finally {
      if (prevEdition === undefined) {
        delete process.env.EDITION;
      } else {
        process.env.EDITION = prevEdition;
      }
    }
  });

  it('rejects and defensively detects config_id IS NULL vs config_id = <uuid> overlaps (including under concurrency) while keeping distinct non-null config_ids independent', async () => {
    const tenant = await createTenant(db, 'S8 Config Null Overlap Tenant');
    const fx = await seedSharedTemplateFixture(db, tenant, 'cfg-null');

    // Add a second distinct configuration on the same contract line + service
    const secondConfigId = randomUUID();
    await tenantDb(db, tenant).table('contract_line_service_configuration').insert({
      tenant,
      config_id: secondConfigId,
      service_id: fx.productId,
      contract_line_id: fx.sharedContractLineId,
      configuration_type: 'fixed',
      quantity: 10,
    });

    // 1. Line+service-wide (configId = null) blocks subsequent config-specific overlap
    const wideBinding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: null,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
    });

    await expect(
      createContractItemBinding(db, tenant, {
        clientContractId: fx.clientContractAId,
        contractLineId: fx.sharedContractLineId,
        serviceId: fx.productId,
        configId: fx.sharedConfigId,
        subjectMappingId: fx.poolMapping.subject_mapping_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-15T00:00:00.000Z',
        effectiveEnd: '2026-02-15T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'overlapping_authority' });

    // 2. Two distinct non-null config_ids coexist independently in the next period,
    //    and a line+service-wide binding (configId = null) is blocked by them.
    const cfg1Binding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-02-01T00:00:00.000Z',
      effectiveEnd: '2026-03-01T00:00:00.000Z',
    });
    const cfg2Binding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: secondConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'procured',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-02-01T00:00:00.000Z',
      effectiveEnd: '2026-03-01T00:00:00.000Z',
    });
    expect(cfg1Binding.binding_id).not.toBe(cfg2Binding.binding_id);

    await expect(
      createContractItemBinding(db, tenant, {
        clientContractId: fx.clientContractAId,
        contractLineId: fx.sharedContractLineId,
        serviceId: fx.productId,
        configId: null,
        subjectMappingId: fx.poolMapping.subject_mapping_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-02-10T00:00:00.000Z',
        effectiveEnd: '2026-03-01T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'overlapping_authority' });

    // 3. Concurrent null vs specific config writes serialize on item-level advisory lock
    const race = await Promise.allSettled([
      createContractItemBinding(db, tenant, {
        clientContractId: fx.clientContractBId,
        contractLineId: fx.sharedContractLineId,
        serviceId: fx.productId,
        configId: null,
        subjectMappingId: fx.poolMapping.subject_mapping_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-04-01T00:00:00.000Z',
        effectiveEnd: '2026-05-01T00:00:00.000Z',
      }),
      createContractItemBinding(db, tenant, {
        clientContractId: fx.clientContractBId,
        contractLineId: fx.sharedContractLineId,
        serviceId: fx.productId,
        configId: fx.sharedConfigId,
        subjectMappingId: fx.poolMapping.subject_mapping_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-04-10T00:00:00.000Z',
        effectiveEnd: '2026-05-01T00:00:00.000Z',
      }),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = race.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as MarketplaceContractBindingError).code).toBe(
      'overlapping_authority'
    );

    // 4. Defensive detection in reconcileContractItemBindingForPeriod when a raw
    //    bypassed row overlaps an active config_id = null binding
    const bypassedId = randomUUID();
    await marketplaceContractBindingTables(db, tenant).bindings().insert({
      tenant,
      binding_id: bypassedId,
      client_contract_id: fx.clientContractAId,
      contract_line_id: fx.sharedContractLineId,
      service_id: fx.productId,
      config_id: fx.sharedConfigId,
      subject_mapping_id: fx.poolMapping.subject_mapping_id,
      supplier_offer_id: null,
      cost_authority_policy: null,
      quantity_authority: 'assigned',
      measure: 'assigned_seats',
      unit_of_measure: 'seat',
      stale_after_ms: null,
      effective_start: '2026-01-10T00:00:00.000Z',
      effective_end: '2026-02-01T00:00:00.000Z',
      status: 'active',
      bound_by: 'raw-bypass',
      binding_note: null,
      metadata: '{}' as unknown as Record<string, unknown>,
    });

    const reconWide = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: wideBinding.binding_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    expect(reconWide.holdDecision.isHeld).toBe(true);
    expect(reconWide.holdDecision.holdReasons.map((r) => r.code)).toContain(
      'overlapping_authority'
    );

    const reconSpecific = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: bypassedId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    expect(reconSpecific.holdDecision.isHeld).toBe(true);
    expect(reconSpecific.holdDecision.holdReasons.map((r) => r.code)).toContain(
      'overlapping_authority'
    );
  });

  it('holds dependent procured/assigned bindings with lastGoodEvidence when a previously complete scope (lastCompleteAt !== null) suffers a partial or failed latest sync, supports custom funding measures, and handles intra-day derived-pricing windows', async () => {
    const tenant = await createTenant(db, 'S8 Partial Failed Scope Tenant');
    const fx = await seedSharedTemplateFixture(db, tenant, 'scope-inc');

    // Seed a valid prior observation on sub1 using a custom measure (`licensed_units`)
    // AND a valid prior complete coverage row (`last_complete_at !== null`)
    await insertMarketplaceObservationDeduplicated(db, tenant, {
      connectionId: fx.procConn.connection_id,
      sourceId: fx.procSource.source_id,
      identityId: fx.sub1Identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'licensed_units',
      unit: 'seat',
      quantityValue: '25.000000',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'dist-custom:complete-1',
      sourceRevision: 'rev-complete-1',
      contentFingerprint: 'fp-custom-complete-1',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await insertMarketplaceObservationDeduplicated(db, tenant, {
      connectionId: fx.procConn.connection_id,
      sourceId: fx.procSource.source_id,
      identityId: fx.sub2Identity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'licensed_units',
      unit: 'seat',
      quantityValue: '15.000000',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'dist-custom:complete-2',
      sourceRevision: 'rev-complete-2',
      contentFingerprint: 'fp-custom-complete-2',
      valueStatus: 'present',
      completeness: 'complete',
    });

    // Seed an S3 scope_coverage row where an earlier sync completed cleanly
    // (`last_complete_at` non-null) and a subsequent sync was PARTIAL
    await marketplaceTables(db, tenant).scopeCoverage().insert({
      tenant,
      connection_id: fx.procConn.connection_id,
      source_id: fx.procSource.source_id,
      account_scope: fx.procSource.account_scope,
      provider_namespace: fx.procSource.provider_namespace,
      stream_key: fx.procSource.stream_key,
      feed_mode: 'snapshot',
      removal_semantics: 'explicit_only',
      latest_run_status: 'completed',
      latest_committed_at: '2026-01-10T01:00:00.000Z',
      latest_feed_mode: 'snapshot',
      latest_completeness: 'partial',
      latest_authoritative: true,
      latest_failure_code: null,
      latest_failure_at: null,
      last_complete_at: '2026-01-01T01:00:00.000Z',
      last_complete_feed_mode: 'snapshot',
      latest_coverage_scope: '{}' as unknown as Record<string, unknown>,
      last_complete_coverage_scope: '{}' as unknown as Record<string, unknown>,
    });

    // 1. Direct subscription procured binding holds on partial latest sync even though last_complete_at !== null
    const directSubBinding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.sub1Mapping.subject_mapping_id,
      quantityAuthority: 'procured',
      measure: 'licensed_units',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const partialRecon = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: directSubBinding.binding_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    expect(partialRecon.authoritativeQuantityStatus).toBe('incomplete');
    expect(partialRecon.holdDecision.isHeld).toBe(true);
    expect(partialRecon.holdDecision.quantityMutationHeld).toBe(true);
    expect(partialRecon.holdDecision.derivedChargeHeld).toBe(true);
    expect(partialRecon.holdDecision.holdReasons.map((r) => r.code)).toContain(
      'incomplete_coverage'
    );
    expect(partialRecon.lastGoodEvidence.quantity?.quantity).toBe('25.000000');

    // 2. Subsequent FAILED sync (`latest_run_status = 'failed_retryable'`, `latest_completeness = 'complete'`,
    //    `last_complete_at` still non-null) also holds AND propagates failure reasons + lastGoodQuantity
    await marketplaceTables(db, tenant)
      .scopeCoverage()
      .where({
        connection_id: fx.procConn.connection_id,
        source_id: fx.procSource.source_id,
      })
      .update({
        latest_completeness: 'complete',
        latest_run_status: 'failed_retryable',
        latest_failure_code: 'upstream_429',
        latest_failure_at: '2026-01-12T01:00:00.000Z',
      });

    const failedRecon = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: directSubBinding.binding_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    expect(failedRecon.authoritativeQuantityStatus).toBe('incomplete');
    expect(failedRecon.holdDecision.isHeld).toBe(true);
    expect(failedRecon.holdDecision.holdReasons.map((r) => r.code)).toContain(
      'incomplete_coverage'
    );
    expect(failedRecon.lastGoodEvidence.quantity?.quantity).toBe('25.000000');
    const incompleteVariance = failedRecon.actionableVariances.find(
      (v) => v.code === 'incomplete_coverage'
    );
    expect(incompleteVariance?.details.incompleteCoverageReasons).toEqual(
      expect.arrayContaining([
        'latest_run_status:failed_retryable',
        'latest_failure_code:upstream_429',
      ])
    );

    // 3. Pool procured binding with custom funding measure (`licensed_units`, NOT `purchased_seats`)
    //    detects the failed funding scope WITHOUT requiring `fundingMeasures` to be passed explicitly
    const poolProcuredBinding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractBId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'procured',
      measure: 'licensed_units',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const poolCustomMeasureRecon = await reconcileContractItemBindingForPeriod(
      db,
      tenant,
      {
        bindingId: poolProcuredBinding.binding_id,
        periodStart: '2026-01-01T00:00:00.000Z',
        periodEnd: '2026-02-01T00:00:00.000Z',
      }
    );
    expect(poolCustomMeasureRecon.holdDecision.isHeld).toBe(true);
    expect(poolCustomMeasureRecon.holdDecision.holdReasons.map((r) => r.code)).toContain(
      'incomplete_coverage'
    );
    // Aggregated pool last-good capacity across both funding subscriptions (25 + 15 = 40),
    // independent of random UUID ordering.
    expect(poolCustomMeasureRecon.lastGoodEvidence.quantity?.quantity).toBe('40.000000');
    expect(poolCustomMeasureRecon.lastGoodEvidence.quantity?.sourceEvidenceRef).toBe(
      'dist-custom:complete-1, dist-custom:complete-2'
    );

    // 4. Pool assigned binding also holds when pool consumption scope had a prior complete sync
    //    followed by a failed sync (`failed_auth`), preserving lastGoodQuantity
    await insertMarketplaceObservationDeduplicated(db, tenant, {
      connectionId: fx.consConn.connection_id,
      sourceId: fx.consSource.source_id,
      identityId: fx.poolIdentity.identity_id,
      entityFamily: 'pool',
      measure: 'assigned_seats',
      unit: 'seat',
      quantityValue: '20.000000',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'entra:complete-20',
      sourceRevision: 'entra-rev-1',
      contentFingerprint: 'fp-entra-complete-20',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await marketplaceTables(db, tenant).scopeCoverage().insert({
      tenant,
      connection_id: fx.consConn.connection_id,
      source_id: fx.consSource.source_id,
      account_scope: fx.consSource.account_scope,
      provider_namespace: fx.consSource.provider_namespace,
      stream_key: fx.consSource.stream_key,
      feed_mode: 'snapshot',
      removal_semantics: 'complete_snapshot_absence',
      latest_run_status: 'failed_auth',
      latest_committed_at: '2026-01-01T01:00:00.000Z',
      latest_feed_mode: 'snapshot',
      latest_completeness: 'complete',
      latest_authoritative: true,
      latest_failure_code: 'token_expired',
      latest_failure_at: '2026-01-12T02:00:00.000Z',
      last_complete_at: '2026-01-01T01:00:00.000Z',
      last_complete_feed_mode: 'snapshot',
      latest_coverage_scope: '{}' as unknown as Record<string, unknown>,
      last_complete_coverage_scope: '{}' as unknown as Record<string, unknown>,
    });

    const poolAssignedBinding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      subjectMappingId: fx.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const assignedFailedRecon = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: poolAssignedBinding.binding_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    expect(assignedFailedRecon.authoritativeQuantityStatus).toBe('incomplete');
    expect(assignedFailedRecon.holdDecision.isHeld).toBe(true);
    expect(assignedFailedRecon.holdDecision.holdReasons.map((r) => r.code)).toContain(
      'incomplete_coverage'
    );
    expect(assignedFailedRecon.lastGoodEvidence.quantity?.quantity).toBe('20.000000');

    // 5. Intra-day reconciliation window (`periodStartDate === periodEndDate`) on a
    //    derived-priced binding resolves cleanly without `missing_effective_boundary`
    await marketplaceTables(db, tenant)
      .scopeCoverage()
      .where({
        connection_id: fx.procConn.connection_id,
        source_id: fx.procSource.source_id,
      })
      .update({
        latest_completeness: 'complete',
        latest_run_status: 'completed',
        latest_failure_code: null,
        latest_failure_at: null,
      });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: fx.offer1.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '80.000000',
      currencyCode: 'USD',
      unit: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:00:00.000Z',
      sourceEvidenceRef: 'dist:intraday-cost-80',
      contentFingerprint: 'fp-intraday-cost-80',
    });
    const { policy } = await createPricingPolicy(db, tenant, {
      policyKey: 's8-intraday-markup',
      policyName: 'Intra-day 20% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.200000',
        currencyCode: 'USD',
        unitOfMeasure: 'seat',
        costAuthorityPolicy: 'provider_api',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedContractLineId,
      serviceId: fx.productId,
      configId: fx.sharedConfigId,
      pricingOverrideMode: 'policy',
      policyId: policy.policy_id,
      supplierOfferId: fx.offer1.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const intraDayRecon = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: directSubBinding.binding_id,
      periodStart: '2026-01-15T00:00:00.000Z',
      periodEnd: '2026-01-15T12:00:00.000Z',
      targetCurrencyCode: 'USD',
    });
    expect(intraDayRecon.holdDecision.isHeld).toBe(false);
    expect(intraDayRecon.holdDecision.eligibleForBilling).toBe(true);
    expect(intraDayRecon.lastGoodEvidence.price?.computedUnitPrice).toBe('96.000000');
  });
});
