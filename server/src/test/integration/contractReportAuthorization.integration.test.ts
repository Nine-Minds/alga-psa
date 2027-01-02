/**
 * Who may see which client's rows in the five contract reports and AR aging (real DB).
 *
 * Review finding f1 (PR 4321): a client-portal user holding the client-side `billing:read` grant could
 * read every client's contract figures. Staff limited to certain clients by a bundle rule must likewise
 * see only those clients.
 *
 * Only the session is stubbed. Permissions, the report access gate, product and plan lookups, bundle
 * rules, portfolios and every report query run for real against Postgres, so removing a guard from an
 * action fails here. The contract-report suites that pin arithmetic stub the gate open and cannot.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  setBundleRevisionBaseline,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { STARTER_AUTHORIZATION_BUNDLES } from '@alga-psa/authorization/bundles/starterBundles';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

// The plan floor is only enforced in the enterprise edition, and the flag is read at import.
vi.hoisted(() => {
  process.env.EDITION = 'enterprise';
});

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

let currentUser: any = null;

// The session stub. `hasPermission` is the real one, read from the roles seeded below.
vi.mock('@alga-psa/auth', async () => {
  const rbac = await vi.importActual<typeof import('@alga-psa/auth/rbac')>('@alga-psa/auth/rbac');
  const withAuth = (action: any) => async (...args: any[]) => {
    if (!currentUser) throw new Error('User not authenticated');
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(currentUser.tenant, () =>
      action(currentUser, { tenant: currentUser.tenant }, ...args));
  };
  return {
    withAuth,
    withOptionalAuth: withAuth,
    getSession: async () => ({ user: currentUser }),
    hasPermission: rbac.hasPermission,
  };
});

const DAY_MS = 86_400_000;
const dayFromNow = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);

const CLIENT_A = 'Authz Client A';
const CLIENT_B = 'Authz Client B';

/**
 * Three assignments with distinct amounts, so any total identifies exactly which rows went into it.
 * `SHARED` is owned by client A and assigned to client B. Only an unrestricted viewer sees it: a narrowed
 * viewer is not shown a contract whose owner differs from the assignment's client.
 */
const ALPHA = { name: 'Alpha support', client: CLIENT_A, monthly: 10000, billed: 11000, usedMinutes: 60 };
const BRAVO = { name: 'Bravo support', client: CLIENT_B, monthly: 20000, billed: 22000, usedMinutes: 120 };
const SHARED = { name: 'Alpha-owned, assigned to B', client: CLIENT_B, monthly: 40000, billed: 44000, usedMinutes: 180 };
type Fixture = typeof ALPHA;

/** What a viewer entitled to exactly these assignments must get from the five contract reports. */
function reportsFor(fixtures: Fixture[], blockClients: string[]) {
  const byName = [...fixtures].sort((a, b) => a.name.localeCompare(b.name));
  const sum = (pick: (fixture: Fixture) => number) => fixtures.reduce((total, f) => total + pick(f), 0);
  const money = (totalCents: number) => (fixtures.length ? [{ currencyCode: 'USD', totalCents }] : []);
  return {
    revenue: byName.map((f) => [f.name, f.client, f.monthly, f.billed]),
    expiration: byName.map((f) => [f.name, f.client, f.monthly]),
    bucket: byName.map((f) => [f.name, f.client, f.usedMinutes / 60]),
    hourBlocks: [...blockClients].sort(),
    summary: {
      fixedMrrByCurrency: money(sum((f) => f.monthly)),
      ytdRevenueByCurrency: money(sum((f) => f.billed)),
      activeContractCount: fixtures.length,
      atRiskDecisionCount: fixtures.length,
      variableUsageContractCount: 0,
    },
  };
}

const EVERYTHING = reportsFor([ALPHA, BRAVO, SHARED], [CLIENT_A, CLIENT_B]);
const ONLY_A = reportsFor([ALPHA], [CLIENT_A]);
const ONLY_B = reportsFor([BRAVO], [CLIENT_B]);
const NOTHING = reportsFor([], []);

type RuleSpec = {
  resourceType: string;
  action: string;
  templateKey: string;
  constraintKey?: string;
  config?: Record<string, unknown>;
};

const starterBundle = (key: string) => {
  const bundle = STARTER_AUTHORIZATION_BUNDLES.find((candidate) => candidate.key === key);
  if (!bundle) throw new Error(`Starter bundle ${key} no longer exists`);
  return bundle;
};

