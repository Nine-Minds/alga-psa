import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Forward `@enterprise/lib/integrations/marketplace` to the real EE implementation
// so BillingEngine runs against live EE holds + revisions against PostgreSQL.
vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace'),
);

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { BillingEngine } from '@alga-psa/billing/services';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  resolveEffectiveSeatPricing,
  scheduleRecurringUnitRevisionInTransaction,
  validateProspectivePricingBoundary,
} from '@alga-psa/billing/lib/billing/seatRevisions';
import { reconcileContractChangeAdjustmentsForInvoice } from '@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments';
import { enrichContractChangeDescriptions } from '@alga-psa/billing/lib/billing/contractChangeInvoiceProjection.server';
import { prorateRecurringCoverageByDays } from '@alga-psa/shared/billingClients/coverageProration';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  applyIdentityPartitionResolver,
  createContractItemBinding,
  insertMarketplaceConnection,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  reconcileContractItemBindingForPeriod,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  type MarketplaceIdentityPartitionResolver,
} from '@ee/lib/integrations/marketplace';
import {
  applyMarketplaceClientQuantitiesForPeriod,
  applyMarketplaceContractItemQuantity,
  listMarketplaceQuantityApplications,
  marketplaceQuantityApplicationTables,
  previewMarketplaceContractItemQuantity,
} from '@ee/lib/integrations/marketplace/quantityApplicationService';
import { ensureTestAppRole, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import {
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
} from '../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T010 — Mid-period seat changes, multi-transfer daily coverage, shared-template
 * per-assignment isolation, idempotent replay, concurrent race + retry,
 * boundary-only behavior, and hold/authority/price-policy guards against real
 * migrated PostgreSQL + BillingEngine (plan pl-1c2265e9, slice S10, F023).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceQuantityApplication.integration.test.ts --coverage.enabled=false
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const CE_MIGRATION_FILENAME = '20261218060000_extend_recurring_unit_revisions_and_segments.cjs';
const EE_MIGRATION_FILENAME = '20261218060100_create_marketplace_quantity_applications.cjs';
const S10_TABLE = 'marketplace_quantity_applications';

const FK_VIOLATION = '23503';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s10_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;
let nextServiceTypeOrder = 1;
let migrationRoundtrip: {
  initialHasEeTable: boolean;
  initialHasAssignmentRevisionsTable: boolean;
  initialHasAdjustmentSegmentsTable: boolean;
  initialHasHistoryClientContractId: boolean;
  baselineRevisionUniquePreserved: boolean;
  baselineAdjustmentUniquePreserved: boolean;
  afterEeDownHasTable: boolean;
  afterCeDownHasAssignmentRevisionsTable: boolean;
  afterCeDownHasAdjustmentSegmentsTable: boolean;
  afterReUpHasEeTable: boolean;
  afterReUpHasAssignmentRevisionsTable: boolean;
  afterReUpHasAdjustmentSegmentsTable: boolean;
};

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s10-migrations-'),
  );
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    if (/^\d+_/.test(entry.name) && entry.name > EE_MIGRATION_FILENAME) continue;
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
    pool: { min: 0, max: 6 },
  });
}

async function seedBillableClientWithCycles(
  conn: Knex,
  tenant: string,
  name: string,
  cycles: Array<{ start: string; end: string }>,
): Promise<{ clientId: string; cycleIds: Record<string, string> }> {
  const clientId = await createClient(conn, tenant, name);
  await tenantDb(conn, tenant)
    .table('clients')
    .where({ client_id: clientId })
    .update({
      billing_cycle: 'monthly',
      is_tax_exempt: true,
      default_currency_code: 'USD',
    });

  const existingDefaultLoc = await tenantDb(conn, tenant)
    .table('client_locations')
    .where({ client_id: clientId, is_default: true })
    .first('location_id');
  if (!existingDefaultLoc) {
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
  }

  const fixture = { db: conn, tenantId: tenant, clientId } as any;
  await ensureDefaultBillingSettings(fixture);
  await ensureClientPlanBundlesTable(fixture);

  const cycleIds: Record<string, string> = {};
  for (const cycle of cycles) {
    const cycleId = randomUUID();
    cycleIds[cycle.start] = cycleId;
    await seedBillingCycle(conn, tenant, {
      billing_cycle_id: cycleId,
      tenant,
      client_id: clientId,
      billing_cycle: 'monthly',
      effective_date: `${cycle.start}T00:00:00Z`,
      period_start_date: `${cycle.start}T00:00:00Z`,
      period_end_date: `${cycle.end}T00:00:00Z`,
      created_at: conn.fn.now(),
      updated_at: conn.fn.now(),
    });
  }

  return { clientId, cycleIds };
}

async function runBillingPreview(
  conn: Knex,
  tenant: string,
  clientId: string,
  startDate: string,
  endDate: string,
  cycleId: string,
) {
  return conn.transaction(async (trx) => {
    const engine = BillingEngine.forTransaction(trx, tenant);
    return engine.calculateBilling(clientId, startDate, endDate, cycleId);
  });
}

async function seedSharedTemplatePoolScenario(
  conn: Knex,
  tenant: string,
  options: {
    suffix: string;
    enableProration: boolean;
    baselineQuantity?: number;
    unitRateCents?: number;
    pricePolicy?: 'override' | 'catalog';
  },
) {
  const {
    suffix,
    enableProration,
    baselineQuantity = 10,
    unitRateCents = 10000,
    pricePolicy = 'override',
  } = options;

  const serviceTypeId = randomUUID();
  await tenantDb(conn, tenant).table('service_types').insert({
    id: serviceTypeId,
    tenant,
    name: `SaaS Type ${suffix}`,
    is_active: true,
    description: 'Recurring SaaS products',
    order_number: nextServiceTypeOrder++,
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
      default_rate: unitRateCents,
    }),
  );

  await tenantDb(conn, tenant).table('service_prices').insert({
    tenant,
    price_id: randomUUID(),
    service_id: product.serviceId,
    currency_code: 'USD',
    rate: unitRateCents,
    effective_date: '2025-01-01',
    display_order: 0,
    is_retired: false,
  });

  const cycles = [
    { start: '2026-01-01', end: '2026-02-01' },
    { start: '2026-02-01', end: '2026-03-01' },
  ];
  const clientA = await seedBillableClientWithCycles(conn, tenant, `Client A ${suffix}`, cycles);
  const clientB = await seedBillableClientWithCycles(conn, tenant, `Client B ${suffix}`, cycles);

  const sharedContractId = randomUUID();
  await tenantDb(conn, tenant).table('contracts').insert({
    tenant,
    contract_id: sharedContractId,
    contract_name: `Shared M365 Template ${suffix}`,
    billing_frequency: 'monthly',
    is_active: true,
    status: 'active',
    is_template: false,
    currency_code: 'USD',
  });

  const sharedLineId = randomUUID();
  await tenantDb(conn, tenant).table('contract_lines').insert({
    tenant,
    contract_line_id: sharedLineId,
    contract_line_name: `Shared M365 Line ${suffix}`,
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    contract_id: sharedContractId,
    is_active: true,
    billing_timing: 'advance',
    enable_proration: enableProration,
    billing_cycle_alignment: 'start',
    cadence_owner: 'client',
  });

  await tenantDb(conn, tenant).table('contract_line_services').insert({
    tenant,
    contract_line_id: sharedLineId,
    service_id: product.serviceId,
    quantity: baselineQuantity,
    custom_rate: pricePolicy === 'override' ? unitRateCents : null,
  });

  const sharedConfigId = randomUUID();
  await tenantDb(conn, tenant).table('contract_line_service_configuration').insert({
    tenant,
    config_id: sharedConfigId,
    contract_line_id: sharedLineId,
    service_id: product.serviceId,
    configuration_type: 'Fixed',
    quantity: baselineQuantity,
    custom_rate: pricePolicy === 'override' ? unitRateCents : null,
  });

  await tenantDb(conn, tenant).table('contract_line_service_fixed_config').insert({
    tenant,
    config_id: sharedConfigId,
    base_rate: pricePolicy === 'override' ? 0 : null,
    pricing_basis: 'unit',
    rate_provenance: pricePolicy === 'override' ? 'custom' : 'inherited',
    base_rate_basis: pricePolicy === 'override' ? 'per_unit' : null,
  });

  const clientContractAId = randomUUID();
  const clientContractBId = randomUUID();
  await tenantDb(conn, tenant).table('client_contracts').insert([
    {
      tenant,
      client_contract_id: clientContractAId,
      client_id: clientA.clientId,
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
      client_id: clientB.clientId,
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
    accountScope: `dist-${suffix}`,
    providerNamespace: 'dist-ns',
    readerKind: 'procurement',
    streamKey: 'subscriptions',
    feedMode: 'snapshot',
  });
  const consSource = await insertMarketplaceSource(conn, tenant, {
    connectionId: consConn.connection_id,
    accountScope: `dir-${suffix}`,
    providerNamespace: 'entra-ns',
    readerKind: 'consumption',
    streamKey: 'assignments',
    feedMode: 'snapshot',
  });

  const poolIdentity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: consConn.connection_id,
    accountScope: `dir-${suffix}`,
    providerNamespace: 'entra-ns',
    entityFamily: 'pool',
    externalId: `pool-${suffix}`,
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

  const offer = await upsertSupplierOffer(conn, tenant, {
    vendorId,
    serviceId: product.serviceId,
    offerKey: `offer-${suffix}`,
    offerName: `Offer ${suffix}`,
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    costAuthorityPolicy: 'provider_api',
  });

  const subIdentity = await upsertMarketplaceExternalIdentity(conn, tenant, {
    connectionId: procConn.connection_id,
    accountScope: `dist-${suffix}`,
    providerNamespace: 'dist-ns',
    entityFamily: 'subscription_term',
    externalId: `sub-${suffix}`,
  });

  const subMapping = await upsertSubscriptionMapping(conn, tenant, {
    connectionId: procConn.connection_id,
    externalIdentityId: subIdentity.identity_id,
    serviceId: product.serviceId,
    supplierOfferId: offer.supplier_offer_id,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    resolvedBy: 'ops-test',
  });

  await linkSubscriptionToPool(conn, tenant, {
    poolSubjectMappingId: poolMapping.subject_mapping_id,
    subscriptionSubjectMappingId: subMapping.subject_mapping_id,
    effectiveStart: '2026-01-01T00:00:00.000Z',
    linkedBy: 'ops-test',
  });

  await insertMarketplaceObservationDeduplicated(conn, tenant, {
    connectionId: procConn.connection_id,
    sourceId: procSource.source_id,
    identityId: subIdentity.identity_id,
    entityFamily: 'subscription_term',
    measure: 'purchased_seats',
    unit: 'seat',
    quantityValue: '40.000000',
    effectiveAt: '2026-01-01T00:00:00.000Z',
    observedAt: '2026-01-01T00:05:00.000Z',
    effectiveDateBasis: 'source_effective',
    sourceEvidenceRef: `proc-ev-${suffix}`,
    contentFingerprint: `fp-proc-${suffix}`,
    valueStatus: 'present',
    completeness: 'complete',
  });

  const bindingA = await createContractItemBinding(conn, tenant, {
    clientContractId: clientContractAId,
    contractLineId: sharedLineId,
    serviceId: product.serviceId,
    configId: sharedConfigId,
    subjectMappingId: poolMapping.subject_mapping_id,
    quantityAuthority: 'assigned',
    measure: 'assigned_seats',
    unitOfMeasure: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
    boundBy: 'ops-test',
  });

  const bindingB = await createContractItemBinding(conn, tenant, {
    clientContractId: clientContractBId,
    contractLineId: sharedLineId,
    serviceId: product.serviceId,
    configId: sharedConfigId,
    subjectMappingId: poolMapping.subject_mapping_id,
    quantityAuthority: 'assigned',
    measure: 'assigned_seats',
    unitOfMeasure: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
    boundBy: 'ops-test',
  });

  return {
    product,
    clientAId: clientA.clientId,
    clientBId: clientB.clientId,
    clientACycleIds: clientA.cycleIds,
    clientBCycleIds: clientB.cycleIds,
    sharedContractId,
    sharedLineId,
    sharedConfigId,
    clientContractAId,
    clientContractBId,
    poolMapping,
    subMapping,
    offer,
    procConn,
    consConn,
    procSource,
    consSource,
    poolIdentity,
    subIdentity,
    bindingA,
    bindingB,
  };
}

