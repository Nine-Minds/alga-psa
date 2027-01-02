'use server';

import { revalidatePath } from 'next/cache';
import { createHash } from 'node:crypto';
import { createClientScopeContext, type ClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import type { Knex } from 'knex';
import { advanceCatalogRateRevision, createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { featureFlags } from '@alga-psa/core/server';
import { minorUnitsToDecimalText } from '@alga-psa/core/formatters';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  createDraftPriceBook,
  discardDraftPriceBook,
  getPriceBook,
  listPriceBooks,
  loadCatalogAsOf,
  markPriceBookApplied,
  refreshSupersededPriceBooks,
  withdrawScheduledPriceBook,
  type PriceBookSummary,
} from '../lib/catalog/priceBooks';
import { PRICE_BOOK_FEATURE_FLAG } from '../lib/catalog/priceBookFlag';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '../lib/catalog/marketplaceFlag';
import {
  isServiceCatalogPricingError,
  todayCalendarDate,
  writeServiceCatalogPricing,
} from '../lib/catalog/serviceCatalogPricing';
import {
  previewCatalogPriceChanges,
  type CatalogPriceChangesPreview,
} from '../lib/catalog/previewCatalogPriceChanges';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';

export type PriceBookActionError = ActionMessageError | ActionPermissionError;

async function gate(
  user: IUserWithRoles,
  tenant: string,
  requirements: Array<[string, string]>,
): Promise<PriceBookActionError | null> {
  if (
    !(await featureFlags.isEnabled(PRICE_BOOK_FEATURE_FLAG, { userId: user.user_id, tenantId: tenant })) &&
    !(await featureFlags.isEnabled(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { userId: user.user_id, tenantId: tenant }))
  ) {
    return actionError('Price books are not enabled for this account.', 'msp/billing-settings:priceBooks.errors.notEnabled');
  }
  for (const [resource, action] of requirements) {
    if (!(await hasPermission(user, resource, action))) {
      return permissionError(
        `Permission denied: ${resource}:${action} is required.`,
        'msp/billing-settings:priceBooks.errors.permissionDenied',
      );
    }
  }
  return null;
}

const failure = (error: unknown, fallbackKey: string): PriceBookActionError => {
  if (isServiceCatalogPricingError(error)) return actionError(error.message, fallbackKey);
  console.error('[priceBookActions]', error);
  return actionError('The price book action failed. No changes were made.', fallbackKey);
};

export const listPriceBooksAction = withAuth(async (user, { tenant }): Promise<PriceBookSummary[] | PriceBookActionError> => {
  const denied = await gate(user, tenant, [['billing', 'read']]);
  if (denied) return denied;
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    // Lazy refresh: scheduled books that are no longer the latest become superseded.
    await refreshSupersededPriceBooks(trx, tenant);
    return listPriceBooks(trx, tenant);
  });
});

