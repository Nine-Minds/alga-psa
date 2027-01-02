/**
 * Who may run the profitability report, against the real database.
 *
 * The four profitability actions share one gate. The other profitability suite stubs it open to pin the
 * arithmetic; this one runs the real `assertReportAccess`, the real `hasPermission` over the onboarding
 * roles and real published bundles, so a viewer limited to some clients can never be handed every
 * client's revenue, cost and margin. Only the session, the product and the tier are stubbed.
 *
 * Two clients, each with invoice revenue and costed ticket labor, so every action has something to leak.
 * A further tenant adds materials, including a client with only a material cost, for the hidden-field cases.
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

// Materials in the hidden-field tenant: two units on client A's ticket, one on a client with nothing else.
const UNIT_COST = 3777;
const A_MATERIAL = 2 * UNIT_COST;
const C_UNIT_COST = 8999;
const C_NAME = 'Brindle Materials Cooperative';

/** Every cost and margin figure the material tenant would report in full. */
const COST_FIGURES = (() => {
  const marginA = A.revenue - A.labor - A_MATERIAL;
  const margin = marginA + B.margin - C_UNIT_COST;
  const percent = (value: number, revenue: number) => Math.round((value / revenue) * 10000) / 100;
  return [
    A.labor, B.labor, TOTAL.labor,
    A_MATERIAL, C_UNIT_COST, A_MATERIAL + C_UNIT_COST,
    A.labor + A_MATERIAL, TOTAL.labor + A_MATERIAL + C_UNIT_COST,
    marginA, B.margin, margin, A.margin, TOTAL.margin,
    -A.labor, -B.labor, -TOTAL.labor, -C_UNIT_COST, -(A.labor + A_MATERIAL),
    percent(marginA, A.revenue), percent(B.margin, B.revenue), percent(margin, TOTAL.revenue),
    percent(A.margin, A.revenue),
  ];
})();

/** The keys a hidden-field response may fill in. Anything else must be null. */
const VISIBLE_KEYS = new Set([
  'revenue', 'write_downs', 'totalMinutes', 'billableMinutes', 'effectiveHourlyRate', 'unattributedMinutes',
  'unapprovedMinutes', 'zeroDurationEntryCount', 'unconvertedRevenueCount', 'attribution', 'currencyCode',
  'clientId', 'clientName', 'clientNameKey', 'clientContractId', 'contractId', 'contractName', 'contractNameKey',
  'rowType', 'lines', 'contractLineId', 'contractLineName', 'ticketId', 'ticketNumber', 'title', 'costHidden',
]);

const NOT_PERMITTED = 'msp/reports:errors.report.access.notPermitted';

// Every published rule names a template; `own` is one that sets no client limit.
const hiding = (redactedFields: string[] | undefined, templateKey = 'own') => ({
  resourceType: 'billing',
  action: 'read',
  templateKey,
  constraintKey: 'hide_sensitive_fields',
  config: redactedFields ? { redactedFields } : {},
});

