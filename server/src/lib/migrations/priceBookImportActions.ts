'use server';

import { createHash } from 'node:crypto';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { featureFlags } from '@alga-psa/core/server';
import { minorUnitsToDecimalText } from '@alga-psa/core/formatters';
import { PRICE_BOOK_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/priceBookFlag';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import { getPriceBook, loadCatalogAsOf } from '@alga-psa/billing/lib/catalog/priceBooks';
import { executeMigrationJob, preflightMigrationJob } from './migrationActions';
import { MigrationReportService } from './MigrationReportService';
import { configurationForPriceBookJob } from './priceBookJobIdentity';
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

async function authorize(requirements: Array<[string, string]>): Promise<{ tenant: string; userId: string } | PriceBookImportError> {
  const user = await getCurrentUser();
  if (!user?.tenant) return { error: 'No authenticated user found' };
  if (!(await featureFlags.isEnabled(PRICE_BOOK_FEATURE_FLAG, { userId: user.user_id, tenantId: user.tenant }))) {
    return { error: 'Price books are not enabled for this account.' };
  }
  for (const [resource, action] of requirements) {
    if (!(await hasPermission(user, resource, action))) return { error: `Permission denied: ${resource}:${action} is required.` };
  }
  return { tenant: user.tenant, userId: user.user_id };
}

async function loadAuthoritativePriceBookJob(tenant: string, migrationJobId: string) {
  const { knex } = await createTenantKnex(tenant);
  const job = await tenantDb(knex, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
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
  currentRateMinor: number | null;
  newRateMinor: number | null;
  servicePeriodStart: string;
  servicePeriodEnd: string;
  reason: string | null;
  itemNames: string[];
  rateImpacts?: Array<{ serviceName: string; rateUnit: 'hour' | 'unit'; currentRateMinor: number | null; newRateMinor: number | null; rateSource?: string; userTypeRates?: Array<{ userType: string; rateMinor: number }>; tierRates?: Array<{ minQuantity: number; maxQuantity: number | null; rateMinor: number }> }>;
}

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
  if (['queued', 'applying', 'completed', 'completed_with_errors'].includes(job.state)) return { error: `Configuration cannot change while the job is ${job.state}.` };
  const next: MigrationJobConfiguration = { ...current, ...(patch.services ? { services: patch.services } : {}), ...(patch.products ? { products: patch.products } : {}) };
  await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
    configuration: JSON.stringify(next), state: 'needs_configuration', preflighted_at: null, updated_at: knex.fn.now(),
  });
  return { success: true };
}