const csvCell = (value: unknown): string => {
  const raw = value === null || value === undefined ? '' : String(value);
  // Supplier-controlled labels can be interpreted as formulas by spreadsheet
  // software. Keep numeric text (including signed amounts) numeric.
  const text = typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(raw) && /^[\t\r ]*[=+@-]/.test(raw)
    ? `'${raw}`
    : raw;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * The catalog as of the price book's date, as CSV: one row per item and
 * currency, with the carried-forward marker and the *Item ref* column that makes
 * the file a lossless round trip (the ref exists only in this file, never in a table).
 */
export const downloadPriceBookCsvAction = withAuth(async (
  user,
  { tenant },
  priceBookId: string,
): Promise<{ fileName: string; csv: string } | PriceBookActionError> => {
  const denied = await gate(user, tenant, [['billing', 'read']]);
  if (denied) return denied;
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    // The audit trail is row-level-secured on the tenant GUC; the download may
    // need it to recover a book row detached by a same-day ordinary edit.
    await trx.raw("SELECT set_config('app.current_tenant', ?, true)", [tenant]);
    const book = await getPriceBook(trx, tenant, priceBookId);
    if (!book) return actionError('Price book not found.', 'msp/billing-settings:priceBooks.errors.notFound');
    const rows = await loadCatalogAsOf(trx, tenant, book.effective_date, book.price_book_id);
    const byItem = new Map<string, typeof rows>();
  for (const row of rows) byItem.set(row.serviceId, [...(byItem.get(row.serviceId) ?? []), row]);
  const currencies = [...new Set(rows.map((row) => row.currency))].sort();
  const header = ['Item ref', 'Type', 'SKU', 'Name', ...currencies.flatMap((c) => [`Price ${c}`, `Source ${c}`])];
  const lines = [...byItem.values()].map((itemRows) => {
    const first = itemRows[0];
    const byCurrency = new Map(itemRows.map((row) => [row.currency, row]));
    return [
      first.serviceId,
      first.itemKind === 'product' ? 'product' : 'service',
      first.sku,
      first.name,
      ...currencies.flatMap((c) => {
        const row = byCurrency.get(c);
        return row ? [minorUnitsToDecimalText(row.rateMinor, c), row.provenance] : ['', ''];
      }),
    ].map(csvCell).join(',');
  });
  const safeName = book.name.replace(/[^\w.-]+/g, '-');
  return { fileName: `price-book-${safeName}.csv`, csv: [header.map(csvCell).join(','), ...lines].join('\n') };
  });
});

export interface MakeActiveAgainItem {
  serviceName: string;
  itemKind: string;
  currency: string;
  currentRateMinor: number | null;
  restoredRateMinor: number;
}

export interface MakeActiveAgainConflict {
  code: 'PRICE_BOOK_DATE_TAKEN' | 'CATALOG_PRICE_DATE_TAKEN';
  message: string;
}

export interface MakeActiveAgainPreview {
  sourceName: string;
  suggestedName: string;
  itemCount: number;
  items: MakeActiveAgainItem[];
  conflicts: MakeActiveAgainConflict[];
  impact: Pick<CatalogPriceChangesPreview, 'willChange' | 'custom' | 'unreviewed' | 'excluded' | 'totalMonthlyDeltaByCurrency'>;
  previewToken: string;
}

async function reactivationRates(trx: Knex.Transaction, tenant: string, sourceId: string) {
  const source = await getPriceBook(trx, tenant, sourceId);
  if (!source || (source.status !== 'scheduled' && source.status !== 'superseded')) return null;
  const asOf = await loadCatalogAsOf(trx, tenant, source.effective_date, source.price_book_id);
  return { source, asOf };
}

async function filterImpactByClientScope(
  impact: MakeActiveAgainPreview['impact'] | null,
  clientScope: ClientScopeContext,
): Promise<MakeActiveAgainPreview['impact'] | null> {
  if (!impact) return null;
  const permittedByClient = new Map<string, boolean>();
  const permitsClient = async (clientId: string | null): Promise<boolean> => {
    if (!clientId) return true;
    const cached = permittedByClient.get(clientId);
    if (cached !== undefined) return cached;
    const allowed = await clientScope.permits('client', clientId);
    permittedByClient.set(clientId, allowed);
    return allowed;
  };
  const filterRows = async <T extends { clientId: string | null }>(rows: T[]): Promise<T[]> => {
    const allowedRows: T[] = [];
    for (const row of rows) {
      if (await permitsClient(row.clientId)) allowedRows.push(row);
    }
    return allowedRows;
  };
  const [willChange, custom, unreviewed, excluded] = await Promise.all([
    filterRows(impact.willChange),
    filterRows(impact.custom),
    filterRows(impact.unreviewed),
    filterRows(impact.excluded),
  ]);
  // Preserve precomputed normalized monthly deltas when no row was filtered out;
  // omit global delta totals when a caller is narrowed to a client subset.
  const totalMonthlyDeltaByCurrency = willChange.length === impact.willChange.length
    ? impact.totalMonthlyDeltaByCurrency
    : {};
  return { willChange, custom, unreviewed, excluded, totalMonthlyDeltaByCurrency };
}

