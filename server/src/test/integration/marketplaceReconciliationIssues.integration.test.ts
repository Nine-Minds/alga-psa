import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Forward `@enterprise/lib/integrations/marketplace` to the real EE implementation
// so BillingEngine exercises the live EE hold gate against PostgreSQL.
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
  MarketplaceReconciliationIssueError,
  acknowledgeReconciliationIssue,
  applyIdentityPartitionResolver,
  assignContractItemPricingPolicy,
  assignProductPricingPolicy,
  createContractItemBinding,
  createPricingPolicy,
  evaluateClientBillingHoldsForPeriod,
  findAffectedBindingsForMappingRepair,
  getReconciliationIssue,
  getReconciliationIssueWithHistory,
  insertMarketplaceConnection,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  listReconciliationIssueHistory,
  listReconciliationIssues,
  marketplaceReconciliationIssueTables,
  reEvaluateAffectedBindingsAfterMappingRepair,
  recordMappingReview,
  recordMarketplacePricingDecision,
  recordSupplierOfferCost,
  reopenReconciliationIssue,
  resolvePoolAllocationConflict,
  resolveReconciliationIssue,
  syncReconciliationIssuesForBinding,
  syncReconciliationIssuesForClientPeriod,
  upsertAccountMapping,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  type MarketplaceIdentityPartitionResolver,
  type MarketplaceIssueOpenedTransition,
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
 * T009 — Reconciliation issues open, acknowledge, resolve, reopen with
 * chronological history, S14 transactional transition seam, and targeted
 * mapping-repair re-evaluation against real PostgreSQL + BillingEngine
 * (plan pl-1c2265e9, slice S9, features F022, F024).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceReconciliationIssues.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const MIGRATION_FILENAME =
  '20261218060000_create_marketplace_reconciliation_issues.cjs';
const ISSUES_TABLE = 'marketplace_reconciliation_issues';
const HISTORY_TABLE = 'marketplace_reconciliation_issue_history';

const FK_VIOLATION = '23503';
const CHECK_VIOLATION = '23514';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s9_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s9-migrations-')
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

async function seedFixedProductContract(
  conn: Knex,
  tenant: string,
  input: {
    clientId: string;
    contractName: string;
    lineName: string;
    serviceId: string;
    quantity: number;
  }
): Promise<{
  contractId: string;
  clientContractId: string;
  contractLineId: string;
  configId: string;
}> {
  const contractId = randomUUID();
  const clientContractId = randomUUID();
  const contractLineId = randomUUID();
  const configId = randomUUID();

  await tenantDb(conn, tenant).table('contracts').insert({
    tenant,
    contract_id: contractId,
    contract_name: input.contractName,
    billing_frequency: 'monthly',
    is_active: true,
    status: 'active',
    is_template: false,
    currency_code: 'USD',
    owner_client_id: input.clientId,
  });
  await tenantDb(conn, tenant).table('client_contracts').insert({
    tenant,
    client_contract_id: clientContractId,
    client_id: input.clientId,
    contract_id: contractId,
    start_date: '2025-12-01',
    end_date: null,
    is_active: true,
    status: 'pending',
  });
  await tenantDb(conn, tenant).table('contract_lines').insert({
    tenant,
    contract_line_id: contractLineId,
    contract_line_name: input.lineName,
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    contract_id: contractId,
    is_active: true,
    billing_timing: 'arrears',
    enable_proration: false,
    billing_cycle_alignment: 'start',
    cadence_owner: 'client',
  });
  await tenantDb(conn, tenant).table('contract_line_services').insert({
    tenant,
    contract_line_id: contractLineId,
    service_id: input.serviceId,
    quantity: input.quantity,
    custom_rate: null,
  });
  await tenantDb(conn, tenant).table('contract_line_service_configuration').insert({
    tenant,
    config_id: configId,
    contract_line_id: contractLineId,
    service_id: input.serviceId,
    configuration_type: 'fixed',
    quantity: input.quantity,
    custom_rate: null,
  });

  return { contractId, clientContractId, contractLineId, configId };
}

