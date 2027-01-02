import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { addDays } from 'date-fns';
import { advanceCatalogRateRevision, readCatalogRateRevision, tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../../test-utils/testMocks';
import { ServiceCatalogService } from '@/lib/api/services/ServiceCatalogService';
import { ProductCatalogService } from '@/lib/api/services/ProductCatalogService';
import { createServiceSchema, updateServiceSchema } from '@/lib/api/schemas/serviceSchemas';
import { updateProductSchema } from '@/lib/api/schemas/productSchemas';

/**
 * alga0002016: the REST API must be able to fully manage the price the Service
 * Catalog displays. These drive the same schema -> service path the controller
 * runs (zod parse, then ServiceCatalogService / ProductCatalogService) against
 * the real database.
 */

let db: Knex;
let tenantId: string;
let otherTenantId: string;
let userId: string;
let serviceTypeId: string;

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })), requireTenantId: vi.fn(async () => tenantId) };
});
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});
vi.mock('@alga-psa/authorization/rbac', async () => import('@alga-psa/auth/rbac'));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(async () => undefined), publishWorkflowEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));

const HOOK_TIMEOUT = 300_000;
const FUTURE = (() => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)).toISOString().slice(0, 10);
})();
const PAST = '2020-01-01';

const table = (name: string, tenant = tenantId) => tenantDb(db, tenant).table(name);

function serviceFor<T>(Ctor: new () => T, tenant = tenantId): T {
  const service = new Ctor();
  vi.spyOn(service as { getKnex: () => Promise<unknown> }, 'getKnex').mockResolvedValue({ knex: db, tenant });
  return service;
}
const ctx = (tenant = tenantId) => ({ tenant, userId }) as never;

type Outcome = { status: number; body?: any; error?: unknown };

/** Mirrors the controller: schema parse (400), then the service call. */
async function put(id: string, body: unknown, tenant = tenantId): Promise<Outcome> {
  const parsed = updateServiceSchema.safeParse(body);
  if (!parsed.success) return { status: 400, error: parsed.error };
  try {
    return { status: 200, body: await serviceFor(ServiceCatalogService, tenant).update(id, parsed.data as never, ctx(tenant)) };
  } catch (error: any) {
    return { status: error.statusCode ?? 500, error };
  }
}
async function post(body: unknown): Promise<Outcome> {
  const parsed = createServiceSchema.safeParse(body);
  if (!parsed.success) return { status: 400, error: parsed.error };
  try {
    return { status: 200, body: await serviceFor(ServiceCatalogService).create(parsed.data as never, ctx()) };
  } catch (error: any) {
    return { status: error.statusCode ?? 500, error };
  }
}
const get = (id: string) => serviceFor(ServiceCatalogService).getById(id, ctx());

async function seedService(opts: {
  defaultRate?: number | null;
  prices?: Array<{ currency_code: string; rate: number; effective_date?: string; display_order?: number; is_retired?: boolean; price_book_id?: string }>;
  itemKind?: 'service' | 'product';
  tenant?: string;
  sku?: string;
} = {}): Promise<string> {
  const tenant = opts.tenant ?? tenantId;
  const serviceId = uuidv4();
  const kind = opts.itemKind ?? 'service';
  await table('service_catalog', tenant).insert({
    service_id: serviceId,
    tenant,
    service_name: `Svc ${serviceId.slice(0, 8)}`,
    billing_method: kind === 'product' ? 'usage' : 'fixed',
    custom_service_type_id: serviceTypeId,
    default_rate: opts.defaultRate === undefined ? 10000 : opts.defaultRate,
    unit_of_measure: 'each',
    item_kind: kind,
    is_active: true,
    ...(opts.sku ? { sku: opts.sku } : {}),
  });
  for (const price of opts.prices ?? []) {
    await table('service_prices', tenant).insert({
      price_id: uuidv4(),
      tenant,
      service_id: serviceId,
      currency_code: price.currency_code,
      rate: price.rate,
      effective_date: price.effective_date ?? '1970-01-01',
      display_order: price.display_order ?? 0,
      is_retired: price.is_retired ?? false,
      price_book_id: price.price_book_id ?? null,
    });
  }
  return serviceId;
}

const rows = (serviceId: string, tenant = tenantId) =>
  table('service_prices', tenant).where({ service_id: serviceId }).orderBy(['effective_date', 'display_order', 'currency_code']);
