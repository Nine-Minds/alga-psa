/**
 * Who may run the profitability report, against the real database.
 *
 * The four profitability actions share one gate. The other profitability suite stubs it open to pin the
 * arithmetic; this one runs the real `assertReportAccess`, the real `hasPermission` over the onboarding
 * roles and real published bundles, so a viewer limited to some clients can never be handed every
 * client's revenue, cost and margin. Only the session, the product and the tier are stubbed.
 *
 * Two clients, each with invoice revenue and costed ticket labor, so every action has something to leak.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { STARTER_AUTHORIZATION_BUNDLES } from '@alga-psa/authorization/bundles/starterBundles';
import { hasPermission } from '@alga-psa/auth/rbac';

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

const session = vi.hoisted(() => ({
  db: null as unknown as import('knex').Knex,
  user: null as null | { user_id: string; tenant: string; user_type: 'internal' | 'client' },
}));

// The session is stubbed; the permission check behind it is the real one.
vi.mock('@alga-psa/auth', async () => {
  const { hasPermission: realHasPermission } = await vi.importActual<typeof import('@alga-psa/auth/rbac')>(
    '@alga-psa/auth/rbac',
  );
  const withAuth = (action: any) => async (...args: any[]) => {
    const user = session.user!;
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(user.tenant, () => action(user, { tenant: user.tenant }, ...args));
  };
  return { withAuth, withOptionalAuth: withAuth, hasPermission: realHasPermission };
});

vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: vi.fn(async () => ({ rawProductCode: 'psa' })),
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isEnterprise: true,
}));

vi.mock('@alga-psa/licensing', () => ({ resolveTenantTier: vi.fn(async () => 'pro') }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: session.db, tenant: session.user?.tenant })),
  };
});

const RANGE = { startDate: '2025-06-01', endDate: '2025-06-30' };
/** Cents per hour. */
const COST_RATE = 6000;

// Client A: 1111.00 of revenue and one hour of labor. Client B: 2222.00 and two hours.
const A = { name: 'Zephyr Orchard Holdings', revenue: 111100, minutes: 60, labor: 6000, margin: 105100 };
const B = { name: 'Quillon Harbour Freight', revenue: 222200, minutes: 120, labor: 12000, margin: 210200 };
const TOTAL = { revenue: 333300, minutes: 180, labor: 18000, margin: 315300 };

const RAW_SQL = 'msp/reports:errors.report.clientScopeRefused.raw_sql';
const INTERNAL_ONLY = 'msp/reports:errors.report.access.internalOnly';
const BILLING_READ = 'msp/billing:errors.permissions.billingRead';

type ActionName =
  | 'getProfitabilitySummary'
  | 'getClientProfitability'
  | 'getAgreementProfitability'
  | 'getTicketProfitability';

const ACTIONS: ActionName[] = [
  'getProfitabilitySummary',
  'getClientProfitability',
  'getAgreementProfitability',
  'getTicketProfitability',
];

interface Books {
  tenant: string;
  clientA: string;
  clientB: string;
  ticketA: string;
  ticketB: string;
}

type Viewer = NonNullable<typeof session.user>;