/** Client A's February period on the shared line, optionally linked to an invoice. */
async function seedFebruaryPeriod(
  conn: Knex,
  tenant: string,
  fx: { clientAId: string; sharedLineId: string },
  lifecycleState: string,
  invoiceId: string | null = null,
): Promise<string> {
  const recordId = randomUUID();
  await tenantDb(conn, tenant).table('recurring_service_periods').insert({
    tenant,
    record_id: recordId,
    schedule_key: `client:${fx.clientAId}:${fx.sharedLineId}`,
    period_key: '2026-02-01/2026-03-01',
    revision: 1,
    obligation_id: fx.sharedLineId,
    charge_family: 'product',
    cadence_owner: 'client',
    due_position: 'advance',
    service_period_start: '2026-02-01',
    service_period_end: '2026-03-01',
    invoice_window_start: '2026-02-01',
    invoice_window_end: '2026-03-01',
    lifecycle_state: lifecycleState,
    invoice_id: invoiceId,
    invoice_charge_id: invoiceId ? randomUUID() : null,
    invoice_charge_detail_id: invoiceId ? randomUUID() : null,
    invoice_linked_at: invoiceId ? conn.fn.now() : null,
    provenance_kind: 'generated',
    source_rule_version: 'client_cadence:v1',
  });
  return recordId;
}

/** What deleting a draft invoice writes to its periods. */
async function releasePeriod(conn: Knex, tenant: string, recordId: string): Promise<void> {
  await tenantDb(conn, tenant).table('recurring_service_periods').where({ record_id: recordId }).update({
    lifecycle_state: 'locked',
    invoice_id: null,
    invoice_charge_id: null,
    invoice_charge_detail_id: null,
    invoice_linked_at: null,
  });
}

function makePartitionResolver(
  assignments: Record<string, { status: 'unique'; clientId: string } | { status: 'conflicting'; candidateClientIds: string[] }>,
): MarketplaceIdentityPartitionResolver {
  return {
    resolverKey: 'synthetic-s10-resolver',
    resolvePartition(req) {
      return req.subjects.map((subject) => {
        const entry = assignments[subject.allocationSubjectKey];
        if (!entry) {
          return {
            allocationSubjectKey: subject.allocationSubjectKey,
            status: 'unallocated' as const,
            clientId: null,
            reasonCode: 'no_rule_match',
          };
        }
        if (entry.status === 'conflicting') {
          return {
            allocationSubjectKey: subject.allocationSubjectKey,
            status: 'conflicting' as const,
            clientId: null,
            candidateClientIds: entry.candidateClientIds,
            isHeld: true as const,
            reasonCode: 'duplicate_client_claim',
          };
        }
        return {
          allocationSubjectKey: subject.allocationSubjectKey,
          status: 'unique' as const,
          clientId: entry.clientId,
          confidence: { score: '0.9900', level: 'high' as const },
        };
      });
    },
  };
}

/**
 * Create a real editable draft invoice representing a client's recurring charge
 * for `[periodStart, periodEnd)` and reconcile pending `contract_change`
 * true-ups onto it via the production reconciliation + recalculation path.
 */
async function createDraftAndReconcile(
  conn: Knex,
  tenant: string,
  params: {
    clientId: string;
    clientContractId: string;
    serviceId: string;
    configId: string;
    periodStart: string;
    periodEnd: string;
    periodEndInclusive: string;
    baseQuantity: number;
    unitRateCents: number;
  },
): Promise<string> {
  const invoiceId = randomUUID();
  const baseChargeId = randomUUID();
  const baseAmount = params.baseQuantity * params.unitRateCents;

  await conn.transaction(async (trx) => {
    await tenantDb(trx, tenant).table('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      invoice_number: `INV-S10-${invoiceId.slice(0, 8)}`,
      invoice_date: `${params.periodEnd}T00:00:00.000Z`,
      due_date: `${params.periodEnd}T00:00:00.000Z`,
      billing_period_start: `${params.periodStart}T00:00:00.000Z`,
      billing_period_end: `${params.periodEnd}T00:00:00.000Z`,
      subtotal: baseAmount,
      tax: 0,
      total_amount: baseAmount,
      status: 'draft',
      client_id: params.clientId,
      client_contract_id: params.clientContractId,
      currency_code: 'USD',
      is_manual: false,
    });

    await tenantDb(trx, tenant).table('invoice_charges').insert({
      tenant,
      item_id: baseChargeId,
      invoice_id: invoiceId,
      service_id: params.serviceId,
      client_contract_id: params.clientContractId,
      description: 'Base recurring subscription',
      quantity: params.baseQuantity,
      unit_price: params.unitRateCents,
      net_amount: baseAmount,
      total_price: baseAmount,
      tax_amount: 0,
      tax_rate: 0,
      is_manual: false,
      is_discount: false,
      is_taxable: false,
    });

    await tenantDb(trx, tenant).table('invoice_charge_details').insert({
      tenant,
      item_detail_id: randomUUID(),
      item_id: baseChargeId,
      service_id: params.serviceId,
      config_id: params.configId,
      quantity: params.baseQuantity,
      rate: params.unitRateCents,
      service_period_start: params.periodStart,
      service_period_end: params.periodEndInclusive,
      billing_timing: 'advance',
    });

    await reconcileContractChangeAdjustmentsForInvoice({
      trx,
      tenant,
      invoiceId,
    });
    const engine = BillingEngine.forTransaction(trx, tenant);
    await engine.recalculateInvoice(invoiceId, trx, tenant);
  });

  return invoiceId;
}

