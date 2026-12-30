import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const activeCtx = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  user: null as Record<string, unknown> | null,
  capturedPdfHtml: [] as string[],
}));

// Route `@enterprise/lib/integrations/marketplace` to the live EE implementation
// so Billing, PDFGenerationService, and Client Portal exercise real S12/S18 code.
vi.mock('@enterprise/lib/integrations/marketplace', async () =>
  import('@ee/lib/integrations/marketplace')
);

// Route `withAuth` and `createTenantKnex` / `getConnection` to the active test
// actor & ephemeral PostgreSQL database while keeping every other real export.
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth:
      (fn: (...args: any[]) => any) =>
      (...args: any[]) =>
        fn(activeCtx.user, { tenant: activeCtx.tenant }, ...args),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    getConnection: async () => activeCtx.db!,
    createTenantKnex: async (tenantOverride?: string) => ({
      knex: activeCtx.db!,
      tenant: tenantOverride ?? activeCtx.tenant,
    }),
  };
});

// Intercept only Chromium launch so `downloadClientInvoicePdf -> getStoredInvoicePdf ->
// PDFGenerationService.generatePDF` runs 100% of the real DB, auth, AST, and appendix
// pipeline and captures the exact HTML document passed to Puppeteer.
vi.mock('../../../../packages/billing/src/services/browserPoolService', () => ({
  browserPoolService: {
    getBrowser: async () => ({
      createBrowserContext: async () => ({
        newPage: async () => ({
          setRequestInterception: async () => undefined,
          on: () => undefined,
          setJavaScriptEnabled: async () => undefined,
          setContent: async (html: string) => {
            activeCtx.capturedPdfHtml.push(html);
          },
          evaluate: async () => [],
          pdf: async () =>
            Buffer.from(`%PDF-1.4\n${activeCtx.capturedPdfHtml.at(-1) ?? ''}`),
          close: async () => undefined,
        }),
        close: async () => undefined,
      }),
    }),
    releaseBrowser: async () => undefined,
  },
}));

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { TEMPLATE_AST_VERSION, type TemplateAst } from '@alga-psa/types';
import { BillingEngine, createPDFGenerationService } from '@alga-psa/billing/services';
import { finalizeInvoiceWithKnex } from '../../../../packages/billing/src/actions/invoiceModification';
import { buildInvoiceTemplateBindings } from '../../../../packages/billing/src/lib/invoice-template-ast/standardTemplates';
import {
  downloadClientInvoicePdf,
  getClientInvoiceLicenceBreakdown,
} from '../../../../packages/client-portal/src/actions/client-portal-actions/client-billing';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  applyContractItemPricingPublication,
  applyIdentityPartitionResolver,
  assignContractItemPricingPolicy,
  computeMarketplaceBoundInvoiceVersionStamp,
  createContractItemBinding,
  createPricingPolicy,
  createPricingPolicyVersion,
  evaluateMarketplacePricing,
  insertMarketplaceConnection,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceSource,
  linkSubscriptionToPool,
  recordSupplierOfferCost,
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
} from '../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T018 — Optional customer-safe invoice licence breakdown on PDF and Client
 * Portal rendered strictly from the saved S12 snapshot against real migrated
 * CE+EE PostgreSQL (plan pl-1c2265e9, slice S18, feature F036).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceInvoiceCustomerPresentation.integration.test.ts --coverage.enabled=false
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s18_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-s18-migrations-')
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
  assignments: Record<string, { status: 'unique'; clientId: string }>
): MarketplaceIdentityPartitionResolver {
  return {
    resolverKey: 'synthetic-s18-resolver',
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

const CUSTOM_LICENSE_BREAKDOWN_TEMPLATE_AST: TemplateAst = {
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  metadata: {
    templateName: 'Custom With Inline Licence Breakdown',
  },
  bindings: buildInvoiceTemplateBindings(),
  layout: {
    id: 'root',
    type: 'document',
    children: [
      {
        id: 'header',
        type: 'section',
        title: 'Invoice',
        children: [
          {
            id: 'invoice-number',
            type: 'field',
            label: 'Invoice #',
            binding: { bindingId: 'invoiceNumber' },
          },
        ],
      },
      {
        id: 'custom-licence-table',
        type: 'dynamic-table',
        repeat: {
          sourceBinding: { bindingId: 'licenseBreakdown' },
          itemBinding: 'segment',
        },
        columns: [
          {
            id: 'prod',
            header: 'Custom Product',
            value: { type: 'path', path: 'productName' },
          },
          {
            id: 'dates',
            header: 'Custom Dates',
            value: { type: 'path', path: 'dateRangeLabel' },
          },
          {
            id: 'qty',
            header: 'Custom Qty',
            value: { type: 'path', path: 'quantity' },
          },
          {
            id: 'amount',
            header: 'Custom Sell Total',
            value: { type: 'path', path: 'sellNetAmountMinorUnits' },
            format: 'currency',
          },
        ],
      },
    ],
  },
};

describeDb('T018: Customer-safe invoice licence breakdown on PDF and portal (S18, F036)', () => {
  beforeAll(async () => {
    process.env.EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    const admin = await createAdminKnex('postgres', 2);
    try {
      await ensureTestAppRole(admin);
      await admin.raw(`CREATE DATABASE "${databaseName}"`);
    } finally {
      await admin.destroy();
    }
    db = await createAdminKnex(databaseName, 10);
    await db.migrate.latest();
  }, 180_000);

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env.EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    activeCtx.capturedPdfHtml = [];
  });

  afterAll(async () => {
    if (db) {
      await db.destroy().catch(() => undefined);
    }
    if (mergedMigrationsDir) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
    const admin = await createAdminKnex('postgres', 2).catch(() => null);
    if (admin) {
      try {
        await admin.raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [databaseName]
        );
        await admin.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await admin.destroy();
      }
    }
  }, 60_000);

  it(
    'renders stable customer-safe breakdown in PDF and portal after post-finalization mutations, enforces scoping and flag gating, and leaks zero buy-side data',
    async () => {
      const suffix = `t018-${randomUUID().slice(0, 6)}`;
      const tenant1 = await createTenant(db, `T018 Tenant 1 ${suffix}`);
      const tenant2 = await createTenant(db, `T018 Tenant 2 ${suffix}`);
      const clientAId = await createClient(db, tenant1, `Alpha Corp ${suffix}`);
      const clientBId = await createClient(db, tenant1, `Beta Corp ${suffix}`);
      const tenant2ClientId = await createClient(db, tenant2, `Gamma Corp ${suffix}`);

      // Configure clients + locations + billing settings
      for (const [tId, cId] of [
        [tenant1, clientAId],
        [tenant1, clientBId],
        [tenant2, tenant2ClientId],
      ] as const) {
        await tenantDb(db, tId)
          .table('clients')
          .where({ client_id: cId })
          .update({
            billing_cycle: 'monthly',
            is_tax_exempt: true,
            default_currency_code: 'USD',
          });
        const existingLoc = await tenantDb(db, tId)
          .table('client_locations')
          .where({ client_id: cId, is_default: true })
          .first('location_id');
        if (!existingLoc) {
          await tenantDb(db, tId).table('client_locations').insert({
            location_id: randomUUID(),
            tenant: tId,
            client_id: cId,
            location_name: 'HQ',
            address_line1: '100 Main St',
            city: 'Austin',
            state_province: 'TX',
            postal_code: '78701',
            country_code: 'US',
            country_name: 'United States',
            email: `${cId.slice(0, 8)}@billing.test`,
            is_default: true,
            is_billing_address: true,
            created_at: db.fn.now(),
            updated_at: db.fn.now(),
          });
        }
      }

      const billingFixture = { db, tenantId: tenant1, clientId: clientAId } as any;
      await ensureDefaultBillingSettings(billingFixture);
      await ensureClientPlanBundlesTable(billingFixture);

      // Seed Tenant 1 billing profiles (Profile 1 default, Profile 2 restricted)
      const existingProfile1 = await tenantDb(db, tenant1)
        .table('client_billing_profiles')
        .where({ client_id: clientAId, is_default: true })
        .first<{ billing_profile_id: string } | undefined>('billing_profile_id');
      const profile1Id = existingProfile1?.billing_profile_id ?? randomUUID();
      if (!existingProfile1) {
        await tenantDb(db, tenant1).table('client_billing_profiles').insert({
          tenant: tenant1,
          billing_profile_id: profile1Id,
          client_id: clientAId,
          name: 'Default Profile',
          is_default: true,
        });
      }
      const profile2Id = randomUUID();
      await tenantDb(db, tenant1).table('client_billing_profiles').insert({
        tenant: tenant1,
        billing_profile_id: profile2Id,
        client_id: clientAId,
        name: 'Secondary Profile',
        is_default: false,
      });

      // Seed RBAC permissions & users for Tenant 1 and Tenant 2
      const permBillingRead = randomUUID();
      const permInvoiceCreate = randomUUID();
      const permInvoiceUpdate = randomUUID();
      const permClientBillingRead = randomUUID();
      await tenantDb(db, tenant1).table('permissions').insert([
        { tenant: tenant1, permission_id: permBillingRead, resource: 'billing', action: 'read', msp: true, client: false },
        { tenant: tenant1, permission_id: permInvoiceCreate, resource: 'invoice', action: 'create', msp: true, client: false },
        { tenant: tenant1, permission_id: permInvoiceUpdate, resource: 'invoice', action: 'update', msp: true, client: false },
        { tenant: tenant1, permission_id: permClientBillingRead, resource: 'billing', action: 'read', msp: false, client: true },
      ]);

      const mspRoleId = randomUUID();
      const clientRoleId = randomUUID();
      await tenantDb(db, tenant1).table('roles').insert([
        { tenant: tenant1, role_id: mspRoleId, role_name: `MSP Billing ${suffix}`, msp: true, client: false },
        { tenant: tenant1, role_id: clientRoleId, role_name: `Portal Billing ${suffix}`, msp: false, client: true },
      ]);
      await tenantDb(db, tenant1).table('role_permissions').insert([
        { tenant: tenant1, role_id: mspRoleId, permission_id: permBillingRead },
        { tenant: tenant1, role_id: mspRoleId, permission_id: permInvoiceCreate },
        { tenant: tenant1, role_id: mspRoleId, permission_id: permInvoiceUpdate },
        { tenant: tenant1, role_id: clientRoleId, permission_id: permClientBillingRead },
      ]);

      const insertUser = async (
        tId: string,
        params: { username: string; userType: 'internal' | 'client'; contactId?: string | null; roleId?: string }
      ) => {
        const userId = randomUUID();
        await tenantDb(db, tId).table('users').insert({
          tenant: tId,
          user_id: userId,
          username: params.username,
          hashed_password: 'test-hash-not-used',
          first_name: params.username,
          last_name: 'Test',
          email: `${params.username}@example.test`,
          user_type: params.userType,
          contact_id: params.contactId ?? null,
          is_inactive: false,
        });
        if (params.roleId) {
          await tenantDb(db, tId).table('user_roles').insert({
            tenant: tId,
            user_id: userId,
            role_id: params.roleId,
          });
        }
        return userId;
      };

      const insertContact = async (tId: string, cId: string, name: string) => {
        const contactId = randomUUID();
        await tenantDb(db, tId).table('contacts').insert({
          tenant: tId,
          contact_name_id: contactId,
          client_id: cId,
          full_name: name,
          email: `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}-${suffix}@portal.test`,
        });
        return contactId;
      };

      const mspOpId = await insertUser(tenant1, {
        username: `msp-op-${suffix}`,
        userType: 'internal',
        roleId: mspRoleId,
      });
      const contactA1 = await insertContact(tenant1, clientAId, 'Client A Portal');
      const contactA2 = await insertContact(tenant1, clientAId, 'Client A Profile2');
      const contactB1 = await insertContact(tenant1, clientBId, 'Client B Portal');

      const portalAId = await insertUser(tenant1, {
        username: `portal-a-${suffix}`,
        userType: 'client',
        contactId: contactA1,
        roleId: clientRoleId,
      });
      const portalARestrictedId = await insertUser(tenant1, {
        username: `portal-a-p2-${suffix}`,
        userType: 'client',
        contactId: contactA2,
        roleId: clientRoleId,
      });
      await tenantDb(db, tenant1).table('client_portal_user_billing_profiles').insert({
        tenant: tenant1,
        user_id: portalARestrictedId,
        billing_profile_id: profile2Id,
        created_by: mspOpId,
      });
      const portalBId = await insertUser(tenant1, {
        username: `portal-b-${suffix}`,
        userType: 'client',
        contactId: contactB1,
        roleId: clientRoleId,
      });
      const tenant2ActorId = await insertUser(tenant2, {
        username: `tenant2-op-${suffix}`,
        userType: 'internal',
      });

      const mspOperator = {
        user_id: mspOpId,
        tenant: tenant1,
        user_type: 'internal' as const,
        contact_id: null,
        username: `msp-op-${suffix}`,
        email: `msp-op-${suffix}@example.test`,
        first_name: 'MSP',
        last_name: 'Op',
        icon: null,
      };
      const portalClientA = {
        user_id: portalAId,
        tenant: tenant1,
        user_type: 'client' as const,
        contact_id: contactA1,
      };
      const portalClientARestricted = {
        user_id: portalARestrictedId,
        tenant: tenant1,
        user_type: 'client' as const,
        contact_id: contactA2,
      };
      const portalClientB = {
        user_id: portalBId,
        tenant: tenant1,
        user_type: 'client' as const,
        contact_id: contactB1,
      };
      const crossTenantActor = {
        user_id: tenant2ActorId,
        tenant: tenant2,
        user_type: 'internal' as const,
        contact_id: null,
      };

      // Seed billing cycles (Jan & Feb 2026)
      const janCycleId = randomUUID();
      const febCycleId = randomUUID();
      for (const [cycleId, start, end] of [
        [janCycleId, '2026-01-01', '2026-02-01'],
        [febCycleId, '2026-02-01', '2026-03-01'],
      ] as const) {
        await seedBillingCycle(db, tenant1, {
          billing_cycle_id: cycleId,
          tenant: tenant1,
          client_id: clientAId,
          billing_cycle: 'monthly',
          effective_date: `${start}T00:00:00Z`,
          period_start_date: `${start}T00:00:00Z`,
          period_end_date: `${end}T00:00:00Z`,
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
      }

      // Seed service type, vendor, bound product, and unbound product
      const serviceTypeId = randomUUID();
      await tenantDb(db, tenant1).table('service_types').insert({
        id: serviceTypeId,
        tenant: tenant1,
        name: `SaaS ${suffix}`,
        is_active: true,
        description: 'Recurring SaaS',
        order_number: 1,
        standard_service_type_id: null,
      });
      const vendorId = randomUUID();
      await tenantDb(db, tenant1).table('vendors').insert({
        tenant: tenant1,
        vendor_id: vendorId,
        vendor_name: `TopSecretDistributor-${suffix}`,
        is_active: true,
      });

      const originalProductName = `Microsoft 365 Enterprise E3 ${suffix}`;
      const originalProductSku = `M365-E3-${suffix.toUpperCase()}`;
      const boundProduct = await db.transaction((trx) =>
        createProductCore(trx, tenant1, {
          service_name: originalProductName,
          sku: originalProductSku,
          custom_service_type_id: serviceTypeId,
          cost_currency: 'USD',
          currency_code: 'USD',
          default_rate: 10000, // $100.00 sell rate
          unit_of_measure: 'seat',
        })
      );
      await tenantDb(db, tenant1).table('service_prices').insert({
        tenant: tenant1,
        price_id: randomUUID(),
        service_id: boundProduct.serviceId,
        currency_code: 'USD',
        rate: 10000,
        effective_date: '2025-12-01',
        display_order: 0,
        is_retired: false,
      });

      const unboundProduct = await db.transaction((trx) =>
        createProductCore(trx, tenant1, {
          service_name: `Unbound Managed Care ${suffix}`,
          sku: `UNB-${suffix.toUpperCase()}`,
          custom_service_type_id: serviceTypeId,
          cost_currency: 'USD',
          currency_code: 'USD',
          default_rate: 5000,
          unit_of_measure: 'seat',
        })
      );

      // Seed contract + bound contract line (with proration enabled)
      const contractId = randomUUID();
      const contractLineId = randomUUID();
      const configId = randomUUID();
      const clientContractId = randomUUID();

      await tenantDb(db, tenant1).table('contracts').insert({
        tenant: tenant1,
        contract_id: contractId,
        contract_name: `Alpha M365 Contract ${suffix}`,
        billing_frequency: 'monthly',
        currency_code: 'USD',
        owner_client_id: clientAId,
        is_active: true,
        status: 'active',
        is_template: false,
      });
      await tenantDb(db, tenant1).table('contract_lines').insert({
        tenant: tenant1,
        contract_line_id: contractLineId,
        contract_id: contractId,
        contract_line_name: `M365 Seats ${suffix}`,
        contract_line_type: 'Fixed',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        billing_cycle_alignment: 'start',
        cadence_owner: 'client',
        enable_proration: true,
        is_active: true,
      });
      await tenantDb(db, tenant1).table('contract_line_services').insert({
        tenant: tenant1,
        contract_line_id: contractLineId,
        service_id: boundProduct.serviceId,
        quantity: 20,
        custom_rate: 10000,
      });
      await tenantDb(db, tenant1).table('contract_line_service_configuration').insert({
        tenant: tenant1,
        config_id: configId,
        contract_line_id: contractLineId,
        service_id: boundProduct.serviceId,
        configuration_type: 'Fixed',
        quantity: 20,
        custom_rate: 10000,
      });
      await tenantDb(db, tenant1).table('contract_line_service_fixed_config').insert({
        tenant: tenant1,
        config_id: configId,
        base_rate: 0,
        pricing_basis: 'unit',
        rate_provenance: 'custom',
        base_rate_basis: 'per_unit',
      });
      await tenantDb(db, tenant1).table('client_contracts').insert({
        tenant: tenant1,
        client_contract_id: clientContractId,
        client_id: clientAId,
        contract_id: contractId,
        start_date: '2026-01-01',
        is_active: true,
      });

      // Seed marketplace procurement & shared consumption pool (40 funded, 20 Client A, 16 Client B, 4 residual)
      const procConn = await insertMarketplaceConnection(db, tenant1, {
        providerKey: 'synthetic-distributor',
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: `Dist ${suffix}`,
        credentialSecretRefs: { api_key: `secret-ref-proc-${suffix}` },
      });
      const consConn = await insertMarketplaceConnection(db, tenant1, {
        providerKey: 'synthetic-directory',
        contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        displayName: `Dir ${suffix}`,
        credentialSecretRefs: { api_token: `secret-ref-cons-${suffix}` },
      });
      const procSource = await insertMarketplaceSource(db, tenant1, {
        connectionId: procConn.connection_id,
        accountScope: 'acct-shared',
        providerNamespace: 'dist-ns',
        readerKind: 'procurement',
        streamKey: 'subscriptions',
        feedMode: 'snapshot',
      });
      await insertMarketplaceSource(db, tenant1, {
        connectionId: consConn.connection_id,
        accountScope: 'dir-shared',
        providerNamespace: 'dir-ns',
        readerKind: 'consumption',
        streamKey: 'assignments',
        feedMode: 'snapshot',
      });
      await upsertAccountMapping(db, tenant1, {
        connectionId: procConn.connection_id,
        accountScope: 'acct-shared',
        providerNamespace: 'dist-ns',
        scopeKind: 'shared_pool',
        vendorId,
      });
      await upsertAccountMapping(db, tenant1, {
        connectionId: consConn.connection_id,
        accountScope: 'dir-shared',
        providerNamespace: 'dir-ns',
        scopeKind: 'shared_pool',
      });

      const subIdentity = await upsertMarketplaceExternalIdentity(db, tenant1, {
        connectionId: procConn.connection_id,
        accountScope: 'acct-shared',
        providerNamespace: 'dist-ns',
        entityFamily: 'subscription_term',
        externalId: `secret-sub-${suffix}`,
        displayName: `Secret Sub ${suffix}`,
      });
      const poolIdentity = await upsertMarketplaceExternalIdentity(db, tenant1, {
        connectionId: consConn.connection_id,
        accountScope: 'dir-shared',
        providerNamespace: 'dir-ns',
        entityFamily: 'pool',
        externalId: `secret-pool-${suffix}`,
        displayName: `Secret Pool ${suffix}`,
      });

      const offerKey = `secret-wholesale-offer-${suffix}`;
      const offer = await upsertSupplierOffer(db, tenant1, {
        offerKey,
        serviceId: boundProduct.serviceId,
        vendorId,
        connectionId: procConn.connection_id,
        offerName: `Confidential Wholesale Offer ${suffix}`,
        billingTerm: 'monthly',
        commitmentTerm: 'annual',
        costAuthorityPolicy: 'provider_api',
      });

      // Wholesale cost = $79.13 (distinctive number to detect any buy-side leak),
      // 20% target margin or $100 sell price via policy
      await recordSupplierOfferCost(db, tenant1, {
        supplierOfferId: offer.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '80.000000',
        currencyCode: 'USD',
        unit: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-01T00:00:00.000Z',
        sourceEvidenceRef: `wholesale-ev-${suffix}-1`,
        contentFingerprint: `fp-wholesale-${suffix}-1`,
      });

      const subMapping = await upsertSubscriptionMapping(db, tenant1, {
        connectionId: procConn.connection_id,
        externalIdentityId: subIdentity.identity_id,
        serviceId: boundProduct.serviceId,
        supplierOfferId: offer.supplier_offer_id,
        unitOfMeasure: 'seat',
        billingTerm: 'monthly',
        commitmentTerm: 'annual',
        resolvedBy: 'ops-t018',
      });
      const poolMapping = await upsertPoolMapping(db, tenant1, {
        connectionId: consConn.connection_id,
        externalIdentityId: poolIdentity.identity_id,
        serviceId: boundProduct.serviceId,
        unitOfMeasure: 'seat',
        billingTerm: 'monthly',
        commitmentTerm: 'annual',
        resolvedBy: 'ops-t018',
      });
      await linkSubscriptionToPool(db, tenant1, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        subscriptionSubjectMappingId: subMapping.subject_mapping_id,
        effectiveStart: '2026-01-01T00:00:00.000Z',
        linkedBy: 'ops-t018',
      });

      // 40 seats funded, 20 Client A, 16 Client B, 4 unattributed pool residual
      await insertMarketplaceObservationDeduplicated(db, tenant1, {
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
        sourceEvidenceRef: `proc-ev-t018-${suffix}`,
        sourceRevision: 'rev-1',
        contentFingerprint: `fp-proc-t018-${suffix}`,
        valueStatus: 'present',
        completeness: 'complete',
      });

      const initialSubjects: Array<{
        allocationSubjectKey: string;
        quantity: string;
        unit: string;
        sourceEvidenceRef: string;
      }> = [];
      const initialAssignments: Record<string, { status: 'unique'; clientId: string }> = {};
      for (let i = 1; i <= 20; i++) {
        const key = `a-user-${suffix}-${i}`;
        initialSubjects.push({ allocationSubjectKey: key, quantity: '1.000000', unit: 'seat', sourceEvidenceRef: `ev-a-${i}` });
        initialAssignments[key] = { status: 'unique', clientId: clientAId };
      }
      for (let i = 1; i <= 16; i++) {
        const key = `b-user-${suffix}-${i}`;
        initialSubjects.push({ allocationSubjectKey: key, quantity: '1.000000', unit: 'seat', sourceEvidenceRef: `ev-b-${i}` });
        initialAssignments[key] = { status: 'unique', clientId: clientBId };
      }
      await applyIdentityPartitionResolver(db, tenant1, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        effectiveAt: '2026-01-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-01T00:00:00.000Z',
        subjects: initialSubjects,
        resolver: makePartitionResolver(initialAssignments),
      });

      // 20% target margin policy: $80 cost -> $100 sell rate
      const { policy } = await createPricingPolicy(db, tenant1, {
        policyKey: `secret-margin-policy-${suffix}`,
        policyName: `Confidential Margin Policy ${suffix}`,
      });
      await createPricingPolicyVersion(db, tenant1, {
        policyId: policy.policy_id,
        pricingMode: 'target_margin',
        rateDecimal: '0.200000',
        currencyCode: 'USD',
        unitOfMeasure: 'seat',
        costAuthorityPolicy: 'provider_api',
        repricingTiming: 'next_service_period_boundary',
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });
      await assignContractItemPricingPolicy(db, tenant1, {
        clientContractId,
        contractLineId,
        serviceId: boundProduct.serviceId,
        configId,
        pricingOverrideMode: 'policy',
        policyId: policy.policy_id,
        supplierOfferId: offer.supplier_offer_id,
        costAuthorityPolicy: 'provider_api',
        effectiveStart: '2025-12-01T00:00:00.000Z',
      });
      await evaluateMarketplacePricing(db, tenant1, {
        scopeKind: 'contract_item',
        clientContractId,
        contractLineId,
        serviceId: boundProduct.serviceId,
        configId,
        targetCurrencyCode: 'USD',
        expectedUnitOfMeasure: 'seat',
        asOf: '2026-01-01T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2026-01-01', '2026-02-01'] },
        persist: true,
      });
      await applyContractItemPricingPublication(db, tenant1, {
        clientContractId,
        contractLineId,
        serviceId: boundProduct.serviceId,
        configId,
        targetCurrencyCode: 'USD',
        expectedUnitOfMeasure: 'seat',
        asOf: '2026-01-01T00:00:00.000Z',
        schedule: { servicePeriodBoundaries: ['2026-01-01', '2026-02-01'] },
        authorization: { mode: 'manual_authorized', authorized: true, actorUserId: mspOpId },
      });

      const binding = await createContractItemBinding(db, tenant1, {
        clientContractId,
        contractLineId,
        serviceId: boundProduct.serviceId,
        configId,
        subjectMappingId: poolMapping.subject_mapping_id,
        supplierOfferId: offer.supplier_offer_id,
        quantityAuthority: 'assigned',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: '2026-01-01T00:00:00.000Z',
      });

      // Helper to create a draft invoice with canonical recurring detail and capture the S12 draft snapshot
      const createBoundDraftInvoice = async (params: {
        periodStart: string;
        periodEnd: string;
        periodEndInclusive: string;
        baseQuantity: number;
        unitRateCents: number;
        invoiceNumber: string;
      }): Promise<string> => {
        const invoiceId = randomUUID();
        const baseChargeId = randomUUID();
        const baseAmount = params.baseQuantity * params.unitRateCents;
        await db.transaction(async (trx) => {
          await tenantDb(trx, tenant1).table('invoices').insert({
            tenant: tenant1,
            invoice_id: invoiceId,
            invoice_number: params.invoiceNumber,
            invoice_date: `${params.periodEnd}T00:00:00.000Z`,
            due_date: `${params.periodEnd}T00:00:00.000Z`,
            billing_period_start: `${params.periodStart}T00:00:00.000Z`,
            billing_period_end: `${params.periodEnd}T00:00:00.000Z`,
            subtotal: baseAmount,
            tax: 0,
            total_amount: baseAmount,
            status: 'draft',
            client_id: clientAId,
            client_contract_id: clientContractId,
            billing_profile_id: profile1Id,
            currency_code: 'USD',
            is_manual: false,
          });
          await tenantDb(trx, tenant1).table('invoice_charges').insert({
            tenant: tenant1,
            item_id: baseChargeId,
            invoice_id: invoiceId,
            service_id: boundProduct.serviceId,
            client_contract_id: clientContractId,
            description: `${originalProductName} (Monthly)`,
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
          await tenantDb(trx, tenant1).table('invoice_charge_details').insert({
            tenant: tenant1,
            item_detail_id: randomUUID(),
            item_id: baseChargeId,
            service_id: boundProduct.serviceId,
            config_id: configId,
            quantity: params.baseQuantity,
            rate: params.unitRateCents,
            service_period_start: params.periodStart,
            service_period_end: params.periodEndInclusive,
            billing_timing: 'advance',
          });
          const engine = BillingEngine.forTransaction(trx, tenant1);
          await engine.recalculateInvoice(invoiceId, trx, tenant1);
        });
        return invoiceId;
      };

      // Generate Jan 2026 draft invoice for Client A and capture S12 draft snapshot
      activeCtx.db = db;
      activeCtx.tenant = tenant1;
      activeCtx.user = mspOperator;

      const finalizedInvoiceId = await createBoundDraftInvoice({
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        periodEndInclusive: '2026-01-31',
        baseQuantity: 20,
        unitRateCents: 10000,
        invoiceNumber: `INV-T018-${suffix}`,
      });

      // Apply a mid-period seat transfer (+1 seat to Client A on 2026-01-16) and recalculate draft
      await applyIdentityPartitionResolver(db, tenant1, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        effectiveAt: '2026-01-16T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-01-16T00:00:00.000Z',
        subjects: [
          {
            allocationSubjectKey: `b-user-${suffix}-1`,
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: `ev-transfer-1`,
          },
        ],
        resolver: makePartitionResolver({
          [`b-user-${suffix}-1`]: { status: 'unique', clientId: clientAId },
        }),
      });
      const qtyApply = await applyMarketplaceContractItemQuantity(db, tenant1, {
        bindingId: binding.binding_id,
        periodStart: '2026-01-01',
        periodEnd: '2026-02-01',
        asOf: '2026-01-31T23:59:59.000Z',
        asOfNow: '2026-01-31T23:59:59.000Z',
        recalculateSettledDrafts: false,
        actorUserId: mspOpId,
      });
      expect(qtyApply.status).toBe('applied');

      await db.transaction(async (trx) => {
        const engine = BillingEngine.forTransaction(trx, tenant1);
        await engine.recalculateInvoice(finalizedInvoiceId, trx, tenant1);
      });

      // Finalize Jan invoice (seals S12 snapshot with recurring 20 seats + prorated +1 seat segment)
      const preFinalizeStamp = await computeMarketplaceBoundInvoiceVersionStamp(db, tenant1, {
        invoiceId: finalizedInvoiceId,
      });
      expect(preFinalizeStamp.hasBoundItems).toBe(true);
      await finalizeInvoiceWithKnex(finalizedInvoiceId, db, tenant1, mspOpId, {
        internalValidation: true,
        finalizedAt: '2026-02-01T12:00:00.000Z',
        marketplaceVersionExpectation: {
          versionToken: preFinalizeStamp.stamp!.versionToken,
        },
      });
      await tenantDb(db, tenant1)
        .table('invoices')
        .where({ invoice_id: finalizedInvoiceId })
        .update({ status: 'sent' });

      // Also create a Feb 2026 DRAFT bound invoice (unfinalized) and a finalized UNBOUND invoice for Client A
      const draftBoundInvoiceId = await createBoundDraftInvoice({
        periodStart: '2026-02-01',
        periodEnd: '2026-03-01',
        periodEndInclusive: '2026-02-28',
        baseQuantity: 21,
        unitRateCents: 10000,
        invoiceNumber: `INV-DRAFT-${suffix}`,
      });

      const unboundInvoiceId = randomUUID();
      await tenantDb(db, tenant1).table('invoices').insert({
        tenant: tenant1,
        invoice_id: unboundInvoiceId,
        client_id: clientAId,
        invoice_number: `INV-UNBOUND-${suffix}`,
        invoice_date: '2026-01-05',
        due_date: '2026-02-05',
        status: 'sent',
        subtotal: 5000,
        tax: 0,
        total_amount: 5000,
        currency_code: 'USD',
        billing_profile_id: profile1Id,
        finalized_at: '2026-01-05T10:00:00.000Z',
        is_manual: false,
      });
      await tenantDb(db, tenant1).table('invoice_charges').insert({
        tenant: tenant1,
        item_id: randomUUID(),
        invoice_id: unboundInvoiceId,
        service_id: unboundProduct.serviceId,
        description: `Unbound Managed Care ${suffix}`,
        quantity: 1,
        unit_price: 5000,
        net_amount: 5000,
        total_price: 5000,
        tax_amount: 0,
      });

      // Seed a custom tenant invoice template that explicitly binds `licenseBreakdown`
      const customTemplateId = randomUUID();
      await tenantDb(db, tenant1).table('invoice_templates').insert({
        tenant: tenant1,
        template_id: customTemplateId,
        name: `Custom Licence Breakdown ${suffix}`,
        version: 1,
        is_default: false,
        templateAst: JSON.stringify(CUSTOM_LICENSE_BREAKDOWN_TEMPLATE_AST),
      });

      // ── POST-FINALIZATION MUTATIONS (assignments, wholesale costs, product name/SKU, contract qty) ──
      await applyIdentityPartitionResolver(db, tenant1, {
        poolSubjectMappingId: poolMapping.subject_mapping_id,
        effectiveAt: '2026-02-05T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-02-05T00:00:00.000Z',
        subjects: [
          {
            allocationSubjectKey: `a-user-${suffix}-1`,
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: 'ev-post-finalization-mutation',
          },
          {
            allocationSubjectKey: `a-user-${suffix}-2`,
            quantity: '1.000000',
            unit: 'seat',
            sourceEvidenceRef: 'ev-post-finalization-mutation',
          },
        ],
        resolver: makePartitionResolver({
          [`a-user-${suffix}-1`]: { status: 'unique', clientId: clientBId },
          [`a-user-${suffix}-2`]: { status: 'unique', clientId: clientBId },
        }),
      });
      await recordSupplierOfferCost(db, tenant1, {
        supplierOfferId: offer.supplier_offer_id,
        sourceKind: 'provider_api',
        finality: 'final',
        entryKind: 'unit_cost',
        unitCost: '99.450000',
        currencyCode: 'USD',
        unit: 'seat',
        effectiveStart: '2026-02-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-02-05T00:00:00.000Z',
        sourceEvidenceRef: `wholesale-ev-mutated-${suffix}`,
        contentFingerprint: `fp-wholesale-mutated-${suffix}`,
      });
      await tenantDb(db, tenant1)
        .table('service_catalog')
        .where({ service_id: boundProduct.serviceId })
        .update({
          service_name: `MUTATED PRODUCT NAME ${suffix}`,
          sku: `MUTATED-SKU-${suffix}`,
        });
      await tenantDb(db, tenant1)
        .table('contract_line_service_configuration')
        .where({ config_id: configId })
        .update({ quantity: 99, custom_rate: 77700 });

      // ── 1. FLAG OFF CHECK (default) ──
      vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', '');
      vi.stubEnv('NEXT_PUBLIC_FORCE_FEATURE_FLAGS', '');
      vi.stubEnv('DISABLE_FEATURE_FLAGS', '');

      const pdfService = createPDFGenerationService(tenant1);
      const htmlFlagOff = await pdfService.renderInvoiceHtml({
        invoiceId: finalizedInvoiceId,
        userId: portalClientA.user_id,
        actor: portalClientA,
      });
      expect(htmlFlagOff.htmlContent).not.toContain('data-invoice-licence-breakdown-appendix');
      expect(htmlFlagOff.htmlContent).not.toContain('Licence Breakdown');

      activeCtx.user = portalClientA;
      const portalFlagOff = await getClientInvoiceLicenceBreakdown(finalizedInvoiceId);
      expect(portalFlagOff).toBeNull();

      // ── 2. FLAG ON CHECK (tenant-targeted via FEATURE_FLAG_TENANTS__MARKETPLACE_CORE) ──
      vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', tenant1);

      // 2a. Portal action returns original finalized snapshot (immune to post-finalization mutations)
      activeCtx.user = portalClientA;
      const portalBreakdown = await getClientInvoiceLicenceBreakdown(finalizedInvoiceId);
      expect(portalBreakdown).not.toBeNull();
      expect('actionError' in (portalBreakdown as object)).toBe(false);
      expect('permissionError' in (portalBreakdown as object)).toBe(false);
      const breakdown = portalBreakdown as NonNullable<Exclude<typeof portalBreakdown, { actionError: string } | { permissionError: string }>>;

      expect(breakdown.invoiceId).toBe(finalizedInvoiceId);
      expect(breakdown.currencyCode).toBe('USD');
      expect(breakdown.segments.length).toBeGreaterThanOrEqual(2);

      // Snapshot retains ORIGINAL product name/SKU & quantities, NOT post-finalization mutated values
      expect(breakdown.segments.every((s) => s.productName === originalProductName)).toBe(true);
      expect(breakdown.segments.every((s) => s.productSku === originalProductSku)).toBe(true);
      expect(breakdown.segments.some((s) => s.segmentKind === 'recurring' && Number(s.quantity) === 20)).toBe(true);
      expect(breakdown.segments.some((s) => s.segmentKind === 'contract_change' && s.isProrated)).toBe(true);
      expect(breakdown.segments.every((s) => s.sellUnitRateMinorUnits === 10000)).toBe(true);
      expect(JSON.stringify(breakdown)).not.toContain('MUTATED PRODUCT NAME');
      expect(JSON.stringify(breakdown)).not.toContain('MUTATED-SKU');

      // 2b. Standard template PDF HTML appends Licence Breakdown matching the portal snapshot
      const htmlStandardOn = await pdfService.renderInvoiceHtml({
        invoiceId: finalizedInvoiceId,
        userId: portalClientA.user_id,
        actor: portalClientA,
      });
      const appendixStart = htmlStandardOn.htmlContent.indexOf('data-invoice-licence-breakdown-appendix="true"');
      expect(appendixStart).toBeGreaterThan(-1);
      const appendixSlice = htmlStandardOn.htmlContent.slice(appendixStart);
      expect(appendixSlice).toContain('Licence Breakdown');
      expect(appendixSlice).toContain(originalProductName);
      expect(appendixSlice).toContain(originalProductSku);
      expect(appendixSlice).toContain('$100.00');
      expect(appendixSlice).toContain('$2,000.00');
      expect(appendixSlice).toContain('Prorated');
      expect(appendixSlice).not.toContain('MUTATED PRODUCT NAME');
      expect(appendixSlice).not.toContain('MUTATED-SKU');

      // Compare every segment's sell total & dates between portal payload and rendered PDF appendix
      for (const seg of breakdown.segments) {
        const expectedDollars = (seg.sellNetAmountMinorUnits / 100).toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        expect(appendixSlice).toContain(`$${expectedDollars}`);
        if (seg.isProrated && seg.coveredDays != null && seg.periodDays != null) {
          expect(appendixSlice).toContain(`${seg.coveredDays}/${seg.periodDays} days`);
        }
      }

      // 2c. Custom template explicitly binding `licenseBreakdown` renders rows inline & suppresses duplicate appendix
      const htmlCustomOn = await pdfService.renderInvoiceHtml({
        invoiceId: finalizedInvoiceId,
        templateId: customTemplateId,
        userId: portalClientA.user_id,
        actor: portalClientA,
      });
      expect(htmlCustomOn.htmlContent).toContain('Custom Product');
      expect(htmlCustomOn.htmlContent).toContain(originalProductName);
      expect(htmlCustomOn.htmlContent).toContain('$2,000.00');
      expect(htmlCustomOn.htmlContent).not.toContain('MUTATED PRODUCT NAME');
      expect(htmlCustomOn.htmlContent).not.toContain('MUTATED-SKU');
      expect(htmlCustomOn.htmlContent).not.toContain('data-invoice-licence-breakdown-appendix="true"');

      // 2d. Optional opt-out omits appendix even when flag is ON
      const htmlOptOut = await pdfService.renderInvoiceHtml({
        invoiceId: finalizedInvoiceId,
        userId: portalClientA.user_id,
        actor: portalClientA,
        includeLicenceBreakdownAppendix: false,
      });
      expect(htmlOptOut.htmlContent).not.toContain('data-invoice-licence-breakdown-appendix="true"');

      // 2e. Portal downloadClientInvoicePdf path executes real PDF rendering with portal actor
      activeCtx.capturedPdfHtml = [];
      activeCtx.user = portalClientA;
      const downloadRes = await downloadClientInvoicePdf(finalizedInvoiceId);
      expect('success' in downloadRes && downloadRes.success).toBe(true);
      expect(activeCtx.capturedPdfHtml.length).toBeGreaterThan(0);
      expect(activeCtx.capturedPdfHtml.at(-1)).toContain('data-invoice-licence-breakdown-appendix="true"');
      expect(activeCtx.capturedPdfHtml.at(-1)).toContain(originalProductName);

      // ── 3. ABSENCE OF BUY-SIDE DATA (PDF HTML + custom template HTML + portal payload) ──
      const portalKeys = collectAllKeys(breakdown);
      for (const forbiddenKey of [
        'costUnitRate',
        'costTotalAmount',
        'costCurrencyCode',
        'costSourceKind',
        'costFinality',
        'supplierOfferId',
        'marginAmountMinorUnits',
        'marginRateDecimal',
        'marginStatus',
        'policyId',
        'policyVersionId',
        'pricingMode',
        'precedenceSource',
        'versionToken',
        'versionStamp',
        'bindingId',
        'bindingIds',
        'snapshotId',
        'segmentId',
        'observationIds',
        'shareIds',
        'evidenceRefs',
      ]) {
        expect(portalKeys.has(forbiddenKey)).toBe(false);
      }

      const combinedCustomerOutput = [
        JSON.stringify(breakdown),
        appendixSlice,
        htmlCustomOn.htmlContent,
      ].join('\n');
      for (const forbiddenSecret of [
        offer.supplier_offer_id,
        offerKey,
        policy.policy_id,
        `secret-margin-policy-${suffix}`,
        binding.binding_id,
        `TopSecretDistributor-${suffix}`,
        `Confidential Wholesale Offer`,
        `wholesale-ev-${suffix}`,
        '80.00',
        '99.45',
        '0.200000',
        'sha256:',
      ]) {
        expect(combinedCustomerOutput).not.toContain(forbiddenSecret);
      }

      // ── 4. CUSTOMER SCOPING, DRAFT PROTECTION, BILLING PROFILE & UNBOUND ISOLATION ──
      // Client B denied via portal action & download & direct PDF render
      activeCtx.user = portalClientB;
      expect(await getClientInvoiceLicenceBreakdown(finalizedInvoiceId)).toMatchObject({
        actionError: 'Invoice not found or access denied',
      });
      expect(await downloadClientInvoicePdf(finalizedInvoiceId)).toMatchObject({
        actionError: 'Invoice not found or access denied',
      });
      await expect(
        pdfService.renderInvoiceHtml({
          invoiceId: finalizedInvoiceId,
          userId: portalClientB.user_id,
          actor: portalClientB,
        })
      ).rejects.toMatchObject({ code: 'forbidden' });

      // Cross-tenant actor denied
      await expect(
        pdfService.renderInvoiceHtml({
          invoiceId: finalizedInvoiceId,
          userId: crossTenantActor.user_id,
          actor: crossTenantActor,
        })
      ).rejects.toMatchObject({ code: 'forbidden' });

      // Billing-profile-restricted Client A portal user (Profile 2 only; invoice is on default Profile 1) denied
      activeCtx.user = portalClientARestricted;
      expect(await getClientInvoiceLicenceBreakdown(finalizedInvoiceId)).toMatchObject({
        permissionError: 'Unauthorized to access invoice data',
      });

      // Draft bound invoice: portal action denied; PDF render for portal actor omits appendix cleanly
      activeCtx.user = portalClientA;
      expect(await getClientInvoiceLicenceBreakdown(draftBoundInvoiceId)).toMatchObject({
        actionError: 'Invoice not found or access denied',
      });
      const draftPortalHtml = await pdfService.renderInvoiceHtml({
        invoiceId: draftBoundInvoiceId,
        userId: portalClientA.user_id,
        actor: portalClientA,
      });
      expect(draftPortalHtml.htmlContent).not.toContain('data-invoice-licence-breakdown-appendix="true"');

      // Internal MSP preview on draft bound invoice IS allowed when flag is ON
      const draftMspHtml = await pdfService.renderInvoiceHtml({
        invoiceId: draftBoundInvoiceId,
        userId: mspOperator.user_id,
        actor: mspOperator,
      });
      expect(draftMspHtml.htmlContent).toContain('data-invoice-licence-breakdown-appendix="true"');

      // Unbound finalized invoice: portal returns null; PDF emits zero appendix
      activeCtx.user = portalClientA;
      expect(await getClientInvoiceLicenceBreakdown(unboundInvoiceId)).toBeNull();
      const unboundHtml = await pdfService.renderInvoiceHtml({
        invoiceId: unboundInvoiceId,
        userId: portalClientA.user_id,
        actor: portalClientA,
      });
      expect(unboundHtml.htmlContent).not.toContain('data-invoice-licence-breakdown-appendix="true"');
    },
    120_000
  );
});
