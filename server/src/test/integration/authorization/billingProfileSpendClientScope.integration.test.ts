/**
 * alga-2026-0003773: the spend-by-billing-profile report honors client scope.
 *
 * A client-restricted user must not read another client's spend or charges. Two layers are pinned: the per-client
 * refusal (cases 2, 3, 6, 7, 9) and, behind it, the client-scoped handle the report's queries start from (cases 8, 10).
 * A user can be restricted by a `client` rule or by a `billing` rule alone (cases 9-11); both must count.
 *
 * Fixture: clients A and C, each with a named profile and a finalized invoice with one charge in both the current and
 * the comparison period. Real report gate, bundle service, portfolios, scope resolution and DB; only the session seam
 * (withAuth), the DB handle, the coarse RBAC grant, the product and the plan are stood in for.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { ensureDefaultBillingProfile } from '../../../../test-utils/billingProfileTestHelpers';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';

const ref = vi.hoisted(() => ({
  knex: null as Knex | null,
  tenant: '',
  user: null as any,
  /** Case 8 only: makes the per-client check allow everything, leaving the scoped handle on its own. */
  skipClientCheck: false,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: vi.fn(async () => ({ rawProductCode: 'psa', surfaceKind: null })),
}));
vi.mock('@alga-psa/licensing', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  resolveTenantTier: vi.fn(async () => 'pro'),
}));
vi.mock('@alga-psa/reporting/actions/report-actions/reportingActionErrors', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@alga-psa/reporting/actions/report-actions/reportingActionErrors')
  >();
  return {
    ...actual,
    clientOutOfScopeError: vi.fn(async (...args: Parameters<typeof actual.clientOutOfScopeError>) =>
      ref.skipClientCheck ? null : actual.clientOutOfScopeError(...args),
    ),
  };
});

import {
  getChargesForBillingProfile,
  getSpendByBillingProfile,
} from '@alga-psa/billing/actions/billingProfileReportActions';

const HOOK_TIMEOUT = 900_000;

const PERIOD = { periodStart: '2025-03-01', periodEnd: '2025-04-01' };
const COMPARISON = { comparisonPeriodStart: '2025-02-01', comparisonPeriodEnd: '2025-03-01' };

type ClientKey = 'a' | 'c';
type PeriodKey = 'current' | 'previous';

const OUT_OF_SCOPE = {
  permissionError: 'You do not have access to this client.',
  messageKey: 'msp/reports:errors.report.clientOutOfScope',
};
const INTERNAL_ONLY = { messageKey: 'msp/reports:errors.report.access.internalOnly' };

