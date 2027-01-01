/**
 * alga-2027-0003963: the quote editor shows the total saved on the quote. These
 * pin the server side of that: reading a quote keeps its saved figures while
 * today's calculation differs and writes nothing, and the preview of a changed
 * line is what saving stores.
 *
 * Real Postgres, through the server actions and the editor's own payload builders.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const mocked = vi.hoisted(() => ({
  db: null as any,
  tenant: null as string | null,
  userId: null as string | null,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: mocked.db, tenant: mocked.tenant })),
  };
});
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(
      { user_id: mocked.userId, user_type: 'internal', tenant: mocked.tenant, roles: [] },
      { tenant: mocked.tenant },
      ...args,
    ),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));

import { TestContext } from '../../../../../test-utils/testContext';
import Quote from '../../../../../../packages/billing/src/models/quote';
import QuoteItem from '../../../../../../packages/billing/src/models/quoteItem';
import { recalculateQuoteFinancials } from '../../../../../../packages/billing/src/services/quoteCalculationService';
import { calculateQuoteDraftTax, getQuote, listQuotes, saveQuoteWithItems } from '../../../../../../packages/billing/src/actions/quoteActions';
import { createDraftQuoteItemFromQuoteItem, toDraftTaxItem, type DraftQuoteItem } from '../../../../../../packages/billing/src/components/billing-dashboard/quotes/quoteLineItemDraft';
import { buildQuoteSaveItems, savedQuoteTotals } from '../../../../../../packages/billing/src/components/billing-dashboard/quotes/quoteSavedFigures';

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;
process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext,
} = TestContext.createHelpers();

const QUOTE_DATE = '2026-03-10T00:00:00.000Z';
const REGION = 'SAVEDTOT';

describe('Quote editor: the saved total', () => {
  let context: TestContext;

  const db = () => context.db;
  const tenant = () => context.tenantId;

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
  }, 180000);

  beforeEach(async () => {
    context = await resetContext();
    mocked.db = context.db;
    mocked.tenant = context.tenantId;
    mocked.userId = context.userId;
    await db()('tax_regions')
      .insert({ tenant: tenant(), region_code: REGION, region_name: 'Saved total area', is_active: true })
      .onConflict(['tenant', 'region_code']).ignore();
    await db()('clients')
      .where({ tenant: tenant(), client_id: context.clientId })
      .update({ region_code: REGION, is_tax_exempt: false });
    await db()('client_tax_rates').where({ tenant: tenant(), client_id: context.clientId }).del();
  }, 60000);

  afterEach(async () => {
    mocked.db = null;
    mocked.tenant = null;
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 60000);

  /** A $500.00 quote saved with no tax rate, after which a 6% rate appears. */
  async function savedBeforeRate() {
    const quote = await Quote.create(db(), tenant(), {
      client_id: context.clientId, title: 'Saved total quote', quote_date: QUOTE_DATE,
      valid_until: '2027-12-31T00:00:00.000Z', subtotal: 0, discount_total: 0, tax: 0,
      total_amount: 0, currency_code: 'USD', is_template: false, created_by: context.userId,
    } as any);
    await QuoteItem.create(db(), tenant(), {
      quote_id: quote.quote_id, description: 'Line', quantity: 1, unit_price: 50000,
      is_optional: false, is_selected: true, is_recurring: false, is_taxable: true,
      created_by: context.userId,
    } as any);
    await recalculateQuoteFinancials(db(), tenant(), quote.quote_id);
    await db()('tax_rates').insert({
      tenant: tenant(), tax_rate_id: randomUUID(), region_code: REGION, tax_percentage: 6,
      start_date: '2025-01-01T00:00:00.000Z', end_date: null, is_active: true, is_composite: false,
      currency_code: null, tax_type: 'VAT', description: 'added after saving',
    });
    return quote.quote_id as string;
  }

  const storedRows = async (quoteId: string) => ({
    quote: await db()('quotes').where({ tenant: tenant(), quote_id: quoteId }).first(),
    items: await db()('quote_items').where({ tenant: tenant(), quote_id: quoteId }).orderBy('display_order'),
  });

  async function openInEditor(quoteId: string) {
    const quote = await getQuote(quoteId) as any;
    const items: DraftQuoteItem[] = quote.quote_items.map(createDraftQuoteItemFromQuoteItem);
    return { quote, items };
  }

  const preview = async (quoteId: string, items: DraftQuoteItem[]) => (await calculateQuoteDraftTax({
    quote_id: quoteId, client_id: context.clientId, quote_date: '2026-03-10', currency_code: 'USD',
    items: items.map(toDraftTaxItem),
  }) as any).totals;

  it.each(['draft', 'pending_approval'])('reads the saved total of a %s quote, not today\'s, and writes nothing', async (status) => {
    const quoteId = await savedBeforeRate();
    await db()('quotes').where({ tenant: tenant(), quote_id: quoteId }).update({ status });
    const before = await storedRows(quoteId);

    const { quote, items } = await openInEditor(quoteId);
    const listed = (await listQuotes({ is_template: false, status: status as any, pageSize: 200 }) as any)
      .data.find((row: any) => row.quote_id === quoteId);

    expect(savedQuoteTotals(quote).total_amount).toBe(50000);
    expect(Number(listed.total_amount)).toBe(50000);
    expect((await preview(quoteId, items)).total_amount).toBe(53000);
    expect(await storedRows(quoteId)).toEqual(before);
  });

  it('stores today\'s total when only the title is changed and saved', async () => {
    const quoteId = await savedBeforeRate();
    const { items } = await openInEditor(quoteId);
    const previewed = await preview(quoteId, items);

    const saved = await saveQuoteWithItems(quoteId, {
      quote: { title: 'Renamed' }, items: buildQuoteSaveItems(items), removed_item_ids: [],
    } as any) as any;

    expect(previewed.total_amount).toBe(53000);
    expect(savedQuoteTotals(saved).total_amount).toBe(53000);
    expect(Number((await storedRows(quoteId)).quote.total_amount)).toBe(53000);
  });

  it('stores the previewed total when a changed line is saved', async () => {
    const quoteId = await savedBeforeRate();
    const { items } = await openInEditor(quoteId);
    const changed = items.map((item) => ({ ...item, quantity: 2 }));
    const previewed = await preview(quoteId, changed);

    const saved = await saveQuoteWithItems(quoteId, {
      quote: {}, items: buildQuoteSaveItems(changed), removed_item_ids: [],
    } as any) as any;

    expect(previewed.total_amount).toBe(106000);
    expect(savedQuoteTotals(saved)).toEqual({
      subtotal: previewed.subtotal,
      discount_total: previewed.discount_total,
      tax: previewed.tax,
      total_amount: previewed.total_amount,
    });
    expect(Number((await storedRows(quoteId)).quote.total_amount)).toBe(106000);
  });
});
