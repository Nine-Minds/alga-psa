import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import '../../../../test-utils/nextApiMock';
import { setupCommonMocks } from '../../../../test-utils/testMocks';
import { v4 as uuidv4 } from 'uuid';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../test-utils/testContext';
import { createFixedPlanAssignment, createTestService } from '../../../../test-utils/billingTestHelpers';
import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import { convertPriceBookSpreadsheet, inferPriceBookMapping } from '@alga-psa/migration-connectors/csv';
import { readCatalogRateRevision, withTransaction } from '@alga-psa/db';

vi.mock('@alga-psa/core/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/server')>()),
  featureFlags: { isEnabled: vi.fn(async () => flagState.on) },
}));

const flagState = vi.hoisted(() => ({ on: true }));
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});
vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: { capture: vi.fn(), identify: vi.fn(), trackPerformance: vi.fn(), getClient: () => null },
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  withTransaction: vi.fn(async (knex, callback) => callback(knex)),
  withAdminTransaction: vi.fn(async (callback, existingConnection) => callback(existingConnection as any)),
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/workflows/persistence', () => ({ WorkflowEventModel: { create: vi.fn() } }));
vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/workflow-streams')>()),
  getRedisStreamClient: () => ({ publishEvent: vi.fn() }),
  toStreamEvent: (event: unknown) => event,
}));

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

const { beforeAll: setupContext, beforeEach: resetContext, afterEach: rollbackContext, afterAll: cleanupContext } =
  TestContext.createHelpers();

import {
  createDraftPriceBook,
  discardDraftPriceBook,
  deriveActivePriceBookId,
  getActivePriceBook,
} from '@alga-psa/billing/lib/catalog/priceBooks';
import { writeServiceCatalogPricing } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { loadCatalogAsOf } from '@alga-psa/billing/lib/catalog/priceBooks';
import {
  discardPriceBookAction,
  downloadPriceBookCsvAction,
  makePriceBookActiveAgainAction,
  previewMakePriceBookActiveAgainAction,
  withdrawPriceBookAction,
} from '@alga-psa/billing/actions/priceBookActions';

const utcToday = () => new Date().toISOString().slice(0, 10);
// Re-read before every test: the code under test reads the clock, so a date captured
// at module load goes stale when a CI shard runs across UTC midnight.
let TODAY = utcToday();
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