describe('spend by billing profile honors client scope (real gate, real DB)', () => {
  let db: Knex;
  let tenant: string;
  const mark = uuidv4().slice(0, 8);
  const users = { restricted: '', unrestricted: '', emptyPortfolio: '', portal: '', billingRule: '' };
  const clients: Record<ClientKey, string> = { a: uuidv4(), c: uuidv4() };
  const profiles: Record<ClientKey, string> = { a: '', c: '' };
  const currency: Record<ClientKey, string> = { a: 'USD', c: 'EUR' };
  // Distinct, recognisable figures, so a leaked one can be searched for in a payload.
  const amounts: Record<ClientKey, Record<PeriodKey, { net: number; tax: number }>> = {
    a: { current: { net: 11100, tax: 888 }, previous: { net: 22200, tax: 1776 } },
    c: { current: { net: 73700, tax: 5896 }, previous: { net: 91900, tax: 7352 } },
  };
  const invoiceDate: Record<PeriodKey, string> = { current: '2025-03-10', previous: '2025-02-10' };
  const seeded = {} as Record<ClientKey, Record<PeriodKey, { invoiceId: string; invoiceNumber: string; itemId: string }>>;

  const nameOf = (key: ClientKey) => `Client ${key.toUpperCase()} ${mark}`;
  const profileNameOf = (key: ClientKey) => `Profile ${key.toUpperCase()} ${mark}`;
  const table = (name: string) => tenantDb(db, tenant).table(name);

  const asUser = (userId: string, userType: 'internal' | 'client' = 'internal') => {
    ref.tenant = tenant;
    ref.user = { user_id: userId, user_type: userType, tenant, roles: [], email: `${userId}@example.com` };
  };

  const spend = (key: ClientKey, extra: Partial<typeof COMPARISON> = {}) =>
    getSpendByBillingProfile({ clientId: clients[key], ...PERIOD, ...extra });
  const charges = (key: ClientKey, billingProfileId = profiles[key]) =>
    getChargesForBillingProfile({ clientId: clients[key], billingProfileId, ...PERIOD });

  const expectedRows = (key: ClientKey, period: PeriodKey) => {
    const { net, tax } = amounts[key][period];
    return [{
      billingProfileId: profiles[key],
      profileName: profileNameOf(key),
      isDefaultProfile: true,
      netAmount: net,
      taxAmount: tax,
      total: net + tax,
      chargeCount: 1,
      clientDefaultFallbackAmount: net,
    }];
  };

  const expectTotalsAndCharges = async (key: ClientKey) => {
    expect(await spend(key, COMPARISON)).toEqual({
      rows: expectedRows(key, 'current'),
      currencyCode: currency[key],
      ...PERIOD,
      comparison: {
        periodStart: COMPARISON.comparisonPeriodStart,
        periodEnd: COMPARISON.comparisonPeriodEnd,
        rows: expectedRows(key, 'previous'),
      },
    });
    expect(await charges(key)).toEqual([
      expect.objectContaining({
        itemId: seeded[key].current.itemId,
        invoiceId: seeded[key].current.invoiceId,
        invoiceNumber: seeded[key].current.invoiceNumber,
        description: `Charge ${key.toUpperCase()} current ${mark}`,
        netAmount: amounts[key].current.net,
        taxAmount: amounts[key].current.tax,
      }),
    ]);
  };

  /** The refusal, and nothing of the client's alongside it. */
  const expectRefusedWithoutData = (result: unknown, key: ClientKey, refusal: object) => {
    expect(result).toMatchObject(refusal);
    const payload = JSON.stringify(result);
    const secrets = [
      nameOf(key),
      profileNameOf(key),
      ...Object.values(amounts[key]).flatMap(({ net, tax }) => [String(net), String(tax), String(net + tax)]),
      ...Object.values(seeded[key]).map((invoice) => invoice.invoiceNumber),
    ];
    for (const secret of secrets) expect(payload).not.toContain(secret);
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Spend client scope ${mark}`);
    ref.tenant = tenant;

    const admin = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    users.restricted = await createUser(db, tenant, { user_type: 'internal', first_name: 'Nora', last_name: 'Narrowed' });
    users.unrestricted = await createUser(db, tenant, { user_type: 'internal', first_name: 'Uma', last_name: 'Unrestricted' });
    users.emptyPortfolio = await createUser(db, tenant, { user_type: 'internal', first_name: 'Emil', last_name: 'Empty' });
    users.billingRule = await createUser(db, tenant, { user_type: 'internal', first_name: 'Bill', last_name: 'Billing' });
    users.portal = await createUser(db, tenant, { user_type: 'client', first_name: 'Pia', last_name: 'Portal' });

    for (const key of ['a', 'c'] as const) {
      await table('clients').insert({
        tenant, client_id: clients[key], client_name: nameOf(key), billing_cycle: 'monthly',
        is_tax_exempt: false, default_currency_code: currency[key],
      });
      profiles[key] = await ensureDefaultBillingProfile({ db, tenantId: tenant }, clients[key], { name: profileNameOf(key) });
      seeded[key] = {} as (typeof seeded)[ClientKey];

      for (const period of ['current', 'previous'] as const) {
        const invoiceId = uuidv4();
        const itemId = uuidv4();
        const invoiceNumber = `INV-${key}-${period}-${mark}`;
        const { net, tax } = amounts[key][period];
        await table('invoices').insert({
          tenant, invoice_id: invoiceId, client_id: clients[key], invoice_number: invoiceNumber,
          invoice_date: invoiceDate[period], due_date: invoiceDate[period], status: 'sent',
          subtotal: net, tax, total_amount: net + tax, credit_applied: 0, is_manual: true,
        });
        await table('invoice_charges').insert({
          tenant, item_id: itemId, invoice_id: invoiceId, description: `Charge ${key.toUpperCase()} ${period} ${mark}`,
          quantity: 1, unit_price: net, net_amount: net, tax_amount: tax, total_price: net + tax,
          is_manual: true, is_discount: false, is_taxable: true,
          billing_profile_id: profiles[key], billing_profile_source: 'client_default',
        });
        seeded[key][period] = { invoiceId, invoiceNumber, itemId };
      }
    }

    // The portal user belongs to client A.
    const contactId = uuidv4();
    await table('contacts').insert({
      tenant, contact_name_id: contactId, full_name: `Portal ${mark}`, client_id: clients.a,
      email: `portal-${mark}@example.com`, is_inactive: false,
    });
    await table('users').where({ user_id: users.portal }).update({ contact_id: contactId });

    const assignPortfolioRule = async (resourceType: 'client' | 'billing', targetIds: string[]) => {
      const bundle = await createAuthorizationBundle(db, { tenant, name: `${resourceType}-portfolio-${mark}`, actorUserId: admin });
      const revision = { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: admin };
      await upsertBundleRule(db, { ...revision, resourceType, action: 'read', templateKey: 'client_portfolio' });
      await publishBundleRevision(db as any, revision);
      for (const targetId of targetIds) {
        await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId, actorUserId: admin });
      }
    };
    await assignPortfolioRule('client', [users.restricted, users.emptyPortfolio]);
    await assignPortfolioRule('billing', [users.billingRule]);
    for (const userId of [users.restricted, users.billingRule]) {
      await setUserClientPortfolio(db, { tenant, userId, clientIds: [clients.a] });
    }
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    ref.skipClientCheck = false;
  });

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('case 1: a restricted user reads the exact totals and charges of a client in scope', async () => {
    asUser(users.restricted);
    await expectTotalsAndCharges('a');
  }, HOOK_TIMEOUT);

  it('case 2: a restricted user is refused a client outside scope, by both actions', async () => {
    asUser(users.restricted);
    expectRefusedWithoutData(await spend('c'), 'c', OUT_OF_SCOPE);
    expectRefusedWithoutData(await charges('c'), 'c', OUT_OF_SCOPE);
  }, HOOK_TIMEOUT);

  it('case 3: a comparison period does not get a restricted user past the refusal', async () => {
    asUser(users.restricted);
    expectRefusedWithoutData(await spend('c', COMPARISON), 'c', OUT_OF_SCOPE);
  }, HOOK_TIMEOUT);

  it("case 4: another client's profile id under an in-scope client returns no charges", async () => {
    asUser(users.restricted);
    expect(await charges('a', profiles.c)).toEqual([]);
  }, HOOK_TIMEOUT);

  it('case 5: an unrestricted user reads the exact totals and charges of any client', async () => {
    asUser(users.unrestricted);
    await expectTotalsAndCharges('c');
  }, HOOK_TIMEOUT);

  it('case 6: a portal user is refused their own client and another, by both actions', async () => {
    asUser(users.portal, 'client');
    for (const key of ['a', 'c'] as const) {
      expectRefusedWithoutData(await spend(key), key, INTERNAL_ONLY);
      expectRefusedWithoutData(await charges(key), key, INTERNAL_ONLY);
    }
  }, HOOK_TIMEOUT);

  it('case 7: a restricted user with an empty portfolio is refused, by both actions', async () => {
    asUser(users.emptyPortfolio);
    expectRefusedWithoutData(await spend('a'), 'a', OUT_OF_SCOPE);
    expectRefusedWithoutData(await charges('a'), 'a', OUT_OF_SCOPE);
  }, HOOK_TIMEOUT);

  it('case 8: with the client check bypassed, the scoped handle still returns nothing from outside scope', async () => {
    asUser(users.restricted);
    ref.skipClientCheck = true;

    expect(await spend('c', COMPARISON)).toMatchObject({
      rows: [],
      currencyCode: null,
      comparison: { rows: [] },
    });
    expect(await charges('c')).toEqual([]);
  }, HOOK_TIMEOUT);

  it('case 9: a user restricted only by a billing rule is refused a client outside scope, by both actions', async () => {
    asUser(users.billingRule);
    expectRefusedWithoutData(await spend('c', COMPARISON), 'c', OUT_OF_SCOPE);
    expectRefusedWithoutData(await charges('c'), 'c', OUT_OF_SCOPE);
  }, HOOK_TIMEOUT);

  it('case 10: with the client check bypassed, the scoped handle honors the billing rule too', async () => {
    asUser(users.billingRule);
    ref.skipClientCheck = true;

    expect(await spend('c', COMPARISON)).toMatchObject({ rows: [], currencyCode: null, comparison: { rows: [] } });
    expect(await charges('c')).toEqual([]);
  }, HOOK_TIMEOUT);

  it('case 11: a user restricted only by a billing rule still reads a client in scope', async () => {
    asUser(users.billingRule);
    await expectTotalsAndCharges('a');
  }, HOOK_TIMEOUT);
});
