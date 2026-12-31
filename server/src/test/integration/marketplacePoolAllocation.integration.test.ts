import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceAllocationError,
  applyIdentityPartitionResolver,
  classifyPartitionCandidates,
  closePoolAllocationShare,
  createStaticIdentityPartitionResolver,
  insertMarketplaceConnection,
  insertMarketplaceExternalIdentity,
  insertMarketplaceObservation,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  listPoolAllocationShares,
  listPoolFundingLinks,
  listPoolsFundedBySubscription,
  readClientPoolAllocationsAsOf,
  readClientPoolAllocationsForPeriod,
  readPoolAllocationAsOf,
  readPoolAllocationForPeriod,
  resolvePoolAllocationConflict,
  unlinkSubscriptionFromPool,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  type MarketplaceAllocationSubjectInput,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T005 — Shared licence pools allocate seats across clients with residuals kept
 * (plan pl-1c2265e9, slice S5, features F013, F014).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplacePoolAllocation.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const MIGRATION_FILENAME = '20261218040000_create_marketplace_pool_allocation.cjs';
const S5_TABLES = [
  'marketplace_pool_funding_links',
  'marketplace_pool_allocation_shares',
] as const;

const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s5_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s5-migrations-'));
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    // Slice-scoped EE migration filter so later slices' FKs cannot block S5's down/up test.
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

