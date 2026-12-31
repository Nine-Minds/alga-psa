import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Forward `@enterprise/lib/integrations/marketplace` to the real EE implementation
// so the dark CE-safe billing bridge (`readMarketplaceProfitabilityCostsBridge`)
// can also be verified end-to-end against migrated PostgreSQL.
vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace')
);

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { readMarketplaceProfitabilityCostsBridge } from '../../../../packages/billing/src/services/enterpriseMarketplaceBridge';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceProfitabilityError,
  applyIdentityPartitionResolver,
  closeContractItemBinding,
  createContractItemBinding,
  createStaticIdentityPartitionResolver,
  insertMarketplaceConnection,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  readMarketplaceProfitabilityCosts,
  readProfitabilityCostsByClient,
  readProfitabilityCostsByContract,
  readProfitabilityCostsByPool,
  recordSupplierOfferCost,
  upsertAccountMapping,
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
 * T013 — Profitability dated cost & allocation query layer against real
 * migrated PostgreSQL (plan pl-1c2265e9, slice S13, feature F028).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceProfitability.integration.test.ts --coverage.enabled=false
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s13_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s13-migrations-')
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

async function seedContractAssignment(
  conn: Knex,
  tenant: string,
  input: {
    clientId: string;
    contractId: string;
    contractLineId: string;
    serviceId: string;
    quantity: number;
    unitPrice?: number;
  }
): Promise<{ clientContractId: string; configId: string }> {
  const clientContractId = randomUUID();
  await tenantDb(conn, tenant).table('client_contracts').insert({
    tenant,
    client_contract_id: clientContractId,
    client_id: input.clientId,
    contract_id: input.contractId,
    start_date: '2026-01-01',
    end_date: '2027-01-01',
    renewal_cycle_end: '2027-01-01',
    status: 'pending',
    is_active: true,
  });

  const configId = randomUUID();
  await tenantDb(conn, tenant).table('contract_line_service_configuration').insert({
    tenant,
    config_id: configId,
    contract_line_id: input.contractLineId,
    service_id: input.serviceId,
    configuration_type: 'fixed',
    quantity: input.quantity,
  });

  return { clientContractId, configId };
}