const defaultRateOf = async (serviceId: string) =>
  Number((await table('service_catalog').where({ service_id: serviceId }).first('default_rate')).default_rate);
const snapshot = async (serviceId: string) => ({
  rows: (await rows(serviceId)).map((r: any) => [r.currency_code, Number(r.rate), String(r.effective_date), r.display_order]),
  defaultRate: await defaultRateOf(serviceId),
});

async function seedKitPricingControls() {
  async function seedProduct(rate: number) {
    return seedService({ itemKind: 'product', defaultRate: rate, prices: [{ currency_code: 'USD', rate }] });
  }
  const parts = await seedProduct(0);
  const fixed = await seedProduct(3200);
  const free = await seedProduct(0);
  await table('product_inventory_settings').insert([
    { tenant: tenantId, service_id: parts, is_kit: true, kit_pricing_mode: 'sum' },
    { tenant: tenantId, service_id: fixed, is_kit: true, kit_pricing_mode: 'fixed', kit_fixed_price: 3200 },
  ]);
  return { parts, fixed, free };
}

const draftCollisionMessage = /USD.*unpublished price book.*Review draft.*resolve.*retry/i;

async function seedDraftCollision(draftDate = new Date().toISOString().slice(0, 10)) {
  const draftId = uuidv4();
  await table('catalog_price_books').insert({
    tenant: tenantId, price_book_id: draftId, name: `Review draft ${draftId.slice(0, 8)}`, status: 'draft', effective_date: draftDate,
  });
  const published = await table('catalog_price_books').where({ name: 'Published prices' }).first('price_book_id');
  const publishedId = published?.price_book_id ?? uuidv4();
  if (!published) {
    await table('catalog_price_books').insert({
      tenant: tenantId, price_book_id: publishedId, name: 'Published prices', status: 'scheduled', effective_date: PAST,
    });
  }
  return seedService({ itemKind: 'product', prices: [
    { currency_code: 'USD', rate: 10000, effective_date: PAST, price_book_id: publishedId },
    { currency_code: 'EUR', rate: 8000, effective_date: PAST, display_order: 1, price_book_id: publishedId },
    { currency_code: 'USD', rate: 15000, effective_date: draftDate, price_book_id: draftId },
  ] });
}

async function priceState(id: string) {
  return {
    rows: await rows(id),
    mirror: await defaultRateOf(id),
    revision: await readCatalogRateRevision(db, tenantId),
  };
}

