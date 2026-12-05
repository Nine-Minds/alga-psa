import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { MigrationLedger } from '../MigrationLedger';
import { MIGRATION_PHASE_ORDER } from '../types';
import { ApplierContext } from './context';
import { ENTITY_APPLIERS } from './entityAppliers';
import { loadCatalogAsOf, markPriceBookApplied, publishStagedPriceBookRates } from '@alga-psa/billing/lib/catalog/priceBooks';
import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';
import { todayCalendarDate } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import { PRICE_BOOK_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/priceBookFlag';
import { featureFlags } from '@alga-psa/core/server';
import { MigrationReportService } from '../MigrationReportService';
import { configurationForPriceBookJob } from '../priceBookJobIdentity';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';

const APPLY_BATCH_SIZE = 25;

export interface ApplyRunResult {
  cancelled: boolean;
  created: number;
  skipped: number;
  failed: number;
}

/**
 * Applies staged records in dependency order with bounded per-batch
 * transactions. The retry contract: every target mutation commits in the same
 * transaction as its outcome row and identity mapping, so a worker killed
 * mid-apply resumes without double-writing — already-applied records are
 * skipped through the ledger on the next attempt. Cancellation is honored at
 * batch checkpoints; no transaction is ever held across the package.
 */
export class MigrationDomainApplier {
  constructor(
    private readonly knex: Knex,
    private readonly tenant: string
  ) {}

  async applyJob(migrationJobId: string, actorUserId: string): Promise<ApplyRunResult> {
    const db = tenantDb(this.knex, this.tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!job) {
      throw new Error(`Migration job ${migrationJobId} was not found in this tenant`);
    }

    const ledger = new MigrationLedger(this.tenant);
    const attempt = (await ledger.latestAttempt(this.knex, migrationJobId)) + 1;
    const context = new ApplierContext(
      this.tenant,
      migrationJobId,
      attempt,
      actorUserId,
      await configurationForPriceBookJob(this.knex, this.tenant, job),
      ledger
    );

    const totals: ApplyRunResult = { cancelled: false, created: 0, skipped: 0, failed: 0 };

    const stagedTypes = new Set((await db.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId }).distinct('entity_type')).map((row: any) => String(row.entity_type)));
    const priceBookPath = Boolean(job.price_book_id) || stagedTypes.has('services') || stagedTypes.has('catalog_prices');
    // The apply run is asynchronous, so feature and permission decisions are
    // repeated by the worker, including standalone service-import jobs.
    if (priceBookPath) {
      if (!(await featureFlags.isEnabled(PRICE_BOOK_FEATURE_FLAG, { userId: actorUserId, tenantId: this.tenant }))) {
        throw new Error('Price books are not enabled for this account.');
      }
      await withTransaction(this.knex, async (trx) => {
        await context.requirePermission(trx, 'import_export', 'manage');
        await context.requirePermission(trx, 'billing', 'read');
        if (job.price_book_id || stagedTypes.has('catalog_prices')) {
          await context.requirePermission(trx, 'service', 'update');
        }
        const reports = new MigrationReportService(this.knex, this.tenant);
        const [plan, preflight] = await Promise.all([
          job.price_book_id || stagedTypes.has('services')
            ? reports.getCatalogPricePlan(migrationJobId)
            : Promise.resolve(null),
          reports.getPreflightReport(migrationJobId),
        ]);
        const plannedItemCreates = preflight?.plan
          .filter((entity) => entity.entityType === 'products' || entity.entityType === 'services')
          .reduce((total, entity) => total + entity.toCreate, 0);
        const createsItems = (plannedItemCreates === undefined
          ? (stagedTypes.has('services') || stagedTypes.has('products'))
          : plannedItemCreates > 0)
          || (plan?.rows ?? []).some((row) => row.outcome === 'create' && !row.matchedItemId);
        if (createsItems) {
          await context.requirePermission(trx, 'service', 'create');
        }
      });
    }

    for (const entityType of MIGRATION_PHASE_ORDER) {
      const hasRecords = await db
        .table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: entityType })
        .first();
      if (!hasRecords) {
        continue;
      }

      await this.setEntityState(migrationJobId, entityType, 'applying');
      const cancelled = await this.applyEntity(migrationJobId, entityType, context, totals);
      if (cancelled) {
        await this.setEntityState(migrationJobId, entityType, 'cancelled');
        totals.cancelled = true;
        return totals;
      }
      await this.setEntityState(migrationJobId, entityType, 'completed');
    }

    if (await this.finalizePriceBook(migrationJobId, context)) totals.cancelled = true;
    return totals;
  }

  /**
   * When every price row has been processed the price book moves `draft` ->
   * `scheduled`. A row that failed leaves it a draft, so applying again re-runs
   * only the records without an outcome and then completes the book. Rows
   * blocked in preflight never run and do not hold the book back.
   */
  private async finalizePriceBook(migrationJobId: string, context: ApplierContext): Promise<boolean> {
    const priceBook = context.configuration.priceBook;
    if (!priceBook) return false;

    return withTransaction(this.knex, async (trx) => {
      // Item-only and priced imports share the same serialization, cancellation,
      // and reviewed-identity boundary. The no-price path must not finalize from
      // stale batch outcomes observed before a competing catalog writer.
      await lockTenantBilling(trx, this.tenant);
      const tx = tenantDb(trx, this.tenant);
      const latestJob = await tx.table('migration_jobs')
        .where({ migration_job_id: migrationJobId })
        .forUpdate()
        .first('cancel_requested_at', 'reviewed_preview_fingerprint', 'reviewed_catalog_snapshot', 'reviewed_impact_snapshot');
      if (latestJob?.cancel_requested_at) return true;

      const pending = await tx.table('migration_staged_records as s')
        .where({ 's.migration_job_id': migrationJobId, 's.entity_type': 'catalog_prices', 's.validation_state': 'valid' })
        .whereNotExists(function applied() {
          this.select(1)
            .from('migration_record_outcomes as o')
            .whereRaw('o.tenant = s.tenant')
            .whereRaw('o.migration_staged_record_id = s.migration_staged_record_id')
            .whereIn('o.action', ['created', 'skipped']);
        })
        .first();
      if (pending) return false;

      const staged = await tx.table('catalog_price_book_staged_prices')
        .where({ migration_job_id: migrationJobId, price_book_id: priceBook.priceBookId })
        .select('service_id');
      if (staged.length === 0) {
        // A file can contain only blank-price proposals, which are blocked
        // during preview. Verify their reviewed item identities before the
        // empty revision is finalized, while preserving linked item rows.
        const itemOnlyIds = await this.assertReviewedPriceBookOutcome(trx, migrationJobId, latestJob, context.configuration);
        const validPriceRows = await tx.table('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: 'catalog_prices', validation_state: 'valid' })
          .select('payload');
        const itemOnly = validPriceRows.length > 0 && validPriceRows.every((row: any) => {
          const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
          return payload?.rate_minor == null;
        });

        if (itemOnly || itemOnlyIds.size > 0) {
          const createdItems = await tx.table('migration_record_outcomes as outcome')
            .join('migration_staged_records as staged', 'staged.migration_staged_record_id', 'outcome.migration_staged_record_id')
            .where('outcome.migration_job_id', migrationJobId)
            .where('outcome.tenant', this.tenant)
            .where('staged.tenant', this.tenant)
            .where('outcome.action', 'created')
            .whereIn('staged.entity_type', ['products', 'services'])
            .select('outcome.target_entity_id', 'staged.payload');
          for (const row of createdItems as Array<{ target_entity_id: string; payload: unknown }>) {
            if (!itemOnlyIds.has(String(row.target_entity_id))) continue;
            const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload as Record<string, unknown>;
            const active = payload.is_active;
            const requestedActive = active === undefined || active === null ? true : ![false, 0, '0', 'false'].includes(active as any);
            await tx.table('service_catalog').where({ tenant: this.tenant, service_id: row.target_entity_id }).update({
              is_active: requestedActive,
              available_from_price_book_id: null,
              available_from: null,
              available_requested_active: null,
            });
          }
        }

        await tx.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
          error: itemOnly
            ? 'This file created or matched catalog items but contained no prices. No price revision was published; the active price book is unchanged.'
            : 'No catalog prices could be applied from this revision.',
          updated_at: trx.fn.now(),
        });
        return false;
      }

      const itemOnlyIds = await this.assertReviewedPriceBookOutcome(trx, migrationJobId, latestJob, context.configuration);
      // Capture the complete staged item set before publication consumes it.
      const pricedItems = new Set(staged.map((row: any) => String(row.service_id)));
      await markPriceBookApplied(trx, this.tenant, priceBook.priceBookId, context.actorUserId);
      await publishStagedPriceBookRates(trx, this.tenant, migrationJobId, priceBook.priceBookId);
      const created = await tx.table('migration_record_outcomes as outcome')
        .join('migration_staged_records as staged', 'staged.migration_staged_record_id', 'outcome.migration_staged_record_id')
        .where('outcome.migration_job_id', migrationJobId)
        .where('outcome.tenant', this.tenant)
        .where('staged.tenant', this.tenant)
        .where('outcome.action', 'created')
        .whereIn('staged.entity_type', ['products', 'services'])
        .select('outcome.target_entity_id', 'staged.payload');
      const effectiveDate = calendarDateFromSqlDate(priceBook.effectiveDate);
      const future = effectiveDate > todayCalendarDate();
      for (const row of created as Array<{ target_entity_id: string; payload: unknown }>) {
        const serviceId = String(row.target_entity_id);
        if (!pricedItems.has(serviceId) && !itemOnlyIds.has(serviceId)) continue;
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload as Record<string, unknown>;
        const active = payload.is_active;
        const requestedActive = active === undefined || active === null ? true : ![false, 0, '0', 'false'].includes(active as any);
        const deferred = pricedItems.has(serviceId) && future;
        await tx.table('service_catalog').where({ tenant: this.tenant, service_id: serviceId }).update({
          is_active: deferred ? false : requestedActive,
          available_from_price_book_id: deferred ? priceBook.priceBookId : null,
          available_from: deferred ? effectiveDate : null,
          available_requested_active: deferred ? requestedActive : null,
        });
      }

      // A withdrawn future publication leaves its matched item inactive and
      // carries the original requested state. Replacement books can start now
      // or later; apply that state immediately or bind it to the new date.
      const retainedRequests = await tx.table('service_catalog')
        .where({ tenant: this.tenant })
        .whereIn('service_id', [...pricedItems])
        .whereNull('available_from_price_book_id')
        .whereNotNull('available_requested_active')
        .select('service_id', 'available_requested_active');
      for (const item of retainedRequests as Array<{ service_id: string; available_requested_active: boolean | null }>) {
        await tx.table('service_catalog').where({ tenant: this.tenant, service_id: item.service_id }).update(future
          ? {
            is_active: false,
            available_from_price_book_id: priceBook.priceBookId,
            available_from: effectiveDate,
          }
          : {
            is_active: item.available_requested_active === true,
            available_from_price_book_id: null,
            available_from: null,
            available_requested_active: null,
          });
      }

      await tx.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
        price_book_published_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
      return false;
    });
  }

  /** Recheck the operator's catalog and contract outcome under the publication lock. */
  private async assertReviewedPriceBookOutcome(trx: Knex.Transaction, migrationJobId: string, job: any, configuration: unknown): Promise<Set<string>> {
    if (!job?.reviewed_preview_fingerprint || !job.reviewed_catalog_snapshot || !job.reviewed_impact_snapshot) {
      throw new Error('This price book job has no complete reviewed publication snapshot. Re-run preview and Apply.');
    }
    const parse = (value: unknown): any => typeof value === 'string' ? JSON.parse(value) : value;
    const catalog = parse(job.reviewed_catalog_snapshot);
    const reviewedImpact = parse(job.reviewed_impact_snapshot);
    const canonical = (value: any): any => Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
        : value;
    if (JSON.stringify(canonical(catalog.configuration ?? null)) !== JSON.stringify(canonical(configuration ?? null))) {
      throw new Error('Item creation options changed after review. Re-preview before publishing.');
    }
    const effectiveDate = String(catalog.effectiveDate ?? '');
    if (!effectiveDate || !Array.isArray(catalog.changes)) {
      throw new Error('The saved price book review is incomplete. Run a fresh preview before publishing.');
    }

    const serviceIds = new Set<string>((catalog.rows ?? []).map((row: any) => row.matchedItemId).filter(Boolean));
    const current = serviceIds.size ? await loadCatalogAsOf(trx, this.tenant, effectiveDate, null, [...serviceIds]) : [];
    const currentByKey = new Map(current.map((row) => [`${row.serviceId}|${row.currency}`, row.rateMinor]));
    for (const row of catalog.rows ?? []) {
      if (!row.matchedItemId || !row.currency || row.alreadyApplied || row.newRateMinor == null || !['create', 'update', 'unchanged'].includes(row.outcome)) continue;
      const now = currentByKey.get(`${row.matchedItemId}|${row.currency}`) ?? null;
      if (now !== (row.currentRateMinor ?? null)) {
        throw new Error('A catalog rate changed after this price book was reviewed. Re-preview before publishing.');
      }
    }

    const tx = tenantDb(trx, this.tenant);
    const staged = await tx.table('catalog_price_book_staged_prices')
      .where({ migration_job_id: migrationJobId })
      .select('price_id', 'service_id', 'currency_code', 'rate');
    const priceRecords = await tx.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'catalog_prices' })
      .select('migration_staged_record_id', 'package_record_id', 'payload');
    const priceRecordByPackageId = new Map(priceRecords.map((row: any) => [String(row.package_record_id), row]));
    const latestPriceOutcomes = await tx.table('migration_record_outcomes')
      .where({ migration_job_id: migrationJobId })
      .whereIn('migration_staged_record_id', priceRecords.map((row: any) => row.migration_staged_record_id))
      .orderBy('attempt', 'asc')
      .select('migration_staged_record_id', 'action', 'target_entity_id');
    const outcomeByRecord = new Map(latestPriceOutcomes.map((row: any) => [String(row.migration_staged_record_id), row]));
    const stagedByPriceId = new Map(staged.map((row: any) => [String(row.price_id), row]));
    const expectedPriceIds = new Set<string>();
    const itemOnlyIds = new Set<string>();
    for (const reviewed of catalog.rows ?? []) {
      if (reviewed.outcome === 'invalid' && reviewed.newRateMinor == null && reviewed.itemAction === 'create') {
        const record = priceRecordByPackageId.get(String(reviewed.packageRecordId)) as any;
        if (!record) throw new Error('A reviewed import row is missing. Re-preview before publishing.');
        const payload = typeof record.payload === 'string' ? JSON.parse(record.payload) : record.payload;
        const itemRef = payload?.product_package_record_id ?? payload?.service_package_record_id;
        if (!itemRef) continue;
        const entityType = payload?.product_package_record_id ? 'products' : 'services';
        const itemRecord = await tx.table('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: entityType, package_record_id: itemRef })
          .first('migration_staged_record_id', 'validation_state', 'validation_errors');
        const itemValidationErrors = typeof itemRecord?.validation_errors === 'string'
          ? JSON.parse(itemRecord.validation_errors)
          : itemRecord?.validation_errors;
        const rejectedBlankProposal = itemRecord?.validation_state === 'blocked'
          && Array.isArray(itemValidationErrors)
          && itemValidationErrors.some((error: any) => error?.code === 'CATALOG_PRICE_REQUIRED');
        if (rejectedBlankProposal) {
          const priorCreation = await tx.table('migration_record_outcomes')
            .where({ migration_job_id: migrationJobId, migration_staged_record_id: itemRecord.migration_staged_record_id, action: 'created' })
            .first('target_entity_id');
          if (priorCreation) {
            throw new Error('A blank-price catalog row was created after being blocked. Re-preview and repair the import before publishing.');
          }
          continue;
        }
        const itemOutcomes = itemRecord ? await tx.table('migration_record_outcomes')
          .where({ migration_job_id: migrationJobId, migration_staged_record_id: itemRecord.migration_staged_record_id })
          .orderBy('attempt', 'desc').select('action', 'target_entity_id') : [];
        const itemOutcome = itemOutcomes[0];
        const createdHere = itemOutcomes.some((attempt: any) =>
          attempt.action === 'created' && attempt.target_entity_id === itemOutcome?.target_entity_id);
        if (!itemOutcome?.target_entity_id ||
            (reviewed.itemAction === 'create' && !createdHere) ||
            (reviewed.matchedItemId && String(itemOutcome.target_entity_id) !== String(reviewed.matchedItemId))) {
          throw new Error('A proposed new catalog item resolved to a different match after review. Re-preview before publishing.');
        }
        itemOnlyIds.add(String(itemOutcome.target_entity_id));
        continue;
      }
      // An unchanged price still gets a dated row in the new book unless it is already published there.
      if (!['update', 'create', 'unchanged'].includes(String(reviewed.outcome)) || reviewed.alreadyApplied) continue;
      const record = priceRecordByPackageId.get(String(reviewed.packageRecordId)) as any;
      if (!record) throw new Error('A reviewed import row is missing. Re-preview before publishing.');
      const outcome = outcomeByRecord.get(String(record.migration_staged_record_id)) as any;
      const stagedPrice = outcome?.target_entity_id ? stagedByPriceId.get(String(outcome.target_entity_id)) as any : null;
      if (reviewed.newRateMinor != null && (!outcome || !stagedPrice || Number(stagedPrice.rate) !== Number(reviewed.newRateMinor) ||
          (reviewed.matchedItemId && String(stagedPrice.service_id) !== String(reviewed.matchedItemId)) ||
          (reviewed.currency && String(stagedPrice.currency_code) !== String(reviewed.currency)))) {
        throw new Error('An imported item match or rate changed after review. Re-preview before publishing.');
      }

      // A row reviewed as a new item must still point to the item this import
      // created. A competing SKU/name match after queueing must not redirect
      // the staged price to a different catalog item.
      const payload = typeof record.payload === 'string' ? JSON.parse(record.payload) : record.payload;
      const itemRef = payload?.product_package_record_id ?? payload?.service_package_record_id;
      if (itemRef && (reviewed.itemAction === 'create' || reviewed.newRateMinor == null)) {
        const entityType = payload?.product_package_record_id ? 'products' : 'services';
        const itemRecord = await tx.table('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: entityType, package_record_id: itemRef })
          .first('migration_staged_record_id');
        const itemOutcomes = itemRecord ? await tx.table('migration_record_outcomes')
          .where({ migration_job_id: migrationJobId, migration_staged_record_id: itemRecord.migration_staged_record_id })
          .orderBy('attempt', 'desc').select('action', 'target_entity_id') : [];
        const itemOutcome = itemOutcomes[0];
        const createdHere = itemOutcomes.some((attempt: any) =>
          attempt.action === 'created' && attempt.target_entity_id === itemOutcome.target_entity_id);
        if (!itemOutcome?.target_entity_id ||
            (reviewed.itemAction === 'create' && !createdHere) ||
            (reviewed.matchedItemId && String(itemOutcome.target_entity_id) !== String(reviewed.matchedItemId)) ||
            (stagedPrice && String(itemOutcome.target_entity_id) !== String(stagedPrice.service_id))) {
          throw new Error('A proposed new catalog item resolved to a different match after review. Re-preview before publishing.');
        }
      }
      if (reviewed.newRateMinor == null) {
        if (!outcome?.target_entity_id || (reviewed.matchedItemId && String(outcome.target_entity_id) !== String(reviewed.matchedItemId))) {
          throw new Error('An item-only match changed after review. Re-preview before publishing.');
        }
        itemOnlyIds.add(String(outcome.target_entity_id));
        continue;
      }
      expectedPriceIds.add(String(stagedPrice.price_id));
    }
    if (expectedPriceIds.size !== staged.length || staged.some((row: any) => !expectedPriceIds.has(String(row.price_id)))) {
      throw new Error('The staged price rows no longer match the complete reviewed import. Re-preview before publishing.');
    }

    const fresh = await previewCatalogPriceChanges(trx, this.tenant, catalog.changes, effectiveDate);
    if (JSON.stringify(canonical(fresh)) !== JSON.stringify(canonical(reviewedImpact))) {
      throw new Error('Contract pricing changed after this price book was reviewed. Re-preview before publishing.');
    }
    return itemOnlyIds;
  }

  private async applyEntity(
    migrationJobId: string,
    entityType: AmpEntityType,
    context: ApplierContext,
    totals: ApplyRunResult
  ): Promise<boolean> {
    const applier = ENTITY_APPLIERS[entityType];
    let lastPackageRecordId = '';

    for (;;) {
      if (await this.cancelRequested(migrationJobId)) {
        return true;
      }

      const db = tenantDb(this.knex, this.tenant);
      const batch = await db
        .table('migration_staged_records')
        .where({
          migration_job_id: migrationJobId,
          entity_type: entityType,
          validation_state: 'valid',
        })
        .where('package_record_id', '>', lastPackageRecordId)
        .orderBy('package_record_id')
        .limit(APPLY_BATCH_SIZE);

      if (batch.length === 0) {
        return false;
      }
      lastPackageRecordId = batch[batch.length - 1].package_record_id;

      const counters = { created: 0, skipped: 0, failed: 0 };

      for (const staged of batch) {
        if (await this.cancelRequested(migrationJobId)) {
          await withTransaction(this.knex, async (trx) => {
            const tx = tenantDb(trx, this.tenant);
            await tx.table('migration_job_entities').where({ migration_job_id: migrationJobId, entity_type: entityType }).update({
              applied_count: this.knex.raw('applied_count + ?', [counters.created]),
              skipped_count: this.knex.raw('skipped_count + ?', [counters.skipped]),
              failed_count: this.knex.raw('failed_count + ?', [counters.failed]),
              updated_at: trx.fn.now(),
            });
          });
          totals.created += counters.created;
          totals.skipped += counters.skipped;
          totals.failed += counters.failed;
          return true;
        }
        await withTransaction(this.knex, async (trx) => {
          const payload =
            typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
          const identityKey = {
            namespace: staged.namespace,
            entityType,
            sourceRecordId: staged.source_record_id,
          };

          const existing = await context.ledger.findMapping(trx, identityKey);
          if (existing) {
            await context.ledger.recordOutcome(trx, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: 'skipped',
              targetEntityType: existing.targetEntityType,
              targetEntityId: existing.targetEntityId,
            });
            counters.skipped += 1;
            return;
          }

          try {
            const customFieldValues = typeof staged.custom_field_values === 'string'
              ? JSON.parse(staged.custom_field_values)
              : staged.custom_field_values ?? {};
            const applied = await applier.apply(trx, context, payload, { customFieldValues });
            await context.ledger.recordCreation(trx, identityKey, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: applied.matchedExisting ? 'skipped' : 'created',
              targetEntityType: applied.targetEntityType,
              targetEntityId: applied.targetEntityId,
              warnings: applied.warnings,
            });
            if (applied.matchedExisting) counters.skipped += 1;
            else counters.created += 1;
          } catch (error) {
            await context.ledger.recordOutcome(trx, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: 'failed',
              errors: [(error as Error).message],
            });
            counters.failed += 1;
          }
        });
      }
      await withTransaction(this.knex, async (trx) => {
        const tx = tenantDb(trx, this.tenant);
        await tx
          .table('migration_job_entities')
          .where({ migration_job_id: migrationJobId, entity_type: entityType })
          .update({
            applied_count: this.knex.raw('applied_count + ?', [counters.created]),
            skipped_count: this.knex.raw('skipped_count + ?', [counters.skipped]),
            failed_count: this.knex.raw('failed_count + ?', [counters.failed]),
            updated_at: trx.fn.now(),
          });
      });

      totals.created += counters.created;
      totals.skipped += counters.skipped;
      totals.failed += counters.failed;
    }
  }

  private async cancelRequested(migrationJobId: string): Promise<boolean> {
    const db = tenantDb(this.knex, this.tenant);
    const job = await db
      .table('migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .select('cancel_requested_at')
      .first();
    return Boolean(job?.cancel_requested_at);
  }

  private async setEntityState(
    migrationJobId: string,
    entityType: AmpEntityType,
    state: string
  ): Promise<void> {
    const db = tenantDb(this.knex, this.tenant);
    await db
      .table('migration_job_entities')
      .where({ migration_job_id: migrationJobId, entity_type: entityType })
      .update({ state, updated_at: this.knex.fn.now() });
  }
}