async function seedTenantSharedPoolFixture(conn: Knex, tenant: string, suffix: string) {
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
      vendor_name: `Supplier Alpha ${suffix}`,
      is_active: true,
    },
    {
      tenant,
      vendor_id: vendorBId,
      vendor_name: `Supplier Beta ${suffix}`,
      is_active: true,
    },
  ]);

  const productA = await conn.transaction((trx) =>
    createProductCore(trx, tenant, {
      service_name: `Microsoft 365 Business Premium ${suffix}`,
      sku: `M365-BP-${suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 2200,
    })
  );

  const productB = await conn.transaction((trx) =>
    createProductCore(trx, tenant, {
      service_name: `Backup Storage Addon ${suffix}`,
      sku: `BACKUP-GB-${suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 500,
    })
  );

  const clientA = await createClient(conn, tenant, `Client Alpha ${suffix}`);
  const clientB = await createClient(conn, tenant, `Client Beta ${suffix}`);

  // Two distinct procurement connections (Supplier A & Supplier B) + one independent consumption connection.
  const procConnA = await insertMarketplaceConnection(conn, tenant, {
    providerKey: 'fixture-distributor-a',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Distributor A ${suffix}`,
  });
  const procConnB = await insertMarketplaceConnection(conn, tenant, {
    providerKey: 'fixture-distributor-b',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Distributor B ${suffix}`,
  });
  const consConn = await insertMarketplaceConnection(conn, tenant, {
    providerKey: 'fixture-entra-consumption',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Entra Consumption ${suffix}`,
  });

  const procSourceA = await insertMarketplaceSource(conn, tenant, {
    connectionId: procConnA.connection_id,
    accountScope: 'shared-m365-tenant',
    providerNamespace: 'dist-a.csp',
    readerKind: 'procurement',
    streamKey: 'subscriptions',
    feedMode: 'snapshot',
  });
  const procSourceB = await insertMarketplaceSource(conn, tenant, {
    connectionId: procConnB.connection_id,
    accountScope: 'shared-m365-tenant',
    providerNamespace: 'dist-b.csp',
    readerKind: 'procurement',
    streamKey: 'subscriptions',
    feedMode: 'snapshot',
  });

  // Two supplier offers with different terms (annual + monthly) mapped to the SAME product.
  const offerAnnual = await upsertSupplierOffer(conn, tenant, {
    offerKey: `supplier-a:m365-bp:annual:${suffix}`,
    vendorId: vendorAId,
    serviceId: productA.serviceId,
    vendorSku: 'DISTA-M365-BP-P1Y',
    offerName: 'M365 BP Annual Commit',
    billingTerm: 'annual',
    commitmentTerm: 'P1Y',
    unitOfMeasure: 'seat',
    currencyCode: 'USD',
    resolvedBy: 'admin-setup',
  });
  const offerMonthly = await upsertSupplierOffer(conn, tenant, {
    offerKey: `supplier-b:m365-bp:monthly:${suffix}`,
    vendorId: vendorBId,
    serviceId: productA.serviceId,
    vendorSku: 'DISTB-M365-BP-P1M',
    offerName: 'M365 BP Monthly Commit',
    billingTerm: 'monthly',
    commitmentTerm: 'P1M',
    unitOfMeasure: 'seat',
    currencyCode: 'USD',
    resolvedBy: 'admin-setup',
  });

  // Two procurement subscription external identities.
  const subAnnualIdentity = await insertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: procConnA.connection_id,
    accountScope: 'shared-m365-tenant',
    providerNamespace: 'dist-a.csp',
    entityFamily: 'subscription_term',
    externalId: 'sub-m365-annual-001',
    displayName: 'M365 BP Annual (25 seats)',
  });
  const subMonthlyIdentity = await insertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: procConnB.connection_id,
    accountScope: 'shared-m365-tenant',
    providerNamespace: 'dist-b.csp',
    entityFamily: 'subscription_term',
    externalId: 'sub-m365-monthly-002',
    displayName: 'M365 BP Monthly (15 seats)',
  });

  // One independent consumption pool external identity.
  const poolIdentity = await insertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: consConn.connection_id,
    accountScope: 'shared-m365-tenant',
    providerNamespace: 'entra.directory',
    entityFamily: 'pool',
    externalId: 'pool-m365-bp-shared',
    displayName: 'Shared M365 BP Licence Pool',
  });

  // Map subscriptions and pool independently via S4 repositories.
  const subAnnualMapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: procConnA.connection_id,
    externalIdentityId: subAnnualIdentity.identity_id,
    serviceId: productA.serviceId,
    supplierOfferId: offerAnnual.supplier_offer_id,
    unitOfMeasure: 'seat',
    billingTerm: 'annual',
    commitmentTerm: 'P1Y',
    resolvedBy: 'admin-setup',
  });
  const subMonthlyMapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: procConnB.connection_id,
    externalIdentityId: subMonthlyIdentity.identity_id,
    serviceId: productA.serviceId,
    supplierOfferId: offerMonthly.supplier_offer_id,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'P1M',
    resolvedBy: 'admin-setup',
  });
  const poolMapping = await upsertPoolMapping(conn, tenant, {
    connectionId: consConn.connection_id,
    externalIdentityId: poolIdentity.identity_id,
    serviceId: productA.serviceId,
    unitOfMeasure: 'seat',
    resolvedBy: 'admin-setup',
  });

  return {
    productAId: productA.serviceId,
    productBId: productB.serviceId,
    clientA,
    clientB,
    procConnA,
    procConnB,
    consConn,
    procSourceA,
    procSourceB,
    offerAnnual,
    offerMonthly,
    subAnnualIdentity,
    subMonthlyIdentity,
    poolIdentity,
    subAnnualMapping,
    subMonthlyMapping,
    poolMapping,
  };
}

describeDb('Marketplace shared-pool allocation S5 (T005, real PostgreSQL)', () => {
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

  it('migrates a populated database cleanly (down -> populate -> up -> down -> up) preserving existing S1/S4/catalog rows', async () => {
    const admin = await createAdminKnex(databaseName);
    try {
      await admin.migrate.down({ name: MIGRATION_FILENAME });
      for (const table of S5_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }

      const tenant = await createTenant(db, `Populated S5 MSP ${randomUUID().slice(0, 6)}`);
      const fixture = await seedTenantSharedPoolFixture(db, tenant, randomUUID().slice(0, 6));

      await admin.migrate.up({ name: MIGRATION_FILENAME });
      for (const table of S5_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }

      await admin.migrate.down({ name: MIGRATION_FILENAME });
      for (const table of S5_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }

      await admin.migrate.up({ name: MIGRATION_FILENAME });
      for (const table of S5_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }

      // Verify S4 subject mappings and catalog product survived untouched.
      const poolRow = await tenantDb(db, tenant)
        .table('marketplace_subject_mappings')
        .where({ subject_mapping_id: fixture.poolMapping.subject_mapping_id })
        .first();
      expect(poolRow?.service_id).toBe(fixture.productAId);
    } finally {
      if (!(await admin.schema.hasTable('marketplace_pool_funding_links'))) {
        await admin.migrate.up({ name: MIGRATION_FILENAME });
      }
      await admin.destroy();
    }
  });

  it('executes T005 end-to-end: 2 suppliers (25+15=40 funded) -> 1 pool (36 assigned counted once, 4 residual at pool scope), mid-period transfer at T, conflicting/unallocated states, conflict resolution, and idempotent replay', async () => {
    const tenant = await createTenant(db, `T005 Shared Pool MSP ${randomUUID().slice(0, 6)}`);
    const fix = await seedTenantSharedPoolFixture(db, tenant, randomUUID().slice(0, 6));

    const cycleStart = '2026-11-27T00:00:00.000Z';
    const day12 = '2026-12-12T00:00:00.000Z';
    const day12Minus1ms = new Date(new Date(day12).getTime() - 1).toISOString();
    const day12Plus1s = '2026-12-12T00:00:01.000Z';
    const day18Resolve = '2026-12-18T00:00:00.000Z';
    const cycleEnd = '2026-12-26T00:00:00.000Z';

    // 1. Link BOTH procurement subscriptions (annual 25 + monthly 15) to ONE consumption pool (F014).
    const linkAnnual = await linkSubscriptionToPool(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fix.subAnnualMapping.subject_mapping_id,
      effectiveStart: cycleStart,
      linkedBy: 'billing-admin',
      linkNote: 'Annual 25-seat base commitment',
    });
    const linkMonthly = await linkSubscriptionToPool(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fix.subMonthlyMapping.subject_mapping_id,
      effectiveStart: cycleStart,
      linkedBy: 'billing-admin',
      linkNote: 'Monthly 15-seat flex commitment',
    });
    expect(linkAnnual.created).toBe(true);
    expect(linkMonthly.created).toBe(true);

    // Idempotent re-link returns created: false.
    const relinkAnnual = await linkSubscriptionToPool(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fix.subAnnualMapping.subject_mapping_id,
      effectiveStart: cycleStart,
    });
    expect(relinkAnnual.created).toBe(false);
    expect(relinkAnnual.link.funding_link_id).toBe(linkAnnual.link.funding_link_id);

    expect(
      (await listPoolFundingLinks(db, tenant, fix.poolMapping.subject_mapping_id)).length
    ).toBe(2);
    expect(
      (await listPoolsFundedBySubscription(db, tenant, fix.subAnnualMapping.subject_mapping_id))
        .length
    ).toBe(1);

    // Seed S1 capacity observations: 25 seats (annual) + 15 seats (monthly) = 40 funded.
    await insertMarketplaceObservation(db, tenant, {
      connectionId: fix.procConnA.connection_id,
      sourceId: fix.procSourceA.source_id,
      identityId: fix.subAnnualIdentity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '25.000000',
      billingTerm: 'annual',
      commitmentTerm: 'P1Y',
      effectiveStart: cycleStart,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-27T01:00:00.000Z',
      sourceEvidenceRef: 'dist-a:page1:sub1',
      contentFingerprint: 'fp-t005-sub-annual-25',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await insertMarketplaceObservation(db, tenant, {
      connectionId: fix.procConnB.connection_id,
      sourceId: fix.procSourceB.source_id,
      identityId: fix.subMonthlyIdentity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '15.000000',
      billingTerm: 'monthly',
      commitmentTerm: 'P1M',
      effectiveStart: cycleStart,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-27T01:05:00.000Z',
      sourceEvidenceRef: 'dist-b:page1:sub2',
      contentFingerprint: 'fp-t005-sub-monthly-15',
      valueStatus: 'present',
      completeness: 'complete',
    });

    // 2. Build 36 independent consumption subjects:
    //    - 18 steady Client A users + 1 transferring user (starts on Client A -> moves to Client B at day12)
    //    - 15 steady Client B users
    //    - 1 ambiguous/conflicting user (matches BOTH Client A and Client B -> held)
    //    - 1 unallocated user (0 client matches)
    //    Total = 18 + 1 + 15 + 1 + 1 = 36 assigned seats.
    const subjects: MarketplaceAllocationSubjectInput[] = [];
    for (let i = 1; i <= 18; i += 1) {
      subjects.push({
        allocationSubjectKey: `user-a-${String(i).padStart(2, '0')}`,
        assigneeExternalId: `entra-oid-a-${i}`,
        quantity: '1',
        unit: 'seat',
        sourceEvidenceRef: `entra:assign:a-${i}`,
      });
    }
    subjects.push({
      allocationSubjectKey: 'user-transfer-01',
      assigneeExternalId: 'entra-oid-transfer-1',
      quantity: '1',
      unit: 'seat',
      sourceEvidenceRef: 'entra:assign:transfer-1',
    });
    for (let i = 1; i <= 15; i += 1) {
      subjects.push({
        allocationSubjectKey: `user-b-${String(i).padStart(2, '0')}`,
        assigneeExternalId: `entra-oid-b-${i}`,
        quantity: '1',
        unit: 'seat',
        sourceEvidenceRef: `entra:assign:b-${i}`,
      });
    }
    subjects.push({
      allocationSubjectKey: 'user-ambiguous-01',
      assigneeExternalId: 'entra-oid-ambig-1',
      quantity: '1',
      unit: 'seat',
      sourceEvidenceRef: 'entra:assign:ambig-1',
    });
    subjects.push({
      allocationSubjectKey: 'user-unallocated-01',
      assigneeExternalId: 'entra-oid-unalloc-1',
      quantity: '1',
      unit: 'seat',
      sourceEvidenceRef: 'entra:assign:unalloc-1',
    });
    expect(subjects).toHaveLength(36);

    const makeResolver = (transferTargetClientId: string) =>
      createStaticIdentityPartitionResolver('synthetic-directory-partition', (subject) => {
        const key = subject.allocationSubjectKey;
        if (key.startsWith('user-a-')) {
          return classifyPartitionCandidates({
            allocationSubjectKey: key,
            candidateClientIds: [fix.clientA],
            confidence: { score: 1, level: 'high' },
            partitionRuleRef: 'domain:alpha.example',
          });
        }
        if (key.startsWith('user-b-')) {
          return classifyPartitionCandidates({
            allocationSubjectKey: key,
            candidateClientIds: [fix.clientB],
            confidence: { score: 1, level: 'high' },
            partitionRuleRef: 'domain:beta.example',
          });
        }
        if (key === 'user-transfer-01') {
          return classifyPartitionCandidates({
            allocationSubjectKey: key,
            candidateClientIds: [transferTargetClientId],
            confidence: { score: 0.99, level: 'high' },
            partitionRuleRef:
              transferTargetClientId === fix.clientA
                ? 'group:alpha-staff'
                : 'group:beta-staff',
          });
        }
        if (key === 'user-ambiguous-01') {
          return classifyPartitionCandidates({
            allocationSubjectKey: key,
            candidateClientIds: [fix.clientA, fix.clientB],
            partitionRuleRef: 'group:shared-exec-overlap',
          });
        }
        return classifyPartitionCandidates({
          allocationSubjectKey: key,
          candidateClientIds: [],
          unallocatedReasonCode: 'service_account_unmapped',
        });
      });

    // Apply initial partition at cycleStart (Nov 27).
    const initialApply = await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      resolver: makeResolver(fix.clientA),
      effectiveAt: cycleStart,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-27T02:00:00.000Z',
      subjects,
    });
    expect(initialApply.createdCount).toBe(36);
    expect(initialApply.transitionedCount).toBe(0);
    expect(initialApply.heldConflictCount).toBe(1);

    // Idempotent replay at cycleStart inserts 0 duplicate rows.
    const replayInitial = await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      resolver: makeResolver(fix.clientA),
      effectiveAt: cycleStart,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-27T03:00:00.000Z',
      subjects,
    });
    expect(replayInitial.createdCount).toBe(0);
    expect(replayInitial.transitionedCount).toBe(0);
    expect(replayInitial.unchangedCount).toBe(36);

    // 3. Apply transfer of `user-transfer-01` from Client A -> Client B at day12 (Dec 12).
    const transferApply = await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      resolver: makeResolver(fix.clientB),
      effectiveAt: day12,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-12T00:10:00.000Z',
      subjects,
    });
    expect(transferApply.createdCount).toBe(0);
    expect(transferApply.transitionedCount).toBe(1);
    expect(transferApply.unchangedCount).toBe(35);
    expect(transferApply.closedShares).toHaveLength(1);
    expect(transferApply.closedShares[0].allocation_subject_key).toBe('user-transfer-01');
    expect(new Date(transferApply.closedShares[0].effective_end!).toISOString()).toBe(day12);

    // Idempotent replay at day12 leaves row counts unchanged.
    const replayTransfer = await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      resolver: makeResolver(fix.clientB),
      effectiveAt: day12,
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-12T01:00:00.000Z',
      subjects,
    });
    expect(replayTransfer.createdCount).toBe(0);
    expect(replayTransfer.transitionedCount).toBe(0);
    expect(replayTransfer.unchangedCount).toBe(36);

    // Verify exact total rows in DB: 36 initial + 1 post-transfer = 37 rows.
    const allShares = await listPoolAllocationShares(
      db,
      tenant,
      fix.poolMapping.subject_mapping_id
    );
    expect(allShares).toHaveLength(37);

    // 4. Assert point-in-time reads before T (T-1ms), at exact T, and after T (T+1s).
    const beforeT = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: day12Minus1ms,
    });
    expect(beforeT.fundingStatus).toBe('available');
    expect(beforeT.fundingSubscriptionCount).toBe(2);
    expect(beforeT.totalFundedQuantity).toBe('40.000000');
    expect(beforeT.totalAssignedQuantity).toBe('36.000000'); // Counted ONCE (NOT 72!)
    expect(beforeT.residualQuantity).toBe('4.000000'); // 40 - 36 at pool scope once
    expect(beforeT.overAllocatedQuantity).toBe('0.000000');
    expect(beforeT.isOverAllocated).toBe(false);
    expect(beforeT.hasConflicts).toBe(true);
    expect(beforeT.hasHeldChanges).toBe(true);
    expect(beforeT.conflicting.totalQuantity).toBe('1.000000');
    expect(beforeT.conflicting.shares[0].candidateClientIds).toEqual(
      [fix.clientA, fix.clientB].sort()
    );
    expect(beforeT.unallocated.totalQuantity).toBe('1.000000');
    expect(beforeT.clientAllocations.find((c) => c.clientId === fix.clientA)?.allocatedQuantity).toBe(
      '19.000000'
    );
    expect(beforeT.clientAllocations.find((c) => c.clientId === fix.clientB)?.allocatedQuantity).toBe(
      '15.000000'
    );

    const atExactT = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: day12,
    });
    expect(atExactT.totalFundedQuantity).toBe('40.000000');
    expect(atExactT.totalAssignedQuantity).toBe('36.000000');
    expect(atExactT.residualQuantity).toBe('4.000000');
    expect(atExactT.clientAllocations.find((c) => c.clientId === fix.clientA)?.allocatedQuantity).toBe(
      '18.000000'
    );
    expect(atExactT.clientAllocations.find((c) => c.clientId === fix.clientB)?.allocatedQuantity).toBe(
      '16.000000'
    );
    expect(atExactT.conflicting.totalQuantity).toBe('1.000000');
    expect(atExactT.unallocated.totalQuantity).toBe('1.000000');

    const afterT = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: day12Plus1s,
    });
    expect(afterT.clientAllocations.find((c) => c.clientId === fix.clientA)?.allocatedQuantity).toBe(
      '18.000000'
    );
    expect(afterT.clientAllocations.find((c) => c.clientId === fix.clientB)?.allocatedQuantity).toBe(
      '16.000000'
    );
    expect(afterT.totalAssignedQuantity).toBe('36.000000');
    expect(afterT.residualQuantity).toBe('4.000000');

    // 5. Client-scoped reads isolate each client and exclude pool residual.
    const clientAAsOfAfterT = await readClientPoolAllocationsAsOf(db, tenant, {
      clientId: fix.clientA,
      asOf: day12,
    });
    expect(clientAAsOfAfterT).toHaveLength(1);
    expect(clientAAsOfAfterT[0].allocatedQuantity).toBe('18.000000');
    expect(clientAAsOfAfterT[0].hasHeldConflictsForClient).toBe(true);
    expect(clientAAsOfAfterT[0].heldConflictSubjectKeys).toEqual(['user-ambiguous-01']);
    expect(JSON.stringify(clientAAsOfAfterT[0])).not.toContain(fix.clientB);

    // 6. Period segment read over [Nov 27, Dec 26) returns exact contiguous segments for day-12 transfer.
    const periodBeforeResolve = await readPoolAllocationForPeriod(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      periodStart: cycleStart,
      periodEnd: cycleEnd,
    });
    expect(periodBeforeResolve.segments).toHaveLength(2);
    expect(periodBeforeResolve.segments[0].segmentStart).toBe(cycleStart);
    expect(periodBeforeResolve.segments[0].segmentEnd).toBe(day12);
    expect(periodBeforeResolve.segments[1].segmentStart).toBe(day12);
    expect(periodBeforeResolve.segments[1].segmentEnd).toBe(cycleEnd);
    expect(
      periodBeforeResolve.segments[0].snapshot.clientAllocations.find(
        (c) => c.clientId === fix.clientA
      )?.allocatedQuantity
    ).toBe('19.000000');
    expect(
      periodBeforeResolve.segments[1].snapshot.clientAllocations.find(
        (c) => c.clientId === fix.clientA
      )?.allocatedQuantity
    ).toBe('18.000000');

    // 7. Resolve the ambiguous member at day18Resolve -> transitions cleanly without altering history < day18Resolve.
    const resolveResult = await resolvePoolAllocationConflict(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      allocationSubjectKey: 'user-ambiguous-01',
      clientId: fix.clientA,
      effectiveAt: day18Resolve,
      resolvedBy: 'billing-operator-1',
      resolutionNote: 'Confirmed executive belongs to Client Alpha cost center',
    });
    expect(resolveResult.created).toBe(true);
    expect(resolveResult.closedConflictingShare?.allocation_status).toBe('conflicting');
    expect(new Date(resolveResult.closedConflictingShare!.effective_end!).toISOString()).toBe(
      day18Resolve
    );
    expect(resolveResult.resolvedShare.allocation_status).toBe('unique');
    expect(resolveResult.resolvedShare.client_id).toBe(fix.clientA);
    expect(resolveResult.resolvedShare.resolved_by).toBe('billing-operator-1');

    // Replaying identical conflict resolution is idempotent.
    const resolveReplay = await resolvePoolAllocationConflict(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      allocationSubjectKey: 'user-ambiguous-01',
      clientId: fix.clientA,
      effectiveAt: day18Resolve,
      resolvedBy: 'billing-operator-1',
    });
    expect(resolveReplay.created).toBe(false);
    expect(resolveReplay.resolvedShare.allocation_share_id).toBe(
      resolveResult.resolvedShare.allocation_share_id
    );

    // Earlier history (< day18Resolve) STILL reports the member as conflicting!
    const historyAtDay15 = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: '2026-12-15T00:00:00.000Z',
    });
    expect(historyAtDay15.hasConflicts).toBe(true);
    expect(historyAtDay15.conflicting.totalQuantity).toBe('1.000000');
    expect(
      historyAtDay15.clientAllocations.find((c) => c.clientId === fix.clientA)?.allocatedQuantity
    ).toBe('18.000000');

    // At day18Resolve, conflict is cleared and Client A increases from 18 -> 19 while total stays 36 & residual stays 4.
    const atDay18 = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: day18Resolve,
    });
    expect(atDay18.hasConflicts).toBe(false);
    expect(atDay18.conflicting.totalQuantity).toBe('0.000000');
    expect(
      atDay18.clientAllocations.find((c) => c.clientId === fix.clientA)?.allocatedQuantity
    ).toBe('19.000000');
    expect(
      atDay18.clientAllocations.find((c) => c.clientId === fix.clientB)?.allocatedQuantity
    ).toBe('16.000000');
    expect(atDay18.unallocated.totalQuantity).toBe('1.000000');
    expect(atDay18.totalAssignedQuantity).toBe('36.000000');
    expect(atDay18.residualQuantity).toBe('4.000000');

    // Period read now yields 3 contiguous segments: [Nov 27, Dec 12), [Dec 12, Dec 18), [Dec 18, Dec 26).
    const periodAfterResolve = await readPoolAllocationForPeriod(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      periodStart: cycleStart,
      periodEnd: cycleEnd,
    });
    expect(periodAfterResolve.segments.map((s) => [s.segmentStart, s.segmentEnd])).toEqual([
      [cycleStart, day12],
      [day12, day18Resolve],
      [day18Resolve, cycleEnd],
    ]);

    // Client-scoped period read for Client A has 3 segments (19 -> 18 -> 19); for Client B has 3 segments (held conflict drops on Dec 18).
    const clientAPeriod = await readClientPoolAllocationsForPeriod(db, tenant, {
      clientId: fix.clientA,
      periodStart: cycleStart,
      periodEnd: cycleEnd,
    });
    expect(clientAPeriod).toHaveLength(1);
    expect(
      clientAPeriod[0].segments.map((s) => [
        s.segmentStart,
        s.segmentEnd,
        s.allocation.allocatedQuantity,
        s.allocation.hasHeldConflictsForClient,
      ])
    ).toEqual([
      [cycleStart, day12, '19.000000', true],
      [day12, day18Resolve, '18.000000', true],
      [day18Resolve, cycleEnd, '19.000000', false],
    ]);

    // Closing a share (subject leaves pool) and unlinking a funding subscription work cleanly.
    const closedUnalloc = await closePoolAllocationShare(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      allocationSubjectKey: 'user-unallocated-01',
      effectiveEnd: '2026-12-20T00:00:00.000Z',
    });
    expect(closedUnalloc).not.toBeNull();
    const afterLeave = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: '2026-12-20T00:00:00.000Z',
    });
    expect(afterLeave.totalAssignedQuantity).toBe('35.000000');
    expect(afterLeave.residualQuantity).toBe('5.000000');
  });

  it('distinguishes missing, partial, explicit_zero, and over-allocated funding states from real DB observations', async () => {
    const tenant = await createTenant(db, `Funding States MSP ${randomUUID().slice(0, 6)}`);
    const fix = await seedTenantSharedPoolFixture(db, tenant, randomUUID().slice(0, 6));

    const t0 = '2026-12-01T00:00:00.000Z';
    const tZero = '2026-12-10T00:00:00.000Z';
    const tOver = '2026-12-15T00:00:00.000Z';

    await linkSubscriptionToPool(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fix.subAnnualMapping.subject_mapping_id,
      effectiveStart: t0,
    });
    await linkSubscriptionToPool(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fix.subMonthlyMapping.subject_mapping_id,
      effectiveStart: t0,
    });

    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      resolver: createStaticIdentityPartitionResolver('fixture', (s) =>
        classifyPartitionCandidates({
          allocationSubjectKey: s.allocationSubjectKey,
          candidateClientIds: [fix.clientA],
        })
      ),
      effectiveAt: t0,
      effectiveDateBasis: 'source_effective',
      observedAt: t0,
      subjects: [{ allocationSubjectKey: 'seat-block', quantity: '10', unit: 'seat' }],
    });

    // 1. Neither subscription has observations -> fundingStatus = 'missing', residual = null.
    const missingView = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: t0,
    });
    expect(missingView.fundingStatus).toBe('missing');
    expect(missingView.totalFundedQuantity).toBeNull();
    expect(missingView.residualQuantity).toBeNull();
    expect(missingView.totalAssignedQuantity).toBe('10.000000');

    // 2. Only Supplier A reports 8 seats, Supplier B still missing -> 'partial', knownFunded = 8, totalFunded = null.
    await insertMarketplaceObservation(db, tenant, {
      connectionId: fix.procConnA.connection_id,
      sourceId: fix.procSourceA.source_id,
      identityId: fix.subAnnualIdentity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '8.000000',
      effectiveStart: t0,
      effectiveEnd: tZero,
      effectiveDateBasis: 'source_effective',
      observedAt: t0,
      sourceEvidenceRef: 'a:8',
      contentFingerprint: 'fp-a-8',
      valueStatus: 'present',
      completeness: 'complete',
    });
    const partialView = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: t0,
    });
    expect(partialView.fundingStatus).toBe('partial');
    expect(partialView.totalFundedQuantity).toBeNull();
    expect(partialView.knownFundedQuantity).toBe('8.000000');
    expect(partialView.residualQuantity).toBeNull();

    // 3. Explicit zero on both subscriptions at tZero -> 'explicit_zero', overAllocated = 10.
    await insertMarketplaceObservation(db, tenant, {
      connectionId: fix.procConnA.connection_id,
      sourceId: fix.procSourceA.source_id,
      identityId: fix.subAnnualIdentity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '0.000000',
      effectiveStart: tZero,
      effectiveEnd: tOver,
      effectiveDateBasis: 'source_effective',
      observedAt: tZero,
      sourceEvidenceRef: 'a:0',
      contentFingerprint: 'fp-a-0',
      valueStatus: 'explicit_zero',
      completeness: 'complete',
    });
    await insertMarketplaceObservation(db, tenant, {
      connectionId: fix.procConnB.connection_id,
      sourceId: fix.procSourceB.source_id,
      identityId: fix.subMonthlyIdentity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '0.000000',
      effectiveStart: tZero,
      effectiveEnd: tOver,
      effectiveDateBasis: 'source_effective',
      observedAt: tZero,
      sourceEvidenceRef: 'b:0',
      contentFingerprint: 'fp-b-0',
      valueStatus: 'explicit_zero',
      completeness: 'complete',
    });
    const zeroView = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: tZero,
    });
    expect(zeroView.fundingStatus).toBe('explicit_zero');
    expect(zeroView.totalFundedQuantity).toBe('0.000000');
    expect(zeroView.overAllocatedQuantity).toBe('10.000000');
    expect(zeroView.isOverAllocated).toBe(true);

    // 4. Over-allocation at tOver: 4 + 3 = 7 funded < 10 assigned -> overAllocated = 3.
    await insertMarketplaceObservation(db, tenant, {
      connectionId: fix.procConnA.connection_id,
      sourceId: fix.procSourceA.source_id,
      identityId: fix.subAnnualIdentity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '4.000000',
      effectiveStart: tOver,
      effectiveDateBasis: 'source_effective',
      observedAt: tOver,
      sourceEvidenceRef: 'a:4',
      contentFingerprint: 'fp-a-4',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await insertMarketplaceObservation(db, tenant, {
      connectionId: fix.procConnB.connection_id,
      sourceId: fix.procSourceB.source_id,
      identityId: fix.subMonthlyIdentity.identity_id,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '3.000000',
      effectiveStart: tOver,
      effectiveDateBasis: 'source_effective',
      observedAt: tOver,
      sourceEvidenceRef: 'b:3',
      contentFingerprint: 'fp-b-3',
      valueStatus: 'present',
      completeness: 'complete',
    });
    const overView = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: tOver,
    });
    expect(overView.fundingStatus).toBe('available');
    expect(overView.totalFundedQuantity).toBe('7.000000');
    expect(overView.residualQuantity).toBe('0.000000');
    expect(overView.overAllocatedQuantity).toBe('3.000000');
    expect(overView.isOverAllocated).toBe(true);

    // Unlink monthly subscription and verify funding drops to 4.
    const unlinked = await unlinkSubscriptionFromPool(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fix.subMonthlyMapping.subject_mapping_id,
      unlinkedBy: 'admin',
    });
    expect(unlinked?.status).toBe('inactive');
    const afterUnlink = await readPoolAllocationAsOf(db, tenant, {
      poolSubjectMappingId: fix.poolMapping.subject_mapping_id,
      asOf: tOver,
    });
    expect(afterUnlink.fundingSubscriptionCount).toBe(1);
    expect(afterUnlink.totalFundedQuantity).toBe('4.000000');
  });

  it('enforces product/unit compatibility, overlap rejection, cross-tenant/cross-connection FK isolation (23503), unique constraints (23505), and dual-tenant identical-key isolation', async () => {
    const tenantA = await createTenant(db, `Iso Tenant A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `Iso Tenant B ${randomUUID().slice(0, 6)}`);
    const fixA = await seedTenantSharedPoolFixture(db, tenantA, 'iso-a');
    const fixB = await seedTenantSharedPoolFixture(db, tenantB, 'iso-b');

    // (a) Product mismatch rejected.
    const otherProductSubId = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: fixA.procConnA.connection_id,
      accountScope: 'shared-m365-tenant',
      providerNamespace: 'dist-a.csp',
      entityFamily: 'subscription_term',
      externalId: 'sub-other-product',
    });
    const otherProductSubMap = await upsertSubscriptionMapping(db, tenantA, {
      connectionId: fixA.procConnA.connection_id,
      externalIdentityId: otherProductSubId.identity_id,
      serviceId: fixA.productBId,
      unitOfMeasure: 'seat',
      resolvedBy: 'admin',
    });
    await expect(
      linkSubscriptionToPool(db, tenantA, {
        poolSubjectMappingId: fixA.poolMapping.subject_mapping_id,
        subscriptionSubjectMappingId: otherProductSubMap.subject_mapping_id,
      })
    ).rejects.toMatchObject({ code: 'product_mismatch' });

    // (b) Unit mismatch rejected.
    const wrongUnitSubId = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: fixA.procConnA.connection_id,
      accountScope: 'shared-m365-tenant',
      providerNamespace: 'dist-a.csp',
      entityFamily: 'subscription_term',
      externalId: 'sub-wrong-unit',
    });
    const wrongUnitSubMap = await upsertSubscriptionMapping(db, tenantA, {
      connectionId: fixA.procConnA.connection_id,
      externalIdentityId: wrongUnitSubId.identity_id,
      serviceId: fixA.productAId,
      unitOfMeasure: 'gb_month',
      resolvedBy: 'admin',
    });
    await expect(
      linkSubscriptionToPool(db, tenantA, {
        poolSubjectMappingId: fixA.poolMapping.subject_mapping_id,
        subscriptionSubjectMappingId: wrongUnitSubMap.subject_mapping_id,
      })
    ).rejects.toMatchObject({ code: 'unit_mismatch' });

    // (c) Two tenants with IDENTICAL allocationSubjectKey remain completely isolated.
    const sharedSubjectKey = 'same-user@shared.example';
    const t0 = '2026-12-01T00:00:00.000Z';

    await linkSubscriptionToPool(db, tenantA, {
      poolSubjectMappingId: fixA.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fixA.subAnnualMapping.subject_mapping_id,
      effectiveStart: t0,
    });
    await linkSubscriptionToPool(db, tenantB, {
      poolSubjectMappingId: fixB.poolMapping.subject_mapping_id,
      subscriptionSubjectMappingId: fixB.subAnnualMapping.subject_mapping_id,
      effectiveStart: t0,
    });

    await applyIdentityPartitionResolver(db, tenantA, {
      poolSubjectMappingId: fixA.poolMapping.subject_mapping_id,
      resolver: createStaticIdentityPartitionResolver('res-a', () =>
        classifyPartitionCandidates({
          allocationSubjectKey: sharedSubjectKey,
          candidateClientIds: [fixA.clientA],
        })
      ),
      effectiveAt: t0,
      effectiveDateBasis: 'source_effective',
      observedAt: t0,
      subjects: [{ allocationSubjectKey: sharedSubjectKey, quantity: '2', unit: 'seat' }],
    });
    await applyIdentityPartitionResolver(db, tenantB, {
      poolSubjectMappingId: fixB.poolMapping.subject_mapping_id,
      resolver: createStaticIdentityPartitionResolver('res-b', () =>
        classifyPartitionCandidates({
          allocationSubjectKey: sharedSubjectKey,
          candidateClientIds: [fixB.clientB],
        })
      ),
      effectiveAt: t0,
      effectiveDateBasis: 'source_effective',
      observedAt: t0,
      subjects: [{ allocationSubjectKey: sharedSubjectKey, quantity: '7', unit: 'seat' }],
    });

    const viewA = await readPoolAllocationAsOf(db, tenantA, {
      poolSubjectMappingId: fixA.poolMapping.subject_mapping_id,
      asOf: t0,
    });
    const viewB = await readPoolAllocationAsOf(db, tenantB, {
      poolSubjectMappingId: fixB.poolMapping.subject_mapping_id,
      asOf: t0,
    });
    expect(viewA.totalAssignedQuantity).toBe('2.000000');
    expect(viewA.clientAllocations.map((c) => c.clientId)).toEqual([fixA.clientA]);
    expect(viewB.totalAssignedQuantity).toBe('7.000000');
    expect(viewB.clientAllocations.map((c) => c.clientId)).toEqual([fixB.clientB]);

    // Overlap conflict rejected atomically (same effectiveStart with different client).
    await expect(
      applyIdentityPartitionResolver(db, tenantA, {
        poolSubjectMappingId: fixA.poolMapping.subject_mapping_id,
        resolver: createStaticIdentityPartitionResolver('res-a-conflict', () =>
          classifyPartitionCandidates({
            allocationSubjectKey: sharedSubjectKey,
            candidateClientIds: [fixA.clientB],
          })
        ),
        effectiveAt: t0,
        effectiveDateBasis: 'source_effective',
        observedAt: t0,
        subjects: [{ allocationSubjectKey: sharedSubjectKey, quantity: '2', unit: 'seat' }],
      })
    ).rejects.toBeInstanceOf(MarketplaceAllocationError);

    // (d) Cross-tenant FK rejections (SQLSTATE 23503).
    await expect(
      db('marketplace_pool_funding_links').insert({
        tenant: tenantB,
        pool_subject_mapping_id: fixA.poolMapping.subject_mapping_id,
        subscription_subject_mapping_id: fixB.subAnnualMapping.subject_mapping_id,
        service_id: fixB.productAId,
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_pool_allocation_shares').insert({
        tenant: tenantB,
        pool_subject_mapping_id: fixB.poolMapping.subject_mapping_id,
        allocation_subject_key: 'cross-tenant-client-key',
        allocation_status: 'unique',
        client_id: fixA.clientA, // Tenant A client in Tenant B row!
        candidate_client_ids: JSON.stringify([fixA.clientA]),
        is_held: false,
        quantity: '1.000000',
        unit: 'seat',
        effective_start: new Date(t0),
        effective_date_basis: 'source_effective',
        observed_at: new Date(t0),
        resolver_key: 'raw-test',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // (e) Cross-connection FK rejection within same tenant (SQLSTATE 23503).
    await expect(
      db('marketplace_pool_allocation_shares').insert({
        tenant: tenantA,
        pool_subject_mapping_id: fixA.poolMapping.subject_mapping_id,
        allocation_subject_key: 'cross-conn-identity-key',
        connection_id: fixA.consConn.connection_id,
        assignment_identity_id: fixA.subAnnualIdentity.identity_id, // belongs to procConnA, not consConn!
        allocation_status: 'unallocated',
        client_id: null,
        candidate_client_ids: JSON.stringify([]),
        is_held: false,
        quantity: '1.000000',
        unit: 'seat',
        effective_start: new Date(t0),
        effective_date_basis: 'source_effective',
        observed_at: new Date(t0),
        resolver_key: 'raw-test',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // (f) Duplicate funding link & duplicate share key rejections (SQLSTATE 23505).
    await expect(
      db('marketplace_pool_funding_links').insert({
        tenant: tenantA,
        pool_subject_mapping_id: fixA.poolMapping.subject_mapping_id,
        subscription_subject_mapping_id: fixA.subAnnualMapping.subject_mapping_id,
        service_id: fixA.productAId,
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    await expect(
      db('marketplace_pool_allocation_shares').insert({
        tenant: tenantA,
        pool_subject_mapping_id: fixA.poolMapping.subject_mapping_id,
        allocation_subject_key: sharedSubjectKey,
        allocation_status: 'unique',
        client_id: fixA.clientA,
        candidate_client_ids: JSON.stringify([fixA.clientA]),
        is_held: false,
        quantity: '2.000000',
        unit: 'seat',
        effective_start: new Date(t0),
        effective_date_basis: 'source_effective',
        observed_at: new Date(t0),
        resolver_key: 'raw-dup-start',
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    // Partial unique index prevents two open-ended shares for the same subject even at different effective_start.
    await expect(
      db('marketplace_pool_allocation_shares').insert({
        tenant: tenantA,
        pool_subject_mapping_id: fixA.poolMapping.subject_mapping_id,
        allocation_subject_key: sharedSubjectKey,
        allocation_status: 'unique',
        client_id: fixA.clientB,
        candidate_client_ids: JSON.stringify([fixA.clientB]),
        is_held: false,
        quantity: '2.000000',
        unit: 'seat',
        effective_start: new Date('2026-12-05T00:00:00.000Z'),
        effective_end: null,
        effective_date_basis: 'source_effective',
        observed_at: new Date('2026-12-05T00:00:00.000Z'),
        resolver_key: 'raw-dup-open',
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
      for (const table of S5_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(false);
      }
      await directMigration.up(admin);
      for (const table of S5_TABLES) {
        expect(await admin.schema.hasTable(table)).toBe(true);
      }
    } finally {
      await admin.destroy();
    }
  });
});
