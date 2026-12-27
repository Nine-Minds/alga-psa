'use server';

import { createHash } from 'node:crypto';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { featureFlags } from '@alga-psa/core/server';
import { minorUnitsToDecimalText } from '@alga-psa/core/formatters';
import { PRICE_BOOK_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/priceBookFlag';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/marketplaceFlag';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import { getPriceBook } from '@alga-psa/billing/lib/catalog/priceBooks';
import {
  previewMarketplaceSpreadsheetImport,
  type MarketplaceSpreadsheetPreviewResult,
  type MarketplaceSpreadsheetPreviewRow,
} from '@enterprise/lib/integrations/marketplace/spreadsheetImportService';
import '@enterprise/lib/integrations/marketplace/spreadsheetImportWorkerRegistration';
import type { MarketplaceCostSourceKind } from '@enterprise/lib/integrations/marketplace/catalogMappingContracts';
import { executeMigrationJob, preflightMigrationJob } from './migrationActions';
import { MigrationReportService } from './MigrationReportService';
import { configurationForPriceBookJob } from './priceBookJobIdentity';
import { isOrphanedQueuedJob } from './queuedDispatchGuard';
import type {
  CatalogPriceOutcome,
  CatalogPricePlanRow,
  CatalogPriceReportRow,
  MigrationJobConfiguration,
  PreflightIssue,
} from './types';

/**
 * Server actions behind the Price books import dialog. Each one re-checks the
 * flag and the permissions of docs/plans/2026-11-18-pricebooks-csv-import.md §7:
 *  - preview: import_export:manage + billing:read (the preview reveals contract rates);
 *  - apply: import_export:manage + service:update, plus service:create when the job creates items.
 * The applier checks service:update / service:create again, because the run is asynchronous.
 */

export type PriceBookImportError = { error: string };

async function authorize(requirements: Array<[string, string]>): Promise<{ tenant: string; userId: string; marketplaceSubscriptionsEnabled: boolean } | PriceBookImportError> {
  const user = await getCurrentUser();
  if (!user?.tenant) return { error: 'No authenticated user found' };
  const flagContext = { userId: user.user_id, tenantId: user.tenant };
  const [priceBooksEnabled, marketplaceSubscriptionsEnabled] = await Promise.all([
    featureFlags.isEnabled(PRICE_BOOK_FEATURE_FLAG, flagContext),
    featureFlags.isEnabled(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, flagContext),
  ]);
  if (!priceBooksEnabled && !marketplaceSubscriptionsEnabled) {
    return { error: 'Price books are not enabled for this account.' };
  }
  for (const [resource, action] of requirements) {
    if (!(await hasPermission(user, resource, action))) return { error: `Permission denied: ${resource}:${action} is required.` };
  }
  return { tenant: user.tenant, userId: user.user_id, marketplaceSubscriptionsEnabled };
}

async function loadAuthoritativePriceBookJob(tenant: string, migrationJobId: string) {
  const { knex } = await createTenantKnex(tenant);
  const job = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .select('migration_jobs.*', knex.raw('now() as db_now'))
    .first();
  if (!job) return { ok: false as const, error: 'Migration job not found' };
  if (!job.price_book_id) return { ok: false as const, error: 'This job has no authoritative price book identity.' };
  try {
    const configuration = await configurationForPriceBookJob(knex, tenant, job);
    return { ok: true as const, knex, job, configuration };
  } catch (error) {
    return { ok: false as const, error: (error as Error).message };
  }
}

/** A price row as the browser sees it: names and amounts, never item ids. */
export type PriceBookPreviewRow = Omit<CatalogPricePlanRow, 'matchedItemId'>;

export interface PriceBookImpactLine {
  key: string;
  clientName: string | null;
  contractName: string | null;
  contractLineName: string | null;
  currency: string;
  pricingBasis?: string;
  currentRateMinor: number | null;
  newRateMinor: number | null;
  servicePeriodStart: string;
  servicePeriodEnd: string;
  reason: string | null;
  itemNames: string[];
  skippedInvoicedPeriods?: Array<{ start: string; end: string }>;
  rateImpacts?: Array<{ serviceName: string; rateUnit: 'hour' | 'unit'; currentRateMinor: number | null; newRateMinor: number | null; rateSource?: string; userTypeRates?: Array<{ userType: string; rateMinor: number }>; tierRates?: Array<{ minQuantity: number; maxQuantity: number | null; rateMinor: number }> }>;
}

/** Browser-safe marketplace spreadsheet preview row (names and amounts, never raw entity IDs). */
export type PriceBookMarketplacePreviewRow = Omit<
  MarketplaceSpreadsheetPreviewRow,
  'matchedServiceId' | 'existingOfferId' | 'offerKey'
>;

export type PriceBookMarketplacePreview = Omit<MarketplaceSpreadsheetPreviewResult, 'rows'> & {
  rows: PriceBookMarketplacePreviewRow[];
};

export interface PriceBookImportPreview {
  state: 'ready' | 'blocked';
  issues: PreflightIssue[];
  priceBookName: string | null;
  effectiveDate: string | null;
  counts: Record<CatalogPriceOutcome, number>;
  rows: PriceBookPreviewRow[];
  impact: {
    willChange: PriceBookImpactLine[];
    custom: PriceBookImpactLine[];
    unreviewed: PriceBookImpactLine[];
    excluded: PriceBookImpactLine[];
    totalMonthlyDeltaByCurrency: Record<string, number>;
  };
  /** True when the job will create items (apply then needs service:create). */
  createsItems: boolean;
  blockedRowCount: number;
  /** Binds publication to the exact rows and contract impact shown to the operator. */
  previewFingerprint: string;
  /** Present when `marketplace-subscriptions` is enabled and the sheet contains marketplace columns. */
  marketplacePreview?: PriceBookMarketplacePreview | null;
}

function rowCreatesCatalogItem(row: CatalogPricePlanRow): boolean {
  return row.outcome === 'create' && row.itemAction === 'create' && !row.matchedItemId;
}

export async function updatePriceBookJobConfiguration(
  migrationJobId: string,
  patch: Pick<MigrationJobConfiguration, 'services' | 'products'>,
): Promise<{ success: true } | PriceBookImportError> {
  const auth = await authorize([['import_export', 'manage'], ['billing', 'read']]);
  if ('error' in auth) return auth;
  const source = await loadAuthoritativePriceBookJob(auth.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const { knex, configuration: current } = source;
  const db = tenantDb(knex, auth.tenant);
  const job = source.job;
  if (!['needs_configuration', 'blocked', 'ready'].includes(String(job.state))) return { error: `Configuration cannot change while the job is ${job.state}.` };
  const next: MigrationJobConfiguration = { ...current, ...(patch.services ? { services: patch.services } : {}), ...(patch.products ? { products: patch.products } : {}) };
  const updated = await db.table('migration_jobs').where({ migration_job_id: migrationJobId, state: job.state }).update({
    configuration: JSON.stringify(next), state: 'needs_configuration', preflighted_at: null, reviewed_preview_fingerprint: null,
    reviewed_catalog_snapshot: null, reviewed_impact_snapshot: null, updated_at: knex.fn.now(),
  });
  if (Number(updated) === 0) return { error: 'The import changed while its configuration was being saved. Reopen the job and review it again.' };
  return { success: true };
}

const toImpactLine = (row: any, nameOfService: (id: string) => string): PriceBookImpactLine => ({
  key: `${row.contractLineId}`,
  clientName: row.clientName,
  contractName: row.contractName,
  contractLineName: row.contractLineName,
  currency: row.currency,
  pricingBasis: row.pricingBasis,
  currentRateMinor: row.currentRateCents,
  newRateMinor: row.newRateCents,
  servicePeriodStart: row.servicePeriodStart,
  servicePeriodEnd: row.servicePeriodEnd,
  reason: row.reason,
  itemNames: (row.serviceIds as string[]).map(nameOfService),
  ...(Array.isArray(row.skippedInvoicedPeriods) ? { skippedInvoicedPeriods: row.skippedInvoicedPeriods } : {}),
  ...(Array.isArray(row.rateImpacts) ? { rateImpacts: row.rateImpacts.map((impact: any) => ({
    serviceName: nameOfService(impact.serviceId),
    rateUnit: impact.rateUnit,
    currentRateMinor: impact.currentRateCents,
    newRateMinor: impact.newRateCents,
    ...(impact.rateSource ? { rateSource: impact.rateSource } : {}),
    ...(Array.isArray(impact.userTypeRates) && impact.userTypeRates.length > 0 ? { userTypeRates: impact.userTypeRates.map((rate: any) => ({ userType: rate.userType, rateMinor: rate.rateCents })) } : {}),
    ...(Array.isArray(impact.tierRates) && impact.tierRates.length > 0 ? { tierRates: impact.tierRates.map((tier: any) => ({ minQuantity: tier.minQuantity, maxQuantity: tier.maxQuantity, rateMinor: tier.rateCents })) } : {}),
  })) } : {}),
});

export async function updatePriceBookMarketplaceAuthorityPolicy(
  migrationJobId: string,
  patch: {
    defaultCostAuthorityPolicy?: MarketplaceCostSourceKind | null;
    rowAuthorityPolicies?: Record<string, MarketplaceCostSourceKind>;
  },
): Promise<{ success: true } | PriceBookImportError> {
  const auth = await authorize([['import_export', 'manage'], ['billing', 'read']]);
  if ('error' in auth) return auth;
  if (!auth.marketplaceSubscriptionsEnabled) return { error: 'Marketplace core is not enabled for this account.' };
  const source = await loadAuthoritativePriceBookJob(auth.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const { knex, configuration: current, job } = source;
  if (!current.marketplaceSpreadsheet) {
    return { error: 'This price book import has no marketplace wholesale rows.' };
  }
  if (!['needs_configuration', 'blocked', 'ready'].includes(String(job.state))) {
    return { error: `Source-of-authority policy cannot change while the job is ${job.state}.` };
  }
  const next: MigrationJobConfiguration = {
    ...current,
    marketplaceSpreadsheet: {
      ...current.marketplaceSpreadsheet,
      ...(patch.defaultCostAuthorityPolicy !== undefined
        ? { defaultCostAuthorityPolicy: patch.defaultCostAuthorityPolicy }
        : {}),
      ...(patch.rowAuthorityPolicies !== undefined
        ? {
            rowAuthorityPolicies: {
              ...(current.marketplaceSpreadsheet.rowAuthorityPolicies ?? {}),
              ...patch.rowAuthorityPolicies,
            },
          }
        : {}),
    },
  };
  const db = tenantDb(knex, auth.tenant);
  const updated = await db
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId, state: job.state })
    .update({
      configuration: JSON.stringify(next),
      reviewed_preview_fingerprint: null,
      reviewed_catalog_snapshot: null,
      reviewed_impact_snapshot: null,
      updated_at: knex.fn.now(),
    });
  if (Number(updated) === 0) {
    return { error: 'The import changed while saving the source-of-authority policy. Refresh and try again.' };
  }
  return { success: true };
}

/** Runs the dry run and returns the preview. It writes nothing outside staging. */
export async function previewPriceBookImport(migrationJobId: string): Promise<PriceBookImportPreview | PriceBookImportError> {
  const auth = await authorize([['import_export', 'manage'], ['billing', 'read']]);
  if ('error' in auth) return auth;
  const source = await loadAuthoritativePriceBookJob(auth.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const prepared = await preparePriceBookReview(auth.tenant, migrationJobId, source, auth.marketplaceSubscriptionsEnabled);
  return 'error' in prepared ? { error: prepared.error! } : prepared.preview;
}

async function preparePriceBookReview(
  tenant: string,
  migrationJobId: string,
  source: Extract<Awaited<ReturnType<typeof loadAuthoritativePriceBookJob>>, { ok: true }>,
  marketplaceSubscriptionsEnabled: boolean,
) {
  const preflight = await preflightMigrationJob(migrationJobId);
  const { knex, configuration } = source;
  const reports = new MigrationReportService(knex, tenant);
  const plan = await reports.getCatalogPricePlan(migrationJobId);
  const book = configuration.priceBook ? await getPriceBook(knex, tenant, configuration.priceBook.priceBookId) : null;
  const effectiveDate = plan?.effectiveDate ?? book?.effective_date ?? null;
  if (!effectiveDate) return { error: 'The price book has no effective date. Reconfigure and preview it again.' };

  const rows = plan?.rows ?? [];
  // Contract impact: one combined preview for every changed price of existing items.
  const changes = rows
    .filter((row) => (row.outcome === 'update' || row.outcome === 'create') && row.matchedItemId && row.currency && row.newRateMinor !== null && !row.alreadyApplied)
    .map((row) => ({ serviceId: row.matchedItemId!, currency: row.currency!, newRateCents: row.newRateMinor! }));
  const nameById = new Map(rows.filter((row) => row.matchedItemId).map((row) => [row.matchedItemId!, row.itemName ?? '']));
  const nameOf = (id: string) => nameById.get(id) ?? '';
  const impact = await previewCatalogPriceChanges(knex, tenant, changes, effectiveDate);

  const createsItems = rows.some(rowCreatesCatalogItem);
  let marketplacePreview: PriceBookMarketplacePreview | null = null;
  if (marketplaceSubscriptionsEnabled && configuration.marketplaceSpreadsheet) {
    try {
      const rawMarketplace = await previewMarketplaceSpreadsheetImport(
        knex,
        tenant,
        configuration.marketplaceSpreadsheet
      );
      marketplacePreview = {
        ...rawMarketplace,
        rows: rawMarketplace.rows.map(
          ({ matchedServiceId: _sid, existingOfferId: _oid, offerKey: _ok, ...safeRow }) => safeRow
        ),
      };
    } catch (error) {
      const errorCode =
        error && typeof error === 'object' && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (errorCode === 'edition_unavailable') {
        // CE builds throw edition_unavailable; keep marketplacePreview null so CE stays inert.
        marketplacePreview = null;
      } else {
        return {
          error:
            error instanceof Error && error.message
              ? error.message
              : 'Failed to preview marketplace spreadsheet columns.',
        };
      }
    }
  }

  const preview = {
    state: preflight.state,
    issues: preflight.issues,
    priceBookName: book?.name ?? null,
    effectiveDate,
    counts: plan?.counts ?? { create: 0, update: 0, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 0 },
    rows: rows.map(({ matchedItemId: _matchedItemId, ...row }) => row),
    impact: {
      willChange: (impact?.willChange ?? []).map((row) => toImpactLine(row, nameOf)),
      custom: (impact?.custom ?? []).map((row) => toImpactLine(row, nameOf)),
      unreviewed: (impact?.unreviewed ?? []).map((row) => toImpactLine(row, nameOf)),
      excluded: (impact?.excluded ?? []).map((row) => toImpactLine(row, nameOf)),
      totalMonthlyDeltaByCurrency: impact?.totalMonthlyDeltaByCurrency ?? {},
    },
    createsItems,
    blockedRowCount: rows.filter((row) => row.code !== null).length,
    ...(marketplacePreview ? { marketplacePreview } : {}),
  };
  const fingerprintInput = JSON.stringify({
    jobId: migrationJobId,
    priceBookId: book?.price_book_id ?? null,
    effectiveDate,
    configuration,
    rows: [...rows].sort((a, b) => a.sourceRow - b.sourceRow || String(a.currency).localeCompare(String(b.currency))),
    impact,
    marketplacePreviewToken: marketplacePreview?.previewToken ?? null,
  });
  return {
    rows, changes, configuration, impact, preflightedAt: preflight.preflightedAt,
    preview: { ...preview, previewFingerprint: createHash('sha256').update(fingerprintInput).digest('hex') },
  };
}

/** Applies a previewed job. Blocked rows do not stop it; the job-wide blockers do. */
export async function applyPriceBookImport(migrationJobId: string, reviewedFingerprint?: string): Promise<{ jobId: string } | PriceBookImportError> {
  const first = await authorize([['import_export', 'manage'], ['billing', 'read'], ['service', 'update']]);
  if ('error' in first) return first;
  const source = await loadAuthoritativePriceBookJob(first.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const { knex } = source;
  if (!reviewedFingerprint) {
    const plan = await new MigrationReportService(knex, first.tenant).getCatalogPricePlan(migrationJobId);
    if (plan?.rows.some(rowCreatesCatalogItem)) {
      const create = await authorize([['service', 'create']]);
      if ('error' in create) return create;
    }
    return { error: 'Run a fresh preview and review its contract impact before applying this price book.' };
  }
  const prepared = await preparePriceBookReview(first.tenant, migrationJobId, source, first.marketplaceSubscriptionsEnabled);
  if ('error' in prepared) return { error: prepared.error! };
  const { preview: currentPreview, rows, configuration, changes } = prepared;
  if (currentPreview.marketplacePreview?.hasUnresolvedAuthorityConflicts) {
    return {
      error: 'Select an explicit source-of-authority policy for rows with competing supplier cost sources before applying.',
    };
  }
  if (currentPreview.createsItems) {
    const create = await authorize([['service', 'create']]);
    if ('error' in create) return create;
  }
  if (currentPreview.previewFingerprint !== reviewedFingerprint) {
    return { error: 'The import or contract impact changed after the preview. Review a fresh preview before applying; no prices were published.' };
  }
  const reviewedCatalogSnapshot = {
    effectiveDate: currentPreview.effectiveDate,
    configuration,
    rows: rows.map((row) => ({
      packageRecordId: row.packageRecordId,
      outcome: row.outcome,
      itemAction: row.itemAction,
      matchedItemId: row.matchedItemId,
      currency: row.currency,
      currentRateMinor: row.currentRateMinor,
      newRateMinor: row.newRateMinor,
      alreadyApplied: row.alreadyApplied,
    })),
    changes,
  };
  const stored = await tenantDb(knex, first.tenant).table('migration_jobs')
    .where({ migration_job_id: migrationJobId, state: 'ready', preflighted_at: prepared.preflightedAt })
    .whereRaw('configuration = ?::jsonb', [JSON.stringify(source.job.configuration)])
    .update({
      reviewed_preview_fingerprint: reviewedFingerprint,
      reviewed_catalog_snapshot: JSON.stringify(reviewedCatalogSnapshot),
      reviewed_impact_snapshot: JSON.stringify(prepared.impact),
      updated_at: knex.fn.now(),
    });
  if (Number(stored) === 0) return { error: 'The import state changed before it could be queued. Run a fresh preview and review it again.' };
  return executeMigrationJob(migrationJobId, reviewedFingerprint);
}

export interface PriceBookImportReport {
  rows: CatalogPriceReportRow[];
  counts: Record<string, number>;
  jobState: string;
  bookStatus: string;
  publicationMessage: string | null;
  revisionPublished: boolean;
  /** The runner id, when one was recorded. Null exposes an orphaned queued reservation. */
  runnerJobId: string | null;
  queuedWithoutRunner: boolean;
}

/** Re-dispatches a queued import whose runner id was never recorded (a crash mid-Apply). */
export async function resumePriceBookImport(migrationJobId: string): Promise<{ jobId: string } | PriceBookImportError> {
  const first = await authorize([['import_export', 'manage'], ['billing', 'read'], ['service', 'update']]);
  if ('error' in first) return first;
  const source = await loadAuthoritativePriceBookJob(first.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const { knex, job } = source;
  const nowMs = job.db_now ? new Date(job.db_now).getTime() : Date.now();
  if (!isOrphanedQueuedJob(job, nowMs)) {
    if (String(job.state) === 'queued' && !job.job_id && job.cancel_requested_at) {
      return { error: 'Cancellation was requested for this import; it cannot be resumed while cancellation is pending.' };
    }
    if (String(job.state) === 'queued' && !job.job_id) {
      return { error: 'This import dispatch is still in progress. Wait a moment before retrying.' };
    }
    return { error: 'This import does not need to be resumed; it is already running or finished.' };
  }
  if (!job.reviewed_preview_fingerprint) {
    return { error: 'Resume requires the reviewed preview that was saved before Apply. Run a fresh preview and apply again.' };
  }
  const plan = await new MigrationReportService(knex, first.tenant).getCatalogPricePlan(migrationJobId);
  if (plan?.rows.some(rowCreatesCatalogItem)) {
    const create = await authorize([['service', 'create']]);
    if ('error' in create) return create;
  }
  try {
    return await executeMigrationJob(migrationJobId, String(job.reviewed_preview_fingerprint));
  } catch (error) {
    return { error: (error as Error).message };
  }
}

export async function getPriceBookImportReport(migrationJobId: string): Promise<PriceBookImportReport | PriceBookImportError> {
  const auth = await authorize([['import_export', 'manage'], ['billing', 'read']]);
  if ('error' in auth) return auth;
  const source = await loadAuthoritativePriceBookJob(auth.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const { knex } = source;
  const persistedJob = source.job;
  const book = await getPriceBook(knex, auth.tenant, String(persistedJob.price_book_id));
  const rows = await new MigrationReportService(knex, auth.tenant).getPriceReport(migrationJobId);
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = row.result.startsWith('blocked:') ? 'blocked' : row.result.startsWith('unchanged') ? 'unchanged' : row.result;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const revisionPublished = Boolean(persistedJob.price_book_published_at);
  const publicationMessage = revisionPublished ? null : (
    persistedJob.error || ((rows.length > 0 && rows.every((row) => row.result.startsWith('blocked:')))
      ? 'No catalog prices could be applied from this revision.'
      : 'This import revision is unpublished. Existing published prices remain in effect; retry or reopen this job to recover.'
    )
  );
  const nowMs = persistedJob.db_now ? new Date(persistedJob.db_now).getTime() : Date.now();
  return {
    rows,
    counts,
    jobState: String(persistedJob.state),
    bookStatus: book?.status ?? 'missing',
    publicationMessage,
    revisionPublished,
    runnerJobId: persistedJob.job_id ?? null,
    queuedWithoutRunner: isOrphanedQueuedJob(persistedJob, nowMs),
  };
}

const csvCell = (value: unknown): string => {
  const raw = value === null || value === undefined ? '' : String(value);
  // Keep numeric price strings numeric, while neutralizing spreadsheet formulas
  // in supplier-controlled item names, results and report notes.
  const text = typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(raw) && /^[\t\r ]*[=+@-]/.test(raw)
    ? `'${raw}`
    : raw;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** The price report as CSV, in upload row order, with the original row number. */
export async function getPriceBookImportReportCsv(migrationJobId: string): Promise<string | PriceBookImportError> {
  const report = await getPriceBookImportReport(migrationJobId);
  if ('error' in report) return report;
  const money = (minor: number | null, currency: string | null) =>
    minor === null || !currency ? '' : minorUnitsToDecimalText(minor, currency);
  const header = ['Row', 'Item', 'Type', 'Item action', 'Currency', 'Result', 'Old price', 'New price', 'Publication status', 'Note'];
  return [
    header.join(','),
    ...report.rows.map((row) => [
      row.sourceRow, row.itemName, row.itemKind, row.itemAction ?? '', row.currency, row.result,
      money(row.oldRateMinor, row.currency), money(row.newRateMinor, row.currency), row.published ? 'published' : 'unpublished', row.message,
    ].map(csvCell).join(',')),
  ].join('\n');
}
