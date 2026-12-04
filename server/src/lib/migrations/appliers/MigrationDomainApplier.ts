import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { MigrationLedger } from '../MigrationLedger';
import { MIGRATION_PHASE_ORDER } from '../types';
import { ApplierContext } from './context';
import { ENTITY_APPLIERS } from './entityAppliers';
import { markPriceBookApplied, publishStagedPriceBookRates } from '@alga-psa/billing/lib/catalog/priceBooks';
import { PRICE_BOOK_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/priceBookFlag';
import { featureFlags } from '@alga-psa/core/server';
import { MigrationReportService } from '../MigrationReportService';
import { configurationForPriceBookJob } from '../priceBookJobIdentity';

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

    await this.finalizePriceBook(migrationJobId, context);
    return totals;
  }

  /**
   * When every price row has been processed the price book moves `draft` ->
   * `scheduled`. A row that failed leaves it a draft, so applying again re-runs
   * only the records without an outcome and then completes the book. Rows
   * blocked in preflight never run and do not hold the book back.
   */
  private async finalizePriceBook(migrationJobId: string, context: ApplierContext): Promise<void> {
    const priceBook = context.configuration.priceBook;
    if (!priceBook) return;
    const db = tenantDb(this.knex, this.tenant);
    const eligiblePrices = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'catalog_prices', validation_state: 'valid' })
      .count<{ count: string }>({ count: '*' })
      .first();
    if (Number(eligiblePrices?.count ?? 0) === 0) {
      await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
        error: 'No catalog prices could be applied. The price book remains a draft and the previously active prices are unchanged.',
        updated_at: this.knex.fn.now(),
      });
      return;
    }
    const pending = await db
      .table('migration_staged_records as s')
      .where({ 's.migration_job_id': migrationJobId, 's.entity_type': 'catalog_prices', 's.validation_state': 'valid' })
      .whereNotExists(function applied() {
        this.select(1)
          .from('migration_record_outcomes as o')
          .whereRaw('o.tenant = s.tenant')
          .whereRaw('o.migration_staged_record_id = s.migration_staged_record_id')
          .whereIn('o.action', ['created', 'skipped']);
      })
      .first();
    if (pending) return;
    await withTransaction(this.knex, async (trx) => {
      // The tenant billing lock and book transition serialize same-date
      // publishers. Canonical rows and default_rate mirrors join that same
      // transaction, so another connection observes either the old book or
      // the complete new set.
      await markPriceBookApplied(trx, this.tenant, priceBook.priceBookId, context.actorUserId);
      await publishStagedPriceBookRates(trx, this.tenant, migrationJobId, priceBook.priceBookId);
    });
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