async function reactivationPreviewSnapshot(
  trx: Knex.Transaction,
  tenant: string,
  sourceId: string,
  effectiveDate: string,
  clientScope: ClientScopeContext,
) {
  const found = await reactivationRates(trx, tenant, sourceId);
  if (!found) return null;
  if (found.asOf.length === 0) return { empty: true as const, found };
  const current = await loadCatalogAsOf(trx, tenant, effectiveDate, null);
  const currentByKey = new Map(current.map((row) => [`${row.serviceId}|${row.currency}`, row.rateMinor]));
  const currentRates = current.map((row) => ({ serviceId: row.serviceId, currency: row.currency, rateMinor: row.rateMinor }))
    .sort((a, b) => `${a.serviceId}|${a.currency}`.localeCompare(`${b.serviceId}|${b.currency}`));
  const rates = found.asOf.map((row) => ({ serviceId: row.serviceId, currency: row.currency, rateMinor: row.rateMinor }))
    .sort((a, b) => `${a.serviceId}|${a.currency}`.localeCompare(`${b.serviceId}|${b.currency}`));
  const affected = rates.filter((row) => currentByKey.get(`${row.serviceId}|${row.currency}`) !== row.rateMinor);
  const rawImpact = affected.length > 0
    ? await previewCatalogPriceChanges(trx, tenant, affected.map((row) => ({
        serviceId: row.serviceId, currency: row.currency, newRateCents: row.rateMinor,
      })), effectiveDate)
    : null;
  const impact = await filterImpactByClientScope(rawImpact, clientScope);
  const impactIdentity = impact ? {
    willChange: [...impact.willChange].sort((a, b) => a.contractLineId.localeCompare(b.contractLineId)),
    custom: [...impact.custom].sort((a, b) => a.contractLineId.localeCompare(b.contractLineId)),
    unreviewed: [...impact.unreviewed].sort((a, b) => a.contractLineId.localeCompare(b.contractLineId)),
    excluded: [...impact.excluded].sort((a, b) => a.contractLineId.localeCompare(b.contractLineId)),
    totalMonthlyDeltaByCurrency: impact.totalMonthlyDeltaByCurrency,
  } : null;

  // The restoration inserts at the chosen date. Surface a date that is already
  // owned before the operator confirms, rather than failing after Apply.
  const db = tenantDb(trx, tenant);
  const restoredServiceIds = [...new Set(rates.map((row) => row.serviceId))];
  const conflicts: MakeActiveAgainConflict[] = [];
  const bookOnDate = await db.table('catalog_price_books')
    .whereIn('status', ['scheduled', 'superseded'])
    .where({ effective_date: effectiveDate })
    .first('name');
  if (bookOnDate) {
    conflicts.push({
      code: 'PRICE_BOOK_DATE_TAKEN',
      message: `Price book "${bookOnDate.name}" already takes effect on ${effectiveDate}. Pick another date.`,
    });
  }
  if (restoredServiceIds.length > 0) {
    const takenRows = await db.table('service_prices')
      .whereIn('service_id', restoredServiceIds)
      .where({ effective_date: effectiveDate })
      .select('service_id', 'currency_code');
    if (takenRows.length > 0) {
      const taken = new Set((takenRows as Array<{ service_id: string; currency_code: string }>)
        .map((row) => `${row.service_id}|${row.currency_code}`));
      const overlapping = rates.filter((row) => taken.has(`${row.serviceId}|${row.currency}`));
      if (overlapping.length > 0) {
        conflicts.push({
          code: 'CATALOG_PRICE_DATE_TAKEN',
          message: `${overlapping.length} restored price(s) already have a catalog row on ${effectiveDate} that this price book cannot replace. Pick another date.`,
        });
      }
    }
  }

  const currentByService = new Map(current.map((row) => [`${row.serviceId}|${row.currency}`, row]));
  const items: MakeActiveAgainItem[] = found.asOf
    .map((row) => ({
      serviceName: row.name,
      itemKind: row.itemKind,
      currency: row.currency,
      currentRateMinor: currentByService.get(`${row.serviceId}|${row.currency}`)?.rateMinor ?? null,
      restoredRateMinor: row.rateMinor,
    }))
    .sort((a, b) => `${a.serviceName}|${a.currency}`.localeCompare(`${b.serviceName}|${b.currency}`));

  const previewToken = createHash('sha256').update(JSON.stringify({
    sourceId, effectiveDate, rates, currentRates, affected, conflicts, items, impact: impactIdentity,
  })).digest('hex');
  return { found, impact, conflicts, items, previewToken };
}