describeDb('T010: Mid-period seat changes, shared-template isolation, idempotent apply, concurrency & boundary-only', () => {
  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    const adminDb = await createAdminKnex('postgres');
    try {
      await ensureTestAppRole(adminDb);
      await adminDb.raw(`CREATE DATABASE "${databaseName}"`);
    } finally {
      await adminDb.destroy();
    }

    db = await createAdminKnex(databaseName);
    await db.migrate.latest();

    // Verify clean up -> down -> up roundtrip before tests populate multi-segment rows
    // (immune to Vitest random test-order shuffling).
    const hasPgConstraint = async (tableName: string, constraintName: string): Promise<boolean> => {
      const res = await db.raw(
        `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?) AS present`,
        [tableName, constraintName],
      );
      return Boolean(res.rows?.[0]?.present);
    };

    const initialHasEeTable = await db.schema.hasTable(S10_TABLE);
    const initialHasAssignmentRevisionsTable = await db.schema.hasTable(
      'contract_assignment_unit_pricing_revisions',
    );
    const initialHasAdjustmentSegmentsTable = await db.schema.hasTable(
      'contract_recurring_unit_adjustment_segments',
    );
    const initialHasHistoryClientContractId = await db.schema.hasColumn(
      'contract_line_unit_pricing_revision_history',
      'client_contract_id',
    );
    const baselineRevisionUniquePreserved = await hasPgConstraint(
      'contract_line_unit_pricing_revisions',
      'contract_line_unit_pricing_revisions_effective_unique',
    );
    const baselineAdjustmentUniquePreserved = await hasPgConstraint(
      'contract_recurring_unit_adjustments',
      'contract_recurring_unit_adjustments_revision_unique',
    );

    await db.migrate.down({ name: EE_MIGRATION_FILENAME });
    const afterEeDownHasTable = await db.schema.hasTable(S10_TABLE);

    await db.migrate.down({ name: CE_MIGRATION_FILENAME });
    const afterCeDownHasAssignmentRevisionsTable = await db.schema.hasTable(
      'contract_assignment_unit_pricing_revisions',
    );
    const afterCeDownHasAdjustmentSegmentsTable = await db.schema.hasTable(
      'contract_recurring_unit_adjustment_segments',
    );

    await db.migrate.latest();
    const afterReUpHasEeTable = await db.schema.hasTable(S10_TABLE);
    const afterReUpHasAssignmentRevisionsTable = await db.schema.hasTable(
      'contract_assignment_unit_pricing_revisions',
    );
    const afterReUpHasAdjustmentSegmentsTable = await db.schema.hasTable(
      'contract_recurring_unit_adjustment_segments',
    );

    migrationRoundtrip = {
      initialHasEeTable,
      initialHasAssignmentRevisionsTable,
      initialHasAdjustmentSegmentsTable,
      initialHasHistoryClientContractId,
      baselineRevisionUniquePreserved,
      baselineAdjustmentUniquePreserved,
      afterEeDownHasTable,
      afterCeDownHasAssignmentRevisionsTable,
      afterCeDownHasAdjustmentSegmentsTable,
      afterReUpHasEeTable,
      afterReUpHasAssignmentRevisionsTable,
      afterReUpHasAdjustmentSegmentsTable,
    };
  }, 180_000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    if (mergedMigrationsDir) {
      const adminDb = await createAdminKnex('postgres');
      try {
        await adminDb.raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [databaseName],
        );
        await adminDb.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await adminDb.destroy();
      }
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('migrates cleanly up -> down -> up and enforces tenant isolation FKs on marketplace_quantity_applications', async () => {
    expect(migrationRoundtrip).toEqual({
      initialHasEeTable: true,
      initialHasAssignmentRevisionsTable: true,
      initialHasAdjustmentSegmentsTable: true,
      initialHasHistoryClientContractId: true,
      baselineRevisionUniquePreserved: true,
      baselineAdjustmentUniquePreserved: true,
      afterEeDownHasTable: false,
      afterCeDownHasAssignmentRevisionsTable: false,
      afterCeDownHasAdjustmentSegmentsTable: false,
      afterReUpHasEeTable: true,
      afterReUpHasAssignmentRevisionsTable: true,
      afterReUpHasAdjustmentSegmentsTable: true,
    });

    // Cross-tenant FK rejection on marketplace_quantity_applications.
    const tenant1 = await createTenant(db, `S10 Tenant 1 ${randomUUID().slice(0, 6)}`);
    const tenant2 = await createTenant(db, `S10 Tenant 2 ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant1, {
      suffix: 'fk1',
      enableProration: true,
    });

    await expect(
      marketplaceQuantityApplicationTables(db, tenant2).applications().insert({
        tenant: tenant2,
        application_fingerprint: `cross-tenant-fp-${randomUUID()}`,
        binding_id: fx.bindingA.binding_id, // belongs to tenant1!
        client_contract_id: fx.clientContractAId,
        contract_line_id: fx.sharedLineId,
        service_id: fx.product.serviceId,
        config_id: fx.sharedConfigId,
        quantity_authority: 'assigned',
        proration_mode: 'prorated_mid_period',
        period_start: '2026-01-01',
        period_end: '2026-02-01',
        effective_period_start: '2026-02-01',
        baseline_quantity: 10,
        standing_quantity: 12,
        preserved_price_policy: 'override',
        preserved_unit_rate_cents: 10000,
        status: 'applied',
      }),
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));
  }, 120_000);

  it('settles two mid-period transfers on distinct dates across two clients sharing a template without template mutation or sibling bleed', async () => {
    const tenant = await createTenant(db, `S10 Shared Template ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'shared1',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'override',
    });

    // Initial allocation on 2026-01-01: 10 seats to Client A (u01..u10), 10 seats to Client B (u11..u20).
    const allSubjects = Array.from({ length: 20 }, (_, i) => ({
      allocationSubjectKey: `user-${String(i + 1).padStart(2, '0')}@shared.test`,
      quantity: '1.000000',
      unit: 'seat',
    }));
    const initialMap: Record<string, { status: 'unique'; clientId: string }> = {};
    for (let i = 0; i < 20; i += 1) {
      initialMap[allSubjects[i].allocationSubjectKey] = {
        status: 'unique',
        clientId: i < 10 ? fx.clientAId : fx.clientBId,
      };
    }

    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:05:00.000Z',
      subjects: allSubjects,
      resolver: makePartitionResolver(initialMap),
    });

    // Transfer 1 on 2026-01-10: move 2 seats (user-11, user-12) from Client B -> Client A (A: 10->12, B: 10->8).
    const transfer1Map = { ...initialMap };
    transfer1Map['user-11@shared.test'] = { status: 'unique', clientId: fx.clientAId };
    transfer1Map['user-12@shared.test'] = { status: 'unique', clientId: fx.clientAId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-10T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-10T00:05:00.000Z',
      subjects: allSubjects.slice(10, 12),
      resolver: makePartitionResolver(transfer1Map),
    });

    // Transfer 2 on 2026-01-20: move 3 seats (user-13, user-14, user-15) from Client B -> Client A (A: 12->15, B: 8->5).
    const transfer2Map = { ...transfer1Map };
    transfer2Map['user-13@shared.test'] = { status: 'unique', clientId: fx.clientAId };
    transfer2Map['user-14@shared.test'] = { status: 'unique', clientId: fx.clientAId };
    transfer2Map['user-15@shared.test'] = { status: 'unique', clientId: fx.clientAId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-20T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-20T00:05:00.000Z',
      subjects: allSubjects.slice(12, 15),
      resolver: makePartitionResolver(transfer2Map),
    });

    // Preview matches apply.
    const previewA = await previewMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(previewA.plan.decision).toBe('apply');
    expect(previewA.plan.nonZeroAdjustments).toHaveLength(2);
    expect(previewA.plan.standingQuantity).toBe(15);

    // Apply for Client A and Client B.
    const applyA = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      actorUserId: 'ops-sync',
    });
    const applyB = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingB.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      actorUserId: 'ops-sync',
    });

    expect(applyA.status).toBe('applied');
    expect(applyA.mutated).toBe(true);
    expect(applyA.standingQuantity).toBe(15);
    expect(applyA.nonZeroAdjustments).toHaveLength(2);
    expect(applyA.adjustmentIds).toHaveLength(2);

    expect(applyB.status).toBe('applied');
    expect(applyB.mutated).toBe(true);
    expect(applyB.standingQuantity).toBe(5);
    expect(applyB.nonZeroAdjustments).toHaveLength(2);
    expect(applyB.adjustmentIds).toHaveLength(2);

    // 1. Shared template configuration & contract_line_services are NEVER mutated!
    const templateCfg = await tenantDb(db, tenant)
      .table('contract_line_service_configuration')
      .where({ config_id: fx.sharedConfigId })
      .first();
    const templateSvc = await tenantDb(db, tenant)
      .table('contract_line_services')
      .where({ contract_line_id: fx.sharedLineId, service_id: fx.product.serviceId })
      .first();
    expect(Number(templateCfg.quantity)).toBe(10);
    expect(Number(templateSvc.quantity)).toBe(10);

    // 2. Exact math for both segments on both clients.
    const seg1Charge = prorateRecurringCoverageByDays(2 * 10000, 10, 31); // 6452
    const seg2Charge = prorateRecurringCoverageByDays(5 * 10000, 12, 31); // 19355
    expect(applyA.totalAdjustmentCents).toBe(seg1Charge + seg2Charge);
    expect(applyB.totalAdjustmentCents).toBe(-(seg1Charge + seg2Charge));

    const revisionsA = await tenantDb(db, tenant)
      .table('contract_assignment_unit_pricing_revisions')
      .where({ contract_line_id: fx.sharedLineId, client_contract_id: fx.clientContractAId });
    const revisionsB = await tenantDb(db, tenant)
      .table('contract_assignment_unit_pricing_revisions')
      .where({ contract_line_id: fx.sharedLineId, client_contract_id: fx.clientContractBId });
    expect(revisionsA).toHaveLength(1);
    expect(Number(revisionsA[0].quantity)).toBe(15);
    expect(revisionsB).toHaveLength(1);
    expect(Number(revisionsB[0].quantity)).toBe(5);

    // 3. BillingEngine preview for January 2026 includes base + BOTH distinct true-ups per client.
    const janPreviewA = await runBillingPreview(
      db,
      tenant,
      fx.clientAId,
      '2026-01-01',
      '2026-02-01',
      fx.clientACycleIds['2026-01-01'],
    );
    const janPreviewB = await runBillingPreview(
      db,
      tenant,
      fx.clientBId,
      '2026-01-01',
      '2026-02-01',
      fx.clientBCycleIds['2026-01-01'],
    );

    const janTrueUpsA = janPreviewA.charges.filter((c) => Boolean(c.contractChangeAdjustment));
    const janTrueUpsB = janPreviewB.charges.filter((c) => Boolean(c.contractChangeAdjustment));
    expect(janTrueUpsA).toHaveLength(2);
    expect(janTrueUpsA.map((c) => c.total).sort((a, b) => a - b)).toEqual([seg1Charge, seg2Charge]);
    expect(janTrueUpsA.some((c) => c.serviceName?.includes('2026-01-10 through 2026-01-20') && c.serviceName?.includes('10/31 days'))).toBe(true);
    expect(janTrueUpsA.some((c) => c.serviceName?.includes('2026-01-20 through 2026-02-01') && c.serviceName?.includes('12/31 days'))).toBe(true);

    expect(janTrueUpsB).toHaveLength(2);
    expect(janTrueUpsB.map((c) => c.total).sort((a, b) => a - b)).toEqual([-seg2Charge, -seg1Charge]);
    expect(janTrueUpsB.some((c) => c.serviceName?.includes('2026-01-10 through 2026-01-20') && c.serviceName?.includes('10/31 days'))).toBe(true);
    expect(janTrueUpsB.some((c) => c.serviceName?.includes('2026-01-20 through 2026-02-01') && c.serviceName?.includes('12/31 days'))).toBe(true);

    // 4. Materialize January drafts and reconcile both adjustments onto invoice_charges without collision.
    const draftAId = await createDraftAndReconcile(db, tenant, {
      clientId: fx.clientAId,
      clientContractId: fx.clientContractAId,
      serviceId: fx.product.serviceId,
      configId: fx.sharedConfigId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
    });
    const draftBId = await createDraftAndReconcile(db, tenant, {
      clientId: fx.clientBId,
      clientContractId: fx.clientContractBId,
      serviceId: fx.product.serviceId,
      configId: fx.sharedConfigId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
    });

    const draftChargesA = await tenantDb(db, tenant)
      .table('invoice_charges')
      .where({ invoice_id: draftAId, adjustment_source_kind: 'contract_change' })
      .orderBy('net_amount', 'asc');
    const draftChargesB = await tenantDb(db, tenant)
      .table('invoice_charges')
      .where({ invoice_id: draftBId, adjustment_source_kind: 'contract_change' })
      .orderBy('net_amount', 'asc');
    expect(draftChargesA).toHaveLength(2);
    expect(draftChargesA.map((r: any) => Number(r.net_amount))).toEqual([seg1Charge, seg2Charge]);
    expect(draftChargesB).toHaveLength(2);
    expect(draftChargesB.map((r: any) => Number(r.net_amount))).toEqual([-seg2Charge, -seg1Charge]);

    // Verify enrichContractChangeDescriptions projects accurate multi-segment bounds.
    const enrichedA = await enrichContractChangeDescriptions(db, tenant, draftAId, {
      invoice_charges: draftChargesA.map((c: any) => ({
        item_id: c.item_id,
        description: 'Mid-period quantity change: generic',
      })),
    } as any);
    expect(enrichedA.invoice_charges!.map((c: any) => c.description)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('2026-01-10 through 2026-01-20 (end date exclusive)'),
        expect.stringContaining('2026-01-20 through 2026-02-01 (end date exclusive)'),
      ]),
    );

    const draftInvA = await tenantDb(db, tenant).table('invoices').where({ invoice_id: draftAId }).first();
    const draftInvB = await tenantDb(db, tenant).table('invoices').where({ invoice_id: draftBId }).first();
    expect(Number(draftInvA.subtotal)).toBe(100000 + seg1Charge + seg2Charge);
    expect(Number(draftInvB.subtotal)).toBe(100000 - seg1Charge - seg2Charge);

    // 5. Idempotent replay produces ZERO new revisions, adjustments, or ledger entries and leaves draft unchanged.
    const replayA = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      actorUserId: 'ops-sync',
    });
    expect(replayA.status).toBe('already_applied');
    expect(replayA.alreadyApplied).toBe(true);
    expect(replayA.reusedExisting).toBe(true);
    expect(replayA.mutated).toBe(false);
    expect(await listMarketplaceQuantityApplications(db, tenant, { bindingId: fx.bindingA.binding_id })).toHaveLength(1);

    // Re-running recalculateInvoice on Draft A produces zero duplicate charges.
    await db.transaction(async (trx) => {
      const recalcEngine = BillingEngine.forTransaction(trx, tenant);
      await recalcEngine.recalculateInvoice(draftAId, trx, tenant);
    });
    const draftChargesAAfterRecalc = await tenantDb(db, tenant)
      .table('invoice_charges')
      .where({ invoice_id: draftAId, adjustment_source_kind: 'contract_change' });
    expect(draftChargesAAfterRecalc).toHaveLength(2);

    // 6. Next canonical period (February 2026) bills exact updated standing quantities (15 for A, 5 for B)
    //    with zero duplicate January true-ups and zero sibling bleed!
    const febBillingA = await runBillingPreview(
      db,
      tenant,
      fx.clientAId,
      '2026-02-01',
      '2026-03-01',
      fx.clientACycleIds['2026-02-01'],
    );
    const febBillingB = await runBillingPreview(
      db,
      tenant,
      fx.clientBId,
      '2026-02-01',
      '2026-03-01',
      fx.clientBCycleIds['2026-02-01'],
    );

    expect(febBillingA.charges.filter((c) => Boolean(c.contractChangeAdjustment))).toHaveLength(0);
    expect(febBillingB.charges.filter((c) => Boolean(c.contractChangeAdjustment))).toHaveLength(0);

    const febTotalA = febBillingA.charges.reduce((sum, c) => sum + Number(c.total), 0);
    const febTotalB = febBillingB.charges.reduce((sum, c) => sum + Number(c.total), 0);
    expect(febTotalA).toBe(15 * 10000);
    expect(febTotalB).toBe(5 * 10000);

    // S8 reconciliation for Feb 2026 reads each assignment's own contracted quantity without cross-bleed.
    const febReconA = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-02-01T00:00:00.000Z',
      periodEnd: '2026-03-01T00:00:00.000Z',
    });
    const febReconB = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: fx.bindingB.binding_id,
      periodStart: '2026-02-01T00:00:00.000Z',
      periodEnd: '2026-03-01T00:00:00.000Z',
    });
    expect(febReconA.contractedQuantity).toBe('15.000000');
    expect(febReconB.contractedQuantity).toBe('5.000000');
  }, 120_000);

  it('converges deterministically under concurrent races and CAS conflict retries, including live draft recalculation on later transfer', async () => {
    const tenant = await createTenant(db, `S10 Concurrency ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'race1',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
    });

    const subjects = Array.from({ length: 14 }, (_, i) => ({
      allocationSubjectKey: `race-u${i + 1}@race.test`,
      quantity: '1.000000',
      unit: 'seat',
    }));
    const initMap: Record<string, { status: 'unique'; clientId: string }> = {};
    for (let i = 0; i < 14; i += 1) {
      initMap[subjects[i].allocationSubjectKey] = {
        status: 'unique',
        clientId: i < 10 ? fx.clientAId : fx.clientBId,
      };
    }
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:05:00.000Z',
      subjects,
      resolver: makePartitionResolver(initMap),
    });

    // Transfer 1 on Jan 12: +2 seats to Client A (10 -> 12).
    const t1Map = { ...initMap };
    t1Map['race-u11@race.test'] = { status: 'unique', clientId: fx.clientAId };
    t1Map['race-u12@race.test'] = { status: 'unique', clientId: fx.clientAId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-12T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-12T00:05:00.000Z',
      subjects: subjects.slice(10, 12),
      resolver: makePartitionResolver(t1Map),
    });

    // Race two concurrent apply calls simultaneously against Postgres.
    const [r1, r2] = await Promise.all([
      applyMarketplaceContractItemQuantity(db, tenant, {
        bindingId: fx.bindingA.binding_id,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        actorUserId: 'worker-1',
        maxRetries: 2,
      }),
      applyMarketplaceContractItemQuantity(db, tenant, {
        bindingId: fx.bindingA.binding_id,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        actorUserId: 'worker-2',
        maxRetries: 2,
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual(['already_applied', 'applied']);

    const revsAfterRace = await tenantDb(db, tenant)
      .table('contract_assignment_unit_pricing_revisions')
      .where({ contract_line_id: fx.sharedLineId, client_contract_id: fx.clientContractAId });
    expect(revsAfterRace).toHaveLength(1);
    expect(Number(revsAfterRace[0].version)).toBe(1);
    expect(Number(revsAfterRace[0].quantity)).toBe(12);

    // Settle Transfer 1 onto an editable January draft invoice.
    const draftAId = await createDraftAndReconcile(db, tenant, {
      clientId: fx.clientAId,
      clientContractId: fx.clientContractAId,
      serviceId: fx.product.serviceId,
      configId: fx.sharedConfigId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
    });

    // Transfer 2 arrives on Jan 22: +2 more seats to Client A (12 -> 14).
    const t2Map = { ...t1Map };
    t2Map['race-u13@race.test'] = { status: 'unique', clientId: fx.clientAId };
    t2Map['race-u14@race.test'] = { status: 'unique', clientId: fx.clientAId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-22T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-22T00:05:00.000Z',
      subjects: subjects.slice(12, 14),
      resolver: makePartitionResolver(t2Map),
    });

    // Stale CAS expectedRevisionVersion (null when version 1 already exists) returns conflict without mutating.
    const conflictRes = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      expectedRevisionVersion: null,
      maxRetries: 0,
    });
    expect(conflictRes.status).toBe('conflict');
    expect(conflictRes.retryable).toBe(true);
    expect(conflictRes.mutated).toBe(false);
    expect(conflictRes.currentRevisionVersion).toBe(1);

    // Retrying with maxRetries: 2 after the CAS conflict converges cleanly AND recalculates the editable draft!
    const retried = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      expectedRevisionVersion: null, // stale initially -> retries against observed v1
      maxRetries: 2,
      recalculateSettledDrafts: true,
    });
    expect(retried.status).toBe('applied');
    expect(retried.attempts).toBe(2);
    expect(retried.currentRevisionVersion).toBe(2);
    expect(retried.standingQuantity).toBe(14);
    expect(retried.nonZeroAdjustments).toHaveLength(2);

    const expectedSeg1 = prorateRecurringCoverageByDays(2 * 10000, 10, 31); // Jan 12..Jan 22
    const expectedSeg2 = prorateRecurringCoverageByDays(4 * 10000, 10, 31); // Jan 22..Feb 1
    expect(retried.totalAdjustmentCents).toBe(expectedSeg1 + expectedSeg2);

    // Draft invoice now has both updated segment charges (old Jan 12..Feb 1 charge removed, two exact segments materialized).
    const draftCharges = await tenantDb(db, tenant)
      .table('invoice_charges')
      .where({ invoice_id: draftAId, adjustment_source_kind: 'contract_change' })
      .orderBy('net_amount', 'asc');
    expect(draftCharges).toHaveLength(2);
    expect(draftCharges.map((c: any) => Number(c.net_amount))).toEqual([expectedSeg1, expectedSeg2]);
    const draftInvoice = await tenantDb(db, tenant).table('invoices').where({ invoice_id: draftAId }).first();
    expect(Number(draftInvoice.subtotal)).toBe(100000 + expectedSeg1 + expectedSeg2);

    // The draft is deleted, then Transfer 3 on Jan 25 returns two seats: the
    // segments settled on the missing invoice are released, not recalculated.
    await tenantDb(db, tenant).table('invoice_charges').where({ invoice_id: draftAId }).del();
    await tenantDb(db, tenant).table('invoices').where({ invoice_id: draftAId }).del();
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-25T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-25T00:05:00.000Z',
      subjects: subjects.slice(12, 14),
      resolver: makePartitionResolver(initMap),
    });
    const afterDelete = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      maxRetries: 2,
      recalculateSettledDrafts: true,
    });
    expect(afterDelete.status).toBe('applied');
    expect(afterDelete.settledInvoiceIds).toEqual([]);
    expect(afterDelete.standingQuantity).toBe(12);
    const segmentsAfterDelete = await tenantDb(db, tenant)
      .table('contract_recurring_unit_adjustment_segments')
      .where({ client_contract_id: fx.clientContractAId });
    expect(segmentsAfterDelete.filter((row: any) => row.status === 'pending')).toHaveLength(3);
    expect(segmentsAfterDelete.filter((row: any) => row.status === 'settled')).toHaveLength(0);
  }, 120_000);

  it('applies boundary-only contracts with zero mid-period adjustments and schedules standing quantity at the next canonical boundary', async () => {
    const tenant = await createTenant(db, `S10 Boundary Only ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'bnd1',
      enableProration: false, // Boundary-only!
      baselineQuantity: 10,
      unitRateCents: 10000,
    });

    const subjects = Array.from({ length: 14 }, (_, i) => ({
      allocationSubjectKey: `bnd-u${i + 1}@bnd.test`,
      quantity: '1.000000',
      unit: 'seat',
    }));
    const initMap: Record<string, { status: 'unique'; clientId: string }> = {};
    for (let i = 0; i < 14; i += 1) {
      initMap[subjects[i].allocationSubjectKey] = {
        status: 'unique',
        clientId: i < 10 ? fx.clientAId : fx.clientBId,
      };
    }
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:05:00.000Z',
      subjects,
      resolver: makePartitionResolver(initMap),
    });

    // Mid-period transfers on Jan 10 and Jan 20 -> Client A ends at 14 seats.
    const tMap = { ...initMap };
    tMap['bnd-u11@bnd.test'] = { status: 'unique', clientId: fx.clientAId };
    tMap['bnd-u12@bnd.test'] = { status: 'unique', clientId: fx.clientAId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-10T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-10T00:05:00.000Z',
      subjects: subjects.slice(10, 12),
      resolver: makePartitionResolver(tMap),
    });
    tMap['bnd-u13@bnd.test'] = { status: 'unique', clientId: fx.clientAId };
    tMap['bnd-u14@bnd.test'] = { status: 'unique', clientId: fx.clientAId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-20T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-20T00:05:00.000Z',
      subjects: subjects.slice(12, 14),
      resolver: makePartitionResolver(tMap),
    });

    const applied = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });

    expect(applied.status).toBe('applied');
    expect(applied.prorationMode).toBe('boundary_only');
    expect(applied.standingQuantity).toBe(14);
    expect(applied.canonicalBoundary).toBe('2026-02-01');
    expect(applied.nonZeroAdjustments).toHaveLength(0);
    expect(applied.adjustmentIds).toHaveLength(0);
    expect(applied.totalAdjustmentCents).toBe(0);

    const adjRows = await tenantDb(db, tenant)
      .table('contract_recurring_unit_adjustment_segments')
      .where({ contract_line_id: fx.sharedLineId, client_contract_id: fx.clientContractAId });
    expect(adjRows).toHaveLength(0);
    const legacyAdjRows = await tenantDb(db, tenant)
      .table('contract_recurring_unit_adjustments')
      .where({ contract_line_id: fx.sharedLineId, client_contract_id: fx.clientContractAId });
    expect(legacyAdjRows).toHaveLength(0);

    // January bills baseline 10 with zero true-ups; February bills new standing quantity 14.
    const janRes = await runBillingPreview(
      db,
      tenant,
      fx.clientAId,
      '2026-01-01',
      '2026-02-01',
      fx.clientACycleIds['2026-01-01'],
    );
    expect(janRes.charges.filter((c) => Boolean(c.contractChangeAdjustment))).toHaveLength(0);
    expect(janRes.charges.reduce((s, c) => s + Number(c.total), 0)).toBe(10 * 10000);

    const febRes = await runBillingPreview(
      db,
      tenant,
      fx.clientAId,
      '2026-02-01',
      '2026-03-01',
      fx.clientACycleIds['2026-02-01'],
    );
    expect(febRes.charges.reduce((s, c) => s + Number(c.total), 0)).toBe(14 * 10000);
  }, 120_000);

  it('enforces hold & authority guards (held, cost_only, contracted) and preserves boundary repricing policy across quantity writes', async () => {
    const tenant = await createTenant(db, `S10 Guards & Policy ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'grd1',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'override',
    });

    // 1. Held binding (conflicting identity claim referencing Client A) -> zero writes.
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:05:00.000Z',
      subjects: [
        { allocationSubjectKey: 'ambig-user@grd.test', quantity: '1.000000', unit: 'seat' },
      ],
      resolver: makePartitionResolver({
        'ambig-user@grd.test': {
          status: 'conflicting',
          candidateClientIds: [fx.clientAId, fx.clientBId],
        },
      }),
    });

    const heldResult = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(heldResult.status).toBe('held');
    expect(heldResult.mutated).toBe(false);
    expect(heldResult.holdDecision?.quantityMutationHeld).toBe(true);
    expect(
      await tenantDb(db, tenant)
        .table('contract_assignment_unit_pricing_revisions')
        .where({ contract_line_id: fx.sharedLineId }),
    ).toHaveLength(0);

    // 2. cost_only & contracted bindings never mutate quantities.
    const costOnlyBinding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractAId,
      contractLineId: fx.sharedLineId,
      serviceId: fx.product.serviceId,
      configId: fx.sharedConfigId,
      supplierOfferId: fx.offer.supplier_offer_id,
      quantityAuthority: 'cost_only',
      measure: 'cost_attribution',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const contractedBinding = await createContractItemBinding(db, tenant, {
      clientContractId: fx.clientContractBId,
      contractLineId: fx.sharedLineId,
      serviceId: fx.product.serviceId,
      configId: fx.sharedConfigId,
      quantityAuthority: 'contracted',
      measure: 'committed_seats',
      unitOfMeasure: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    const costOnlyRes = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: costOnlyBinding.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    const contractedRes = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: contractedBinding.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(costOnlyRes.status).toBe('noop_authority');
    expect(costOnlyRes.mutated).toBe(false);
    expect(contractedRes.status).toBe('noop_authority');
    expect(contractedRes.mutated).toBe(false);

    // 3. Batch client apply isolates held binding without blocking unrelated bindings.
    const clientSummary = await applyMarketplaceClientQuantitiesForPeriod(db, tenant, {
      clientId: fx.clientAId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(clientSummary.bindingCount).toBe(2);
    expect(clientSummary.heldCount).toBe(1);
    expect(clientSummary.noopCount).toBe(1);

    // 4. Price-policy preservation: pre-schedule a boundary repricing ($100 -> $105) at Feb 1,
    //    then apply a mid-period quantity increase in January on a clean binding.
    //    Verify Jan true-up uses Jan rate ($100) while Feb 1 revision keeps $105!
    const fxPrice = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'prc1',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'override',
    });

    await db.transaction((trx) =>
      scheduleRecurringUnitRevisionInTransaction({
        trx,
        tenant,
        userId: 'pricing-sync',
        contractLineId: fxPrice.sharedLineId,
        serviceId: fxPrice.product.serviceId,
        configId: fxPrice.sharedConfigId,
        clientContractId: fxPrice.clientContractAId,
        kind: 'product',
        quantity: 10,
        pricePolicy: 'override',
        unitRateCents: 10500, // Repriced from $100 -> $105 starting Feb 1
        effectivePeriodStart: '2026-02-01',
        allowMidPeriod: false,
        expectedVersion: null,
      }),
    );

    const priceSubjects = Array.from({ length: 12 }, (_, i) => ({
      allocationSubjectKey: `prc-u${i + 1}@prc.test`,
      quantity: '1.000000',
      unit: 'seat',
    }));
    const pInit: Record<string, { status: 'unique'; clientId: string }> = {};
    for (let i = 0; i < 12; i += 1) {
      pInit[priceSubjects[i].allocationSubjectKey] = {
        status: 'unique',
        clientId: i < 10 ? fxPrice.clientAId : fxPrice.clientBId,
      };
    }
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fxPrice.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:05:00.000Z',
      subjects: priceSubjects,
      resolver: makePartitionResolver(pInit),
    });

    // Mid-period transfer on Jan 15: +2 seats to Client A (10 -> 12).
    const pTransfer = { ...pInit };
    pTransfer['prc-u11@prc.test'] = { status: 'unique', clientId: fxPrice.clientAId };
    pTransfer['prc-u12@prc.test'] = { status: 'unique', clientId: fxPrice.clientAId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fxPrice.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-15T00:05:00.000Z',
      subjects: priceSubjects.slice(10, 12),
      resolver: makePartitionResolver(pTransfer),
    });

    const priceApplied = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fxPrice.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(priceApplied.status).toBe('applied');
    expect(priceApplied.standingQuantity).toBe(12);
    expect(priceApplied.preservedPricePolicy).toBe('override');
    expect(priceApplied.preservedUnitRateCents).toBe(10500);
    // January mid-period adjustment prorates at January's $100 rate (10000), NOT February's $105!
    expect(priceApplied.nonZeroAdjustments).toHaveLength(1);
    expect(priceApplied.nonZeroAdjustments[0].unitRateCents).toBe(10000);
    expect(priceApplied.totalAdjustmentCents).toBe(
      prorateRecurringCoverageByDays(2 * 10000, 17, 31),
    );
    // February standing revision keeps $105 rate with 12 seats.
    expect(Number(priceApplied.revision?.unit_rate_cents)).toBe(10500);
    expect(Number(priceApplied.revision?.quantity)).toBe(12);

    const febBilling = await runBillingPreview(
      db,
      tenant,
      fxPrice.clientAId,
      '2026-02-01',
      '2026-03-01',
      fxPrice.clientACycleIds['2026-02-01'],
    );
    const febRecurring = febBilling.charges.filter((c) => !c.contractChangeAdjustment);
    const febCarriedTrueUp = febBilling.charges.filter((c) => Boolean(c.contractChangeAdjustment));
    expect(febRecurring.reduce((s, c) => s + Number(c.total), 0)).toBe(12 * 10500);
    expect(febCarriedTrueUp).toHaveLength(1);
    expect(Number(febCarriedTrueUp[0].total)).toBe(prorateRecurringCoverageByDays(2 * 10000, 17, 31));

    // 5. Catalog-policy item preserves price_policy = 'catalog' and unit_rate_cents = null.
    const fxCatalog = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'cat1',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'catalog',
    });
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fxCatalog.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:05:00.000Z',
      subjects: [
        { allocationSubjectKey: 'cat-u1@cat.test', quantity: '12.000000', unit: 'seat' },
      ],
      resolver: makePartitionResolver({
        'cat-u1@cat.test': { status: 'unique', clientId: fxCatalog.clientAId },
      }),
    });
    const catApplied = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fxCatalog.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(catApplied.status).toBe('applied');
    expect(catApplied.preservedPricePolicy).toBe('catalog');
    expect(catApplied.preservedUnitRateCents).toBeNull();
    expect(catApplied.revision?.price_policy).toBe('catalog');
    expect(catApplied.revision?.unit_rate_cents).toBeNull();
  }, 120_000);

  it('orders effective_period_start DESC ahead of client_contract_id across BillingEngine, S8 reconciliation, and seat pricing', async () => {
    const tenant = await createTenant(db, `S10 Rev Precedence ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'prec1',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'override',
    });

    // Add March 2026 billing cycles for both clients.
    const marCycleAId = randomUUID();
    const marCycleBId = randomUUID();
    await seedBillingCycle(db, tenant, {
      billing_cycle_id: marCycleAId,
      tenant,
      client_id: fx.clientAId,
      billing_cycle: 'monthly',
      effective_date: '2026-03-01T00:00:00Z',
      period_start_date: '2026-03-01T00:00:00Z',
      period_end_date: '2026-04-01T00:00:00Z',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await seedBillingCycle(db, tenant, {
      billing_cycle_id: marCycleBId,
      tenant,
      client_id: fx.clientBId,
      billing_cycle: 'monthly',
      effective_date: '2026-03-01T00:00:00Z',
      period_start_date: '2026-03-01T00:00:00Z',
      period_end_date: '2026-04-01T00:00:00Z',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    // Seed:
    //  1) Line-wide revision at 2026-02-01 (11 seats @ $100)
    //  2) Assignment-scoped revision for Client A at 2026-02-01 (15 seats @ $100)
    //  3) Newer line-wide revision at 2026-03-01 (18 seats @ $110 — e.g. later repricing / manual boundary edit)
    await db.transaction(async (trx) => {
      const lineFeb = await scheduleRecurringUnitRevisionInTransaction({
        trx,
        tenant,
        userId: 'ops-manual',
        contractLineId: fx.sharedLineId,
        serviceId: fx.product.serviceId,
        configId: fx.sharedConfigId,
        clientContractId: null,
        kind: 'product',
        quantity: 11,
        pricePolicy: 'override',
        unitRateCents: 10000,
        effectivePeriodStart: '2026-02-01',
        allowMidPeriod: false,
        expectedVersion: null,
      });
      expect(lineFeb.ok).toBe(true);

      const assignAFeb = await scheduleRecurringUnitRevisionInTransaction({
        trx,
        tenant,
        userId: 'ops-s10',
        contractLineId: fx.sharedLineId,
        serviceId: fx.product.serviceId,
        configId: fx.sharedConfigId,
        clientContractId: fx.clientContractAId,
        kind: 'product',
        quantity: 15,
        pricePolicy: 'override',
        unitRateCents: 10000,
        effectivePeriodStart: '2026-02-01',
        allowMidPeriod: false,
        expectedVersion: null,
      });
      expect(assignAFeb.ok).toBe(true);

      const lineMar = await scheduleRecurringUnitRevisionInTransaction({
        trx,
        tenant,
        userId: 'ops-s7-reprice',
        contractLineId: fx.sharedLineId,
        serviceId: fx.product.serviceId,
        configId: fx.sharedConfigId,
        clientContractId: null,
        kind: 'product',
        quantity: 18,
        pricePolicy: 'override',
        unitRateCents: 11000,
        effectivePeriodStart: '2026-03-01',
        allowMidPeriod: false,
        expectedVersion: null,
      });
      expect(lineMar.ok).toBe(true);
    });

    // (a) Same boundary date (2026-02-01): assignment-scoped revision (15) wins for Client A;
    //     sibling Client B sees line-wide (11) and is completely isolated from Client A.
    const febBillingA = await runBillingPreview(
      db,
      tenant,
      fx.clientAId,
      '2026-02-01',
      '2026-03-01',
      fx.clientACycleIds['2026-02-01'],
    );
    const febBillingB = await runBillingPreview(
      db,
      tenant,
      fx.clientBId,
      '2026-02-01',
      '2026-03-01',
      fx.clientBCycleIds['2026-02-01'],
    );
    expect(febBillingA.charges.reduce((s, c) => s + Number(c.total), 0)).toBe(15 * 10000);
    expect(febBillingB.charges.reduce((s, c) => s + Number(c.total), 0)).toBe(11 * 10000);

    const febReconA = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-02-01T00:00:00.000Z',
      periodEnd: '2026-03-01T00:00:00.000Z',
    });
    const febReconB = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: fx.bindingB.binding_id,
      periodStart: '2026-02-01T00:00:00.000Z',
      periodEnd: '2026-03-01T00:00:00.000Z',
    });
    expect(febReconA.contractedQuantity).toBe('15.000000');
    expect(febReconB.contractedQuantity).toBe('11.000000');

    const febSeatA = await db.transaction((trx) =>
      resolveEffectiveSeatPricing({
        trx,
        tenant,
        contractLineId: fx.sharedLineId,
        serviceId: fx.product.serviceId,
        configId: fx.sharedConfigId,
        boundary: '2026-02-01',
        clientContractId: fx.clientContractAId,
      }),
    );
    expect(febSeatA).toEqual({ quantity: 15, unitRateCents: 10000 });

    // (b) Later boundary date (2026-03-01): newer line-wide revision (18 @ $110) wins over older
    //     assignment-scoped revision (2026-02-01) across BillingEngine, S8 reconciliation, and seat pricing.
    const marBillingA = await runBillingPreview(
      db,
      tenant,
      fx.clientAId,
      '2026-03-01',
      '2026-04-01',
      marCycleAId,
    );
    const marBillingB = await runBillingPreview(
      db,
      tenant,
      fx.clientBId,
      '2026-03-01',
      '2026-04-01',
      marCycleBId,
    );
    expect(marBillingA.charges.reduce((s, c) => s + Number(c.total), 0)).toBe(18 * 11000);
    expect(marBillingB.charges.reduce((s, c) => s + Number(c.total), 0)).toBe(18 * 11000);

    const marReconA = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-03-01T00:00:00.000Z',
      periodEnd: '2026-04-01T00:00:00.000Z',
    });
    const marReconB = await reconcileContractItemBindingForPeriod(db, tenant, {
      bindingId: fx.bindingB.binding_id,
      periodStart: '2026-03-01T00:00:00.000Z',
      periodEnd: '2026-04-01T00:00:00.000Z',
    });
    expect(marReconA.contractedQuantity).toBe('18.000000');
    expect(marReconB.contractedQuantity).toBe('18.000000');

    const marSeatA = await db.transaction((trx) =>
      resolveEffectiveSeatPricing({
        trx,
        tenant,
        contractLineId: fx.sharedLineId,
        serviceId: fx.product.serviceId,
        configId: fx.sharedConfigId,
        boundary: '2026-03-01',
        clientContractId: fx.clientContractAId,
      }),
    );
    expect(marSeatA).toEqual({ quantity: 18, unitRateCents: 11000 });
  }, 120_000);

  it('keeps preview and apply consistent (held with missing_price_evidence, zero writes) when catalog price is missing', async () => {
    const tenant = await createTenant(db, `S10 Missing Catalog Rate ${randomUUID().slice(0, 6)}`);
    const fxProrate = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'nocatp',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'catalog',
    });
    const fxBoundary = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'nocatb',
      enableProration: false,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'catalog',
    });

    // Remove all catalog prices covering Jan/Feb 2026 so resolvedUnitRateCents === null.
    await tenantDb(db, tenant)
      .table('service_prices')
      .whereIn('service_id', [fxProrate.product.serviceId, fxBoundary.product.serviceId])
      .delete();
    await tenantDb(db, tenant)
      .table('service_catalog')
      .whereIn('service_id', [fxProrate.product.serviceId, fxBoundary.product.serviceId])
      .update({ default_rate: null });

    for (const fx of [fxProrate, fxBoundary]) {
      await applyIdentityPartitionResolver(db, tenant, {
        poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
        effectiveAt: '2026-01-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-01T00:05:00.000Z',
        subjects: [
          { allocationSubjectKey: `u-${fx.product.serviceId}@nocat.test`, quantity: '12.000000', unit: 'seat' },
        ],
        resolver: makePartitionResolver({
          [`u-${fx.product.serviceId}@nocat.test`]: { status: 'unique', clientId: fx.clientAId },
        }),
      });

      const preview = await previewMarketplaceContractItemQuantity(db, tenant, {
        bindingId: fx.bindingA.binding_id,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
      });
      expect(preview.plan.decision).toBe('held');
      expect(preview.plan.holdReasons.map((r) => r.code)).toContain('missing_price_evidence');
      expect(preview.plan.nonZeroAdjustments).toEqual([]);

      const applied = await applyMarketplaceContractItemQuantity(db, tenant, {
        bindingId: fx.bindingA.binding_id,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
      });
      expect(applied.status).toBe('held');
      expect(applied.mutated).toBe(false);
      expect(applied.holdReasons.map((r) => r.code)).toContain('missing_price_evidence');
      expect(
        await tenantDb(db, tenant)
          .table('contract_assignment_unit_pricing_revisions')
          .where({ contract_line_id: fx.sharedLineId }),
      ).toHaveLength(0);
    }
  }, 120_000);

  it('refuses a quantity at a billed boundary and applies it once the draft is deleted', async () => {
    const tenant = await createTenant(db, `S10 Released Boundary ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, { suffix: 'rel1', enableProration: false });
    // A single active assignment, so the lifecycle rule applies without client scoping.
    await tenantDb(db, tenant)
      .table('client_contracts')
      .where({ client_contract_id: fx.clientContractBId })
      .update({ is_active: false });
    const recordId = await seedFebruaryPeriod(db, tenant, fx, 'billed');

    const subjects = Array.from({ length: 12 }, (_, i) => ({
      allocationSubjectKey: `rel-u${i + 1}@rel.test`,
      quantity: '1.000000',
      unit: 'seat',
    }));
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-01T00:05:00.000Z',
      subjects,
      resolver: makePartitionResolver(
        Object.fromEntries(subjects.map((s) => [s.allocationSubjectKey, { status: 'unique', clientId: fx.clientAId }])),
      ),
    });
    const applyJanuary = () => applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingA.binding_id,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });

    const refused = await applyJanuary();
    expect(refused.status).toBe('ineligible');
    expect(refused.reason).toContain('already-billed');

    await releasePeriod(db, tenant, recordId);
    const applied = await applyJanuary();
    expect(applied.status).toBe('applied');
    expect(applied.canonicalBoundary).toBe('2026-02-01');
    expect(applied.standingQuantity).toBe(12);
  }, 120_000);

  it('keeps a shared template line blocked only for the client whose period is billed, until it is released', async () => {
    const tenant = await createTenant(db, `S10 Shared Released ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, { suffix: 'rel2', enableProration: false });
    const invoiceId = randomUUID();
    await tenantDb(db, tenant).table('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      invoice_number: `INV-REL-${invoiceId.slice(0, 6)}`,
      invoice_date: '2026-02-01T00:00:00Z',
      due_date: '2026-02-15T00:00:00Z',
      subtotal: 0,
      tax: 0,
      total_amount: 0,
      status: 'draft',
      client_id: fx.clientAId,
      client_contract_id: fx.clientContractAId,
      currency_code: 'USD',
      is_manual: false,
    });
    const recordId = await seedFebruaryPeriod(db, tenant, fx, 'billed', invoiceId);
    const validate = (clientContractId?: string) => db.transaction((trx) =>
      validateProspectivePricingBoundary(trx, tenant, fx.sharedLineId, '2026-02-01', clientContractId),
    );

    expect(await validate(fx.clientContractAId)).toContain('already-billed');
    expect(await validate(fx.clientContractBId)).toBeNull();
    expect(await validate()).toContain('already-billed');

    await releasePeriod(db, tenant, recordId);
    expect(await validate(fx.clientContractAId)).toBeNull();
    expect(await validate(fx.clientContractBId)).toBeNull();
    expect(await validate()).toBeNull();
  }, 120_000);

  it('resolves independent mid-period and boundary schedules on a shared template when sibling clients have different billing cycles and materialized recurring_service_periods exist', async () => {
    const tenant = await createTenant(db, `S10 Multi Cycle Template ${randomUUID().slice(0, 6)}`);
    const fx = await seedSharedTemplatePoolScenario(db, tenant, {
      suffix: 'mcyc1',
      enableProration: true,
      baselineQuantity: 10,
      unitRateCents: 10000,
      pricePolicy: 'override',
    });

    // Replace Client B's billing cycles with a 15th-to-15th monthly cadence (2026-01-15..2026-02-15, 2026-02-15..2026-03-15),
    // while Client A stays on 1st-to-1st WITH materialized recurring_service_periods on the shared obligation_id!
    await tenantDb(db, tenant)
      .table('client_billing_cycles')
      .where({ client_id: fx.clientBId })
      .delete();
    await seedBillingCycle(db, tenant, {
      billing_cycle_id: randomUUID(),
      tenant,
      client_id: fx.clientBId,
      billing_cycle: 'monthly',
      effective_date: '2026-01-15T00:00:00Z',
      period_start_date: '2026-01-15T00:00:00Z',
      period_end_date: '2026-02-15T00:00:00Z',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await seedBillingCycle(db, tenant, {
      billing_cycle_id: randomUUID(),
      tenant,
      client_id: fx.clientBId,
      billing_cycle: 'monthly',
      effective_date: '2026-02-15T00:00:00Z',
      period_start_date: '2026-02-15T00:00:00Z',
      period_end_date: '2026-03-15T00:00:00Z',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    // Materialize Client A's 1st-to-1st recurring_service_periods rows on the shared contract_line_id.
    // Note: Client B's boundary 2026-02-15 falls strictly inside Client A's 2026-02-01..2026-03-01 row!
    await tenantDb(db, tenant).table('recurring_service_periods').insert([
      {
        tenant,
        schedule_key: `client:${fx.clientAId}:${fx.sharedLineId}`,
        period_key: '2026-01-01/2026-02-01',
        revision: 1,
        obligation_id: fx.sharedLineId,
        charge_family: 'product',
        cadence_owner: 'client',
        due_position: 'advance',
        service_period_start: '2026-01-01',
        service_period_end: '2026-02-01',
        invoice_window_start: '2026-01-01',
        invoice_window_end: '2026-02-01',
        lifecycle_state: 'generated',
        provenance_kind: 'generated',
        source_rule_version: 'client_cadence:v1',
      },
      {
        tenant,
        schedule_key: `client:${fx.clientAId}:${fx.sharedLineId}`,
        period_key: '2026-02-01/2026-03-01',
        revision: 1,
        obligation_id: fx.sharedLineId,
        charge_family: 'product',
        cadence_owner: 'client',
        due_position: 'advance',
        service_period_start: '2026-02-01',
        service_period_end: '2026-03-01',
        invoice_window_start: '2026-02-01',
        invoice_window_end: '2026-03-01',
        lifecycle_state: 'generated',
        provenance_kind: 'generated',
        source_rule_version: 'client_cadence:v1',
      },
    ]);

    // Seed pool allocations for Client B: 10 seats on Jan 15, then +3 seats on Jan 25 (21/31 days until Feb 15).
    const subjects = Array.from({ length: 13 }, (_, i) => ({
      allocationSubjectKey: `mcyc-u${i + 1}@mcyc.test`,
      quantity: '1.000000',
      unit: 'seat',
    }));
    const jan15Map: Record<string, { status: 'unique'; clientId: string }> = {};
    for (let i = 0; i < 13; i += 1) {
      jan15Map[subjects[i].allocationSubjectKey] = {
        status: 'unique',
        clientId: i < 10 ? fx.clientBId : fx.clientAId,
      };
    }
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-15T00:05:00.000Z',
      subjects,
      resolver: makePartitionResolver(jan15Map),
    });

    const jan25Map = { ...jan15Map };
    jan25Map['mcyc-u11@mcyc.test'] = { status: 'unique', clientId: fx.clientBId };
    jan25Map['mcyc-u12@mcyc.test'] = { status: 'unique', clientId: fx.clientBId };
    jan25Map['mcyc-u13@mcyc.test'] = { status: 'unique', clientId: fx.clientBId };
    await applyIdentityPartitionResolver(db, tenant, {
      poolSubjectMappingId: fx.poolMapping.subject_mapping_id,
      effectiveAt: '2026-01-25T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-25T00:05:00.000Z',
      subjects: subjects.slice(10, 13),
      resolver: makePartitionResolver(jan25Map),
    });

    // Boundary validation accepts Client B's canonical 2026-02-15 boundary despite Client A's
    // 2026-02-01..2026-03-01 materialized row, and rejects Client A's 2026-02-01 boundary for Client B.
    const validB = await db.transaction((trx) =>
      validateProspectivePricingBoundary(trx, tenant, fx.sharedLineId, '2026-02-15', fx.clientContractBId),
    );
    const invalidB = await db.transaction((trx) =>
      validateProspectivePricingBoundary(trx, tenant, fx.sharedLineId, '2026-02-01', fx.clientContractBId),
    );
    expect(validB).toBeNull();
    expect(invalidB).toContain('canonical service-period boundary');

    // Apply mid-period quantity change for Client B over its 2026-01-15..2026-02-15 cycle.
    const appliedB = await applyMarketplaceContractItemQuantity(db, tenant, {
      bindingId: fx.bindingB.binding_id,
      periodStart: '2026-01-15',
      periodEnd: '2026-02-15',
      actorUserId: 'ops-mcyc',
    });
    expect(appliedB.status).toBe('applied');
    expect(appliedB.canonicalBoundary).toBe('2026-02-15');
    expect(appliedB.standingQuantity).toBe(13);
    expect(appliedB.nonZeroAdjustments).toHaveLength(1);
    expect(appliedB.nonZeroAdjustments[0].coveredDays).toBe(21);
    expect(appliedB.nonZeroAdjustments[0].fullPeriodDays).toBe(31);
    expect(appliedB.totalAdjustmentCents).toBe(prorateRecurringCoverageByDays(3 * 10000, 21, 31));

    // Finalizing an invoice on Client A does NOT block Client B's boundary,
    // while finalizing an invoice on Client B DOES block Client B's boundary.
    const invAId = randomUUID();
    const chgAId = randomUUID();
    await tenantDb(db, tenant).table('invoices').insert({
      tenant,
      invoice_id: invAId,
      invoice_number: `INV-A-${invAId.slice(0, 6)}`,
      invoice_date: '2026-02-01T00:00:00Z',
      due_date: '2026-02-15T00:00:00Z',
      billing_period_start: '2026-01-01T00:00:00Z',
      billing_period_end: '2026-02-01T00:00:00Z',
      subtotal: 100000,
      tax: 0,
      total_amount: 100000,
      status: 'finalized',
      finalized_at: db.fn.now(),
      client_id: fx.clientAId,
      client_contract_id: fx.clientContractAId,
      currency_code: 'USD',
      is_manual: false,
    });
    await tenantDb(db, tenant).table('invoice_charges').insert({
      tenant,
      item_id: chgAId,
      invoice_id: invAId,
      service_id: fx.product.serviceId,
      client_contract_id: fx.clientContractAId,
      description: 'Client A Feb finalized',
      quantity: 10,
      unit_price: 10000,
      net_amount: 100000,
      total_price: 100000,
      tax_amount: 0,
      tax_rate: 0,
      is_manual: false,
      is_discount: false,
      is_taxable: false,
    });
    await tenantDb(db, tenant).table('invoice_charge_details').insert({
      tenant,
      item_detail_id: randomUUID(),
      item_id: chgAId,
      service_id: fx.product.serviceId,
      config_id: fx.sharedConfigId,
      quantity: 10,
      rate: 10000,
      service_period_start: '2026-02-01',
      service_period_end: '2026-02-28',
      billing_timing: 'advance',
    });

    // Client B's 2026-02-15 boundary is STILL unblocked despite Client A's finalized Feb invoice!
    expect(
      await db.transaction((trx) =>
        validateProspectivePricingBoundary(trx, tenant, fx.sharedLineId, '2026-02-15', fx.clientContractBId),
      ),
    ).toBeNull();

    // Now finalize an invoice for Client B covering 2026-02-15..2026-03-14 -> Client B's 2026-02-15 boundary IS blocked!
    const invBId = randomUUID();
    const chgBId = randomUUID();
    await tenantDb(db, tenant).table('invoices').insert({
      tenant,
      invoice_id: invBId,
      invoice_number: `INV-B-${invBId.slice(0, 6)}`,
      invoice_date: '2026-02-15T00:00:00Z',
      due_date: '2026-03-01T00:00:00Z',
      billing_period_start: '2026-02-15T00:00:00Z',
      billing_period_end: '2026-03-15T00:00:00Z',
      subtotal: 130000,
      tax: 0,
      total_amount: 130000,
      status: 'finalized',
      finalized_at: db.fn.now(),
      client_id: fx.clientBId,
      client_contract_id: fx.clientContractBId,
      currency_code: 'USD',
      is_manual: false,
    });
    await tenantDb(db, tenant).table('invoice_charges').insert({
      tenant,
      item_id: chgBId,
      invoice_id: invBId,
      service_id: fx.product.serviceId,
      client_contract_id: fx.clientContractBId,
      description: 'Client B Feb 15 finalized',
      quantity: 13,
      unit_price: 10000,
      net_amount: 130000,
      total_price: 130000,
      tax_amount: 0,
      tax_rate: 0,
      is_manual: false,
      is_discount: false,
      is_taxable: false,
    });
    await tenantDb(db, tenant).table('invoice_charge_details').insert({
      tenant,
      item_detail_id: randomUUID(),
      item_id: chgBId,
      service_id: fx.product.serviceId,
      config_id: fx.sharedConfigId,
      quantity: 13,
      rate: 10000,
      service_period_start: '2026-02-15',
      service_period_end: '2026-03-14',
      billing_timing: 'advance',
    });

    const blockedB = await db.transaction((trx) =>
      validateProspectivePricingBoundary(trx, tenant, fx.sharedLineId, '2026-02-15', fx.clientContractBId),
    );
    expect(blockedB).toContain('already-billed');
  }, 120_000);
});