describe('contract report and AR aging authorization (real DB)', () => {
  let db: Knex;
  let tenantId: string;
  let clientA: string;
  let clientB: string;
  let reports: typeof import('@alga-psa/billing/actions/contractReportActions');
  let getArAgingReport: typeof import('@alga-psa/billing/actions/arAgingReportActions').getArAgingReport;

  const viewers: Record<string, any> = {};

  const scoped = () => tenantDb(db, tenantId);

  async function createRole(
    portal: 'msp' | 'client',
    name: string,
    permissions: Array<[resource: string, action: string]>,
  ): Promise<string> {
    const roleId = randomUUID();
    const flags = { msp: portal === 'msp', client: portal === 'client' };
    await scoped().table('roles').insert({ tenant: tenantId, role_id: roleId, role_name: name, ...flags });
    for (const [resource, action] of permissions) {
      const permissionId = randomUUID();
      await scoped().table('permissions').insert({
        tenant: tenantId, permission_id: permissionId, resource, action, ...flags,
      });
      await scoped().table('role_permissions').insert({
        tenant: tenantId, role_id: roleId, permission_id: permissionId,
      });
    }
    return roleId;
  }

  async function createViewer(key: string, roleId: string, userType: 'internal' | 'client' = 'internal') {
    const userId = await createUser(db, tenantId, { user_type: userType, first_name: key, last_name: 'Viewer' });
    await scoped().table('user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
    viewers[key] = { user_id: userId, tenant: tenantId, user_type: userType };
  }

  /** Publishes a bundle and assigns it to one viewer, using the real bundle service. */
  async function limit(
    viewerKey: string,
    rules: readonly RuleSpec[],
    portfolio: string[] = [],
    baseline: 'open' | 'closed' = 'open',
  ) {
    const userId = viewers[viewerKey].user_id;
    const actorUserId = viewers.admin.user_id;
    const bundle = await createAuthorizationBundle(db, {
      tenant: tenantId, name: `authz-${viewerKey}-${randomUUID().slice(0, 8)}`, actorUserId,
    });
    const revision = { tenant: tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId };
    if (baseline === 'closed') {
      await setBundleRevisionBaseline(db, { ...revision, baseline });
    }
    for (const rule of rules) {
      await upsertBundleRule(db, { ...revision, ...rule } as any);
    }
    await publishBundleRevision(db as any, revision);
    await createBundleAssignment(db, {
      tenant: tenantId, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId,
    });
    if (portfolio.length) {
      await setUserClientPortfolio(db, { tenant: tenantId, userId, clientIds: portfolio });
    }
  }

  async function seedAssignment(fixture: Fixture, ownerClientId: string, clientId: string, serviceId: string) {
    const contractId = randomUUID();
    const contractLineId = randomUUID();
    const clientContractId = randomUUID();
    const bucketId = randomUUID();
    const invoiceId = randomUUID();

    await scoped().table('contracts').insert({
      tenant: tenantId, contract_id: contractId, contract_name: fixture.name, owner_client_id: ownerClientId,
      status: 'active', is_active: true, is_template: false, currency_code: 'USD', billing_frequency: 'monthly',
    });
    await scoped().table('contract_lines').insert({
      tenant: tenantId, contract_line_id: contractLineId, contract_id: contractId,
      contract_line_name: `${fixture.name} line`, contract_line_type: 'Fixed', billing_frequency: 'monthly',
      custom_rate: fixture.monthly, cadence_owner: 'client', is_template: false, is_active: true,
    });
    await scoped().table('client_contracts').insert({
      tenant: tenantId, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId,
      start_date: dayFromNow(-400), end_date: dayFromNow(60), decision_due_date: dayFromNow(30), is_active: true,
    });
    await scoped().table('contract_line_buckets').insert({
      tenant: tenantId, bucket_id: bucketId, contract_line_id: contractLineId, bucket_name: `${fixture.name} pool`,
      total_minutes: 600, overage_rate: 15000, allow_rollover: false, covers_all_services: false,
    });
    await scoped().table('bucket_usage').insert({
      tenant: tenantId, usage_id: randomUUID(), client_id: clientId, contract_line_id: contractLineId,
      service_catalog_id: serviceId, bucket_id: bucketId,
      period_start: dayFromNow(-1), period_end: dayFromNow(1),
      minutes_used: fixture.usedMinutes, overage_minutes: 0, rolled_over_minutes: 0,
    });
    await scoped().table('invoices').insert({
      tenant: tenantId, invoice_id: invoiceId, client_id: clientId, invoice_number: `AUTHZ-${fixture.billed}`,
      invoice_date: new Date().toISOString(), due_date: dayFromNow(-10), finalized_at: new Date().toISOString(),
      subtotal: fixture.billed, tax: 0, total_amount: fixture.billed, credit_applied: 0,
      status: 'sent', currency_code: 'USD', is_prepayment: false,
    });
    await scoped().table('invoice_charges').insert({
      tenant: tenantId, item_id: randomUUID(), invoice_id: invoiceId, client_contract_id: clientContractId,
      description: fixture.name, quantity: 1, unit_price: fixture.billed, total_price: fixture.billed,
      net_amount: fixture.billed,
    });
  }

  /** Runs all five contract reports as the current user and keeps the parts that identify rows. */
  async function readContractReports() {
    const ok = <T>(value: T) => {
      expect(isActionPermissionError(value) || isActionMessageError(value), JSON.stringify(value)).toBe(false);
      return value as Exclude<T, { permissionError: string } | { actionError: string }>;
    };
    const revenue = ok(await reports.getContractRevenueReport()) as any[];
    const expiration = ok(await reports.getContractExpirationReport()) as any[];
    const bucket = ok(await reports.getBucketUsageReport()) as any[];
    const hourBlocks = ok(await reports.getHourBlockUsageReport()) as any[];
    const summary = ok(await reports.getContractReportSummary());
    const sorted = (rows: unknown[][]) => rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return {
      revenue: sorted(revenue.map((r) => [r.contract_name, r.client_name, r.monthly_recurring, r.total_billed_ytd])),
      expiration: sorted(expiration.map((r) => [r.contract_name, r.client_name, r.monthly_value])),
      bucket: sorted(bucket.map((r) => [r.contract_name, r.client_name, r.used_hours])),
      hourBlocks: hourBlocks.map((r) => r.client_name).sort(),
      summary,
    };
  }

  /** Outstanding balance per client name, from AR aging as the current user. */
  async function readArAging() {
    const report = await getArAgingReport();
    if (!('sections' in report)) throw new Error(`AR aging refused: ${JSON.stringify(report)}`);
    return Object.fromEntries(
      report.sections.flatMap((section) => section.clients.map((row) => [row.clientName, row.total])),
    );
  }

  async function expectEveryReportRefused() {
    const actions = {
      revenue: reports.getContractRevenueReport,
      expiration: reports.getContractExpirationReport,
      bucket: reports.getBucketUsageReport,
      hourBlocks: reports.getHourBlockUsageReport,
      summary: reports.getContractReportSummary,
    };
    const outcomes: Record<string, unknown> = {};
    for (const [name, action] of Object.entries(actions)) {
      const result: unknown = await action();
      outcomes[name] = isActionPermissionError(result) ? 'refused' : result;
    }
    expect(outcomes).toEqual({
      revenue: 'refused', expiration: 'refused', bucket: 'refused', hourBlocks: 'refused', summary: 'refused',
    });
  }

  const as = (viewerKey: string) => {
    currentUser = viewers[viewerKey];
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    tenantId = await createTenant(db, 'Contract report authorization tenant');

    clientA = randomUUID();
    clientB = randomUUID();
    await scoped().table('clients').insert([
      { tenant: tenantId, client_id: clientA, client_name: CLIENT_A },
      { tenant: tenantId, client_id: clientB, client_name: CLIENT_B },
    ]);

    const serviceTypeId = randomUUID();
    const serviceId = randomUUID();
    await scoped().table('service_types').insert({
      id: serviceTypeId, tenant: tenantId, name: 'Authz service type', is_active: true,
    });
    await scoped().table('service_catalog').insert({
      tenant: tenantId, service_id: serviceId, service_name: 'Authz service', billing_method: 'hourly',
      custom_service_type_id: serviceTypeId,
    });

    await seedAssignment(ALPHA, clientA, clientA, serviceId);
    await seedAssignment(BRAVO, clientB, clientB, serviceId);
    await seedAssignment(SHARED, clientA, clientB, serviceId);
    for (const clientId of [clientA, clientB]) {
      await scoped().table('hour_blocks').insert({
        tenant: tenantId, block_id: randomUUID(), client_id: clientId, service_id: serviceId,
        total_minutes: 600, remaining_minutes: 300, hourly_rate: 10000, currency_code: 'USD',
        status: 'active', source_type: 'purchase', purchased_at: new Date().toISOString(),
      });
    }

    const portalBillingRead: Array<[string, string]> = [['billing', 'read']];
    const staff = await createRole('msp', 'Admin', [['billing', 'read'], ['reports', 'read']]);
    await createViewer('admin', staff);
    await createViewer('clientAdmin', await createRole('client', 'Admin', portalBillingRead), 'client');
    await createViewer('clientFinance', await createRole('client', 'Finance', portalBillingRead), 'client');
    await createViewer('noBilling', await createRole('msp', 'Technician', [['reports', 'read']]));
    for (const key of [
      'clientRuleA', 'clientRuleB', 'billingRuleA', 'bothNarrowToB', 'bothDisjoint',
      'emptyClientPortfolio', 'emptyBillingPortfolio', 'closedWithoutBilling',
    ]) {
      await createViewer(key, staff);
    }

    const clientPortfolio: RuleSpec = { resourceType: 'client', action: 'read', templateKey: 'client_portfolio' };
    const selected = (resourceType: string, selectedClientIds: string[]): RuleSpec => ({
      resourceType, action: 'read', templateKey: 'selected_clients', config: { selectedClientIds },
    });
    const financeReviewer = starterBundle('finance-reviewer').rules;

    await limit('clientRuleA', [clientPortfolio], [clientA]);
    await limit('clientRuleB', [clientPortfolio], [clientB]);
    await limit('billingRuleA', financeReviewer, [clientA]);
    await limit('bothNarrowToB', [selected('client', [clientA, clientB]), selected('billing', [clientB])]);
    await limit('bothDisjoint', [selected('client', [clientA]), selected('billing', [clientB])]);
    await limit('emptyClientPortfolio', [clientPortfolio]);
    await limit('emptyBillingPortfolio', financeReviewer);
    await limit('closedWithoutBilling', starterBundle('single-client-technician').rules, [clientA], 'closed');

    reports = await import('@alga-psa/billing/actions/contractReportActions');
    ({ getArAgingReport } = await import('@alga-psa/billing/actions/arAgingReportActions'));
  }, 240_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('1: refuses a portal Client Admin who holds billing:read, in all five reports', async () => {
    as('clientAdmin');
    await expectEveryReportRefused();
  });

  it('2: refuses a portal Client Finance user who holds billing:read, in all five reports', async () => {
    as('clientFinance');
    await expectEveryReportRefused();
  });

  it('3: refuses an internal user without billing:read, in all five reports', async () => {
    as('noBilling');
    await expectEveryReportRefused();
  });

  it('4: shows an unrestricted admin both clients with exact figures', async () => {
    as('admin');
    expect(await readContractReports()).toEqual(EVERYTHING);
    expect(await readArAging()).toEqual({ [CLIENT_A]: ALPHA.billed, [CLIENT_B]: BRAVO.billed + SHARED.billed });
  });

  it('5: limits a client-rule viewer of A to A, not the A-owned contract assigned to B', async () => {
    as('clientRuleA');
    expect(await readContractReports()).toEqual(ONLY_A);
  });

  it('5: hides the A-owned contract assigned to B from a client-rule viewer of B', async () => {
    as('clientRuleB');
    expect(await readContractReports()).toEqual(ONLY_B);
  });

  it('5: limits AR aging for a client-rule viewer', async () => {
    as('clientRuleA');
    expect(await readArAging()).toEqual({ [CLIENT_A]: ALPHA.billed });
  });

  it('6: limits a viewer restricted on billing (Finance Reviewer) to their portfolio', async () => {
    as('billingRuleA');
    expect(await readContractReports()).toEqual(ONLY_A);
  });

  it('6: limits AR aging for a viewer restricted on billing', async () => {
    as('billingRuleA');
    expect(await readArAging()).toEqual({ [CLIENT_A]: ALPHA.billed });
  });

  it('7: shows only clients allowed by both the client rule and the billing rule', async () => {
    as('bothNarrowToB');
    expect(await readContractReports()).toEqual(ONLY_B);
    as('bothDisjoint');
    expect(await readContractReports()).toEqual(NOTHING);
  });

  it('8: gives a client-rule viewer with an empty portfolio no rows and zero totals', async () => {
    as('emptyClientPortfolio');
    expect(await readContractReports()).toEqual(NOTHING);
  });

  it('8: gives a billing-rule viewer with an empty portfolio no rows and zero totals', async () => {
    as('emptyBillingPortfolio');
    expect(await readContractReports()).toEqual(NOTHING);
  });

  it('9: shows nothing under a closed bundle that does not name billing', async () => {
    as('closedWithoutBilling');
    expect(await readContractReports()).toEqual(NOTHING);
  });
});