describe('profitability report access (real DB)', () => {
  let db: Knex;
  let actions: typeof import('@alga-psa/billing/actions/profitabilityReportActions');
  /** A tenant where some staff are restricted by published bundles. */
  let books: Books;
  /** A tenant that publishes no bundle at all. */
  let openBooks: Books;
  const viewers = {} as Record<
    | 'billingRule'
    | 'financeReviewer'
    | 'closedBundle'
    | 'clientRule'
    | 'portalAdmin'
    | 'portalFinance'
    | 'noBillingRead'
    | 'admin'
    | 'finance'
    | 'openAdmin'
    | 'openFinance',
    Viewer
  >;

  async function addUser(tenant: string, roleName: string, userType: 'internal' | 'client' = 'internal') {
    const userId = await createUser(db, tenant, { user_type: userType });
    const scopedDb = tenantDb(db, tenant);
    const role = await scopedDb.table('roles')
      .where({ role_name: roleName, [userType === 'client' ? 'client' : 'msp']: true })
      .first('role_id');
    await scopedDb.table('user_roles').insert({ tenant, user_id: userId, role_id: role.role_id });
    return { user_id: userId, tenant, user_type: userType } satisfies Viewer;
  }

  async function seedBooks(label: string): Promise<Books> {
    const tenant = await createTenant(db, label);
    const require_ = (await import('node:module')).createRequire(import.meta.url);
    const onboarding = path.resolve(__dirname, '../../../../../ee/server/seeds/onboarding/psa');
    for (const seed of ['01_roles.cjs', '02_permissions.cjs', '03_role_permissions.cjs']) {
      await require_(path.join(onboarding, seed)).seed(db, tenant);
    }

    const scopedDb = tenantDb(db, tenant);
    const worker = await createUser(db, tenant, { user_type: 'internal' });
    await scopedDb.table('user_cost_rates').insert({
      tenant,
      user_id: null,
      cost_rate: COST_RATE,
      effective_from: '2025-01-01',
      effective_to: null,
    });

    const seeded = { tenant, clientA: randomUUID(), clientB: randomUUID(), ticketA: randomUUID(), ticketB: randomUUID() };
    for (const [clientId, ticketId, figures, ticketNumber] of [
      [seeded.clientA, seeded.ticketA, A, 'PA-1'],
      [seeded.clientB, seeded.ticketB, B, 'PA-2'],
    ] as const) {
      await scopedDb.table('clients').insert({ tenant, client_id: clientId, client_name: figures.name });
      await scopedDb.table('tickets').insert({
        tenant,
        ticket_id: ticketId,
        ticket_number: ticketNumber,
        title: `Work for ${figures.name}`,
        client_id: clientId,
        entered_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await scopedDb.table('time_entries').insert({
        tenant,
        entry_id: randomUUID(),
        user_id: worker,
        work_item_id: ticketId,
        work_item_type: 'ticket',
        start_time: '2025-06-10T08:00:00Z',
        end_time: new Date(Date.parse('2025-06-10T08:00:00Z') + figures.minutes * 60_000).toISOString(),
        billable_duration: figures.minutes,
        approval_status: 'APPROVED',
        work_date: '2025-06-10',
        work_timezone: 'UTC',
        invoiced: false,
      });
      const invoiceId = randomUUID();
      await scopedDb.table('invoices').insert({
        tenant,
        invoice_id: invoiceId,
        client_id: clientId,
        invoice_number: `PA-${invoiceId.slice(0, 8)}`,
        invoice_date: '2025-06-28T12:00:00Z',
        due_date: '2025-07-28T12:00:00Z',
        subtotal: figures.revenue,
        tax: 0,
        total_amount: figures.revenue,
        credit_applied: 0,
        status: 'sent',
        currency_code: 'USD',
      });
      await scopedDb.table('invoice_charges').insert({
        tenant,
        item_id: randomUUID(),
        invoice_id: invoiceId,
        description: 'Services',
        quantity: 1,
        unit_price: figures.revenue,
        net_amount: figures.revenue,
        tax_amount: 0,
        total_price: figures.revenue,
        is_manual: false,
      });
    }
    return seeded;
  }

  /** Publish a bundle holding `rules` and assign it to one user. */
  async function restrict(
    viewer: Viewer,
    rules: Array<{ resourceType: string; action: string; templateKey?: string; constraintKey?: string; config?: Record<string, unknown> }>,
    baseline?: 'closed',
  ) {
    const actorUserId = viewers.admin.user_id;
    const tenant = viewer.tenant;
    const bundle = await createAuthorizationBundle(db, { tenant, name: `bundle-${randomUUID()}`, actorUserId });
    for (const rule of rules) {
      await upsertBundleRule(db, {
        tenant,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        resourceType: rule.resourceType,
        action: rule.action,
        templateKey: rule.templateKey ?? null,
        constraintKey: rule.constraintKey ?? null,
        config: rule.config ?? {},
        actorUserId,
      } as any);
    }
    await publishBundleRevision(db as any, {
      tenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      baseline,
      actorUserId,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: viewer.user_id,
      actorUserId,
    });
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.db = db;

    books = await seedBooks('Profitability access tenant');
    openBooks = await seedBooks('Profitability access tenant without bundles');

    const tenant = books.tenant;
    viewers.admin = await addUser(tenant, 'Admin');
    viewers.finance = await addUser(tenant, 'Finance');
    viewers.billingRule = await addUser(tenant, 'Finance');
    viewers.financeReviewer = await addUser(tenant, 'Finance');
    viewers.closedBundle = await addUser(tenant, 'Finance');
    viewers.clientRule = await addUser(tenant, 'Finance');
    viewers.noBillingRead = await addUser(tenant, 'Technician');
    viewers.portalAdmin = await addUser(tenant, 'Admin', 'client');
    viewers.portalFinance = await addUser(tenant, 'Finance', 'client');
    viewers.openAdmin = await addUser(openBooks.tenant, 'Admin');
    viewers.openFinance = await addUser(openBooks.tenant, 'Finance');

    const onlyClientA = { templateKey: 'selected_clients', config: { selectedClientIds: [books.clientA] } };
    await restrict(viewers.billingRule, [{ resourceType: 'billing', action: 'read', ...onlyClientA }]);
    await restrict(viewers.clientRule, [{ resourceType: 'client', action: 'read', ...onlyClientA }]);
    // Names `client` with a rule that sets no client limit, and does not name `billing`.
    await restrict(viewers.closedBundle, [{ resourceType: 'client', action: 'read', templateKey: 'own' }], 'closed');

    // The shipped starter bundle, rule for rule.
    const starter = STARTER_AUTHORIZATION_BUNDLES.find((bundle) => bundle.key === 'finance-reviewer')!;
    await restrict(viewers.financeReviewer, starter.rules as any);
    await tenantDb(db, tenant).table('user_client_portfolios').insert({
      tenant,
      user_id: viewers.financeReviewer.user_id,
      client_id: books.clientA,
    });

    actions = await import('@alga-psa/billing/actions/profitabilityReportActions');
  }, 600_000);

  afterAll(async () => {
    await db?.destroy();
  });

  const run = (viewer: Viewer, action: ActionName, extra: { clientId?: string } = {}): Promise<any> => {
    session.user = viewer;
    return (actions[action] as any)({ ...RANGE, ...extra });
  };

  async function expectRefused(viewer: Viewer, action: ActionName, messageKey: string, extra: { clientId?: string } = {}) {
    const result = await run(viewer, action, extra);

    expect(result).toMatchObject({ messageKey });
    const payload = JSON.stringify(result);
    for (const leak of [A, B, TOTAL].flatMap((figures) => Object.values(figures))) {
      expect(payload).not.toContain(String(leak));
    }
  }

  async function expectBothClients(viewer: Viewer, seeded: Books, action: ActionName) {
    const result = await run(viewer, action);
    const figures = (row: any) => ({
      revenue: row.revenue,
      minutes: row.totalMinutes,
      labor: row.laborCost,
      margin: row.margin,
    });
    const byClient = (rows: any[]) => {
      const totals = new Map<string, ReturnType<typeof figures>>();
      for (const row of rows) {
        const sum = totals.get(row.clientId) ?? { revenue: 0, minutes: 0, labor: 0, margin: 0 };
        const next = figures(row);
        totals.set(row.clientId, {
          revenue: sum.revenue + next.revenue,
          minutes: sum.minutes + next.minutes,
          labor: sum.labor + next.labor,
          margin: sum.margin + next.margin,
        });
      }
      return Object.fromEntries(totals);
    };
    const { name: _a, ...expectedA } = A;
    const { name: _b, ...expectedB } = B;

    if (action === 'getProfitabilitySummary') {
      expect(figures(result)).toEqual(TOTAL);
    } else if (action === 'getTicketProfitability') {
      // No charge here is linked to a ticket, so ticket rows carry the labor cost and no revenue.
      expect(byClient(result)).toEqual({
        [seeded.clientA]: { revenue: 0, minutes: A.minutes, labor: A.labor, margin: -A.labor },
        [seeded.clientB]: { revenue: 0, minutes: B.minutes, labor: B.labor, margin: -B.labor },
      });
    } else {
      expect(byClient(result)).toEqual({ [seeded.clientA]: expectedA, [seeded.clientB]: expectedB });
    }
  }

  it('gives every viewer the permissions their case assumes', async () => {
    const billingRead = (viewer: Viewer) => hasPermission(viewer as any, 'billing', 'read', db);
    for (const [name, viewer] of Object.entries(viewers)) {
      expect(await billingRead(viewer), name).toBe(name !== 'noBillingRead');
    }
  });

  describe.each(ACTIONS)('%s', (action) => {
    it('refuses staff limited to one client by a billing rule', async () => {
      await expectRefused(viewers.billingRule, action, RAW_SQL);
    });

    it('refuses a Finance Reviewer whose portfolio is one client', async () => {
      await expectRefused(viewers.financeReviewer, action, RAW_SQL);
    });

    it('refuses staff under a closed bundle that names client but not billing', async () => {
      await expectRefused(viewers.closedBundle, action, RAW_SQL);
    });

    it.each(['portalAdmin', 'portalFinance'] as const)('refuses %s', async (viewer) => {
      await expectRefused(viewers[viewer], action, INTERNAL_ONLY);
    });

    it('refuses staff limited to one client by a client rule', async () => {
      await expectRefused(viewers.clientRule, action, RAW_SQL);
    });

    it('refuses that viewer even when they ask for one client, theirs or not', async () => {
      await expectRefused(viewers.clientRule, action, RAW_SQL, { clientId: books.clientA });
      await expectRefused(viewers.clientRule, action, RAW_SQL, { clientId: books.clientB });
    });

    it('refuses staff without billing:read', async () => {
      await expectRefused(viewers.noBillingRead, action, BILLING_READ);
    });

    it.each(['openAdmin', 'openFinance'] as const)('gives %s both clients', async (viewer) => {
      await expectBothClients(viewers[viewer], openBooks, action);
    });

    it.each(['admin', 'finance'] as const)(
      'gives unrestricted %s both clients while others in the tenant are restricted',
      async (viewer) => {
        await expectBothClients(viewers[viewer], books, action);
      },
    );
  });
});
