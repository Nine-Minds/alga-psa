import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Forward `@enterprise/lib/integrations/marketplace` to the real EE implementation
// so finalizeInvoiceWithKnex and BillingEngine exercise the live EE guards against PostgreSQL.
vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace')
);

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { BillingEngine } from '@alga-psa/billing/services';
import {
  MarketplaceFinalizationVersionConflictError,
  finalizeInvoiceWithKnex,
} from '../../../../packages/billing/src/actions/invoiceModification';
import {
  computeInvoiceMarketplaceVersionStampBridge,
} from '../../../../packages/billing/src/services/enterpriseMarketplaceBridge';
import { reconcileContractChangeAdjustmentsForInvoice } from '@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  acknowledgeReconciliationIssue,
  applyContractItemPricingPublication,
  applyIdentityPartitionResolver,
  assignContractItemPricingPolicy,
  computeMarketplaceBoundInvoiceVersionStamp,
  createContractItemBinding,
  createPricingPolicy,
  createPricingPolicyVersion,
  evaluateMarketplacePricing,
  getReconciliationIssueWithHistory,
  insertMarketplaceConnection,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  listProtectedPeriodCorrectionIssues,
  recordSupplierOfferCost,
  resolveReconciliationIssue,
  syncReconciliationIssuesForBinding,
  upsertAccountMapping,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  verifyInvoiceMarketplaceFinalization,
  type MarketplaceIdentityPartitionResolver,
  type MarketplaceIssueOpenedTransition,
  type MarketplaceProtectedPeriodCorrectionDetails,
} from '@ee/lib/integrations/marketplace';
import {
  applyMarketplaceClientQuantitiesForPeriod,
  applyMarketplaceContractItemQuantity,
  previewMarketplaceContractItemQuantity,
} from '@ee/lib/integrations/marketplace/quantityApplicationService';
import { wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import {
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
} from '../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T011 — Finalization-time version recheck, protected snapshot immutability
 * (issued, paid, exported), explicit durable correction issues with original-
 * charge references, and concurrent finalization vs late-evidence / stale-
 * preview races against real migrated CE+EE PostgreSQL
 * (plan pl-1c2265e9, slice S11, feature F025).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceInvoiceProtection.integration.test.ts --coverage.enabled=false
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s11_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s11-migrations-')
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

async function createAdminKnex(database: string, maxPool = 10): Promise<Knex> {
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
    pool: { min: 1, max: maxPool },
  });
}

