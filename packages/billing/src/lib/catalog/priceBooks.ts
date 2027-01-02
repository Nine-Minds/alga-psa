/**
 * Price book lifecycle on top of effective-dated `service_prices` rows
 * (docs/plans/2026-11-18-pricebooks-csv-import.md §3, §5.4).
 *
 * A price book is a label and a lifecycle, never a rate source: billing keeps
 * reading `service_prices`. "Active" is derived and never stored: it is the
 * `scheduled`/`superseded` price book with the greatest `effective_date <= today`.
 * The stored `superseded` status is a lazy refresh and never relied on.
 */
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { advanceCatalogRateRevision, catalogRateFieldsChanged, lockCatalogRateFields, withTransaction, tenantDb } from '@alga-psa/db';
import { lockTenantBilling } from '../billing/billingMutationLock';
import { calendarDateFromSqlDate } from '../billing/dateOnly';
import { EPOCH_EFFECTIVE_DATE, ServiceCatalogPricingError, todayCalendarDate } from './serviceCatalogPricing';
import { getEffectiveTenantDefaultCurrency } from './tenantDefaultCurrency';
import { latestEffectivePriceRowsByCurrency, latestEffectivePriceRowsIncludingRetiredByCurrency, onlyPublishedPriceBookRows, priceBookCreatedCatalogItemIds, primaryCurrencyFromEffectiveRows } from './publishedPriceBookRows';

export { onlyPublishedPriceBookRows } from './publishedPriceBookRows';

export type PriceBookStatus = 'draft' | 'scheduled' | 'superseded' | 'discarded';
export type PriceBookDisplayStatus = 'active' | 'scheduled' | 'superseded' | 'draft';

export interface PriceBookRow {
  tenant: string;
  price_book_id: string;
  name: string;
  effective_date: string;
  status: PriceBookStatus;
  description: string | null;
  source_migration_job_id: string | null;
  copied_from_price_book_id: string | null;
  created_by: string | null;
  updated_by: string | null;
  applied_by: string | null;
  created_at: string;
  updated_at: string;
  applied_at: string | null;
}

export interface PriceBookSummary extends PriceBookRow {
  displayStatus: PriceBookDisplayStatus;
  itemCount: number;
  currencyCount: number;
  appliedByName: string | null;
  importJobIds: string[];
}

const dateOf = calendarDateFromSqlDate;

function normalize(row: Record<string, any>): PriceBookRow {
  return { ...(row as PriceBookRow), effective_date: dateOf(row.effective_date) };
}

/** The derived active price book: the applied one with the greatest effective date on or before today. */
export function deriveActivePriceBookId(
  books: ReadonlyArray<Pick<PriceBookRow, 'price_book_id' | 'effective_date' | 'status'>>,
  today: string = todayCalendarDate(),
): string | null {
  let active: { id: string; date: string } | null = null;
  for (const book of books) {
    if (book.status !== 'scheduled' && book.status !== 'superseded') continue;
    const date = dateOf(book.effective_date);
    if (date > today) continue;
    if (!active || date > active.date) active = { id: book.price_book_id, date };
  }
  return active?.id ?? null;
}

export function priceBookDisplayStatus(
  book: Pick<PriceBookRow, 'price_book_id' | 'effective_date' | 'status'>,
  activeId: string | null,
  today: string = todayCalendarDate(),
): PriceBookDisplayStatus {
  if (book.status === 'draft') return 'draft';
  if (book.price_book_id === activeId) return 'active';
  return dateOf(book.effective_date) > today ? 'scheduled' : 'superseded';
}

export async function getActivePriceBook(
  trx: Knex | Knex.Transaction,
  tenant: string,
  today: string = todayCalendarDate(),
): Promise<PriceBookRow | null> {
  const row = await tenantDb(trx, tenant)
    .table('catalog_price_books')
    .whereIn('status', ['scheduled', 'superseded'])
    .where('effective_date', '<=', today)
    .orderBy('effective_date', 'desc')
    .first();
  return row ? normalize(row) : null;
}