async function seedSharedPoolEnvironment(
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
    contract_name: `Shared Template ${suffix}`,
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
  });

  const assignA = await seedContractAssignment(conn, tenant, {
    clientId: clientAId,
    contractId: sharedContractId,
    contractLineId: sharedContractLineId,
    serviceId: product.serviceId,
    quantity: 20,
  });
  const assignB = await seedContractAssignment(conn, tenant, {
    clientId: clientBId,
    contractId: sharedContractId,
    contractLineId: sharedContractLineId,
    serviceId: product.serviceId,
    quantity: 14,
  });

  const connection = await insertMarketplaceConnection(conn, tenant, {
    providerKey: `dist-${suffix}`,
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Distributor ${suffix}`,
    status: 'active',
    credentialSecretRefs: { api_key: `secret-ref-${suffix}` },
  });

  const source = await insertMarketplaceSource(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: `shared-pool-${suffix}`,
    providerNamespace: 'dist-ns',
    readerKind: 'procurement',
    streamKey: `subs-${suffix}`,
    feedMode: 'snapshot',
    status: 'active',
  });

  const poolIdentity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: `shared-pool-${suffix}`,
    providerNamespace: 'dir-ns',
    entityFamily: 'pool',
    externalId: `pool-${suffix}`,
    displayName: `M365 Shared Pool ${suffix}`,
  });

  const sub1Identity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: `shared-pool-${suffix}`,
    providerNamespace: 'dist-ns',
    entityFamily: 'subscription_term',
    externalId: `sub-1-${suffix}`,
    displayName: `Procurement Sub 1 ${suffix}`,
  });

  const sub2Identity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: `shared-pool-${suffix}`,
    providerNamespace: 'dist-ns',
    entityFamily: 'subscription_term',
    externalId: `sub-2-${suffix}`,
    displayName: `Procurement Sub 2 ${suffix}`,
  });

  const offer = await upsertSupplierOffer(conn, tenant, {
    offerKey: `offer-m365-${suffix}`,
    vendorId,
    serviceId: product.serviceId,
    offerName: `M365 E3 Monthly ${suffix}`,
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    unitOfMeasure: 'seat',
    currencyCode: 'USD',
    mappingStatus: 'mapped',
  });

  const poolMapping = await upsertPoolMapping(conn, tenant, {
    connectionId: connection.connection_id,
    externalIdentityId: poolIdentity.identity_id,
    serviceId: product.serviceId,
    unitOfMeasure: 'seat',
  });

  const sub1Mapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: connection.connection_id,
    externalIdentityId: sub1Identity.identity_id,
    serviceId: product.serviceId,
    supplierOfferId: offer.supplier_offer_id,
    unitOfMeasure: 'seat',
  });

  const sub2Mapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: connection.connection_id,
    externalIdentityId: sub2Identity.identity_id,
    serviceId: product.serviceId,
    supplierOfferId: offer.supplier_offer_id,
    unitOfMeasure: 'seat',
  });

  // Link BOTH subscriptions to the single pool (25 + 15 = 40 funded seats).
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

  await insertMarketplaceObservationDeduplicated(conn, tenant, {
    connectionId: connection.connection_id,
    sourceId: source.source_id,
    identityId: sub1Identity.identity_id,
    entityFamily: 'subscription_term',
    measure: 'purchased_seats',
    unit: 'seat',
    quantityValue: '25.000000',
    effectiveStart: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T02:00:00.000Z',
    sourceEvidenceRef: `obs-sub1-${suffix}`,
    contentFingerprint: `fp-sub1-${suffix}`,
    valueStatus: 'present',
    completeness: 'complete',
  });

  await insertMarketplaceObservationDeduplicated(conn, tenant, {
    connectionId: connection.connection_id,
    sourceId: source.source_id,
    identityId: sub2Identity.identity_id,
    entityFamily: 'subscription_term',
    measure: 'purchased_seats',
    unit: 'seat',
    quantityValue: '15.000000',
    effectiveStart: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T02:00:00.000Z',
    sourceEvidenceRef: `obs-sub2-${suffix}`,
    contentFingerprint: `fp-sub2-${suffix}`,
    valueStatus: 'present',
    completeness: 'complete',
  });

  return {
    serviceTypeId,
    vendorId,
    product,
    clientAId,
    clientBId,
    sharedContractId,
    sharedContractLineId,
    assignA,
    assignB,
    connection,
    source,
    offer,
    poolMapping,
    sub1Mapping,
    sub2Mapping,
    sub1Identity,
    sub2Identity,
  };
}

describeDb('T013 — Marketplace profitability dated cost & allocation query layer (PostgreSQL)', () => {
  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName,
      migrationsDir: mergedMigrationsDir,
      runSeeds: false,
    });
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await db.destroy();
    }
    const adminCleanup = await createAdminKnex('postgres');
    try {
      await adminCleanup.raw(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
        [databaseName]
      );
      await adminCleanup.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await adminCleanup.destroy();
    }
    if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('T013 core: reconciles estimated cost, finalized statement, and residual pool capacity without double counting', async () => {
    const tenant = await createTenant(db, 's13-core');
    const env = await seedSharedPoolEnvironment(db, tenant, 'core');

    // Allocate 36 of 40 funded seats:
    //   Client A = 20 unique seats
    //   Client B = 14 unique seats
    //   Unallocated = 1 seat
    //   Conflicting (held) = 1 seat (between Client A and Client B)
    //   Unused capacity residual = 4 seats (40 - 36)
    const resolver = createStaticIdentityPartitionResolver('s13-core-resolver', (subject) => {
      if (subject.allocationSubjectKey === 'block-a') {
        return {
          allocationSubjectKey: subject.allocationSubjectKey,
          status: 'unique',
          clientId: env.clientAId,
        };
      }
      if (subject.allocationSubjectKey === 'block-b') {
        return {
          allocationSubjectKey: subject.allocationSubjectKey,
          status: 'unique',
          clientId: env.clientBId,
        };
      }
      if (subject.allocationSubjectKey === 'orphan-user') {
        return {
          allocationSubjectKey: subject.allocationSubjectKey,
          status: 'unallocated',
          clientId: null,
          reasonCode: 'no_matching_client_partition',
        };
      }
      return {
        allocationSubjectKey: subject.allocationSubjectKey,
        status: 'conflicting',
        clientId: null,
        candidateClientIds: [env.clientAId, env.clientBId],
        isHeld: true,
        reasonCode: 'multiple_matching_client_partitions',
      };
    });

    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      resolver,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T03:00:00.000Z',
      subjects: [
        { allocationSubjectKey: 'block-a', quantity: '20.000000', unit: 'seat' },
        { allocationSubjectKey: 'block-b', quantity: '14.000000', unit: 'seat' },
        { allocationSubjectKey: 'orphan-user', quantity: '1.000000', unit: 'seat' },
        { allocationSubjectKey: 'ambiguous-user', quantity: '1.000000', unit: 'seat' },
      ],
    });

    // Record estimated unit cost: $80.00/seat for Jan 2026 (observed Jan 2).
    const estCost = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-02T00:00:00.000Z',
      obligationKey: 'obl-2026-01',
      sourceEvidenceRef: 'api-rate-2026-01',
      contentFingerprint: 'fp-est-jan-80',
    });

    // Record finalized statement charge: $3,360.00 for 40 seats ($84/seat), observed Feb 3.
    const finalStmt = await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '84.000000',
      quantity: '40.000000',
      totalAmount: '3360.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-03T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-02-01T00:00:00.000Z',
      obligationKey: 'obl-2026-01',
      sourceEvidenceRef: 'stmt-2026-01-final',
      contentFingerprint: 'fp-stmt-jan-3360',
    });

    // 1) Before the final statement was observed (observedAsOf = Jan 20): only estimate applies.
    const beforeStmt = await readProfitabilityCostsByPool(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      observedAsOf: '2026-01-20T00:00:00.000Z',
    });

    expect(beforeStmt.hasFinalStatements).toBe(false);
    expect(beforeStmt.hasEstimatedCosts).toBe(true);
    expect(beforeStmt.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '2720.000000', // (20 + 14) * 80
      unattributedResidualTotal: '480.000000', // (4 unused + 1 unalloc + 1 conflict) * 80
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '3200.000000', // 40 * 80 counted exactly once across 2 funding subs
      finalTotal: '0.000000',
      estimatedTotal: '3200.000000',
      replacedEstimatedTotal: '0.000000',
    });

    // 2) After the final statement arrives: actuals replace covered estimates with ZERO double counting.
    const afterStmt = await readProfitabilityCostsByPool(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    expect(afterStmt.hasFinalStatements).toBe(true);
    expect(afterStmt.hasEstimatedCosts).toBe(false);
    expect(afterStmt.hasUnattributedResidual).toBe(true);
    expect(afterStmt.currencies).toEqual(['USD']);
    expect(afterStmt.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '2856.000000', // Client A (1680) + Client B (1176)
      unattributedResidualTotal: '504.000000', // Unused 4 (336) + Unalloc 1 (84) + Conflicting 1 (84)
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '3360.000000', // Exact conservation — zero double counting!
      finalTotal: '3360.000000',
      estimatedTotal: '0.000000',
      replacedEstimatedTotal: '3200.000000',
    });

    // Verify residual lines appear explicitly ONCE (not duplicated per funding link).
    const unusedLines = afterStmt.unattributedResidualLines.filter(
      (l) => l.attributionKind === 'unattributed_pool_unused'
    );
    expect(unusedLines).toHaveLength(1);
    expect(unusedLines[0].quantity).toBe('4.000000');
    expect(unusedLines[0].totalCost).toBe('336.000000');
    expect(unusedLines[0].finality).toBe('final');
    expect(unusedLines[0].replacedEstimatedCostEntryIds).toEqual([
      estCost.entry.cost_entry_id,
    ]);

    const unallocatedLines = afterStmt.unattributedResidualLines.filter(
      (l) => l.attributionKind === 'unattributed_pool_unallocated'
    );
    expect(unallocatedLines).toHaveLength(1);
    expect(unallocatedLines[0].quantity).toBe('1.000000');
    expect(unallocatedLines[0].totalCost).toBe('84.000000');

    const conflictingLines = afterStmt.unattributedResidualLines.filter(
      (l) => l.attributionKind === 'unattributed_pool_conflicting'
    );
    expect(conflictingLines).toHaveLength(1);
    expect(conflictingLines[0].quantity).toBe('1.000000');
    expect(conflictingLines[0].totalCost).toBe('84.000000');

    // Verify replaced estimate provenance & review flags (amount variance + held conflict).
    expect(afterStmt.replacedEstimates).toHaveLength(1);
    expect(afterStmt.replacedEstimates[0]).toMatchObject({
      estimatedCostEntryId: estCost.entry.cost_entry_id,
      replacedByFinalCostEntryId: finalStmt.entry.cost_entry_id,
      currencyCode: 'USD',
      estimatedUnitCost: '80.000000',
    });

    const amountVar = afterStmt.reviewFlags.find(
      (f) => f.code === 'statement_amount_variance'
    );
    expect(amountVar).toMatchObject({
      currencyCode: 'USD',
      estimatedAmount: '3200.000000',
      finalAmount: '3360.000000',
      deltaAmount: '160.000000',
    });
    expect(afterStmt.reviewFlags.some((f) => f.code === 'held_allocation_conflict')).toBe(
      true
    );
  });

  it('keeps distinct currencies separate across offers/statements, flags unmatched differences & mismatches without mutating DB', async () => {
    const tenant = await createTenant(db, 's13-currencies');
    const env = await seedSharedPoolEnvironment(db, tenant, 'curr');

    // Allocate Client A = 20, Client B = 20 in pool (USD).
    const resolver = createStaticIdentityPartitionResolver('s13-curr-res', (s) => ({
      allocationSubjectKey: s.allocationSubjectKey,
      status: 'unique',
      clientId: s.allocationSubjectKey === 'a' ? env.clientAId : env.clientBId,
    }));
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      resolver,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      subjects: [
        { allocationSubjectKey: 'a', quantity: '20.000000', unit: 'seat' },
        { allocationSubjectKey: 'b', quantity: '20.000000', unit: 'seat' },
      ],
    });

    // Pool USD offer: estimate $80/seat + final statement with quantity variance (42 vs 40) + extra orphan statement + mismatched GBP statement.
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-02T00:00:00.000Z',
      obligationKey: 'obl-pool-jan',
      sourceEvidenceRef: 'ev-pool-est-usd',
      contentFingerprint: 'fp-pool-est-usd',
    });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'USD',
      quantity: '42.000000',
      totalAmount: '3400.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-02-01T00:00:00.000Z',
      obligationKey: 'obl-pool-jan',
      sourceEvidenceRef: 'ev-pool-stmt-usd',
      contentFingerprint: 'fp-pool-stmt-usd',
    });

    // Unmatched orphan final statement (distinct obligation key, no estimate) in USD.
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'USD',
      totalAmount: '150.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-02-01T00:00:00.000Z',
      obligationKey: 'obl-orphan-fee',
      sourceEvidenceRef: 'ev-pool-stmt-orphan',
      contentFingerprint: 'fp-pool-stmt-orphan',
    });

    // Mismatched-currency final statement (GBP vs USD offer/estimate) on same obligation.
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'GBP',
      totalAmount: '2600.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-02-01T00:00:00.000Z',
      obligationKey: 'obl-pool-jan',
      sourceEvidenceRef: 'ev-pool-stmt-gbp',
      contentFingerprint: 'fp-pool-stmt-gbp',
    });

    // Second product + EUR offer bound directly to Client A (`cost_only` contract binding).
    const eurProduct = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'EU Backup Seat',
        sku: 'EU-BACKUP-1',
        custom_service_type_id: env.serviceTypeId,
        cost_currency: 'EUR',
        currency_code: 'EUR',
        default_rate: 5000,
      })
    );

    const eurOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'offer-eu-backup',
      vendorId: env.vendorId,
      serviceId: eurProduct.serviceId,
      offerName: 'EU Backup Monthly',
      unitOfMeasure: 'seat',
      currencyCode: 'EUR',
      mappingStatus: 'mapped',
    });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: eurOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'EUR',
      unitCost: '12.500000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'ev-eur-est',
      contentFingerprint: 'fp-eur-est',
    });

    const eurContractId = randomUUID();
    await tenantDb(db, tenant).table('contracts').insert({
      tenant,
      contract_id: eurContractId,
      contract_name: 'EU Backup Contract',
      billing_frequency: 'monthly',
      is_active: true,
      status: 'active',
      is_template: false,
      currency_code: 'EUR',
    });
    const eurLineId = randomUUID();
    await tenantDb(db, tenant).table('contract_lines').insert({
      tenant,
      contract_line_id: eurLineId,
      contract_line_name: 'EU Backup Line',
      billing_frequency: 'monthly',
      contract_id: eurContractId,
      is_active: true,
      is_template: false,
      billing_timing: 'arrears',
    });
    const eurAssignA = await seedContractAssignment(db, tenant, {
      clientId: env.clientAId,
      contractId: eurContractId,
      contractLineId: eurLineId,
      serviceId: eurProduct.serviceId,
      quantity: 10,
    });

    // Bind Client A to pool (`assigned`) AND to EU backup (`cost_only`).
    await createContractItemBinding(db, tenant, {
      clientContractId: env.assignA.clientContractId,
      contractLineId: env.sharedContractLineId,
      serviceId: env.product.serviceId,
      configId: env.assignA.configId,
      subjectMappingId: env.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    await createContractItemBinding(db, tenant, {
      clientContractId: eurAssignA.clientContractId,
      contractLineId: eurLineId,
      serviceId: eurProduct.serviceId,
      configId: eurAssignA.configId,
      supplierOfferId: eurOffer.supplier_offer_id,
      quantityAuthority: 'cost_only',
      measure: 'contracted_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Direct client-mapped offer with an unmatched final statement (no binding/subscription).
    await upsertAccountMapping(db, tenant, {
      connectionId: env.connection.connection_id,
      accountScope: 'client-a-direct-acct',
      providerNamespace: 'dist-ns',
      scopeKind: 'client',
      clientId: env.clientAId,
    });
    const directOfferIdentity = await upsertMarketplaceExternalIdentity(db, tenant, {
      connectionId: env.connection.connection_id,
      accountScope: 'client-a-direct-acct',
      providerNamespace: 'dist-ns',
      entityFamily: 'offer',
      externalId: 'direct-orphan-offer',
      displayName: 'Direct Orphan Addon',
    });
    const directOffer = await upsertSupplierOffer(db, tenant, {
      connectionId: env.connection.connection_id,
      externalIdentityId: directOfferIdentity.identity_id,
      vendorId: env.vendorId,
      serviceId: eurProduct.serviceId,
      offerName: 'Direct Orphan Addon',
      unitOfMeasure: 'seat',
      currencyCode: 'EUR',
      mappingStatus: 'mapped',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: directOffer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'EUR',
      totalAmount: '45.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-02-01T00:00:00.000Z',
      obligationKey: 'obl-direct-unmatched',
      sourceEvidenceRef: 'ev-direct-unmatched',
      contentFingerprint: 'fp-direct-unmatched',
    });

    const countBefore = await tenantDb(db, tenant)
      .table('marketplace_offer_costs')
      .count('* as cnt')
      .first();

    // 1) Pool scope read: distinct USD + GBP (no FX), flags for amount variance, quantity variance, unmatched statement, and currency mismatch.
    const poolResult = await readProfitabilityCostsByPool(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    expect(poolResult.currencies).toEqual(['GBP', 'USD']);
    expect(poolResult.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '3400.000000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '150.000000',
      effectiveTotal: '3550.000000',
      finalTotal: '3550.000000',
      estimatedTotal: '0.000000',
      replacedEstimatedTotal: '3200.000000',
    });
    expect(poolResult.totalsByCurrency.GBP).toEqual({
      currencyCode: 'GBP',
      attributedTotal: '0.000000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '2600.000000',
      effectiveTotal: '2600.000000',
      finalTotal: '2600.000000',
      estimatedTotal: '0.000000',
      replacedEstimatedTotal: '0.000000',
    });

    const poolFlagCodes = new Set(poolResult.reviewFlags.map((f) => f.code));
    expect(poolFlagCodes.has('statement_amount_variance')).toBe(true);
    expect(poolFlagCodes.has('statement_quantity_variance')).toBe(true);
    expect(poolFlagCodes.has('unmatched_final_statement')).toBe(true);
    expect(poolFlagCodes.has('statement_currency_mismatch')).toBe(true);

    const qtyFlag = poolResult.reviewFlags.find(
      (f) => f.code === 'statement_quantity_variance'
    );
    expect(qtyFlag).toMatchObject({
      expectedQuantity: '40.000000',
      statementQuantity: '42.000000',
      deltaQuantity: '2.000000',
    });

    // 2) Client A read via both EE direct service AND CE-safe billing bridge: distinct USD + EUR totals, zero Client B leakage.
    const clientAResult = await readProfitabilityCostsByClient(db, tenant, {
      clientId: env.clientAId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    expect(clientAResult.currencies).toEqual(['EUR', 'USD']);
    expect(clientAResult.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '1700.000000', // 20/40 of $3,400
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '1700.000000',
      finalTotal: '1700.000000',
      estimatedTotal: '0.000000',
      replacedEstimatedTotal: '1600.000000', // Client A's 20/40 slice of $3,200 (never leaks Client B's share!)
    });
    expect(
      clientAResult.attributedLines.find((l) => l.currencyCode === 'USD')
        ?.coveredEstimatedAmount
    ).toBe('1600.000000');
    expect(clientAResult.totalsByCurrency.EUR).toEqual({
      currencyCode: 'EUR',
      attributedTotal: '125.000000', // 10 * €12.50
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '45.000000', // Direct orphan statement kept visible
      effectiveTotal: '170.000000',
      finalTotal: '45.000000',
      estimatedTotal: '125.000000',
      replacedEstimatedTotal: '0.000000',
    });
    expect(
      clientAResult.lines.every((l) => l.clientId === null || l.clientId === env.clientAId)
    ).toBe(true);
    expect(JSON.stringify(clientAResult)).not.toContain(env.clientBId);

    // Verify CE-safe billing bridge returns identical structured output in EE builds.
    vi.stubEnv('EDITION', 'enterprise');
    const bridgeResult = await readMarketplaceProfitabilityCostsBridge(db, tenant, {
      scope: { kind: 'client', clientId: env.clientAId },
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    expect(bridgeResult.currencies).toEqual(['EUR', 'USD']);
    expect(bridgeResult.totalsByCurrency).toEqual(clientAResult.totalsByCurrency);

    // Confirm strictly read-only: zero DB rows added/modified.
    const countAfter = await tenantDb(db, tenant)
      .table('marketplace_offer_costs')
      .count('* as cnt')
      .first();
    expect(countAfter?.cnt).toBe(countBefore?.cnt);
  });

  it('supports historical asOf & mid-period transfer reads across client, contract, and pool scopes with strict client and tenant isolation', async () => {
    const tenantA = await createTenant(db, 's13-iso-a');
    const tenantB = await createTenant(db, 's13-iso-b');
    const env = await seedSharedPoolEnvironment(db, tenantA, 'hist');

    // Initial Jan 1 shares: Client A = 20, Client B = 16, Unused residual = 4 (40 funded).
    const initialResolver = createStaticIdentityPartitionResolver('hist-init', (s) => ({
      allocationSubjectKey: s.allocationSubjectKey,
      status: 'unique',
      clientId: s.allocationSubjectKey.startsWith('a') ? env.clientAId : env.clientBId,
    }));
    await applyIdentityPartitionResolver(db, tenantA, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      resolver: initialResolver,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      subjects: [
        { allocationSubjectKey: 'a-base', quantity: '19.000000', unit: 'seat' },
        { allocationSubjectKey: 'a-transfer', quantity: '1.000000', unit: 'seat' },
        { allocationSubjectKey: 'b-base', quantity: '16.000000', unit: 'seat' },
      ],
    });

    // Mid-period transfer on Jan 16 (halfway through 30-day window [Jan 1, Jan 31)):
    // `a-transfer` moves from Client A -> Client B (Client A = 19, Client B = 17, Residual = 4).
    const transferResolver = createStaticIdentityPartitionResolver('hist-xfer', (s) => ({
      allocationSubjectKey: s.allocationSubjectKey,
      status: 'unique',
      clientId: env.clientBId,
    }));
    await applyIdentityPartitionResolver(db, tenantA, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      resolver: transferResolver,
      effectiveAt: '2026-01-16T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-16T01:00:00.000Z',
      subjects: [{ allocationSubjectKey: 'a-transfer', quantity: '1.000000', unit: 'seat' }],
    });

    // Rate change: $80/seat in Jan, $84/seat starting Feb 1.
    await recordSupplierOfferCost(db, tenantA, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'rate-80',
      contentFingerprint: 'fp-hist-80',
    });
    await recordSupplierOfferCost(db, tenantA, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '84.000000',
      effectiveStart: '2026-02-01T00:00:00.000Z',
      effectiveEnd: null,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-01T01:00:00.000Z',
      sourceEvidenceRef: 'rate-84',
      contentFingerprint: 'fp-hist-84',
    });

    // Bind BOTH Client A and Client B using the SAME shared template `contract_line_id`.
    await createContractItemBinding(db, tenantA, {
      clientContractId: env.assignA.clientContractId,
      contractLineId: env.sharedContractLineId,
      serviceId: env.product.serviceId,
      configId: env.assignA.configId,
      subjectMappingId: env.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    await createContractItemBinding(db, tenantA, {
      clientContractId: env.assignB.clientContractId,
      contractLineId: env.sharedContractLineId,
      serviceId: env.product.serviceId,
      configId: env.assignB.configId,
      subjectMappingId: env.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Historical asOf before transfer (Jan 10): Client A = 20 * $80 = $1,600.
    const contractAJan10 = await readProfitabilityCostsByContract(db, tenantA, {
      clientContractId: env.assignA.clientContractId,
      contractLineId: env.sharedContractLineId,
      asOf: '2026-01-10T00:00:00.000Z',
    });
    expect(contractAJan10.totalsByCurrency.USD.attributedTotal).toBe('1600.000000');
    expect(contractAJan10.totalsByCurrency.USD.unattributedResidualTotal).toBe('0.000000');
    expect(contractAJan10.poolResiduals[0].unusedCapacityQuantity).toBe('4.000000');
    // Strict contract/client isolation: zero Client B leakage despite shared template line!
    expect(JSON.stringify(contractAJan10)).not.toContain(env.clientBId);

    // Historical asOf after transfer (Jan 20): Client A = 19 * $80 = $1,520, Client B = 17 * $80 = $1,360.
    const contractAJan20 = await readProfitabilityCostsByContract(db, tenantA, {
      clientContractId: env.assignA.clientContractId,
      asOf: '2026-01-20T00:00:00.000Z',
    });
    const contractBJan20 = await readProfitabilityCostsByContract(db, tenantA, {
      clientContractId: env.assignB.clientContractId,
      asOf: '2026-01-20T00:00:00.000Z',
    });
    expect(contractAJan20.totalsByCurrency.USD.attributedTotal).toBe('1520.000000');
    expect(contractBJan20.totalsByCurrency.USD.attributedTotal).toBe('1360.000000');

    // Historical asOf after Feb 1 rate increase ($84): Client A = 19 * $84 = $1,596.
    const contractAFeb10 = await readProfitabilityCostsByContract(db, tenantA, {
      clientContractId: env.assignA.clientContractId,
      asOf: '2026-02-10T00:00:00.000Z',
    });
    expect(contractAFeb10.totalsByCurrency.USD.attributedTotal).toBe('1596.000000');

    // Period read across the transfer [Jan 1, Jan 31) (15 days + 15 days = 30 days):
    // Client A: 20*80*(15/30) + 19*80*(15/30) = 800 + 760 = 1560.000000
    // Client B: 16*80*(15/30) + 17*80*(15/30) = 640 + 680 = 1320.000000
    // Residual: 4*80*(15/30) + 4*80*(15/30) = 160 + 160 = 320.000000
    // Total: 1560 + 1320 + 320 = 3200.000000 (exact conservation, zero double counting!)
    const poolPeriod = await readProfitabilityCostsByPool(db, tenantA, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-31T00:00:00.000Z',
    });
    expect(poolPeriod.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '2880.000000',
      unattributedResidualTotal: '320.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '3200.000000',
      finalTotal: '0.000000',
      estimatedTotal: '3200.000000',
      replacedEstimatedTotal: '0.000000',
    });

    // Cross-tenant isolation: Tenant B cannot query Tenant A's client, contract, or pool.
    await expect(
      readProfitabilityCostsByClient(db, tenantB, {
        clientId: env.clientAId,
        asOf: '2026-01-10T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'client_not_found' });

    await expect(
      readProfitabilityCostsByContract(db, tenantB, {
        clientContractId: env.assignA.clientContractId,
        asOf: '2026-01-10T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'contract_not_found' });

    await expect(
      readProfitabilityCostsByPool(db, tenantB, {
        poolSubjectMappingId: env.poolMapping.subject_mapping_id,
        asOf: '2026-01-10T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'pool_not_found' });
  });

  it('requires explicit cost basis on multi-offer pools and competing cost sources (never invents a blended rate)', async () => {
    const tenant = await createTenant(db, 's13-multioffer');
    const env = await seedSharedPoolEnvironment(db, tenant, 'multi');

    // Create a SECOND distinct supplier offer (annual @ $72/seat) and point Sub 2 to it.
    const annualOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'offer-m365-annual-multi',
      vendorId: env.vendorId,
      serviceId: env.product.serviceId,
      offerName: 'M365 E3 Annual',
      billingTerm: 'annual',
      commitmentTerm: 'annual',
      unitOfMeasure: 'seat',
      currencyCode: 'USD',
      mappingStatus: 'mapped',
    });

    await upsertSubscriptionMapping(db, tenant, {
      connectionId: env.connection.connection_id,
      externalIdentityId: env.sub2Identity.identity_id,
      serviceId: env.product.serviceId,
      supplierOfferId: annualOffer.supplier_offer_id,
      unitOfMeasure: 'seat',
    });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: null,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'api-monthly-80',
      contentFingerprint: 'fp-multi-monthly-80',
    });
    // Also add a competing CSV cost ($82) on the monthly offer without offer-level cost_authority_policy.
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'csv_import',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '82.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: null,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T02:00:00.000Z',
      sourceEvidenceRef: 'csv-monthly-82',
      contentFingerprint: 'fp-multi-monthly-csv-82',
    });

    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: annualOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '72.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: null,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'api-annual-72',
      contentFingerprint: 'fp-multi-annual-72',
    });

    const resolver = createStaticIdentityPartitionResolver('multi-res', (s) => ({
      allocationSubjectKey: s.allocationSubjectKey,
      status: 'unique',
      clientId: env.clientAId,
    }));
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      resolver,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      subjects: [{ allocationSubjectKey: 'u-a', quantity: '30.000000', unit: 'seat' }],
    });

    // 1) Pool read WITHOUT explicit offer selection -> flags `ambiguous_cost_basis`, refuses to blend!
    const ambiguousPool = await readProfitabilityCostsByPool(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      asOf: '2026-01-15T00:00:00.000Z',
    });
    expect(
      ambiguousPool.reviewFlags.some((f) => f.code === 'ambiguous_cost_basis')
    ).toBe(true);
    expect(ambiguousPool.lines.every((l) => l.costStatus === 'ambiguous_cost_basis')).toBe(
      true
    );
    expect(ambiguousPool.lines.every((l) => l.totalCost === null)).toBe(true);
    expect(ambiguousPool.currencies).toEqual([]);

    // 2) Pool read WITH explicit `supplierOfferId` (annualOffer @ $72) -> resolves cleanly!
    const explicitPool = await readMarketplaceProfitabilityCosts(db, tenant, {
      scope: { kind: 'pool', poolSubjectMappingId: env.poolMapping.subject_mapping_id },
      asOf: '2026-01-15T00:00:00.000Z',
      supplierOfferId: annualOffer.supplier_offer_id,
    });
    expect(
      explicitPool.reviewFlags.some((f) => f.code === 'ambiguous_cost_basis')
    ).toBe(false);
    expect(explicitPool.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '2160.000000', // 30 * 72
      unattributedResidualTotal: '720.000000', // 10 * 72
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '2880.000000', // 40 * 72
      finalTotal: '0.000000',
      estimatedTotal: '2880.000000',
      replacedEstimatedTotal: '0.000000',
    });

    // 3) Binding on monthly offer WITH binding-level `cost_authority_policy: 'csv_import'` resolves to $82 cleanly!
    await createContractItemBinding(db, tenant, {
      clientContractId: env.assignA.clientContractId,
      contractLineId: env.sharedContractLineId,
      serviceId: env.product.serviceId,
      configId: env.assignA.configId,
      subjectMappingId: env.poolMapping.subject_mapping_id,
      supplierOfferId: env.offer.supplier_offer_id,
      costAuthorityPolicy: 'csv_import',
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const contractWithPolicy = await readProfitabilityCostsByContract(db, tenant, {
      clientContractId: env.assignA.clientContractId,
      asOf: '2026-01-15T00:00:00.000Z',
    });
    expect(
      contractWithPolicy.reviewFlags.some((f) => f.code === 'ambiguous_cost_basis')
    ).toBe(false);
    expect(contractWithPolicy.totalsByCurrency.USD.attributedTotal).toBe('2460.000000'); // 30 * $82
    expect(contractWithPolicy.attributedLines[0].sourceKind).toBe('csv_import');

    // 4) Pool read pointing to monthly offer WITHOUT cost_authority_policy flags competing sources `ambiguous_cost_basis`.
    const competingSourcesPool = await readProfitabilityCostsByPool(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      asOf: '2026-01-15T00:00:00.000Z',
      supplierOfferId: env.offer.supplier_offer_id,
    });
    expect(
      competingSourcesPool.reviewFlags.some((f) => f.code === 'ambiguous_cost_basis')
    ).toBe(true);
    expect(competingSourcesPool.lines.every((l) => l.totalCost === null)).toBe(true);

    // Confirm invalid input fails fast with typed error.
    await expect(
      readMarketplaceProfitabilityCosts(db, tenant, {
        scope: { kind: 'pool', poolSubjectMappingId: env.poolMapping.subject_mapping_id },
      })
    ).rejects.toBeInstanceOf(MarketplaceProfitabilityError);
  });

  it('clips period queries to binding effective intervals across contiguous mid-period handoffs without double counting', async () => {
    const tenant = await createTenant(db, 's13-handoff');
    const env = await seedSharedPoolEnvironment(db, tenant, 'handoff');

    // Pool allocation: Client A = 20, Client B = 20 (total 40 funded).
    const resolver = createStaticIdentityPartitionResolver('handoff-res', (s) => ({
      allocationSubjectKey: s.allocationSubjectKey,
      status: 'unique',
      clientId: s.allocationSubjectKey === 'a' ? env.clientAId : env.clientBId,
    }));
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      resolver,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      subjects: [
        { allocationSubjectKey: 'a', quantity: '20.000000', unit: 'seat' },
        { allocationSubjectKey: 'b', quantity: '20.000000', unit: 'seat' },
      ],
    });

    // Pool offer estimated rate $80/seat + final statement $3,400 for 30-day window [Jan 1, Jan 31).
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-01-31T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-02T00:00:00.000Z',
      obligationKey: 'obl-handoff-pool',
      sourceEvidenceRef: 'ev-handoff-pool-est',
      contentFingerprint: 'fp-handoff-pool-est',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'USD',
      quantity: '40.000000',
      totalAmount: '3400.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-01-31T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-01-31T00:00:00.000Z',
      obligationKey: 'obl-handoff-pool',
      sourceEvidenceRef: 'ev-handoff-pool-stmt',
      contentFingerprint: 'fp-handoff-pool-stmt',
    });

    // Contiguous mid-period binding handoff on Client A's pool-backed contract item:
    // Binding 1: [Jan 1, Jan 16) (15 of 30 days), then closed and replaced by Binding 2: [Jan 16, null).
    const poolBinding1 = await createContractItemBinding(db, tenant, {
      clientContractId: env.assignA.clientContractId,
      contractLineId: env.sharedContractLineId,
      serviceId: env.product.serviceId,
      configId: env.assignA.configId,
      subjectMappingId: env.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    await closeContractItemBinding(db, tenant, {
      bindingId: poolBinding1.binding_id,
      effectiveEnd: '2026-01-16T00:00:00.000Z',
    });
    await createContractItemBinding(db, tenant, {
      clientContractId: env.assignA.clientContractId,
      contractLineId: env.sharedContractLineId,
      serviceId: env.product.serviceId,
      configId: env.assignA.configId,
      subjectMappingId: env.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-16T00:00:00.000Z',
    });

    // Client B has a single partial-period binding active ONLY [Jan 1, Jan 16) (no second binding).
    const poolBindingB = await createContractItemBinding(db, tenant, {
      clientContractId: env.assignB.clientContractId,
      contractLineId: env.sharedContractLineId,
      serviceId: env.product.serviceId,
      configId: env.assignB.configId,
      subjectMappingId: env.poolMapping.subject_mapping_id,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-01-16T00:00:00.000Z',
    });
    expect(poolBindingB.effective_end).not.toBeNull();

    // Direct binding handoff on a second product:
    // Binding D1 [Jan 1, Jan 16) @ Offer 1 ($60/seat, 10 seats -> $300 for 15/30 days)
    // Binding D2 [Jan 16, Jan 31) @ Offer 2 ($100/seat, 10 seats -> $500 for 15/30 days)
    // Total = $800.000000 (not $600 + $1,000 = $1,600!).
    const directProduct = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'Direct Handoff SaaS',
        sku: 'DIRECT-HANDOFF-1',
        custom_service_type_id: env.serviceTypeId,
        cost_currency: 'EUR',
        currency_code: 'EUR',
        default_rate: 12000,
      })
    );
    const directOffer1 = await upsertSupplierOffer(db, tenant, {
      offerKey: 'offer-direct-handoff-1',
      vendorId: env.vendorId,
      serviceId: directProduct.serviceId,
      offerName: 'Direct Offer 1',
      unitOfMeasure: 'seat',
      currencyCode: 'EUR',
      mappingStatus: 'mapped',
    });
    const directOffer2 = await upsertSupplierOffer(db, tenant, {
      offerKey: 'offer-direct-handoff-2',
      vendorId: env.vendorId,
      serviceId: directProduct.serviceId,
      offerName: 'Direct Offer 2',
      unitOfMeasure: 'seat',
      currencyCode: 'EUR',
      mappingStatus: 'mapped',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: directOffer1.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'EUR',
      unitCost: '60.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: null,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'ev-d1-60',
      contentFingerprint: 'fp-d1-60',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: directOffer2.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'EUR',
      unitCost: '100.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: null,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'ev-d2-100',
      contentFingerprint: 'fp-d2-100',
    });

    const directContractId = randomUUID();
    await tenantDb(db, tenant).table('contracts').insert({
      tenant,
      contract_id: directContractId,
      contract_name: 'Direct Handoff Contract',
      billing_frequency: 'monthly',
      is_active: true,
      status: 'active',
      is_template: false,
      currency_code: 'EUR',
    });
    const directLineId = randomUUID();
    await tenantDb(db, tenant).table('contract_lines').insert({
      tenant,
      contract_line_id: directLineId,
      contract_line_name: 'Direct Handoff Line',
      billing_frequency: 'monthly',
      contract_id: directContractId,
      is_active: true,
      is_template: false,
      billing_timing: 'arrears',
    });
    const directAssignA = await seedContractAssignment(db, tenant, {
      clientId: env.clientAId,
      contractId: directContractId,
      contractLineId: directLineId,
      serviceId: directProduct.serviceId,
      quantity: 10,
    });
    await createContractItemBinding(db, tenant, {
      clientContractId: directAssignA.clientContractId,
      contractLineId: directLineId,
      serviceId: directProduct.serviceId,
      configId: directAssignA.configId,
      supplierOfferId: directOffer1.supplier_offer_id,
      quantityAuthority: 'cost_only',
      measure: 'contracted_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-01-16T00:00:00.000Z',
    });
    await createContractItemBinding(db, tenant, {
      clientContractId: directAssignA.clientContractId,
      contractLineId: directLineId,
      serviceId: directProduct.serviceId,
      configId: directAssignA.configId,
      supplierOfferId: directOffer2.supplier_offer_id,
      quantityAuthority: 'cost_only',
      measure: 'contracted_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-16T00:00:00.000Z',
      effectiveEnd: null,
    });

    // Pool-backed handoff on Client A: $850 (Jan 1-16) + $850 (Jan 16-31) = $1,700 (exact 1x, zero double counting!).
    // Replaced estimated total = $800 + $800 = $1,600 (scoped to Client A only).
    const contractA = await readProfitabilityCostsByContract(db, tenant, {
      clientContractId: env.assignA.clientContractId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-31T00:00:00.000Z',
    });
    expect(contractA.attributedLines).toHaveLength(2);
    expect(contractA.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '1700.000000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '1700.000000',
      finalTotal: '1700.000000',
      estimatedTotal: '0.000000',
      replacedEstimatedTotal: '1600.000000',
    });

    // Partial-period binding on Client B ([Jan 1, Jan 16) only): $850 (NOT charged for inactive Jan 16-31!).
    const contractB = await readProfitabilityCostsByContract(db, tenant, {
      clientContractId: env.assignB.clientContractId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-31T00:00:00.000Z',
    });
    expect(contractB.attributedLines).toHaveLength(1);
    expect(contractB.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '850.000000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '850.000000',
      finalTotal: '850.000000',
      estimatedTotal: '0.000000',
      replacedEstimatedTotal: '800.000000',
    });

    // Direct binding handoff on Client A: €300 (Jan 1-16) + €500 (Jan 16-31) = €800 exact.
    const directContractRes = await readProfitabilityCostsByContract(db, tenant, {
      clientContractId: directAssignA.clientContractId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-31T00:00:00.000Z',
    });
    expect(directContractRes.attributedLines).toHaveLength(2);
    expect(directContractRes.totalsByCurrency.EUR).toEqual({
      currencyCode: 'EUR',
      attributedTotal: '800.000000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '800.000000',
      finalTotal: '0.000000',
      estimatedTotal: '800.000000',
      replacedEstimatedTotal: '0.000000',
    });
  });

  it('includes all distinct direct client subscriptions sharing a single supplier_offer_id', async () => {
    const tenant = await createTenant(db, 's13-direct-subs');
    const { serviceTypeId, vendorId } = await seedServiceTypeAndVendor(
      db,
      tenant,
      'dsubs'
    );
    const clientId = await createClient(db, tenant, 'Direct Multi-Sub Client');

    const product = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'Endpoint Backup Seat',
        sku: 'BACKUP-SEAT-1',
        custom_service_type_id: serviceTypeId,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 3000,
      })
    );

    const connection = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'dist-dsubs',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Direct Sub Distributor',
      status: 'active',
      credentialSecretRefs: { api_key: 'ref-dsubs' },
    });
    const source = await insertMarketplaceSource(db, tenant, {
      connectionId: connection.connection_id,
      accountScope: 'client-direct-acct',
      providerNamespace: 'dist-ns',
      readerKind: 'procurement',
      streamKey: 'subs-direct',
      feedMode: 'snapshot',
      status: 'active',
    });

    await upsertAccountMapping(db, tenant, {
      connectionId: connection.connection_id,
      accountScope: 'client-direct-acct',
      providerNamespace: 'dist-ns',
      scopeKind: 'client',
      clientId,
    });

    const sharedOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'offer-backup-shared',
      vendorId,
      serviceId: product.serviceId,
      offerName: 'Endpoint Backup Monthly',
      unitOfMeasure: 'seat',
      currencyCode: 'USD',
      mappingStatus: 'mapped',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: sharedOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '20.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: null,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      sourceEvidenceRef: 'ev-backup-20',
      contentFingerprint: 'fp-backup-20',
    });

    // Two distinct direct subscriptions (10 seats + 5 seats) mapped to the SAME sharedOffer.
    const subAIdent = await upsertMarketplaceExternalIdentity(db, tenant, {
      connectionId: connection.connection_id,
      accountScope: 'client-direct-acct',
      providerNamespace: 'dist-ns',
      entityFamily: 'subscription_term',
      externalId: 'direct-sub-a',
      displayName: 'HQ Subscription',
    });
    const subBIdent = await upsertMarketplaceExternalIdentity(db, tenant, {
      connectionId: connection.connection_id,
      accountScope: 'client-direct-acct',
      providerNamespace: 'dist-ns',
      entityFamily: 'subscription_term',
      externalId: 'direct-sub-b',
      displayName: 'Branch Subscription',
    });

    const subAMap = await upsertSubscriptionMapping(db, tenant, {
      connectionId: connection.connection_id,
      externalIdentityId: subAIdent.identity_id,
      serviceId: product.serviceId,
      supplierOfferId: sharedOffer.supplier_offer_id,
      unitOfMeasure: 'seat',
    });
    const subBMap = await upsertSubscriptionMapping(db, tenant, {
      connectionId: connection.connection_id,
      externalIdentityId: subBIdent.identity_id,
      serviceId: product.serviceId,
      supplierOfferId: sharedOffer.supplier_offer_id,
      unitOfMeasure: 'seat',
    });

    await insertMarketplaceObservationDeduplicated(db, tenant, {
      connectionId: connection.connection_id,
      sourceId: source.source_id,
      identityId: subAIdent.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '10.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T02:00:00.000Z',
      sourceEvidenceRef: 'obs-direct-sub-a',
      contentFingerprint: 'fp-obs-direct-sub-a',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await insertMarketplaceObservationDeduplicated(db, tenant, {
      connectionId: connection.connection_id,
      sourceId: source.source_id,
      identityId: subBIdent.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '5.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T02:00:00.000Z',
      sourceEvidenceRef: 'obs-direct-sub-b',
      contentFingerprint: 'fp-obs-direct-sub-b',
      valueStatus: 'present',
      completeness: 'complete',
    });

    const result = await readProfitabilityCostsByClient(db, tenant, {
      clientId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    expect(result.attributedLines).toHaveLength(2);
    expect(
      result.attributedLines.map((l) => l.subscriptionSubjectMappingId).sort()
    ).toEqual([subAMap.subject_mapping_id, subBMap.subject_mapping_id].sort());
    expect(result.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '300.000000', // (10 + 5) * $20
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '300.000000',
      finalTotal: '0.000000',
      estimatedTotal: '300.000000',
      replacedEstimatedTotal: '0.000000',
    });
  });

  it('reconciles partial-period final statements ([Jan 1, Jan 16)) with full-month estimates ([Jan 1, Jan 31)) without dropping uncovered days or double counting', async () => {
    const tenant = await createTenant(db, 's13-partial-stmt');
    const env = await seedSharedPoolEnvironment(db, tenant, 'partial');

    // Pool allocation: Client A = 20, Client B = 16, Unused residual = 4 (40 funded).
    const resolver = createStaticIdentityPartitionResolver('partial-res', (s) => ({
      allocationSubjectKey: s.allocationSubjectKey,
      status: 'unique',
      clientId: s.allocationSubjectKey === 'a' ? env.clientAId : env.clientBId,
    }));
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      resolver,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T01:00:00.000Z',
      subjects: [
        { allocationSubjectKey: 'a', quantity: '20.000000', unit: 'seat' },
        { allocationSubjectKey: 'b', quantity: '16.000000', unit: 'seat' },
      ],
    });

    // Full-month estimate ($80/seat, obligation_key: null) across [Jan 1, Feb 1).
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'USD',
      unitCost: '80.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T02:00:00.000Z',
      obligationKey: null,
      sourceEvidenceRef: 'ev-partial-pool-est',
      contentFingerprint: 'fp-partial-pool-est',
    });

    // Partial-period final statement covering ONLY [Jan 1, Jan 16) (15 of 30 days) for $1,680.
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: env.offer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'USD',
      quantity: '40.000000',
      totalAmount: '1680.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-01-16T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-17T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-01-16T00:00:00.000Z',
      obligationKey: null,
      sourceEvidenceRef: 'ev-partial-pool-stmt-h1',
      contentFingerprint: 'fp-partial-pool-stmt-h1',
    });

    // Direct binding on a second product with the same partial-period pattern:
    // 10 seats, full-month estimate $80/seat ($800/month), partial final statement [Jan 1, Jan 16) = $420.
    const directProduct = await db.transaction((trx) =>
      createProductCore(trx, tenant, {
        service_name: 'Direct Partial SaaS',
        sku: 'DIRECT-PARTIAL-1',
        custom_service_type_id: env.serviceTypeId,
        cost_currency: 'EUR',
        currency_code: 'EUR',
        default_rate: 10000,
      })
    );
    const directOffer = await upsertSupplierOffer(db, tenant, {
      offerKey: 'offer-direct-partial',
      vendorId: env.vendorId,
      serviceId: directProduct.serviceId,
      offerName: 'Direct Partial Offer',
      unitOfMeasure: 'seat',
      currencyCode: 'EUR',
      mappingStatus: 'mapped',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: directOffer.supplier_offer_id,
      sourceKind: 'provider_api',
      finality: 'estimated',
      entryKind: 'unit_cost',
      unit: 'seat',
      currencyCode: 'EUR',
      unitCost: '80.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-02-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T02:00:00.000Z',
      obligationKey: null,
      sourceEvidenceRef: 'ev-partial-direct-est',
      contentFingerprint: 'fp-partial-direct-est',
    });
    await recordSupplierOfferCost(db, tenant, {
      supplierOfferId: directOffer.supplier_offer_id,
      sourceKind: 'statement',
      finality: 'final',
      entryKind: 'statement_charge',
      unit: 'seat',
      currencyCode: 'EUR',
      quantity: '10.000000',
      totalAmount: '420.000000',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveEnd: '2026-01-16T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-17T00:00:00.000Z',
      statementPeriodStart: '2026-01-01T00:00:00.000Z',
      statementPeriodEnd: '2026-01-16T00:00:00.000Z',
      obligationKey: null,
      sourceEvidenceRef: 'ev-partial-direct-stmt-h1',
      contentFingerprint: 'fp-partial-direct-stmt-h1',
    });

    const directContractId = randomUUID();
    await tenantDb(db, tenant).table('contracts').insert({
      tenant,
      contract_id: directContractId,
      contract_name: 'Direct Partial Contract',
      billing_frequency: 'monthly',
      is_active: true,
      status: 'active',
      is_template: false,
      currency_code: 'EUR',
    });
    const directLineId = randomUUID();
    await tenantDb(db, tenant).table('contract_lines').insert({
      tenant,
      contract_line_id: directLineId,
      contract_line_name: 'Direct Partial Line',
      billing_frequency: 'monthly',
      contract_id: directContractId,
      is_active: true,
      is_template: false,
      billing_timing: 'arrears',
    });
    const directAssignA = await seedContractAssignment(db, tenant, {
      clientId: env.clientAId,
      contractId: directContractId,
      contractLineId: directLineId,
      serviceId: directProduct.serviceId,
      quantity: 10,
    });
    await createContractItemBinding(db, tenant, {
      clientContractId: directAssignA.clientContractId,
      contractLineId: directLineId,
      serviceId: directProduct.serviceId,
      configId: directAssignA.configId,
      supplierOfferId: directOffer.supplier_offer_id,
      quantityAuthority: 'cost_only',
      measure: 'contracted_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // 1) Pool scope over [Jan 1, Jan 31) (30 days):
    //    Jan 1-16 (final $1,680): A=$840, B=$672, Residual=$168 (covered est = $1,600, variance = +$80)
    //    Jan 16-31 (estimated $1,600): A=$800, B=$640, Residual=$160
    //    Combined: attributed=$2,952, residual=$328, effective=$3,280 (final=$1,680 + estimated=$1,600), replaced=$1,600.
    const poolRes = await readProfitabilityCostsByPool(db, tenant, {
      poolSubjectMappingId: env.poolMapping.subject_mapping_id,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-31T00:00:00.000Z',
    });
    expect(poolRes.hasFinalStatements).toBe(true);
    expect(poolRes.hasEstimatedCosts).toBe(true);
    expect(poolRes.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '2952.000000',
      unattributedResidualTotal: '328.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '3280.000000',
      finalTotal: '1680.000000',
      estimatedTotal: '1600.000000',
      replacedEstimatedTotal: '1600.000000',
    });

    const finalLines = poolRes.lines.filter((l) => l.finality === 'final');
    const estimatedLines = poolRes.lines.filter((l) => l.finality === 'estimated');
    expect(finalLines.every((l) => l.windowStart === '2026-01-01T00:00:00.000Z' && l.windowEnd === '2026-01-16T00:00:00.000Z')).toBe(true);
    expect(estimatedLines.every((l) => l.windowStart === '2026-01-16T00:00:00.000Z' && l.windowEnd === '2026-01-31T00:00:00.000Z')).toBe(true);

    const poolVar = poolRes.reviewFlags.find((f) => f.code === 'statement_amount_variance');
    expect(poolVar).toMatchObject({
      estimatedAmount: '1600.000000',
      finalAmount: '1680.000000',
      deltaAmount: '80.000000',
    });

    // 2) Client A single_client read on the same pool:
    //    Jan 1-16 final = $840 (replaced est = $800), Jan 16-31 estimated = $800 -> effective = $1,640!
    const clientARes = await readProfitabilityCostsByClient(db, tenant, {
      clientId: env.clientAId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-31T00:00:00.000Z',
    });
    expect(clientARes.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '1640.000000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '1640.000000',
      finalTotal: '840.000000',
      estimatedTotal: '800.000000',
      replacedEstimatedTotal: '800.000000',
    });

    // 3) Direct contract binding over [Jan 1, Jan 31):
    //    Jan 1-16 final = €420 (replaced est = €400, variance = +€20), Jan 16-31 estimated = €400 -> effective = €820!
    expect(clientARes.totalsByCurrency.EUR).toEqual({
      currencyCode: 'EUR',
      attributedTotal: '820.000000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '820.000000',
      finalTotal: '420.000000',
      estimatedTotal: '400.000000',
      replacedEstimatedTotal: '400.000000',
    });
  });
});