describe('services REST API price writes (alga0002016)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName: process.env.TEST_DB_NAME_PRICE_WRITES ?? 'test_db_catalog_price_writes' });
    tenantId = uuidv4();
    otherTenantId = uuidv4();
    for (const tenant of [tenantId, otherTenantId]) {
      await tenantDb(db, tenant)
        .unscoped('tenants', 'test fixture creates tenant rows')
        .insert({
          tenant,
          client_name: `Price Writes ${tenant.slice(0, 8)}`,
          email: `price-writes-${tenant.slice(0, 8)}@example.test`,
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
    }
    serviceTypeId = uuidv4();
    await table('service_types').insert({ id: serviceTypeId, tenant: tenantId, name: 'Price writes type' });
    await table('service_types', otherTenantId).insert({ id: uuidv4(), tenant: otherTenantId, name: 'Other type' });
    userId = uuidv4();
    setupCommonMocks({ tenantId, userId, permissionCheck: () => true });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('agrees with the picker on effective, retired, unpublished, future, legacy and zero product prices', async () => {
    const { getServiceCatalogRatesForCurrency, searchServiceCatalogForPicker } =
      await import('@alga-psa/billing/actions/serviceActions');
    const tenantCurrency = 'AUD';
    const draftId = uuidv4();
    await table('catalog_price_books').insert({
      tenant: tenantId, price_book_id: draftId, name: 'Draft product prices', effective_date: PAST, status: 'draft',
    });
    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const tomorrowDate = tomorrow.toISOString().slice(0, 10);
    const latest = await seedService({ itemKind: 'product', prices: [
      { currency_code: tenantCurrency, rate: 2200, effective_date: '2021-01-01' },
      { currency_code: tenantCurrency, rate: 1100, effective_date: PAST },
    ] });
    const retired = await seedService({ itemKind: 'product', prices: [
      { currency_code: tenantCurrency, rate: 1200, effective_date: PAST, is_retired: true },
    ] });
    const draft = await seedService({ itemKind: 'product', defaultRate: null, prices: [
      { currency_code: tenantCurrency, rate: 1300, effective_date: PAST, price_book_id: draftId },
    ] });
    const future = await seedService({ itemKind: 'product', defaultRate: null, prices: [
      { currency_code: tenantCurrency, rate: 1400, effective_date: tomorrowDate },
    ] });
    const legacy = await seedService({ itemKind: 'product', defaultRate: 1500 });
    const foreignMirror = await seedService({ itemKind: 'product', defaultRate: 1600, prices: [
      { currency_code: 'CAD', rate: 1600, effective_date: PAST },
    ] });
    const unsetLegacy = await seedService({ itemKind: 'product', defaultRate: 0 });
    const zero = await seedService({ itemKind: 'product', prices: [
      { currency_code: tenantCurrency, rate: 0, effective_date: PAST },
    ] });

    const expected = {
      [latest]: 2200, [retired]: null, [draft]: null, [future]: null, [legacy]: 1500, [foreignMirror]: null, [unsetLegacy]: null, [zero]: 0,
    };
    const ids = Object.keys(expected);
    await table('default_billing_settings').insert({ tenant: tenantId, default_currency_code: tenantCurrency });
    try {
      for (const [currency, rates] of [
        [tenantCurrency, expected], ['NZD', Object.fromEntries(ids.map((id) => [id, null]))],
      ] as const) {
        const picker = await searchServiceCatalogForPicker({ currency_code: currency, item_kinds: ['product'], limit: 100 });
        if (!('items' in picker)) throw new Error('Picker failed to load the pricing fixtures');
        expect(Object.fromEntries(picker.items.filter((item) => ids.includes(item.service_id))
          .map((item) => [item.service_id, item.currency_rate]))).toEqual(rates);
        expect(await getServiceCatalogRatesForCurrency(ids, currency)).toEqual(rates);
      }
    } finally {
      await table('default_billing_settings').delete();
    }
  });

  it('resolves existing parts-priced kits as missing without hiding intentional catalog prices', async () => {
    const { getServiceCatalogRatesForCurrency } = await import('@alga-psa/billing/actions/serviceActions');
    const { parts, fixed, free } = await seedKitPricingControls();
    expect(await getServiceCatalogRatesForCurrency([parts, fixed, free], 'USD'))
      .toEqual({ [parts]: null, [fixed]: 3200, [free]: 0 });
  });

  it('does not return the automatic kit zero as a price the contract picker can prime', async () => {
    const { searchServiceCatalogForPicker } = await import('@alga-psa/billing/actions/serviceActions');
    const { parts, fixed, free } = await seedKitPricingControls();
    const picker = await searchServiceCatalogForPicker({ currency_code: 'USD', item_kinds: ['product'], limit: 100 });
    if (!('items' in picker)) throw new Error('Picker failed to load the kit fixtures');
    const rates = Object.fromEntries(picker.items.filter((item) => [parts, fixed, free].includes(item.service_id))
      .map((item) => [item.service_id, item.currency_rate]));
    expect(rates).toEqual({ [parts]: null, [fixed]: 3200, [free]: 0 });
  });

  it('keeps the quote picker rate for the same kit projections', async () => {
    const { searchServiceCatalogForPicker } = await import('@alga-psa/billing/actions/serviceActions');
    const { parts, fixed } = await seedKitPricingControls();
    const picker = await searchServiceCatalogForPicker({
      currency_code: 'USD', item_kinds: ['product'], limit: 100, pricing_context: 'quote',
    });
    if (!('items' in picker)) throw new Error('Quote picker failed to load the kit fixtures');
    expect(picker.items.find((item) => item.service_id === parts)?.currency_rate).toBe(0);
    expect(picker.items.find((item) => item.service_id === fixed)?.currency_rate).toBe(3200);
  });

  it.each([15000, 17000])('rejects an ordinary edit of %s when a draft occupies today’s price key', async (rate) => {
    const id = await seedDraftCollision();
    const before = await priceState(id);
    const { updateServicePricing, getServiceCatalogRatesForCurrency } = await import('@alga-psa/billing/actions/serviceActions');
    const result = await updateServicePricing(id, {}, [
      { currency_code: 'EUR', rate: 8600 }, { currency_code: 'USD', rate },
    ]);

    expect(await getServiceCatalogRatesForCurrency([id], 'USD')).toEqual({ [id]: 10000 });
    expect(result).toMatchObject({ actionError: expect.stringMatching(draftCollisionMessage) });
    expect(await priceState(id)).toEqual(before);
  });

  it.each(['explicit removal', 'replacement omission'])('rejects %s while a draft occupies today’s retirement key', async (operation) => {
    const id = await seedDraftCollision();
    const before = await priceState(id);
    const { removeServicePrice, getServiceCatalogRatesForCurrency } = await import('@alga-psa/billing/actions/serviceActions');

    if (operation === 'explicit removal') {
      expect(await removeServicePrice(id, 'USD'))
        .toMatchObject({ actionError: expect.stringMatching(draftCollisionMessage) });
    } else {
      const result = await put(id, { prices: [{ currency_code: 'EUR', rate: 8000 }] });
      expect(result.status).toBe(400);
      expect(result.error).toMatchObject({ message: expect.stringMatching(draftCollisionMessage) });
    }

    expect(await getServiceCatalogRatesForCurrency([id], 'USD')).toEqual({ [id]: 10000 });
    expect(await priceState(id)).toEqual(before);
  });

  it('edits and retires effective prices while preserving older unpublished rows', async () => {
    const id = await seedDraftCollision('2021-01-01');
    const { getServiceCatalogRatesForCurrency, removeServicePrice } = await import('@alga-psa/billing/actions/serviceActions');
    const rate = () => getServiceCatalogRatesForCurrency([id], 'USD');
    const draft = (await rows(id)).find((row) => Number(row.rate) === 15000);
    const beforeRevision = BigInt(await readCatalogRateRevision(db, tenantId));

    expect((await put(id, { default_rate: 15000 })).status).toBe(200);
    expect(await rate()).toEqual({ [id]: 15000 });
    expect(await defaultRateOf(id)).toBe(15000);
    expect(BigInt(await readCatalogRateRevision(db, tenantId))).toBeGreaterThan(beforeRevision);

    const beforeRemoval = BigInt(await readCatalogRateRevision(db, tenantId));
    expect(await removeServicePrice(id, 'USD')).toBe(true);
    expect(await rate()).toEqual({ [id]: null });
    expect(await getServiceCatalogRatesForCurrency([id], 'EUR')).toEqual({ [id]: 8000 });
    expect(await defaultRateOf(id)).toBe(8000);
    expect(BigInt(await readCatalogRateRevision(db, tenantId))).toBeGreaterThan(beforeRemoval);
    expect((await rows(id)).find((row) => row.price_id === draft.price_id)).toEqual(draft);
  });

  it('commits and audits same-day published edits and retirements', async () => {
    const { getServiceCatalogRatesForCurrency } = await import('@alga-psa/billing/actions/serviceActions');
    const today = new Date().toISOString().slice(0, 10);
    const bookId = uuidv4();
    await table('catalog_price_books').insert({
      tenant: tenantId, price_book_id: bookId, name: 'Published today', status: 'scheduled', effective_date: today,
    });
    const id = await seedService({ itemKind: 'product', prices: [
      { currency_code: 'USD', rate: 10000, display_order: 0, effective_date: today, price_book_id: bookId },
      { currency_code: 'EUR', rate: 8000, display_order: 1, effective_date: today, price_book_id: bookId },
    ] });
    const revision = BigInt(await readCatalogRateRevision(db, tenantId));
    const [usd, eur] = await rows(id);

    expect((await put(id, { prices: [{ currency_code: 'USD', rate: 12500 }] })).status).toBe(200);
    expect(await getServiceCatalogRatesForCurrency([id], 'USD')).toEqual({ [id]: 12500 });
    expect(await getServiceCatalogRatesForCurrency([id], 'EUR')).toEqual({ [id]: null });
    expect(BigInt(await readCatalogRateRevision(db, tenantId))).toBeGreaterThan(revision);
    expect(await rows(id)).toEqual([
      expect.objectContaining({ price_id: usd.price_id, price_book_id: null, is_retired: false }),
      expect.objectContaining({ price_id: eur.price_id, price_book_id: bookId, is_retired: true }),
    ]);
    const audit = await table('audit_logs').whereIn('record_id', [usd.price_id, eur.price_id])
      .select('record_id', 'operation');
    expect(audit).toEqual(expect.arrayContaining([
      { record_id: usd.price_id, operation: 'service_price.price_book_row_detached' },
      { record_id: eur.price_id, operation: 'service_price.price_book_row_retired' },
    ]));
  });

  it('uses the same UTC effective date for revision reads, contract lookups and the picker', async () => {
    const {
      getProductCatalogRateRevision, getServiceCatalogRatesForCurrency, searchServiceCatalogForPicker,
    } = await import('@alga-psa/billing/actions/serviceActions');
    const scheduledDate = '2027-03-02';
    const bookId = uuidv4();
    await table('catalog_price_books').insert({
      tenant: tenantId, price_book_id: bookId, name: 'Scheduled replacement', status: 'scheduled', effective_date: scheduledDate,
    });
    const id = await seedService({ itemKind: 'product', prices: [
      { currency_code: 'USD', rate: 10000, effective_date: PAST },
      { currency_code: 'USD', rate: 12500, effective_date: scheduledDate, price_book_id: bookId },
    ] });
    const product = await table('service_catalog').where({ service_id: id }).first();
    const revision = await readCatalogRateRevision(db, tenantId);
    const initialPrices = await rows(id);
    // Mock the server clock while leaving DB I/O timers alone.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [instant, effectiveDate, rate] of [
        ['2027-03-01T23:59:59.999Z', '2027-03-01', 10000],
        ['2027-03-02T00:00:00.000Z', scheduledDate, 12500],
      ] as const) {
        vi.setSystemTime(new Date(instant));
        expect(await getProductCatalogRateRevision()).toMatchObject({ effectiveDate, revision });
        expect(await getServiceCatalogRatesForCurrency([id], 'USD')).toEqual({ [id]: rate });
        const picker = await searchServiceCatalogForPicker({
          currency_code: 'USD', item_kinds: ['product'], search: product.service_name,
        });
        expect(picker).toMatchObject({ items: [expect.objectContaining({ service_id: id, currency_rate: rate })] });
      }
    } finally {
      vi.useRealTimers();
    }
    expect(await readCatalogRateRevision(db, tenantId)).toBe(revision);
    expect(await rows(id)).toEqual(initialPrices);
  });

  it('commits and rolls back the atomic product save and revision together', async () => {
    const { updateServicePricing, updateService, removeServicePrice, getProductCatalogRateRevision } =
      await import('@alga-psa/billing/actions/serviceActions');
    const today = new Date().toISOString().slice(0, 10);
    const id = await seedService({ itemKind: 'product', prices: [{ currency_code: 'USD', rate: 10000, effective_date: today }] });
    const idForRemoval = await seedService({ itemKind: 'product', prices: [{
      currency_code: 'USD', rate: 10000, effective_date: addDays(new Date(), 1).toISOString().slice(0, 10),
    }] });
    const otherBefore = await readCatalogRateRevision(db, otherTenantId);
    // Keep a separate connection checked out so all assertions observe the
    // action's committed state under READ COMMITTED.
    await db.transaction(async (observer) => {
      const revision = () => readCatalogRateRevision(observer, tenantId);
      const state = async () => ({
        catalog: await tenantDb(observer, tenantId).table('service_catalog').where({ service_id: id }).first(),
        prices: await tenantDb(observer, tenantId).table('service_prices').where({ service_id: id }),
        revision: await revision(),
      });
      const initial = BigInt(await revision());
      expect(await updateServicePricing(id, { cost: 3000, cost_currency: 'CAD' }, [{ currency_code: 'USD', rate: 12500 }]))
        .toMatchObject({ service: { service_id: id } });
      const committed = await state();
      expect(committed.prices).toHaveLength(1);
      expect(Number(committed.prices[0].rate)).toBe(12500);
      expect(Number(committed.catalog.default_rate)).toBe(12500);
      expect(Number(committed.catalog.cost)).toBe(3000);
      expect(committed.catalog.cost_currency).toBe('CAD');
      expect(BigInt(committed.revision)).toBe(initial + 1n);
      expect(await getProductCatalogRateRevision()).toMatchObject({ tenant: tenantId, revision: committed.revision, canViewCost: true });

      // The price writer and revision bump run before the model rejects the
      // negative cost. Neither can escape the rolled-back transaction.
      await expect(updateServicePricing(id, { cost: -1 }, [{ currency_code: 'USD', rate: 19000 }])).rejects.toThrow();
      expect(await state()).toEqual(committed);

      expect(await updateService(id, { cost: 3200, cost_currency: 'EUR' })).toMatchObject({ service_id: id });
      expect(Number((await state()).catalog.cost)).toBe(3200);
      expect(BigInt(await revision())).toBe(initial + 2n);
      expect(await updateService(id, { description: 'Metadata only' })).toMatchObject({ service_id: id });
      expect(BigInt(await revision())).toBe(initial + 2n);

      expect(await removeServicePrice(idForRemoval, 'USD')).toBe(true);
      expect(await tenantDb(observer, tenantId).table('service_prices').where({ service_id: idForRemoval })).toHaveLength(0);
      expect(BigInt(await revision())).toBe(initial + 3n);
    });
    expect(await readCatalogRateRevision(db, otherTenantId)).toBe(otherBefore);
  }, HOOK_TIMEOUT);

  it('coalesces bulk bumps, serializes independent commits and discards savepoint bumps', async () => {
    const before = BigInt(await readCatalogRateRevision(db, tenantId));
    await Promise.all(Array.from({ length: 3 }, () => db.transaction(async (trx) => {
      await expect(trx.transaction(async (savepoint) => {
        await advanceCatalogRateRevision(savepoint, tenantId);
        throw new Error('rollback savepoint');
      })).rejects.toThrow('rollback savepoint');
      await advanceCatalogRateRevision(trx, tenantId);
      await advanceCatalogRateRevision(trx, tenantId);
    })));
    expect(BigInt(await readCatalogRateRevision(db, tenantId))).toBe(before + 3n);
  }, HOOK_TIMEOUT);

  it('1. PUT prices upserts at today (earlier row kept), syncs default_rate, and GET shows it as prices[0]', async () => {
    const id = await seedService({ defaultRate: 10000, prices: [{ currency_code: 'USD', rate: 10000 }] });
    const revision = BigInt(await readCatalogRateRevision(db, tenantId));
    const result = await put(id, { prices: [{ currency_code: 'USD', rate: 12500 }] });
    expect(result.status).toBe(200);
    expect(BigInt(await readCatalogRateRevision(db, tenantId))).toBe(revision + 1n);
    expect(await defaultRateOf(id)).toBe(12500);
    const read = await get(id);
    expect(Number(read!.prices![0].rate)).toBe(12500);
    expect(read!.prices).toHaveLength(1);
    // History is kept: the epoch row stays and the edit lands at today.
    expect(await rows(id)).toHaveLength(2);
  }, HOOK_TIMEOUT);

  it('2. PUT default_rate alone rewrites the primary current row only', async () => {
    const id = await seedService({
      prices: [
        { currency_code: 'USD', rate: 10000, display_order: 0 },
        { currency_code: 'EUR', rate: 9000, display_order: 1 },
      ],
    });
    const result = await put(id, { default_rate: 9900 });
    expect(result.status).toBe(200);
    const read = await get(id);
    expect(read!.prices!.map((p: any) => [p.currency_code, Number(p.rate)])).toEqual([['USD', 9900], ['EUR', 9000]]);
    expect(await defaultRateOf(id)).toBe(9900);
  }, HOOK_TIMEOUT);

  it('2b. PUT default_rate on a service without price rows only writes default_rate', async () => {
    const id = await seedService({ prices: [] });
    expect((await put(id, { default_rate: 4200 })).status).toBe(200);
    expect(await defaultRateOf(id)).toBe(4200);
    expect(await rows(id)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('3. default_rate that conflicts with prices[0] is a 400 and writes nothing', async () => {
    const id = await seedService({ prices: [{ currency_code: 'USD', rate: 10000 }] });
    const before = await snapshot(id);
    const result = await put(id, { service_name: 'Renamed', default_rate: 1, prices: [{ currency_code: 'USD', rate: 2 }] });
    expect(result.status).toBe(400);
    expect(await snapshot(id)).toEqual(before);
    expect((await table('service_catalog').where({ service_id: id }).first('service_name')).service_name).not.toBe('Renamed');
  }, HOOK_TIMEOUT);

  it.each([
    ['unsupported currency', { prices: [{ currency_code: 'XXX', rate: 100 }] }],
    ['lowercase currency', { prices: [{ currency_code: 'usd', rate: 100 }] }],
    ['duplicate currency', { prices: [{ currency_code: 'USD', rate: 1 }, { currency_code: 'USD', rate: 2 }] }],
    ['fractional rate', { prices: [{ currency_code: 'USD', rate: 10.5 }] }],
    ['negative rate', { prices: [{ currency_code: 'USD', rate: -1 }] }],
    ['future effective_date inside prices', { prices: [{ currency_code: 'USD', rate: 1, effective_date: FUTURE }] }],
    ['unknown key inside a price', { prices: [{ currency_code: 'USD', rate: 1, bogus: true }] }],
    ['top-level currency_code', { default_rate: 5, currency_code: 'EUR' }],
    ['duplicate scheduled (currency, date)', { scheduled_prices: [{ currency_code: 'USD', rate: 1, effective_date: FUTURE }, { currency_code: 'USD', rate: 2, effective_date: FUTURE }] }],
  ])('4. rejects %s with 400 and leaves the database unchanged', async (_label, body) => {
    const id = await seedService({ prices: [{ currency_code: 'USD', rate: 10000 }, { currency_code: 'USD', rate: 11000, effective_date: FUTURE }] });
    const before = await snapshot(id);
    const result = await put(id, body);
    expect(result.status).toBe(400);
    expect(await snapshot(id)).toEqual(before);
  }, HOOK_TIMEOUT);

  it('5. prices alone keeps scheduled rows; scheduled_prices: [] removes them; a past date is a 400', async () => {
    const id = await seedService({
      defaultRate: 10000,
      prices: [{ currency_code: 'USD', rate: 10000 }, { currency_code: 'USD', rate: 13000, effective_date: FUTURE }],
    });
    expect((await put(id, { prices: [{ currency_code: 'USD', rate: 10500 }] })).status).toBe(200);
    let read = await get(id);
    expect(read!.scheduled_prices).toHaveLength(1);
    expect(Number(read!.scheduled_prices![0].rate)).toBe(13000);

    const past = await put(id, { scheduled_prices: [{ currency_code: 'USD', rate: 1, effective_date: PAST }] });
    expect(past.status).toBe(400);
    expect((await get(id))!.scheduled_prices).toHaveLength(1);

    expect((await put(id, { scheduled_prices: [] })).status).toBe(200);
    read = await get(id);
    expect(read!.scheduled_prices).toHaveLength(0);
    expect(read!.prices).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('6. scheduled_prices never changes default_rate', async () => {
    const id = await seedService({ defaultRate: 10000, prices: [{ currency_code: 'USD', rate: 10000 }] });
    const result = await put(id, { scheduled_prices: [{ currency_code: 'USD', rate: 15000, effective_date: FUTURE }] });
    expect(result.status).toBe(200);
    expect(await defaultRateOf(id)).toBe(10000);
    const read = await get(id);
    expect(Number(read!.prices![0].rate)).toBe(10000);
    expect(Number(read!.scheduled_prices![0].rate)).toBe(15000);
  }, HOOK_TIMEOUT);

  it('7. POST with prices and no default_rate derives default_rate; POST with neither is a 400', async () => {
    const created = await post({
      service_name: 'Priced on create',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      unit_of_measure: 'each',
      prices: [{ currency_code: 'EUR', rate: 7700 }, { currency_code: 'USD', rate: 8800 }],
    });
    expect(created.status).toBe(200);
    const id = created.body.service_id;
    expect(await defaultRateOf(id)).toBe(7700);
    expect(created.body.prices.map((p: any) => p.currency_code)).toEqual(['EUR', 'USD']);

    const neither = await post({
      service_name: 'No rate',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      unit_of_measure: 'each',
    });
    expect(neither.status).toBe(400);
  }, HOOK_TIMEOUT);

  it('8. a GET -> PUT round trip with read echo fields succeeds and is idempotent', async () => {
    const id = await seedService({
      prices: [
        { currency_code: 'USD', rate: 10000, display_order: 0 },
        { currency_code: 'EUR', rate: 9000, display_order: 1 },
        { currency_code: 'USD', rate: 12000, effective_date: FUTURE },
      ],
    });
    const echo = async () => {
      const read = JSON.parse(JSON.stringify(await get(id)));
      return { service_name: read.service_name, default_rate: read.default_rate, prices: read.prices, scheduled_prices: read.scheduled_prices };
    };
    const body = await echo();
    expect(body.prices[0]).toHaveProperty('price_id');
    const first = await put(id, body);
    expect(first.status).toBe(200);
    const afterFirst = await snapshot(id);
    const second = await put(id, await echo());
    expect(second.status).toBe(200);
    const after = await snapshot(id);
    expect(after).toEqual(afterFirst);
    const read = await get(id);
    expect(read!.prices!.map((p: any) => p.currency_code)).toEqual(['USD', 'EUR']);
    expect(read!.scheduled_prices).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('9. display_order keeps the primary stable when physical row order changes', async () => {
    const id = await seedService({ prices: [] });
    // EUR is inserted before USD, but USD is primary.
    expect((await put(id, { prices: [{ currency_code: 'USD', rate: 100 }, { currency_code: 'EUR', rate: 90 }] })).status).toBe(200);
    // Rewrite rows so Postgres' physical order changes.
    await table('service_prices').where({ service_id: id, currency_code: 'USD' }).update({ rate: 101 });
    await table('service_prices').where({ service_id: id, currency_code: 'EUR' }).update({ rate: 91 });
    expect((await get(id))!.prices!.map((p: any) => p.currency_code)).toEqual(['USD', 'EUR']);
    const list = await serviceFor(ServiceCatalogService).list({ filters: {}, page: 1, limit: 100 }, ctx());
    const listed = (list.data as any[]).find((s) => s.service_id === id);
    expect(listed.prices.map((p: any) => p.currency_code)).toEqual(['USD', 'EUR']);
    // default_rate-only rewrite still targets the primary (USD), not whichever row sorts first physically.
    expect((await put(id, { default_rate: 555 })).status).toBe(200);
    const read = await get(id);
    expect(read!.prices!.map((p: any) => [p.currency_code, Number(p.rate)])).toEqual([['USD', 555], ['EUR', 91]]);
  }, HOOK_TIMEOUT);

  it('404 before writing anything when the service does not exist', async () => {
    const result = await put(uuidv4(), { prices: [{ currency_code: 'USD', rate: 1 }] });
    expect(result.status).toBe(404);
  }, HOOK_TIMEOUT);

  it('10. products API: PUT prices syncs default_rate and update is transactional', async () => {
    const productId = await seedService({ itemKind: 'product', defaultRate: 100, prices: [{ currency_code: 'USD', rate: 100 }] });
    const parsed = updateProductSchema.parse({ prices: [{ currency_code: 'EUR', rate: 3300 }, { currency_code: 'USD', rate: 3400 }] });
    const initialRevision = BigInt(await readCatalogRateRevision(db, tenantId));
    await serviceFor(ProductCatalogService).update(productId, parsed as never, ctx());
    expect(BigInt(await readCatalogRateRevision(db, tenantId))).toBe(initialRevision + 1n);
    expect(await defaultRateOf(productId)).toBe(3300);
    const read = await serviceFor(ProductCatalogService).getById(productId, ctx());
    expect(read!.prices!.map((p: any) => p.currency_code)).toEqual(['EUR', 'USD']);

    // A failure after the price write (SKU unique violation on the catalog update) leaves nothing behind.
    const sku = `SKU-${uuidv4().slice(0, 8)}`;
    await seedService({ itemKind: 'product', sku });
    const before = await snapshot(productId);
    await expect(
      serviceFor(ProductCatalogService).update(
        productId,
        updateProductSchema.parse({ sku, prices: [{ currency_code: 'GBP', rate: 1 }] }) as never,
        ctx(),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot(productId)).toEqual(before);
    expect(BigInt(await readCatalogRateRevision(db, tenantId))).toBe(initialRevision + 1n);
  }, HOOK_TIMEOUT);

  it('11. tenant isolation: another tenant cannot write this tenant\'s prices', async () => {
    const id = await seedService({ prices: [{ currency_code: 'USD', rate: 10000 }] });
    const before = await snapshot(id);
    const result = await put(id, { prices: [{ currency_code: 'USD', rate: 1 }] }, otherTenantId);
    expect(result.status).toBe(404);
    expect(await snapshot(id)).toEqual(before);
    expect(await rows(id, otherTenantId)).toHaveLength(0);
  }, HOOK_TIMEOUT);
});