/** Make future-book-created items visible on the date their rates take effect. */
export async function activateDuePriceBookItems(
  trx: Knex | Knex.Transaction,
  tenant: string,
  today: string = todayCalendarDate(),
): Promise<number> {
  const db = tenantDb(trx, tenant);
  const due = await db.table('service_catalog as sc')
    .join('catalog_price_books as book', function join() {
      this.on('book.tenant', '=', 'sc.tenant').andOn('book.price_book_id', '=', 'sc.available_from_price_book_id');
    })
    .where('sc.tenant', tenant)
    .where('sc.available_from', '<=', today)
    .whereIn('book.status', ['scheduled', 'superseded'])
    .select('sc.service_id', 'sc.available_requested_active');
  if (due.length === 0) return 0;
  if (!trx.isTransaction) return withTransaction(trx, (tx) => activateDuePriceBookItems(tx, tenant, today));
  const transaction = trx as Knex.Transaction;
  await lockTenantBilling(transaction, tenant);
  for (const item of due as Array<{ service_id: string; available_requested_active: boolean | null }>) {
    const effectiveRows = await onlyPublishedPriceBookRows(
      db.table('service_prices').where({ service_id: item.service_id }),
      'service_prices',
    ).where('effective_date', '<=', today).select('*');
    const latestByCurrency = latestEffectivePriceRowsIncludingRetiredByCurrency(effectiveRows, today);
    const primaryCurrency = primaryCurrencyFromEffectiveRows(latestByCurrency.values(), item.service_id);
    const primary = primaryCurrency ? latestByCurrency.get(`${item.service_id}|${primaryCurrency}`) : undefined;
    const ratePatch = primary && !primary.is_retired ? { default_rate: Number((primary as unknown as { rate: number }).rate) } : {};
    const previousRates = await lockCatalogRateFields(transaction, tenant, item.service_id, ratePatch);
    const updated = await db.table('service_catalog').where({ service_id: item.service_id, tenant })
      .whereNotNull('available_from_price_book_id')
      .update({
        is_active: item.available_requested_active === true,
        ...ratePatch,
        available_from_price_book_id: null,
        available_from: null,
        available_requested_active: null,
      });
    if (updated && catalogRateFieldsChanged(previousRates, ratePatch)) await advanceCatalogRateRevision(transaction, tenant);
  }
  return due.length;
}

export async function getPriceBook(
  trx: Knex | Knex.Transaction,
  tenant: string,
  priceBookId: string,
): Promise<PriceBookRow | null> {
  const row = await tenantDb(trx, tenant).table('catalog_price_books').where({ price_book_id: priceBookId }).first();
  return row ? normalize(row) : null;
}