/** What making a price book active again would do to running contracts. Writes nothing. */
export const previewMakePriceBookActiveAgainAction = withAuth(async (
  user,
  { tenant },
  sourcePriceBookId: string,
  effectiveDate: string,
): Promise<MakeActiveAgainPreview | PriceBookActionError> => {
  const denied = await gate(user, tenant, [['billing', 'read'], ['service', 'update']]);
  if (denied) return denied;
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    await lockTenantBilling(trx, tenant);
    const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
    const snapshot = await reactivationPreviewSnapshot(trx, tenant, sourcePriceBookId, effectiveDate, clientScope);
    if (!snapshot) return actionError('Only an applied price book can be made active again.', 'msp/billing-settings:priceBooks.errors.notApplied');
    if ('empty' in snapshot) return actionError('This price book contains no restorable prices.', 'msp/billing-settings:priceBooks.errors.notApplied');
    const { found, impact, conflicts, items, previewToken } = snapshot;
    return {
      sourceName: found.source.name,
      suggestedName: `${found.source.name} (re-activated ${effectiveDate})`,
      itemCount: new Set(found.asOf.map((row) => row.serviceId)).size,
      items,
      conflicts,
      impact: impact ?? { willChange: [], custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: {} },
      previewToken,
    };
  });
});

/**
 * "Make active again": never moves the old price book. It creates a new one with
 * `copied_from_price_book_id` set, whose rows are the source's rates as of its
 * date, effective on a date the operator picks (today or later).
 */
