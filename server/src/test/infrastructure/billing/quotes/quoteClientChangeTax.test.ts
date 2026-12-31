/**
 * alga-2026-0003921: changing the client on a draft quote must move its tax
 * areas, line tax and totals to the new client. The first client's area used to
 * stick, because each recalculation saved the area it resolved and the next one
 * read any saved area as hand-picked.
 *
 * Real Postgres, through the model, the server action and the REST service.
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

// BaseService (used by QuoteService) imports createTenantKnex from the db
// package's own tenant module, so point that at the test connection too.
vi.mock('../../../../../../packages/db/src/lib/tenant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../../packages/db/src/lib/tenant')>();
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
vi.mock('@/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(async () => true),
}));

import { TestContext } from '../../../../../test-utils/testContext';
import { createClientLocation } from '../../../../../test-utils/testDataFactory';
import Quote from '../../../../../../packages/billing/src/models/quote';
import QuoteItem from '../../../../../../packages/billing/src/models/quoteItem';
import { resolveQuoteDraftTax } from '../../../../../../packages/billing/src/services/quoteCalculationService';
import { saveQuoteWithItems, updateQuote, updateQuoteItem } from '../../../../../../packages/billing/src/actions/quoteActions';
import { QuoteService } from '@/lib/api/services/QuoteService';

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;
process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext,
} = TestContext.createHelpers();

const QUOTE_DATE = '2026-03-10T00:00:00.000Z';
const REFUSAL = 'Quote content can only be edited in draft status';

interface TestClient { id: string; locationId: string }
interface LineSpec { unit_price?: number; tax_region?: string; [key: string]: unknown }

describe('Quote tax follows the client on a client change', () => {
  let context: TestContext;
  /** NY client at 10%; the quote starts here. */
  let clientA: TestClient;
  /** CA client at 5%. */
  let clientB: TestClient;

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
    await addArea('NY', 10);
    await addArea('CA', 5);
    await addArea('TX', 8);
    clientA = await addClient('Client A', 'NY');
    clientB = await addClient('Client B', 'CA');
  }, 60000);

  afterEach(async () => {
    mocked.db = null;
    mocked.tenant = null;
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 60000);

  /** A tax region, with one active rate unless `percentage` is null. */
  async function addArea(code: string, percentage: number | null) {
    await db()('tax_regions')
      .insert({ tenant: tenant(), region_code: code, region_name: `Area ${code}`, is_active: true })
      .onConflict(['tenant', 'region_code']).ignore();
    await db()('tax_rates').where({ tenant: tenant(), region_code: code }).update({ is_active: false });
    if (percentage === null) return;
    await db()('tax_rates').insert({
      tenant: tenant(), tax_rate_id: randomUUID(), region_code: code, tax_percentage: percentage,
      start_date: '2025-01-01T00:00:00.000Z', end_date: null, is_active: true, is_composite: false,
      currency_code: null, tax_type: 'VAT', description: `${code} fixture`,
    });
  }

  /** A client with its own area and one default location (same area unless given). */
  async function addClient(
    name: string,
    area: string,
    options: { locationArea?: string; exempt?: boolean } = {},
  ): Promise<TestClient> {
    const id = randomUUID();
    await db()('clients').insert({
      tenant: tenant(), client_id: id, client_name: `${name} ${id.slice(0, 8)}`, region_code: area,
      is_tax_exempt: options.exempt ?? false, billing_cycle: 'monthly', url: '', properties: {},
    });
    const locationId = await createClientLocation(db(), id, tenant(), {
      region_code: options.locationArea ?? area, is_default: true,
    });
    return { id, locationId };
  }

  /** A draft for client A, its lines sited at A's location as the editor leaves them. */
  async function createDraft(lines: LineSpec[] = [{}]) {
    const quote = await Quote.create(db(), tenant(), {
      client_id: clientA.id, title: 'Client change quote', quote_date: QUOTE_DATE,
      valid_until: '2099-01-01T00:00:00.000Z', subtotal: 0, discount_total: 0, tax: 0,
      total_amount: 0, currency_code: 'USD', is_template: false, created_by: context.userId,
    } as any);
    const itemIds: string[] = [];
    for (const [index, line] of lines.entries()) {
      const item = await QuoteItem.create(db(), tenant(), {
        quote_id: quote.quote_id, description: `Line ${index + 1}`, quantity: 1, unit_price: 10000,
        is_optional: false, is_selected: true, is_recurring: false, is_taxable: true,
        location_id: line.is_discount ? null : clientA.locationId, display_order: index + 1,
        created_by: context.userId, ...line,
      } as any);
      itemIds.push(item.quote_item_id);
    }
    return { quoteId: quote.quote_id as string, itemIds };
  }

  const storedRows = async (quoteId: string) => db()('quote_items')
    .where({ tenant: tenant(), quote_id: quoteId }).orderBy('display_order');

  async function stored(quoteId: string) {
    const quote = await db()('quotes').where({ tenant: tenant(), quote_id: quoteId }).first();
    const rows = await storedRows(quoteId);
    return {
      client_id: quote.client_id as string | null,
      subtotal: Number(quote.subtotal),
      discount_total: Number(quote.discount_total),
      tax: Number(quote.tax),
      total_amount: Number(quote.total_amount),
      lines: rows.filter((row: any) => !row.is_discount).map((row: any) => ({
        id: row.quote_item_id as string,
        region: row.tax_region as string | null,
        tax: Number(row.tax_amount),
        location: row.location_id as string | null,
        unresolved: row.tax_unresolved as boolean,
      })),
    };
  }

  /** What the editor sends the engine for the saved rows, on the client and locations it holds. */
  async function preview(quoteId: string, clientId: string | null, locationId?: string) {
    const rows = await storedRows(quoteId);
    return resolveQuoteDraftTax(db(), tenant(), {
      client_id: clientId,
      quote_id: quoteId,
      quote_date: QUOTE_DATE,
      currency_code: 'USD',
      items: rows.map((row: any) => ({
        id: row.quote_item_id,
        quantity: Number(row.quantity),
        unit_price: Number(row.unit_price),
        is_discount: row.is_discount,
        discount_type: row.discount_type,
        discount_percentage: row.discount_percentage === null ? null : Number(row.discount_percentage),
        applies_to_item_id: row.applies_to_item_id,
        is_optional: row.is_optional,
        is_selected: row.is_selected,
        is_recurring: row.is_recurring,
        is_taxable: row.is_taxable,
        tax_region: row.tax_region,
        tax_rate: row.tax_rate === null ? null : Number(row.tax_rate),
        location_id: locationId && !row.is_discount ? locationId : row.location_id,
      })),
    });
  }

  async function expectPreviewMatchesSaved(
    before: Awaited<ReturnType<typeof preview>>,
    quoteId: string,
  ) {
    const saved = await stored(quoteId);
    expect(before.totals).toMatchObject({
      subtotal: saved.subtotal,
      discount_total: saved.discount_total,
      tax: saved.tax,
      total_amount: saved.total_amount,
    });
    for (const line of saved.lines) {
      expect(before.rows[line.id]).toMatchObject({
        taxAmount: line.tax, taxRegion: line.region, taxUnresolved: line.unresolved,
      });
    }
  }

  const PATHS = {
    model: async (quoteId: string, patch: Record<string, unknown>) =>
      Quote.update(db(), tenant(), quoteId, patch as any),
    action: async (quoteId: string, patch: Record<string, unknown>) => {
      const result = await updateQuote(quoteId, patch as any);
      const refused = (result as any).actionError ?? (result as any).permissionError;
      if (refused) throw new Error(refused);
      return result as any;
    },
    rest: async (quoteId: string, patch: Record<string, unknown>) =>
      new QuoteService().update(quoteId, patch as any, {
        tenant: tenant(), userId: context.userId,
        user: { user_id: context.userId, user_type: 'internal', tenant: tenant() },
      } as any),
  };

  describe.each(Object.entries(PATHS))('through the %s', (_name, save) => {
    /** Preview the change, save it, and require both to agree. */
    async function changeClient(quoteId: string, client: TestClient) {
      const unchanged = await stored(quoteId);
      const before = await preview(quoteId, client.id);
      expect(await stored(quoteId)).toEqual(unchanged);
      const result = await save(quoteId, { client_id: client.id });
      await expectPreviewMatchesSaved(before, quoteId);
      expect((result as any).tax_area_changes).toEqual(before.tax_area_changes);
      return result as any;
    }

    it('case 1: a $100 line moving from 10% to 5% ends with $5.00 tax', async () => {
      const { quoteId, itemIds } = await createDraft();
      expect(await stored(quoteId)).toMatchObject({ tax: 1000, total_amount: 11000 });

      const result = await changeClient(quoteId, clientB);

      expect(await stored(quoteId)).toMatchObject({
        client_id: clientB.id, subtotal: 10000, tax: 500, total_amount: 10500,
        lines: [{ region: 'CA', tax: 500, location: null, unresolved: false }],
      });
      expect(result.tax_area_changes).toEqual({
        changed: [{ quote_item_id: itemIds[0], from: 'NY', to: 'CA' }], kept: [],
      });
      const activity = await db()('quote_activities')
        .where({ tenant: tenant(), quote_id: quoteId })
        .whereRaw(`metadata->'tax_area_changes' is not null`);
      expect(activity).toHaveLength(1);
      expect(activity[0].metadata).toEqual({
        old_client_id: clientA.id,
        new_client_id: clientB.id,
        tax_area_changes: result.tax_area_changes,
        cleared_locations: [{ quote_item_id: itemIds[0], location_id: clientA.locationId }],
      });
    });

    it('case 2: a tax-exempt new client gets no tax and nothing unresolved', async () => {
      const exempt = await addClient('Exempt', 'CA', { exempt: true });
      const { quoteId } = await createDraft();
      await changeClient(quoteId, exempt);
      expect(await stored(quoteId)).toMatchObject({
        tax: 0, total_amount: 10000, lines: [{ region: 'CA', tax: 0, unresolved: false }],
      });
    });

    it('case 3: a hand-picked area is kept and reported', async () => {
      const { quoteId, itemIds } = await createDraft([{ tax_region: 'TX' }]);
      const result = await changeClient(quoteId, clientB);
      expect(await stored(quoteId)).toMatchObject({
        tax: 800, total_amount: 10800, lines: [{ region: 'TX', tax: 800 }],
      });
      expect(result.tax_area_changes).toEqual({
        changed: [], kept: [{ quote_item_id: itemIds[0], tax_region: 'TX' }],
      });
    });

    it('case 4: a hand-picked area equal to an old client area changes, and says so', async () => {
      const { quoteId, itemIds } = await createDraft([{ tax_region: 'NY', location_id: null }]);
      const result = await changeClient(quoteId, clientB);
      expect(await stored(quoteId)).toMatchObject({ tax: 500, lines: [{ region: 'CA' }] });
      expect(result.tax_area_changes).toEqual({
        changed: [{ quote_item_id: itemIds[0], from: 'NY', to: 'CA' }], kept: [],
      });
    });

    it('case 5: two lines under a 10% quote discount', async () => {
      const { quoteId, itemIds } = await createDraft([
        {},
        { unit_price: 20000 },
        { is_discount: true, discount_type: 'percentage', discount_percentage: 10, unit_price: 0 },
      ]);
      const result = await changeClient(quoteId, clientB);
      expect(await stored(quoteId)).toMatchObject({
        subtotal: 30000, discount_total: 3000, tax: 1350, total_amount: 28350,
      });
      expect(result.tax_area_changes.changed.map((change: any) => change.quote_item_id))
        .toEqual([itemIds[0], itemIds[1]]);
    });

    it('case 6: the same client, or no client, changes nothing and reports nothing', async () => {
      const { quoteId } = await createDraft([{}, { tax_region: 'TX' }]);
      const before = await stored(quoteId);
      for (const patch of [{ client_id: clientA.id }, { client_id: clientA.id.toUpperCase() }, { title: 'Renamed' }]) {
        const result = await save(quoteId, patch);
        expect((result as any).tax_area_changes).toBeUndefined();
        expect(await stored(quoteId)).toEqual(before);
      }
      expect((await preview(quoteId, clientA.id)).tax_area_changes).toBeUndefined();
    });

    it('case 10: a location cleared before the change ends the same as case 1', async () => {
      const { quoteId, itemIds } = await createDraft();
      await db()('quote_items').where({ tenant: tenant(), quote_item_id: itemIds[0] }).update({ location_id: null });
      const result = await changeClient(quoteId, clientB);
      expect(await stored(quoteId)).toMatchObject({ tax: 500, total_amount: 10500, lines: [{ region: 'CA' }] });
      expect(result.tax_area_changes.changed).toEqual([{ quote_item_id: itemIds[0], from: 'NY', to: 'CA' }]);
    });

    it.each(['pending_approval', 'approved', 'sent', 'accepted', 'rejected', 'expired', 'converted', 'cancelled', 'superseded', 'archived'])(
      'case 9: a client change on a %s quote is refused and writes nothing',
      async (status) => {
        const { quoteId } = await createDraft();
        await db()('quotes').where({ tenant: tenant(), quote_id: quoteId }).update({ status });
        const snapshot = async () => ({
          quote: await db()('quotes').where({ tenant: tenant(), quote_id: quoteId }).first(),
          items: await storedRows(quoteId),
          activities: await db()('quote_activities').where({ tenant: tenant(), quote_id: quoteId }),
        });
        const before = await snapshot();

        await expect(save(quoteId, { client_id: clientB.id, title: 'Moved' })).rejects.toThrow(REFUSAL);

        expect(await snapshot()).toEqual(before);
        expect((await preview(quoteId, clientB.id)).tax_area_changes).toBeUndefined();
        // Past draft no header write is accepted, not even the client it already has.
        await expect(save(quoteId, { client_id: clientA.id })).rejects.toThrow(REFUSAL);
        expect(await snapshot()).toEqual(before);
      },
    );
  });

  it('REST answers the refusal with 409', async () => {
    const { quoteId } = await createDraft();
    await db()('quotes').where({ tenant: tenant(), quote_id: quoteId }).update({ status: 'sent' });
    await expect(PATHS.rest(quoteId, { client_id: clientB.id }))
      .rejects.toMatchObject({ statusCode: 409, message: REFUSAL });
  });

  it('case 7: no rate for the new area leaves the line unresolved at zero', async () => {
    await addArea('OR', null);
    const unrated = await addClient('Unrated', 'OR');
    const { quoteId } = await createDraft();
    const before = await preview(quoteId, unrated.id);
    await PATHS.action(quoteId, { client_id: unrated.id });
    await expectPreviewMatchesSaved(before, quoteId);
    expect(await stored(quoteId)).toMatchObject({
      tax: 0, total_amount: 10000, lines: [{ region: 'OR', tax: 0, unresolved: true }],
    });
  });

  /** The editor's save: the header first, then each saved line with the location it chose. */
  async function editorSave(quoteId: string, clientId: string, locationId: string) {
    const rows = await storedRows(quoteId);
    const result = await PATHS.action(quoteId, { client_id: clientId });
    const kept = new Set(result.tax_area_changes?.kept.map((entry: any) => entry.quote_item_id));
    for (const row of rows) {
      const updated = await updateQuoteItem(row.quote_item_id, {
        tax_region: result.tax_area_changes && !kept.has(row.quote_item_id) ? null : row.tax_region,
        location_id: row.is_discount ? null : locationId,
      } as any);
      expect(updated).toHaveProperty('quote_item_id');
    }
    return result;
  }

  it("case 8: the editor's save uses the new default location's area and matches the preview", async () => {
    const branch = await addClient('Branch office', 'CA', { locationArea: 'TX' });
    const { quoteId, itemIds } = await createDraft();
    const before = await preview(quoteId, branch.id, branch.locationId);
    expect(before.tax_area_changes?.changed).toEqual([{ quote_item_id: itemIds[0], from: 'NY', to: 'TX' }]);

    await editorSave(quoteId, branch.id, branch.locationId);

    await expectPreviewMatchesSaved(before, quoteId);
    expect(await stored(quoteId)).toMatchObject({
      tax: 800, total_amount: 10800, lines: [{ region: 'TX', tax: 800, location: branch.locationId }],
    });
  });

  it('a new client in the same area, sited elsewhere, does not keep the old area', async () => {
    // Both clients are NY, so the header save reports nothing; the new default location is CA.
    const sameArea = await addClient('Same area', 'NY', { locationArea: 'CA' });
    const { quoteId, itemIds } = await createDraft();
    const before = await preview(quoteId, sameArea.id, sameArea.locationId);
    expect(before.tax_area_changes).toEqual({
      changed: [{ quote_item_id: itemIds[0], from: 'NY', to: 'CA' }], kept: [],
    });

    const result = await editorSave(quoteId, sameArea.id, sameArea.locationId);

    expect(result.tax_area_changes).toEqual({ changed: [], kept: [] });
    await expectPreviewMatchesSaved(before, quoteId);
    expect(await stored(quoteId)).toMatchObject({ tax: 500, total_amount: 10500, lines: [{ region: 'CA' }] });
  });

  it('a client change cannot carry a status change past the send checks', async () => {
    const { quoteId } = await createDraft();
    const unchanged = await stored(quoteId);
    await expect(PATHS.action(quoteId, { client_id: clientB.id, status: 'sent' })).rejects.toThrow('invalid values');
    expect(await stored(quoteId)).toEqual(unchanged);
  });

  it("the editor's single save drops the old area the editor still holds", async () => {
    const branch = await addClient('Branch office', 'CA', { locationArea: 'TX' });
    const { quoteId, itemIds } = await createDraft();
    const before = await preview(quoteId, branch.id, branch.locationId);
    const [row] = await storedRows(quoteId);

    const result = await saveQuoteWithItems(quoteId, {
      quote: { client_id: branch.id },
      items: [{
        local_id: row.quote_item_id, quote_item_id: row.quote_item_id,
        description: row.description, quantity: Number(row.quantity), unit_price: Number(row.unit_price),
        tax_region: row.tax_region, location_id: branch.locationId,
      }],
      removed_item_ids: [],
    } as any) as any;

    expect(result.tax_area_changes?.kept).toEqual([]);
    expect(result.tax_area_changes?.changed.map((entry: any) => entry.quote_item_id)).toEqual(itemIds);
    await expectPreviewMatchesSaved(before, quoteId);
    expect(await stored(quoteId)).toMatchObject({
      tax: 800, total_amount: 10800, lines: [{ region: 'TX', tax: 800, location: branch.locationId }],
    });
  });

  it("clearing the client releases the old client's areas, so the next client's apply", async () => {
    const { quoteId, itemIds } = await createDraft([{}, { tax_region: 'TX' }]);
    const before = await preview(quoteId, null);

    const cleared = await PATHS.rest(quoteId, { client_id: null });

    expect((cleared as any).tax_area_changes).toEqual({
      changed: [{ quote_item_id: itemIds[0], from: 'NY', to: null }],
      kept: [{ quote_item_id: itemIds[1], tax_region: 'TX' }],
    });
    expect(before.tax_area_changes).toEqual((cleared as any).tax_area_changes);
    await expectPreviewMatchesSaved(before, quoteId);
    expect(await stored(quoteId)).toMatchObject({
      client_id: null, tax: 0, total_amount: 20000,
      lines: [{ region: null, location: null }, { region: 'TX', location: null }],
    });

    await PATHS.rest(quoteId, { client_id: clientB.id });
    expect(await stored(quoteId)).toMatchObject({
      tax: 1300, total_amount: 21300, lines: [{ region: 'CA', tax: 500 }, { region: 'TX', tax: 800 }],
    });
  });

  it("counts every location of the old client, and keeps a location the new client owns", async () => {
    await createClientLocation(db(), clientA.id, tenant(), { region_code: 'TX' });
    const { quoteId, itemIds } = await createDraft([{ tax_region: 'TX' }]);
    // A line writer refuses another client's site, so seed this stored row directly.
    await db()('quote_items').where({ tenant: tenant(), quote_item_id: itemIds[0] }).update({ location_id: clientB.locationId });
    const result = await PATHS.model(quoteId, { client_id: clientB.id });
    expect((result as any).tax_area_changes.changed).toEqual([{ quote_item_id: itemIds[0], from: 'TX', to: 'CA' }]);
    expect(await stored(quoteId)).toMatchObject({ lines: [{ region: 'CA', location: clientB.locationId }] });
  });
});