/** Every non-discarded price book with its derived status and content counts. */
export async function listPriceBooks(
  trx: Knex | Knex.Transaction,
  tenant: string,
  today: string = todayCalendarDate(),
): Promise<PriceBookSummary[]> {
  const db = tenantDb(trx, tenant);
  const books = (await db.table('catalog_price_books').whereNot('status', 'discarded').orderBy('effective_date', 'desc')).map(normalize);
  if (books.length === 0) return [];
  const counts = await db
    .table('service_prices')
    .whereIn('price_book_id', books.map((book) => book.price_book_id))
    .groupBy('price_book_id')
    .select('price_book_id')
    .select(trx.raw('COUNT(DISTINCT service_id) AS items'))
    .select(trx.raw('COUNT(DISTINCT currency_code) AS currencies'));
  const countById = new Map<string, { items: number; currencies: number }>(
    counts.map((row: any) => [String(row.price_book_id), { items: Number(row.items), currencies: Number(row.currencies) }]),
  );
  const userIds = [...new Set(books.map((book) => book.applied_by).filter((id): id is string => Boolean(id)))];
  const importJobs = await db.table('migration_jobs').whereIn('price_book_id', books.map((book) => book.price_book_id))
    .orderBy('created_at', 'desc').select('price_book_id', 'migration_job_id');
  const importJobIdsByBook = new Map<string, string[]>();
  for (const job of importJobs as Array<{ price_book_id: string; migration_job_id: string }>) {
    const ids = importJobIdsByBook.get(String(job.price_book_id)) ?? [];
    ids.push(String(job.migration_job_id));
    importJobIdsByBook.set(String(job.price_book_id), ids);
  }
  const users = userIds.length > 0
    ? await db.table('users').whereIn('user_id', userIds).select('user_id', 'first_name', 'last_name')
    : [];
  const nameById = new Map<string, string>(
    users.map((user: any) => [String(user.user_id), `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim()]),
  );
  const activeId = deriveActivePriceBookId(books, today);
  return books.map((book) => ({
    ...book,
    displayStatus: priceBookDisplayStatus(book, activeId, today),
    itemCount: countById.get(book.price_book_id)?.items ?? 0,
    currencyCount: countById.get(book.price_book_id)?.currencies ?? 0,
    appliedByName: book.applied_by ? nameById.get(book.applied_by) ?? null : null,
    importJobIds: importJobIdsByBook.get(book.price_book_id) ?? (book.source_migration_job_id ? [book.source_migration_job_id] : []),
  }));
}

/** Lazy refresh: applied books that are no longer the latest on or before today become `superseded`. */
export async function refreshSupersededPriceBooks(
  trx: Knex.Transaction,
  tenant: string,
  today: string = todayCalendarDate(),
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const applied = (await db.table('catalog_price_books').whereIn('status', ['scheduled', 'superseded'])).map(normalize);
  const activeId = deriveActivePriceBookId(applied, today);
  for (const book of applied) {
    const due = dateOf(book.effective_date) <= today && book.price_book_id !== activeId;
    const wanted: PriceBookStatus = due ? 'superseded' : 'scheduled';
    if (book.status !== wanted) {
      await db.table('catalog_price_books').where({ price_book_id: book.price_book_id }).update({ status: wanted, updated_at: trx.fn.now() });
    }
  }
}

export interface CreateDraftPriceBookInput {
  name: string;
  effectiveDate: string;
  description?: string | null;
  createdBy?: string | null;
  sourceMigrationJobId?: string | null;
  copiedFromPriceBookId?: string | null;
}

/** Date and name rules shared by creating a draft and making a book active again. */
async function assertPriceBookFree(
  trx: Knex.Transaction,
  tenant: string,
  name: string,
  effectiveDate: string,
  today: string,
): Promise<void> {
  if (!name.trim()) throw new ServiceCatalogPricingError(['A price book needs a name.']);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) || Number.isNaN(Date.parse(`${effectiveDate}T00:00:00Z`))) {
    throw new ServiceCatalogPricingError(['The effective date must be a YYYY-MM-DD date.']);
  }
  if (effectiveDate < today) {
    throw new ServiceCatalogPricingError([
      `The effective date ${effectiveDate} is in the past. A price book cannot be back-dated because periods may already be billed.`,
    ]);
  }
  const db = tenantDb(trx, tenant);
  const sameName = await db.table('catalog_price_books').whereNot('status', 'discarded').whereRaw('lower(name) = ?', [name.trim().toLowerCase()]).first();
  if (sameName) throw new ServiceCatalogPricingError([`A price book named "${sameName.name}" already exists.`]);
  const sameDate = await db.table('catalog_price_books').whereIn('status', ['scheduled', 'superseded']).where({ effective_date: effectiveDate }).first();
  if (sameDate) {
    throw new ServiceCatalogPricingError([`Price book "${sameDate.name}" already takes effect on ${effectiveDate}. Pick another date.`]);
  }
}

export async function createDraftPriceBook(
  trx: Knex.Transaction,
  tenant: string,
  input: CreateDraftPriceBookInput,
  today: string = todayCalendarDate(),
): Promise<PriceBookRow> {
  const name = input.name.trim();
  await assertPriceBookFree(trx, tenant, name, input.effectiveDate, today);
  const [row] = await tenantDb(trx, tenant)
    .table('catalog_price_books')
    .insert({
      tenant,
      name,
      effective_date: input.effectiveDate,
      status: 'draft',
      description: input.description ?? null,
      source_migration_job_id: input.sourceMigrationJobId ?? null,
      copied_from_price_book_id: input.copiedFromPriceBookId ?? null,
      created_by: input.createdBy ?? null,
      updated_by: input.createdBy ?? null,
    })
    .returning('*');
  return normalize(row);
}

/**
 * Uploading the same file again must land in the same price book: an open book
 * with this name and date is reused (that is what makes the re-upload idempotent),
 * while the same name on another date is refused rather than silently moved.
 */
export async function findOrCreateDraftPriceBook(
  trx: Knex.Transaction,
  tenant: string,
  input: CreateDraftPriceBookInput,
  today: string = todayCalendarDate(),
): Promise<{ priceBook: PriceBookRow; reused: boolean }> {
  const name = input.name.trim();
  const existing = await tenantDb(trx, tenant)
    .table('catalog_price_books')
    .whereNot('status', 'discarded')
    .whereRaw('lower(name) = ?', [name.toLowerCase()])
    .first();
  if (existing) {
    const book = normalize(existing);
    if (book.effective_date === input.effectiveDate) return { priceBook: book, reused: true };
    throw new ServiceCatalogPricingError([
      `A price book named "${book.name}" already exists with the effective date ${book.effective_date}. Use another name, or the same date to add to it.`,
    ]);
  }
  return { priceBook: await createDraftPriceBook(trx, tenant, input, today), reused: false };
}

/** `draft` → `scheduled` once every row has been processed. */
export async function markPriceBookApplied(
  trx: Knex.Transaction,
  tenant: string,
  priceBookId: string,
  appliedBy: string | null,
  today: string = todayCalendarDate(),
): Promise<PriceBookRow> {
  await lockTenantBilling(trx, tenant);
  const db = tenantDb(trx, tenant);
  const book = await getPriceBook(trx, tenant, priceBookId);
  if (!book) throw new ServiceCatalogPricingError(['Price book not found.']);
  if (book.status === 'discarded') throw new ServiceCatalogPricingError(['This price book was discarded.']);
  if (book.status === 'draft') {
    const sameDate = await db.table('catalog_price_books').whereIn('status', ['scheduled', 'superseded']).where({ effective_date: book.effective_date }).first();
    if (sameDate) throw new ServiceCatalogPricingError([`Price book "${sameDate.name}" already takes effect on ${book.effective_date}.`]);
    await db.table('catalog_price_books').where({ price_book_id: priceBookId }).update({
      status: 'scheduled', applied_by: appliedBy, applied_at: trx.fn.now(), updated_by: appliedBy, updated_at: trx.fn.now(),
    });
  }
  await refreshSupersededPriceBooks(trx, tenant, today);
  return (await getPriceBook(trx, tenant, priceBookId))!;
}

/**
 * Publish staged AMP rows inside the same transaction as the book transition.
 * Row outcomes may commit in resumable batches, but neither `service_prices`
 * nor its legacy `default_rate` mirror changes until this operation commits.
 */
export async function publishStagedPriceBookRates(
  trx: Knex.Transaction,
  tenant: string,
  migrationJobId: string,
  priceBookId: string,
  today: string = todayCalendarDate(),
): Promise<number> {
  const db = tenantDb(trx, tenant);
  // Serialize publication against every operation that can change the set of
  // billing-visible rates for this tenant, including draft discard.
  await lockTenantBilling(trx, tenant);
  const staged = await db.table('catalog_price_book_staged_prices')
    .where({ migration_job_id: migrationJobId, price_book_id: priceBookId })
    .orderBy('service_id').orderBy('currency_code')
    .select('*');
  if (staged.length === 0) return 0;

  // Only a genuinely new catalog item takes the import currency as its primary
  // currency. A matched item's mirror follows the primary currency already
  // effective in the catalog, even when this job changes a different currency.
  const createdItems = await db.table('migration_record_outcomes as outcome')
    .join('migration_staged_records as staged', 'staged.migration_staged_record_id', 'outcome.migration_staged_record_id')
    .where('outcome.migration_job_id', migrationJobId)
    .where('outcome.tenant', tenant)
    .where('staged.tenant', tenant)
    .where('outcome.action', 'created')
    .whereIn('staged.entity_type', ['products', 'services'])
    .distinct('outcome.target_entity_id');
  const createdItemIds = new Set(createdItems.map((row: any) => String(row.target_entity_id)));
  const stagedServiceIds = [...new Set((staged as Array<{ service_id: string }>).map((row) => String(row.service_id)))];
  const priceBookCreatedItemIds = await priceBookCreatedCatalogItemIds(trx, tenant, stagedServiceIds);
  const effectiveTenantCurrency = await getEffectiveTenantDefaultCurrency(trx, tenant);

  const book = await getPriceBook(trx, tenant, priceBookId);
  if (!book) throw new ServiceCatalogPricingError(['Price book not found while publishing staged rates.']);
  if (book.effective_date < today) {
    throw new ServiceCatalogPricingError([
      `Price book ${book.price_book_id} is dated ${book.effective_date}, before today (${today}); no catalog prices were published.`,
    ]);
  }
  const byService = new Map<string, any[]>();
  for (const row of staged as any[]) {
    const list = byService.get(String(row.service_id)) ?? [];
    list.push(row);
    byService.set(String(row.service_id), list);
  }

  for (const [serviceId, rows] of byService) {
    const effectiveDate = dateOf(rows[0].effective_date);
    const service = await db.table('service_catalog').where({ service_id: serviceId }).first('default_rate');
    const existing = await onlyPublishedPriceBookRows(
      db.table('service_prices').where({ service_id: serviceId }),
      'service_prices',
    ).select('*');
    const latestBeforeLegacyPrice = latestEffectivePriceRowsIncludingRetiredByCurrency(existing as any[], effectiveDate);
    const establishedPrimary = primaryCurrencyFromEffectiveRows(latestBeforeLegacyPrice.values(), serviceId);
    const priceBookCreatedItem = priceBookCreatedItemIds.has(serviceId);
    // An item introduced by a price-book import carries a provisional
    // `default_rate` mirror, not a genuine legacy rate. When that item is
    // matched by a replacement import after its own future rows were
    // withdrawn, only its effective price history may decide the primary
    // currency; otherwise the import currency becomes primary. Genuine legacy
    // rates (an established effective primary) are preserved either way.
    const legacyPrimaryCurrency = createdItemIds.has(serviceId)
      ? null
      : establishedPrimary ?? (priceBookCreatedItem ? null : effectiveTenantCurrency);
    // A legacy default_rate is already a real catalog price in the tenant's
    // primary currency. Preserve it as the opening history row before adding
    // the first explicit price for that currency. This keeps previously
    // started service periods resolvable after a later-dated price is added.
    if (
      legacyPrimaryCurrency && !priceBookCreatedItemIds.has(serviceId) && service?.default_rate !== null && service?.default_rate !== undefined &&
      rows.some((row: any) => row.currency_code === legacyPrimaryCurrency) &&
      !(await db.table('service_prices').where({ service_id: serviceId, currency_code: legacyPrimaryCurrency }).first('price_id'))
    ) {
      const [legacyRow] = await db.table('service_prices').insert({
        price_id: randomUUID(), tenant, service_id: serviceId, currency_code: legacyPrimaryCurrency,
        rate: service.default_rate, effective_date: EPOCH_EFFECTIVE_DATE, display_order: 0,
        price_book_id: null, created_by: rows[0].created_by,
      }).returning('*');
      existing.push(legacyRow);
    }
    const existingByCurrencyDate = new Map(existing.map((row: any) => [`${row.currency_code}|${dateOf(row.effective_date)}`, row]));
    const orderByCurrency = new Map<string, number>();
    const latestExistingByCurrency = latestEffectivePriceRowsByCurrency(existing as any[], effectiveDate);
    for (const [key, row] of latestExistingByCurrency) {
      const currency = key.slice(key.indexOf('|') + 1);
      orderByCurrency.set(currency, Number(row.display_order ?? 0));
    }
    let nextOrder = Math.max(-1, ...[...orderByCurrency.values()]) + 1;
    const inserts: any[] = [];
    for (const row of rows) {
      const key = `${row.currency_code}|${effectiveDate}`;
      const atDate = existingByCurrencyDate.get(key) as any;
      if (atDate) {
        if (atDate.price_book_id !== priceBookId) {
          throw new ServiceCatalogPricingError([`A different source already prices ${row.currency_code} on ${effectiveDate}.`]);
        }
        if (effectiveDate <= today && Number(atDate.rate) !== Number(row.rate)) {
          throw new ServiceCatalogPricingError([
            `The ${row.currency_code} price for ${effectiveDate} is already effective. Use a new price book with a later date.`,
          ]);
        }
        await db.table('service_prices').where({ price_id: atDate.price_id }).update({ rate: row.rate, updated_at: trx.fn.now() });
        continue;
      }
      let displayOrder = orderByCurrency.get(String(row.currency_code));
      if (displayOrder === undefined) {
        // Keep zero reserved for the tenant's legacy primary currency even
        // when a secondary-currency book is the first import for this item.
        if (legacyPrimaryCurrency && row.currency_code !== legacyPrimaryCurrency) {
          displayOrder = Math.max(1, nextOrder);
          nextOrder = displayOrder + 1;
        } else {
          displayOrder = nextOrder++;
        }
        orderByCurrency.set(String(row.currency_code), displayOrder);
      }
      inserts.push({
        price_id: row.price_id,
        tenant,
        service_id: serviceId,
        currency_code: row.currency_code,
        rate: row.rate,
        effective_date: effectiveDate,
        display_order: displayOrder,
        price_book_id: priceBookId,
        created_by: row.created_by,
      });
    }

    const importPrimary = rows.find((row: any) => row.primary_currency_code)?.primary_currency_code as string | undefined;
    // Legacy catalog rows may have a default_rate without a service_prices row.
    // That mirror represents the tenant's default currency; a secondary import
    // must not claim it as the primary currency.
    const createdItemPrimary = importPrimary && rows.some((row: any) => row.currency_code === importPrimary)
      ? importPrimary
      : inserts.find((row: any) => Number(row.display_order) === 0)?.currency_code
        ?? primaryCurrencyFromEffectiveRows(latestExistingByCurrency.values(), serviceId)
        ?? undefined;
    const primaryCurrency = createdItemIds.has(serviceId)
      ? createdItemPrimary
      : primaryCurrencyFromEffectiveRows(latestExistingByCurrency.values(), serviceId)
        ?? (priceBookCreatedItem ? createdItemPrimary : effectiveTenantCurrency);
    const hasEarlierPrimaryPrice = existing.some((row: any) =>
      row.currency_code === primaryCurrency && dateOf(row.effective_date) < effectiveDate,
    );
    const primaryInsert = primaryCurrency ? inserts.find((row) => row.currency_code === primaryCurrency) : undefined;
    if (primaryInsert && !hasEarlierPrimaryPrice && Number(primaryInsert.display_order) !== 0) {
      const earlierSameDate = existing.filter((row: any) => dateOf(row.effective_date) === effectiveDate && Number(row.display_order ?? 0) < Number(primaryInsert.display_order));
      if (earlierSameDate.length > 0) {
        await db.table('service_prices').whereIn('price_id', earlierSameDate.map((row: any) => row.price_id)).update({ display_order: trx.raw('display_order + 1'), updated_at: trx.fn.now() });
      }
      for (const row of inserts) if (row !== primaryInsert && Number(row.display_order) < Number(primaryInsert.display_order)) row.display_order += 1;
      primaryInsert.display_order = 0;
    }
    if (inserts.length > 0) await db.table('service_prices').insert(inserts);

    if (effectiveDate === today && primaryCurrency) {
      const primary = await onlyPublishedPriceBookRows(
        db.table('service_prices').where({ service_id: serviceId, currency_code: primaryCurrency }),
        'service_prices',
      ).where('effective_date', '<=', today).orderBy('effective_date', 'desc').orderBy('display_order').first();
      if (primary) await db.table('service_catalog').where({ service_id: serviceId }).update({ default_rate: primary.rate });
    }
  }

  await db.table('catalog_price_book_staged_prices').where({ migration_job_id: migrationJobId, price_book_id: priceBookId }).del();
  await advanceCatalogRateRevision(trx, tenant);
  return staged.length;
}

/** Drafts only. A draft has no `service_prices` rows, so nothing else changes. */
export async function discardDraftPriceBook(
  trx: Knex.Transaction,
  tenant: string,
  priceBookId: string,
  actor: string | null,
): Promise<{ removedPrices: number }> {
  await lockTenantBilling(trx, tenant);
  const book = await getPriceBook(trx, tenant, priceBookId);
  if (!book) throw new ServiceCatalogPricingError(['Price book not found.']);
  if (book.status !== 'draft') {
    throw new ServiceCatalogPricingError(['Only a draft price book can be discarded. Withdraw a scheduled one instead.']);
  }
  const db = tenantDb(trx, tenant);
  await db.table('service_catalog').where({ tenant, available_from_price_book_id: priceBookId })
    .update({ is_active: false, available_from_price_book_id: null, available_from: null, available_requested_active: null });
  // A failed or interrupted import can have staged effective rows attached to
  // a still-draft book. They were never billing-visible and must not reserve
  // unique (service, currency, date) keys after the operator discards it.
  await db.table('catalog_price_book_staged_prices').where({ price_book_id: priceBookId }).del();
  const removedPrices = await db.table('service_prices').where({ price_book_id: priceBookId }).del();
  if (removedPrices > 0) await advanceCatalogRateRevision(trx, tenant);
  // Completed imports own their created catalog identities, including items
  // intentionally left inactive. Only incomplete jobs leave provisional rows
  // that should be cleaned up with the discarded draft.
  const jobIds = (await db.table('migration_jobs').where({ price_book_id: priceBookId }).whereNot('state', 'completed').select('migration_job_id'))
    .map((row: any) => String(row.migration_job_id));
  if (jobIds.length > 0) {
    const createdItems = await db.table('migration_record_outcomes as outcome')
      .join('migration_staged_records as staged', 'staged.migration_staged_record_id', 'outcome.migration_staged_record_id')
      .whereIn('outcome.migration_job_id', jobIds)
      .where('outcome.tenant', tenant)
      .where('staged.tenant', tenant)
      .where('outcome.action', 'created')
      .whereIn('staged.entity_type', ['products', 'services'])
      .distinct('outcome.target_entity_id');
    const ids = [...new Set(createdItems.map((row: any) => String(row.target_entity_id)).filter(Boolean))];
    if (ids.length > 0) {
      // New price-book items are intentionally inactive until publication.
      // Remove those orphaned provisional rows on discard, while retaining
      // anything that acquired a live contract reference in the meantime.
      await db.table('service_catalog as sc').whereIn('sc.service_id', ids).where('sc.is_active', false)
        .whereNotExists(function referenced() {
          this.select(1).from('contract_line_services as cls')
            .whereRaw('cls.tenant = sc.tenant').whereRaw('cls.service_id = sc.service_id');
        }).del();
    }
  }
  await db.table('catalog_price_books').where({ price_book_id: priceBookId })
    .update({ status: 'discarded', updated_by: actor, updated_at: trx.fn.now() });
  return { removedPrices };
}

/**
 * Withdraws a scheduled price book before its date: deletes its (future) rows and
 * marks it discarded. Once the date has arrived the rows are history; use "make
 * active again" on the previous price book instead.
 */
export async function withdrawScheduledPriceBook(
  trx: Knex.Transaction,
  tenant: string,
  priceBookId: string,
  actor: string | null,
  today: string = todayCalendarDate(),
): Promise<{ removedPrices: number }> {
  await lockTenantBilling(trx, tenant);
  const book = await getPriceBook(trx, tenant, priceBookId);
  if (!book) throw new ServiceCatalogPricingError(['Price book not found.']);
  if (book.status !== 'scheduled' && book.status !== 'superseded') {
    throw new ServiceCatalogPricingError(['Only a scheduled price book can be withdrawn.']);
  }
  if (book.effective_date <= today) {
    throw new ServiceCatalogPricingError([
      `Price book "${book.name}" took effect on ${book.effective_date}; its prices are history. Use "Make active again" on the previous price book instead.`,
    ]);
  }
  const db = tenantDb(trx, tenant);
  await db.table('service_catalog').where({ tenant, available_from_price_book_id: priceBookId })
    .update({ is_active: false, available_from_price_book_id: null, available_from: null });
  await db.table('catalog_price_book_staged_prices').where({ price_book_id: priceBookId }).del();
  const removedPrices = Number(
    await db.table('service_prices').where({ price_book_id: priceBookId }).where('effective_date', '>', today).del(),
  );
  await db.table('catalog_price_books').where({ price_book_id: priceBookId })
    .update({ status: 'discarded', updated_by: actor, updated_at: trx.fn.now() });
  await refreshSupersededPriceBooks(trx, tenant, today);
  if (removedPrices > 0) await advanceCatalogRateRevision(trx, tenant);
  return { removedPrices };
}

export interface CatalogAsOfRow {
  serviceId: string;
  itemKind: string;
  name: string;
  sku: string | null;
  currency: string;
  rateMinor: number;
  priceBookId: string | null;
  /** True when this price book's own row supplies the rate; false when carried forward from earlier. */
  fromThisPriceBook: boolean;
  provenance: 'this price book' | 'carried forward' | 'legacy default';
}

/** The catalog as it stands on `asOf`: the latest row per (item, currency) dated on or before it. */
export async function loadCatalogAsOf(
  trx: Knex | Knex.Transaction,
  tenant: string,
  asOf: string,
  priceBookId: string | null,
  serviceIds?: string[],
): Promise<CatalogAsOfRow[]> {
  const db = tenantDb(trx, tenant);
  const legacyCurrency = await getEffectiveTenantDefaultCurrency(trx, tenant);
  // service_catalog.created_at is the authoritative existence date for
  // ordinary catalog items. The durable outcome ledger fills gaps for older
  // AMP records and preserves their original creation time across retries.
  const catalogCreationOutcomes = await db.tenantJoin(
    db.table('migration_record_outcomes as outcome'), 'migration_jobs as job',
    'outcome.migration_job_id', 'job.migration_job_id',
  )
    .modify((query) => { if (serviceIds) query.whereIn('outcome.target_entity_id', serviceIds); })
    .whereIn('outcome.target_entity_type', ['product', 'service'])
    .where('outcome.action', 'created')
    .whereNotNull('outcome.target_entity_id')
    .select('outcome.target_entity_id')
    .select('outcome.created_at');
  const createdDatesByItem = new Map<string, string>();
  for (const row of catalogCreationOutcomes as any[]) {
    const serviceId = String(row.target_entity_id);
    // Creation is a timestamp, so derive its calendar day in UTC, matching
    // billing's convention for effective-date timestamps.
    const createdDate = new Date(row.created_at).toISOString().slice(0, 10);
    const priorDate = createdDatesByItem.get(serviceId);
    if (!priorDate || createdDate < priorDate) createdDatesByItem.set(serviceId, createdDate);
  }
  const catalogItems = await db.table('service_catalog').where({ tenant })
    .modify((query) => { if (serviceIds) query.whereIn('service_id', serviceIds); })
    .select('service_id', 'created_at');
  for (const row of catalogItems as any[]) {
    if (!row.created_at) continue;
    const serviceId = String(row.service_id);
    const createdDate = new Date(row.created_at).toISOString().slice(0, 10);
    const priorDate = createdDatesByItem.get(serviceId);
    if (!priorDate || createdDate < priorDate) createdDatesByItem.set(serviceId, createdDate);
  }
  // An item created after the requested calendar date did not yet exist.
  const createdAfterAsOf = new Set([...createdDatesByItem]
    .filter(([, createdDate]) => createdDate > asOf)
    .map(([serviceId]) => serviceId));

  // A default_rate written by a pricebook import is a provisional mirror. It
  // is never a historical legacy rate; only dated service_prices rows can
  // establish imported-item pricing. Ordinary AMP creations still have a
  // creation date above, but retain the existing treatment for their genuine
  // legacy rates when no pricebook job recorded their creation.
  const priceBookCreationOutcomes = await db.tenantJoin(
    db.table('migration_record_outcomes as outcome'), 'migration_jobs as job',
    'outcome.migration_job_id', 'job.migration_job_id',
  )
    .whereNotNull('job.price_book_id')
    .modify((query) => { if (serviceIds) query.whereIn('outcome.target_entity_id', serviceIds); })
    .whereIn('outcome.target_entity_type', ['product', 'service'])
    .where('outcome.action', 'created')
    .whereNotNull('outcome.target_entity_id')
    .select('outcome.target_entity_id');
  const priceBookCreatedIds = new Set(priceBookCreationOutcomes.map((row: any) => String(row.target_entity_id)));
  const rows = await db
    .tenantJoin(db.table('service_prices as sp'), 'service_catalog as sc', 'sp.service_id', 'sc.service_id')
    .modify((query) => onlyPublishedPriceBookRows(query, 'sp'))
    .modify((query) => { if (serviceIds) query.whereIn('sp.service_id', serviceIds); })
    .where('sp.effective_date', '<=', asOf)
    .select('sp.service_id', 'sp.currency_code', 'sp.rate', 'sp.effective_date', 'sp.price_book_id', 'sp.display_order', 'sp.is_retired', 'sc.service_name', 'sc.sku', 'sc.item_kind')
    // Select the effective row before applying presentation order. `display_order`
    // is only for how currencies are shown; it must never outrank a later rate.
    .orderBy([
      { column: 'sc.service_name' },
      { column: 'sp.currency_code' },
      { column: 'sp.effective_date', order: 'desc' },
      { column: 'sp.display_order' },
    ]);
  // A same-day ordinary edit of a published book row merges into the unique
  // (service, currency, date) row and clears its price_book_id, because the key
  // leaves room for one row. A subsequent same-day retirement marks that same
  // row is_retired = true with price_book_id = null. Load the audit trail
  // before filtering retired rows so this book's snapshot still recovers the
  // original rate it published for download and reactivation.
  const detachedSnapshot = new Map<string, { rate: number; effectiveDate: string | null }>();
  if (priceBookId) {
    if ((trx as { isTransaction?: boolean }).isTransaction) {
      await (trx as Knex.Transaction).raw("SELECT set_config('app.current_tenant', ?, true)", [tenant]);
    }
    const detachAudits = await db.table('audit_logs')
      .where({ operation: 'service_price.price_book_row_detached' })
      .whereRaw("details ->> 'price_book_id' = ?", [priceBookId])
      .orderBy('timestamp', 'asc')
      .select('changed_data', 'details');
    for (const entry of detachAudits as Array<{ changed_data: unknown; details: unknown }>) {
      const details = typeof entry.details === 'string' ? JSON.parse(entry.details) : entry.details as Record<string, any>;
      const changed = typeof entry.changed_data === 'string' ? JSON.parse(entry.changed_data) : entry.changed_data as Record<string, any>;
      const old = Number(changed?.rate?.old);
      if (!details?.service_id || !details?.currency_code || !Number.isFinite(old)) continue;
      const key = `${details.service_id}|${details.currency_code}`;
      // The first detach captures the book's original published rate; multiple
      // same-day ordinary edits must never overwrite it.
      if (!detachedSnapshot.has(key)) {
        const effectiveDate = typeof details.effective_date === 'string' ? details.effective_date.slice(0, 10) : null;
        detachedSnapshot.set(key, { rate: old, effectiveDate });
      }
    }
  }
  const seen = new Set<string>();
  // Billing treats an untagged `default_rate` as the tenant currency only
  // until an effective price row declares a different primary currency. Track
  // foreign-primary services from the latest row for each currency, including
  // retirement markers, just as selectEffectiveServicePrice does for billing.
  const hasForeignPrimaryCurrency = new Set<string>();
  const result: CatalogAsOfRow[] = [];
  for (const row of rows as any[]) {
    if (createdAfterAsOf.has(String(row.service_id))) continue;
    const key = `${row.service_id}|${row.currency_code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (Number(row.display_order ?? 0) === 0 && row.currency_code !== legacyCurrency) {
      hasForeignPrimaryCurrency.add(String(row.service_id));
    }
    const detached = priceBookId && !row.price_book_id ? detachedSnapshot.get(key) : undefined;
    const detachedMatchesRow = Boolean(
      detached && (!detached.effectiveDate || dateOf(row.effective_date) === detached.effectiveDate),
    );
    // A same-day catalog retirement cannot coexist with the published row at
    // the unique item/currency/date key. Keep the row for this book's snapshot
    // whether it stayed book-owned or was detached by a same-day ordinary edit
    // before being retired on that same day.
    if (row.is_retired && (!priceBookId || (row.price_book_id !== priceBookId && !detachedMatchesRow))) continue;
    const fromThisPriceBook = Boolean(priceBookId) && (row.price_book_id === priceBookId || detachedMatchesRow);
    result.push({
      serviceId: String(row.service_id),
      itemKind: row.item_kind,
      name: row.service_name,
      sku: row.sku ?? null,
      currency: row.currency_code,
      rateMinor: detachedMatchesRow ? detached!.rate : Number(row.rate),
      priceBookId: fromThisPriceBook ? priceBookId : (row.price_book_id ?? null),
      fromThisPriceBook,
      provenance: fromThisPriceBook ? 'this price book' : 'carried forward',
    });
  }

  // A legacy default_rate is billing-eligible only in the configured tenant
  // currency. Never infer a currency for it from a contract or imported book.
  if (legacyCurrency) {
    const legacyItems = await db.table('service_catalog')
      .modify((query) => { if (serviceIds) query.whereIn('service_id', serviceIds); })
      .whereNotNull('default_rate')
      .select('service_id', 'service_name', 'sku', 'item_kind', 'default_rate');
    for (const item of legacyItems as Array<Record<string, any>>) {
      const key = `${item.service_id}|${legacyCurrency}`;
      if (createdAfterAsOf.has(String(item.service_id))) continue;
      // Imported item defaults may be EUR mirrors (or provisional zeroes).
      // They do not acquire legacy-currency meaning while an explicit price is
      // still future-dated or publication has not completed.
      if (priceBookCreatedIds.has(String(item.service_id))) continue;
      // A row in another currency (or one effective in the future) does not
      // replace the legacy default. `seen` includes the latest eligible row
      // even when it is a retirement marker, which correctly suppresses it.
      if (seen.has(key)) continue;
      // `default_rate` is an untagged mirror. Once billing can identify an
      // effective primary price in another currency, treating that mirror as
      // the tenant currency would invent a second price. Before that foreign
      // primary row takes effect, the genuine legacy rate remains available.
      if (hasForeignPrimaryCurrency.has(String(item.service_id))) continue;
      seen.add(key);
      result.push({
        serviceId: String(item.service_id), itemKind: item.item_kind, name: item.service_name,
        sku: item.sku ?? null, currency: legacyCurrency, rateMinor: Number(item.default_rate),
        priceBookId: null, fromThisPriceBook: false, provenance: 'legacy default',
      });
    }
  }
  return result;
}
