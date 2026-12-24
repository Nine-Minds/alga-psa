import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  createProductCore,
  findProductBySkuCore,
  updateProductCore,
} from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { upsertVendorProductCore } from '@alga-psa/inventory/lib/vendorProducts';
import {
  MARKETPLACE_ENTITY_FAMILIES,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  createMarketplaceProviderRegistry,
  defaultMarketplaceProviderRegistry,
  findMarketplaceExternalIdentity,
  insertMarketplaceConnection,
  insertMarketplaceExternalIdentity,
  insertMarketplaceObservation,
  insertMarketplaceSource,
  listMarketplaceObservationsForIdentity,
  marketplaceTables,
  type MarketplaceEntityFamily,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T001 — Marketplace provider registry & tenant-scoped evidence schema
 * (plan pl-1c2265e9, slice S1, features F001–F004).
 *
 * Run:
 *   TEST_DB_PORT=5432 npx vitest run --root server src/test/integration/marketplaceEvidenceCore.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const MIGRATION_FILENAME = '20261218020000_create_marketplace_evidence_core.cjs';
const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s1_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  // Keep the merged directory under server/ (matching scripts/run-additional-workspace-tests.mjs)
  // so migration-relative helpers and node_modules resolution work identically to server/migrations.
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s1-migrations-'));
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    // Only include EE migrations up through S1 so later slices' FKs on S1 tables
    // do not block S1's isolated down/up roundtrip test.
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

describeDb('Marketplace evidence core S1 (T001, real PostgreSQL)', () => {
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

  it('migrates a populated database cleanly (down -> populate -> up -> down -> up) and keeps existing catalogue/billing flows working with zero providers (F004)', async () => {
    // Default registry must ship with zero providers.
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
    expect(defaultMarketplaceProviderRegistry.discoverCapabilities()).toEqual([]);

    const admin = await createAdminKnex(databaseName);
    const [completedMigrations] = (await admin.migrate.list()) as [Array<{ name: string }>, unknown];
    const newerMigrations = completedMigrations
      .map((m) => (typeof m === 'string' ? m : m.name))
      // Only marketplace migrations can depend on S1; unrelated ones may be irreversible.
      .filter((name) => /^\d+_.*marketplace/.test(name) && name > MIGRATION_FILENAME)
      .sort()
      .reverse();
    try {
      // Step 1: Roll back any newer dependent migrations (e.g. S2+) and S1 so we simulate
      // upgrading a pre-S1 populated database.
      for (const newer of newerMigrations) {
        await admin.migrate.down({ name: newer });
      }
      await admin.migrate.down({ name: MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_connections')).toBe(false);
      expect(await admin.schema.hasTable('marketplace_sources')).toBe(false);
      expect(await admin.schema.hasTable('marketplace_external_identities')).toBe(false);
      expect(await admin.schema.hasTable('marketplace_observations')).toBe(false);

      // Step 2: Populate existing tenant, client, vendor, product, vendor-product, contract, and invoice rows.
      const tenant = await createTenant(db, `Existing MSP ${randomUUID().slice(0, 6)}`);
      const clientId = await createClient(db, tenant, `Existing Client ${randomUUID().slice(0, 6)}`);
      const vendorId = randomUUID();
      await tenantDb(db, tenant).table('vendors').insert({
        tenant,
        vendor_id: vendorId,
        vendor_name: `Legacy Distributor ${vendorId.slice(0, 6)}`,
        is_active: true,
      });

      const serviceTypeId = randomUUID();
      await tenantDb(db, tenant).table('service_types').insert({
        id: serviceTypeId,
        tenant,
        name: 'SaaS Subscription',
        is_active: true,
        description: 'Recurring subscription products',
        order_number: 1,
        standard_service_type_id: null,
      });

      const sku = `M365-BP-${randomUUID().slice(0, 6).toUpperCase()}`;
      const product = await db.transaction((trx) =>
        createProductCore(trx, tenant, {
          service_name: 'Microsoft 365 Business Premium',
          sku,
          custom_service_type_id: serviceTypeId,
          cost_currency: 'USD',
          currency_code: 'USD',
          default_rate: 2200,
        })
      );
      await db.transaction((trx) =>
        upsertVendorProductCore(trx, tenant, {
          vendor_id: vendorId,
          service_id: product.serviceId,
          vendor_sku: `DIST-${sku}`,
          unit_cost: 1760,
          cost_currency: 'USD',
          is_preferred: true,
        })
      );

      const contractId = randomUUID();
      await tenantDb(db, tenant).table('contracts').insert({
        tenant,
        contract_id: contractId,
        contract_name: 'Managed M365 Agreement',
        billing_frequency: 'monthly',
        status: 'active',
        is_template: false,
        currency_code: 'USD',
        owner_client_id: clientId,
      });

      const invoiceId = randomUUID();
      await tenantDb(db, tenant).table('invoices').insert({
        tenant,
        invoice_id: invoiceId,
        invoice_number: `INV-S1-${invoiceId.slice(0, 8)}`,
        invoice_date: new Date('2026-12-01T00:00:00Z'),
        due_date: new Date('2026-12-31T00:00:00Z'),
        total_amount: 88000,
        status: 'draft',
        client_id: clientId,
        currency_code: 'USD',
      });

      // Step 3: Apply the S1 migration on the populated database, verify down -> up cleanly.
      await admin.migrate.up({ name: MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_connections')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_sources')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_external_identities')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_observations')).toBe(true);

      await admin.migrate.down({ name: MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_connections')).toBe(false);

      await admin.migrate.up({ name: MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_observations')).toBe(true);

      // Step 4: Verify existing catalogue and billing read/write entry points still work with zero providers.
      expect(defaultMarketplaceProviderRegistry.listProviders()).toHaveLength(0);

      const foundProduct = await findProductBySkuCore(db, tenant, sku);
      expect(foundProduct?.service_id).toBe(product.serviceId);

      await db.transaction((trx) =>
        updateProductCore(trx, tenant, product.serviceId, {
          currency_code: 'USD',
          default_rate: 2400,
        })
      );
      const updatedVendorOffer = await db.transaction((trx) =>
        upsertVendorProductCore(trx, tenant, {
          vendor_id: vendorId,
          service_id: product.serviceId,
          vendor_sku: `DIST-${sku}`,
          unit_cost: 1850,
          cost_currency: 'USD',
          is_preferred: true,
        })
      );
      expect(Number(updatedVendorOffer.unit_cost)).toBe(1850);

      const contractRow = await tenantDb(db, tenant)
        .table('contracts')
        .where({ contract_id: contractId })
        .first();
      const invoiceRow = await tenantDb(db, tenant)
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .first();
      expect(contractRow?.contract_name).toBe('Managed M365 Agreement');
      expect(Number(invoiceRow?.total_amount)).toBe(88000);
    } finally {
      if (!(await admin.schema.hasTable('marketplace_connections'))) {
        await admin.migrate.up({ name: MIGRATION_FILENAME });
      }
      if (newerMigrations.length > 0) {
        await admin.migrate.latest();
      }
      await admin.destroy();
    }
  });

  it('registers procurement and consumption readers and discovers capabilities without vendor I/O (F001)', () => {
    const registry = createMarketplaceProviderRegistry();
    const procurementSpy = vi.fn();
    const consumptionSpy = vi.fn();

    registry.register({
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Fixture Procurement Feed',
      readerKinds: ['procurement'],
      feedModes: ['snapshot', 'delta'],
      removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
      measures: [
        {
          measure: 'purchased_seats',
          displayName: 'Purchased Seats',
          entityFamilies: ['subscription_term'],
          valueType: 'integer_seat',
          supportedUnits: ['seat'],
          currencyRequirement: 'none',
        },
        {
          measure: 'unit_wholesale_cost',
          displayName: 'Unit Wholesale Cost',
          entityFamilies: ['offer', 'statement'],
          valueType: 'monetary_amount',
          supportedUnits: ['seat_month'],
          currencyRequirement: 'required',
        },
      ],
      streams: [
        {
          streamKey: 'distributor-catalog',
          readerKind: 'procurement',
          displayName: 'Distributor Catalog & Subscriptions',
          entityFamilies: ['offer', 'subscription_term', 'statement'],
          feedModes: ['snapshot', 'delta'],
          removalSemantics: 'complete_snapshot_absence',
          measures: ['purchased_seats', 'unit_wholesale_cost'],
        },
      ],
      credentialRequirements: [
        {
          key: 'distributor_api_secret',
          label: 'Distributor API Secret',
          required: true,
          storageMode: 'tenant_secret_ref',
          secretKind: 'api_key',
          description: 'Tenant-scoped secret reference resolved via secret provider.',
        },
      ],
      readers: {
        procurement: { kind: 'procurement', readPage: procurementSpy },
      },
    });

    registry.register({
      providerKey: 'fixture-consumption',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Fixture Consumption Feed',
      readerKinds: ['consumption'],
      feedModes: ['snapshot'],
      removalSemantics: ['complete_snapshot_absence'],
      measures: [
        {
          measure: 'assigned_seats',
          displayName: 'Assigned Seats',
          entityFamilies: ['pool', 'assignment'],
          valueType: 'integer_seat',
          supportedUnits: ['seat'],
          currencyRequirement: 'none',
        },
      ],
      streams: [
        {
          streamKey: 'directory-assignments',
          readerKind: 'consumption',
          displayName: 'Directory Seat Assignments',
          entityFamilies: ['pool', 'assignment'],
          feedModes: ['snapshot'],
          removalSemantics: 'complete_snapshot_absence',
          measures: ['assigned_seats'],
        },
      ],
      credentialRequirements: [
        {
          key: 'directory_oauth_secret',
          label: 'Directory OAuth Secret',
          required: true,
          storageMode: 'tenant_secret_ref',
          secretKind: 'oauth_client_secret',
          description: 'Tenant-scoped secret reference for directory read access.',
        },
      ],
      readers: {
        consumption: { kind: 'consumption', readPage: consumptionSpy },
      },
    });

    const capabilities = registry.discoverCapabilities();
    expect(capabilities.map((c) => c.providerKey)).toEqual([
      'fixture-consumption',
      'fixture-procurement',
    ]);
    expect(capabilities[0].readerKinds).toEqual(['consumption']);
    expect(capabilities[1].readerKinds).toEqual(['procurement']);
    expect(procurementSpy).not.toHaveBeenCalled();
    expect(consumptionSpy).not.toHaveBeenCalled();
  });

  it('persists colliding external IDs across two tenants for all five record families with dual times, precision, and distinct statuses (F002, F003)', async () => {
    const tenantA = await createTenant(db, `Tenant A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `Tenant B ${randomUUID().slice(0, 6)}`);

    const sharedScope = {
      accountScope: 'acct-shared-001',
      providerNamespace: 'vendor.m365',
    };

    const seedTenant = async (
      tenant: string,
      seatQty: string,
      usageQty: string,
      unitPrice: string,
      labelPrefix: string
    ) => {
      const connection = await insertMarketplaceConnection(db, tenant, {
        providerKey: 'fixture-procurement',
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: `${labelPrefix} Connection`,
        credentialSecretRefs: { distributor_api_secret: `secret-ref-${labelPrefix}` },
        config: { region: 'us' },
      });

      const procSource = await insertMarketplaceSource(db, tenant, {
        connectionId: connection.connection_id,
        accountScope: sharedScope.accountScope,
        providerNamespace: sharedScope.providerNamespace,
        readerKind: 'procurement',
        streamKey: 'distributor-catalog',
        feedMode: 'snapshot',
        removalSemantics: 'complete_snapshot_absence',
      });

      const consSource = await insertMarketplaceSource(db, tenant, {
        connectionId: connection.connection_id,
        accountScope: sharedScope.accountScope,
        providerNamespace: sharedScope.providerNamespace,
        readerKind: 'consumption',
        streamKey: 'directory-assignments',
        feedMode: 'delta',
        removalSemantics: 'explicit_event',
      });

      // Persist identical (account_scope, provider_namespace, entity_family, external_id)
      // across all 5 PRD §2 record families in both tenants.
      const identities = new Map<MarketplaceEntityFamily, string>();
      for (const family of MARKETPLACE_ENTITY_FAMILIES) {
        const identity = await insertMarketplaceExternalIdentity(db, tenant, {
          connectionId: connection.connection_id,
          accountScope: sharedScope.accountScope,
          providerNamespace: sharedScope.providerNamespace,
          entityFamily: family,
          externalId: `ext-${family}-shared-id`,
          displayName: `${labelPrefix} ${family}`,
          termMetadata: { family, labelPrefix },
        });
        identities.set(family, identity.identity_id);
      }

      // 1. Offer observation: monetary unit rate with high precision, source_effective instant, complete.
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: procSource.source_id,
        identityId: identities.get('offer')!,
        entityFamily: 'offer',
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        unitAmount: unitPrice,
        currencyCode: 'USD',
        billingTerm: 'monthly',
        commitmentTerm: 'P1Y',
        renewalAt: '2027-01-01T00:00:00.000Z',
        cancellationDeadlineAt: '2026-12-25T23:59:59.000Z',
        effectiveAt: '2026-12-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-18T02:00:00.000Z',
        sourceEvidenceRef: 'offer-page-1:row-1',
        sourceRevision: 'rev-101',
        contentFingerprint: `fp-offer-${labelPrefix}`,
        valueStatus: 'present',
        completeness: 'complete',
      });

      // 2. Subscription term observation: integer seat balance, unknown effective date (first_observed).
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: procSource.source_id,
        identityId: identities.get('subscription_term')!,
        entityFamily: 'subscription_term',
        measure: 'purchased_seats',
        unit: 'seat',
        quantityValue: seatQty,
        currencyCode: null,
        billingTerm: 'monthly',
        commitmentTerm: 'P1Y',
        renewalAt: '2027-01-01T00:00:00.000Z',
        cancellationDeadlineAt: '2026-12-25T23:59:59.000Z',
        effectiveAt: null,
        effectiveStart: null,
        effectiveEnd: null,
        effectiveDateBasis: 'first_observed',
        observedAt: '2026-12-18T02:05:00.000Z',
        sourceEvidenceRef: 'sub-page-1:row-1',
        sourceRevision: null,
        contentFingerprint: `fp-sub-${labelPrefix}`,
        valueStatus: 'present',
        completeness: 'complete',
      });

      // 3. Pool observation: explicit_zero balance with partial completeness.
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: consSource.source_id,
        identityId: identities.get('pool')!,
        entityFamily: 'pool',
        measure: 'assigned_seats',
        unit: 'seat',
        quantityValue: '0.000000',
        effectiveAt: '2026-12-12T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-18T02:10:00.000Z',
        sourceEvidenceRef: 'pool-page-1:row-1',
        sourceRevision: 'rev-202',
        contentFingerprint: `fp-pool-zero-${labelPrefix}`,
        valueStatus: 'explicit_zero',
        completeness: 'partial',
      });

      // 4. Assignment observation: fractional metered usage over half-open interval [start, end), plus distinct missing/unsupported/stale rows.
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: consSource.source_id,
        identityId: identities.get('assignment')!,
        entityFamily: 'assignment',
        measure: 'metered_storage',
        unit: 'gb_month',
        quantityValue: usageQty,
        effectiveStart: '2026-11-27T00:00:00.000Z',
        effectiveEnd: '2026-12-27T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-18T02:15:00.000Z',
        sourceEvidenceRef: 'assign-page-1:row-1',
        sourceRevision: 'rev-301',
        contentFingerprint: `fp-assign-present-${labelPrefix}`,
        valueStatus: 'present',
        completeness: 'complete',
      });
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: consSource.source_id,
        identityId: identities.get('assignment')!,
        entityFamily: 'assignment',
        measure: 'metered_bandwidth',
        unit: 'gb',
        quantityValue: null,
        effectiveDateBasis: 'first_observed',
        observedAt: '2026-12-18T02:16:00.000Z',
        sourceEvidenceRef: 'assign-page-1:row-2',
        contentFingerprint: `fp-assign-missing-${labelPrefix}`,
        valueStatus: 'missing',
        completeness: 'partial',
      });
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: consSource.source_id,
        identityId: identities.get('assignment')!,
        entityFamily: 'assignment',
        measure: 'gpu_minutes',
        unit: 'minute',
        quantityValue: null,
        effectiveDateBasis: 'first_observed',
        observedAt: '2026-12-18T02:17:00.000Z',
        sourceEvidenceRef: 'assign-page-1:row-3',
        contentFingerprint: `fp-assign-unsupported-${labelPrefix}`,
        valueStatus: 'unsupported',
        completeness: 'unknown',
      });
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: consSource.source_id,
        identityId: identities.get('assignment')!,
        entityFamily: 'assignment',
        measure: 'assigned_seats',
        unit: 'seat',
        quantityValue: '36.000000',
        effectiveAt: '2026-12-10T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-18T02:18:00.000Z',
        sourceEvidenceRef: 'assign-page-1:row-4',
        contentFingerprint: `fp-assign-stale-${labelPrefix}`,
        valueStatus: 'stale',
        completeness: 'partial',
      });

      // 5. Statement observation: final monetary total with currency & period interval.
      await insertMarketplaceObservation(db, tenant, {
        connectionId: connection.connection_id,
        sourceId: procSource.source_id,
        identityId: identities.get('statement')!,
        entityFamily: 'statement',
        measure: 'statement_charge',
        unit: 'invoice_line',
        quantityValue: seatQty,
        unitAmount: unitPrice,
        totalAmount: '3365.000000',
        currencyCode: 'USD',
        effectiveStart: '2026-11-27T00:00:00.000Z',
        effectiveEnd: '2026-12-27T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-18T02:20:00.000Z',
        sourceEvidenceRef: 'stmt-2026-12:line-1',
        sourceRevision: 'stmt-final-1',
        contentFingerprint: `fp-stmt-${labelPrefix}`,
        valueStatus: 'present',
        completeness: 'complete',
      });

      return { connection, procSource, consSource, identities };
    };

    const seededA = await seedTenant(tenantA, '40.000000', '123.456789', '84.125000', 'tenantA');
    const seededB = await seedTenant(tenantB, '75.000000', '987.654321', '91.375000', 'tenantB');

    // Tenant-scoped lookups are strictly isolated despite identical external IDs.
    const aIdentities = await marketplaceTables(db, tenantA).externalIdentities().select('*');
    const bIdentities = await marketplaceTables(db, tenantB).externalIdentities().select('*');
    expect(aIdentities).toHaveLength(5);
    expect(bIdentities).toHaveLength(5);
    expect(aIdentities.every((row) => row.tenant === tenantA)).toBe(true);
    expect(bIdentities.every((row) => row.tenant === tenantB)).toBe(true);

    const aOffer = await findMarketplaceExternalIdentity(db, tenantA, {
      connectionId: seededA.connection.connection_id,
      accountScope: sharedScope.accountScope,
      providerNamespace: sharedScope.providerNamespace,
      entityFamily: 'offer',
      externalId: 'ext-offer-shared-id',
    });
    const bOffer = await findMarketplaceExternalIdentity(db, tenantB, {
      connectionId: seededB.connection.connection_id,
      accountScope: sharedScope.accountScope,
      providerNamespace: sharedScope.providerNamespace,
      entityFamily: 'offer',
      externalId: 'ext-offer-shared-id',
    });
    expect(aOffer?.display_name).toBe('tenantA offer');
    expect(bOffer?.display_name).toBe('tenantB offer');

    // Verify precision, dual time semantics, term dates, and distinct states for Tenant A vs Tenant B.
    const aOfferObs = await listMarketplaceObservationsForIdentity(
      db,
      tenantA,
      seededA.connection.connection_id,
      seededA.identities.get('offer')!
    );
    expect(aOfferObs).toHaveLength(1);
    expect(aOfferObs[0]).toMatchObject({
      unit: 'seat_month',
      unit_amount: '84.125000',
      currency_code: 'USD',
      billing_term: 'monthly',
      commitment_term: 'P1Y',
      effective_date_basis: 'source_effective',
      source_evidence_ref: 'offer-page-1:row-1',
      source_revision: 'rev-101',
      value_status: 'present',
      completeness: 'complete',
    });
    expect(new Date(aOfferObs[0].renewal_at as string).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(new Date(aOfferObs[0].cancellation_deadline_at as string).toISOString()).toBe(
      '2026-12-25T23:59:59.000Z'
    );

    const aSubObs = await listMarketplaceObservationsForIdentity(
      db,
      tenantA,
      seededA.connection.connection_id,
      seededA.identities.get('subscription_term')!
    );
    expect(aSubObs[0]).toMatchObject({
      quantity_value: '40.000000',
      effective_at: null,
      effective_start: null,
      effective_end: null,
      effective_date_basis: 'first_observed',
      currency_code: null,
    });

    const aAssignObs = await listMarketplaceObservationsForIdentity(
      db,
      tenantA,
      seededA.connection.connection_id,
      seededA.identities.get('assignment')!
    );
    expect(aAssignObs.map((o) => o.value_status)).toEqual([
      'present',
      'missing',
      'unsupported',
      'stale',
    ]);
    expect(aAssignObs[0].quantity_value).toBe('123.456789');

    const bAssignObs = await listMarketplaceObservationsForIdentity(
      db,
      tenantB,
      seededB.connection.connection_id,
      seededB.identities.get('assignment')!
    );
    expect(bAssignObs[0].quantity_value).toBe('987.654321');
  });

  it('rejects cross-tenant FKs (23503), cross-connection FKs (23503), and duplicate scoped identities/sources (23505) (F002, F004)', async () => {
    const tenantA = await createTenant(db, `Iso Tenant A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `Iso Tenant B ${randomUUID().slice(0, 6)}`);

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

    const sourceAX = await insertMarketplaceSource(db, tenantA, {
      connectionId: connAX.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'ns-1',
      readerKind: 'procurement',
      streamKey: 'offers',
      feedMode: 'snapshot',
    });
    const sourceAY = await insertMarketplaceSource(db, tenantA, {
      connectionId: connAY.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'ns-1',
      readerKind: 'procurement',
      streamKey: 'offers',
      feedMode: 'snapshot',
    });
    const sourceB = await insertMarketplaceSource(db, tenantB, {
      connectionId: connB.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'ns-1',
      readerKind: 'procurement',
      streamKey: 'offers',
      feedMode: 'snapshot',
    });

    const idAX = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: connAX.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'ns-1',
      entityFamily: 'offer',
      externalId: 'offer-001',
    });
    // Same external ID under a second connection within the same tenant is allowed.
    const idAY = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: connAY.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'ns-1',
      entityFamily: 'offer',
      externalId: 'offer-001',
    });
    const idB = await insertMarketplaceExternalIdentity(db, tenantB, {
      connectionId: connB.connection_id,
      accountScope: 'acct-1',
      providerNamespace: 'ns-1',
      entityFamily: 'offer',
      externalId: 'offer-001',
    });

    // (a) Cross-tenant FK rejections (SQLSTATE 23503)
    await expect(
      db('marketplace_sources').insert({
        tenant: tenantB,
        connection_id: connAX.connection_id,
        account_scope: 'acct-x',
        provider_namespace: 'ns-x',
        reader_kind: 'procurement',
        stream_key: 'offers',
        feed_mode: 'snapshot',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_external_identities').insert({
        tenant: tenantB,
        connection_id: connAX.connection_id,
        account_scope: 'acct-x',
        provider_namespace: 'ns-x',
        entity_family: 'offer',
        external_id: 'offer-cross-tenant',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_observations').insert({
        tenant: tenantB,
        connection_id: connB.connection_id,
        source_id: sourceB.source_id,
        identity_id: idAX.identity_id,
        entity_family: 'offer',
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        effective_date_basis: 'first_observed',
        observed_at: new Date(),
        source_evidence_ref: 'cross-tenant-id',
        content_fingerprint: 'fp-cross-tenant-id',
        value_status: 'present',
        completeness: 'complete',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_observations').insert({
        tenant: tenantB,
        connection_id: connB.connection_id,
        source_id: sourceAX.source_id,
        identity_id: idB.identity_id,
        entity_family: 'offer',
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        effective_date_basis: 'first_observed',
        observed_at: new Date(),
        source_evidence_ref: 'cross-tenant-source',
        content_fingerprint: 'fp-cross-tenant-source',
        value_status: 'present',
        completeness: 'complete',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // (b) Cross-connection FK rejections within the SAME tenant (SQLSTATE 23503)
    await expect(
      db('marketplace_observations').insert({
        tenant: tenantA,
        connection_id: connAY.connection_id,
        source_id: sourceAX.source_id,
        identity_id: idAY.identity_id,
        entity_family: 'offer',
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        effective_date_basis: 'first_observed',
        observed_at: new Date(),
        source_evidence_ref: 'cross-conn-source',
        content_fingerprint: 'fp-cross-conn-source',
        value_status: 'present',
        completeness: 'complete',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_observations').insert({
        tenant: tenantA,
        connection_id: connAY.connection_id,
        source_id: sourceAY.source_id,
        identity_id: idAX.identity_id,
        entity_family: 'offer',
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        effective_date_basis: 'first_observed',
        observed_at: new Date(),
        source_evidence_ref: 'cross-conn-identity',
        content_fingerprint: 'fp-cross-conn-identity',
        value_status: 'present',
        completeness: 'complete',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // (c) Duplicate scoped external identity & source within same scope (SQLSTATE 23505)
    await expect(
      insertMarketplaceExternalIdentity(db, tenantA, {
        connectionId: connAX.connection_id,
        accountScope: 'acct-1',
        providerNamespace: 'ns-1',
        entityFamily: 'offer',
        externalId: 'offer-001',
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    await expect(
      insertMarketplaceSource(db, tenantA, {
        connectionId: connAX.connection_id,
        accountScope: 'acct-1',
        providerNamespace: 'ns-1',
        readerKind: 'procurement',
        streamKey: 'offers',
        feedMode: 'delta',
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
    const [completedMigrations] = (await admin.migrate.list()) as [Array<{ name: string }>, unknown];
    const newerMigrations = completedMigrations
      .map((m) => (typeof m === 'string' ? m : m.name))
      // Only marketplace migrations can depend on S1; unrelated ones may be irreversible.
      .filter((name) => /^\d+_.*marketplace/.test(name) && name > MIGRATION_FILENAME)
      .sort()
      .reverse();
    try {
      for (const newer of newerMigrations) {
        await admin.migrate.down({ name: newer });
      }
      await directMigration.down(admin);
      expect(await admin.schema.hasTable('marketplace_connections')).toBe(false);
      await directMigration.up(admin);
      expect(await admin.schema.hasTable('marketplace_connections')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_sources')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_external_identities')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_observations')).toBe(true);
    } finally {
      if (!(await admin.schema.hasTable('marketplace_connections'))) {
        await directMigration.up(admin);
      }
      if (newerMigrations.length > 0) {
        await admin.migrate.latest();
      }
      await admin.destroy();
    }
  });
});