describeDb('Marketplace reconciliation issues lifecycle & mapping repair S9 (T009, real PostgreSQL)', () => {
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

  it('migrates cleanly on a populated DB (down -> populate -> up -> down -> up), enforces cross-tenant FKs (23503) and DB CHECK invariants (23514)', async () => {
    const req = createRequire(__filename);
    const migration = req(path.join(repoRoot, 'ee/server/migrations', MIGRATION_FILENAME));
    const newerEeMigrations = fs
      .readdirSync(path.join(repoRoot, 'ee/server/migrations'))
      // Only marketplace migrations can depend on S9; unrelated ones may be irreversible.
      .filter((name) => /^\d+_.*marketplace/.test(name) && name > MIGRATION_FILENAME)
      .sort()
      .reverse()
      .map((name) => req(path.join(repoRoot, 'ee/server/migrations', name)));

    // 1. Roll back newer dependent EE migrations, then roll back S9 migration
    for (const newer of newerEeMigrations) {
      await newer.down(db);
    }
    await migration.down(db);
    expect(await db.schema.hasTable(HISTORY_TABLE)).toBe(false);
    expect(await db.schema.hasTable(ISSUES_TABLE)).toBe(false);

    // 2. Populate parent tables (S8 bindings) on pre-S9 DB
    const tenantA = await createTenant(db, 'S9 Roundtrip Tenant A');
    const tenantB = await createTenant(db, 'S9 Roundtrip Tenant B');
    const { serviceTypeId: stA } = await seedServiceTypeAndVendor(db, tenantA, 'rt-a');
    const { serviceTypeId: stB } = await seedServiceTypeAndVendor(db, tenantB, 'rt-b');

    const prodA = await db.transaction((trx) =>
      createProductCore(trx, tenantA, {
        service_name: 'S9 RT Prod A',
        sku: 'S9-RT-A',
        custom_service_type_id: stA,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 10000,
      })
    );
    const prodB = await db.transaction((trx) =>
      createProductCore(trx, tenantB, {
        service_name: 'S9 RT Prod B',
        sku: 'S9-RT-B',
        custom_service_type_id: stB,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 10000,
      })
    );

    const clientA = await createClient(db, tenantA, 'RT Client A');
    const clientB = await createClient(db, tenantB, 'RT Client B');
    const contractA = await seedFixedProductContract(db, tenantA, {
      clientId: clientA,
      contractName: 'RT Contract A',
      lineName: 'RT Line A',
      serviceId: prodA.serviceId,
      quantity: 5,
    });
    const contractB = await seedFixedProductContract(db, tenantB, {
      clientId: clientB,
      contractName: 'RT Contract B',
      lineName: 'RT Line B',
      serviceId: prodB.serviceId,
      quantity: 5,
    });

    const bindingA = await createContractItemBinding(db, tenantA, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: prodA.serviceId,
      configId: contractA.configId,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const bindingB = await createContractItemBinding(db, tenantB, {
      clientContractId: contractB.clientContractId,
      contractLineId: contractB.contractLineId,
      serviceId: prodB.serviceId,
      configId: contractB.configId,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // 3. Apply S9 migration on populated DB, verify roundtrip down -> up, then restore newer EE migrations
    await migration.up(db);
    expect(await db.schema.hasTable(ISSUES_TABLE)).toBe(true);
    expect(await db.schema.hasTable(HISTORY_TABLE)).toBe(true);
    await migration.down(db);
    expect(await db.schema.hasTable(HISTORY_TABLE)).toBe(false);
    expect(await db.schema.hasTable(ISSUES_TABLE)).toBe(false);
    await migration.up(db);
    expect(await db.schema.hasTable(ISSUES_TABLE)).toBe(true);
    expect(await db.schema.hasTable(HISTORY_TABLE)).toBe(true);
    for (const newer of [...newerEeMigrations].reverse()) {
      await newer.up(db);
    }

    // 4. Cross-tenant composite FK rejection (SQLSTATE 23503)
    await expect(
      marketplaceReconciliationIssueTables(db, tenantB).issues().insert({
        tenant: tenantB,
        issue_fingerprint: 'sha256:cross-tenant-test',
        binding_id: bindingA.binding_id, // belongs to tenantA!
        client_id: clientB,
        client_contract_id: contractB.clientContractId,
        contract_line_id: contractB.contractLineId,
        service_id: prodB.serviceId,
        config_id: contractB.configId,
        period_start: '2026-01-01T00:00:00.000Z',
        period_end: '2026-02-01T00:00:00.000Z',
        measure: 'assigned_seats',
        unit_of_measure: 'seat',
        issue_code: 'missing_price_evidence',
        severity: 'blocking',
        scope: 'pricing',
        summary: 'Cross tenant should fail',
        first_occurred_at: '2026-01-05T00:00:00.000Z',
        opened_at: '2026-01-05T00:00:00.000Z',
        last_occurred_at: '2026-01-05T00:00:00.000Z',
      } as any)
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // 5. DB CHECK rejects expected_pool_residual as issue_code (SQLSTATE 23514)
    await expect(
      marketplaceReconciliationIssueTables(db, tenantB).issues().insert({
        tenant: tenantB,
        issue_fingerprint: 'sha256:expected-variance-rejected',
        binding_id: bindingB.binding_id,
        client_id: clientB,
        client_contract_id: contractB.clientContractId,
        contract_line_id: contractB.contractLineId,
        service_id: prodB.serviceId,
        config_id: contractB.configId,
        period_start: '2026-01-01T00:00:00.000Z',
        period_end: '2026-02-01T00:00:00.000Z',
        measure: 'assigned_seats',
        unit_of_measure: 'seat',
        issue_code: 'expected_pool_residual' as any,
        severity: 'warning',
        scope: 'pool',
        summary: 'Expected residual must never be stored as issue',
        first_occurred_at: '2026-01-05T00:00:00.000Z',
        opened_at: '2026-01-05T00:00:00.000Z',
        last_occurred_at: '2026-01-05T00:00:00.000Z',
      } as any)
    ).rejects.toMatchObject(sqlstate(CHECK_VIOLATION));

    // 6. DB CHECK enforces acknowledged invariant (status='acknowledged' requires actor/reason/at)
    await expect(
      marketplaceReconciliationIssueTables(db, tenantB).issues().insert({
        tenant: tenantB,
        issue_fingerprint: 'sha256:ack-invariant-rejected',
        binding_id: bindingB.binding_id,
        client_id: clientB,
        client_contract_id: contractB.clientContractId,
        contract_line_id: contractB.contractLineId,
        service_id: prodB.serviceId,
        config_id: contractB.configId,
        period_start: '2026-01-01T00:00:00.000Z',
        period_end: '2026-02-01T00:00:00.000Z',
        measure: 'assigned_seats',
        unit_of_measure: 'seat',
        issue_code: 'missing_price_evidence',
        severity: 'blocking',
        scope: 'pricing',
        summary: 'Missing ack metadata',
        status: 'acknowledged',
        first_occurred_at: '2026-01-05T00:00:00.000Z',
        opened_at: '2026-01-05T00:00:00.000Z',
        last_occurred_at: '2026-01-05T00:00:00.000Z',
      } as any)
    ).rejects.toMatchObject(sqlstate(CHECK_VIOLATION));
  });

  it('T009: opens issues, acknowledges missing price without clearing hold, repairs mapping on only the affected binding, replays cleanly, and retains both histories', async () => {
    const prevEdition = process.env.EDITION;
    process.env.EDITION = 'enterprise';
    try {
      const tenant = await createTenant(db, 'T009 Full Lifecycle Tenant');
      const { serviceTypeId, vendorId } = await seedServiceTypeAndVendor(
        db,
        tenant,
        't009'
      );

      const PERIOD_START_DATE = '2026-01-01';
      const PERIOD_END_DATE = '2026-02-01';
      const PERIOD_START_ISO = '2026-01-01T00:00:00.000Z';
      const PERIOD_END_ISO = '2026-02-01T00:00:00.000Z';
      const AS_OF_ISO = '2026-01-20T00:00:00.000Z';

      const prodA = await db.transaction((trx) =>
        createProductCore(trx, tenant, {
          service_name: 'M365 E3 Pool Seat (Binding A)',
          sku: 'T009-M365-A',
          custom_service_type_id: serviceTypeId,
          cost_currency: 'USD',
          currency_code: 'USD',
          default_rate: 9600,
        })
      );
      const prodB = await db.transaction((trx) =>
        createProductCore(trx, tenant, {
          service_name: 'Defender Add-on (Binding B Missing Price)',
          sku: 'T009-DEF-B',
          custom_service_type_id: serviceTypeId,
          cost_currency: 'USD',
          currency_code: 'USD',
          default_rate: 5000,
        })
      );
      const prodC = await db.transaction((trx) =>
        createProductCore(trx, tenant, {
          service_name: 'Backup Storage (Binding C Healthy)',
          sku: 'T009-BKP-C',
          custom_service_type_id: serviceTypeId,
          cost_currency: 'USD',
          currency_code: 'USD',
          default_rate: 4000,
        })
      );

      // Seed active USD service_prices for BillingEngine
      await tenantDb(db, tenant).table('service_prices').insert([
        {
          tenant,
          price_id: randomUUID(),
          service_id: prodA.serviceId,
          currency_code: 'USD',
          rate: 9600,
          effective_date: '2025-01-01',
          display_order: 0,
          is_retired: false,
        },
        {
          tenant,
          price_id: randomUUID(),
          service_id: prodB.serviceId,
          currency_code: 'USD',
          rate: 5000,
          effective_date: '2025-01-01',
          display_order: 0,
          is_retired: false,
        },
        {
          tenant,
          price_id: randomUUID(),
          service_id: prodC.serviceId,
          currency_code: 'USD',
          rate: 4000,
          effective_date: '2025-01-01',
          display_order: 0,
          is_retired: false,
        },
      ]);

      // Client 1 holds Binding A (pool assignment conflict) & Binding B (missing derived price)
      // Client 2 is conflicting candidate on pool
      // Client 3 holds Binding C (unaffected healthy item)
      const client1 = await seedBillableClient(
        db,
        tenant,
        'Client One (Bindings A & B)',
        PERIOD_START_DATE,
        PERIOD_END_DATE
      );
      const client2Id = await createClient(db, tenant, 'Client Two (Candidate)');
      const client3 = await seedBillableClient(
        db,
        tenant,
        'Client Three (Healthy Binding C)',
        PERIOD_START_DATE,
        PERIOD_END_DATE
      );

      const contractA = await seedFixedProductContract(db, tenant, {
        clientId: client1.clientId,
        contractName: 'Client 1 M365 Agreement',
        lineName: 'M365 Pool Seats',
        serviceId: prodA.serviceId,
        quantity: 20,
      });
      const contractB = await seedFixedProductContract(db, tenant, {
        clientId: client1.clientId,
        contractName: 'Client 1 Defender Agreement',
        lineName: 'Defender Derived Line',
        serviceId: prodB.serviceId,
        quantity: 10,
      });
      const contractC = await seedFixedProductContract(db, tenant, {
        clientId: client3.clientId,
        contractName: 'Client 3 Backup Agreement',
        lineName: 'Backup Healthy Line',
        serviceId: prodC.serviceId,
        quantity: 10,
      });

      // Connections, sources, identities, offers, pool
      const procConn = await insertMarketplaceConnection(db, tenant, {
        providerKey: 'synthetic-distributor',
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: 'T009 Distributor',
        credentialSecretRefs: { client_secret: 't009-dist-sec' },
      });
      const consConn = await insertMarketplaceConnection(db, tenant, {
        providerKey: 'synthetic-directory',
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: 'T009 Directory',
        credentialSecretRefs: { api_token: 't009-dir-tok' },
      });
      const procSource = await insertMarketplaceSource(db, tenant, {
        connectionId: procConn.connection_id,
        accountScope: 't009-dist-acct',
        providerNamespace: 'dist',
        readerKind: 'procurement',
        streamKey: 'subscriptions',
        feedMode: 'snapshot',
      });
      const consSource = await insertMarketplaceSource(db, tenant, {
        connectionId: consConn.connection_id,
        accountScope: 't009-dir-acct',
        providerNamespace: 'entra',
        readerKind: 'consumption',
        streamKey: 'assignments',
        feedMode: 'snapshot',
      });

      const offerA = await upsertSupplierOffer(db, tenant, {
        vendorId,
        serviceId: prodA.serviceId,
        connectionId: procConn.connection_id,
        offerKey: 't009-offer-a',
        offerName: 'M365 Offer A',
        costAuthorityPolicy: 'provider_api',
      });
      const offerB = await upsertSupplierOffer(db, tenant, {
        vendorId,
        serviceId: prodB.serviceId,
        connectionId: procConn.connection_id,
        offerKey: 't009-offer-b',
        offerName: 'Defender Offer B (No Jan Cost)',
        costAuthorityPolicy: 'provider_api',
      });
      const offerC = await upsertSupplierOffer(db, tenant, {
        vendorId,
        serviceId: prodC.serviceId,
        connectionId: procConn.connection_id,
        offerKey: 't009-offer-c',
        offerName: 'Backup Offer C',
        costAuthorityPolicy: 'provider_api',
      });

      // Valid January wholesale costs for Offer A and Offer C; ONLY expired December cost for Offer B
      await recordSupplierOfferCost(db, tenant, {
        supplierOfferId: offerA.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '80.000000',
        currencyCode: 'USD',
        unit: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
        effectiveEnd: null,
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-01T01:00:00.000Z',
        sourceEvidenceRef: 'dist:offer-a:jan',
        contentFingerprint: 'fp-t009-cost-a-jan',
      });
      await recordSupplierOfferCost(db, tenant, {
        supplierOfferId: offerB.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '30.000000',
        currencyCode: 'USD',
        unit: 'seat',
        effectiveStart: '2025-12-01T00:00:00.000Z',
        effectiveEnd: '2026-01-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2025-12-01T01:00:00.000Z',
        sourceEvidenceRef: 'dist:offer-b:dec-last-good',
        contentFingerprint: 'fp-t009-cost-b-dec',
      });
      await recordSupplierOfferCost(db, tenant, {
        supplierOfferId: offerC.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '25.000000',
        currencyCode: 'USD',
        unit: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
        effectiveEnd: null,
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-01T01:00:00.000Z',
        sourceEvidenceRef: 'dist:offer-c:jan',
        contentFingerprint: 'fp-t009-cost-c-jan',
      });

      const { policy: markupPolicy } = await createPricingPolicy(db, tenant, {
        policyKey: 't009-markup-20',
        policyName: 'T009 20% Markup',
        initialVersion: {
          pricingMode: 'markup',
          rateDecimal: '0.200000',
          currencyCode: 'USD',
          unitOfMeasure: 'seat',
          costAuthorityPolicy: 'provider_api',
          repricingTiming: 'next_service_period_boundary',
          effectiveStart: '2025-12-01T00:00:00.000Z',
        },
      });

      await assignContractItemPricingPolicy(db, tenant, {
        serviceId: prodA.serviceId,
        clientContractId: contractA.clientContractId,
        contractLineId: contractA.contractLineId,
        configId: contractA.configId,
        policyId: markupPolicy.policy_id,
        supplierOfferId: offerA.supplier_offer_id,
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });
      await assignContractItemPricingPolicy(db, tenant, {
        serviceId: prodB.serviceId,
        clientContractId: contractB.clientContractId,
        contractLineId: contractB.contractLineId,
        configId: contractB.configId,
        policyId: markupPolicy.policy_id,
        supplierOfferId: offerB.supplier_offer_id,
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });
      await assignContractItemPricingPolicy(db, tenant, {
        serviceId: prodC.serviceId,
        clientContractId: contractC.clientContractId,
        contractLineId: contractC.contractLineId,
        configId: contractC.configId,
        policyId: markupPolicy.policy_id,
        supplierOfferId: offerC.supplier_offer_id,
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });

      // Persist a December last-good pricing decision for Binding B
      await recordMarketplacePricingDecision(db, tenant, {
        scopeKind: 'contract_item',
        serviceId: prodB.serviceId,
        clientContractId: contractB.clientContractId,
        contractLineId: contractB.contractLineId,
        configId: contractB.configId,
        supplierOfferId: offerB.supplier_offer_id,
        expectedUnitOfMeasure: 'seat',
        targetCurrencyCode: 'USD',
        asOf: '2025-12-15T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2025-12-01', '2026-01-01'] },
      });

      // Pool for Binding A: 24 procured seats, 19 uniquely assigned to Client 1 + 1 conflicting between Client 1 & Client 2 (4 unused residual seats)
      const subAIdentity = await upsertMarketplaceExternalIdentity(db, tenant, {
        connectionId: procConn.connection_id,
        accountScope: 't009-dist-acct',
        providerNamespace: 'dist',
        entityFamily: 'subscription_term',
        externalId: 't009-sub-a',
      });
      const subAMapping = await upsertSubscriptionMapping(db, tenant, {
        connectionId: procConn.connection_id,
        externalIdentityId: subAIdentity.identity_id,
        serviceId: prodA.serviceId,
        supplierOfferId: offerA.supplier_offer_id,
        unitOfMeasure: 'seat',
        resolvedBy: 'ops',
      });
      const poolIdentity = await upsertMarketplaceExternalIdentity(db, tenant, {
        connectionId: consConn.connection_id,
        accountScope: 't009-dir-acct',
        providerNamespace: 'entra',
        entityFamily: 'pool',
        externalId: 't009-pool-a',
      });
      const poolMapping = await upsertPoolMapping(db, tenant, {
        connectionId: consConn.connection_id,
        externalIdentityId: poolIdentity.identity_id,
        serviceId: prodA.serviceId,
        unitOfMeasure: 'seat',
        resolvedBy: 'ops',
      });
      await linkSubscriptionToPool(db, tenant, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        subscriptionSubjectMappingId: subAMapping.subject_mapping_id,
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });
      await insertMarketplaceObservationDeduplicated(db, tenant, {
        connectionId: procConn.connection_id,
        sourceId: procSource.source_id,
        identityId: subAIdentity.identity_id,
        entityFamily: 'subscription_term',
        measure: 'purchased_seats',
        unit: 'seat',
        quantityValue: '24.000000',
        effectiveAt: '2026-01-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-01T01:00:00.000Z',
        sourceEvidenceRef: 'dist:sub-a:jan-24',
        sourceRevision: 'rev-1',
        contentFingerprint: 'fp-t009-sub-a',
        valueStatus: 'present',
        completeness: 'complete',
      });
      await insertMarketplaceObservationDeduplicated(db, tenant, {
        connectionId: consConn.connection_id,
        sourceId: consSource.source_id,
        identityId: poolIdentity.identity_id,
        entityFamily: 'pool',
        measure: 'assigned_seats',
        unit: 'seat',
        quantityValue: '20.000000',
        effectiveAt: '2026-01-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-01T02:00:00.000Z',
        sourceEvidenceRef: 'entra:pool-a:jan-20',
        sourceRevision: 'rev-1',
        contentFingerprint: 'fp-t009-pool-a',
        valueStatus: 'present',
        completeness: 'complete',
      });

      const conflictResolver: MarketplaceIdentityPartitionResolver = {
        resolverKey: 't009-resolver',
        resolvePartition: (req) =>
          req.subjects.map((subj) => {
            if (subj.allocationSubjectKey === 'user-ambiguous') {
              return {
                allocationSubjectKey: subj.allocationSubjectKey,
                status: 'conflicting',
                clientId: null,
                candidateClientIds: [client1.clientId, client2Id],
                reasonCode: 'duplicate_domain_claim',
                reasonDetail: 'Two client partitions claim user-ambiguous',
              };
            }
            return {
              allocationSubjectKey: subj.allocationSubjectKey,
              status: 'unique',
              clientId: client1.clientId,
              confidence: { score: '1.0000', level: 'high' },
            };
          }),
      };

      await applyIdentityPartitionResolver(db, tenant, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        resolver: conflictResolver,
        effectiveAt: '2025-12-15T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2025-12-15T02:00:00.000Z',
        subjects: [
          {
            allocationSubjectKey: 'group-client1',
            quantity: '19.000000',
            unit: 'seat',
            sourceEvidenceRef: 'entra:client1-19',
          },
          {
            allocationSubjectKey: 'user-ambiguous',
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: 'entra:ambiguous-1',
          },
        ],
      });

      // Create the 3 contract-item bindings
      const bindingA = await createContractItemBinding(db, tenant, {
        clientContractId: contractA.clientContractId,
        contractLineId: contractA.contractLineId,
        serviceId: prodA.serviceId,
        configId: contractA.configId,
        subjectMappingId: poolMapping.subject_mapping_id,
        supplierOfferId: offerA.supplier_offer_id,
        costAuthorityPolicy: 'provider_api',
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });
      const bindingB = await createContractItemBinding(db, tenant, {
        clientContractId: contractB.clientContractId,
        contractLineId: contractB.contractLineId,
        serviceId: prodB.serviceId,
        configId: contractB.configId,
        supplierOfferId: offerB.supplier_offer_id,
        costAuthorityPolicy: 'provider_api',
        quantityAuthority: 'contracted',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });
      const bindingC = await createContractItemBinding(db, tenant, {
        clientContractId: contractC.clientContractId,
        contractLineId: contractC.contractLineId,
        serviceId: prodC.serviceId,
        configId: contractC.configId,
        supplierOfferId: offerC.supplier_offer_id,
        costAuthorityPolicy: 'provider_api',
        quantityAuthority: 'contracted',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });

      // ── Step 1: Initial reconciliation + issue sync ──────────────────────
      const initialHookTransitions: MarketplaceIssueOpenedTransition[] = [];
      const sync1Client1 = await syncReconciliationIssuesForClientPeriod(db, tenant, {
        clientId: client1.clientId,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        asOf: AS_OF_ISO,
        occurredAt: '2026-01-20T10:00:00.000Z',
        targetCurrencyCode: 'USD',
        onIssueOpenedTransition: async (_trx, transition) => {
          initialHookTransitions.push(transition);
        },
      });
      const sync1Client3 = await syncReconciliationIssuesForClientPeriod(db, tenant, {
        clientId: client3.clientId,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        asOf: AS_OF_ISO,
        occurredAt: '2026-01-20T10:00:00.000Z',
        targetCurrencyCode: 'USD',
      });

      // Expected unused pool residual (4 seats) MUST NOT open an issue
      expect(sync1Client1.openedIssues.map((i) => i.issue_code).sort()).toEqual([
        'conflicting_identity_claim',
        'missing_price_evidence',
      ]);
      expect(sync1Client1.openedTransitions).toHaveLength(2);
      expect(initialHookTransitions).toHaveLength(2);
      expect(sync1Client3.openedIssues).toHaveLength(0);

      const issueA = sync1Client1.openedIssues.find(
        (i) => i.binding_id === bindingA.binding_id
      )!;
      const issueB = sync1Client1.openedIssues.find(
        (i) => i.binding_id === bindingB.binding_id
      )!;
      expect(issueA.issue_code).toBe('conflicting_identity_claim');
      expect(issueA.blocks_billing).toBe(true);
      expect(issueA.provider_key).toBe('synthetic-directory');
      expect(issueA.connection_id).toBe(consConn.connection_id);
      expect(issueB.issue_code).toBe('missing_price_evidence');
      expect(issueB.blocks_billing).toBe(true);
      expect(issueB.provider_key).toBe('synthetic-distributor');
      expect(issueB.connection_id).toBe(procConn.connection_id);

      const runBilling = (clientId: string, cycleId: string) =>
        db.transaction(async (trx) => {
          const engine = BillingEngine.forTransaction(trx, tenant);
          return engine.calculateBilling(
            clientId,
            PERIOD_START_DATE,
            PERIOD_END_DATE,
            cycleId
          );
        });

      // BillingEngine holds Binding A & Binding B while billing Binding C
      const billingInitialClient1 = await runBilling(client1.clientId, client1.cycleId);
      expect(billingInitialClient1.error).toBeUndefined();
      expect(billingInitialClient1.marketplaceBillingHolds).toHaveLength(2);
      expect(billingInitialClient1.charges).toHaveLength(0);

      const billingInitialClient3 = await runBilling(client3.clientId, client3.cycleId);
      expect(billingInitialClient3.error).toBeUndefined();
      expect(billingInitialClient3.marketplaceBillingHolds ?? []).toHaveLength(0);
      expect(billingInitialClient3.charges.length).toBeGreaterThan(0);
      expect(billingInitialClient3.finalAmount).toBe(40000); // 10 × $40.00

      // ── Step 2: Replay with no changes — no duplicates, no new opened transitions ──
      const replay1 = await syncReconciliationIssuesForClientPeriod(db, tenant, {
        clientId: client1.clientId,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        asOf: AS_OF_ISO,
        occurredAt: '2026-01-21T10:00:00.000Z',
        targetCurrencyCode: 'USD',
      });
      expect(replay1.openedIssues).toHaveLength(0);
      expect(replay1.reopenedIssues).toHaveLength(0);
      expect(replay1.openedTransitions).toHaveLength(0);
      expect(replay1.refreshedIssues).toHaveLength(2);
      expect(
        replay1.refreshedIssues.every(
          (i) => i.status === 'open' && Number(i.occurrence_count) === 2
        )
      ).toBe(true);
      expect(
        await listReconciliationIssueHistory(db, tenant, issueA.issue_id)
      ).toHaveLength(1);
      expect(
        await listReconciliationIssueHistory(db, tenant, issueB.issue_id)
      ).toHaveLength(1);

      // ── Step 3: Acknowledge Binding B's missing_price_evidence ───────────
      await expect(
        acknowledgeReconciliationIssue(db, tenant, {
          issueId: issueB.issue_id,
          actor: '   ',
          reason: 'Acknowledged',
        })
      ).rejects.toMatchObject({ code: 'invalid_actor' });
      await expect(
        acknowledgeReconciliationIssue(db, tenant, {
          issueId: issueB.issue_id,
          actor: 'billing-admin',
          reason: '  ',
        })
      ).rejects.toMatchObject({ code: 'invalid_reason' });

      const ackedB = await acknowledgeReconciliationIssue(db, tenant, {
        issueId: issueB.issue_id,
        actor: 'billing-admin',
        reason: 'Waiting on distributor January price list upload',
        occurredAt: '2026-01-22T09:00:00.000Z',
      });
      expect(ackedB.issue.status).toBe('acknowledged');
      expect(ackedB.issue.acknowledged_by).toBe('billing-admin');
      expect(ackedB.issue.acknowledged_reason).toBe(
        'Waiting on distributor January price list upload'
      );
      expect(ackedB.historyEntry.sequence_number).toBe(2);
      expect(ackedB.historyEntry.event_type).toBe('acknowledged');
      expect(ackedB.historyEntry.transitioned_into_open).toBe(false);

      // Re-acknowledging fails fast
      await expect(
        acknowledgeReconciliationIssue(db, tenant, {
          issueId: issueB.issue_id,
          actor: 'billing-admin',
          reason: 'Duplicate ack',
        })
      ).rejects.toMatchObject({ code: 'invalid_transition' });

      // Hard invariant: acknowledgement does NOT clear S8 hold or authorize charge
      const holdsAfterAck = await evaluateClientBillingHoldsForPeriod(db, tenant, {
        clientId: client1.clientId,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        asOf: AS_OF_ISO,
        targetCurrencyCode: 'USD',
      });
      expect(holdsAfterAck.heldBindings.map((h) => h.bindingId).sort()).toEqual(
        [bindingA.binding_id, bindingB.binding_id].sort()
      );
      const billingAfterAck = await runBilling(client1.clientId, client1.cycleId);
      expect(billingAfterAck.error).toBeUndefined();
      expect(
        billingAfterAck.marketplaceBillingHolds?.map((h) => h.bindingId).sort()
      ).toEqual([bindingA.binding_id, bindingB.binding_id].sort());
      expect(billingAfterAck.charges).toHaveLength(0);

      // ── Step 4: Repair Binding A's conflict & run targeted repair re-evaluation ──
      await resolvePoolAllocationConflict(db, tenant, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        allocationSubjectKey: 'user-ambiguous',
        clientId: client1.clientId,
        effectiveAt: PERIOD_START_ISO,
        observedAt: '2026-01-23T08:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        resolvedBy: 'mapping-ops',
        resolutionNote: 'Confirmed user-ambiguous belongs exclusively to Client One',
      });

      const repairResult = await reEvaluateAffectedBindingsAfterMappingRepair(
        db,
        tenant,
        {
          target: {
            kind: 'pool_allocation',
            poolSubjectMappingId: poolMapping.subject_mapping_id,
            affectedClientIds: [client1.clientId],
          },
          periodStart: PERIOD_START_ISO,
          periodEnd: PERIOD_END_ISO,
          asOf: AS_OF_ISO,
          occurredAt: '2026-01-23T09:00:00.000Z',
          actor: 'mapping-ops',
          reason: 'Resolved duplicate domain claim on user-ambiguous',
          targetCurrencyCode: 'USD',
        }
      );

      // ONLY Binding A was evaluated (Binding B and Binding C untouched!)
      expect(repairResult.evaluatedBindingIds).toEqual([bindingA.binding_id]);
      expect(repairResult.resolvedIssues).toHaveLength(1);
      expect(repairResult.resolvedIssues[0].issue_id).toBe(issueA.issue_id);
      expect(repairResult.resolvedIssues[0].status).toBe('resolved');
      expect(repairResult.resolvedIssues[0].resolution_kind).toBe('mapping_repaired');
      expect(repairResult.resolvedIssues[0].resolved_by).toBe('mapping-ops');
      expect(repairResult.openedTransitions).toHaveLength(0);

      // Verify Binding B was NOT mutated during targeted repair
      const issueBAfterRepair = await getReconciliationIssue(db, tenant, issueB.issue_id);
      expect(issueBAfterRepair?.status).toBe('acknowledged');
      expect(Number(issueBAfterRepair?.occurrence_count)).toBe(2);

      // BillingEngine now resumes Binding A while continuing to hold Binding B!
      const billingAfterRepair = await runBilling(client1.clientId, client1.cycleId);
      expect(billingAfterRepair.error).toBeUndefined();
      expect(
        billingAfterRepair.marketplaceBillingHolds?.map((h) => h.bindingId)
      ).toEqual([bindingB.binding_id]);
      expect(billingAfterRepair.charges.length).toBeGreaterThan(0);
      const billedServiceIds = billingAfterRepair.charges
        .map((c) => (c as { serviceId?: string }).serviceId)
        .filter((id): id is string => Boolean(id));
      expect(billedServiceIds).toContain(prodA.serviceId);
      expect(billedServiceIds).not.toContain(prodB.serviceId);
      expect(billingAfterRepair.finalAmount).toBe(192000); // 20 × $96.00

      // ── Step 5: Full replay across bindings ──────────────────────────────
      const fullReplay = await syncReconciliationIssuesForClientPeriod(db, tenant, {
        clientId: client1.clientId,
        periodStart: PERIOD_START_ISO,
        periodEnd: PERIOD_END_ISO,
        asOf: AS_OF_ISO,
        occurredAt: '2026-01-24T10:00:00.000Z',
        targetCurrencyCode: 'USD',
      });
      expect(fullReplay.openedIssues).toHaveLength(0);
      expect(fullReplay.reopenedIssues).toHaveLength(0);
      expect(fullReplay.resolvedIssues).toHaveLength(0);
      expect(fullReplay.openedTransitions).toHaveLength(0);
      // Only Binding B refreshed (still acknowledged); Binding A stayed resolved cleanly
      expect(fullReplay.refreshedIssues).toHaveLength(1);
      expect(fullReplay.refreshedIssues[0].issue_id).toBe(issueB.issue_id);
      expect(fullReplay.refreshedIssues[0].status).toBe('acknowledged');
      expect(Number(fullReplay.refreshedIssues[0].occurrence_count)).toBe(3);

      // Both full chronological histories remain inspectable
      const withHistA = await getReconciliationIssueWithHistory(
        db,
        tenant,
        issueA.issue_id
      );
      expect(withHistA?.issue.status).toBe('resolved');
      expect(withHistA?.issue.resolution_kind).toBe('mapping_repaired');
      expect(
        withHistA?.history.map((h) => ({
          seq: h.sequence_number,
          event: h.event_type,
          from: h.from_status,
          to: h.to_status,
          intoOpen: h.transitioned_into_open,
          kind: h.resolution_kind,
        }))
      ).toEqual([
        {
          seq: 1,
          event: 'opened',
          from: null,
          to: 'open',
          intoOpen: true,
          kind: null,
        },
        {
          seq: 2,
          event: 'resolved',
          from: 'open',
          to: 'resolved',
          intoOpen: false,
          kind: 'mapping_repaired',
        },
      ]);

      const withHistB = await getReconciliationIssueWithHistory(
        db,
        tenant,
        issueB.issue_id
      );
      expect(withHistB?.issue.status).toBe('acknowledged');
      expect(
        withHistB?.history.map((h) => ({
          seq: h.sequence_number,
          event: h.event_type,
          from: h.from_status,
          to: h.to_status,
          intoOpen: h.transitioned_into_open,
        }))
      ).toEqual([
        {
          seq: 1,
          event: 'opened',
          from: null,
          to: 'open',
          intoOpen: true,
        },
        {
          seq: 2,
          event: 'acknowledged',
          from: 'open',
          to: 'acknowledged',
          intoOpen: false,
        },
      ]);

      // List queries filter cleanly for S16 queue reads
      const ackList = await listReconciliationIssues(db, tenant, {
        status: 'acknowledged',
        blocksBilling: true,
      });
      expect(ackList.map((i) => i.issue_id)).toEqual([issueB.issue_id]);

      const resolvedList = await listReconciliationIssues(db, tenant, {
        status: 'resolved',
        clientId: client1.clientId,
      });
      expect(resolvedList.map((i) => i.issue_id)).toEqual([issueA.issue_id]);
    } finally {
      if (prevEdition === undefined) delete process.env.EDITION;
      else process.env.EDITION = prevEdition;
    }
  });

  it('handles operator resolve -> recurrence reopen preserving first_occurred_at, S14 hook transactional atomicity, and concurrent sync serialization', async () => {
    const tenant = await createTenant(db, 'S9 Reopen & Hook Atomicity Tenant');
    const { serviceTypeId, vendorId } = await seedServiceTypeAndVendor(
      db,
      tenant,
      'reopen'
    );
    const prod = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'S9 Reopen Product',
        sku: 'S9-REOPEN-1',
        custom_service_type_id: serviceTypeId,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 10000,
      })
    );
    const clientId = await createClient(db, tenant, 'Reopen Client');
    const contract = await seedFixedProductContract(db, tenant, {
      clientId,
      contractName: 'Reopen Contract',
      lineName: 'Reopen Line',
      serviceId: prod.serviceId,
      quantity: 10,
    });
    const conn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'synthetic-distributor',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Reopen Dist',
      credentialSecretRefs: { client_secret: 'sec' },
    });
    const offer = await upsertSupplierOffer(db, tenant, {
      vendorId,
      serviceId: prod.serviceId,
      connectionId: conn.connection_id,
      offerKey: 'reopen-offer',
      offerName: 'Reopen Offer (Missing Cost)',
      costAuthorityPolicy: 'provider_api',
    });
    const { policy } = await createPricingPolicy(db, tenant, {
      policyKey: 'reopen-markup',
      policyName: 'Reopen Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.200000',
        currencyCode: 'USD',
        unitOfMeasure: 'seat',
        costAuthorityPolicy: 'provider_api',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, tenant, {
      serviceId: prod.serviceId,
      clientContractId: contract.clientContractId,
      contractLineId: contract.contractLineId,
      configId: contract.configId,
      policyId: policy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const binding = await createContractItemBinding(db, tenant, {
      clientContractId: contract.clientContractId,
      contractLineId: contract.contractLineId,
      serviceId: prod.serviceId,
      configId: contract.configId,
      supplierOfferId: offer.supplier_offer_id,
      costAuthorityPolicy: 'provider_api',
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const PERIOD_START = '2026-01-01T00:00:00.000Z';
    const PERIOD_END = '2026-02-01T00:00:00.000Z';
    const FIRST_OCCURRED = '2026-01-05T12:00:00.000Z';

    // 1. Concurrent initial sync serializes: exactly 1 issue row and 1 opened transition total
    const [raceA, raceB] = await Promise.all([
      syncReconciliationIssuesForBinding(db, tenant, {
        bindingId: binding.binding_id,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        occurredAt: FIRST_OCCURRED,
        targetCurrencyCode: 'USD',
      }),
      syncReconciliationIssuesForBinding(db, tenant, {
        bindingId: binding.binding_id,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        occurredAt: FIRST_OCCURRED,
        targetCurrencyCode: 'USD',
      }),
    ]);

    const totalOpened = raceA.openedIssues.length + raceB.openedIssues.length;
    const totalRefreshed = raceA.refreshedIssues.length + raceB.refreshedIssues.length;
    const totalTransitions =
      raceA.openedTransitions.length + raceB.openedTransitions.length;
    expect(totalOpened).toBe(1);
    expect(totalRefreshed).toBe(1);
    expect(totalTransitions).toBe(1);

    const allIssues = await listReconciliationIssues(db, tenant, {
      bindingId: binding.binding_id,
    });
    expect(allIssues).toHaveLength(1);
    const issueId = allIssues[0].issue_id;
    expect(new Date(allIssues[0].first_occurred_at).toISOString()).toBe(FIRST_OCCURRED);
    expect(Number(allIssues[0].occurrence_count)).toBe(2);

    // 2. Operator resolves the issue
    const resolved = await resolveReconciliationIssue(db, tenant, {
      issueId,
      actor: 'ops-lead',
      reason: 'Manually marked resolved pending next sync',
      occurredAt: '2026-01-06T12:00:00.000Z',
    });
    expect(resolved.issue.status).toBe('resolved');
    expect(resolved.issue.resolution_kind).toBe('operator_resolved');
    expect(resolved.historyEntry.sequence_number).toBe(2);

    // Resolving an already resolved issue fails fast
    await expect(
      resolveReconciliationIssue(db, tenant, {
        issueId,
        actor: 'ops-lead',
        reason: 'Double resolve',
      })
    ).rejects.toMatchObject({ code: 'invalid_transition' });

    // 3. Recurrence with throwing S14 hook rolls back atomically!
    await expect(
      syncReconciliationIssuesForBinding(db, tenant, {
        bindingId: binding.binding_id,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        occurredAt: '2026-01-07T12:00:00.000Z',
        targetCurrencyCode: 'USD',
        onIssueOpenedTransition: async () => {
          throw new Error('Simulated S14 workflow outbox failure');
        },
      })
    ).rejects.toThrow('Simulated S14 workflow outbox failure');

    const afterRollback = await getReconciliationIssueWithHistory(db, tenant, issueId);
    expect(afterRollback?.issue.status).toBe('resolved');
    expect(Number(afterRollback?.issue.reopen_count)).toBe(0);
    expect(afterRollback?.history).toHaveLength(2);

    // 4. Recurrence with succeeding S14 hook commits reopened issue + history + transition
    const capturedTransitions: MarketplaceIssueOpenedTransition[] = [];
    const reopenedSync = await syncReconciliationIssuesForBinding(db, tenant, {
      bindingId: binding.binding_id,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      occurredAt: '2026-01-08T12:00:00.000Z',
      targetCurrencyCode: 'USD',
      onIssueOpenedTransition: async (trx, transition) => {
        // Verify issue & history row are already visible inside the hook transaction
        const insideIssue = await getReconciliationIssue(trx, tenant, transition.issueId);
        expect(insideIssue?.status).toBe('open');
        const insideHist = await listReconciliationIssueHistory(
          trx,
          tenant,
          transition.issueId
        );
        expect(insideHist).toHaveLength(3);
        capturedTransitions.push(transition);
      },
    });

    expect(reopenedSync.reopenedIssues).toHaveLength(1);
    expect(reopenedSync.openedTransitions).toHaveLength(1);
    expect(capturedTransitions).toHaveLength(1);
    const t = capturedTransitions[0];
    expect(t.transitionKind).toBe('reopened');
    expect(t.issueId).toBe(issueId);
    expect(t.sequenceNumber).toBe(3);
    expect(t.firstOccurredAt).toBe(FIRST_OCCURRED);
    expect(t.occurredAt).toBe('2026-01-08T12:00:00.000Z');
    expect(t.providerKey).toBe('synthetic-distributor');
    expect(t.connectionId).toBe(conn.connection_id);
    expect(t.recordReferences.bindingId).toBe(binding.binding_id);
    expect(t.recordReferences.supplierOfferId).toBe(offer.supplier_offer_id);

    const reopenedState = await getReconciliationIssueWithHistory(db, tenant, issueId);
    expect(reopenedState?.issue.status).toBe('open');
    expect(new Date(reopenedState!.issue.first_occurred_at).toISOString()).toBe(
      FIRST_OCCURRED
    );
    expect(new Date(reopenedState!.issue.opened_at).toISOString()).toBe(
      '2026-01-08T12:00:00.000Z'
    );
    expect(Number(reopenedState?.issue.reopen_count)).toBe(1);
    expect(Number(reopenedState?.issue.occurrence_count)).toBe(3);
    expect(reopenedState?.issue.resolved_at).toBeNull();
    expect(reopenedState?.issue.resolution_kind).toBeNull();
    expect(reopenedState?.history.map((h) => [h.sequence_number, h.event_type, h.transitioned_into_open])).toEqual([
      [1, 'opened', true],
      [2, 'resolved', false],
      [3, 'reopened', true],
    ]);

    // 5. Direct operator reopen: fails when open, rolls back on hook error, succeeds from resolved
    await expect(
      reopenReconciliationIssue(db, tenant, {
        issueId,
        reason: 'Already open',
      })
    ).rejects.toMatchObject({ code: 'invalid_transition' });

    await resolveReconciliationIssue(db, tenant, {
      issueId,
      actor: 'ops-lead',
      reason: 'Resolve before manual reopen test',
      occurredAt: '2026-01-09T00:00:00.000Z',
    });

    await expect(
      reopenReconciliationIssue(db, tenant, {
        issueId,
        actor: 'ops-lead',
        reason: 'Manual reopen rollback test',
        occurredAt: '2026-01-10T00:00:00.000Z',
        onIssueOpenedTransition: async () => {
          throw new Error('Hook failed on manual reopen');
        },
      })
    ).rejects.toThrow('Hook failed on manual reopen');

    expect((await getReconciliationIssue(db, tenant, issueId))?.status).toBe('resolved');

    const manualReopen = await reopenReconciliationIssue(db, tenant, {
      issueId,
      actor: 'ops-lead',
      reason: 'Customer reported missing credit',
      occurredAt: '2026-01-10T01:00:00.000Z',
    });
    expect(manualReopen.issue.status).toBe('open');
    expect(Number(manualReopen.issue.reopen_count)).toBe(2);
    expect(new Date(manualReopen.issue.first_occurred_at).toISOString()).toBe(
      FIRST_OCCURRED
    );
    expect(manualReopen.openedTransition.transitionKind).toBe('reopened');
    expect(manualReopen.openedTransition.sequenceNumber).toBe(5);
  });

  it('resolves targeted affected bindings accurately across subject_mapping (with pool funding links), supplier_offer, mapping_review, and bindings targets', async () => {
    const tenant = await createTenant(db, 'S9 Targeted Repair Resolution Tenant');
    const { serviceTypeId, vendorId } = await seedServiceTypeAndVendor(
      db,
      tenant,
      'targets'
    );

    const prod = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'Targeted Product',
        sku: 'S9-TGT-1',
        custom_service_type_id: serviceTypeId,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 10000,
      })
    );

    const clientA = await createClient(db, tenant, 'Target Client A');
    const clientB = await createClient(db, tenant, 'Target Client B');
    const clientC = await createClient(db, tenant, 'Target Client C');

    const contractA = await seedFixedProductContract(db, tenant, {
      clientId: clientA,
      contractName: 'Contract A',
      lineName: 'Line A',
      serviceId: prod.serviceId,
      quantity: 10,
    });
    const contractB = await seedFixedProductContract(db, tenant, {
      clientId: clientB,
      contractName: 'Contract B',
      lineName: 'Line B',
      serviceId: prod.serviceId,
      quantity: 10,
    });
    const contractC = await seedFixedProductContract(db, tenant, {
      clientId: clientC,
      contractName: 'Contract C',
      lineName: 'Line C',
      serviceId: prod.serviceId,
      quantity: 10,
    });

    const procConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'synthetic-distributor',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Target Dist',
      credentialSecretRefs: { client_secret: 'sec' },
    });
    const consConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'synthetic-directory',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Target Dir',
      credentialSecretRefs: { api_token: 'tok' },
    });

    const offer1 = await upsertSupplierOffer(db, tenant, {
      vendorId,
      serviceId: prod.serviceId,
      connectionId: procConn.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'dist-ns',
      offerKey: 'tgt-offer-1',
      offerName: 'Offer 1',
      costAuthorityPolicy: 'provider_api',
    });
    const offer2 = await upsertSupplierOffer(db, tenant, {
      vendorId,
      serviceId: prod.serviceId,
      connectionId: procConn.connection_id,
      accountScope: 'acct-2',
      providerNamespace: 'dist-ns',
      offerKey: 'tgt-offer-2',
      offerName: 'Offer 2 (Different Offer)',
      costAuthorityPolicy: 'provider_api',
    });

    const subIdentity = await upsertMarketplaceExternalIdentity(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'dist-ns',
      entityFamily: 'subscription_term',
      externalId: 'tgt-sub-1',
    });
    const subMapping = await upsertSubscriptionMapping(db, tenant, {
      connectionId: procConn.connection_id,
      externalIdentityId: subIdentity.identity_id,
      serviceId: prod.serviceId,
      supplierOfferId: offer1.supplier_offer_id,
      unitOfMeasure: 'seat',
      resolvedBy: 'ops',
    });
    const poolIdentity = await upsertMarketplaceExternalIdentity(db, tenant, {
      connectionId: consConn.connection_id,
      accountScope: 'dir-1',
      providerNamespace: 'entra-ns',
      entityFamily: 'pool',
      externalId: 'tgt-pool-1',
    });
    const poolMapping = await upsertPoolMapping(db, tenant, {
      connectionId: consConn.connection_id,
      externalIdentityId: poolIdentity.identity_id,
      serviceId: prod.serviceId,
      unitOfMeasure: 'seat',
      resolvedBy: 'ops',
    });
    await linkSubscriptionToPool(db, tenant, {
      poolSubjectMappingId: poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: subMapping.subject_mapping_id,
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const { policy: markupPolicy } = await createPricingPolicy(db, tenant, {
      policyKey: 'tgt-markup',
      policyName: 'Target Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.150000',
        currencyCode: 'USD',
        unitOfMeasure: 'seat',
        costAuthorityPolicy: 'provider_api',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    // Client B uses derived pricing with NO explicit offer pin -> impacted by Offer 1 on same service
    await assignContractItemPricingPolicy(db, tenant, {
      serviceId: prod.serviceId,
      clientContractId: contractB.clientContractId,
      contractLineId: contractB.contractLineId,
      configId: contractB.configId,
      policyId: markupPolicy.policy_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Binding A: pool-backed (funded by subMapping), explicitly pinned to offer1
    const bindingA = await createContractItemBinding(db, tenant, {
      clientContractId: contractA.clientContractId,
      contractLineId: contractA.contractLineId,
      serviceId: prod.serviceId,
      configId: contractA.configId,
      subjectMappingId: poolMapping.subject_mapping_id,
      supplierOfferId: offer1.supplier_offer_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    // Binding B: contracted, no offer pin, derived pricing on prod
    const bindingB = await createContractItemBinding(db, tenant, {
      clientContractId: contractB.clientContractId,
      contractLineId: contractB.contractLineId,
      serviceId: prod.serviceId,
      configId: contractB.configId,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    // Binding C: explicitly pinned to offer2 (different offer) -> must NOT match offer1
    const bindingC = await createContractItemBinding(db, tenant, {
      clientContractId: contractC.clientContractId,
      contractLineId: contractC.contractLineId,
      serviceId: prod.serviceId,
      configId: contractC.configId,
      supplierOfferId: offer2.supplier_offer_id,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const PERIOD_START = '2026-01-01T00:00:00.000Z';
    const PERIOD_END = '2026-02-01T00:00:00.000Z';

    // 1. subject_mapping on funding subscription traverses marketplace_pool_funding_links -> Binding A
    const byFundingSub = await findAffectedBindingsForMappingRepair(db, tenant, {
      target: {
        kind: 'subject_mapping',
        subjectMappingId: subMapping.subject_mapping_id,
      },
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(byFundingSub.map((b) => b.binding_id)).toEqual([bindingA.binding_id]);

    // 2. supplier_offer on offer1 matches Binding A (pinned) + Binding B (derived, unpinned), EXCLUDES Binding C (pinned to offer2)
    const byOffer1 = await findAffectedBindingsForMappingRepair(db, tenant, {
      target: { kind: 'supplier_offer', supplierOfferId: offer1.supplier_offer_id },
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(byOffer1.map((b) => b.binding_id)).toEqual(
      [bindingA.binding_id, bindingB.binding_id].sort()
    );

    // 3. mapping_review (offer + account + subscription_term)
    const offerReview = await recordMappingReview(db, tenant, {
      subjectKind: 'offer',
      subjectKey: 'rev-offer-1',
      reviewStatus: 'unmapped',
      supplierOfferId: offer1.supplier_offer_id,
      reasonCode: 'unmatched_sku',
      reasonDetail: 'Needs product link',
    });
    const byOfferReview = await findAffectedBindingsForMappingRepair(db, tenant, {
      target: { kind: 'mapping_review', reviewId: offerReview.review_id },
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(byOfferReview.map((b) => b.binding_id)).toEqual(
      [bindingA.binding_id, bindingB.binding_id].sort()
    );

    const acctMapping = await upsertAccountMapping(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'dist-ns',
      scopeKind: 'shared_pool',
      resolvedBy: 'ops',
    });
    const acctReview = await recordMappingReview(db, tenant, {
      subjectKind: 'account',
      subjectKey: 'rev-acct-1',
      reviewStatus: 'unmapped',
      accountMappingId: acctMapping.account_mapping_id,
      connectionId: procConn.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'dist-ns',
      reasonCode: 'unmapped_account',
      reasonDetail: 'Needs account link',
    });
    const byAcctReview = await findAffectedBindingsForMappingRepair(db, tenant, {
      target: { kind: 'mapping_review', reviewId: acctReview.review_id },
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(byAcctReview.map((b) => b.binding_id)).toEqual(
      [bindingA.binding_id, bindingB.binding_id].sort()
    );

    // 4. explicit bindings subset + fail-fast on nonexistent binding
    const byExplicit = await findAffectedBindingsForMappingRepair(db, tenant, {
      target: { kind: 'bindings', bindingIds: [bindingC.binding_id] },
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(byExplicit.map((b) => b.binding_id)).toEqual([bindingC.binding_id]);

    await expect(
      findAffectedBindingsForMappingRepair(db, tenant, {
        target: { kind: 'bindings', bindingIds: [randomUUID()] },
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).rejects.toMatchObject({ code: 'binding_not_found' });

    await expect(
      findAffectedBindingsForMappingRepair(db, tenant, {
        target: { kind: 'mapping_review', reviewId: randomUUID() },
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).rejects.toThrow(MarketplaceReconciliationIssueError);
  });

  it('excludes fixed_rate and higher-precedence different-offer contract-item overrides when a product-level policy points to Offer 1', async () => {
    const tenant = await createTenant(db, 'S9 Offer Precedence Isolation Tenant');
    const { serviceTypeId, vendorId } = await seedServiceTypeAndVendor(
      db,
      tenant,
      'offer-prec'
    );

    const prod = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'Precedence Product',
        sku: 'S9-PREC-1',
        custom_service_type_id: serviceTypeId,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 10000,
      })
    );

    const clientInherited = await createClient(db, tenant, 'Client Inherited Product Policy');
    const clientFixedOverride = await createClient(db, tenant, 'Client Fixed Override');
    const clientOffer2Override = await createClient(db, tenant, 'Client Offer2 Override');
    const clientCostOnly = await createClient(db, tenant, 'Client CostOnly Inherited');

    const contractInherited = await seedFixedProductContract(db, tenant, {
      clientId: clientInherited,
      contractName: 'Inherited Contract',
      lineName: 'Inherited Line',
      serviceId: prod.serviceId,
      quantity: 10,
    });
    const contractFixed = await seedFixedProductContract(db, tenant, {
      clientId: clientFixedOverride,
      contractName: 'Fixed Override Contract',
      lineName: 'Fixed Override Line',
      serviceId: prod.serviceId,
      quantity: 10,
    });
    const contractOffer2 = await seedFixedProductContract(db, tenant, {
      clientId: clientOffer2Override,
      contractName: 'Offer2 Override Contract',
      lineName: 'Offer2 Override Line',
      serviceId: prod.serviceId,
      quantity: 10,
    });
    const contractCostOnly = await seedFixedProductContract(db, tenant, {
      clientId: clientCostOnly,
      contractName: 'CostOnly Contract',
      lineName: 'CostOnly Line',
      serviceId: prod.serviceId,
      quantity: 10,
    });

    const offer1 = await upsertSupplierOffer(db, tenant, {
      vendorId,
      serviceId: prod.serviceId,
      offerKey: 'prec-offer-1',
      offerName: 'Precedence Offer 1',
      costAuthorityPolicy: 'provider_api',
    });
    const offer2 = await upsertSupplierOffer(db, tenant, {
      vendorId,
      serviceId: prod.serviceId,
      offerKey: 'prec-offer-2',
      offerName: 'Precedence Offer 2',
      costAuthorityPolicy: 'provider_api',
    });

    const { policy: markupPolicy } = await createPricingPolicy(db, tenant, {
      policyKey: 'prec-markup-20',
      policyName: 'Precedence 20% Markup',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.200000',
        currencyCode: 'USD',
        unitOfMeasure: 'seat',
        costAuthorityPolicy: 'provider_api',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });

    // Product-level derived pricing policy points to Offer 1
    await assignProductPricingPolicy(db, tenant, {
      serviceId: prod.serviceId,
      policyId: markupPolicy.policy_id,
      supplierOfferId: offer1.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Contract-item fixed_rate override (supersedes product-level Offer 1 policy)
    await assignContractItemPricingPolicy(db, tenant, {
      serviceId: prod.serviceId,
      clientContractId: contractFixed.clientContractId,
      contractLineId: contractFixed.contractLineId,
      configId: contractFixed.configId,
      pricingOverrideMode: 'fixed_rate',
      fixedUnitPrice: '99.000000',
      fixedCurrencyCode: 'USD',
      fixedUnitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Contract-item policy override pinned to Offer 2 (supersedes product-level Offer 1 policy)
    await assignContractItemPricingPolicy(db, tenant, {
      serviceId: prod.serviceId,
      clientContractId: contractOffer2.clientContractId,
      contractLineId: contractOffer2.contractLineId,
      configId: contractOffer2.configId,
      policyId: markupPolicy.policy_id,
      supplierOfferId: offer2.supplier_offer_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Bindings (all with supplierOfferId = null so they rely on pricing policy precedence)
    const bindingInherited = await createContractItemBinding(db, tenant, {
      clientContractId: contractInherited.clientContractId,
      contractLineId: contractInherited.contractLineId,
      serviceId: prod.serviceId,
      configId: contractInherited.configId,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const bindingFixed = await createContractItemBinding(db, tenant, {
      clientContractId: contractFixed.clientContractId,
      contractLineId: contractFixed.contractLineId,
      serviceId: prod.serviceId,
      configId: contractFixed.configId,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const bindingOffer2 = await createContractItemBinding(db, tenant, {
      clientContractId: contractOffer2.clientContractId,
      contractLineId: contractOffer2.contractLineId,
      serviceId: prod.serviceId,
      configId: contractOffer2.configId,
      quantityAuthority: 'contracted',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const bindingCostOnly = await createContractItemBinding(db, tenant, {
      clientContractId: contractCostOnly.clientContractId,
      contractLineId: contractCostOnly.contractLineId,
      serviceId: prod.serviceId,
      configId: contractCostOnly.configId,
      quantityAuthority: 'cost_only',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const PERIOD_START = '2026-01-01T00:00:00.000Z';
    const PERIOD_END = '2026-02-01T00:00:00.000Z';

    const affectedOffer1 = await findAffectedBindingsForMappingRepair(db, tenant, {
      target: { kind: 'supplier_offer', supplierOfferId: offer1.supplier_offer_id },
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    const affectedOffer1Ids = affectedOffer1.map((b) => b.binding_id);

    // Inherited derived binding and cost_only binding inheriting Offer 1 are included;
    // fixed_rate override and Offer 2 contract-item override are BOTH excluded!
    expect(affectedOffer1Ids).toEqual(
      [bindingInherited.binding_id, bindingCostOnly.binding_id].sort()
    );
    expect(affectedOffer1Ids).not.toContain(bindingFixed.binding_id);
    expect(affectedOffer1Ids).not.toContain(bindingOffer2.binding_id);

    // Conversely, Offer 2 matches ONLY bindingOffer2
    const affectedOffer2 = await findAffectedBindingsForMappingRepair(db, tenant, {
      target: { kind: 'supplier_offer', supplierOfferId: offer2.supplier_offer_id },
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(affectedOffer2.map((b) => b.binding_id)).toEqual([bindingOffer2.binding_id]);
  });
});