const toImpactLine = (row: any, nameOfService: (id: string) => string): PriceBookImpactLine => ({
  key: `${row.contractLineId}`,
  clientName: row.clientName,
  contractName: row.contractName,
  contractLineName: row.contractLineName,
  currency: row.currency,
  currentRateMinor: row.currentRateCents,
  newRateMinor: row.newRateCents,
  servicePeriodStart: row.servicePeriodStart,
  servicePeriodEnd: row.servicePeriodEnd,
  reason: row.reason,
  itemNames: (row.serviceIds as string[]).map(nameOfService),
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

/** Runs the dry run and returns the preview. It writes nothing outside staging. */
export async function previewPriceBookImport(migrationJobId: string): Promise<PriceBookImportPreview | PriceBookImportError> {
  const auth = await authorize([['import_export', 'manage'], ['billing', 'read']]);
  if ('error' in auth) return auth;
  const source = await loadAuthoritativePriceBookJob(auth.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const preflight = await preflightMigrationJob(migrationJobId);
  const { knex } = source;
  const reports = new MigrationReportService(knex, auth.tenant);
  const plan = await reports.getCatalogPricePlan(migrationJobId);
  const job = await tenantDb(knex, auth.tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  const configuration = source.configuration;
  const book = configuration.priceBook ? await getPriceBook(knex, auth.tenant, configuration.priceBook.priceBookId) : null;

  const rows = plan?.rows ?? [];
  // Contract impact: one combined preview for every changed price of existing items.
  const changes = rows
    .filter((row) => (row.outcome === 'update' || row.outcome === 'create') && row.matchedItemId && row.currency && row.newRateMinor !== null && !row.alreadyApplied)
    .map((row) => ({ serviceId: row.matchedItemId!, currency: row.currency!, newRateCents: row.newRateMinor! }));
  const nameById = new Map(rows.filter((row) => row.matchedItemId).map((row) => [row.matchedItemId!, row.itemName ?? '']));
  const nameOf = (id: string) => nameById.get(id) ?? '';
  const impact = plan?.effectiveDate && changes.length > 0
    ? await previewCatalogPriceChanges(knex, auth.tenant, changes, plan.effectiveDate)
    : null;

  const createsItems = rows.some((row) => row.outcome === 'create' && !row.matchedItemId);
  const preview = {
    state: preflight.state,
    issues: preflight.issues,
    priceBookName: book?.name ?? null,
    effectiveDate: plan?.effectiveDate ?? book?.effective_date ?? null,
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
  };
  const fingerprintInput = JSON.stringify({
    jobId: migrationJobId,
    priceBookId: book?.price_book_id ?? null,
    effectiveDate: plan?.effectiveDate ?? book?.effective_date ?? null,
    rows: [...rows].sort((a, b) => a.sourceRow - b.sourceRow || String(a.currency).localeCompare(String(b.currency))),
    impact: {
      willChange: [...preview.impact.willChange].sort((a, b) => a.key.localeCompare(b.key)),
      custom: [...preview.impact.custom].sort((a, b) => a.key.localeCompare(b.key)),
      unreviewed: [...preview.impact.unreviewed].sort((a, b) => a.key.localeCompare(b.key)),
      excluded: [...preview.impact.excluded].sort((a, b) => a.key.localeCompare(b.key)),
      totalMonthlyDeltaByCurrency: preview.impact.totalMonthlyDeltaByCurrency,
    },
  });
  return {
    ...preview,
    previewFingerprint: createHash('sha256').update(fingerprintInput).digest('hex'),
  };
}

/** Applies a previewed job. Blocked rows do not stop it; the job-wide blockers do. */
export async function applyPriceBookImport(migrationJobId: string, reviewedFingerprint?: string): Promise<{ jobId: string } | PriceBookImportError> {
  const first = await authorize([['import_export', 'manage'], ['billing', 'read'], ['service', 'update']]);
  if ('error' in first) return first;
  const source = await loadAuthoritativePriceBookJob(first.tenant, migrationJobId);
  if (!source.ok) return { error: source.error };
  const { knex } = source;
  const reports = new MigrationReportService(knex, first.tenant);
  const plan = await reports.getCatalogPricePlan(migrationJobId);
  if ((plan?.rows ?? []).some((row) => row.outcome === 'create' && !row.matchedItemId)) {
    const create = await authorize([['service', 'create']]);
    if ('error' in create) return create;
  }
  if (!reviewedFingerprint) return { error: 'Run a fresh preview and review its contract impact before applying this price book.' };
  const currentPreview = await previewPriceBookImport(migrationJobId);
  if ('error' in currentPreview) return currentPreview;
  if (currentPreview.previewFingerprint !== reviewedFingerprint) {
    return { error: 'The import or contract impact changed after the preview. Review a fresh preview before applying; no prices were published.' };
  }
  const effectiveDate = currentPreview.effectiveDate;
  const currentCatalog = effectiveDate ? await loadCatalogAsOf(knex, first.tenant, effectiveDate, null) : [];
  const currentRateByKey = new Map(currentCatalog.map((row) => [`${row.serviceId}|${row.currency}`, row.rateMinor]));
  const reviewedCatalogSnapshot = {
    effectiveDate: currentPreview.effectiveDate,
    rows: (plan?.rows ?? []).map((row) => ({
      packageRecordId: row.packageRecordId,
      outcome: row.outcome,
      matchedItemId: row.matchedItemId,
      currency: row.currency,
      currentRateMinor: row.matchedItemId && row.currency
        ? currentRateByKey.get(`${row.matchedItemId}|${row.currency}`) ?? null
        : null,
      newRateMinor: row.newRateMinor,
      alreadyApplied: row.alreadyApplied,
    })),
    changes: (plan?.rows ?? [])
      .filter((row) => (row.outcome === 'update' || row.outcome === 'create') && row.matchedItemId && row.currency && row.newRateMinor !== null && !row.alreadyApplied)
      .map((row) => ({ serviceId: row.matchedItemId!, currency: row.currency!, newRateCents: row.newRateMinor! })),
  };
  const stored = await tenantDb(knex, first.tenant).table('migration_jobs')
    .where({ migration_job_id: migrationJobId, state: 'ready' })
    .update({
      reviewed_preview_fingerprint: reviewedFingerprint,
      reviewed_catalog_snapshot: JSON.stringify(reviewedCatalogSnapshot),
      reviewed_impact_snapshot: JSON.stringify(currentPreview.impact),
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
  const revisionPublished = Boolean(persistedJob.price_book_published_at) || (
    // The nullable commit marker was added after early price-book jobs had
    // already finished. Preserve their report semantics from the durable job
    // and book states; a failed revision of an older scheduled book stays
    // unpublished because its job is terminal-failed, not completed.
    persistedJob.price_book_published_at == null &&
    ['completed', 'completed_with_errors'].includes(String(persistedJob.state)) &&
    ['scheduled', 'superseded'].includes(String(book?.status))
  );
  const publicationMessage = revisionPublished ? null : (
    persistedJob.error || ((rows.length > 0 && rows.every((row) => row.result.startsWith('blocked:')))
      ? 'No prices could be applied. The price book remains a draft and active prices are unchanged.'
      : 'This import revision is unpublished. Existing published prices remain in effect; retry or reopen this job to recover.'
    )
  );
  return { rows, counts, jobState: String(persistedJob.state), bookStatus: book?.status ?? 'missing', publicationMessage, revisionPublished };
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
  const header = ['Row', 'Item', 'Type', 'Currency', 'Result', 'Old price', 'New price', 'Publication status', 'Note'];
  return [
    header.join(','),
    ...report.rows.map((row) => [
      row.sourceRow, row.itemName, row.itemKind, row.currency, row.result,
      money(row.oldRateMinor, row.currency), money(row.newRateMinor, row.currency), report.revisionPublished ? 'published' : 'unpublished', row.message,
    ].map(csvCell).join(',')),
  ].join('\n');
}