describe('price book lifecycle (T12–T14) and RBAC of the actions (T15)', () => {
  let context: TestContext;
  let allowed = new Set<string>();
  const grant = (...permissions: string[]) => { allowed = new Set(permissions); };
  const setMocks = () => setupCommonMocks({
    tenantId: context.tenantId,
    userId: context.userId,
    permissionCheck: (_user, resource, action) => allowed.has(`${resource}:${action}`),
  });

  const books = () => context.db('catalog_price_books').where({ tenant: context.tenantId });
  const dateOnly = calendarDateFromSqlDate;
  async function book(name: string, date: string, status = 'scheduled'): Promise<string> {
    const id = uuidv4();
    await context.db('catalog_price_books').insert({ tenant: context.tenantId, price_book_id: id, name, effective_date: date, status });
    return id;
  }
  async function row(serviceId: string, rate: number, date: string, bookId: string | null, currency = 'USD') {
    if (date < TODAY) {
      const item = await context.db('service_catalog').where({ tenant: context.tenantId, service_id: serviceId }).first('created_at');
      if (!item?.created_at || new Date(item.created_at).toISOString().slice(0, 10) > date) {
        await context.db('service_catalog').where({ tenant: context.tenantId, service_id: serviceId })
          .update({ created_at: `${date}T00:00:00.000Z` });
      }
    }
    await context.db('service_prices').insert({
      price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: currency, rate,
      effective_date: date, display_order: 0, price_book_id: bookId,
    });
  }

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
      cleanupTables: ['service_catalog', 'service_prices', 'catalog_price_books', 'audit_logs'],
      clientName: 'Price Book Lifecycle Client',
      userType: 'internal',
    });
    flagState.on = true;
    grant('billing:read', 'service:update');
    setMocks();
  }, 120000);
  beforeEach(async () => {
    TODAY = utcToday();
    context = await resetContext();
    flagState.on = true;
    grant('billing:read', 'service:update');
    setMocks();
  }, 60000);
  afterEach(async () => { await rollbackContext(); }, 60000);
  afterAll(async () => { await cleanupContext(); }, 30000);

  it('T12: the active price book is derived from the dates, and a same-date second price book is rejected', async () => {
    const b2024 = await book('2024', addDays(TODAY, -400));
    const b2025 = await book('2025', addDays(TODAY, 30));
    const all = await books();
    const rows = all.map((r: any) => ({ price_book_id: r.price_book_id, effective_date: dateOnly(r.effective_date), status: r.status }));

    // 2024 is active until 2025 takes effect; stored status never decides.
    expect(deriveActivePriceBookId(rows, TODAY)).toBe(b2024);
    expect(deriveActivePriceBookId(rows, addDays(TODAY, 30))).toBe(b2025);
    expect(deriveActivePriceBookId(rows, addDays(TODAY, 29))).toBe(b2024);
    expect(deriveActivePriceBookId(rows, addDays(TODAY, -401))).toBeNull();
    expect((await getActivePriceBook(context.db, context.tenantId, TODAY))?.price_book_id).toBe(b2024);
    expect((await getActivePriceBook(context.db, context.tenantId, addDays(TODAY, 31)))?.price_book_id).toBe(b2025);
    // A draft and a discarded book are never active.
    await book('Draft', addDays(TODAY, -10), 'draft');
    await book('Gone', addDays(TODAY, -5), 'discarded');
    expect((await getActivePriceBook(context.db, context.tenantId, TODAY))?.price_book_id).toBe(b2024);

    // One applied price book per date: refused by the form's check and by the unique index.
    await expect(context.db.transaction((trx) => createDraftPriceBook(trx, context.tenantId, { name: 'Clash', effectiveDate: addDays(TODAY, 30) })))
      .rejects.toThrow(/already takes effect/);
    // Past dates cannot be back-dated at the form.
    await expect(context.db.transaction((trx) => createDraftPriceBook(trx, context.tenantId, { name: 'Past', effectiveDate: addDays(TODAY, -1) })))
      .rejects.toThrow(/past/);
    // The unique index is the backstop (inside a savepoint so the test transaction survives).
    await expect(context.db.transaction((trx) => trx('catalog_price_books').insert({
      tenant: context.tenantId, price_book_id: uuidv4(), name: 'Clash raw', effective_date: addDays(TODAY, 30), status: 'scheduled',
    }))).rejects.toThrow(/catalog_price_books_applied_date_unique|duplicate key/);
  });

  it('T13: make active again creates a new price book with the old rates; the old one is untouched', async () => {
    const serviceId = await createTestService(context, { service_name: 'Rollback item', billing_method: 'fixed', default_rate: 100 });
    const b2024 = await book('2024', addDays(TODAY, -400));
    const b2025 = await book('2025', addDays(TODAY, -200));
    await row(serviceId, 110, addDays(TODAY, -400), b2024);
    await row(serviceId, 120, addDays(TODAY, -200), b2025);
    const before = (await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId }).orderBy('effective_date'))
      .map((r: any) => [Number(r.rate), r.price_book_id]);

    const date = addDays(TODAY, 20);
    const preview = await previewMakePriceBookActiveAgainAction(b2024, date);
    expect('impact' in preview).toBe(true);
    // An inherited line on the rolled-back item changes 120 -> 110; a line on an item whose
    // rate is the same on both dates is not listed as a change.
    const steady = await createTestService(context, { service_name: 'Steady item', billing_method: 'fixed', default_rate: 300 });
    const moving = await createFixedPlanAssignment(context, serviceId, { planName: 'Follows catalog' });
    const still = await createFixedPlanAssignment(context, steady, { planName: 'Steady line' });
    const periodStart = date;
    const periodEnd = addDays(date, 30);
    for (const lineId of [moving.contractLineId, still.contractLineId]) {
      await context.db('recurring_service_periods').insert({
        tenant: context.tenantId,
        record_id: uuidv4(),
        schedule_key: `pricebook-preview:${lineId}`,
        period_key: `period:${periodStart}:${periodEnd}`,
        revision: 1,
        obligation_id: lineId,
        charge_family: 'fixed',
        cadence_owner: 'contract',
        due_position: 'arrears',
        lifecycle_state: 'generated',
        service_period_start: periodStart,
        service_period_end: periodEnd,
        invoice_window_start: periodStart,
        invoice_window_end: periodEnd,
        provenance_kind: 'generated',
        source_rule_version: '1.0.0',
      });
    }
    await context.db('contract_lines').whereIn('contract_line_id', [moving.contractLineId, still.contractLineId])
      .update({ rate_provenance: 'inherited', custom_rate: null });
    await context.db('contract_line_service_fixed_config').whereIn('config_id',
      context.db('contract_line_service_configuration').select('config_id').whereIn('contract_line_id', [moving.contractLineId, still.contractLineId]))
      .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });
    const scoped = await previewMakePriceBookActiveAgainAction(b2024, date);
    if (!('impact' in scoped)) throw new Error('preview failed');
    const listed = [...scoped.impact.willChange, ...scoped.impact.custom, ...scoped.impact.unreviewed].map((line) => line.contractLineId);
    expect(listed).toContain(moving.contractLineId);
    expect(listed).not.toContain(still.contractLineId);

    // The proposed source rate is unchanged, but changing the old effective
    // rate changes the operator-approved delta and must stale the token.
    await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'USD', price_book_id: b2025 })
      .update({ rate: 125 });
    const stale = await makePriceBookActiveAgainAction(b2024, { effectiveDate: date, previewToken: scoped.previewToken });
    expect('actionError' in stale).toBe(true);
    await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'USD', price_book_id: b2025 })
      .update({ rate: 120 });

    const result = await makePriceBookActiveAgainAction(b2024, { effectiveDate: date, previewToken: scoped.previewToken });
    expect('priceBookId' in result).toBe(true);
    if (!('priceBookId' in result)) throw new Error('failed');
    const created = await context.db('catalog_price_books').where({ tenant: context.tenantId, price_book_id: result.priceBookId }).first();
    expect(created.copied_from_price_book_id).toBe(b2024);
    expect(created.status).toBe('scheduled');
    expect(dateOnly(created.effective_date)).toBe(date);

    const old = (await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId }).where((q) => q.whereNull('price_book_id').orWhereNot('price_book_id', result.priceBookId)).orderBy('effective_date'))
      .map((r: any) => [Number(r.rate), r.price_book_id]);
    expect(old).toEqual(before); // the 2024 and 2025 rows are untouched
    const b2024Row = await context.db('catalog_price_books').where({ price_book_id: b2024 }).first();
    expect(dateOnly(b2024Row.effective_date)).toBe(addDays(TODAY, -400)); // 2024 never moves

    // Billing follows: on the new date the catalog reads 2024's rate; before it, 2025's.
    const onDate = await loadCatalogAsOf(context.db, context.tenantId, date, null);
    expect(onDate.find((r) => r.serviceId === serviceId)?.rateMinor).toBe(110);
    const before_ = await loadCatalogAsOf(context.db, context.tenantId, addDays(TODAY, 19), null);
    expect(before_.find((r) => r.serviceId === serviceId)?.rateMinor).toBe(120);
    // The derived active price book at the new date is the copy.
    expect((await getActivePriceBook(context.db, context.tenantId, date))?.price_book_id).toBe(result.priceBookId);
  });

  it('reactivates today with the effective CAD-to-EUR primary order and mirror', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'Reactivated currency switch', billing_method: 'fixed', default_rate: 900,
      currency_code: 'CAD', seedServicePrice: false,
    });
    const earlierDate = addDays(TODAY, -20);
    const sourceDate = addDays(TODAY, -10);
    await context.db('service_catalog').where({ service_id: serviceId }).update({ created_at: new Date(`${earlierDate}T12:00:00.000Z`) });
    const earlierBook = await book('Earlier CAD primary', earlierDate, 'superseded');
    const sourceBook = await book('EUR primary source', sourceDate, 'superseded');
    await context.db('service_prices').insert([
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1000, effective_date: earlierDate, display_order: 0, price_book_id: earlierBook },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1250, effective_date: sourceDate, display_order: 1, price_book_id: sourceBook },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'EUR', rate: 900, effective_date: sourceDate, display_order: 0, price_book_id: sourceBook },
    ]);
    const tomorrow = addDays(TODAY, 1);
    const tomorrowBook = await book('CAD primary tomorrow', tomorrow, 'scheduled');
    await context.db('service_prices').insert([
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1400, effective_date: tomorrow, display_order: 0, price_book_id: tomorrowBook },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'EUR', rate: 950, effective_date: tomorrow, display_order: 1, price_book_id: tomorrowBook },
    ]);

    const preview = await previewMakePriceBookActiveAgainAction(sourceBook, TODAY);
    if (!('previewToken' in preview)) throw new Error('reactivation preview failed');
    const result = await makePriceBookActiveAgainAction(sourceBook, {
      effectiveDate: TODAY,
      previewToken: preview.previewToken,
    });
    if (!('priceBookId' in result)) throw new Error('reactivation failed');
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(900);

    const reactivated = await context.db('service_prices')
      .where({ tenant: context.tenantId, service_id: serviceId, price_book_id: result.priceBookId, effective_date: TODAY })
      .orderBy('currency_code');
    expect(reactivated.map((price: any) => [price.currency_code, Number(price.rate), Number(price.display_order)])).toEqual([
      ['CAD', 1250, 1],
      ['EUR', 900, 0],
    ]);
    const tomorrowRows = await context.db('service_prices')
      .where({ tenant: context.tenantId, service_id: serviceId, price_book_id: tomorrowBook, effective_date: tomorrow })
      .orderBy('display_order');
    expect(tomorrowRows.map((price: any) => [price.currency_code, Number(price.rate), Number(price.display_order)])).toEqual([
      ['CAD', 1400, 0],
      ['EUR', 950, 1],
    ]);
  });

  it('serializes draft discard with publication and rechecks status after acquiring the billing lock', async () => {
    const draftId = await book('Discard publication race', addDays(TODAY, 1), 'draft');
    let signalEntered!: () => void;
    let signalRelease!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    const release = new Promise<void>((resolve) => { signalRelease = resolve; });
    const publishing = context.db.transaction(async (trx) => {
      await (await import('@alga-psa/billing/lib/catalog/priceBooks')).markPriceBookApplied(trx, context.tenantId, draftId, context.userId, TODAY);
      signalEntered();
      await release;
    });
    await entered;
    const discarding = context.db.transaction((trx) => discardDraftPriceBook(trx, context.tenantId, draftId, context.userId));
    signalRelease();
    await publishing;
    await expect(discarding).rejects.toThrow(/Only a draft/);
    expect((await context.db('catalog_price_books').where({ price_book_id: draftId }).first()).status).toBe('scheduled');
  });

  it('T14: withdrawing a scheduled price book removes its future rows; after its date it is refused', async () => {
    const serviceId = await createTestService(context, { service_name: 'Withdraw item', billing_method: 'fixed', default_rate: 100 });
    const future = await book('Next year', addDays(TODAY, 90));
    await row(serviceId, 150, addDays(TODAY, 90), future);
    const result = await withdrawPriceBookAction(future);
    expect(result).toEqual({ removedPrices: 1 });
    expect((await books().where({ price_book_id: future }).first()).status).toBe('discarded');
    expect(await context.db('service_prices').where({ tenant: context.tenantId, price_book_id: future })).toHaveLength(0);
    // The baseline price is still there.
    expect(await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId })).toHaveLength(1);

    const started = await book('Already started', addDays(TODAY, -10));
    await row(serviceId, 160, addDays(TODAY, -10), started);
    const refused = await withdrawPriceBookAction(started);
    expect(JSON.stringify(refused)).toMatch(/took effect/);
    expect(await context.db('service_prices').where({ tenant: context.tenantId, price_book_id: started })).toHaveLength(1);

    // Discard is for drafts only.
    const scheduled = await book('Scheduled', addDays(TODAY, 120));
    expect(JSON.stringify(await discardPriceBookAction(scheduled))).toMatch(/draft/i);
  });

  it.each([false, true])('discards a draft with catalog rows (forced rollback: %s)', async (rollback) => {
    const draft = await book('Interrupted draft', TODAY, 'draft');
    for (const service_name of ['First item', 'Second item']) {
      const serviceId = await createTestService(context, { service_name, seedServicePrice: false });
      await row(serviceId, 150, TODAY, draft);
    }

    const revision = () => readCatalogRateRevision(context.db, context.tenantId);
    const prices = () => context.db('service_prices').where({ tenant: context.tenantId, price_book_id: draft });
    const before = BigInt(await revision());
    // Use a real savepoint inside TestContext's per-test transaction.
    vi.mocked(withTransaction).mockImplementationOnce((knex, callback) => knex.transaction(async (trx) => {
      const result = await callback(trx);
      if (rollback) throw new Error('Forced rollback after discard cleanup');
      return result;
    }));
    const result = await discardPriceBookAction(draft);

    if (rollback) {
      expect(result).toHaveProperty('actionError');
      expect((await prices()).map((price) => Number(price.rate))).toEqual([150, 150]);
      expect(BigInt(await revision())).toBe(before);
      expect((await books().where({ price_book_id: draft }).first()).status).toBe('draft');
    } else {
      expect(result).toEqual({ success: true, removedPrices: 2 });
      expect(await prices()).toHaveLength(0);
      expect(BigInt(await revision())).toBe(before + 1n);
      expect((await books().where({ price_book_id: draft }).first()).status).toBe('discarded');
    }
  });

  it('discards a staged-only draft without advancing the catalog rate revision', async () => {
    const draft = await book('Staged draft', TODAY, 'draft');
    const serviceId = await createTestService(context, { seedServicePrice: false });
    const jobId = uuidv4();
    await context.db('migration_jobs').insert({
      tenant: context.tenantId, migration_job_id: jobId, owner_user_id: context.userId,
      source_file_name: 'staged.csv', package_sha256: 'staged-test', state: 'applying',
      price_book_id: draft, price_book_currency_code: 'USD',
    });
    const stagedPrices = () => context.db('catalog_price_book_staged_prices')
      .where({ tenant: context.tenantId, price_book_id: draft });
    await stagedPrices().insert({
      tenant: context.tenantId, staged_price_id: uuidv4(), migration_job_id: jobId,
      price_book_id: draft, price_id: uuidv4(), service_id: serviceId,
      currency_code: 'USD', rate: 150, effective_date: TODAY, primary_currency_code: 'USD',
      created_by: context.userId,
    });
    const before = await readCatalogRateRevision(context.db, context.tenantId);
    vi.mocked(withTransaction).mockImplementationOnce((knex, callback) => knex.transaction(callback));

    expect(await discardPriceBookAction(draft)).toEqual({ success: true, removedPrices: 0 });
    expect(await stagedPrices()).toHaveLength(0);
    expect(await readCatalogRateRevision(context.db, context.tenantId)).toBe(before);
    expect((await books().where({ price_book_id: draft }).first()).status).toBe('discarded');
  });

  it('download: the catalog as of the price book date, with an Item ref column only in the file', async () => {
    const serviceId = await createTestService(context, { service_name: 'Download item', billing_method: 'fixed', default_rate: 100 });
    const b = await book('2025', addDays(TODAY, -100));
    await row(serviceId, 130, addDays(TODAY, -100), b);
    const result = await downloadPriceBookCsvAction(b);
    if (!('csv' in result)) throw new Error('failed');
    const [header, ...lines] = result.csv.split('\n');
    expect(header).toBe('Item ref,Type,SKU,Name,Price USD,Source USD');
    const line = lines.find((l) => l.includes('Download item'))!;
    expect(line.startsWith(`${serviceId},service,`)).toBe(true);
    expect(line).toContain('1.30');
    expect(line.endsWith('this price book')).toBe(true);
  });

  it('downloads and restores an EUR-primary book without turning its CAD mirror into a price', async () => {
    const serviceId = await createTestService(context, { service_name: 'EUR only snapshot', billing_method: 'fixed', currency_code: 'EUR', default_rate: 800 });
    const serviceTypeId = (await context.db('service_catalog').where({ service_id: serviceId }).first('custom_service_type_id')).custom_service_type_id;
    const productId = (await context.db.transaction((trx) => createProductCore(trx, context.tenantId, {
      service_name: 'EUR only product snapshot', sku: 'EUR-SNAPSHOT-P', cost_currency: 'CAD',
      custom_service_type_id: serviceTypeId,
      default_rate: 1250, prices: [{ currency_code: 'EUR', rate: 1250 }],
    }))).serviceId;
    const carriedId = await createTestService(context, { service_name: 'Carried CAD snapshot', billing_method: 'fixed', currency_code: 'CAD', default_rate: 1600 });
    const sourceDate = addDays(TODAY, -40);
    const carriedDate = addDays(TODAY, -60);
    const sourceBook = await book('EUR primary source', sourceDate);
    await context.db('default_billing_settings').where({ tenant: context.tenantId }).update({ default_currency_code: 'CAD' });
    await context.db('service_catalog').whereIn('service_id', [serviceId, productId]).update({ created_at: `${sourceDate}T00:00:00.000Z` });
    await context.db('service_catalog').where({ service_id: carriedId }).update({ created_at: `${carriedDate}T00:00:00.000Z` });
    await row(serviceId, 800, sourceDate, sourceBook, 'EUR');
    await row(productId, 1250, sourceDate, sourceBook, 'EUR');
    await row(carriedId, 1600, carriedDate, null, 'CAD');
    // The catalog mirror is untagged and mirrors EUR for this item.
    await context.db('service_catalog').where({ service_id: serviceId }).update({ default_rate: 800 });

    const download = await downloadPriceBookCsvAction(sourceBook);
    if (!('csv' in download)) throw new Error('snapshot download failed');
    const [header, ...lines] = download.csv.split('\n');
    expect(header).toBe('Item ref,Type,SKU,Name,Price CAD,Source CAD,Price EUR,Source EUR');
    const eurLine = lines.find((line) => line.startsWith(`${serviceId},`));
    expect(eurLine?.split(',')).toEqual([serviceId, 'service', '', 'EUR only snapshot', '', '', '8.00', 'this price book']);
    const productLine = lines.find((line) => line.startsWith(`${productId},`));
    expect(productLine?.split(',')).toEqual([productId, 'product', 'EUR-SNAPSHOT-P', 'EUR only product snapshot', '', '', '12.50', 'this price book']);
    expect(lines.find((line) => line.startsWith(`${carriedId},`))?.split(',')).toEqual([
      carriedId, 'service', '', 'Carried CAD snapshot', '16.00', 'carried forward', '', '',
    ]);

    const roundTripDir = await mkdtemp(join(tmpdir(), 'pricebook-snapshot-roundtrip-'));
    try {
      const csvPath = join(roundTripDir, 'snapshot.csv');
      const packagePath = join(roundTripDir, 'snapshot.amp');
      await writeFile(csvPath, download.csv);
      const mapping = await inferPriceBookMapping(csvPath);
      const converted = await convertPriceBookSpreadsheet({
        outputPath: packagePath, namespace: `snapshot-roundtrip:${uuidv4()}`, sourceSystem: 'csv-upload',
        defaultCurrency: 'CAD', path: csvPath, mapping,
      }, roundTripDir);
      const reader = new AmpSqliteReader(packagePath);
      try {
        expect(converted.valid).toBe(true);
        const prices = reader.allRows('catalog_prices');
        expect(prices).toEqual(expect.arrayContaining([
          expect.objectContaining({ item_ref: serviceId, currency: 'EUR', rate_minor: 800 }),
          expect.objectContaining({ item_ref: productId, currency: 'EUR', rate_minor: 1250 }),
          expect.objectContaining({ item_ref: carriedId, currency: 'CAD', rate_minor: 1600 }),
        ]));
      } finally {
        reader.close();
      }
    } finally {
      await rm(roundTripDir, { recursive: true, force: true });
    }
    expect((await loadCatalogAsOf(context.db, context.tenantId, sourceDate, sourceBook)
      ).find((entry) => entry.serviceId === carriedId)).toMatchObject({ provenance: 'carried forward' });

    const effectiveDate = addDays(TODAY, 10);
    const preview = await previewMakePriceBookActiveAgainAction(sourceBook, effectiveDate);
    if (!('previewToken' in preview)) throw new Error('restoration preview failed');
    const restored = await makePriceBookActiveAgainAction(sourceBook, { effectiveDate, previewToken: preview.previewToken });
    if (!('priceBookId' in restored)) throw new Error('restoration failed');
    const restoredRows = await loadCatalogAsOf(context.db, context.tenantId, effectiveDate, restored.priceBookId);
    expect(restoredRows.filter((entry) => entry.serviceId === serviceId).map((entry) => [entry.currency, entry.rateMinor]))
      .toEqual([['EUR', 800]]);
    expect(restoredRows.filter((entry) => entry.serviceId === productId).map((entry) => [entry.currency, entry.rateMinor]))
      .toEqual([['EUR', 1250]]);
    expect(restoredRows.find((entry) => entry.serviceId === carriedId)).toMatchObject({
      currency: 'CAD', rateMinor: 1600, provenance: 'this price book',
    });

    // Remove all catalog pricing in this disposable fixture so this applied
    // book has no restorable catalog as-of state at all.
    await context.db('service_prices').where({ tenant: context.tenantId }).del();
    await context.db('service_catalog').where({ tenant: context.tenantId }).update({ default_rate: null });
    const emptyBook = await book('Empty source', addDays(sourceDate, -1));
    const emptyPreview = await previewMakePriceBookActiveAgainAction(emptyBook, effectiveDate);
    expect(JSON.stringify(emptyPreview)).toMatch(/restorable prices/i);
    const emptyApply = await makePriceBookActiveAgainAction(emptyBook, { effectiveDate, previewToken: '' });
    expect(JSON.stringify(emptyApply)).toMatch(/restorable prices/i);
    expect(await books().where({ copied_from_price_book_id: emptyBook })).toHaveLength(0);
  });

  it('omits items created after an older book date from download and restoration', async () => {
    await context.db('default_billing_settings').where({ tenant: context.tenantId }).update({ default_currency_code: 'CAD' });
    const legacyId = await createTestService(context, {
      service_name: 'Legacy CAD before import', billing_method: 'fixed', currency_code: 'CAD', default_rate: 700,
    });
    const sourceDate = addDays(TODAY, -2);
    const oldBook = await book('Older CAD book', sourceDate);
    await context.db('service_catalog').where({ service_id: legacyId }).update({ created_at: `${addDays(sourceDate, -1)}T00:00:00.000Z` });
    await row(legacyId, 700, sourceDate, oldBook, 'CAD');

    // These items and their EUR publication are created after the source book's
    // effective date, but the older book is downloaded/restored only afterward.
    const serviceId = await createTestService(context, {
      service_name: 'Created after old book', billing_method: 'fixed', currency_code: 'EUR', default_rate: 800,
      seedServicePrice: false,
    });
    const serviceTypeId = (await context.db('service_catalog').where({ service_id: serviceId }).first('custom_service_type_id')).custom_service_type_id;
    const productId = (await context.db.transaction((trx) => createProductCore(trx, context.tenantId, {
      service_name: 'Product created after old book', sku: 'AFTER-OLD-BOOK', cost_currency: 'CAD',
      custom_service_type_id: serviceTypeId,
      default_rate: 1250, prices: [],
    }))).serviceId;
    const importBook = await book('Later EUR import', TODAY);
    await row(serviceId, 800, TODAY, importBook, 'EUR');
    await row(productId, 1250, TODAY, importBook, 'EUR');
    const migrationJobId = uuidv4();
    await context.db('migration_jobs').insert({
      tenant: context.tenantId, migration_job_id: migrationJobId, owner_user_id: context.userId,
      source_file_name: 'later-import.amp', package_sha256: uuidv4().replaceAll('-', ''), price_book_id: importBook,
    });
    for (const [id, entityType, targetType] of [
      [serviceId, 'services', 'service'], [productId, 'products', 'product'],
    ] as const) {
      const stagedId = uuidv4();
      await context.db('migration_staged_records').insert({
        tenant: context.tenantId, migration_staged_record_id: stagedId, migration_job_id: migrationJobId,
        entity_type: entityType, package_record_id: id, source_record_id: id, namespace: `later-import:${migrationJobId}`,
        payload: JSON.stringify({ id }),
      });
      await context.db('migration_record_outcomes').insert({
        tenant: context.tenantId, migration_record_outcome_id: uuidv4(), migration_job_id: migrationJobId,
        migration_staged_record_id: stagedId, attempt: 1, action: 'created', target_entity_type: targetType,
        target_entity_id: id, created_at: new Date(),
      });
    }

    const download = await downloadPriceBookCsvAction(oldBook);
    if (!('csv' in download)) throw new Error('older book snapshot download failed');
    expect(download.csv).toContain(`${legacyId},service,`);
    expect(download.csv).not.toContain(serviceId);
    expect(download.csv).not.toContain(productId);
    const oldSnapshot = await loadCatalogAsOf(context.db, context.tenantId, sourceDate, oldBook);
    expect(oldSnapshot.map((entry) => [entry.serviceId, entry.currency, entry.rateMinor])).toEqual([[legacyId, 'CAD', 700]]);

    const effectiveDate = addDays(TODAY, 10);
    const preview = await previewMakePriceBookActiveAgainAction(oldBook, effectiveDate);
    if (!('previewToken' in preview)) throw new Error('older book restoration preview failed');
    const restored = await makePriceBookActiveAgainAction(oldBook, { effectiveDate, previewToken: preview.previewToken });
    if (!('priceBookId' in restored)) throw new Error('older book restoration failed');
    const restoredRows = await loadCatalogAsOf(context.db, context.tenantId, effectiveDate, restored.priceBookId);
    expect(restoredRows.find((entry) => entry.serviceId === legacyId)).toMatchObject({
      currency: 'CAD', rateMinor: 700, provenance: 'this price book',
    });
    const copiedRows = await context.db('service_prices').where({
      tenant: context.tenantId, price_book_id: restored.priceBookId,
    });
    expect(copiedRows.map((entry: any) => entry.service_id)).not.toContain(serviceId);
    expect(copiedRows.map((entry: any) => entry.service_id)).not.toContain(productId);
  });

  it('does not treat imported defaults as legacy rates before same-day or future EUR prices take effect', async () => {
    await context.db('default_billing_settings').where({ tenant: context.tenantId }).update({ default_currency_code: 'CAD' });
    const legacyZeroId = await createTestService(context, {
      service_name: 'Genuine legacy CAD zero', billing_method: 'fixed', currency_code: 'CAD', default_rate: 0,
      seedServicePrice: false,
    });
    const interruptedServiceId = await createTestService(context, {
      service_name: 'Interrupted EUR service', billing_method: 'fixed', currency_code: 'EUR', default_rate: 0,
      seedServicePrice: false,
    });
    const serviceTypeId = (await context.db('service_catalog').where({ service_id: interruptedServiceId }).first('custom_service_type_id')).custom_service_type_id;
    const interruptedProductId = (await context.db.transaction((trx) => createProductCore(trx, context.tenantId, {
      service_name: 'Interrupted EUR product', sku: 'INTERRUPTED-EUR', cost_currency: 'CAD',
      custom_service_type_id: serviceTypeId, default_rate: 0, prices: [],
    }))).serviceId;
    const futureServiceId = await createTestService(context, {
      service_name: 'Future EUR service', billing_method: 'fixed', currency_code: 'EUR', default_rate: 0,
      seedServicePrice: false,
    });
    const futureProductId = (await context.db.transaction((trx) => createProductCore(trx, context.tenantId, {
      service_name: 'Future EUR product', sku: 'FUTURE-EUR', cost_currency: 'CAD',
      custom_service_type_id: serviceTypeId, default_rate: 0, prices: [],
    }))).serviceId;
    const sourceBook = await book('CAD history before EUR pricing', TODAY);
    const effectiveDate = addDays(TODAY, 10);
    const futureBook = await book('Future EUR prices', effectiveDate);
    await row(futureServiceId, 800, effectiveDate, futureBook, 'EUR');
    await row(futureProductId, 1250, effectiveDate, futureBook, 'EUR');
    const recordCreatedItems = async (
      priceBookId: string,
      sourceName: string,
      items: ReadonlyArray<readonly [string, string, 'product' | 'service']>,
    ) => {
      const migrationJobId = uuidv4();
      await context.db('migration_jobs').insert({
        tenant: context.tenantId, migration_job_id: migrationJobId, owner_user_id: context.userId,
        source_file_name: sourceName, package_sha256: uuidv4().replaceAll('-', ''), price_book_id: priceBookId,
      });
      for (const [id, entityType, targetType] of items) {
        const stagedId = uuidv4();
        await context.db('migration_staged_records').insert({
          tenant: context.tenantId, migration_staged_record_id: stagedId, migration_job_id: migrationJobId,
          entity_type: entityType, package_record_id: id, source_record_id: id, namespace: `pricebook:${migrationJobId}`,
          payload: JSON.stringify({ id }),
        });
        await context.db('migration_record_outcomes').insert({
          tenant: context.tenantId, migration_record_outcome_id: uuidv4(), migration_job_id: migrationJobId,
          migration_staged_record_id: stagedId, attempt: 1, action: 'created', target_entity_type: targetType,
          target_entity_id: id, created_at: new Date(),
        });
      }
    };
    await recordCreatedItems(sourceBook, 'interrupted-eur.amp', [
      [interruptedServiceId, 'services', 'service'], [interruptedProductId, 'products', 'product'],
    ]);
    await recordCreatedItems(futureBook, 'future-eur.amp', [
      [futureServiceId, 'services', 'service'], [futureProductId, 'products', 'product'],
    ]);
    const importedIds = [interruptedProductId, interruptedServiceId, futureProductId, futureServiceId];
    const beforePublication = await loadCatalogAsOf(context.db, context.tenantId, TODAY, sourceBook);
    expect(beforePublication.filter((entry) => importedIds.includes(entry.serviceId))).toEqual([]);
    expect(beforePublication.find((entry) => entry.serviceId === legacyZeroId)).toMatchObject({
      currency: 'CAD', rateMinor: 0, provenance: 'legacy default',
    });
    const download = await downloadPriceBookCsvAction(sourceBook);
    if (!('csv' in download)) throw new Error('pre-publication price book download failed');
    expect(download.csv).toContain(legacyZeroId);
    for (const id of importedIds) expect(download.csv).not.toContain(id);

    const restoreDate = addDays(TODAY, 5);
    const restorePreview = await previewMakePriceBookActiveAgainAction(sourceBook, restoreDate);
    if (!('previewToken' in restorePreview)) throw new Error('pre-publication restoration preview failed');
    const restored = await makePriceBookActiveAgainAction(sourceBook, { effectiveDate: restoreDate, previewToken: restorePreview.previewToken });
    if (!('priceBookId' in restored)) throw new Error('pre-publication restoration failed');
    const restorationRows = await context.db('service_prices').where({ tenant: context.tenantId, price_book_id: restored.priceBookId });
    expect(restorationRows.some((row: any) => importedIds.includes(row.service_id))).toBe(false);
    expect(restorationRows.some((row: any) => row.service_id === legacyZeroId && row.currency_code === 'CAD' && Number(row.rate) === 0)).toBe(true);

    const beforeEffectiveDate = await loadCatalogAsOf(context.db, context.tenantId, addDays(effectiveDate, -1), null);
    expect(beforeEffectiveDate.filter((entry) => importedIds.includes(entry.serviceId))).toEqual([]);
    expect(await context.db('service_prices').where({ tenant: context.tenantId, price_book_id: futureBook })).toHaveLength(2);
    const onEffectiveDate = await loadCatalogAsOf(context.db, context.tenantId, effectiveDate, futureBook);
    expect(onEffectiveDate.filter((entry) => entry.serviceId === futureServiceId).map((entry) => [entry.currency, entry.rateMinor]))
      .toEqual([['EUR', 800]]);
    expect(onEffectiveDate.filter((entry) => entry.serviceId === futureProductId).map((entry) => [entry.currency, entry.rateMinor]))
      .toEqual([['EUR', 1250]]);
    expect(onEffectiveDate.filter((entry) => [interruptedServiceId, interruptedProductId].includes(entry.serviceId))).toEqual([]);
    expect(onEffectiveDate.find((entry) => entry.serviceId === legacyZeroId)).toMatchObject({
      currency: 'CAD', rateMinor: 0,
    });

    const futureDownload = await downloadPriceBookCsvAction(futureBook);
    if (!('csv' in futureDownload)) throw new Error('future price book download failed');
    const serviceLine = futureDownload.csv.split('\n').find((line) => line.startsWith(`${futureServiceId},`));
    const productLine = futureDownload.csv.split('\n').find((line) => line.startsWith(`${futureProductId},`));
    expect(serviceLine).toContain('8.00,this price book');
    expect(serviceLine).not.toContain('CAD');
    expect(productLine).toContain('12.50,this price book');
    expect(productLine).not.toContain('CAD');
    expect(futureDownload.csv).not.toContain(interruptedProductId);
    expect(futureDownload.csv).not.toContain(interruptedServiceId);
  });

  it('selects the newest effective rate before display order and neutralizes formula-like export text', async () => {
    const serviceId = await createTestService(context, { service_name: 'Safe export', billing_method: 'fixed', default_rate: 100 });
    const sourceDate = addDays(TODAY, -30);
    const latestDate = addDays(TODAY, -10);
    const bookId = await book('Rate order', latestDate);
    await row(serviceId, 120, sourceDate, null);
    // Display order can change independently of rate history. The most recent
    // date must win for download and for making this book active again.
    await row(serviceId, 150, latestDate, bookId);
    await context.db('service_catalog').where({ service_id: serviceId }).update({
      service_name: '=HYPERLINK("https://example.invalid","click")', sku: '@SUM(1,1)',
    });
    await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, effective_date: latestDate })
      .update({ display_order: 0 });
    await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, effective_date: sourceDate })
      .update({ display_order: 10 });

    const asOf = await loadCatalogAsOf(context.db, context.tenantId, TODAY, null);
    expect(asOf.find((candidate) => candidate.serviceId === serviceId)?.rateMinor).toBe(150);
    const download = await downloadPriceBookCsvAction(bookId);
    if (!('csv' in download)) throw new Error('failed');
    expect(download.csv).toContain("'=HYPERLINK(".replaceAll('"', '""'));
    expect(download.csv).toContain("'@SUM(1,1)");
    expect(download.csv).toContain(',1.50,');
    const reactivationDate = addDays(TODAY, 20);
    const reactivationPreview = await previewMakePriceBookActiveAgainAction(bookId, reactivationDate);
    if (!('previewToken' in reactivationPreview)) throw new Error('reactivation preview failed');
    const reactivated = await makePriceBookActiveAgainAction(bookId, { effectiveDate: reactivationDate, previewToken: reactivationPreview.previewToken });
    if (!('priceBookId' in reactivated)) throw new Error('reactivation failed');
    const reactivatedRate = await loadCatalogAsOf(context.db, context.tenantId, reactivationDate, reactivated.priceBookId);
    expect(reactivatedRate.find((candidate) => candidate.serviceId === serviceId)?.rateMinor).toBe(150);
  });

  it('retains a same-day published currency through catalog save, download, and reactivation', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'Same-day retired CAD rate', billing_method: 'fixed', currency_code: 'USD', default_rate: 10000,
    });
    const sourceBook = await book('Same-day CAD book', TODAY);
    await row(serviceId, 1750, TODAY, sourceBook, 'CAD');

    await context.db.transaction((trx) => writeServiceCatalogPricing(trx, context.tenantId, serviceId, {
      current: [{ currency_code: 'USD', rate: 10000 }],
    }));
    const retired = await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', effective_date: TODAY }).first();
    expect(retired).toMatchObject({ is_retired: true, price_book_id: sourceBook, rate: 1750 });
    expect((await loadCatalogAsOf(context.db, context.tenantId, TODAY)).some((entry) => entry.serviceId === serviceId && entry.currency === 'CAD')).toBe(false);

    const download = await downloadPriceBookCsvAction(sourceBook);
    if (!('csv' in download)) throw new Error('same-day price book download failed');
    const line = download.csv.split('\n').find((candidate) => candidate.startsWith(`${serviceId},`));
    expect(line).toContain('17.50,this price book');
    expect(download.fileName).toContain('Same-day-CAD-book');

    const effectiveDate = addDays(TODAY, 10);
    const preview = await previewMakePriceBookActiveAgainAction(sourceBook, effectiveDate);
    if (!('previewToken' in preview)) throw new Error('same-day book reactivation preview failed');
    const reactivated = await makePriceBookActiveAgainAction(sourceBook, { effectiveDate, previewToken: preview.previewToken });
    if (!('priceBookId' in reactivated)) throw new Error('same-day book reactivation failed');
    expect((await loadCatalogAsOf(context.db, context.tenantId, effectiveDate, reactivated.priceBookId))
      .find((entry) => entry.serviceId === serviceId && entry.currency === 'CAD')).toMatchObject({ rateMinor: 1750, priceBookId: reactivated.priceBookId });
  });

  it('keeps a book original rate through a same-day ordinary edit at a different rate', async () => {
    const serviceId = await createTestService(context, { service_name: 'Same-day edit book', billing_method: 'fixed', default_rate: 100 });
    const sourceBook = await book('Same-day edit book', TODAY);
    await row(serviceId, 140, TODAY, sourceBook);

    await context.db.transaction((trx) => writeServiceCatalogPricing(trx, context.tenantId, serviceId, {
      current: [{ currency_code: 'USD', rate: 145 }],
    }));
    const live = await loadCatalogAsOf(context.db, context.tenantId, TODAY, null, [serviceId]);
    expect(live.find((entry) => entry.serviceId === serviceId && entry.currency === 'USD')?.rateMinor).toBe(145);
    const detached = await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'USD', effective_date: TODAY }).first();
    expect(detached).toMatchObject({ rate: 145, price_book_id: null });

    const download = await downloadPriceBookCsvAction(sourceBook);
    if (!('csv' in download)) throw new Error(`same-day edit download failed: ${JSON.stringify(download)}`);
    expect(download.csv.split('\n').find((line) => line.startsWith(`${serviceId},`))).toContain('1.40,this price book');

    const effectiveDate = addDays(TODAY, 10);
    const preview = await previewMakePriceBookActiveAgainAction(sourceBook, effectiveDate);
    if (!('items' in preview)) throw new Error(`same-day edit preview failed: ${JSON.stringify(preview)}`);
    expect(preview.items.find((item) => item.currency === 'USD')).toMatchObject({
      currentRateMinor: 145, restoredRateMinor: 140,
    });
    const reactivated = await makePriceBookActiveAgainAction(sourceBook, { effectiveDate, previewToken: preview.previewToken });
    if (!('priceBookId' in reactivated)) throw new Error(`same-day edit reactivation failed: ${JSON.stringify(reactivated)}`);
    expect((await loadCatalogAsOf(context.db, context.tenantId, effectiveDate, reactivated.priceBookId, [serviceId]))
      .find((entry) => entry.currency === 'USD')).toMatchObject({ rateMinor: 140, priceBookId: reactivated.priceBookId });
    // The ordinary edit still owns today's live catalog row.
    expect((await loadCatalogAsOf(context.db, context.tenantId, TODAY, null, [serviceId]))
      .find((entry) => entry.currency === 'USD')?.rateMinor).toBe(145);
  });

  it('keeps a book original rate after same-day ordinary edits followed by same-day retirement', async () => {
    const serviceId = await createTestService(context, { service_name: 'Same-day edit then retire book', billing_method: 'fixed', default_rate: 10000 });
    await context.db('service_prices').insert({
      price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'USD',
      rate: 10000, effective_date: addDays(TODAY, -10), display_order: 0, price_book_id: null,
    });
    const sourceBook = await book('Same-day edit-retire CAD book', TODAY);
    await context.db('service_prices').insert({
      price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD',
      rate: 1750, effective_date: TODAY, display_order: 1, price_book_id: sourceBook,
    });

    // Two same-day ordinary edits detach the row from the book and change its rate.
    await context.db.transaction((trx) => writeServiceCatalogPricing(trx, context.tenantId, serviceId, {
      current: [{ currency_code: 'USD', rate: 10000 }, { currency_code: 'CAD', rate: 1900 }],
    }));
    await context.db.transaction((trx) => writeServiceCatalogPricing(trx, context.tenantId, serviceId, {
      current: [{ currency_code: 'USD', rate: 10000 }, { currency_code: 'CAD', rate: 2100 }],
    }));
    // Same-day retirement marks that detached row is_retired = true with price_book_id = null.
    await context.db.transaction((trx) => writeServiceCatalogPricing(trx, context.tenantId, serviceId, {
      current: [{ currency_code: 'USD', rate: 10000 }],
    }));

    const retiredRow = await context.db('service_prices').where({
      tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', effective_date: TODAY,
    }).first();
    expect(retiredRow).toMatchObject({ is_retired: true, price_book_id: null, rate: 2100 });

    // Current catalog reads (priceBookId = null) must treat CAD as retired.
    expect((await loadCatalogAsOf(context.db, context.tenantId, TODAY, null, [serviceId]))
      .some((entry) => entry.currency === 'CAD')).toBe(false);

    // Named price book CSV download still recovers the original 17.50 published rate.
    const download = await downloadPriceBookCsvAction(sourceBook);
    if (!('csv' in download)) throw new Error(`edit-then-retire download failed: ${JSON.stringify(download)}`);
    const [headerLine, ...dataLines] = download.csv.split('\n');
    expect(headerLine).toContain('Price CAD,Source CAD');
    const itemLine = dataLines.find((line) => line.startsWith(`${serviceId},`));
    expect(itemLine).toContain('17.50,this price book');

    // Reactivating the price book (preview + confirm) still recovers the original 1750 rate.
    const effectiveDate = addDays(TODAY, 12);
    const preview = await previewMakePriceBookActiveAgainAction(sourceBook, effectiveDate);
    if (!('items' in preview)) throw new Error(`edit-then-retire preview failed: ${JSON.stringify(preview)}`);
    expect(preview.items.find((item) => item.serviceName === 'Same-day edit then retire book' && item.currency === 'CAD')).toMatchObject({
      currentRateMinor: null,
      restoredRateMinor: 1750,
    });
    const reactivated = await makePriceBookActiveAgainAction(sourceBook, { effectiveDate, previewToken: preview.previewToken });
    if (!('priceBookId' in reactivated)) throw new Error(`edit-then-retire reactivation failed: ${JSON.stringify(reactivated)}`);
    expect((await loadCatalogAsOf(context.db, context.tenantId, effectiveDate, reactivated.priceBookId, [serviceId]))
      .find((entry) => entry.currency === 'CAD')).toMatchObject({
      rateMinor: 1750,
      priceBookId: reactivated.priceBookId,
      fromThisPriceBook: true,
      provenance: 'this price book',
    });
    // Live catalog today still sees CAD retired.
    expect((await loadCatalogAsOf(context.db, context.tenantId, TODAY, null, [serviceId]))
      .some((entry) => entry.currency === 'CAD')).toBe(false);
  });

  it('previews reactivation conflicts before confirmation and lists restored rates per item and currency', async () => {
    const serviceId = await createTestService(context, { service_name: 'Reactivation item with no contracts', billing_method: 'fixed', default_rate: 100 });
    const sourceBook = await book('Reactivation conflict source', addDays(TODAY, -40));
    await row(serviceId, 150, addDays(TODAY, -40), sourceBook);
    await context.db('service_prices').insert({
      price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'USD',
      rate: 175, effective_date: TODAY, display_order: 0, price_book_id: null,
    });

    const freeDate = addDays(TODAY, 20);
    const freePreview = await previewMakePriceBookActiveAgainAction(sourceBook, freeDate);
    if (!('items' in freePreview)) throw new Error(`free-date preview failed: ${JSON.stringify(freePreview)}`);
    expect(freePreview.conflicts).toHaveLength(0);
    expect(freePreview.items).toContainEqual(expect.objectContaining({
      currency: 'USD', currentRateMinor: 175, restoredRateMinor: 150,
    }));

    const occupyingBook = await book('Occupying applied book', freeDate);
    await row(serviceId, 999, freeDate, occupyingBook);
    const bookConflict = await previewMakePriceBookActiveAgainAction(sourceBook, freeDate);
    if (!('conflicts' in bookConflict)) throw new Error(`conflict preview failed: ${JSON.stringify(bookConflict)}`);
    expect(bookConflict.conflicts.map((conflict) => conflict.code)).toContain('PRICE_BOOK_DATE_TAKEN');
    const refused = await makePriceBookActiveAgainAction(sourceBook, { effectiveDate: freeDate, previewToken: bookConflict.previewToken });
    expect(JSON.stringify(refused)).toMatch(/already takes effect|Pick another date/i);
    expect(await books().where({ copied_from_price_book_id: sourceBook })).toHaveLength(0);

    const ordinaryDate = addDays(TODAY, 25);
    await context.db('service_prices').insert({
      price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'USD',
      rate: 500, effective_date: ordinaryDate, display_order: 0, price_book_id: null,
    });
    const ordinaryConflict = await previewMakePriceBookActiveAgainAction(sourceBook, ordinaryDate);
    if (!('conflicts' in ordinaryConflict)) throw new Error(`ordinary conflict preview failed: ${JSON.stringify(ordinaryConflict)}`);
    expect(ordinaryConflict.conflicts.map((conflict) => conflict.code)).toContain('CATALOG_PRICE_DATE_TAKEN');
  });

  it('reactivation restores the reviewed rates and leaves the source book unchanged', async () => {
    const serviceId = await createTestService(context, { service_name: 'Reactivation lifecycle item', billing_method: 'fixed', default_rate: 100 });
    const sourceDate = addDays(TODAY, -50);
    const sourceBook = await book('Reactivation lifecycle source', sourceDate);
    await row(serviceId, 150, sourceDate, sourceBook);
    const targetDate = addDays(TODAY, 30);

    const preview = await previewMakePriceBookActiveAgainAction(sourceBook, targetDate);
    if (!('items' in preview)) throw new Error(`lifecycle preview failed: ${JSON.stringify(preview)}`);
    expect(preview.items).toContainEqual(expect.objectContaining({ currency: 'USD', restoredRateMinor: 150 }));
    const reactivated = await makePriceBookActiveAgainAction(sourceBook, {
      effectiveDate: targetDate, previewToken: preview.previewToken,
    });
    if (!('priceBookId' in reactivated)) throw new Error(`lifecycle reactivation failed: ${JSON.stringify(reactivated)}`);

    const newBook = await books().where({ price_book_id: reactivated.priceBookId }).first();
    expect(newBook).toMatchObject({ status: 'scheduled', copied_from_price_book_id: sourceBook });
    expect(dateOnly(newBook.effective_date)).toBe(targetDate);
    expect((await loadCatalogAsOf(context.db, context.tenantId, targetDate, reactivated.priceBookId, [serviceId]))
      .find((entry) => entry.currency === 'USD')).toMatchObject({ rateMinor: 150, priceBookId: reactivated.priceBookId });

    const source = await books().where({ price_book_id: sourceBook }).first();
    expect(dateOnly(source.effective_date)).toBe(sourceDate);
    expect((await loadCatalogAsOf(context.db, context.tenantId, sourceDate, sourceBook, [serviceId]))
      .find((entry) => entry.currency === 'USD')).toMatchObject({ rateMinor: 150, priceBookId: sourceBook });
  });

  it('refuses to apply a reactivation preview after source rates change', async () => {
    const serviceId = await createTestService(context, { service_name: 'Stale preview', billing_method: 'fixed', default_rate: 100 });
    const sourceDate = addDays(TODAY, -30);
    const bookId = await book('Stale source', sourceDate);
    await row(serviceId, 150, sourceDate, bookId);
    const effectiveDate = addDays(TODAY, 30);
    const preview = await previewMakePriceBookActiveAgainAction(bookId, effectiveDate);
    if (!('previewToken' in preview)) throw new Error('preview failed');
    await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, price_book_id: bookId }).update({ rate: 175 });
    const result = await makePriceBookActiveAgainAction(bookId, { effectiveDate, previewToken: preview.previewToken });
    expect(JSON.stringify(result)).toMatch(/changed after the preview/i);
    expect(await context.db('catalog_price_books').where({ tenant: context.tenantId, copied_from_price_book_id: bookId })).toHaveLength(0);
  });

  it('T15: the lifecycle actions need service:update, the preview needs billing:read, and a flagged-off tenant is refused', async () => {
    const b = await book('RBAC', addDays(TODAY, 40));
    grant('billing:read');
    expect(JSON.stringify(await withdrawPriceBookAction(b))).toMatch(/permission/i);
    expect(JSON.stringify(await discardPriceBookAction(b))).toMatch(/permission/i);
    expect(JSON.stringify(await makePriceBookActiveAgainAction(b, { effectiveDate: addDays(TODAY, 50), previewToken: '' }))).toMatch(/permission/i);
    grant('service:update');
    expect(JSON.stringify(await previewMakePriceBookActiveAgainAction(b, addDays(TODAY, 50)))).toMatch(/permission/i);
    expect(JSON.stringify(await downloadPriceBookCsvAction(b))).toMatch(/permission/i);
    expect((await books().where({ price_book_id: b }).first()).status).toBe('scheduled'); // nothing changed

    grant('billing:read', 'service:update');
    flagState.on = false;
    expect(JSON.stringify(await withdrawPriceBookAction(b))).toMatch(/not enabled/i);
  });
});
