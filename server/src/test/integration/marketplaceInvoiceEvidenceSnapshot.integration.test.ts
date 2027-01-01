import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const activeGenerationContext = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  user: null as Record<string, unknown> | null,
}));

// Forward `@enterprise/lib/integrations/marketplace` to the real EE implementation
// so BillingEngine, invoiceGeneration, and invoiceModification exercise the live
// EE snapshot capture, refresh, finalization seal, draft delete, and read paths.
vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace')
);

// Minimal shims for `createInvoiceFromBillingResultImpl`'s internal helpers that
// invoke `withAuth` / `createTenantKnex()` (`generateInvoiceNumber`,
// `ClientContractLine.getClientCredit`, and `hasPermission` without an explicit
// trx). All other real exports (`tenantDb`, `withTransaction`, `resolveTenantToday`,
// `hasPermission`, etc.) are preserved untouched via `importOriginal`.
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth:
      (fn: (...args: any[]) => any) =>
      (...args: any[]) =>
        fn(activeGenerationContext.user, { tenant: activeGenerationContext.tenant }, ...args),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async (tenantOverride?: string) => ({
      knex: activeGenerationContext.db!,
      tenant: tenantOverride ?? activeGenerationContext.tenant,
    }),
  };
});

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { BillingEngine } from '@alga-psa/billing/services';
import { createInvoiceFromBillingResultImpl } from '../../../../packages/billing/src/actions/invoiceGeneration';
import {
  deleteInvoiceWithKnex,
  finalizeInvoiceWithKnex,
  unfinalizeInvoice,
} from '../../../../packages/billing/src/actions/invoiceModification';
import {
  readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge,
  readInternalInvoiceMarketplaceEvidenceSnapshotBridge,
} from '../../../../packages/billing/src/services/enterpriseMarketplaceBridge';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { scheduleRecurringUnitRevisionInTransaction } from '@alga-psa/billing/lib/billing/seatRevisions';
import {
  CLIENT_SAFE_SNAPSHOT_HEADER_KEYS,
  CLIENT_SAFE_SNAPSHOT_SEGMENT_KEYS,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceInvoiceEvidenceSnapshotError,
  applyContractItemPricingPublication,
  applyIdentityPartitionResolver,
  assignContractItemPricingPolicy,
  captureDraftInvoiceEvidenceSnapshot,
  computeMarketplaceBoundInvoiceVersionStamp,
  createContractItemBinding,
  createPricingPolicy,
  createPricingPolicyVersion,
  deleteDraftInvoiceEvidenceSnapshot,
  evaluateMarketplacePricing,
  insertMarketplaceConnection,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  marketplaceInvoiceEvidenceSnapshotTables,
  readClientSafeInvoiceEvidenceSnapshot,
  readInternalInvoiceEvidenceSnapshot,
  recordSupplierOfferCost,
  unfinalizeInvoiceEvidenceSnapshot,
  upsertAccountMapping,
  upsertMarketplaceExternalIdentity,
  upsertPoolMapping,
  upsertSubscriptionMapping,
  upsertSupplierOffer,
  type MarketplaceIdentityPartitionResolver,
} from '@ee/lib/integrations/marketplace';
import { applyMarketplaceContractItemQuantity } from '@ee/lib/integrations/marketplace/quantityApplicationService';
import { ensureTestAppRole, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import {
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
  setupClientTaxConfiguration,
} from '../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T012 — Immutable invoice-linked marketplace licence evidence snapshots &
 * authorized internal / client-safe read projections against real migrated
 * CE+EE PostgreSQL (plan pl-1c2265e9, slice S12, features F026, F027).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceInvoiceEvidenceSnapshot.integration.test.ts --coverage.enabled=false
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const repoRoot = path.resolve(__dirname, '../../../..');
const S12_MIGRATION_FILE = '20261218080000_create_marketplace_invoice_evidence_snapshots.cjs';
const databaseName = `marketplace_s12_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s12-migrations-')
  );
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    // Filter EE migrations <= S12 so isolated migration down -> up stays immune to later slices
    if (entry.isFile() && entry.name.endsWith('.cjs') && entry.name > S12_MIGRATION_FILE) {
      continue;
    }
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
    resolverKey: 'synthetic-s12-resolver',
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

function collectAllKeys(obj: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(obj)) {
    for (const item of obj) collectAllKeys(item, out);
  } else if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      out.add(key);
      collectAllKeys(val, out);
    }
  }
  return out;
}

interface SeededAuthUsers {
  billingOperator: {
    user_id: string;
    tenant: string;
    user_type: 'internal';
    username: string;
    email: string;
    first_name: string;
    last_name: string;
    icon: null;
    contact_id: null;
  };
  unauthorizedInternal: { user_id: string; tenant: string; user_type: 'internal' };
  coManagedScopedToClientB: { user_id: string; tenant: string; user_type: 'internal' };
  portalClientA: { user_id: string; tenant: string; user_type: 'client'; contact_id: string };
  portalClientARestrictedProfile2: {
    user_id: string;
    tenant: string;
    user_type: 'client';
    contact_id: string;
  };
  portalClientANoBillingPerm: {
    user_id: string;
    tenant: string;
    user_type: 'client';
    contact_id: string;
  };
  portalClientB: { user_id: string; tenant: string; user_type: 'client'; contact_id: string };
  clientAProfile1Id: string;
  clientAProfile2Id: string;
}

async function seedRbacAndPortalUsers(
  conn: Knex,
  tenantId: string,
  clientAId: string,
  clientBId: string,
  suffix: string
): Promise<SeededAuthUsers> {
  const tdb = tenantDb(conn, tenantId);

  // Ensure Client A has 2 billing profiles (Profile 1 default, Profile 2 secondary)
  const existingDefaultProfile = await tdb
    .table('client_billing_profiles')
    .where({ client_id: clientAId, is_default: true })
    .first<{ billing_profile_id: string } | undefined>('billing_profile_id');

  const clientAProfile1Id = existingDefaultProfile?.billing_profile_id ?? randomUUID();
  if (!existingDefaultProfile) {
    await tdb.table('client_billing_profiles').insert({
      tenant: tenantId,
      billing_profile_id: clientAProfile1Id,
      client_id: clientAId,
      name: `Primary Profile ${suffix}`,
      is_default: true,
    });
  }
  const clientAProfile2Id = randomUUID();
  await tdb.table('client_billing_profiles').insert({
    tenant: tenantId,
    billing_profile_id: clientAProfile2Id,
    client_id: clientAId,
    name: `Secondary Profile ${suffix}`,
    is_default: false,
  });

  // Permissions: internal billing:read, internal invoice:create, internal invoice:update, internal invoice:finalize, and client-portal billing:read
  const internalBillingReadPermId = randomUUID();
  const internalInvoiceCreatePermId = randomUUID();
  const internalInvoiceUpdatePermId = randomUUID();
  const internalInvoiceFinalizePermId = randomUUID();
  const clientBillingReadPermId = randomUUID();
  await tdb.table('permissions').insert([
    {
      tenant: tenantId,
      permission_id: internalBillingReadPermId,
      resource: 'billing',
      action: 'read',
      msp: true,
      client: false,
    },
    {
      tenant: tenantId,
      permission_id: internalInvoiceCreatePermId,
      resource: 'invoice',
      action: 'create',
      msp: true,
      client: false,
    },
    {
      tenant: tenantId,
      permission_id: internalInvoiceUpdatePermId,
      resource: 'invoice',
      action: 'update',
      msp: true,
      client: false,
    },
    {
      tenant: tenantId,
      permission_id: internalInvoiceFinalizePermId,
      resource: 'invoice',
      action: 'finalize',
      msp: true,
      client: false,
    },
    {
      tenant: tenantId,
      permission_id: clientBillingReadPermId,
      resource: 'billing',
      action: 'read',
      msp: false,
      client: true,
    },
  ]);

  // Roles: MSP Billing Operator, MSP No-Billing Role, Client Billing Reader, Client Viewer
  const mspBillingRoleId = randomUUID();
  const mspNoBillingRoleId = randomUUID();
  const clientBillingRoleId = randomUUID();
  const clientNoBillingRoleId = randomUUID();
  await tdb.table('roles').insert([
    {
      tenant: tenantId,
      role_id: mspBillingRoleId,
      role_name: `MSP Billing ${suffix}`,
      msp: true,
      client: false,
    },
    {
      tenant: tenantId,
      role_id: mspNoBillingRoleId,
      role_name: `MSP Viewer ${suffix}`,
      msp: true,
      client: false,
    },
    {
      tenant: tenantId,
      role_id: clientBillingRoleId,
      role_name: `Portal Billing ${suffix}`,
      msp: false,
      client: true,
    },
    {
      tenant: tenantId,
      role_id: clientNoBillingRoleId,
      role_name: `Portal Basic ${suffix}`,
      msp: false,
      client: true,
    },
  ]);

  await tdb.table('role_permissions').insert([
    { tenant: tenantId, role_id: mspBillingRoleId, permission_id: internalBillingReadPermId },
    { tenant: tenantId, role_id: mspBillingRoleId, permission_id: internalInvoiceCreatePermId },
    { tenant: tenantId, role_id: mspBillingRoleId, permission_id: internalInvoiceUpdatePermId },
    { tenant: tenantId, role_id: mspBillingRoleId, permission_id: internalInvoiceFinalizePermId },
    { tenant: tenantId, role_id: clientBillingRoleId, permission_id: clientBillingReadPermId },
  ]);

  const insertUser = async (params: {
    username: string;
    email: string;
    userType: 'internal' | 'client';
    contactId?: string | null;
    roleId: string;
  }) => {
    const userId = randomUUID();
    await tdb.table('users').insert({
      tenant: tenantId,
      user_id: userId,
      username: params.username,
      hashed_password: 'test-hash-not-used',
      first_name: params.username,
      last_name: 'Test',
      email: params.email,
      user_type: params.userType,
      contact_id: params.contactId ?? null,
      is_inactive: false,
    });
    await tdb.table('user_roles').insert({
      tenant: tenantId,
      user_id: userId,
      role_id: params.roleId,
    });
    return userId;
  };

  const insertContact = async (clientId: string, label: string) => {
    const contactId = randomUUID();
    await tdb.table('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      client_id: clientId,
      full_name: label,
      email: `${label.toLowerCase().replace(/[^a-z0-9]/g, '')}-${suffix}@portal.test`,
    });
    return contactId;
  };

  const billingOpId = await insertUser({
    username: `billing-op-${suffix}`,
    email: `billing-op-${suffix}@msp.test`,
    userType: 'internal',
    roleId: mspBillingRoleId,
  });
  const unauthInternalId = await insertUser({
    username: `unauth-int-${suffix}`,
    email: `unauth-int-${suffix}@msp.test`,
    userType: 'internal',
    roleId: mspNoBillingRoleId,
  });
  const coManagedId = await insertUser({
    username: `comanaged-b-${suffix}`,
    email: `comanaged-b-${suffix}@msp.test`,
    userType: 'internal',
    roleId: mspBillingRoleId,
  });

  // Restrict coManagedId strictly to Client B via a real published authorization bundle
  // so `createClientScopeContext` exercises real PostgreSQL scope narrowing.
  const scopeBundle = await createAuthorizationBundle(conn, {
    tenant: tenantId,
    name: `s12-client-b-scope-${suffix}-${randomUUID().slice(0, 6)}`,
    actorUserId: billingOpId,
  });
  await upsertBundleRule(conn, {
    tenant: tenantId,
    bundleId: scopeBundle.bundleId,
    revisionId: scopeBundle.revisionId,
    resourceType: 'client',
    action: 'read',
    templateKey: 'selected_clients',
    config: { selectedClientIds: [clientBId] },
    actorUserId: billingOpId,
  });
  await publishBundleRevision(conn as never, {
    tenant: tenantId,
    bundleId: scopeBundle.bundleId,
    revisionId: scopeBundle.revisionId,
    actorUserId: billingOpId,
  });
  await createBundleAssignment(conn, {
    tenant: tenantId,
    bundleId: scopeBundle.bundleId,
    targetType: 'user',
    targetId: coManagedId,
    actorUserId: billingOpId,
  });

  const contactA1 = await insertContact(clientAId, 'Portal Client A Primary');
  const contactA2 = await insertContact(clientAId, 'Portal Client A Profile2');
  const contactA3 = await insertContact(clientAId, 'Portal Client A NoPerm');
  const contactB1 = await insertContact(clientBId, 'Portal Client B Primary');

  const portalClientAId = await insertUser({
    username: `portal-a-${suffix}`,
    email: `portal-a-${suffix}@clienta.test`,
    userType: 'client',
    contactId: contactA1,
    roleId: clientBillingRoleId,
  });
  const portalClientARestrictedId = await insertUser({
    username: `portal-a-p2-${suffix}`,
    email: `portal-a-p2-${suffix}@clienta.test`,
    userType: 'client',
    contactId: contactA2,
    roleId: clientBillingRoleId,
  });
  await tdb.table('client_portal_user_billing_profiles').insert({
    tenant: tenantId,
    user_id: portalClientARestrictedId,
    billing_profile_id: clientAProfile2Id,
    created_by: billingOpId,
  });

  const portalClientANoPermId = await insertUser({
    username: `portal-a-noperm-${suffix}`,
    email: `portal-a-noperm-${suffix}@clienta.test`,
    userType: 'client',
    contactId: contactA3,
    roleId: clientNoBillingRoleId,
  });
  const portalClientBId = await insertUser({
    username: `portal-b-${suffix}`,
    email: `portal-b-${suffix}@clientb.test`,
    userType: 'client',
    contactId: contactB1,
    roleId: clientBillingRoleId,
  });

  return {
    billingOperator: {
      user_id: billingOpId,
      tenant: tenantId,
      user_type: 'internal',
      username: `billing-op-${suffix}`,
      email: `billing-op-${suffix}@msp.test`,
      first_name: `billing-op-${suffix}`,
      last_name: 'Test',
      icon: null,
      contact_id: null,
    },
    unauthorizedInternal: { user_id: unauthInternalId, tenant: tenantId, user_type: 'internal' },
    coManagedScopedToClientB: { user_id: coManagedId, tenant: tenantId, user_type: 'internal' },
    portalClientA: {
      user_id: portalClientAId,
      tenant: tenantId,
      user_type: 'client',
      contact_id: contactA1,
    },
    portalClientARestrictedProfile2: {
      user_id: portalClientARestrictedId,
      tenant: tenantId,
      user_type: 'client',
      contact_id: contactA2,
    },
    portalClientANoBillingPerm: {
      user_id: portalClientANoPermId,
      tenant: tenantId,
      user_type: 'client',
      contact_id: contactA3,
    },
    portalClientB: {
      user_id: portalClientBId,
      tenant: tenantId,
      user_type: 'client',
      contact_id: contactB1,
    },
    clientAProfile1Id,
    clientAProfile2Id,
  };
}

async function seedFullMarketplaceScenario(
  conn: Knex,
  opts: {
    suffix: string;
    costCurrency?: string;
    costUnitRate?: string;
    initialSeatsClientA?: number;
    initialSeatsClientB?: number;
    unitRateCents?: number;
    withPricingPolicy?: boolean;
  }
) {
  const costCurrency = opts.costCurrency ?? 'USD';
  const costUnitRate = opts.costUnitRate ?? '80.000000';
  const initialSeatsA = opts.initialSeatsClientA ?? 10;
  const initialSeatsB = opts.initialSeatsClientB ?? 5;
  const unitRateCents = opts.unitRateCents ?? 10000;

  const tenantId = await createTenant(conn, `S12 Tenant ${opts.suffix}`);
  const clientAId = await createClient(conn, tenantId, `Alpha Corp ${opts.suffix}`);
  const clientBId = await createClient(conn, tenantId, `Beta Corp ${opts.suffix}`);

  for (const cId of [clientAId, clientBId]) {
    await tenantDb(conn, tenantId)
      .table('clients')
      .where({ client_id: cId })
      .update({
        billing_cycle: 'monthly',
        is_tax_exempt: true,
        default_currency_code: 'USD',
      });

    const existingLoc = await tenantDb(conn, tenantId)
      .table('client_locations')
      .where({ client_id: cId, is_default: true })
      .first('location_id');
    if (!existingLoc) {
      await tenantDb(conn, tenantId).table('client_locations').insert({
        location_id: randomUUID(),
        tenant: tenantId,
        client_id: cId,
        location_name: 'Primary Billing',
        address_line1: '100 Main St',
        city: 'Austin',
        state_province: 'TX',
        postal_code: '78701',
        country_code: 'US',
        country_name: 'United States',
        email: `${cId.slice(0, 8)}@billing.test`,
        is_default: true,
        is_billing_address: true,
        created_at: conn.fn.now(),
        updated_at: conn.fn.now(),
      });
    }
  }

  const billingFixture = { db: conn, tenantId, clientId: clientAId } as any;
  await ensureDefaultBillingSettings(billingFixture);
  await ensureClientPlanBundlesTable(billingFixture);

  const janCycleId = randomUUID();
  const febCycleId = randomUUID();
  for (const [cycleId, start, end] of [
    [janCycleId, '2026-01-01', '2026-02-01'],
    [febCycleId, '2026-02-01', '2026-03-01'],
  ] as const) {
    await seedBillingCycle(conn, tenantId, {
      billing_cycle_id: cycleId,
      tenant: tenantId,
      client_id: clientAId,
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
    vendor_name: `Secret Distributor ${opts.suffix}`,
    is_active: true,
  });

  const product = await conn.transaction((trx) =>
    createProductCore(trx, tenantId, {
      service_name: `Microsoft 365 Business Premium ${opts.suffix}`,
      sku: `M365-BP-${opts.suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: costCurrency,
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

  // Unbound product for negative / isolation tests
  const unboundProduct = await conn.transaction((trx) =>
    createProductCore(trx, tenantId, {
      service_name: `Managed Support Retainer ${opts.suffix}`,
      sku: `SUPP-${opts.suffix.toUpperCase()}`,
      custom_service_type_id: serviceTypeId,
      cost_currency: 'USD',
      currency_code: 'USD',
      default_rate: 5000,
      unit_of_measure: 'seat',
    })
  );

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
    owner_client_id: clientAId,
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
    enable_proration: true,
    is_active: true,
  });

  await tenantDb(conn, tenantId).table('contract_line_services').insert({
    tenant: tenantId,
    contract_line_id: contractLineId,
    service_id: serviceId,
    quantity: initialSeatsA,
    custom_rate: unitRateCents,
  });

  await tenantDb(conn, tenantId).table('contract_line_service_configuration').insert({
    tenant: tenantId,
    config_id: configId,
    contract_line_id: contractLineId,
    service_id: serviceId,
    configuration_type: 'Fixed',
    quantity: initialSeatsA,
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
    client_id: clientAId,
    contract_id: contractId,
    start_date: '2026-01-01',
    is_active: true,
  });

  // Also create an unbound contract line/config for testing unbound invoices
  const unboundLineId = randomUUID();
  const unboundConfigId = randomUUID();
  await tenantDb(conn, tenantId).table('contract_lines').insert({
    tenant: tenantId,
    contract_line_id: unboundLineId,
    contract_id: contractId,
    contract_line_name: `Unbound Support Line ${opts.suffix}`,
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    billing_timing: 'advance',
    billing_cycle_alignment: 'start',
    cadence_owner: 'client',
    enable_proration: false,
    is_active: true,
  });
  await tenantDb(conn, tenantId).table('contract_line_services').insert({
    tenant: tenantId,
    contract_line_id: unboundLineId,
    service_id: unboundProduct.serviceId,
    quantity: 5,
    custom_rate: 5000,
  });
  await tenantDb(conn, tenantId).table('contract_line_service_configuration').insert({
    tenant: tenantId,
    config_id: unboundConfigId,
    contract_line_id: unboundLineId,
    service_id: unboundProduct.serviceId,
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

  // Marketplace procurement + consumption setup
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
    offerName: `Distributor Secret Offer ${opts.suffix}`,
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    costAuthorityPolicy: 'provider_api',
  });

  const initialCost = await recordSupplierOfferCost(conn, tenantId, {
    supplierOfferId: offer.supplier_offer_id,
    sourceKind: 'provider_api',
    finality: 'final',
    entryKind: 'unit_cost',
    unitCost: costUnitRate,
    currencyCode: costCurrency,
    unit: 'seat',
    effectiveStart: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T00:00:00.000Z',
    sourceEvidenceRef: `distributor-secret-cost-${opts.suffix}-1`,
    contentFingerprint: `fp-cost-s12-${opts.suffix}-1`,
  });

  const subMapping = await upsertSubscriptionMapping(conn, tenantId, {
    connectionId: procConn.connection_id,
    externalIdentityId: subIdentity.identity_id,
    serviceId,
    supplierOfferId: offer.supplier_offer_id,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    resolvedBy: 'ops-s12',
  });
  const poolMapping = await upsertPoolMapping(conn, tenantId, {
    connectionId: consConn.connection_id,
    externalIdentityId: poolIdentity.identity_id,
    serviceId,
    unitOfMeasure: 'seat',
    billingTerm: 'monthly',
    commitmentTerm: 'annual',
    resolvedBy: 'ops-s12',
  });
  await linkSubscriptionToPool(conn, tenantId, {
    poolSubjectMappingId: poolMapping.subject_mapping_id,
    subscriptionSubjectMappingId: subMapping.subject_mapping_id,
    effectiveStart: '2026-01-01T00:00:00.000Z',
    linkedBy: 'ops-s12',
  });

  // Funded pool: 20 seats (Client A = 10, Client B = 5, Pool residual = 5)
  const initialObs = await insertMarketplaceObservationDeduplicated(conn, tenantId, {
    connectionId: procConn.connection_id,
    sourceId: procSource.source_id,
    identityId: subIdentity.identity_id,
    entityFamily: 'subscription_term',
    measure: 'purchased_seats',
    quantityValue: '20.000000',
    unit: 'seat',
    effectiveAt: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T00:00:00.000Z',
    sourceEvidenceRef: `proc-ev-s12-${opts.suffix}-1`,
    sourceRevision: 'rev-1',
    contentFingerprint: `fp-proc-s12-${opts.suffix}-1`,
    valueStatus: 'present',
    completeness: 'complete',
  });

  const subjects: Array<{
    allocationSubjectKey: string;
    quantity: string;
    unit: string;
    sourceEvidenceRef: string;
  }> = [];
  const assignments: Record<string, { status: 'unique'; clientId: string }> = {};

  for (let i = 1; i <= initialSeatsA; i++) {
    const key = `clientA-user-${opts.suffix}-${i}`;
    subjects.push({
      allocationSubjectKey: key,
      quantity: '1.000000',
      unit: 'seat',
      sourceEvidenceRef: `assign-a-${opts.suffix}-${i}`,
    });
    assignments[key] = { status: 'unique', clientId: clientAId };
  }
  for (let i = 1; i <= initialSeatsB; i++) {
    const key = `clientB-user-${opts.suffix}-${i}`;
    subjects.push({
      allocationSubjectKey: key,
      quantity: '1.000000',
      unit: 'seat',
      sourceEvidenceRef: `assign-b-${opts.suffix}-${i}`,
    });
    assignments[key] = { status: 'unique', clientId: clientBId };
  }

  await applyIdentityPartitionResolver(conn, tenantId, {
    poolSubjectMappingId: poolMapping.subject_mapping_id,
    effectiveAt: '2026-01-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-01-01T00:00:00.000Z',
    subjects,
    resolver: makePartitionResolver(assignments),
  });

  // Optional 20% target margin pricing policy published onto the contract item
  let policyId: string | null = null;
  let policyVersionId: string | null = null;
  let pricingDecisionId: string | null = null;
  let pricingPublicationId: string | null = null;
  if (opts.withPricingPolicy !== false && costCurrency === 'USD') {
    const { policy } = await createPricingPolicy(conn, tenantId, {
      policyKey: `margin-20-${opts.suffix}`,
      policyName: `20% Target Margin ${opts.suffix}`,
    });
    policyId = policy.policy_id;
    const version = await createPricingPolicyVersion(conn, tenantId, {
      policyId: policy.policy_id,
      pricingMode: 'target_margin',
      rateDecimal: '0.200000',
      currencyCode: 'USD',
      unitOfMeasure: 'seat',
      costAuthorityPolicy: 'provider_api',
      repricingTiming: 'next_service_period_boundary',
      effectiveStart: '2025-12-01T00:00:00.000Z',
    });
    policyVersionId = version.policy_version_id;

    await assignContractItemPricingPolicy(conn, tenantId, {
      clientContractId,
      contractLineId,
      serviceId,
      configId,
      pricingOverrideMode: 'policy',
      policyId: policy.policy_id,
      supplierOfferId: offer.supplier_offer_id,
      costAuthorityPolicy: 'provider_api',
      effectiveStart: '2025-12-01T00:00:00.000Z',
    });

    const evalRes = await evaluateMarketplacePricing(conn, tenantId, {
      scopeKind: 'contract_item',
      clientContractId,
      contractLineId,
      serviceId,
      configId,
      targetCurrencyCode: 'USD',
      expectedUnitOfMeasure: 'seat',
      asOf: '2026-01-01T00:00:00.000Z',
      schedule: {
        servicePeriodBoundaries: ['2026-01-01', '2026-02-01'],
      },
      persist: true,
    });
    expect(evalRes.decision).not.toBeNull();
    pricingDecisionId = evalRes.decision?.decision_id ?? null;

    const pubRes = await applyContractItemPricingPublication(conn, tenantId, {
      clientContractId,
      contractLineId,
      serviceId,
      configId,
      targetCurrencyCode: 'USD',
      expectedUnitOfMeasure: 'seat',
      asOf: '2026-01-01T00:00:00.000Z',
      schedule: {
        servicePeriodBoundaries: ['2026-01-01', '2026-02-01'],
      },
      authorization: {
        mode: 'manual_authorized',
        authorized: true,
        actorUserId: 'ops-s12',
      },
    });
    expect(pubRes.status).toBe('applied');
    if (pubRes.status === 'applied') {
      pricingPublicationId = pubRes.publication?.publication_id ?? null;
    }
  }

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

  return {
    tenantId,
    clientAId,
    clientBId,
    janCycleId,
    febCycleId,
    serviceId,
    unboundServiceId: unboundProduct.serviceId,
    vendorId,
    contractId,
    contractLineId,
    configId,
    unboundLineId,
    unboundConfigId,
    clientContractId,
    bindingId: binding.binding_id,
    offerId: offer.supplier_offer_id,
    initialCostEntryId: initialCost.entry.cost_entry_id,
    initialObservationId: initialObs.row!.observation_id,
    poolMappingId: poolMapping.subject_mapping_id,
    subMappingId: subMapping.subject_mapping_id,
    procConnId: procConn.connection_id,
    consConnId: consConn.connection_id,
    procSourceId: procSource.source_id,
    consSourceId: consSource.source_id,
    poolIdentityId: poolIdentity.identity_id,
    subIdentityId: subIdentity.identity_id,
    policyId,
    policyVersionId,
    pricingDecisionId,
    pricingPublicationId,
  };
}