function makePartitionResolver(
  assignments: Record<
    string,
    { status: 'unique'; clientId: string } | { status: 'conflicting'; candidateClientIds: string[] }
  >
): MarketplaceIdentityPartitionResolver {
  return {
    resolverKey: 'synthetic-s11-resolver',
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

interface BoundScenarioFixture {
  tenantId: string;
  clientId: string;
  siblingClientId: string;
  serviceId: string;
  vendorId: string;
  contractId: string;
  contractLineId: string;
  configId: string;
  clientContractId: string;
  bindingId: string;
  offerId: string;
  poolMappingId: string;
  subMappingId: string;
  procConnId: string;
  consConnId: string;
  procSourceId: string;
  consSourceId: string;
  poolIdentityId: string;
  subIdentityId: string;
}

async function seedBoundScenario(
  conn: Knex,
  opts: {
    suffix: string;
    initialSeats?: number;
    unitRateCents?: number;
    enableProration?: boolean;
    withUnboundSecondService?: boolean;
  }
): Promise<BoundScenarioFixture & { unboundServiceId?: string; unboundConfigId?: string }> {
  const initialSeats = opts.initialSeats ?? 10;
  const unitRateCents = opts.unitRateCents ?? 10000;
  const enableProration = opts.enableProration ?? true;

  const tenantId = await createTenant(conn, `S11 Tenant ${opts.suffix}`);
  const clientId = await createClient(conn, tenantId, `Alpha Corp ${opts.suffix}`);
  const siblingClientId = await createClient(conn, tenantId, `Beta Corp ${opts.suffix}`);

  await tenantDb(conn, tenantId)
    .table('clients')
    .where({ client_id: clientId })
    .update({
      billing_cycle: 'monthly',
      is_tax_exempt: true,
      default_currency_code: 'USD',
    });

  const existingDefaultLoc = await tenantDb(conn, tenantId)
    .table('client_locations')
    .where({ client_id: clientId, is_default: true })
    .first('location_id');
  if (!existingDefaultLoc) {
    await tenantDb(conn, tenantId).table('client_locations').insert({
      location_id: randomUUID(),
      tenant: tenantId,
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

  const billingFixture = { db: conn, tenantId, clientId } as any;
  await ensureDefaultBillingSettings(billingFixture);
  await ensureClientPlanBundlesTable(billingFixture);

  for (const [start, end] of [
    ['2026-01-01', '2026-02-01'],
    ['2026-02-01', '2026-03-01'],
  ] as const) {
    await seedBillingCycle(conn, tenantId, {
      billing_cycle_id: randomUUID(),
      tenant: tenantId,
      client_id: clientId,
      billing_cycle: 'monthly',
      effective_date: `${start}T00:00:00Z`,
      period_start_date: `${start}T00:00:00Z`,
      period_end_date: `${end}T00:00:00Z`,
      created_at: conn.fn.now(),
      updated_at: conn.fn.now(),
    });
  }

  const serviceTypeId = randomUUID();
  await tenantDb(conn, tenantId).table('service_types').insert({
    id: serviceTypeId,
    tenant: tenantId,
    name: `SaaS ${opts.suffix}`,
    is_active: true,
    description: 'Recurring SaaS products',
    order_number: 1,
    standard_service_type_id: null,
  });

  const vendorId = randomUUID();
  await tenantDb(conn, tenantId).table('vendors').insert({
    tenant: tenantId,
    vendor_id: vendorId,
    vendor_name: `Distributor ${opts.suffix}`,
    is_active: true,
  });

  const product = await conn.transaction((trx) =>
    createProductCore(trx, tenantId, {
      service_name: `M365 E3 ${opts.suffix}`,
      sku: `M365-S11-${opts.suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: unitRateCents,
      unit_of_measure: 'seat',
    })
  );
  const serviceId = product.serviceId;

  await tenantDb(conn, tenantId).table('service_prices').insert({
    tenant: tenantId,
    price_id: randomUUID(),
    service_id: serviceId,
    currency_code: 'USD',
    rate: unitRateCents,
    effective_date: '2025-12-01',
    display_order: 0,
    is_retired: false,
  });

  const contractId = randomUUID();
  const contractLineId = randomUUID();
  const configId = randomUUID();
  const clientContractId = randomUUID();

  await tenantDb(conn, tenantId).table('contracts').insert({
    tenant: tenantId,
    contract_id: contractId,
    contract_name: `SaaS Contract ${opts.suffix}`,
    billing_frequency: 'monthly',
    currency_code: 'USD',
    owner_client_id: clientId,
    is_active: true,
    status: 'active',
    is_template: false,
  });

  await tenantDb(conn, tenantId).table('contract_lines').insert({
    tenant: tenantId,
    contract_line_id: contractLineId,
    contract_id: contractId,
    contract_line_name: `M365 Line ${opts.suffix}`,
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    billing_timing: 'advance',
    billing_cycle_alignment: 'start',
    cadence_owner: 'client',
    enable_proration: enableProration,
    is_active: true,
  });

  await tenantDb(conn, tenantId).table('contract_line_services').insert({
    tenant: tenantId,
    contract_line_id: contractLineId,
    service_id: serviceId,
    quantity: initialSeats,
    custom_rate: unitRateCents,
  });

  await tenantDb(conn, tenantId).table('contract_line_service_configuration').insert({
    tenant: tenantId,
    config_id: configId,
    contract_line_id: contractLineId,
    service_id: serviceId,
    configuration_type: 'Fixed',
    quantity: initialSeats,
    custom_rate: unitRateCents,
  });

  await tenantDb(conn, tenantId).table('contract_line_service_fixed_config').insert({
    tenant: tenantId,
    config_id: configId,
    base_rate: 0,
    pricing_basis: 'unit',
    rate_provenance: 'custom',
    base_rate_basis: 'per_unit',
  });

  await tenantDb(conn, tenantId).table('client_contracts').insert({
    tenant: tenantId,
    client_contract_id: clientContractId,
    client_id: clientId,
    contract_id: contractId,
    start_date: '2026-01-01',
    is_active: true,
  });

  // Marketplace procurement + consumption connections, sources, identities, pool, funding, offer, cost
  const procConn = await insertMarketplaceConnection(conn, tenantId, {
    providerKey: 'synthetic-distributor',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Dist ${opts.suffix}`,
    credentialSecretRefs: { api_key: `secret-ref-proc-${opts.suffix}` },
  });
  const consConn = await insertMarketplaceConnection(conn, tenantId, {
    providerKey: 'synthetic-directory',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: `Dir ${opts.suffix}`,
    credentialSecretRefs: { api_token: `secret-ref-cons-${opts.suffix}` },
  });

  const procSource = await insertMarketplaceSource(conn, tenantId, {
    connectionId: procConn.connection_id,
    accountScope: 'acct-shared',
    providerNamespace: 'dist-ns',
    readerKind: 'procurement',
    streamKey: 'subscriptions',
    feedMode: 'snapshot',
  });
  const consSource = await insertMarketplaceSource(conn, tenantId, {
    connectionId: consConn.connection_id,
    accountScope: 'dir-shared',
    providerNamespace: 'dir-ns',
    readerKind: 'consumption',
    streamKey: 'assignments',
    feedMode: 'snapshot',
  });

  await upsertAccountMapping(conn, tenantId, {
    connectionId: procConn.connection_id,
    accountScope: 'acct-shared',
    providerNamespace: 'dist-ns',
    scopeKind: 'shared_pool',
    vendorId,
  });
  await upsertAccountMapping(conn, tenantId, {
    connectionId: consConn.connection_id,
    accountScope: 'dir-shared',
    providerNamespace: 'dir-ns',
    scopeKind: 'shared_pool',
  });

  const subIdentity = await upsertMarketplaceExternalIdentity(conn, tenantId, {
    connectionId: procConn.connection_id,
    accountScope: 'acct-shared',
    providerNamespace: 'dist-ns',
    entityFamily: 'subscription_term',
    externalId: `sub-m365-${opts.suffix}`,
    displayName: `Sub M365 ${opts.suffix}`,
  });
  const poolIdentity = await upsertMarketplaceExternalIdentity(conn, tenantId, {
    connectionId: consConn.connection_id,
    accountScope: 'dir-shared',
    providerNamespace: 'dir-ns',
    entityFamily: 'pool',
    externalId: `pool-m365-${opts.suffix}`,
    displayName: `Pool M365 ${opts.suffix}`,
  });

  const offer = await upsertSupplierOffer(conn, tenantId, {
    offerKey: `offer-m365-${opts.suffix}`,
    serviceId,
    vendorId,
    connectionId: procConn.connection_id,
    offerName: `Offer M365 ${opts.suffix}`,
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    costAuthorityPolicy: 'provider_api',
  });

  await recordSupplierOfferCost(conn, tenantId, {
    supplierOfferId: offer.supplier_offer_id,
    sourceKind: 'provider_api',
    finality: 'estimated',
    entryKind: 'unit_cost',
    unitCost: '80.000000',
    currencyCode: 'USD',
    unit: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T00:00:00.000Z',
    sourceEvidenceRef: `cost-ev-${opts.suffix}-1`,
    contentFingerprint: `fp-cost-${opts.suffix}-1`,
  });

  const subMapping = await upsertSubscriptionMapping(conn, tenantId, {
    connectionId: procConn.connection_id,
    externalIdentityId: subIdentity.identity_id,
    serviceId,
    supplierOfferId: offer.supplier_offer_id,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    resolvedBy: 'ops-test',
  });
  const poolMapping = await upsertPoolMapping(conn, tenantId, {
    connectionId: consConn.connection_id,
    externalIdentityId: poolIdentity.identity_id,
    serviceId,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    resolvedBy: 'ops-test',
  });
  await linkSubscriptionToPool(conn, tenantId, {
    poolSubjectMappingId: poolMapping.subject_mapping_id,
    subscriptionSubjectMappingId: subMapping.subject_mapping_id,
    effectiveStart: '2026-01-01T00:00:00.000Z',
    linkedBy: 'ops-test',
  });

  // Seed funded capacity (40 seats) & initial client assignment shares
  await insertMarketplaceObservationDeduplicated(conn, tenantId, {
    connectionId: procConn.connection_id,
    sourceId: procSource.source_id,
    identityId: subIdentity.identity_id,
    entityFamily: 'subscription_term',
    measure: 'purchased_seats',
    quantityValue: '40.000000',
    unit: 'seat',
    effectiveAt: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T00:00:00.000Z',
    sourceEvidenceRef: `proc-ev-${opts.suffix}-1`,
    sourceRevision: 'rev-1',
    contentFingerprint: `fp-proc-${opts.suffix}-1`,
    valueStatus: 'present',
    completeness: 'complete',
  });

  const initialSubjects: Array<{ allocationSubjectKey: string; quantity: string; unit: string; sourceEvidenceRef: string }> = [];
  const assignments: Record<string, { status: 'unique'; clientId: string }> = {};
  for (let i = 1; i <= initialSeats; i += 1) {
    const key = `user-${opts.suffix}-${i}`;
    initialSubjects.push({
      allocationSubjectKey: key,
      quantity: '1.000000',
      unit: 'seat',
      sourceEvidenceRef: `assign-ev-${opts.suffix}-${i}`,
    });
    assignments[key] = { status: 'unique', clientId };
  }

  await applyIdentityPartitionResolver(conn, tenantId, {
    poolSubjectMappingId: poolMapping.subject_mapping_id,
    effectiveAt: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T00:00:00.000Z',
    subjects: initialSubjects,
    resolver: makePartitionResolver(assignments),
  });

  const binding = await createContractItemBinding(conn, tenantId, {
    clientContractId,
    contractLineId,
    serviceId,
    configId,
    subjectMappingId: poolMapping.subject_mapping_id,
    supplierOfferId: offer.supplier_offer_id,
    quantityAuthority: 'assigned',
    measure: 'assigned_seats',
    unitOfMeasure: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
  });

  let unboundServiceId: string | undefined;
  let unboundConfigId: string | undefined;
  if (opts.withUnboundSecondService) {
    const unboundContractLineId = randomUUID();
    await tenantDb(conn, tenantId).table('contract_lines').insert({
      tenant: tenantId,
      contract_line_id: unboundContractLineId,
      contract_id: contractId,
      contract_line_name: `Unbound Line ${opts.suffix}`,
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      billing_timing: 'advance',
      billing_cycle_alignment: 'start',
      cadence_owner: 'client',
      enable_proration: enableProration,
      is_active: true,
    });
    const unboundProduct = await conn.transaction((trx) =>
      createProductCore(trx, tenantId, {
        service_name: `Unbound Support ${opts.suffix}`,
        sku: `UNBOUND-S11-${opts.suffix.toUpperCase()}`,
        custom_service_type_id: serviceTypeId,
        cost_currency: 'USD',
        currency_code: 'USD',
        default_rate: 5000,
      })
    );
    unboundServiceId = unboundProduct.serviceId;
    unboundConfigId = randomUUID();
    await tenantDb(conn, tenantId).table('contract_line_services').insert({
      tenant: tenantId,
      contract_line_id: unboundContractLineId,
      service_id: unboundServiceId,
      quantity: 5,
      custom_rate: 5000,
    });
    await tenantDb(conn, tenantId).table('contract_line_service_configuration').insert({
      tenant: tenantId,
      config_id: unboundConfigId,
      contract_line_id: unboundContractLineId,
      service_id: unboundServiceId,
      configuration_type: 'Fixed',
      quantity: 5,
      custom_rate: 5000,
    });
    await tenantDb(conn, tenantId).table('contract_line_service_fixed_config').insert({
      tenant: tenantId,
      config_id: unboundConfigId,
      base_rate: 0,
      pricing_basis: 'unit',
      rate_provenance: 'custom',
      base_rate_basis: 'per_unit',
    });
  }

  return {
    tenantId,
    clientId,
    siblingClientId,
    serviceId,
    vendorId,
    contractId,
    contractLineId,
    configId,
    clientContractId,
    bindingId: binding.binding_id,
    offerId: offer.supplier_offer_id,
    poolMappingId: poolMapping.subject_mapping_id,
    subMappingId: subMapping.subject_mapping_id,
    procConnId: procConn.connection_id,
    consConnId: consConn.connection_id,
    procSourceId: procSource.source_id,
    consSourceId: consSource.source_id,
    poolIdentityId: poolIdentity.identity_id,
    subIdentityId: subIdentity.identity_id,
    unboundServiceId,
    unboundConfigId,
  };
}

async function createDraftInvoiceForPeriod(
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
    reconcile?: boolean;
  }
): Promise<{ invoiceId: string; baseChargeId: string }> {
  const invoiceId = randomUUID();
  const baseChargeId = randomUUID();
  const baseAmount = params.baseQuantity * params.unitRateCents;

  await conn.transaction(async (trx) => {
    await tenantDb(trx, tenant).table('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      invoice_number: `INV-S11-${invoiceId.slice(0, 8)}`,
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

    if (params.reconcile) {
      await reconcileContractChangeAdjustmentsForInvoice({
        trx,
        tenant,
        invoiceId,
      });
      const engine = BillingEngine.forTransaction(trx, tenant);
      await engine.recalculateInvoice(invoiceId, trx, tenant);
    }
  });

  return { invoiceId, baseChargeId };
}

async function snapshotInvoiceState(conn: Knex, tenant: string, invoiceId: string) {
  const invoice = await tenantDb(conn, tenant)
    .table('invoices')
    .where({ invoice_id: invoiceId })
    .select('invoice_id', 'status', 'finalized_at', 'subtotal', 'tax', 'total_amount')
    .first();
  const charges = await tenantDb(conn, tenant)
    .table('invoice_charges')
    .where({ invoice_id: invoiceId })
    .orderBy('item_id', 'asc')
    .select(
      'item_id',
      'service_id',
      'quantity',
      'unit_price',
      'net_amount',
      'adjustment_source_kind',
      'adjustment_source_id',
      'adjustment_source_revision'
    );
  const settledSegments = await tenantDb(conn, tenant)
    .table('contract_recurring_unit_adjustment_segments')
    .where({ settled_invoice_id: invoiceId })
    .orderBy('adjustment_id', 'asc')
    .select('adjustment_id', 'status', 'amount_cents', 'revision_version', 'settled_charge_id');
  return { invoice, charges, settledSegments };
}

describeDb('T011: Issued invoices stay protected from late evidence and concurrent changes (S11 F025)', () => {
  const prevEdition = process.env.EDITION;

  beforeAll(async () => {
    process.env.EDITION = 'enterprise';
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    const adminDb = await createAdminKnex('postgres', 2);
    try {
      await adminDb.raw(`CREATE DATABASE "${databaseName}"`);
    } finally {
      await adminDb.destroy();
    }

    db = await createAdminKnex(databaseName, 12);
    await db.migrate.latest();
  }, 120_000);

  afterAll(async () => {
    if (prevEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = prevEdition;

    if (db) {
      await db.destroy().catch(() => undefined);
    }
    const adminDb = await createAdminKnex('postgres', 2).catch(() => null);
    if (adminDb) {
      try {
        await adminDb.raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [databaseName]
        );
        await adminDb.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await adminDb.destroy().catch(() => undefined);
      }
    }
    if (mergedMigrationsDir) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  });

  it('1. Finalization rechecks all 4 version dimensions, rejects stale expectations & automatic drift, succeeds when fresh, and leaves unbound invoices untouched', async () => {
    const fx = await seedBoundScenario(db, {
      suffix: 'vcheck',
      initialSeats: 10,
      unitRateCents: 10000,
      withUnboundSecondService: true,
    });

    const { invoiceId: boundInvoiceId } = await createDraftInvoiceForPeriod(db, fx.tenantId, {
      clientId: fx.clientId,
      clientContractId: fx.clientContractId,
      serviceId: fx.serviceId,
      configId: fx.configId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
    });

    // Unbound invoice for another service on the same contract/tenant
    const { invoiceId: unboundInvoiceId } = await createDraftInvoiceForPeriod(db, fx.tenantId, {
      clientId: fx.clientId,
      clientContractId: fx.clientContractId,
      serviceId: fx.unboundServiceId!,
      configId: fx.unboundConfigId!,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 5,
      unitRateCents: 5000,
    });

    // Bridge and direct EE stamp match identically for preview vs finalization
    const bridgeStamp = await computeInvoiceMarketplaceVersionStampBridge(db, fx.tenantId, {
      invoiceId: boundInvoiceId,
    });
    const directStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
      invoiceId: boundInvoiceId,
    });
    expect(bridgeStamp.hasBoundItems).toBe(true);
    expect(bridgeStamp.stamp?.versionToken).toBe(directStamp.stamp?.versionToken);
    expect(bridgeStamp.stamp?.components).toEqual(directStamp.stamp?.components);

    // Unbound invoice reports hasBoundItems: false and finalizes cleanly even with stale expectation
    const unboundStamp = await computeInvoiceMarketplaceVersionStampBridge(db, fx.tenantId, {
      invoiceId: unboundInvoiceId,
    });
    expect(unboundStamp).toEqual({ hasBoundItems: false, stamp: null });
    await finalizeInvoiceWithKnex(unboundInvoiceId, db, fx.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
      marketplaceVersionExpectation: { versionToken: 'sha256:ignored-for-unbound' },
    });
    const unboundAfter = await tenantDb(db, fx.tenantId)
      .table('invoices')
      .where({ invoice_id: unboundInvoiceId })
      .first('status', 'finalized_at');
    expect(unboundAfter.status).toBe('sent');
    expect(unboundAfter.finalized_at).not.toBeNull();

    const initialExpectation = {
      versionToken: directStamp.stamp!.versionToken,
      ...directStamp.stamp!.components,
    };

    // 1a. Source drift: new mid-period seat share arrives after preview
    await applyIdentityPartitionResolver(db, fx.tenantId, {
      poolSubjectMappingId: fx.poolMappingId,
      effectiveAt: '2026-01-15T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-15T00:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: 'user-vcheck-late-11',
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: 'assign-ev-vcheck-11',
        },
      ],
      resolver: makePartitionResolver({
        'user-vcheck-late-11': { status: 'unique', clientId: fx.clientId },
      }),
    });

    await expect(
      finalizeInvoiceWithKnex(boundInvoiceId, db, fx.tenantId, null, {
        internalValidation: true,
        skipAutoApply: true,
        marketplaceVersionExpectation: initialExpectation,
      })
    ).rejects.toMatchObject({
      name: 'MarketplaceFinalizationVersionConflictError',
      code: 'version_drift',
      driftedDimensions: expect.arrayContaining(['source']),
    });

    // Even WITHOUT caller-supplied expectation, automatic source drift blocks finalization!
    await expect(
      finalizeInvoiceWithKnex(boundInvoiceId, db, fx.tenantId, null, {
        internalValidation: true,
        skipAutoApply: true,
      })
    ).rejects.toMatchObject({
      name: 'MarketplaceFinalizationVersionConflictError',
      code: 'source_drift',
      driftedDimensions: expect.arrayContaining(['source']),
    });

    // Draft remains editable after rejection
    const draftStillEditable = await tenantDb(db, fx.tenantId)
      .table('invoices')
      .where({ invoice_id: boundInvoiceId })
      .first('status', 'finalized_at');
    expect(draftStillEditable.status).toBe('draft');
    expect(draftStillEditable.finalized_at).toBeNull();

    // 1b. Apply the mid-period quantity change (without recalculating draft yet) -> pending adjustment causes stale_draft
    const applyWithoutRecalc = await applyMarketplaceContractItemQuantity(db, fx.tenantId, {
      bindingId: fx.bindingId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      recalculateSettledDrafts: false,
    });
    expect(applyWithoutRecalc.status).toBe('applied');
    expect(applyWithoutRecalc.adjustmentIds.length).toBeGreaterThan(0);

    await expect(
      finalizeInvoiceWithKnex(boundInvoiceId, db, fx.tenantId, null, {
        internalValidation: true,
        skipAutoApply: true,
      })
    ).rejects.toMatchObject({
      name: 'MarketplaceFinalizationVersionConflictError',
      code: 'stale_draft',
      driftedDimensions: expect.arrayContaining(['contract_revision']),
    });

    // Reconcile & recalculate draft so it matches live source + contract revisions
    await db.transaction(async (trx) => {
      await reconcileContractChangeAdjustmentsForInvoice({
        trx,
        tenant: fx.tenantId,
        invoiceId: boundInvoiceId,
      });
      await BillingEngine.forTransaction(trx, fx.tenantId).recalculateInvoice(
        boundInvoiceId,
        trx,
        fx.tenantId
      );
    });

    const postReconcileStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
      invoiceId: boundInvoiceId,
    });

    // 1c. Policy drift: create + assign + bump policy version after preview
    const policy = await createPricingPolicy(db, fx.tenantId, {
      policyKey: 's11-markup-policy',
      policyName: 'S11 Markup 20%',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.200000',
        currencyCode: 'USD',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, fx.tenantId, {
      clientContractId: fx.clientContractId,
      contractLineId: fx.contractLineId,
      serviceId: fx.serviceId,
      configId: fx.configId,
      policyId: policy.policy.policy_id,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const preBumpStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
      invoiceId: boundInvoiceId,
    });
    await createPricingPolicyVersion(db, fx.tenantId, {
      policyId: policy.policy.policy_id,
      pricingMode: 'markup',
      rateDecimal: '0.250000',
      currencyCode: 'USD',
      repricingTiming: 'next_service_period_boundary',
      effectiveStart: '2026-02-01T00:00:00.000Z',
    });

    await expect(
      finalizeInvoiceWithKnex(boundInvoiceId, db, fx.tenantId, null, {
        internalValidation: true,
        skipAutoApply: true,
        marketplaceVersionExpectation: {
          versionToken: preBumpStamp.stamp!.versionToken,
          ...preBumpStamp.stamp!.components,
        },
      })
    ).rejects.toMatchObject({
      name: 'MarketplaceFinalizationVersionConflictError',
      code: 'version_drift',
      driftedDimensions: expect.arrayContaining(['policy']),
    });

    // 1d. Draft state drift: touch invoice header/updated_at after capturing expectation
    const preDraftTouchStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
      invoiceId: boundInvoiceId,
    });
    await tenantDb(db, fx.tenantId)
      .table('invoices')
      .where({ invoice_id: boundInvoiceId })
      .update({ updated_at: new Date(Date.now() + 5000).toISOString() });

    await expect(
      finalizeInvoiceWithKnex(boundInvoiceId, db, fx.tenantId, null, {
        internalValidation: true,
        skipAutoApply: true,
        marketplaceVersionExpectation: {
          versionToken: preDraftTouchStamp.stamp!.versionToken,
          ...preDraftTouchStamp.stamp!.components,
        },
      })
    ).rejects.toMatchObject({
      name: 'MarketplaceFinalizationVersionConflictError',
      code: 'version_drift',
      driftedDimensions: expect.arrayContaining(['draft_state']),
    });

    // 1e. Contract revision drift: check pre-apply stamp vs post-reconcile stamp
    expect(postReconcileStamp.stamp!.components.contractRevisionVersion).not.toBe(
      initialExpectation.contractRevisionVersion
    );

    // 1f. Fresh expectation commits finalization cleanly!
    const freshStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
      invoiceId: boundInvoiceId,
    });
    await finalizeInvoiceWithKnex(boundInvoiceId, db, fx.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
      marketplaceVersionExpectation: {
        versionToken: freshStamp.stamp!.versionToken,
        ...freshStamp.stamp!.components,
      },
    });
    const finalizedRow = await tenantDb(db, fx.tenantId)
      .table('invoices')
      .where({ invoice_id: boundInvoiceId })
      .first('status', 'finalized_at');
    expect(finalizedRow.status).toBe('sent');
    expect(finalizedRow.finalized_at).not.toBeNull();
  });

  it('2. Issued, paid, and exported invoices stay immutable against late quantity, late pricing, reconciliation, and recalculation, and open explicit durable correction issues with original-charge references (idempotent + S9/S14 lifecycle)', async () => {
    const protectionModes: Array<'issued' | 'paid' | 'exported'> = [
      'issued',
      'paid',
      'exported',
    ];

    for (const mode of protectionModes) {
      const fx = await seedBoundScenario(db, {
        suffix: `prot-${mode}`,
        initialSeats: 10,
        unitRateCents: 10000,
      });

      // Apply an initial mid-period transfer (+1 seat on Jan 12) and reconcile onto draft
      await applyIdentityPartitionResolver(db, fx.tenantId, {
        poolSubjectMappingId: fx.poolMappingId,
        effectiveAt: '2026-01-12T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-12T00:00:00.000Z',
        subjects: [
          {
            allocationSubjectKey: `user-prot-${mode}-11`,
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: `assign-ev-${mode}-11`,
          },
        ],
        resolver: makePartitionResolver({
          [`user-prot-${mode}-11`]: { status: 'unique', clientId: fx.clientId },
        }),
      });
      const firstApply = await applyMarketplaceContractItemQuantity(db, fx.tenantId, {
        bindingId: fx.bindingId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
      });
      expect(firstApply.status).toBe('applied');

      const { invoiceId } = await createDraftInvoiceForPeriod(db, fx.tenantId, {
        clientId: fx.clientId,
        clientContractId: fx.clientContractId,
        serviceId: fx.serviceId,
        configId: fx.configId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 10,
        unitRateCents: 10000,
        reconcile: true,
      });

      // Transition the invoice into the target protected state
      if (mode === 'issued') {
        await finalizeInvoiceWithKnex(invoiceId, db, fx.tenantId, null, {
          internalValidation: true,
          skipAutoApply: true,
        });
      } else if (mode === 'paid') {
        await finalizeInvoiceWithKnex(invoiceId, db, fx.tenantId, null, {
          internalValidation: true,
          skipAutoApply: true,
        });
        await tenantDb(db, fx.tenantId)
          .table('invoices')
          .where({ invoice_id: invoiceId })
          .update({ status: 'paid' });
      } else if (mode === 'exported') {
        // Even a draft invoice synced/posted to an accounting system is protected ('exported')!
        await tenantDb(db, fx.tenantId)
          .table('tenant_external_entity_mappings')
          .insert({
            id: randomUUID(),
            tenant: fx.tenantId,
            integration_type: 'quickbooks_online',
            alga_entity_type: 'invoice',
            alga_entity_id: invoiceId,
            external_entity_id: `qbo-inv-${mode}`,
            sync_status: 'synced',
          });
      }

      const beforeSnapshot = await snapshotInvoiceState(db, fx.tenantId, invoiceId);
      expect(beforeSnapshot.charges).toHaveLength(2); // base recurring + 1 settled contract_change
      expect(beforeSnapshot.settledSegments).toHaveLength(1);

      // Late seat transfer arrives (+2 more seats on Jan 20) targeting the ALREADY-PROTECTED period!
      await applyIdentityPartitionResolver(db, fx.tenantId, {
        poolSubjectMappingId: fx.poolMappingId,
        effectiveAt: '2026-01-20T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-02-05T10:00:00.000Z',
        subjects: [
          {
            allocationSubjectKey: `user-prot-${mode}-late-12`,
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: `assign-ev-${mode}-late-12`,
          },
          {
            allocationSubjectKey: `user-prot-${mode}-late-13`,
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: `assign-ev-${mode}-late-13`,
          },
        ],
        resolver: makePartitionResolver({
          [`user-prot-${mode}-late-12`]: { status: 'unique', clientId: fx.clientId },
          [`user-prot-${mode}-late-13`]: { status: 'unique', clientId: fx.clientId },
        }),
      });

      const observedTransitions: MarketplaceIssueOpenedTransition[] = [];
      const lateResult = await applyMarketplaceContractItemQuantity(db, fx.tenantId, {
        bindingId: fx.bindingId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        onIssueOpenedTransition: async (_trx, transition) => {
          observedTransitions.push(transition);
        },
      });

      expect(lateResult.status).toBe('protected_period');
      expect(lateResult.mutated).toBe(false);
      expect(lateResult.protectedInvoices).toHaveLength(1);
      expect(lateResult.protectedInvoices![0].protectionReason).toBe(mode);
      expect(lateResult.correctionIssue).not.toBeNull();
      expect(observedTransitions).toHaveLength(1);
      expect(observedTransitions[0].transitionKind).toBe('opened');
      expect(observedTransitions[0].recordReferences.invoiceIds).toContain(invoiceId);

      // Inspect structured original-charge references on the persisted correction issue
      const details = lateResult.correctionIssue!
        .details as unknown as MarketplaceProtectedPeriodCorrectionDetails;
      expect(details.issueCategory).toBe(MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY);
      expect(details.protectedInvoice.invoiceId).toBe(invoiceId);
      expect(details.protectedInvoice.protectionReason).toBe(mode);
      expect(details.originalCharges).toHaveLength(2);
      expect(details.originalCharges.map((c) => c.itemId).sort()).toEqual(
        beforeSnapshot.charges.map((c: { item_id: string }) => c.item_id).sort()
      );
      expect(details.settledAdjustmentIds).toEqual(
        beforeSnapshot.settledSegments.map((s: { adjustment_id: string }) => s.adjustment_id)
      );
      expect(details.remediation.recommendedAction).toBe(
        'issue_credit_note_or_separate_adjustment'
      );
      expect(details.remediation.originalInvoiceId).toBe(invoiceId);
      expect(details.remediation.originalChargeItemIds).toHaveLength(2);
      expect(details.delta.proposedQuantity).toBe(13);

      // Replay the exact same late evidence -> idempotent (zero duplicate issues or opened transitions!)
      const replayResult = await applyMarketplaceContractItemQuantity(db, fx.tenantId, {
        bindingId: fx.bindingId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        onIssueOpenedTransition: async (_trx, transition) => {
          observedTransitions.push(transition);
        },
      });
      expect(replayResult.status).toBe('protected_period');
      expect(replayResult.correctionIssue!.issue_id).toBe(lateResult.correctionIssue!.issue_id);
      expect(Number(replayResult.correctionIssue!.occurrence_count)).toBe(2);
      expect(observedTransitions).toHaveLength(1); // still 1 — no duplicate open emission

      // Ordinary S9 reconciliation sync must NOT auto-resolve the protected-period correction issue
      await syncReconciliationIssuesForBinding(db, fx.tenantId, {
        bindingId: fx.bindingId,
        periodStart: '2026-01-01T00:00:00.000Z',
        periodEnd: '2026-02-01T00:00:00.000Z',
      });
      const afterSyncIssues = await listProtectedPeriodCorrectionIssues(db, fx.tenantId, {
        bindingId: fx.bindingId,
        invoiceId,
      });
      expect(afterSyncIssues).toHaveLength(1);
      expect(afterSyncIssues[0].status).toBe('open');

      // S9 operator lifecycle: acknowledge -> resolve -> late evidence replay reopens preserving first_occurred_at
      await acknowledgeReconciliationIssue(db, fx.tenantId, {
        issueId: afterSyncIssues[0].issue_id,
        actor: 'billing-admin',
        reason: 'Reviewing credit note for protected period',
      });
      await resolveReconciliationIssue(db, fx.tenantId, {
        issueId: afterSyncIssues[0].issue_id,
        actor: 'billing-admin',
        reason: 'Credit note issued',
      });
      const reopenResult = await applyMarketplaceContractItemQuantity(db, fx.tenantId, {
        bindingId: fx.bindingId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        onIssueOpenedTransition: async (_trx, transition) => {
          observedTransitions.push(transition);
        },
      });
      expect(reopenResult.status).toBe('protected_period');
      expect(reopenResult.correctionIssue!.status).toBe('open');
      expect(Number(reopenResult.correctionIssue!.reopen_count)).toBe(1);
      expect(observedTransitions).toHaveLength(2);
      expect(observedTransitions[1].transitionKind).toBe('reopened');

      const withHistory = await getReconciliationIssueWithHistory(
        db,
        fx.tenantId,
        afterSyncIssues[0].issue_id
      );
      expect(withHistory!.history.map((h) => h.event_type)).toEqual([
        'opened',
        'acknowledged',
        'resolved',
        'reopened',
      ]);

      // Late pricing/cost policy publication targeting the protected period -> blocked + late_pricing_change correction issue
      const pricingPolicy = await createPricingPolicy(db, fx.tenantId, {
        policyKey: `s11-late-price-${mode}`,
        policyName: 'Late Price 35% Markup',
        initialVersion: {
          pricingMode: 'markup',
          rateDecimal: '0.350000',
          currencyCode: 'USD',
          repricingTiming: 'next_service_period_boundary',
          effectiveStart: '2026-01-01T00:00:00.000Z',
        },
      });
      await assignContractItemPricingPolicy(db, fx.tenantId, {
        clientContractId: fx.clientContractId,
        contractLineId: fx.contractLineId,
        serviceId: fx.serviceId,
        configId: fx.configId,
        policyId: pricingPolicy.policy.policy_id,
        supplierOfferId: fx.offerId,
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });
      const pricePub = await applyContractItemPricingPublication(db, fx.tenantId, {
        clientContractId: fx.clientContractId,
        contractLineId: fx.contractLineId,
        serviceId: fx.serviceId,
        configId: fx.configId,
        asOf: '2026-01-01T00:00:00.000Z',
        schedule: {
          servicePeriodBoundaries: ['2026-01-01'],
        },
        authorization: {
          mode: 'manual_authorized',
          authorized: true,
          actorUserId: 'billing-admin',
        },
      });
      expect(pricePub.status).toBe('blocked');
      expect(pricePub.issues.some((i) => i.issue_code === 'billed_period_protected')).toBe(true);
      expect(pricePub.correctionIssue).not.toBeNull();
      const priceCorrDetails = pricePub.correctionIssue!
        .details as unknown as MarketplaceProtectedPeriodCorrectionDetails;
      expect(priceCorrDetails.correctionKind).toBe('late_pricing_change');
      expect(priceCorrDetails.protectedInvoice.invoiceId).toBe(invoiceId);
      expect(priceCorrDetails.protectedInvoice.protectionReason).toBe(mode);
      expect(priceCorrDetails.originalCharges.length).toBeGreaterThan(0);
      expect(priceCorrDetails.delta.originalUnitRateMinorUnits).toBe(10000);
      expect(priceCorrDetails.delta.proposedUnitRateMinorUnits).toBe(10800);
      expect(priceCorrDetails.delta.unitRateDeltaMinorUnits).toBe(800);

      // Reconcile & recalculate against the protected invoice must be safe no-ops
      await db.transaction(async (trx) => {
        const recRes = await reconcileContractChangeAdjustmentsForInvoice({
          trx,
          tenant: fx.tenantId,
          invoiceId,
        });
        expect(recRes.changed).toBe(false);
        await BillingEngine.forTransaction(trx, fx.tenantId).recalculateInvoice(
          invoiceId,
          trx,
          fx.tenantId
        );
      });

      // Protected invoice, its charges, and its settled adjustments are 100% untouched!
      const afterSnapshot = await snapshotInvoiceState(db, fx.tenantId, invoiceId);
      expect(afterSnapshot).toEqual(beforeSnapshot);
    }
  });

  it('3. Concurrent finalization vs late evidence and stale preview races: zero deadlocks, zero duplicate settlements, and deterministic protected-vs-conflict outcomes', async () => {
    // 3A. True concurrent Promise.all race: finalizeInvoiceWithKnex vs applyMarketplaceContractItemQuantity
    // Run across 4 fresh scenarios to exercise natural interleavings cleanly without deadlocks.
    const outcomes = { finalizeWon: 0, lateEvidenceWon: 0 };

    for (let round = 1; round <= 4; round += 1) {
      const fx = await seedBoundScenario(db, {
        suffix: `race-${round}`,
        initialSeats: 10,
        unitRateCents: 10000,
      });

      const { invoiceId } = await createDraftInvoiceForPeriod(db, fx.tenantId, {
        clientId: fx.clientId,
        clientContractId: fx.clientContractId,
        serviceId: fx.serviceId,
        configId: fx.configId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 10,
        unitRateCents: 10000,
      });

      // Capture fresh preview version stamp BEFORE late evidence arrives
      const previewStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
        invoiceId,
      });
      const expectedVersion = {
        versionToken: previewStamp.stamp!.versionToken,
        ...previewStamp.stamp!.components,
      };

      // Stage a late seat transfer (+2 seats on Jan 15) in the pool allocation table
      // Wait: if we insert the late share right BEFORE launching both workers, then:
      // - Worker 1 (finalize with stale previewStamp) sees source drift if it runs after share insert;
      // To race TRUE commit-order of finalize (with valid stamp BEFORE share insert) vs late evidence:
      // Worker 1 calls finalizeInvoiceWithKnex with fresh stamp (no late share yet),
      // while Worker 2 simultaneously inserts the late share + applies quantity!
      const worker1 = async () => {
        try {
          await finalizeInvoiceWithKnex(invoiceId, db, fx.tenantId, null, {
            internalValidation: true,
            skipAutoApply: true,
            marketplaceVersionExpectation: expectedVersion,
          });
          return { ok: true as const };
        } catch (error) {
          return { ok: false as const, error };
        }
      };

      const worker2 = async () => {
        await applyIdentityPartitionResolver(db, fx.tenantId, {
          poolSubjectMappingId: fx.poolMappingId,
          effectiveAt: '2026-01-15T00:00:00.000Z',
          effectiveDateBasis: 'source_effective',
          observedAt: '2026-01-15T00:00:00.000Z',
          subjects: [
            {
              allocationSubjectKey: `user-race-${round}-11`,
              quantity: '1.000000',
              unit: 'seat',
              sourceEvidenceRef: `race-ev-${round}-11`,
            },
            {
              allocationSubjectKey: `user-race-${round}-12`,
              quantity: '1.000000',
              unit: 'seat',
              sourceEvidenceRef: `race-ev-${round}-12`,
            },
          ],
          resolver: makePartitionResolver({
            [`user-race-${round}-11`]: { status: 'unique', clientId: fx.clientId },
            [`user-race-${round}-12`]: { status: 'unique', clientId: fx.clientId },
          }),
        });
        return applyMarketplaceContractItemQuantity(db, fx.tenantId, {
          bindingId: fx.bindingId,
          periodStart: '2026-01-01',
          periodEnd: '2026-02-01',
          maxRetries: 2,
        });
      };

      const [res1, res2] = await Promise.all([worker1(), worker2()]);

      if (res1.ok) {
        outcomes.finalizeWon += 1;
        // Finalization won first -> late worker MUST have seen protected_period and opened a correction issue
        expect(res2.status).toBe('protected_period');
        expect(res2.mutated).toBe(false);
        expect(res2.correctionIssue).not.toBeNull();

        // Finalized invoice must retain its exact original 10-seat charge and zero adjustments
        const snap = await snapshotInvoiceState(db, fx.tenantId, invoiceId);
        expect(snap.invoice.status).toBe('sent');
        expect(Number(snap.invoice.total_amount)).toBe(100_000);
        expect(snap.charges).toHaveLength(1);
        expect(snap.settledSegments).toHaveLength(0);
      } else {
        outcomes.lateEvidenceWon += 1;
        // Late evidence committed before finalize -> finalize MUST reject with MarketplaceFinalizationVersionConflictError
        expect(res1.error).toBeInstanceOf(MarketplaceFinalizationVersionConflictError);
        expect(res2.status).toBe('applied');
        expect(res2.mutated).toBe(true);

        // Draft remains editable; reconciling + re-finalizing with fresh stamp succeeds cleanly with zero double-settlement
        const draftRow = await tenantDb(db, fx.tenantId)
          .table('invoices')
          .where({ invoice_id: invoiceId })
          .first('status', 'finalized_at');
        expect(draftRow.status).toBe('draft');
        expect(draftRow.finalized_at).toBeNull();

        await db.transaction(async (trx) => {
          await reconcileContractChangeAdjustmentsForInvoice({
            trx,
            tenant: fx.tenantId,
            invoiceId,
          });
          await BillingEngine.forTransaction(trx, fx.tenantId).recalculateInvoice(
            invoiceId,
            trx,
            fx.tenantId
          );
        });
        const refreshedStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
          invoiceId,
        });
        await finalizeInvoiceWithKnex(invoiceId, db, fx.tenantId, null, {
          internalValidation: true,
          skipAutoApply: true,
          marketplaceVersionExpectation: {
            versionToken: refreshedStamp.stamp!.versionToken,
            ...refreshedStamp.stamp!.components,
          },
        });
        const snap = await snapshotInvoiceState(db, fx.tenantId, invoiceId);
        expect(snap.invoice.status).toBe('sent');
        expect(snap.charges.filter((c: { adjustment_source_kind: string | null }) => c.adjustment_source_kind === 'contract_change')).toHaveLength(1);
      }
    }

    expect(outcomes.finalizeWon + outcomes.lateEvidenceWon).toBe(4);

    // 3B. Stale preview submission + concurrent settlement/reconciliation race across 5 parallel connections
    const fxStale = await seedBoundScenario(db, {
      suffix: 'stale-race',
      initialSeats: 10,
      unitRateCents: 10000,
    });
    await applyIdentityPartitionResolver(db, fxStale.tenantId, {
      poolSubjectMappingId: fxStale.poolMappingId,
      effectiveAt: '2026-01-12T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-12T00:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: 'user-stale-race-11',
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: 'stale-ev-11',
        },
      ],
      resolver: makePartitionResolver({
        'user-stale-race-11': { status: 'unique', clientId: fxStale.clientId },
      }),
    });

    const stalePreview = await previewMarketplaceContractItemQuantity(db, fxStale.tenantId, {
      bindingId: fxStale.bindingId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(stalePreview.plan.decision).toBe('apply');

    // Apply the real change and create two candidate drafts; race 5 concurrent reconciliations
    const applyRes = await applyMarketplaceContractItemQuantity(db, fxStale.tenantId, {
      bindingId: fxStale.bindingId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(applyRes.status).toBe('applied');

    const { invoiceId: draft1 } = await createDraftInvoiceForPeriod(db, fxStale.tenantId, {
      clientId: fxStale.clientId,
      clientContractId: fxStale.clientContractId,
      serviceId: fxStale.serviceId,
      configId: fxStale.configId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
    });
    const { invoiceId: draft2 } = await createDraftInvoiceForPeriod(db, fxStale.tenantId, {
      clientId: fxStale.clientId,
      clientContractId: fxStale.clientContractId,
      serviceId: fxStale.serviceId,
      configId: fxStale.configId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
    });

    await Promise.all([
      db.transaction((trx) =>
        reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: fxStale.tenantId, invoiceId: draft1 })
      ),
      db.transaction((trx) =>
        reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: fxStale.tenantId, invoiceId: draft2 })
      ),
      db.transaction((trx) =>
        BillingEngine.forTransaction(trx, fxStale.tenantId).recalculateInvoice(draft1, trx, fxStale.tenantId)
      ),
      db.transaction((trx) =>
        BillingEngine.forTransaction(trx, fxStale.tenantId).recalculateInvoice(draft2, trx, fxStale.tenantId)
      ),
      db.transaction((trx) =>
        reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: fxStale.tenantId, invoiceId: draft1 })
      ),
    ]);

    // Exactly ONE contract_change charge materialized across BOTH drafts (zero duplicate settlements!)
    const allContractChangeCharges = await tenantDb(db, fxStale.tenantId)
      .table('invoice_charges')
      .whereIn('invoice_id', [draft1, draft2])
      .where({ adjustment_source_kind: 'contract_change' })
      .select('item_id', 'invoice_id');
    expect(allContractChangeCharges).toHaveLength(1);
    const winningDraftId = allContractChangeCharges[0].invoice_id;

    // Finalize the winning draft, then submit a stale preview against it -> protected_period + correction issue
    await finalizeInvoiceWithKnex(winningDraftId, db, fxStale.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
    });
    const staleSubmit = await applyMarketplaceContractItemQuantity(db, fxStale.tenantId, {
      bindingId: fxStale.bindingId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      expectedApplicationFingerprint: 'sha256:stale-preview-fingerprint',
    });
    expect(staleSubmit.status).toBe('protected_period');
    expect(staleSubmit.mutated).toBe(false);
    expect(staleSubmit.correctionIssue).not.toBeNull();
    const staleDetails = staleSubmit.correctionIssue!
      .details as unknown as MarketplaceProtectedPeriodCorrectionDetails;
    expect(staleDetails.correctionKind).toBe('stale_preview_apply');
    expect(staleDetails.protectedInvoice.invoiceId).toBe(winningDraftId);
  });

  it('4. Cross-tenant isolation and client batch apply protectedCount tracking', async () => {
    const fxA = await seedBoundScenario(db, {
      suffix: 'iso-a',
      initialSeats: 10,
      unitRateCents: 10000,
    });
    const fxB = await seedBoundScenario(db, {
      suffix: 'iso-b',
      initialSeats: 10,
      unitRateCents: 10000,
    });

    // Finalize Tenant A's January invoice
    const { invoiceId: invA } = await createDraftInvoiceForPeriod(db, fxA.tenantId, {
      clientId: fxA.clientId,
      clientContractId: fxA.clientContractId,
      serviceId: fxA.serviceId,
      configId: fxA.configId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
    });
    await finalizeInvoiceWithKnex(invA, db, fxA.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
    });

    // Late seat arrives in BOTH Tenant A (protected) and Tenant B (unbilled/editable)
    for (const [fx, suffix] of [
      [fxA, 'iso-a'],
      [fxB, 'iso-b'],
    ] as const) {
      await applyIdentityPartitionResolver(db, fx.tenantId, {
        poolSubjectMappingId: fx.poolMappingId,
        effectiveAt: '2026-01-18T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-18T00:00:00.000Z',
        subjects: [
          {
            allocationSubjectKey: `user-${suffix}-late-11`,
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: `ev-${suffix}-late-11`,
          },
        ],
        resolver: makePartitionResolver({
          [`user-${suffix}-late-11`]: { status: 'unique', clientId: fx.clientId },
        }),
      });
    }

    const batchA = await applyMarketplaceClientQuantitiesForPeriod(db, fxA.tenantId, {
      clientId: fxA.clientId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(batchA.protectedCount).toBe(1);
    expect(batchA.appliedCount).toBe(0);

    const batchB = await applyMarketplaceClientQuantitiesForPeriod(db, fxB.tenantId, {
      clientId: fxB.clientId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
    });
    expect(batchB.protectedCount).toBe(0);
    expect(batchB.appliedCount).toBe(1);

    // Tenant B sees zero of Tenant A's correction issues
    const tenantAIssues = await listProtectedPeriodCorrectionIssues(db, fxA.tenantId);
    const tenantBIssues = await listProtectedPeriodCorrectionIssues(db, fxB.tenantId);
    expect(tenantAIssues).toHaveLength(1);
    expect(tenantBIssues).toHaveLength(0);
  });

  it('5. Superseded historical pricing decisions and unpublished previews never block finalization when draft reflects latest applied/effective rate (and stale draft is still blocked)', async () => {
    // 5A. Applied publications: Decision 1 ($100) evaluated & superseded by applied Publication 2 ($105),
    //     plus a blocked/unpublished Decision 3 ($120) persisted in marketplace_pricing_decisions.
    const fxA = await seedBoundScenario(db, {
      suffix: 'superseded-pub',
      initialSeats: 10,
      unitRateCents: 10000,
    });

    const policyA = await createPricingPolicy(db, fxA.tenantId, {
      policyKey: 's11-superseded-pub-policy',
      policyName: 'Superseded Pub Policy',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.250000', // $80 * 1.25 = $100 (10000 cents)
        currencyCode: 'USD',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, fxA.tenantId, {
      clientContractId: fxA.clientContractId,
      contractLineId: fxA.contractLineId,
      serviceId: fxA.serviceId,
      configId: fxA.configId,
      policyId: policyA.policy.policy_id,
      supplierOfferId: fxA.offerId,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // Historical Decision 1 ($100 / 10000 cents) + earlier applied publication at 2026-01-01
    const dec1A = await evaluateMarketplacePricing(db, fxA.tenantId, {
      scopeKind: 'contract_item',
      serviceId: fxA.serviceId,
      clientContractId: fxA.clientContractId,
      contractLineId: fxA.contractLineId,
      configId: fxA.configId,
      asOf: '2026-01-01T00:00:00.000Z',
      supplierOfferId: fxA.offerId,
      targetCurrencyCode: 'USD',
      schedule: { servicePeriodBoundaries: ['2026-01-01'] },
      persist: true,
    });
    expect(dec1A.computation?.sellUnitRateMinorUnits).toBe(10000);
    await tenantDb(db, fxA.tenantId).table('marketplace_pricing_publications').insert({
      tenant: fxA.tenantId,
      publication_id: randomUUID(),
      publication_fingerprint: `superseded-pub-${randomUUID()}`,
      decision_id: dec1A.decision!.decision_id,
      decision_fingerprint: dec1A.decisionFingerprint!,
      scope_kind: 'contract_item',
      target_kind: 'contract_item_revision',
      service_id: fxA.serviceId,
      client_contract_id: fxA.clientContractId,
      contract_line_id: fxA.contractLineId,
      config_id: fxA.configId,
      assignment_id: dec1A.assignment!.assignment_id,
      policy_id: policyA.policy.policy_id,
      policy_version_id: policyA.initialVersion.policy_version_id,
      policy_version_number: policyA.initialVersion.version_number,
      authorization_mode: 'manual_authorized',
      authorized_by: 'billing-admin',
      resolved_effective_date: '2026-01-01',
      currency_code: 'USD',
      sell_unit_rate_minor_units: 10000,
      preserved_quantity: 10,
      price_policy: 'override',
      status: 'applied',
      published_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    });

    // Supersede with Policy v2: 31.25% markup -> $80 * 1.3125 = $105 (10500 cents) and apply
    await createPricingPolicyVersion(db, fxA.tenantId, {
      policyId: policyA.policy.policy_id,
      pricingMode: 'markup',
      rateDecimal: '0.312500',
      currencyCode: 'USD',
      repricingTiming: 'next_service_period_boundary',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const pub2 = await applyContractItemPricingPublication(db, fxA.tenantId, {
      clientContractId: fxA.clientContractId,
      contractLineId: fxA.contractLineId,
      serviceId: fxA.serviceId,
      configId: fxA.configId,
      asOf: '2026-01-01T00:05:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-01-01'] },
      authorization: {
        mode: 'manual_authorized',
        authorized: true,
        actorUserId: 'billing-admin',
      },
    });
    expect(pub2.status).toBe('applied');
    expect(pub2.sellUnitRateMinorUnits).toBe(10500);

    // Also attempt a blocked v3 publication ($120 / 12000 cents) which persists an unpublished
    // decision row in marketplace_pricing_decisions without replacing pub2
    await createPricingPolicyVersion(db, fxA.tenantId, {
      policyId: policyA.policy.policy_id,
      pricingMode: 'markup',
      rateDecimal: '0.500000', // $80 * 1.50 = $120 (12000 cents)
      currencyCode: 'USD',
      repricingTiming: 'next_service_period_boundary',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const blockedPub3 = await applyContractItemPricingPublication(db, fxA.tenantId, {
      clientContractId: fxA.clientContractId,
      contractLineId: fxA.contractLineId,
      serviceId: fxA.serviceId,
      configId: fxA.configId,
      asOf: '2026-01-01T00:10:00.000Z',
      schedule: { servicePeriodBoundaries: ['2026-01-01'] },
      authorization: {
        mode: 'manual_authorized',
        authorized: true,
        actorUserId: 'billing-admin',
      },
    });
    expect(blockedPub3.status).toBe('blocked');
    expect(blockedPub3.decision).not.toBeNull();
    expect(Number(blockedPub3.decision!.sell_unit_rate_minor_units)).toBe(12000);

    // Stale draft still at $100 (10000 cents) MUST be blocked against latest applied publication ($105)
    const { invoiceId: staleDraftId, baseChargeId: staleChargeId } = await createDraftInvoiceForPeriod(
      db,
      fxA.tenantId,
      {
        clientId: fxA.clientId,
        clientContractId: fxA.clientContractId,
        serviceId: fxA.serviceId,
        configId: fxA.configId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 10,
        unitRateCents: 10000,
      }
    );
    await expect(
      finalizeInvoiceWithKnex(staleDraftId, db, fxA.tenantId, null, {
        internalValidation: true,
        skipAutoApply: true,
      })
    ).rejects.toMatchObject({
      name: 'MarketplaceFinalizationVersionConflictError',
      driftedDimensions: expect.arrayContaining(['policy']),
    });

    // Updating the draft to the latest applied rate ($105 / 10500 cents) allows finalization cleanly
    // (neither superseded Decision 1 at $100 nor unpublished Decision 3 at $120 blocks it!)
    await tenantDb(db, fxA.tenantId)
      .table('invoice_charge_details')
      .where({ item_id: staleChargeId })
      .update({ rate: 10500 });
    await tenantDb(db, fxA.tenantId)
      .table('invoice_charges')
      .where({ item_id: staleChargeId })
      .update({ unit_price: 10500, total_price: 105000, net_amount: 105000 });
    await tenantDb(db, fxA.tenantId)
      .table('invoices')
      .where({ invoice_id: staleDraftId })
      .update({ subtotal: 105000, total_amount: 105000, updated_at: db.fn.now() });

    await finalizeInvoiceWithKnex(staleDraftId, db, fxA.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
    });
    const finalizedA = await tenantDb(db, fxA.tenantId)
      .table('invoices')
      .where({ invoice_id: staleDraftId })
      .first('status', 'finalized_at');
    expect(finalizedA.status).toBe('sent');
    expect(finalizedA.finalized_at).not.toBeNull();

    // 5B. No applied publication fallback: chronological superseded decisions (Decision 1 = $100 -> Decision 2 = $105)
    const fxB = await seedBoundScenario(db, {
      suffix: 'superseded-dec',
      initialSeats: 10,
      unitRateCents: 10000,
    });
    const policyB = await createPricingPolicy(db, fxB.tenantId, {
      policyKey: 's11-superseded-dec-policy',
      policyName: 'Superseded Decision Policy',
      initialVersion: {
        pricingMode: 'markup',
        rateDecimal: '0.250000', // $100
        currencyCode: 'USD',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      },
    });
    await assignContractItemPricingPolicy(db, fxB.tenantId, {
      clientContractId: fxB.clientContractId,
      contractLineId: fxB.contractLineId,
      serviceId: fxB.serviceId,
      configId: fxB.configId,
      policyId: policyB.policy.policy_id,
      supplierOfferId: fxB.offerId,
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const dec1 = await evaluateMarketplacePricing(db, fxB.tenantId, {
      scopeKind: 'contract_item',
      serviceId: fxB.serviceId,
      clientContractId: fxB.clientContractId,
      contractLineId: fxB.contractLineId,
      configId: fxB.configId,
      asOf: '2026-01-01T00:00:00.000Z',
      supplierOfferId: fxB.offerId,
      targetCurrencyCode: 'USD',
      schedule: { servicePeriodBoundaries: ['2026-01-01'] },
      persist: true,
    });
    expect(dec1.computation?.sellUnitRateMinorUnits).toBe(10000);

    await createPricingPolicyVersion(db, fxB.tenantId, {
      policyId: policyB.policy.policy_id,
      pricingMode: 'markup',
      rateDecimal: '0.312500', // $105
      currencyCode: 'USD',
      repricingTiming: 'next_service_period_boundary',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });
    const dec2 = await evaluateMarketplacePricing(db, fxB.tenantId, {
      scopeKind: 'contract_item',
      serviceId: fxB.serviceId,
      clientContractId: fxB.clientContractId,
      contractLineId: fxB.contractLineId,
      configId: fxB.configId,
      asOf: '2026-01-01T01:00:00.000Z',
      supplierOfferId: fxB.offerId,
      targetCurrencyCode: 'USD',
      schedule: { servicePeriodBoundaries: ['2026-01-01'] },
      persist: true,
    });
    expect(dec2.computation?.sellUnitRateMinorUnits).toBe(10500);

    const { invoiceId: draftBId, baseChargeId: chargeBId } = await createDraftInvoiceForPeriod(
      db,
      fxB.tenantId,
      {
        clientId: fxB.clientId,
        clientContractId: fxB.clientContractId,
        serviceId: fxB.serviceId,
        configId: fxB.configId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 10,
        unitRateCents: 10000,
      }
    );

    // Stale $100 draft blocked against Decision 2 ($105)
    await expect(
      finalizeInvoiceWithKnex(draftBId, db, fxB.tenantId, null, {
        internalValidation: true,
        skipAutoApply: true,
      })
    ).rejects.toMatchObject({
      name: 'MarketplaceFinalizationVersionConflictError',
      driftedDimensions: expect.arrayContaining(['policy']),
    });

    // Updated $105 draft succeeds cleanly (superseded Decision 1 at $100 does not block!)
    await tenantDb(db, fxB.tenantId)
      .table('invoice_charge_details')
      .where({ item_id: chargeBId })
      .update({ rate: 10500 });
    await tenantDb(db, fxB.tenantId)
      .table('invoice_charges')
      .where({ item_id: chargeBId })
      .update({ unit_price: 10500, total_price: 105000, net_amount: 105000 });
    await tenantDb(db, fxB.tenantId)
      .table('invoices')
      .where({ invoice_id: draftBId })
      .update({ subtotal: 105000, total_amount: 105000, updated_at: db.fn.now() });

    await finalizeInvoiceWithKnex(draftBId, db, fxB.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
    });
    const finalizedB = await tenantDb(db, fxB.tenantId)
      .table('invoices')
      .where({ invoice_id: draftBId })
      .first('status', 'finalized_at');
    expect(finalizedB.status).toBe('sent');
    expect(finalizedB.finalized_at).not.toBeNull();
  });

  it('6. Sibling contract_line_id and sibling config_id sharing the same service_id and client_contract_id are never false-positively matched to an unrelated binding', async () => {
    const fx = await seedBoundScenario(db, {
      suffix: 'sibling-iso',
      initialSeats: 10,
      unitRateCents: 10000,
    });

    // Introduce unapplied source drift on the bound line (fx.contractLineId / fx.configId)
    // so any false-positive binding match against a sibling line/config would immediately block finalization.
    await applyIdentityPartitionResolver(db, fx.tenantId, {
      poolSubjectMappingId: fx.poolMappingId,
      effectiveAt: '2026-01-10T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-10T00:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: 'user-sibling-iso-extra-1',
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: 'ev-sibling-iso-extra-1',
        },
        {
          allocationSubjectKey: 'user-sibling-iso-extra-2',
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: 'ev-sibling-iso-extra-2',
        },
      ],
      resolver: makePartitionResolver({
        'user-sibling-iso-extra-1': { status: 'unique', clientId: fx.clientId },
        'user-sibling-iso-extra-2': { status: 'unique', clientId: fx.clientId },
      }),
    });

    // Create a sibling contract_line_id on the SAME contract carrying the SAME service_id (unbound)
    const siblingLineId = randomUUID();
    const siblingLineConfigId = randomUUID();
    await tenantDb(db, fx.tenantId).table('contract_lines').insert({
      tenant: fx.tenantId,
      contract_line_id: siblingLineId,
      contract_id: fx.contractId,
      contract_line_name: 'M365 Sibling Unbound Line',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      billing_timing: 'advance',
      billing_cycle_alignment: 'start',
      cadence_owner: 'client',
      enable_proration: true,
      is_active: true,
    });
    await tenantDb(db, fx.tenantId).table('contract_line_services').insert({
      tenant: fx.tenantId,
      contract_line_id: siblingLineId,
      service_id: fx.serviceId,
      quantity: 5,
      custom_rate: 10000,
    });
    await tenantDb(db, fx.tenantId).table('contract_line_service_configuration').insert({
      tenant: fx.tenantId,
      config_id: siblingLineConfigId,
      contract_line_id: siblingLineId,
      service_id: fx.serviceId,
      configuration_type: 'Fixed',
      quantity: 5,
      custom_rate: 10000,
    });
    await tenantDb(db, fx.tenantId).table('contract_line_service_fixed_config').insert({
      tenant: fx.tenantId,
      config_id: siblingLineConfigId,
      base_rate: 0,
      pricing_basis: 'unit',
      rate_provenance: 'custom',
      base_rate_basis: 'per_unit',
    });

    // Also create a sibling config_id on the SAME contract_line_id and SAME service_id (unbound)
    const siblingConfigId = randomUUID();
    await tenantDb(db, fx.tenantId).table('contract_line_service_configuration').insert({
      tenant: fx.tenantId,
      config_id: siblingConfigId,
      contract_line_id: fx.contractLineId,
      service_id: fx.serviceId,
      configuration_type: 'Fixed',
      quantity: 4,
      custom_rate: 10000,
    });
    await tenantDb(db, fx.tenantId).table('contract_line_service_fixed_config').insert({
      tenant: fx.tenantId,
      config_id: siblingConfigId,
      base_rate: 0,
      pricing_basis: 'unit',
      rate_provenance: 'custom',
      base_rate_basis: 'per_unit',
    });

    // Draft 1: sibling contract_line_id (same service_id + client_contract_id)
    const { invoiceId: siblingLineInvoiceId } = await createDraftInvoiceForPeriod(
      db,
      fx.tenantId,
      {
        clientId: fx.clientId,
        clientContractId: fx.clientContractId,
        serviceId: fx.serviceId,
        configId: siblingLineConfigId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 5,
        unitRateCents: 10000,
      }
    );
    const siblingLineStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
      invoiceId: siblingLineInvoiceId,
    });
    expect(siblingLineStamp.hasBoundItems).toBe(false);
    expect(siblingLineStamp.stamp).toBeNull();
    const siblingLineVerify = await verifyInvoiceMarketplaceFinalization(db, fx.tenantId, {
      invoiceId: siblingLineInvoiceId,
    });
    expect(siblingLineVerify.ok).toBe(true);
    expect(siblingLineVerify.hasBoundItems).toBe(false);
    await finalizeInvoiceWithKnex(siblingLineInvoiceId, db, fx.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
    });

    // Draft 2: sibling config_id on the same contract_line_id (same service_id + client_contract_id)
    const { invoiceId: siblingConfigInvoiceId } = await createDraftInvoiceForPeriod(
      db,
      fx.tenantId,
      {
        clientId: fx.clientId,
        clientContractId: fx.clientContractId,
        serviceId: fx.serviceId,
        configId: siblingConfigId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 4,
        unitRateCents: 10000,
      }
    );
    const siblingConfigStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, fx.tenantId, {
      invoiceId: siblingConfigInvoiceId,
    });
    expect(siblingConfigStamp.hasBoundItems).toBe(false);
    expect(siblingConfigStamp.stamp).toBeNull();
    await finalizeInvoiceWithKnex(siblingConfigInvoiceId, db, fx.tenantId, null, {
      internalValidation: true,
      skipAutoApply: true,
    });
  });
});