const HIDDEN_CASES = {
  marginOnly: [hiding(['margin'])],
  costOnly: [hiding(['internal_cost'])],
  costAndMargin: [hiding(['internal_cost', 'margin'])],
  costAndMarginAssigned: [hiding(['internal_cost', 'margin'], 'assigned')],
  noFieldList: [hiding(undefined)],
} as const;
type HiddenCase = keyof typeof HIDDEN_CASES;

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

  /** A tenant with materials, where staff have hidden billing fields. */
  let materialBooks: Books;
  const hiddenViewers = {} as Record<
    HiddenCase | 'admin' | 'finance' | 'clientLimit' | 'everything' | 'revenue' | 'notes',
    Viewer
  >;

  async function addMaterials(seeded: Books) {
    const scopedDb = tenantDb(db, seeded.tenant);
    const serviceTypeId = randomUUID();
    await scopedDb.table('service_types').insert({ id: serviceTypeId, tenant: seeded.tenant, name: 'Hardware' });

    const clientC = randomUUID();
    const ticketC = randomUUID();
    await scopedDb.table('clients').insert({ tenant: seeded.tenant, client_id: clientC, client_name: C_NAME });
    await scopedDb.table('tickets').insert({
      tenant: seeded.tenant,
      ticket_id: ticketC,
      ticket_number: 'PA-3',
      title: 'Parts only',
      client_id: clientC,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    for (const [clientId, ticketId, quantity, cost] of [
      [seeded.clientA, seeded.ticketA, 2, UNIT_COST],
      [clientC, ticketC, 1, C_UNIT_COST],
    ] as const) {
      const serviceId = randomUUID();
      await scopedDb.table('service_catalog').insert({
        tenant: seeded.tenant,
        service_id: serviceId,
        service_name: `Part ${cost}`,
        billing_method: 'per_unit',
        custom_service_type_id: serviceTypeId,
        default_rate: 100,
        cost,
      });
      await scopedDb.table('ticket_materials').insert({
        tenant: seeded.tenant,
        ticket_material_id: randomUUID(),
        ticket_id: ticketId,
        client_id: clientId,
        service_id: serviceId,
        quantity,
        rate: 100,
        currency_code: 'USD',
        created_at: '2025-06-10T09:00:00Z',
      });
    }
  }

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
    const actorUserId = (viewer.tenant === books.tenant ? viewers.admin : hiddenViewers.admin).user_id;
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

    materialBooks = await seedBooks('Profitability hidden-field tenant');
    await addMaterials(materialBooks);
    hiddenViewers.admin = await addUser(materialBooks.tenant, 'Admin');
    const financeUser = () => addUser(materialBooks.tenant, 'Finance');
    hiddenViewers.finance = await financeUser();
    for (const [name, rules] of Object.entries(HIDDEN_CASES)) {
      hiddenViewers[name as HiddenCase] = await financeUser();
      await restrict(hiddenViewers[name as HiddenCase], [...rules]);
    }
    hiddenViewers.clientLimit = await financeUser();
    await restrict(hiddenViewers.clientLimit, [
      {
        ...hiding(['internal_cost', 'margin'], 'selected_clients'),
        config: { redactedFields: ['internal_cost', 'margin'], selectedClientIds: [materialBooks.clientA] },
      },
    ]);
    for (const [name, field] of [['everything', '*'], ['revenue', 'revenue'], ['notes', 'internal_notes']] as const) {
      hiddenViewers[name] = await financeUser();
      await restrict(hiddenViewers[name], [hiding([field])]);
    }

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

  /** Rows in a stable order, so two responses compare by content. */
  const inStableOrder = (value: any): any => {
    if (Array.isArray(value)) {
      return value.map(inStableOrder).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, inStableOrder(entry)]));
    }
    return value;
  };

  /** Every object in a response: the summary or each row, and each nested line. */
  const records = (result: any): any[] =>
    (Array.isArray(result) ? result : [result]).flatMap((record) => [record, ...records(record.lines ?? [])]);

  const numbersIn = (value: unknown): number[] => {
    if (typeof value === 'number') return [value];
    return value && typeof value === 'object' ? Object.values(value).flatMap(numbersIn) : [];
  };

  function expectVisibleFigures(action: ActionName, result: any) {
    const sum = (rows: any[], key: string) => rows.reduce((total, row) => total + row[key], 0);
    const rows = Array.isArray(result) ? result : [result];
    expect(sum(rows, 'totalMinutes')).toBe(TOTAL.minutes);
    // No charge is linked to a ticket, so ticket rows carry no revenue.
    expect(sum(rows, 'revenue')).toBe(action === 'getTicketProfitability' ? 0 : TOTAL.revenue);
    if (action !== 'getProfitabilitySummary') {
      expect(new Set(rows.map((row) => row.clientId))).toEqual(new Set([materialBooks.clientA, materialBooks.clientB]));
    }
  }

  describe.each(ACTIONS)('%s with hidden fields', (action) => {
    it.each(Object.keys(HIDDEN_CASES) as HiddenCase[])('hides cost and margin for %s', async (name) => {
      const result = await run(hiddenViewers[name], action);

      expect(result).not.toHaveProperty('messageKey');
      expectVisibleFigures(action, result);
      for (const record of records(result)) {
        expect(record.costHidden).toBe(true);
        expect(record).toMatchObject({ laborCost: null, materialCost: null, margin: null, marginPct: null });
        for (const [key, value] of Object.entries(record)) {
          if (value !== null && value !== undefined) expect(VISIBLE_KEYS, key).toContain(key);
        }
      }
      for (const figure of numbersIn(result)) {
        expect(COST_FIGURES).not.toContain(figure);
      }
      expect(JSON.stringify(result)).not.toContain(C_NAME);
    });

    it('answers the same once cost rates and costs are removed', async () => {
      const before = await run(hiddenViewers.costAndMargin, action);
      const scopedDb = tenantDb(db, materialBooks.tenant);
      const rates = await scopedDb.table('user_cost_rates').select('*');
      const services = await scopedDb.table('service_catalog').select('service_id', 'cost');
      try {
        await scopedDb.table('user_cost_rates').delete();
        await scopedDb.table('service_catalog').update({ cost: null });
        const after = await run(hiddenViewers.costAndMargin, action);

        expect(inStableOrder(after)).toEqual(inStableOrder(before));
      } finally {
        await scopedDb.table('user_cost_rates').insert(rates);
        for (const service of services) {
          await scopedDb.table('service_catalog').where({ service_id: service.service_id }).update({ cost: service.cost });
        }
      }
    });

    it('still refuses a client limit that also hides fields', async () => {
      await expectRefused(hiddenViewers.clientLimit, action, RAW_SQL);
    });

    it.each(['everything', 'revenue'] as const)('refuses staff whose rule hides %s', async (name) => {
      await expectRefused(hiddenViewers[name], action, NOT_PERMITTED);
    });

    it.each(['notes', 'finance'] as const)('gives %s the full figures', async (name) => {
      const result = await run(hiddenViewers[name], action);

      for (const record of records(result)) {
        expect(record).not.toHaveProperty('costHidden');
        expect(record.laborCost).toEqual(expect.any(Number));
        expect(record.margin).toEqual(expect.any(Number));
      }
      const rows = Array.isArray(result) ? result : [result];
      const materialCost = rows.reduce((total, row) => total + row.materialCost, 0);
      expect(materialCost).toBe(action === 'getTicketProfitability' ? A_MATERIAL : A_MATERIAL + C_UNIT_COST);
    });
  });
});