async function createDraftInvoiceWithSnapshot(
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
    description?: string;
    billingProfileId?: string | null;
    capturedBy?: string | null;
  }
): Promise<{ invoiceId: string; baseChargeId: string }> {
  const invoiceId = randomUUID();
  const baseChargeId = randomUUID();
  const baseAmount = params.baseQuantity * params.unitRateCents;

  await conn.transaction(async (trx) => {
    await tenantDb(trx, tenant).table('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      invoice_number: `INV-S12-${invoiceId.slice(0, 8)}`,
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
      billing_profile_id: params.billingProfileId ?? null,
      currency_code: 'USD',
      is_manual: false,
    });

    await tenantDb(trx, tenant).table('invoice_charges').insert({
      tenant,
      item_id: baseChargeId,
      invoice_id: invoiceId,
      service_id: params.serviceId,
      client_contract_id: params.clientContractId,
      description: params.description ?? 'Microsoft 365 Business Premium (Monthly)',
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

    // Trigger BillingEngine.recalculateInvoice which reconciles adjustments and
    // persists/refreshes the draft marketplace evidence snapshot via the bridge.
    const engine = BillingEngine.forTransaction(trx, tenant);
    await engine.recalculateInvoice(invoiceId, trx, tenant);
  });

  return { invoiceId, baseChargeId };
}

describeDb('T012 — Invoice Licence Evidence Snapshots & Authorized Projections (S12 F026, F027)', () => {
  beforeAll(async () => {
    process.env.EDITION = 'enterprise';
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();

    const admin = await createAdminKnex('postgres', 2);
    try {
      await ensureTestAppRole(admin);
      await admin.raw(`CREATE DATABASE "${databaseName}"`);
    } finally {
      await admin.destroy();
    }

    db = await createAdminKnex(databaseName, 12);
    activeGenerationContext.db = db;
    await db.migrate.latest();
  }, 180_000);

  afterAll(async () => {
    if (db) {
      await db.destroy();
    }
    const admin = await createAdminKnex('postgres', 2);
    try {
      await admin.raw(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
        [databaseName]
      );
      await admin.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.destroy();
    }
    if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('passes populated-DB migration down -> up roundtrip and enforces cross-tenant FK (23503) & CHECK (23514) constraints', async () => {
    // 1. Roll back S12 migration on a live DB, seed baseline invoice data, migrate up, down, up.
    await db.migrate.down({ name: S12_MIGRATION_FILE });
    expect(await db.schema.hasTable('marketplace_invoice_evidence_snapshots')).toBe(false);
    expect(await db.schema.hasTable('marketplace_invoice_evidence_snapshot_segments')).toBe(false);

    const tenantA = await createTenant(db, 'Migration Tenant A');
    const tenantB = await createTenant(db, 'Migration Tenant B');
    const clientA = await createClient(db, tenantA, 'Mig Client A');
    const clientB = await createClient(db, tenantB, 'Mig Client B');
    const invAId = randomUUID();
    await tenantDb(db, tenantA).table('invoices').insert({
      tenant: tenantA,
      invoice_id: invAId,
      invoice_number: `INV-MIG-${invAId.slice(0, 6)}`,
      invoice_date: '2026-02-01T00:00:00.000Z',
      due_date: '2026-02-01T00:00:00.000Z',
      subtotal: 1000,
      tax: 0,
      total_amount: 1000,
      status: 'draft',
      client_id: clientA,
      currency_code: 'USD',
      is_manual: false,
    });

    await db.migrate.up({ name: S12_MIGRATION_FILE });
    expect(await db.schema.hasTable('marketplace_invoice_evidence_snapshots')).toBe(true);
    expect(await db.schema.hasTable('marketplace_invoice_evidence_snapshot_segments')).toBe(true);

    // Cross-tenant FK rejection (23503): Tenant B referencing Tenant A's invoice_id
    await expect(
      tenantDb(db, tenantB).table('marketplace_invoice_evidence_snapshots').insert({
        tenant: tenantB,
        invoice_id: invAId,
        client_id: clientB,
        invoice_status: 'draft',
        snapshot_status: 'draft',
        currency_code: 'USD',
        currency_fraction_digits: 2,
        version_token: 'sha256:t',
        source_version: 'sha256:s',
        policy_version: 'sha256:p',
        draft_state_version: 'sha256:d',
        contract_revision_version: 'sha256:c',
      })
    ).rejects.toMatchObject({ code: '23503' });

    // CHECK invariant rejection (23514): finalized snapshot without finalized_at
    await expect(
      tenantDb(db, tenantA).table('marketplace_invoice_evidence_snapshots').insert({
        tenant: tenantA,
        invoice_id: invAId,
        client_id: clientA,
        invoice_status: 'sent',
        snapshot_status: 'finalized',
        finalized_at: null,
        currency_code: 'USD',
        currency_fraction_digits: 2,
        version_token: 'sha256:t',
        source_version: 'sha256:s',
        policy_version: 'sha256:p',
        draft_state_version: 'sha256:d',
        contract_revision_version: 'sha256:c',
      })
    ).rejects.toMatchObject({ code: '23514' });

    // Clean down -> up roundtrip
    await db.migrate.down({ name: S12_MIGRATION_FILE });
    expect(await db.schema.hasTable('marketplace_invoice_evidence_snapshots')).toBe(false);
    await db.migrate.up({ name: S12_MIGRATION_FILE });
    expect(await db.schema.hasTable('marketplace_invoice_evidence_snapshots')).toBe(true);
    expect(await db.schema.hasTable('marketplace_invoice_evidence_snapshot_segments')).toBe(true);
  }, 60_000);

  it('captures draft snapshot, refreshes on mid-period seat transfer, deletes cleanly with draft, seals at finalize, and stays 100% immutable across subsequent source/cost/policy/product/contract mutations', async () => {
    const scenario = await seedFullMarketplaceScenario(db, {
      suffix: 'immut',
      initialSeatsClientA: 10,
      initialSeatsClientB: 5,
      unitRateCents: 10000,
    });
    const auth = await seedRbacAndPortalUsers(
      db,
      scenario.tenantId,
      scenario.clientAId,
      scenario.clientBId,
      'immut'
    );

    // 1. Draft generation & snapshot capture (10 seats @ $100 sell, $80 cost, 20% target margin)
    const { invoiceId } = await createDraftInvoiceWithSnapshot(db, scenario.tenantId, {
      clientId: scenario.clientAId,
      clientContractId: scenario.clientContractId,
      serviceId: scenario.serviceId,
      configId: scenario.configId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
      billingProfileId: auth.clientAProfile1Id,
      capturedBy: auth.billingOperator.user_id,
    });

    const draftSnap = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.billingOperator,
    });
    expect(draftSnap).not.toBeNull();
    expect(draftSnap!.snapshotStatus).toBe('draft');
    expect(draftSnap!.finalizedAt).toBeNull();
    expect(draftSnap!.segments).toHaveLength(1);
    expect(draftSnap!.segments[0]).toMatchObject({
      segmentKind: 'recurring',
      segmentStart: '2026-01-01',
      segmentEnd: '2026-02-01',
      quantity: '10.000000',
      productName: 'Microsoft 365 Business Premium immut',
      productSku: 'M365-BP-IMMUT',
      unitOfMeasure: 'seat',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellUnitRateDecimal: '100.000000',
      sellNetAmountMinorUnits: 100000,
      pricingMode: 'target_margin',
      precedenceSource: 'contract_item_override',
      policyId: scenario.policyId,
      policyVersionId: scenario.policyVersionId,
      policyVersionNumber: 1,
      rateDecimal: '0.200000',
      pricingDecisionId: scenario.pricingDecisionId,
      pricingPublicationId: scenario.pricingPublicationId,
      supplierOfferId: scenario.offerId,
      costEntryId: scenario.initialCostEntryId,
      costSourceKind: 'provider_api',
      costFinality: 'final',
      costCurrencyCode: 'USD',
      costUnitRate: '80.000000',
      costTotalAmount: '800.000000',
      marginAmountMinorUnits: 20000,
      marginRateDecimal: '0.200000',
      marginStatus: 'computed',
      isProrated: false,
      coveredDays: 31,
      periodDays: 31,
      prorationFactor: '1.000000',
    });
    // Client A's 10 shares recorded; zero Client B shares!
    expect(draftSnap!.segments[0].shareIds).toHaveLength(10);
    expect(draftSnap!.segments[0].observationIds).toContain(scenario.initialObservationId);

    // 2. Apply mid-period seat transfer (+2 seats from pool to Client A on 2026-01-17)
    await applyIdentityPartitionResolver(db, scenario.tenantId, {
      poolSubjectMappingId: scenario.poolMappingId,
      effectiveAt: '2026-01-17T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-17T01:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: 'clientA-user-immut-11',
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: 'assign-a-immut-11',
        },
        {
          allocationSubjectKey: 'clientA-user-immut-12',
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: 'assign-a-immut-12',
        },
      ],
      resolver: makePartitionResolver({
        'clientA-user-immut-11': { status: 'unique', clientId: scenario.clientAId },
        'clientA-user-immut-12': { status: 'unique', clientId: scenario.clientAId },
      }),
    });

    const qtyApply = await applyMarketplaceContractItemQuantity(db, scenario.tenantId, {
      bindingId: scenario.bindingId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      asOf: '2026-01-31T23:59:59.000Z',
      asOfNow: '2026-01-31T23:59:59.000Z',
      recalculateSettledDrafts: false,
      actorUserId: auth.billingOperator.user_id,
    });
    expect(qtyApply.status).toBe('applied');

    // Recalculate editable draft -> reconciles mid-period true-up & refreshes draft snapshot
    await db.transaction(async (trx) => {
      const engine = BillingEngine.forTransaction(trx, scenario.tenantId);
      await engine.recalculateInvoice(invoiceId, trx, scenario.tenantId);
    });

    const refreshedDraftSnap = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.billingOperator,
    });
    expect(refreshedDraftSnap).not.toBeNull();
    expect(refreshedDraftSnap!.snapshotStatus).toBe('draft');
    expect(refreshedDraftSnap!.segments).toHaveLength(2);
    expect(refreshedDraftSnap!.segments[0].segmentKind).toBe('recurring');
    expect(refreshedDraftSnap!.segments[1]).toMatchObject({
      segmentKind: 'contract_change',
      segmentStart: '2026-01-17',
      segmentEnd: '2026-02-01',
      quantity: '12.000000',
      priorQuantity: '10.000000',
      quantityDelta: '2.000000',
      isProrated: true,
      coveredDays: 15,
      periodDays: 31,
      prorationFactor: '0.483871',
      sellUnitRateMinorUnits: 10000,
      costUnitRate: '80.000000',
      marginStatus: 'computed',
    });
    expect(refreshedDraftSnap!.segments[1].settledAdjustmentId).toBeTruthy();

    // 3. Verify editable draft deletion cleans up draft snapshot cleanly (no FK violation)
    const { invoiceId: disposableDraftId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.serviceId,
        configId: scenario.configId,
        periodStart: '2026-02-01',
        periodEnd: '2026-03-01',
        periodEndInclusive: '2026-02-28',
        baseQuantity: 12,
        unitRateCents: 10000,
      }
    );
    const beforeDeleteSnap = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: disposableDraftId })
      .first();
    expect(beforeDeleteSnap).toBeTruthy();

    // Clear canonical recurring detail rows' protection if needed by deleting an unfinalized draft
    // with no linked recurring service period: deleteInvoiceWithKnex checks canonical recurring
    // details only when !hasLinkedRecurringServicePeriods, so link a draft recurring_service_period
    // or remove detail rows? Actually let's check: create a draft linked to a recurring_service_period!
    const rspId = randomUUID();
    await tenantDb(db, scenario.tenantId).table('recurring_service_periods').insert({
      tenant: scenario.tenantId,
      record_id: rspId,
      schedule_key: `client:${scenario.clientAId}:line:${scenario.contractLineId}`,
      period_key: '2026-02-01..2026-03-01',
      revision: 1,
      obligation_id: scenario.contractLineId,
      charge_family: 'fixed',
      cadence_owner: 'client',
      due_position: 'advance',
      lifecycle_state: 'billed',
      service_period_start: '2026-02-01',
      service_period_end: '2026-03-01',
      invoice_window_start: '2026-02-01',
      invoice_window_end: '2026-03-01',
      provenance_kind: 'generated',
      source_rule_version: 'v1',
      invoice_id: disposableDraftId,
      invoice_linked_at: '2026-02-01T00:00:00.000Z',
    });
    const delRes = await deleteInvoiceWithKnex(
      db,
      scenario.tenantId,
      disposableDraftId,
      auth.billingOperator.user_id,
      { requireDraft: true }
    );
    expect(delRes.deleted).toBe(true);
    const afterDeleteSnap = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: disposableDraftId })
      .first();
    expect(afterDeleteSnap).toBeUndefined();

    // 4. Finalize Client A's January invoice via finalizeInvoiceWithKnex -> seals snapshot!
    const preFinalizeStamp = await computeMarketplaceBoundInvoiceVersionStamp(
      db,
      scenario.tenantId,
      { invoiceId }
    );
    expect(preFinalizeStamp.hasBoundItems).toBe(true);
    expect(preFinalizeStamp.stamp).not.toBeNull();

    await finalizeInvoiceWithKnex(invoiceId, db, scenario.tenantId, auth.billingOperator.user_id, {
      internalValidation: true,
      finalizedAt: '2026-02-01T12:00:00.000Z',
      marketplaceVersionExpectation: {
        versionToken: preFinalizeStamp.stamp!.versionToken,
      },
    });

    const sealedInternalBeforeMutations = await readInternalInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      { invoiceId, user: auth.billingOperator }
    );
    const sealedClientSafeBeforeMutations = await readClientSafeInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      { invoiceId, user: auth.portalClientA }
    );

    expect(sealedInternalBeforeMutations).not.toBeNull();
    expect(sealedInternalBeforeMutations!.snapshotStatus).toBe('finalized');
    expect(sealedInternalBeforeMutations!.finalizedAt).toBeTruthy();
    expect(sealedInternalBeforeMutations!.finalizedBy).toBe(auth.billingOperator.user_id);
    expect(sealedInternalBeforeMutations!.versionStamp.versionToken).toBe(
      preFinalizeStamp.stamp!.versionToken
    );
    expect(sealedInternalBeforeMutations!.segments).toHaveLength(2);
    expect(sealedClientSafeBeforeMutations).not.toBeNull();
    expect(sealedClientSafeBeforeMutations!.segments).toHaveLength(2);

    // 5. Mutate EVERY upstream dimension AFTER finalization:
    // 5a. New ingestion observation with different seat count
    await insertMarketplaceObservationDeduplicated(db, scenario.tenantId, {
      connectionId: scenario.procConnId,
      sourceId: scenario.procSourceId,
      identityId: scenario.subIdentityId,
      entityFamily: 'subscription_term',
      measure: 'purchased_seats',
      quantityValue: '99.000000',
      unit: 'seat',
      effectiveAt: '2026-01-20T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      sourceEvidenceRef: 'proc-ev-immut-post-finalize',
      sourceRevision: 'rev-post-finalize',
      contentFingerprint: 'fp-proc-immut-post-finalize',
      valueStatus: 'present',
      completeness: 'complete',
    });

    // 5b. Pool seat transfer away from Client A
    await applyIdentityPartitionResolver(db, scenario.tenantId, {
      poolSubjectMappingId: scenario.poolMappingId,
      effectiveAt: '2026-02-02T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: 'clientA-user-immut-1',
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: 'assign-post-finalize-transfer',
        },
      ],
      resolver: makePartitionResolver({
        'clientA-user-immut-1': { status: 'unique', clientId: scenario.clientBId },
      }),
    });

    // 5c. Supplier cost change ($80 -> $95)
    await recordSupplierOfferCost(db, scenario.tenantId, {
      supplierOfferId: scenario.offerId,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '95.000000',
      currencyCode: 'USD',
      unit: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      sourceEvidenceRef: 'distributor-secret-cost-immut-post',
      contentFingerprint: 'fp-cost-s12-immut-post',
    });

    // 5d. New pricing policy version (20% -> 35% target margin) + new evaluation
    await createPricingPolicyVersion(db, scenario.tenantId, {
      policyId: scenario.policyId!,
      pricingMode: 'target_margin',
      rateDecimal: '0.350000',
      currencyCode: 'USD',
      unitOfMeasure: 'seat',
      costAuthorityPolicy: 'provider_api',
      repricingTiming: 'next_service_period_boundary',
      effectiveStart: '2026-01-01T00:00:00.000Z',
    });

    // 5e. Product rename & SKU edit in service_catalog
    await tenantDb(db, scenario.tenantId)
      .table('service_catalog')
      .where({ service_id: scenario.serviceId })
      .update({
        service_name: 'RENAMED PRODUCT AFTER FINALIZE',
        sku: 'RENAMED-SKU-999',
        unit_of_measure: 'license_unit',
      });

    // 5f. Contract revision change for next boundary
    await db.transaction(async (trx) => {
      await scheduleRecurringUnitRevisionInTransaction({
        trx,
        tenant: scenario.tenantId,
        contractLineId: scenario.contractLineId,
        serviceId: scenario.serviceId,
        configId: scenario.configId,
        clientContractId: scenario.clientContractId,
        effectivePeriodStart: '2026-03-01',
        quantity: 25,
        pricePolicy: 'override',
        unitRateCents: 15000,
        allowMidPeriod: false,
        expectedVersion: null,
        actorUserId: auth.billingOperator.user_id,
      });
    });

    // 5g. Attempting draft capture or recalculation against finalized invoice must be a strict no-op
    const retryCapture = await captureDraftInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
    });
    expect(retryCapture.action).toBe('preserved_finalized');
    await db.transaction(async (trx) => {
      const engine = BillingEngine.forTransaction(trx, scenario.tenantId);
      await engine.recalculateInvoice(invoiceId, trx, scenario.tenantId);
    });

    // 6. Re-read BOTH internal and client-safe projections and assert exact frozen equality!
    const sealedInternalAfterMutations = await readInternalInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      { invoiceId, user: auth.billingOperator }
    );
    const sealedClientSafeAfterMutations = await readClientSafeInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      { invoiceId, user: auth.portalClientA }
    );

    expect(sealedInternalAfterMutations).toEqual(sealedInternalBeforeMutations);
    expect(sealedClientSafeAfterMutations).toEqual(sealedClientSafeBeforeMutations);

    // Explicit sanity checks on frozen values
    expect(sealedInternalAfterMutations!.segments[0].productName).toBe(
      'Microsoft 365 Business Premium immut'
    );
    expect(sealedInternalAfterMutations!.segments[0].productSku).toBe('M365-BP-IMMUT');
    expect(sealedInternalAfterMutations!.segments[0].costUnitRate).toBe('80.000000');
    expect(sealedInternalAfterMutations!.segments[0].policyVersionNumber).toBe(1);
    expect(sealedInternalAfterMutations!.segments[0].rateDecimal).toBe('0.200000');
    expect(sealedClientSafeAfterMutations!.segments[0].productName).toBe(
      'Microsoft 365 Business Premium immut'
    );
    expect(sealedClientSafeAfterMutations!.segments[0].productSku).toBe('M365-BP-IMMUT');
  }, 60_000);

  it('enforces internal RBAC/client-scope, client-portal isolation, billing-profile scope, draft denial, cross-tenant denial, and zero wholesale leakage', async () => {
    const scenario = await seedFullMarketplaceScenario(db, {
      suffix: 'authz',
      initialSeatsClientA: 10,
      initialSeatsClientB: 5,
      unitRateCents: 10000,
    });
    const auth = await seedRbacAndPortalUsers(
      db,
      scenario.tenantId,
      scenario.clientAId,
      scenario.clientBId,
      'authz'
    );

    // Create Tenant 2 + authorized users for cross-tenant checks
    const tenant2Id = await createTenant(db, 'S12 Tenant 2');
    const tenant2Client = await createClient(db, tenant2Id, 'Tenant2 Client');
    const tenant2Auth = await seedRbacAndPortalUsers(
      db,
      tenant2Id,
      tenant2Client,
      tenant2Client,
      't2'
    );

    // Create Draft invoice (Jan) and Finalized invoice (Feb) for Client A on Profile 1
    const { invoiceId: draftInvoiceId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.serviceId,
        configId: scenario.configId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 10,
        unitRateCents: 10000,
        billingProfileId: auth.clientAProfile1Id,
      }
    );

    const { invoiceId: finalizedInvoiceId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.serviceId,
        configId: scenario.configId,
        periodStart: '2026-02-01',
        periodEnd: '2026-03-01',
        periodEndInclusive: '2026-02-28',
        baseQuantity: 10,
        unitRateCents: 10000,
        billingProfileId: auth.clientAProfile1Id,
      }
    );
    await finalizeInvoiceWithKnex(
      finalizedInvoiceId,
      db,
      scenario.tenantId,
      auth.billingOperator.user_id,
      {
        internalValidation: true,
        finalizedAt: '2026-03-01T09:00:00.000Z',
      }
    );

    // 1. Billing operator reads BOTH draft and finalized internal projections
    const opDraft = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId: draftInvoiceId,
      user: auth.billingOperator,
    });
    expect(opDraft?.snapshotStatus).toBe('draft');
    expect(opDraft?.segments[0].costUnitRate).toBe('80.000000');

    const opFinal = await readInternalInvoiceMarketplaceEvidenceSnapshotBridge(
      db,
      scenario.tenantId,
      {
        invoiceId: finalizedInvoiceId,
        user: auth.billingOperator,
      }
    );
    expect(opFinal).not.toBeNull();
    expect((opFinal as { snapshotStatus?: string }).snapshotStatus).toBe('finalized');

    // Internal caller requesting client-safe projection on finalized invoice succeeds
    const opClientSafeFinal = await readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId: finalizedInvoiceId,
      user: auth.billingOperator,
    });
    expect(opClientSafeFinal).not.toBeNull();

    // Internal caller requesting client-safe projection on draft is denied unless explicit preview flag
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: draftInvoiceId,
        user: auth.billingOperator,
      })
    ).rejects.toMatchObject({ code: 'not_finalized' });

    const opClientSafeDraftPreview = await readClientSafeInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      {
        invoiceId: draftInvoiceId,
        user: auth.billingOperator,
        allowDraftPreviewForInternal: true,
      }
    );
    expect(opClientSafeDraftPreview).not.toBeNull();

    // 2. Unauthorized internal user (no billing:read) is denied on both projections
    await expect(
      readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.unauthorizedInternal,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.unauthorizedInternal,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 3. Co-managed / client-scoped internal user restricted to Client B is denied reading Client A's invoice
    await expect(
      readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.coManagedScopedToClientB,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.coManagedScopedToClientB,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 4. Portal Client A reads client-safe projection of Client A's finalized invoice
    const portalAClientSafe = await readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(
      db,
      scenario.tenantId,
      {
        invoiceId: finalizedInvoiceId,
        user: auth.portalClientA,
      }
    );
    expect(portalAClientSafe).not.toBeNull();
    expect(Object.keys(portalAClientSafe!).sort()).toEqual(
      [...CLIENT_SAFE_SNAPSHOT_HEADER_KEYS].sort()
    );
    expect(portalAClientSafe!.segments).toHaveLength(1);
    expect(Object.keys(portalAClientSafe!.segments[0]).sort()).toEqual(
      [...CLIENT_SAFE_SNAPSHOT_SEGMENT_KEYS].sort()
    );
    expect(portalAClientSafe!.segments[0]).toMatchObject({
      productName: 'Microsoft 365 Business Premium authz',
      productSku: 'M365-BP-AUTHZ',
      unitOfMeasure: 'seat',
      segmentStart: '2026-02-01',
      segmentEnd: '2026-03-01',
      quantity: '10.000000',
      isProrated: false,
      coveredDays: 28,
      periodDays: 28,
      segmentKind: 'recurring',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 100000,
      currencyCode: 'USD',
    });

    // Recursively assert ZERO wholesale/cost/margin/policy/internal/other-client leakage
    const allKeys = Array.from(collectAllKeys(portalAClientSafe));
    const forbiddenKeyPattern =
      /cost|margin|markup|supplier|offer|vendor|distributor|policy|decision|publication|binding|observation|share|evidence|version|snapshot|tenant|clientId|rateDecimal|residual|authority|^measure$|revision|adjustment/i;
    for (const key of allKeys) {
      expect(key).not.toMatch(forbiddenKeyPattern);
    }
    const serialized = JSON.stringify(portalAClientSafe);
    for (const forbiddenNeedle of [
      '80.000000',
      '800.000000',
      '20000',
      '0.200000',
      'Secret Distributor',
      'Distributor Secret Offer',
      'distributor-secret-cost',
      'clientB-user',
      scenario.offerId,
      scenario.bindingId,
      scenario.policyId!,
      scenario.clientBId,
      scenario.tenantId,
    ]) {
      expect(serialized).not.toContain(forbiddenNeedle);
    }

    // 5. Portal Client A is unconditionally denied internal projection
    await expect(
      readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.portalClientA,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 6. Portal Client A is denied reading draft invoice (even if passing allowDraftPreviewForInternal!)
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: draftInvoiceId,
        user: auth.portalClientA,
        allowDraftPreviewForInternal: true,
      })
    ).rejects.toMatchObject({ code: 'not_finalized' });

    // 7. Portal Client A without billing:read permission is denied
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.portalClientANoBillingPerm,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 8. Portal Client A restricted to Profile 2 is denied Profile 1 finalized invoice
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.portalClientARestrictedProfile2,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 9. Portal Client B is denied reading Portal Client A's finalized invoice
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: auth.portalClientB,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 10. Cross-tenant reads are denied (both passing Tenant 1 with Tenant 2 actor, and querying from Tenant 2)
    await expect(
      readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: tenant2Auth.billingOperator,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: finalizedInvoiceId,
        user: tenant2Auth.portalClientA,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Querying from Tenant 2's own context sees zero rows from Tenant 1
    expect(
      await readInternalInvoiceEvidenceSnapshot(db, tenant2Id, {
        invoiceId: finalizedInvoiceId,
        user: tenant2Auth.billingOperator,
      })
    ).toBeNull();
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, tenant2Id, {
        invoiceId: finalizedInvoiceId,
        user: tenant2Auth.portalClientA,
      })
    ).rejects.toMatchObject({ code: 'forbidden' });
  }, 60_000);

  it('keeps unbound invoices unaffected (zero rows, null reads) and preserves currency_mismatch without inferring FX rates', async () => {
    // 1. Scenario with EUR wholesale cost vs USD sell invoice -> currency_mismatch, zero FX inference
    const scenario = await seedFullMarketplaceScenario(db, {
      suffix: 'fxfree',
      costCurrency: 'EUR',
      costUnitRate: '75.000000',
      initialSeatsClientA: 6,
      unitRateCents: 10000,
      withPricingPolicy: false,
    });
    const auth = await seedRbacAndPortalUsers(
      db,
      scenario.tenantId,
      scenario.clientAId,
      scenario.clientBId,
      'fxfree'
    );

    const { invoiceId: boundFxInvoiceId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.serviceId,
        configId: scenario.configId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 6,
        unitRateCents: 10000,
      }
    );

    const fxSnap = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId: boundFxInvoiceId,
      user: auth.billingOperator,
    });
    expect(fxSnap).not.toBeNull();
    expect(fxSnap!.segments).toHaveLength(1);
    expect(fxSnap!.segments[0]).toMatchObject({
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 60000,
      costCurrencyCode: 'EUR',
      costUnitRate: '75.000000',
      costTotalAmount: '450.000000',
      marginStatus: 'currency_mismatch',
      marginAmountMinorUnits: null,
      marginRateDecimal: null,
    });

    // 2. Unbound invoice: zero snapshot rows on generation, recalculation, finalization, and null reads
    const { invoiceId: unboundInvoiceId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.unboundServiceId,
        configId: scenario.unboundConfigId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 5,
        unitRateCents: 5000,
      }
    );

    await finalizeInvoiceWithKnex(
      unboundInvoiceId,
      db,
      scenario.tenantId,
      auth.billingOperator.user_id,
      {
        internalValidation: true,
        finalizedAt: '2026-02-01T10:00:00.000Z',
      }
    );

    const unboundRows = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: unboundInvoiceId });
    expect(unboundRows).toHaveLength(0);

    expect(
      await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: unboundInvoiceId,
        user: auth.billingOperator,
      })
    ).toBeNull();
    expect(
      await readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: unboundInvoiceId,
        user: auth.portalClientA,
      })
    ).toBeNull();

    // Verify MarketplaceInvoiceEvidenceSnapshotError is thrown on unauthorized actor
    await expect(
      readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId: boundFxInvoiceId,
        user: { user_id: '' },
      })
    ).rejects.toBeInstanceOf(MarketplaceInvoiceEvidenceSnapshotError);
  }, 60_000);

  it('persists draft marketplace evidence snapshot header and prorated segments atomically during createInvoiceFromBillingResultImpl and seals the same snapshot on finalize', async () => {
    const suffix = 'genpath';
    const scenario = await seedFullMarketplaceScenario(db, {
      suffix,
      initialSeatsClientA: 10,
      initialSeatsClientB: 5,
      unitRateCents: 10000,
    });
    const auth = await seedRbacAndPortalUsers(
      db,
      scenario.tenantId,
      scenario.clientAId,
      scenario.clientBId,
      suffix
    );

    // Seed default tax region for Client A so createInvoiceFromBillingResultImpl passes tax setup
    await setupClientTaxConfiguration(
      { db, tenantId: scenario.tenantId, clientId: scenario.clientAId } as any,
      {
        regionCode: 'US-TX',
        regionName: 'Texas',
        taxPercentage: 0,
        clientId: scenario.clientAId,
      }
    );

    // Apply a mid-period seat transfer (+2 seats from pool to Client A on 2026-01-17) BEFORE invoice
    // generation so createInvoiceFromBillingResultImpl reconciles the prorated contract_change
    // true-up and snapshots BOTH the full-period recurring segment and the prorated mid-period
    // segment inside the same generation transaction.
    await applyIdentityPartitionResolver(db, scenario.tenantId, {
      poolSubjectMappingId: scenario.poolMappingId,
      effectiveAt: '2026-01-17T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-01-17T01:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: `clientA-user-${suffix}-11`,
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: `assign-a-${suffix}-11`,
        },
        {
          allocationSubjectKey: `clientA-user-${suffix}-12`,
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: `assign-a-${suffix}-12`,
        },
      ],
      resolver: makePartitionResolver({
        [`clientA-user-${suffix}-11`]: { status: 'unique', clientId: scenario.clientAId },
        [`clientA-user-${suffix}-12`]: { status: 'unique', clientId: scenario.clientAId },
      }),
    });

    const qtyApply = await applyMarketplaceContractItemQuantity(db, scenario.tenantId, {
      bindingId: scenario.bindingId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      asOf: '2026-01-31T23:59:59.000Z',
      asOfNow: '2026-01-31T23:59:59.000Z',
      recalculateSettledDrafts: false,
      actorUserId: auth.billingOperator.user_id,
    });
    expect(qtyApply.status).toBe('applied');

    // Seed real recurring_service_periods row for the bound fixed contract line
    const recurringPeriodRecordId = randomUUID();
    await tenantDb(db, scenario.tenantId).table('recurring_service_periods').insert({
      tenant: scenario.tenantId,
      record_id: recurringPeriodRecordId,
      schedule_key: `client:${scenario.clientAId}:line:${scenario.contractLineId}`,
      period_key: '2026-01-01..2026-02-01',
      revision: 1,
      obligation_id: scenario.contractLineId,
      charge_family: 'fixed',
      cadence_owner: 'client',
      due_position: 'advance',
      lifecycle_state: 'generated',
      service_period_start: '2026-01-01',
      service_period_end: '2026-02-01',
      invoice_window_start: '2026-01-01',
      invoice_window_end: '2026-02-01',
      provenance_kind: 'generated',
      source_rule_version: 'v1',
      invoice_id: null,
      invoice_charge_detail_id: null,
      invoice_linked_at: null,
    });

    // Compute real IBillingResult via BillingEngine for the persisted recurring service period
    const billingResult = await db.transaction(async (trx) => {
      const engine = BillingEngine.forTransaction(trx, scenario.tenantId);
      return engine.calculateBilling(
        scenario.clientAId,
        '2026-01-01',
        '2026-02-01',
        scenario.janCycleId,
        {
          recurringTimingSelectionSource: 'persisted',
          recurringTimingSelections: {
            [scenario.contractLineId]: {
              line: {
                servicePeriodRecordId: recurringPeriodRecordId,
                duePosition: 'advance',
                servicePeriodStart: '2026-01-01',
                servicePeriodEnd: '2026-01-31',
                servicePeriodStartExclusive: '2026-01-01',
                servicePeriodEndExclusive: '2026-02-01',
                coverageRatio: 1,
              },
            },
          },
        }
      );
    });
    expect(
      billingResult.charges.some(
        (c) => c.type === 'fixed' && (c as { config_id?: string }).config_id === scenario.configId
      )
    ).toBe(true);

    // Execute real createInvoiceFromBillingResultImpl directly (no manual snapshot capture or recalculateInvoice)
    activeGenerationContext.tenant = scenario.tenantId;
    activeGenerationContext.user = auth.billingOperator;
    let generatedInvoice;
    try {
      generatedInvoice = await createInvoiceFromBillingResultImpl(
        auth.billingOperator,
        { tenant: scenario.tenantId },
        billingResult,
        scenario.clientAId,
        '2026-01-01',
        '2026-02-01',
        scenario.janCycleId,
        auth.billingOperator.user_id,
        {
          knex: db,
          invoiceDate: '2026-01-31',
          billingProfileId: auth.clientAProfile1Id,
        }
      );
    } finally {
      activeGenerationContext.tenant = '';
      activeGenerationContext.user = null;
    }

    const invoiceId = generatedInvoice.invoice_id;
    expect(invoiceId).toBeTruthy();

    // 1. Verify persisted invoice row in PostgreSQL is a draft
    const invoiceRow = await tenantDb(db, scenario.tenantId)
      .table('invoices')
      .where({ invoice_id: invoiceId })
      .first();
    expect(invoiceRow).toBeTruthy();
    expect(invoiceRow.status).toBe('draft');
    expect(invoiceRow.client_id).toBe(scenario.clientAId);
    expect(invoiceRow.currency_code).toBe('USD');
    expect(invoiceRow.invoice_number).toBeTruthy();

    // Verify recurring_service_periods row was linked by persistInvoiceCharges
    const linkedPeriod = await tenantDb(db, scenario.tenantId)
      .table('recurring_service_periods')
      .where({ record_id: recurringPeriodRecordId })
      .first();
    expect(linkedPeriod?.invoice_id).toBe(invoiceId);
    expect(linkedPeriod?.invoice_charge_detail_id).toBeTruthy();

    // 2. Directly inspect persisted snapshot header row in marketplace_invoice_evidence_snapshots
    const snapshotRows = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: invoiceId });
    expect(snapshotRows).toHaveLength(1);
    const headerRow = snapshotRows[0];

    const liveStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, scenario.tenantId, {
      invoiceId,
    });
    expect(liveStamp.hasBoundItems).toBe(true);
    expect(liveStamp.stamp).not.toBeNull();

    expect(headerRow).toMatchObject({
      tenant: scenario.tenantId,
      invoice_id: invoiceId,
      client_id: scenario.clientAId,
      invoice_number: invoiceRow.invoice_number,
      invoice_status: 'draft',
      snapshot_status: 'draft',
      currency_code: 'USD',
      currency_fraction_digits: 2,
      captured_by: auth.billingOperator.user_id,
      finalized_at: null,
      finalized_by: null,
      segment_count: 2,
      version_token: liveStamp.stamp!.versionToken,
      source_version: liveStamp.stamp!.components.sourceVersion,
      policy_version: liveStamp.stamp!.components.policyVersion,
      draft_state_version: liveStamp.stamp!.components.draftStateVersion,
      contract_revision_version: liveStamp.stamp!.components.contractRevisionVersion,
    });
    expect(headerRow.binding_ids).toEqual([scenario.bindingId]);
    expect(Number(headerRow.subtotal_minor_units)).toBe(Number(invoiceRow.subtotal));
    expect(Number(headerRow.tax_minor_units)).toBe(Number(invoiceRow.tax));
    expect(Number(headerRow.total_amount_minor_units)).toBe(Number(invoiceRow.total_amount));

    // 3. Directly inspect persisted per-segment rows in marketplace_invoice_evidence_snapshot_segments
    const segmentRows = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .segments()
      .where({ snapshot_id: headerRow.snapshot_id })
      .orderBy('segment_ordinal', 'asc');
    expect(segmentRows).toHaveLength(2);

    const normalizeDbDate = (val: unknown) =>
      val instanceof Date ? val.toISOString().slice(0, 10) : String(val).slice(0, 10);

    // Segment 0: full-period recurring charge (10 seats @ $100 sell, $80 cost, 20% target margin)
    const recurringSeg = segmentRows[0];
    expect(normalizeDbDate(recurringSeg.segment_start)).toBe('2026-01-01');
    expect(normalizeDbDate(recurringSeg.segment_end)).toBe('2026-02-01');
    expect(recurringSeg).toMatchObject({
      segment_ordinal: 0,
      segment_kind: 'recurring',
      quantity: '10.000000',
      prior_quantity: null,
      quantity_delta: null,
      service_id: scenario.serviceId,
      product_name: `Microsoft 365 Business Premium ${suffix}`,
      product_sku: `M365-BP-${suffix.toUpperCase()}`,
      unit_of_measure: 'seat',
      client_id: scenario.clientAId,
      client_contract_id: scenario.clientContractId,
      contract_line_id: scenario.contractLineId,
      config_id: scenario.configId,
      binding_id: scenario.bindingId,
      quantity_authority: 'assigned',
      measure: 'assigned_seats',
      sell_currency_code: 'USD',
      sell_unit_rate_decimal: '100.000000',
      pricing_mode: 'target_margin',
      precedence_source: 'contract_item_override',
      policy_id: scenario.policyId,
      policy_version_id: scenario.policyVersionId,
      policy_version_number: 1,
      rate_decimal: '0.200000',
      pricing_decision_id: scenario.pricingDecisionId,
      pricing_publication_id: scenario.pricingPublicationId,
      subject_mapping_id: scenario.poolMappingId,
      supplier_offer_id: scenario.offerId,
      cost_entry_id: scenario.initialCostEntryId,
      cost_source_kind: 'provider_api',
      cost_finality: 'final',
      cost_currency_code: 'USD',
      cost_unit_rate: '80.000000',
      cost_total_amount: '800.000000',
      margin_rate_decimal: '0.200000',
      margin_status: 'computed',
      is_prorated: false,
      covered_days: 31,
      period_days: 31,
      proration_factor: '1.000000',
      proration_basis: 'full_period',
    });
    expect(Number(recurringSeg.sell_unit_rate_minor_units)).toBe(10000);
    expect(Number(recurringSeg.sell_net_amount_minor_units)).toBe(100000);
    expect(Number(recurringSeg.margin_amount_minor_units)).toBe(20000);
    expect(recurringSeg.invoice_charge_item_id).toBeTruthy();
    expect(recurringSeg.invoice_charge_detail_id).toBe(linkedPeriod.invoice_charge_detail_id);
    expect(recurringSeg.observation_ids).toContain(scenario.initialObservationId);
    // All 12 Client A shares overlapping [2026-01-01, 2026-02-01) (10 initial + 2 transferred Jan 17); zero Client B shares
    expect(recurringSeg.share_ids).toHaveLength(12);

    // Segment 1: prorated mid-period contract_change (+2 seats on 2026-01-17, 15/31 days)
    const proratedSeg = segmentRows[1];
    expect(normalizeDbDate(proratedSeg.segment_start)).toBe('2026-01-17');
    expect(normalizeDbDate(proratedSeg.segment_end)).toBe('2026-02-01');
    expect(proratedSeg).toMatchObject({
      segment_ordinal: 1,
      segment_kind: 'contract_change',
      quantity: '12.000000',
      prior_quantity: '10.000000',
      quantity_delta: '2.000000',
      service_id: scenario.serviceId,
      product_name: `Microsoft 365 Business Premium ${suffix}`,
      product_sku: `M365-BP-${suffix.toUpperCase()}`,
      unit_of_measure: 'seat',
      client_id: scenario.clientAId,
      client_contract_id: scenario.clientContractId,
      contract_line_id: scenario.contractLineId,
      config_id: scenario.configId,
      binding_id: scenario.bindingId,
      sell_currency_code: 'USD',
      pricing_mode: 'target_margin',
      precedence_source: 'contract_item_override',
      policy_id: scenario.policyId,
      policy_version_id: scenario.policyVersionId,
      pricing_decision_id: scenario.pricingDecisionId,
      pricing_publication_id: scenario.pricingPublicationId,
      supplier_offer_id: scenario.offerId,
      cost_entry_id: scenario.initialCostEntryId,
      cost_currency_code: 'USD',
      cost_unit_rate: '80.000000',
      margin_status: 'computed',
      is_prorated: true,
      covered_days: 15,
      period_days: 31,
      proration_factor: '0.483871',
      proration_basis: 'daily_calendar',
    });
    expect(Number(proratedSeg.sell_unit_rate_minor_units)).toBe(10000);
    expect(Number(proratedSeg.sell_net_amount_minor_units)).toBeGreaterThan(0);
    expect(proratedSeg.invoice_charge_item_id).toBeTruthy();
    expect(proratedSeg.settled_adjustment_id).toBeTruthy();
    expect(proratedSeg.observation_ids).toContain(scenario.initialObservationId);
    expect(proratedSeg.share_ids).toHaveLength(12);

    // 4. Authorized internal read returns the persisted draft snapshot; portal client is denied until finalize
    const internalDraft = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.billingOperator,
    });
    expect(internalDraft).not.toBeNull();
    expect(internalDraft!.snapshotId).toBe(headerRow.snapshot_id);
    expect(internalDraft!.snapshotStatus).toBe('draft');
    expect(internalDraft!.capturedBy).toBe(auth.billingOperator.user_id);
    expect(internalDraft!.versionStamp).toEqual({
      versionToken: liveStamp.stamp!.versionToken,
      sourceVersion: liveStamp.stamp!.components.sourceVersion,
      policyVersion: liveStamp.stamp!.components.policyVersion,
      draftStateVersion: liveStamp.stamp!.components.draftStateVersion,
      contractRevisionVersion: liveStamp.stamp!.components.contractRevisionVersion,
    });
    expect(internalDraft!.segments).toHaveLength(2);
    expect(internalDraft!.segments[0]).toMatchObject({
      segmentKind: 'recurring',
      quantity: '10.000000',
      sellNetAmountMinorUnits: 100000,
      costTotalAmount: '800.000000',
      marginAmountMinorUnits: 20000,
      isProrated: false,
    });
    expect(internalDraft!.segments[1]).toMatchObject({
      segmentKind: 'contract_change',
      quantity: '12.000000',
      priorQuantity: '10.000000',
      quantityDelta: '2.000000',
      isProrated: true,
      coveredDays: 15,
      periodDays: 31,
      prorationFactor: '0.483871',
    });

    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId,
        user: auth.portalClientA,
      })
    ).rejects.toMatchObject({ code: 'not_finalized' });

    // 5. Finalizing seals the exact snapshot created by createInvoiceFromBillingResultImpl (no manual capture)
    await finalizeInvoiceWithKnex(invoiceId, db, scenario.tenantId, auth.billingOperator.user_id, {
      internalValidation: true,
      finalizedAt: '2026-02-01T12:00:00.000Z',
      marketplaceVersionExpectation: {
        versionToken: liveStamp.stamp!.versionToken,
      },
    });

    const sealedInternal = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.billingOperator,
    });
    expect(sealedInternal).not.toBeNull();
    expect(sealedInternal!.snapshotId).toBe(headerRow.snapshot_id);
    expect(sealedInternal!.snapshotStatus).toBe('finalized');
    expect(sealedInternal!.finalizedBy).toBe(auth.billingOperator.user_id);
    expect(sealedInternal!.versionStamp.versionToken).toBe(liveStamp.stamp!.versionToken);
    expect(sealedInternal!.segments).toHaveLength(2);

    const sealedPortal = await readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.portalClientA,
    });
    expect(sealedPortal).not.toBeNull();
    expect(sealedPortal!.segments).toHaveLength(2);
    expect(sealedPortal!.segments[0]).toMatchObject({
      segmentKind: 'recurring',
      quantity: '10.000000',
      isProrated: false,
      coveredDays: 31,
      periodDays: 31,
    });
    expect(sealedPortal!.segments[1]).toMatchObject({
      segmentKind: 'contract_change',
      quantity: '12.000000',
      isProrated: true,
      coveredDays: 15,
      periodDays: 31,
    });
  }, 60_000);

  it('rolls back invoice, charges, period linkage, and snapshot atomically when snapshot persistence fails inside createInvoiceFromBillingResultImpl', async () => {
    const suffix = 'genatom';
    const scenario = await seedFullMarketplaceScenario(db, {
      suffix,
      initialSeatsClientA: 10,
      initialSeatsClientB: 5,
      unitRateCents: 10000,
    });
    const auth = await seedRbacAndPortalUsers(
      db,
      scenario.tenantId,
      scenario.clientAId,
      scenario.clientBId,
      suffix
    );

    await setupClientTaxConfiguration(
      { db, tenantId: scenario.tenantId, clientId: scenario.clientAId } as any,
      {
        regionCode: 'US-TX',
        regionName: 'Texas',
        taxPercentage: 0,
        clientId: scenario.clientAId,
      }
    );

    const recurringPeriodRecordId = randomUUID();
    await tenantDb(db, scenario.tenantId).table('recurring_service_periods').insert({
      tenant: scenario.tenantId,
      record_id: recurringPeriodRecordId,
      schedule_key: `client:${scenario.clientAId}:line:${scenario.contractLineId}`,
      period_key: '2026-01-01..2026-02-01',
      revision: 1,
      obligation_id: scenario.contractLineId,
      charge_family: 'fixed',
      cadence_owner: 'client',
      due_position: 'advance',
      lifecycle_state: 'generated',
      service_period_start: '2026-01-01',
      service_period_end: '2026-02-01',
      invoice_window_start: '2026-01-01',
      invoice_window_end: '2026-02-01',
      provenance_kind: 'generated',
      source_rule_version: 'v1',
      invoice_id: null,
      invoice_charge_detail_id: null,
      invoice_linked_at: null,
    });

    const billingResult = await db.transaction(async (trx) => {
      const engine = BillingEngine.forTransaction(trx, scenario.tenantId);
      return engine.calculateBilling(
        scenario.clientAId,
        '2026-01-01',
        '2026-02-01',
        scenario.janCycleId,
        {
          recurringTimingSelectionSource: 'persisted',
          recurringTimingSelections: {
            [scenario.contractLineId]: {
              line: {
                servicePeriodRecordId: recurringPeriodRecordId,
                duePosition: 'advance',
                servicePeriodStart: '2026-01-01',
                servicePeriodEnd: '2026-01-31',
                servicePeriodStartExclusive: '2026-01-01',
                servicePeriodEndExclusive: '2026-02-01',
                coverageRatio: 1,
              },
            },
          },
        }
      );
    });

    // Install a tenant-scoped PostgreSQL trigger that aborts segment insertion inside
    // captureDraftInvoiceMarketplaceEvidenceSnapshotBridge AFTER invoice, charges, totals,
    // and the snapshot header row have already been inserted in persistInvoice's transaction.
    const triggerFnName = `fail_s12_snapshot_segment_${suffix}`;
    const triggerName = `trg_fail_s12_snapshot_segment_${suffix}`;
    await db.raw(`
      CREATE OR REPLACE FUNCTION ${triggerFnName}() RETURNS trigger AS $$
      BEGIN
        IF NEW.tenant = '${scenario.tenantId}'::uuid THEN
          RAISE EXCEPTION 'forced_snapshot_segment_failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.raw(`
      CREATE TRIGGER ${triggerName}
      BEFORE INSERT ON marketplace_invoice_evidence_snapshot_segments
      FOR EACH ROW EXECUTE FUNCTION ${triggerFnName}();
    `);

    activeGenerationContext.tenant = scenario.tenantId;
    activeGenerationContext.user = auth.billingOperator;
    try {
      await expect(
        createInvoiceFromBillingResultImpl(
          auth.billingOperator,
          { tenant: scenario.tenantId },
          billingResult,
          scenario.clientAId,
          '2026-01-01',
          '2026-02-01',
          scenario.janCycleId,
          auth.billingOperator.user_id,
          {
            knex: db,
            invoiceDate: '2026-01-31',
            billingProfileId: auth.clientAProfile1Id,
          }
        )
      ).rejects.toThrow('forced_snapshot_segment_failure');
    } finally {
      activeGenerationContext.tenant = '';
      activeGenerationContext.user = null;
      await db.raw(
        `DROP TRIGGER IF EXISTS ${triggerName} ON marketplace_invoice_evidence_snapshot_segments`
      );
      await db.raw(`DROP FUNCTION IF EXISTS ${triggerFnName}()`);
    }

    // Verify full transaction rollback: zero orphan invoice, charges, details, or snapshot rows
    const orphanInvoices = await tenantDb(db, scenario.tenantId).table('invoices');
    const orphanCharges = await tenantDb(db, scenario.tenantId).table('invoice_charges');
    const orphanDetails = await tenantDb(db, scenario.tenantId).table('invoice_charge_details');
    const orphanSnapshots = await marketplaceInvoiceEvidenceSnapshotTables(
      db,
      scenario.tenantId
    ).snapshots();
    const orphanSegments = await marketplaceInvoiceEvidenceSnapshotTables(
      db,
      scenario.tenantId
    ).segments();

    expect(orphanInvoices).toHaveLength(0);
    expect(orphanCharges).toHaveLength(0);
    expect(orphanDetails).toHaveLength(0);
    expect(orphanSnapshots).toHaveLength(0);
    expect(orphanSegments).toHaveLength(0);

    // And the recurring_service_periods row remains unclaimed for retry
    const unlinkedPeriod = await tenantDb(db, scenario.tenantId)
      .table('recurring_service_periods')
      .where({ record_id: recurringPeriodRecordId })
      .first();
    expect(unlinkedPeriod?.lifecycle_state).toBe('generated');
    expect(unlinkedPeriod?.invoice_id).toBeNull();
    expect(unlinkedPeriod?.invoice_charge_detail_id).toBeNull();
  }, 60_000);

  it('unlocks saved snapshot on unfinalizeInvoice so reopened drafts recalculate, re-finalize with updated breakdown, and stay immutable after re-finalization', async () => {
    const suffix = 'reopen';
    const scenario = await seedFullMarketplaceScenario(db, {
      suffix,
      initialSeatsClientA: 10,
      initialSeatsClientB: 5,
      unitRateCents: 10000,
      withPricingPolicy: false,
    });
    const auth = await seedRbacAndPortalUsers(
      db,
      scenario.tenantId,
      scenario.clientAId,
      scenario.clientBId,
      suffix
    );

    // 1. Create draft invoice and finalize it (10 seats @ $100 sell, $80 cost)
    const { invoiceId } = await createDraftInvoiceWithSnapshot(db, scenario.tenantId, {
      clientId: scenario.clientAId,
      clientContractId: scenario.clientContractId,
      serviceId: scenario.serviceId,
      configId: scenario.configId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      periodEndInclusive: '2026-01-31',
      baseQuantity: 10,
      unitRateCents: 10000,
      billingProfileId: auth.clientAProfile1Id,
      capturedBy: auth.billingOperator.user_id,
    });

    const initialStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, scenario.tenantId, {
      invoiceId,
    });
    expect(initialStamp.hasBoundItems).toBe(true);
    expect(initialStamp.stamp).not.toBeNull();

    const initialFinalizedAt = '2026-02-01T12:00:00.000Z';
    await finalizeInvoiceWithKnex(invoiceId, db, scenario.tenantId, auth.billingOperator.user_id, {
      internalValidation: true,
      finalizedAt: initialFinalizedAt,
      marketplaceVersionExpectation: {
        versionToken: initialStamp.stamp!.versionToken,
      },
    });

    const initialSealed = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.billingOperator,
    });
    expect(initialSealed).not.toBeNull();
    expect(initialSealed!.snapshotStatus).toBe('finalized');
    expect(initialSealed!.finalizedAt).toBe(initialFinalizedAt);
    expect(initialSealed!.totalAmountMinorUnits).toBe(100000);
    expect(initialSealed!.segments).toHaveLength(1);
    expect(initialSealed!.segments[0]).toMatchObject({
      segmentKind: 'recurring',
      quantity: '10.000000',
      costUnitRate: '80.000000',
      costTotalAmount: '800.000000',
      marginAmountMinorUnits: 20000,
    });

    // 2. While still finalized, direct unlock and direct draft-delete MUST reject with snapshot_immutable
    await expect(
      unfinalizeInvoiceEvidenceSnapshot(db, scenario.tenantId, { invoiceId })
    ).rejects.toMatchObject({ code: 'snapshot_immutable' });

    await expect(
      deleteDraftInvoiceEvidenceSnapshot(db, scenario.tenantId, invoiceId)
    ).rejects.toMatchObject({ code: 'snapshot_immutable' });

    // 3. Reopen the invoice via unfinalizeInvoice -> unlocks snapshot atomically back to 'draft'
    activeGenerationContext.tenant = scenario.tenantId;
    activeGenerationContext.user = auth.billingOperator;
    let reopenRes;
    try {
      reopenRes = await unfinalizeInvoice(invoiceId);
    } finally {
      activeGenerationContext.tenant = '';
      activeGenerationContext.user = null;
    }
    expect(reopenRes).toEqual({ success: true });

    const reopenedInvoiceRow = await tenantDb(db, scenario.tenantId)
      .table('invoices')
      .where({ invoice_id: invoiceId })
      .first();
    expect(reopenedInvoiceRow?.status).toBe('draft');
    expect(reopenedInvoiceRow?.finalized_at).toBeNull();

    const unlockedHeaderRow = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: invoiceId })
      .first();
    expect(unlockedHeaderRow).toMatchObject({
      snapshot_id: initialSealed!.snapshotId,
      snapshot_status: 'draft',
      invoice_status: 'draft',
      finalized_at: null,
      finalized_by: null,
    });

    // Idempotent second call when already draft returns 'already_draft'
    const idempotentUnlock = await unfinalizeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
    });
    expect(idempotentUnlock.action).toBe('already_draft');
    expect(idempotentUnlock.snapshot?.snapshotStatus).toBe('draft');
    expect(idempotentUnlock.snapshot?.segments).toHaveLength(1);

    // Client-portal and non-preview internal client-safe reads reject reopened draft with not_finalized
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId,
        user: auth.portalClientA,
      })
    ).rejects.toMatchObject({ code: 'not_finalized' });
    await expect(
      readClientSafeInvoiceEvidenceSnapshot(db, scenario.tenantId, {
        invoiceId,
        user: auth.billingOperator,
      })
    ).rejects.toMatchObject({ code: 'not_finalized' });

    // 4. Mutate upstream seats (+2 seats mid-period on 2026-01-17) & supplier cost ($80 -> $85) and recalculate draft
    await applyIdentityPartitionResolver(db, scenario.tenantId, {
      poolSubjectMappingId: scenario.poolMappingId,
      effectiveAt: '2026-01-17T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T00:00:00.000Z',
      subjects: [
        {
          allocationSubjectKey: `clientA-user-${suffix}-11`,
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: `assign-a-${suffix}-11`,
        },
        {
          allocationSubjectKey: `clientA-user-${suffix}-12`,
          quantity: '1.000000',
          unit: 'seat',
          sourceEvidenceRef: `assign-a-${suffix}-12`,
        },
      ],
      resolver: makePartitionResolver({
        [`clientA-user-${suffix}-11`]: { status: 'unique', clientId: scenario.clientAId },
        [`clientA-user-${suffix}-12`]: { status: 'unique', clientId: scenario.clientAId },
      }),
    });

    const qtyApply = await applyMarketplaceContractItemQuantity(db, scenario.tenantId, {
      bindingId: scenario.bindingId,
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      asOf: '2026-01-31T23:59:59.000Z',
      asOfNow: '2026-02-02T00:00:00.000Z',
      recalculateSettledDrafts: false,
      actorUserId: auth.billingOperator.user_id,
    });
    expect(qtyApply.status).toBe('applied');

    await recordSupplierOfferCost(db, scenario.tenantId, {
      supplierOfferId: scenario.offerId,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '85.000000',
      currencyCode: 'USD',
      unit: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-02T01:00:00.000Z',
      sourceEvidenceRef: `distributor-secret-cost-${suffix}-reopen`,
      contentFingerprint: `fp-cost-s12-${suffix}-reopen`,
    });

    await db.transaction(async (trx) => {
      const engine = BillingEngine.forTransaction(trx, scenario.tenantId);
      await engine.recalculateInvoice(invoiceId, trx, scenario.tenantId);
    });

    const refreshedDraft = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.billingOperator,
    });
    expect(refreshedDraft).not.toBeNull();
    expect(refreshedDraft!.snapshotStatus).toBe('draft');
    expect(refreshedDraft!.finalizedAt).toBeNull();
    expect(refreshedDraft!.totalAmountMinorUnits).toBeGreaterThan(
      initialSealed!.totalAmountMinorUnits
    );
    expect(refreshedDraft!.segments).toHaveLength(2);
    expect(refreshedDraft!.segments[0]).toMatchObject({
      segmentKind: 'recurring',
      quantity: '10.000000',
      costUnitRate: '85.000000',
      costTotalAmount: '850.000000',
      marginAmountMinorUnits: 15000,
    });
    expect(refreshedDraft!.segments[1]).toMatchObject({
      segmentKind: 'contract_change',
      segmentStart: '2026-01-17',
      segmentEnd: '2026-02-01',
      quantity: '12.000000',
      priorQuantity: '10.000000',
      quantityDelta: '2.000000',
      costUnitRate: '85.000000',
      isProrated: true,
      coveredDays: 15,
      periodDays: 31,
      marginStatus: 'computed',
    });

    // 5. Re-finalize -> snapshot re-seals with new breakdown, totals, version_token, and finalized_at
    const updatedStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, scenario.tenantId, {
      invoiceId,
    });
    expect(updatedStamp.hasBoundItems).toBe(true);
    expect(updatedStamp.stamp).not.toBeNull();
    expect(updatedStamp.stamp!.versionToken).not.toBe(initialStamp.stamp!.versionToken);

    const refinalizedAt = '2026-02-02T15:30:00.000Z';
    await finalizeInvoiceWithKnex(invoiceId, db, scenario.tenantId, auth.billingOperator.user_id, {
      internalValidation: true,
      finalizedAt: refinalizedAt,
      marketplaceVersionExpectation: {
        versionToken: updatedStamp.stamp!.versionToken,
      },
    });

    const refinalizedInternal = await readInternalInvoiceEvidenceSnapshot(db, scenario.tenantId, {
      invoiceId,
      user: auth.billingOperator,
    });
    expect(refinalizedInternal).not.toBeNull();
    expect(refinalizedInternal!.snapshotStatus).toBe('finalized');
    expect(refinalizedInternal!.finalizedAt).toBe(refinalizedAt);
    expect(refinalizedInternal!.finalizedBy).toBe(auth.billingOperator.user_id);
    expect(refinalizedInternal!.versionStamp.versionToken).toBe(updatedStamp.stamp!.versionToken);
    expect(refinalizedInternal!.versionStamp.versionToken).not.toBe(
      initialSealed!.versionStamp.versionToken
    );
    expect(refinalizedInternal!.totalAmountMinorUnits).toBe(
      refreshedDraft!.totalAmountMinorUnits
    );
    expect(refinalizedInternal!.segments).toHaveLength(2);
    expect(refinalizedInternal!.segments[0].costUnitRate).toBe('85.000000');
    expect(refinalizedInternal!.segments[1].quantityDelta).toBe('2.000000');

    // Post-re-finalization mutations must NOT alter the newly sealed snapshot
    await recordSupplierOfferCost(db, scenario.tenantId, {
      supplierOfferId: scenario.offerId,
      sourceKind: 'provider_api',
      finality: 'final',
      entryKind: 'unit_cost',
      unitCost: '99.000000',
      currencyCode: 'USD',
      unit: 'seat',
      effectiveStart: '2026-01-01T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-02-03T00:00:00.000Z',
      sourceEvidenceRef: `distributor-secret-cost-${suffix}-after-refinalize`,
      contentFingerprint: `fp-cost-s12-${suffix}-after-refinalize`,
    });
    await tenantDb(db, scenario.tenantId)
      .table('service_catalog')
      .where({ service_id: scenario.serviceId })
      .update({ service_name: 'POST-REFINALIZE-MUTATED-NAME' });

    const postRefinalizeCapture = await captureDraftInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      { invoiceId }
    );
    expect(postRefinalizeCapture.action).toBe('preserved_finalized');
    await expect(
      unfinalizeInvoiceEvidenceSnapshot(db, scenario.tenantId, { invoiceId })
    ).rejects.toMatchObject({ code: 'snapshot_immutable' });

    const refinalizedInternalAfter = await readInternalInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      { invoiceId, user: auth.billingOperator }
    );
    expect(refinalizedInternalAfter).toEqual(refinalizedInternal);

    // 6. Client-portal read returns the updated re-finalized breakdown with zero wholesale leakage
    const portalAfterRefinalize = await readClientSafeInvoiceEvidenceSnapshot(
      db,
      scenario.tenantId,
      { invoiceId, user: auth.portalClientA }
    );
    expect(portalAfterRefinalize).not.toBeNull();
    expect(portalAfterRefinalize!.finalizedAt).toBe(refinalizedAt);
    expect(portalAfterRefinalize!.segments).toHaveLength(2);
    expect(portalAfterRefinalize!.segments[0]).toMatchObject({
      segmentKind: 'recurring',
      quantity: '10.000000',
      productName: `Microsoft 365 Business Premium ${suffix}`,
    });
    expect(portalAfterRefinalize!.segments[1]).toMatchObject({
      segmentKind: 'contract_change',
      quantity: '12.000000',
      isProrated: true,
      coveredDays: 15,
      periodDays: 31,
    });

    const portalKeys = Array.from(collectAllKeys(portalAfterRefinalize));
    const forbiddenKeyPattern =
      /cost|margin|markup|supplier|offer|vendor|distributor|policy|decision|publication|binding|observation|share|evidence|version|snapshot|tenant|clientId|rateDecimal|residual|authority|^measure$|revision|adjustment/i;
    for (const key of portalKeys) {
      expect(key).not.toMatch(forbiddenKeyPattern);
    }
    const serializedPortal = JSON.stringify(portalAfterRefinalize);
    for (const needle of [
      '85.000000',
      '850.000000',
      '15000',
      '99.000000',
      'POST-REFINALIZE-MUTATED-NAME',
      `distributor-secret-cost-${suffix}`,
      scenario.offerId,
      scenario.bindingId,
    ]) {
      expect(serializedPortal).not.toContain(needle);
    }
  }, 60_000);

  it('allows deleting a reopened bound draft cleanly and preserves sealed snapshots on blocked reopens and unbound reopens', async () => {
    const suffix = 'reopdel';
    const scenario = await seedFullMarketplaceScenario(db, {
      suffix,
      initialSeatsClientA: 10,
      initialSeatsClientB: 5,
      unitRateCents: 10000,
    });
    const auth = await seedRbacAndPortalUsers(
      db,
      scenario.tenantId,
      scenario.clientAId,
      scenario.clientBId,
      suffix
    );

    // 1. Reopen -> delete reopened draft lifecycle
    const { invoiceId: deletableInvoiceId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.serviceId,
        configId: scenario.configId,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 10,
        unitRateCents: 10000,
        billingProfileId: auth.clientAProfile1Id,
      }
    );

    await tenantDb(db, scenario.tenantId).table('recurring_service_periods').insert({
      tenant: scenario.tenantId,
      record_id: randomUUID(),
      schedule_key: `client:${scenario.clientAId}:line:${scenario.contractLineId}`,
      period_key: '2026-01-01..2026-02-01',
      revision: 1,
      obligation_id: scenario.contractLineId,
      charge_family: 'fixed',
      cadence_owner: 'client',
      due_position: 'advance',
      lifecycle_state: 'billed',
      service_period_start: '2026-01-01',
      service_period_end: '2026-02-01',
      invoice_window_start: '2026-01-01',
      invoice_window_end: '2026-02-01',
      provenance_kind: 'generated',
      source_rule_version: 'v1',
      invoice_id: deletableInvoiceId,
      invoice_linked_at: '2026-01-01T00:00:00.000Z',
    });

    await finalizeInvoiceWithKnex(
      deletableInvoiceId,
      db,
      scenario.tenantId,
      auth.billingOperator.user_id,
      {
        internalValidation: true,
        finalizedAt: '2026-02-01T10:00:00.000Z',
      }
    );

    const finalizedRowBeforeReopen = await marketplaceInvoiceEvidenceSnapshotTables(
      db,
      scenario.tenantId
    )
      .snapshots()
      .where({ invoice_id: deletableInvoiceId })
      .first();
    expect(finalizedRowBeforeReopen?.snapshot_status).toBe('finalized');

    activeGenerationContext.tenant = scenario.tenantId;
    activeGenerationContext.user = auth.billingOperator;
    let reopenForDeleteRes;
    try {
      reopenForDeleteRes = await unfinalizeInvoice(deletableInvoiceId);
    } finally {
      activeGenerationContext.tenant = '';
      activeGenerationContext.user = null;
    }
    expect(reopenForDeleteRes).toEqual({ success: true });

    const unlockedBeforeDelete = await marketplaceInvoiceEvidenceSnapshotTables(
      db,
      scenario.tenantId
    )
      .snapshots()
      .where({ invoice_id: deletableInvoiceId })
      .first();
    expect(unlockedBeforeDelete?.snapshot_status).toBe('draft');

    const delRes = await deleteInvoiceWithKnex(
      db,
      scenario.tenantId,
      deletableInvoiceId,
      auth.billingOperator.user_id,
      { requireDraft: true }
    );
    expect(delRes.deleted).toBe(true);

    const remainingInvoice = await tenantDb(db, scenario.tenantId)
      .table('invoices')
      .where({ invoice_id: deletableInvoiceId })
      .first();
    const remainingSnapshots = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: deletableInvoiceId });
    const remainingSegments = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .segments()
      .where({ invoice_id: deletableInvoiceId });

    expect(remainingInvoice).toBeUndefined();
    expect(remainingSnapshots).toHaveLength(0);
    expect(remainingSegments).toHaveLength(0);

    // 2. Blocked reopen (exported to QuickBooks Online) keeps invoice finalized AND snapshot sealed
    const { invoiceId: exportedInvoiceId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.serviceId,
        configId: scenario.configId,
        periodStart: '2026-02-01',
        periodEnd: '2026-03-01',
        periodEndInclusive: '2026-02-28',
        baseQuantity: 10,
        unitRateCents: 10000,
        billingProfileId: auth.clientAProfile1Id,
      }
    );

    const exportedFinalizedAt = '2026-03-01T11:00:00.000Z';
    await finalizeInvoiceWithKnex(
      exportedInvoiceId,
      db,
      scenario.tenantId,
      auth.billingOperator.user_id,
      {
        internalValidation: true,
        finalizedAt: exportedFinalizedAt,
      }
    );

    await tenantDb(db, scenario.tenantId).table('tenant_external_entity_mappings').insert({
      tenant: scenario.tenantId,
      integration_type: 'quickbooks_online',
      alga_entity_type: 'invoice',
      alga_entity_id: exportedInvoiceId,
      external_entity_id: `QBO-INV-${exportedInvoiceId.slice(0, 8)}`,
      external_realm_id: 'realm-s12',
      sync_status: 'synced',
    });

    activeGenerationContext.tenant = scenario.tenantId;
    activeGenerationContext.user = auth.billingOperator;
    let blockedReopenRes;
    try {
      blockedReopenRes = await unfinalizeInvoice(exportedInvoiceId);
    } finally {
      activeGenerationContext.tenant = '';
      activeGenerationContext.user = null;
    }
    expect(blockedReopenRes).not.toEqual({ success: true });
    expect((blockedReopenRes as { actionError?: string }).actionError).toMatch(/accounting system/i);

    const stillFinalizedInvoice = await tenantDb(db, scenario.tenantId)
      .table('invoices')
      .where({ invoice_id: exportedInvoiceId })
      .first();
    expect(stillFinalizedInvoice?.status).not.toBe('draft');
    expect(stillFinalizedInvoice?.finalized_at).not.toBeNull();

    const stillSealedSnap = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: exportedInvoiceId })
      .first();
    expect(stillSealedSnap?.snapshot_status).toBe('finalized');
    expect(stillSealedSnap?.finalized_at).not.toBeNull();

    // 3. Unbound invoice reopens cleanly with zero snapshot rows created
    const { invoiceId: unboundInvoiceId } = await createDraftInvoiceWithSnapshot(
      db,
      scenario.tenantId,
      {
        clientId: scenario.clientAId,
        clientContractId: scenario.clientContractId,
        serviceId: scenario.unboundServiceId,
        configId: scenario.unboundConfigId,
        periodStart: '2026-02-01',
        periodEnd: '2026-03-01',
        periodEndInclusive: '2026-02-28',
        baseQuantity: 5,
        unitRateCents: 5000,
      }
    );

    await finalizeInvoiceWithKnex(
      unboundInvoiceId,
      db,
      scenario.tenantId,
      auth.billingOperator.user_id,
      {
        internalValidation: true,
        finalizedAt: '2026-03-01T11:30:00.000Z',
      }
    );

    activeGenerationContext.tenant = scenario.tenantId;
    activeGenerationContext.user = auth.billingOperator;
    let unboundReopenRes;
    try {
      unboundReopenRes = await unfinalizeInvoice(unboundInvoiceId);
    } finally {
      activeGenerationContext.tenant = '';
      activeGenerationContext.user = null;
    }
    expect(unboundReopenRes).toEqual({ success: true });

    const unboundInvoiceRow = await tenantDb(db, scenario.tenantId)
      .table('invoices')
      .where({ invoice_id: unboundInvoiceId })
      .first();
    expect(unboundInvoiceRow?.status).toBe('draft');
    expect(unboundInvoiceRow?.finalized_at).toBeNull();

    const unboundSnaps = await marketplaceInvoiceEvidenceSnapshotTables(db, scenario.tenantId)
      .snapshots()
      .where({ invoice_id: unboundInvoiceId });
    expect(unboundSnaps).toHaveLength(0);
  }, 60_000);
});