export const makePriceBookActiveAgainAction = withAuth(async (
  user,
  { tenant },
  sourcePriceBookId: string,
  input: { name?: string; effectiveDate: string; previewToken: string },
): Promise<{ priceBookId: string } | PriceBookActionError> => {
  const denied = await gate(user, tenant, [['billing', 'read'], ['service', 'update']]);
  if (denied) return denied;
  const { knex } = await createTenantKnex();
  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // The billing lock must precede all source and baseline reads. This makes
      // the token, displayed proposal, and published rows one consistent read.
      await lockTenantBilling(trx, tenant);
      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      const snapshot = await reactivationPreviewSnapshot(trx, tenant, sourcePriceBookId, input.effectiveDate, clientScope);
      if (!snapshot) throw new Error('NOT_APPLIED');
      if ('empty' in snapshot) throw new Error('EMPTY_RESTORATION');
      const { found, previewToken } = snapshot;
      if (snapshot.conflicts.length > 0) {
        throw new Error(`DATE_CONFLICT:${snapshot.conflicts.map((conflict) => conflict.message).join(' ')}`);
      }
      if (previewToken !== input.previewToken) throw new Error('PREVIEW_STALE');
      const name = input.name?.trim() || `${found.source.name} (re-activated ${input.effectiveDate})`;
      const book = await createDraftPriceBook(trx, tenant, {
        name, effectiveDate: input.effectiveDate, createdBy: user.user_id,
        copiedFromPriceBookId: found.source.price_book_id,
        description: `Copy of ${found.source.name} as of ${found.source.effective_date}`,
      });
      const byItem = new Map<string, Array<{ currency_code: string; rate: number }>>();
      for (const row of found.asOf) {
        byItem.set(row.serviceId, [...(byItem.get(row.serviceId) ?? []), { currency_code: row.currency, rate: row.rateMinor }]);
      }
      for (const [serviceId, prices] of byItem) {
        const written = await writeServiceCatalogPricing(trx, tenant, serviceId, {
          appendAt: { effectiveDate: input.effectiveDate, priceBookId: book.price_book_id, prices },
          actorUserId: user.user_id,
        });
        if (written.servicePatch.default_rate !== undefined) {
          const updated = await tenantDb(trx, tenant).table('service_catalog').where({ service_id: serviceId })
            .whereRaw('default_rate IS DISTINCT FROM ?', [written.servicePatch.default_rate]).update(written.servicePatch);
          if (updated > 0) await advanceCatalogRateRevision(trx, tenant);
        }
      }
      await markPriceBookApplied(trx, tenant, book.price_book_id, user.user_id);
      return { priceBookId: book.price_book_id };
    });
    revalidatePath('/msp/settings/billing');
    return result;
  } catch (error) {
    if (error instanceof Error && error.message === 'NOT_APPLIED') {
      return actionError('Only an applied price book can be made active again.', 'msp/billing-settings:priceBooks.errors.notApplied');
    }
    if (error instanceof Error && error.message === 'EMPTY_RESTORATION') {
      return actionError('This price book contains no restorable prices.', 'msp/billing-settings:priceBooks.errors.notApplied');
    }
    if (error instanceof Error && error.message === 'PREVIEW_STALE') {
      return actionError('Catalog prices changed after the preview. Refresh the preview before creating this price book.', 'msp/billing-settings:priceBooks.reactivate.previewFailed');
    }
    if (error instanceof Error && error.message.startsWith('DATE_CONFLICT:')) {
      return actionError(error.message.slice('DATE_CONFLICT:'.length).trim(), 'msp/billing-settings:priceBooks.reactivate.dateConflict');
    }
    return failure(error, 'msp/billing-settings:priceBooks.errors.makeActiveFailed');
  }
});

/** Withdraws a scheduled price book before its date: deletes its future rows and marks it discarded. */
export const withdrawPriceBookAction = withAuth(async (
  user,
  { tenant },
  priceBookId: string,
): Promise<{ removedPrices: number } | PriceBookActionError> => {
  const denied = await gate(user, tenant, [['service', 'update']]);
  if (denied) return denied;
  const { knex } = await createTenantKnex();
  try {
    const result = await withTransaction(knex, (trx: Knex.Transaction) =>
      withdrawScheduledPriceBook(trx, tenant, priceBookId, user.user_id, todayCalendarDate()));
    revalidatePath('/msp/settings/billing');
    return result;
  } catch (error) {
    return failure(error, 'msp/billing-settings:priceBooks.errors.withdrawFailed');
  }
});

/** Discards a draft and reports any catalog price rows removed with it. */
export const discardPriceBookAction = withAuth(async (
  user,
  { tenant },
  priceBookId: string,
): Promise<{ success: true; removedPrices: number } | PriceBookActionError> => {
  const denied = await gate(user, tenant, [['service', 'update']]);
  if (denied) return denied;
  const { knex } = await createTenantKnex();
  try {
    const { removedPrices } = await withTransaction(knex, (trx: Knex.Transaction) =>
      discardDraftPriceBook(trx, tenant, priceBookId, user.user_id));
    revalidatePath('/msp/settings/billing');
    return { success: true, removedPrices };
  } catch (error) {
    return failure(error, 'msp/billing-settings:priceBooks.errors.discardFailed');
  }
});
