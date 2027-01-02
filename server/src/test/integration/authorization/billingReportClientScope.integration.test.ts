/**
 * Real-database integration tests for client and billing bundle scope across
 * the REST AR aging endpoint and the per-client billing report actions:
 * - FinancialService.getAgingReport
 * - getRecentClientInvoices
 * - getRemainingBucketUnits
 * - getUsageDataMetrics
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
  type BundleBaseline,
} from '@alga-psa/authorization/bundles/service';
import { STARTER_AUTHORIZATION_BUNDLES } from '@alga-psa/authorization/bundles/starterBundles';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';

vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

const session = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  user: null as any,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: session.db, tenant: session.tenant })),
  };
});

vi.mock('@alga-psa/auth', () => {
  const withAuth = (action: any) => async (...args: any[]) => {
    if (!session.user) throw new Error('User not authenticated');
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(session.tenant, () =>
      action(session.user, { tenant: session.tenant }, ...args));
  };
  return {
    withAuth,
    withOptionalAuth: withAuth,
    getSession: async () => ({ user: session.user }),
    hasPermission: vi.fn(async () => true),
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('server/src/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(async () => true),
}));

import { FinancialService } from 'server/src/lib/api/services/FinancialService';
import { ForbiddenError } from 'server/src/lib/api/middleware/apiMiddleware';
import { getRecentClientInvoices } from '@alga-psa/reporting/actions/report-actions/getRecentClientInvoices';
import { getRemainingBucketUnits } from '@alga-psa/reporting/actions/report-actions/getRemainingBucketUnits';
import { getUsageDataMetrics } from '@alga-psa/reporting/actions/report-actions/getUsageDataMetrics';

type ClientKey = 'a' | 'b' | 'c';
type ViewerKey = 'unrestricted' | 'clientRule' | 'billingRule' | 'both' | 'closedBundle';

interface BundleRuleInput {
  resourceType: string;
  action: string;
  templateKey: string;
  constraintKey?: string | null;
  config?: Record<string, unknown>;
}

const CLIENT_KEYS: readonly ClientKey[] = ['a', 'b', 'c'];
const BUCKET_DATE = '2026-03-15';
const USAGE_RANGE = { startDate: '2026-03-01', endDate: '2026-03-31' };
const OUT_OF_SCOPE_KEY = 'msp/reports:errors.report.clientOutOfScope';

const CLIENT_FIXTURES: Record<
  ClientKey,
  {
    name: string;
    invoiceNumber: string;
    invoiceAmount: number;
    currency: string;
    bucketName: string;
    bucketTotalMinutes: number;
    bucketUsedMinutes: number;
    usageQuantity: number;
  }
> = {
  a: {
    name: 'Scope Client A',
    invoiceNumber: 'BCS-INV-A',
    invoiceAmount: 1100,
    currency: 'USD',
    bucketName: 'Pool A',
    bucketTotalMinutes: 600,
    bucketUsedMinutes: 60,
    usageQuantity: 11,
  },
  b: {
    name: 'Scope Client B',
    invoiceNumber: 'BCS-INV-B',
    invoiceAmount: 2200,
    currency: 'USD',
    bucketName: 'Pool B',
    bucketTotalMinutes: 900,
    bucketUsedMinutes: 120,
    usageQuantity: 22,
  },
  c: {
    name: 'Scope Client C',
    invoiceNumber: 'BCS-INV-C',
    invoiceAmount: 4400,
    currency: 'EUR',
    bucketName: 'Pool C',
    bucketTotalMinutes: 1200,
    bucketUsedMinutes: 180,
    usageQuantity: 33,
  },
};

const HOOK_TIMEOUT = 240_000;

describe('billing report client scope (real DB)', () => {
  let db: Knex;
  let tenantId: string;
  let adminUserId: string;
  let serviceId: string;
  let serviceName: string;
  let portalContactA: string;
  let portalUserA: string;

  const clientIds: Record<ClientKey, string> = {
    a: randomUUID(),
    b: randomUUID(),
    c: randomUUID(),
  };
  const invoiceIds: Record<ClientKey, string> = {
    a: randomUUID(),
    b: randomUUID(),
    c: randomUUID(),
  };
  const contractLineIds: Record<ClientKey, string> = {
    a: randomUUID(),
    b: randomUUID(),
    c: randomUUID(),
  };
  const viewerIds: Record<ViewerKey, string> = {
    unrestricted: '',
    clientRule: '',
    billingRule: '',
    both: '',
    closedBundle: '',
  };

  function makeInternalUser(userId: string) {
    return {
      user_id: userId,
      tenant: tenantId,
      user_type: 'internal' as const,
      roles: [],
    };
  }

  function actAsInternal(userId: string) {
    session.tenant = tenantId;
    session.user = makeInternalUser(userId);
  }

  async function publishAndAssignBundle(options: {
    targetUserId: string;
    name: string;
    rules: readonly BundleRuleInput[];
    baseline?: BundleBaseline;
  }): Promise<void> {
    const bundle = await createAuthorizationBundle(db, {
      tenant: tenantId,
      name: `${options.name}-${randomUUID().slice(0, 6)}`,
      actorUserId: adminUserId,
    });
    for (const rule of options.rules) {
      await upsertBundleRule(db, {
        tenant: tenantId,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        resourceType: rule.resourceType,
        action: rule.action,
        templateKey: rule.templateKey,
        constraintKey: rule.constraintKey ?? null,
        config: rule.config ?? {},
        actorUserId: adminUserId,
      });
    }
    await publishBundleRevision(db as any, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      baseline: options.baseline,
      actorUserId: adminUserId,
    });
    await createBundleAssignment(db, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: options.targetUserId,
      actorUserId: adminUserId,
    });
  }

  function expectedAgingSections(allowedKeys: readonly ClientKey[]) {
    if (allowedKeys.length === 0) {
      return [
        {
          currency_code: 'USD',
          grand_total: 0,
          clients: [] as Array<{ client_id: string; total_outstanding: number }>,
        },
      ];
    }

    const byCurrency = new Map<string, Array<{ client_id: string; total_outstanding: number }>>();
    for (const key of allowedKeys) {
      const fixture = CLIENT_FIXTURES[key];
      const rows = byCurrency.get(fixture.currency) ?? [];
      rows.push({ client_id: clientIds[key], total_outstanding: fixture.invoiceAmount });
      byCurrency.set(fixture.currency, rows);
    }

    return [...byCurrency.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency_code, rows]) => ({
        currency_code,
        grand_total: rows.reduce((sum, row) => sum + row.total_outstanding, 0),
        clients: rows.sort((left, right) => left.client_id.localeCompare(right.client_id)),
      }));
  }

  function normalizeAgingSections(report: {
    by_currency: Array<{
      currency_code: string;
      summary: { grand_total: number };
      clients: Array<{ client_id: string; total_outstanding: number }>;
    }>;
  }) {
    return report.by_currency.map((section) => ({
      currency_code: section.currency_code,
      grand_total: section.summary.grand_total,
      clients: section.clients
        .map((row) => ({ client_id: row.client_id, total_outstanding: row.total_outstanding }))
        .sort((left, right) => left.client_id.localeCompare(right.client_id)),
    }));
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.db = db;

    const mark = randomUUID().slice(0, 8);
    tenantId = await createTenant(db, `Billing report scope ${mark}`);
    session.tenant = tenantId;

    adminUserId = await createUser(db, tenantId, {
      email: `bcs-admin-${mark}@example.com`,
      first_name: 'Ada',
      last_name: 'Admin',
      user_type: 'internal',
    });
    viewerIds.unrestricted = await createUser(db, tenantId, {
      email: `bcs-unrestricted-${mark}@example.com`,
      first_name: 'Uma',
      last_name: 'Unrestricted',
      user_type: 'internal',
    });
    viewerIds.clientRule = await createUser(db, tenantId, {
      email: `bcs-client-rule-${mark}@example.com`,
      first_name: 'Clara',
      last_name: 'ClientRule',
      user_type: 'internal',
    });
    viewerIds.billingRule = await createUser(db, tenantId, {
      email: `bcs-billing-rule-${mark}@example.com`,
      first_name: 'Ben',
      last_name: 'BillingRule',
      user_type: 'internal',
    });
    viewerIds.both = await createUser(db, tenantId, {
      email: `bcs-both-${mark}@example.com`,
      first_name: 'Bettina',
      last_name: 'BothRules',
      user_type: 'internal',
    });
    viewerIds.closedBundle = await createUser(db, tenantId, {
      email: `bcs-closed-${mark}@example.com`,
      first_name: 'Theo',
      last_name: 'Technician',
      user_type: 'internal',
    });

    const scopedDb = tenantDb(db, tenantId);

    for (const key of CLIENT_KEYS) {
      await scopedDb.table('clients').insert({
        tenant: tenantId,
        client_id: clientIds[key],
        client_name: CLIENT_FIXTURES[key].name,
        billing_cycle: 'monthly',
        is_tax_exempt: false,
      });
    }

    const serviceTypeId = randomUUID();
    serviceId = randomUUID();
    serviceName = `Managed Endpoints ${mark}`;
    await scopedDb.table('service_types').insert({
      tenant: tenantId,
      id: serviceTypeId,
      name: `Managed Services ${mark}`,
    });
    await scopedDb.table('service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: serviceName,
      custom_service_type_id: serviceTypeId,
      billing_method: 'per_unit',
      unit_of_measure: 'endpoints',
    });

    for (const key of CLIENT_KEYS) {
      const fixture = CLIENT_FIXTURES[key];
      const clientId = clientIds[key];

      // 1. Unpaid, finalized, non-prepayment receivable invoice
      await scopedDb.table('invoices').insert({
        tenant: tenantId,
        invoice_id: invoiceIds[key],
        client_id: clientId,
        invoice_number: fixture.invoiceNumber,
        invoice_date: '2026-03-01T00:00:00Z',
        due_date: '2026-03-10',
        subtotal: fixture.invoiceAmount,
        tax: 0,
        total_amount: fixture.invoiceAmount,
        credit_applied: 0,
        status: 'sent',
        currency_code: fixture.currency,
        is_prepayment: false,
        finalized_at: '2026-03-01T00:00:00Z',
        billing_profile_id: null,
      });

      // 2. Active bucket pool and current-period usage
      const contractId = randomUUID();
      const lineId = contractLineIds[key];
      const bucketId = randomUUID();
      await scopedDb.table('contracts').insert({
        tenant: tenantId,
        contract_id: contractId,
        contract_name: `Contract ${key.toUpperCase()}`,
        owner_client_id: clientId,
        is_template: false,
        status: 'active',
        currency_code: fixture.currency,
      });
      await scopedDb.table('contract_lines').insert({
        tenant: tenantId,
        contract_line_id: lineId,
        contract_id: contractId,
        contract_line_name: `Retainer ${key.toUpperCase()}`,
        contract_line_type: 'Bucket',
        billing_frequency: 'monthly',
        cadence_owner: 'client',
        is_template: false,
        is_active: true,
      });
      await scopedDb.table('client_contracts').insert({
        tenant: tenantId,
        client_contract_id: randomUUID(),
        client_id: clientId,
        contract_id: contractId,
        start_date: '2026-03-01',
        end_date: null,
        is_active: true,
      });
      await scopedDb.table('contract_line_buckets').insert({
        tenant: tenantId,
        bucket_id: bucketId,
        contract_line_id: lineId,
        bucket_name: fixture.bucketName,
        total_minutes: fixture.bucketTotalMinutes,
        overage_rate: 15000,
        allow_rollover: false,
        covers_all_services: true,
      });
      await scopedDb.table('bucket_usage').insert({
        tenant: tenantId,
        usage_id: randomUUID(),
        client_id: clientId,
        contract_line_id: lineId,
        service_catalog_id: serviceId,
        bucket_id: bucketId,
        period_start: '2026-03-01',
        period_end: '2026-04-01',
        minutes_used: fixture.bucketUsedMinutes,
        overage_minutes: 0,
        rolled_over_minutes: 0,
      });

      // 3. Usage tracking record within the query date range
      await scopedDb.table('usage_tracking').insert({
        tenant: tenantId,
        client_id: clientId,
        service_id: serviceId,
        usage_date: '2026-03-10',
        quantity: fixture.usageQuantity,
        invoiced: false,
      });
    }

    // Client-portal contact and user belonging to client A
    portalContactA = randomUUID();
    await scopedDb.table('contacts').insert({
      tenant: tenantId,
      contact_name_id: portalContactA,
      full_name: `Portal Contact A ${mark}`,
      client_id: clientIds.a,
      email: `portal-a-${mark}@example.com`,
      is_inactive: false,
    });
    portalUserA = await createUser(db, tenantId, {
      email: `portal-user-a-${mark}@example.com`,
      first_name: 'Pat',
      last_name: 'Portal',
      user_type: 'client',
    });

    // Viewer 2: client rule limiting to A and B
    await publishAndAssignBundle({
      targetUserId: viewerIds.clientRule,
      name: 'client-ab',
      rules: [
        {
          resourceType: 'client',
          action: 'read',
          templateKey: 'selected_clients',
          config: { selectedClientIds: [clientIds.a, clientIds.b] },
        },
      ],
    });

    // Viewer 3: shipped Finance Reviewer rules with portfolio A
    const financeReviewerStarter = STARTER_AUTHORIZATION_BUNDLES.find(
      (bundle) => bundle.key === 'finance-reviewer',
    );
    if (!financeReviewerStarter) {
      throw new Error('Missing finance-reviewer starter bundle definition');
    }
    await publishAndAssignBundle({
      targetUserId: viewerIds.billingRule,
      name: 'finance-reviewer',
      rules: financeReviewerStarter.rules,
      baseline: financeReviewerStarter.baseline,
    });
    await setUserClientPortfolio(db, {
      tenant: tenantId,
      userId: viewerIds.billingRule,
      clientIds: [clientIds.a],
    });

    // Viewer 4: client rule A, B intersected with billing rule B, C
    await publishAndAssignBundle({
      targetUserId: viewerIds.both,
      name: 'client-ab-billing-bc',
      rules: [
        {
          resourceType: 'client',
          action: 'read',
          templateKey: 'selected_clients',
          config: { selectedClientIds: [clientIds.a, clientIds.b] },
        },
        {
          resourceType: 'billing',
          action: 'read',
          templateKey: 'selected_clients',
          config: { selectedClientIds: [clientIds.b, clientIds.c] },
        },
      ],
    });

    // Viewer 5: shipped single-client technician closed bundle with portfolio A (omits billing)
    const singleClientTechStarter = STARTER_AUTHORIZATION_BUNDLES.find(
      (bundle) => bundle.key === 'single-client-technician',
    );
    if (!singleClientTechStarter) {
      throw new Error('Missing single-client-technician starter bundle definition');
    }
    await publishAndAssignBundle({
      targetUserId: viewerIds.closedBundle,
      name: 'single-client-technician',
      rules: singleClientTechStarter.rules,
      baseline: singleClientTechStarter.baseline ?? 'closed',
    });
    await setUserClientPortfolio(db, {
      tenant: tenantId,
      userId: viewerIds.closedBundle,
      clientIds: [clientIds.a],
    });
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    actAsInternal(viewerIds.unrestricted);
  });

  afterAll(async () => {
    if (!db) return;
    try {
      const { rows } = await db.raw(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.column_name = 'tenant'`);
      let pending: string[] = rows.map((row: { table_name: string }) => row.table_name);
      for (let pass = 0; pass < 12 && pending.length; pass++) {
        const blocked: string[] = [];
        for (const table of pending) {
          try {
            await db.raw('DELETE FROM ?? WHERE tenant = ?::uuid', [table, tenantId]);
          } catch {
            blocked.push(table);
          }
        }
        if (blocked.length === pending.length) break;
        pending = blocked;
      }
    } catch {
      // Best-effort cleanup of disposable test tenant
    }
    await db.destroy();
  }, 120_000);

  const viewerMatrix: ReadonlyArray<{
    title: string;
    viewer: ViewerKey;
    allowed: readonly ClientKey[];
  }> = [
    {
      title: 'shows all clients for an unrestricted viewer',
      viewer: 'unrestricted',
      allowed: ['a', 'b', 'c'],
    },
    {
      title: 'shows only clients allowed by the client rule',
      viewer: 'clientRule',
      allowed: ['a', 'b'],
    },
    {
      title: 'shows only clients allowed by the billing rule',
      viewer: 'billingRule',
      allowed: ['a'],
    },
    {
      title: 'shows only clients allowed by both the client rule and the billing rule',
      viewer: 'both',
      allowed: ['b'],
    },
    {
      title: 'returns empty aging and refuses client billing actions under a closed bundle omitting billing',
      viewer: 'closedBundle',
      allowed: [],
    },
  ];

  function createFinancialService(): FinancialService {
    const service = new FinancialService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
    return service;
  }

  describe.each(viewerMatrix)('$title', ({ viewer, allowed }) => {
    it('enforces scope on FinancialService.getAgingReport with and without client_id', async () => {
      const { runWithTenant } = await import('@alga-psa/db');
      const service = createFinancialService();
      const userId = viewerIds[viewer];
      const context = {
        userId,
        tenant: tenantId,
        user: makeInternalUser(userId),
      };

      // Unfiltered aging report
      const unfiltered = await runWithTenant(tenantId, () =>
        service.getAgingReport(undefined, context),
      );
      const expectedSections = expectedAgingSections(allowed);
      expect(normalizeAgingSections(unfiltered.data)).toEqual(expectedSections);

      const expectedClientIds = allowed.map((key) => clientIds[key]).sort();
      const actualAllClientIds = unfiltered.data.by_currency
        .flatMap((section) => section.clients.map((row) => row.client_id))
        .sort();
      expect(actualAllClientIds).toEqual(expectedClientIds);

      if (allowed.length === 0) {
        expect(unfiltered.data.clients).toEqual([]);
        expect(unfiltered.data.summary.grand_total).toBe(0);
      }

      // Per-client aging report
      for (const key of CLIENT_KEYS) {
        const clientId = clientIds[key];
        const fixture = CLIENT_FIXTURES[key];
        if (allowed.includes(key)) {
          const single = await runWithTenant(tenantId, () =>
            service.getAgingReport(clientId, context),
          );
          expect(normalizeAgingSections(single.data)).toEqual([
            {
              currency_code: fixture.currency,
              grand_total: fixture.invoiceAmount,
              clients: [{ client_id: clientId, total_outstanding: fixture.invoiceAmount }],
            },
          ]);
          expect(single.data.summary.grand_total).toBe(fixture.invoiceAmount);
        } else {
          await expect(
            runWithTenant(tenantId, () => service.getAgingReport(clientId, context)),
          ).rejects.toThrow(ForbiddenError);
        }
      }
    });

    it('enforces scope on getRecentClientInvoices, getRemainingBucketUnits, and getUsageDataMetrics', async () => {
      actAsInternal(viewerIds[viewer]);

      for (const key of CLIENT_KEYS) {
        const clientId = clientIds[key];
        const fixture = CLIENT_FIXTURES[key];

        const invoices = await getRecentClientInvoices({ clientId });
        const buckets = await getRemainingBucketUnits({ clientId, currentDate: BUCKET_DATE });
        const usage = await getUsageDataMetrics({ clientId, ...USAGE_RANGE });

        if (allowed.includes(key)) {
          expect(invoices).toEqual([
            expect.objectContaining({
              invoice_id: invoiceIds[key],
              invoice_number: fixture.invoiceNumber,
              currency_code: fixture.currency,
              balance_due: fixture.invoiceAmount,
            }),
          ]);
          expect(Number((invoices as Array<{ total_amount: number | string }>)[0].total_amount)).toBe(
            fixture.invoiceAmount,
          );
          expect(buckets).toEqual([
            expect.objectContaining({
              contract_line_id: contractLineIds[key],
              display_label: fixture.bucketName,
              total_minutes: fixture.bucketTotalMinutes,
              minutes_used: fixture.bucketUsedMinutes,
              remaining_minutes: fixture.bucketTotalMinutes - fixture.bucketUsedMinutes,
            }),
          ]);
          expect(usage).toEqual([
            expect.objectContaining({
              service_id: serviceId,
              service_name: serviceName,
              total_quantity: fixture.usageQuantity,
            }),
          ]);
        } else {
          expect(invoices).toMatchObject({
            permissionError: expect.any(String),
            messageKey: OUT_OF_SCOPE_KEY,
          });
          expect(buckets).toMatchObject({
            permissionError: expect.any(String),
            messageKey: OUT_OF_SCOPE_KEY,
          });
          expect(usage).toMatchObject({
            permissionError: expect.any(String),
            messageKey: OUT_OF_SCOPE_KEY,
          });
        }
      }
    });
  });

  it('applies the owning user billing rule to an API key caller on FinancialService.getAgingReport', async () => {
    const { runWithTenant } = await import('@alga-psa/db');
    const service = createFinancialService();
    const ownerId = viewerIds.billingRule;

    const userResult = await runWithTenant(tenantId, () =>
      service.getAgingReport(undefined, {
        userId: ownerId,
        tenant: tenantId,
        user: makeInternalUser(ownerId),
      }),
    );
    // apiMiddleware stamps apiKeyId onto the owning user object on REST API key contexts.
    const apiKeyId = randomUUID();
    const apiKeyContext = {
      userId: ownerId,
      tenant: tenantId,
      apiKeyId,
      user: {
        ...makeInternalUser(ownerId),
        apiKeyId,
      },
    };
    const apiKeyResult = await runWithTenant(tenantId, () =>
      service.getAgingReport(undefined, apiKeyContext),
    );

    expect(normalizeAgingSections(apiKeyResult.data)).toEqual(expectedAgingSections(['a']));
    expect(normalizeAgingSections(apiKeyResult.data)).toEqual(normalizeAgingSections(userResult.data));
    expect(apiKeyResult.data.summary).toEqual(userResult.data.summary);
    expect(apiKeyResult.data.clients).toEqual(userResult.data.clients);

    const allowedSingle = await runWithTenant(tenantId, () =>
      service.getAgingReport(clientIds.a, apiKeyContext),
    );
    expect(allowedSingle.data.summary.grand_total).toBe(CLIENT_FIXTURES.a.invoiceAmount);

    await expect(
      runWithTenant(tenantId, () => service.getAgingReport(clientIds.b, apiKeyContext)),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      runWithTenant(tenantId, () => service.getAgingReport(clientIds.c, apiKeyContext)),
    ).rejects.toThrow(ForbiddenError);
  });

  it('allows a client portal user to read recent invoices for their own client', async () => {
    session.tenant = tenantId;
    session.user = {
      user_id: portalUserA,
      tenant: tenantId,
      user_type: 'client',
      contact_id: portalContactA,
      roles: [],
    };

    const ownInvoices = await getRecentClientInvoices({ clientId: clientIds.a });
    expect(ownInvoices).toEqual([
      expect.objectContaining({
        invoice_id: invoiceIds.a,
        invoice_number: CLIENT_FIXTURES.a.invoiceNumber,
        currency_code: CLIENT_FIXTURES.a.currency,
        balance_due: CLIENT_FIXTURES.a.invoiceAmount,
      }),
    ]);
    expect(Number((ownInvoices as Array<{ total_amount: number | string }>)[0].total_amount)).toBe(
      CLIENT_FIXTURES.a.invoiceAmount,
    );

    const otherClient = await getRecentClientInvoices({ clientId: clientIds.b });
    expect(otherClient).toMatchObject({
      permissionError: expect.any(String),
      messageKey: 'msp/invoicing:errors.permissions.otherClientInvoices',
    });
  });
});
