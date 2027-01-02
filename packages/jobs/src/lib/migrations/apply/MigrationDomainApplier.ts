import { nativeCreditProvenance } from '../workspaceCredit';
import { assetOrigin, assetOriginFields, billingProfileReference, clientBillingContact, restoredReversalReference, tenantBillingDefaultReferences, workspaceBillingPolicy } from '../workspaceBillingSupport';
import { IMMUTABLE_ENTITIES, jsonReferenceDocuments, nativeJsonDocument } from '../workspaceJsonReferences';
import { nativeQuoteSnapshot } from '../quoteSnapshot';
import { workspaceId } from '../workspaceExport';
import { clientInvoiceLayout } from '../layoutChoices';
import { reconcileTransfer, type ComparedRecord } from './reconcileTransfer';
import { isAligned, replaceMarketplacePricing, restoreDefaults, restoreMatchedRoleGrants } from './seededRowMatching';
import { restoreTenantSettings } from '../workspaceSettings';
import { nativeJson } from './workspaceAppliers';
import { notReconciled, requireTenantImporter } from '../tenantImportAdmission';
import { TECHNICIAN_WARNING, UnmappedTechnicianError } from '../technicianUserMapping';
import { defaultProfilesFirst, stagedRecordBatches } from './stagedRecordBatches';
import { orderedStagedBatches } from './orderedStagedBatches';
import { assertMigrationActivityActive, isMigrationConnectionInterruption, MigrationApplyInterruptedError } from './interruption';
import { finalizeAmpContent } from './contentReferences';
import { CORE_DETAIL_MAPPING, WORKSPACE_MAPPING } from './workspaceMapping';
import { randomUUID } from 'node:crypto';
import { linkedEntityType } from './documentTargetTypes';
import { restoreFolderOwner } from './documentFolders';
import { withFileUploadTransaction } from '@alga-psa/storage/fileUploadTransaction';
import { applyQuietCore } from './quietCoreApplier';
import type { Knex } from 'knex';
import { advanceCatalogRateRevision, tenantDb, withTransaction } from '@alga-psa/db';
import { AMP_BILLING_TABLES, AMP_WORKSPACE_TABLES, AMP_ENTITY_REFERENCES, workspaceFields, type AmpCoreDetailEntity, type AmpEntityType, type WorkspaceField } from '@alga-psa/migration-spec';
import { MigrationLedger } from './MigrationLedger';
import { migrationTargetPolicies, tenantImportScope } from '../types';
import { CARRIED_NOT_APPLIED, MIGRATION_PHASE_ORDER } from '../types';
import { ApplierContext } from './context';
import { WORKSPACE_APPLIERS } from './workspaceAppliers';
import { parseConflictResolution, parseImporterWinsFields } from '../reconciliationEnrichment';
import type { MigrationPlannedOutcome, MigrationMatchKey } from '../types';
import type { EntityApplier, StagedApplierMetadata } from './entityAppliers';
import { loadCatalogAsOf, markPriceBookApplied, publishStagedPriceBookRates } from '@alga-psa/billing/lib/catalog/priceBooks';
import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';
import { todayCalendarDate } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import { PRICE_BOOK_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/priceBookFlag';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/marketplaceFlag';
import { featureFlags } from '@alga-psa/core/server';
import { applyEnterpriseMarketplaceSpreadsheetRows } from './enterpriseMarketplaceSpreadsheetBridge';
import { MIGRATION_CREATE_RESOURCES } from '../applyPermissions';
import { MigrationReportService } from '../MigrationReportService';
import { catalogImportPolicy, configurationForPriceBookJob } from '../priceBookJobIdentity';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { assertWorkspaceBillingSupported, supportsFullTransfer } from '../workspaceBillingSupport';

const APPLY_BATCH_SIZE = 25;

/**
 * Only an admitted transfer creates billing targets for deferred edges. The
 * ad-hoc and interaction work-item edges are the same case without a billing
 * target: outside a transfer the applier pins a time record to a ticket, a
 * project task or an unbillable category, so resolving them would leave the
 * discriminator and the work item naming different things.
 */
const TRANSFER_ONLY_DEFERRED: Readonly<Record<string, readonly string[]>> = {
  time_records: ['calendar_entry_package_record_id', 'interaction_package_record_id'],
};

interface CoreReference { entity: 'organizations' | 'locations' | 'tickets' | 'assets'; table: string; key: string; column: string; field: string; target: AmpEntityType; read: (extension: unknown) => string | null }
const CORE_BILLING_REFERENCES: readonly CoreReference[] = [
  { entity: 'organizations', table: 'clients', key: 'client_id', column: 'billing_contact_id', field: 'billing_contact_package_record_id', target: 'contacts', read: clientBillingContact },
  { entity: 'organizations', table: 'clients', key: 'client_id', column: 'invoice_template_id', field: 'invoice_layout_package_record_id', target: 'invoice_layouts', read: extension => clientInvoiceLayout(extension).layout },
  { entity: 'locations', table: 'client_locations', key: 'location_id', column: 'default_billing_profile_id', field: 'billing_profile_package_record_id', target: 'billing_profiles', read: billingProfileReference },
  { entity: 'tickets', table: 'tickets', key: 'ticket_id', column: 'billing_profile_id', field: 'billing_profile_package_record_id', target: 'billing_profiles', read: billingProfileReference },
  { entity: 'assets', table: 'assets', key: 'asset_id', column: 'billing_profile_id', field: 'billing_profile_package_record_id', target: 'billing_profiles', read: billingProfileReference },
  ...(Object.keys(assetOriginFields) as Array<keyof typeof assetOriginFields>).map((column): CoreReference =>
    ({ entity: 'assets', table: 'assets', key: 'asset_id', column, ...assetOriginFields[column], read: extension => assetOrigin(extension, column) })),
];

export function deferredReferencesToApply(entity: AmpEntityType, transfer = false): Array<[string, WorkspaceField]> {
  return Object.entries(workspaceFields(entity)).filter(
    ([column, field]) => field.deferred && (transfer || (
      !(AMP_BILLING_TABLES as readonly string[]).includes(String(field.target)) &&
      !(TRANSFER_ONLY_DEFERRED[entity] ?? []).includes(column)
    ))
  );
}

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
    private readonly tenant: string,
    private readonly signal?: AbortSignal,
    private readonly uploadRegistry: Knex = knex,
  ) {}

  async applyJob(migrationJobId: string, actorUserId: string): Promise<ApplyRunResult> {
    assertMigrationActivityActive(this.signal);
    const db = tenantDb(this.knex, this.tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!job) {
      throw new Error(`Migration job ${migrationJobId} was not found in this tenant`);
    }

    const workspaceOnlyTables = AMP_WORKSPACE_TABLES.filter((entity) => entity !== 'services' && !AMP_BILLING_TABLES.includes(entity));
    const workspace = await db.table('migration_staged_records').where({ migration_job_id: migrationJobId }).whereIn('entity_type', [...workspaceOnlyTables, 'attachment_links']).first();
    const targetPolicies = migrationTargetPolicies(job);
    if (workspace && !targetPolicies) throw new Error('Workspace safety policies cannot be disabled');
    if (targetPolicies?.transfer) {
      const admission = targetPolicies.transfer;
      const tenantImport = tenantImportScope(targetPolicies);
      const target = await db.table('tenants').where({ suspended_reason: tenantImport ? 'amp_tenant_import' : 'amp_workspace_review' }).whereNotNull('suspended_at').first();
      if (!target || !supportsFullTransfer(job.manifest?.format_version) || admission.target !== this.tenant || admission.digest !== job.package_sha256 ||
        job.package_id !== admission.packageId || actorUserId !== job.owner_user_id || job.state !== 'applying') {
        throw new Error('Transfer admission does not match this suspended workspace and package');
      }
      // The run is asynchronous: whoever started it must still be allowed to.
      if (tenantImport) await requireTenantImporter(this.knex, this.tenant, actorUserId);
    } else if (targetPolicies) {
      const staged = await db.table('migration_staged_records')
        .where({ migration_job_id: migrationJobId }).distinct('entity_type');
      // Repeat admission in the worker, including resumptions of older jobs.
      // This precedes ledger writes and every domain mutation.
      assertWorkspaceBillingSupported(Object.fromEntries(staged.map(row => [String(row.entity_type), 1])));
    }
    const ledger = new MigrationLedger(this.tenant);
    const attempt = (await ledger.latestAttempt(this.knex, migrationJobId)) + 1;
    const context = new ApplierContext(
      this.tenant,
      migrationJobId,
      attempt,
      actorUserId,
      await configurationForPriceBookJob(this.knex, this.tenant, job),
      ledger,
      targetPolicies,
      (job.source_system as string | null) ?? null
    );

    const totals: ApplyRunResult = { cancelled: false, created: 0, skipped: 0, failed: 0 };

    const stagedTypes = new Set<string>((await db.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId }).distinct('entity_type')).map((row: any) => String(row.entity_type)));
    const { hasCatalogImports, requiresPriceBookAccess, deferPrices } = catalogImportPolicy(job, stagedTypes);
    // The apply run is asynchronous, so feature and permission decisions are
    // repeated by the worker, including standalone service-import jobs.
    const createResources = Object.entries(MIGRATION_CREATE_RESOURCES)
      .filter(([entity]) => stagedTypes.has(entity));
    const checkCatalog = !targetPolicies && hasCatalogImports;
    if (checkCatalog || createResources.length) {
      if (
        checkCatalog &&
        requiresPriceBookAccess &&
        !(await featureFlags.isEnabled(PRICE_BOOK_FEATURE_FLAG, { userId: actorUserId, tenantId: this.tenant })) &&
        !(await featureFlags.isEnabled(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { userId: actorUserId, tenantId: this.tenant }))
      ) {
        throw new Error('Price books are not enabled for this account.');
      }
      await withTransaction(this.knex, async (trx) => {
        await context.requirePermission(trx, 'import_export', 'manage');
        for (const [, resource] of createResources) await context.requirePermission(trx, resource, 'create');
        if (!checkCatalog) return;
        if (requiresPriceBookAccess) await context.requirePermission(trx, 'billing', 'read');
        if (requiresPriceBookAccess && (job.price_book_id || stagedTypes.has('catalog_prices'))) {
          await context.requirePermission(trx, 'service', 'update');
        }
        const reports = new MigrationReportService(trx, this.tenant);
        const plan = job.price_book_id || stagedTypes.has('services')
          ? await reports.getCatalogPricePlan(migrationJobId)
          : null;
        const preflight = await reports.getPreflightReport(migrationJobId);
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
      const cancelled = await this.applyEntity(migrationJobId, entityType, context, totals, deferPrices && entityType === 'catalog_prices');
      if (cancelled) {
        await this.setEntityState(migrationJobId, entityType, 'cancelled');
        totals.cancelled = true;
        return totals;
      }
      await this.setEntityState(migrationJobId, entityType, 'completed');
    }

    if (await this.finalizePriceBook(migrationJobId, context)) {
      totals.cancelled = true;
      return totals;
    }
    if (!totals.failed && !totals.cancelled) {
      await this.finalizeDeferredReferences(context);
      await this.finalizeFolderOwners(context);
      if (targetPolicies?.transfer) {
        await this.finalizeCoreDetails(context);
        await this.finalizeCoreBillingReferences(context);
        await withTransaction(this.knex, trx => restoreDefaults(trx, context));
        await this.finalizeTenantBillingDefaults(context);
      }
      if (context.admittedBy) {
        await withTransaction(this.knex, trx => restoreMatchedRoleGrants(trx, context));
        await withTransaction(this.knex, trx => replaceMarketplacePricing(trx, context));
      }
      await this.bindAttachmentOwners(migrationJobId, context);
      await finalizeAmpContent(this.knex, context, this.signal);
      if (targetPolicies?.transfer) {
        const compared: ComparedRecord = {};
        await withTransaction(this.knex, trx => reconcileTransfer(trx, context, compared))
          .catch(error => { throw context.admittedBy ? notReconciled(error, compared) : error; });
      }
      await db.table('migration_staged_attachments').where({ migration_job_id: migrationJobId }).delete();
    }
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
        // An item-only file (or an all-blocked file) stages no prices. Verify
        // reviewed item identities before finalizing so stale creations fail
        // cleanly, and activate any newly created item-only records per CSV.
        const itemOnlyIds = await this.assertReviewedPriceBookOutcome(trx, migrationJobId, latestJob, context.configuration);
        const validPriceRows = await tx.table('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: 'catalog_prices', validation_state: 'valid' })
          .select('payload');
        const itemOnly = validPriceRows.length > 0 && validPriceRows.every((row: any) => {
          const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
          return payload?.rate_minor == null;
        });

        if (itemOnlyIds.size > 0) await advanceCatalogRateRevision(trx, this.tenant);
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

        if (
          context.configuration.marketplaceSpreadsheet &&
          context.configuration.marketplaceSpreadsheet.rows.some((r) => r.wholesaleCost !== null) &&
          (await featureFlags.isEnabled(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { userId: context.actorUserId, tenantId: this.tenant }))
        ) {
          await applyEnterpriseMarketplaceSpreadsheetRows(
            trx,
            this.tenant,
            context.actorUserId,
            context.configuration.marketplaceSpreadsheet
          );
          await tx.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
            price_book_published_at: trx.fn.now(),
            updated_at: trx.fn.now(),
          });
          return false;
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
      if (
        context.configuration.marketplaceSpreadsheet &&
        (await featureFlags.isEnabled(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { userId: context.actorUserId, tenantId: this.tenant }))
      ) {
        await applyEnterpriseMarketplaceSpreadsheetRows(
          trx,
          this.tenant,
          context.actorUserId,
          context.configuration.marketplaceSpreadsheet
        );
      }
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

      if (itemOnlyIds.size > 0) await advanceCatalogRateRevision(trx, this.tenant);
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
      // the staged price or item-only outcome to a different catalog item.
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
          attempt.action === 'created' && attempt.target_entity_id === itemOutcome?.target_entity_id);
        if (!itemOutcome?.target_entity_id ||
            (reviewed.itemAction === 'create' && !createdHere) ||
            (reviewed.matchedItemId && String(itemOutcome.target_entity_id) !== String(reviewed.matchedItemId)) ||
            (stagedPrice && String(itemOutcome.target_entity_id) !== String(stagedPrice.service_id)) ||
            (reviewed.newRateMinor == null && (!outcome?.target_entity_id || String(outcome.target_entity_id) !== String(itemOutcome.target_entity_id)))) {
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

  private async finalizeDeferredReferences(context: ApplierContext): Promise<void> {
    for (const entity of AMP_WORKSPACE_TABLES) {
      if (!context.targetPolicies?.transfer && (entity === 'people' || AMP_BILLING_TABLES.includes(entity))) continue;
      const deferred = deferredReferencesToApply(entity, Boolean(context.targetPolicies?.transfer));
      const documents = context.targetPolicies?.transfer && !IMMUTABLE_ENTITIES.has(entity) ? jsonReferenceDocuments(entity) : [];
      if (!deferred.length && !documents.length) continue;
      const records = tenantDb(this.knex, this.tenant).table('migration_staged_records').where({ migration_job_id: context.migrationJobId, entity_type: entity });
      for await (const batch of stagedRecordBatches(records, APPLY_BATCH_SIZE)) {
        assertMigrationActivityActive(this.signal);
        for (const staged of batch) await withTransaction(this.knex, async trx => {
          const payload = typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
          const id = await context.resolveReference(trx, entity, staged.package_record_id);
          if (!id) throw new Error('Deferred-reference owner has not been applied');
          // A row the tenant already had stays as it was, unless it took the packaged values.
          if (!isAligned(entity, payload) && await context.wasThereBefore(trx, WORKSPACE_MAPPING[entity].table, id)) return;
          const update: Record<string, unknown> = {};
          const mapping = WORKSPACE_MAPPING[entity];
          for (const [column, field] of deferred) {
            if (payload[column] == null) continue;
            const target = await context.resolveReference(trx, field.target as AmpEntityType, payload[column]);
            if (!target) throw new Error('Deferred reference has not been applied');
            if (entity === 'invoice_payments' && column === 'reversed_payment_package_record_id') {
              // This edge lives inside the payment's metadata document, not a
              // column of its own. Both payment readers key an already-reversed
              // payment on it: restoring the row without it offers the same
              // money for reversal a second time.
              update.metadata = { reversed_payment_id: target };
              const reference = restoredReversalReference(payload.reference_number, target);
              if (reference !== payload.reference_number) update.reference_number = reference;
              continue;
            }
            update[(mapping.columns as Record<string, string>)[column]] = target;
          }
          for (const column of documents) {
            if (payload[column] == null) continue;
            const native = (mapping.columns as Record<string, string>)[column];
            // Settings of a tenant are not a column of it; `restoreTenantSettings` writes them.
            if (native) update[native] = nativeJson(JSON.stringify(await nativeJsonDocument(trx, context, column, payload[column])), (await context.columns(trx, mapping.table))[native]?.type);
          }
          // All four columns at once: the database takes no part of a snapshot.
          if (entity === 'quote_decisions') Object.assign(update, await nativeQuoteSnapshot(trx, context, payload, workspaceId));
          if (entity === 'financial_transactions' && context.targetPolicies?.transfer) {
            update.metadata = await nativeCreditProvenance(trx, context, payload.extension_json);
          }
          if (Object.keys(update).length) await tenantDb(trx, this.tenant).table(mapping.table).where({ [mapping.key]: id }).update(update);
        });
      }
    }
  }

  /** What a core record says of records written after it, and the named values of a client. */
  private async finalizeCoreDetails(context: ApplierContext): Promise<void> {
    for (const [entity, { table, key, columns }] of Object.entries(CORE_DETAIL_MAPPING) as Array<[AmpCoreDetailEntity, { table: string; key: string; columns: Record<string, string> }]>) {
      const deferred = deferredReferencesToApply(entity, true);
      if (!deferred.length) continue;
      const records = tenantDb(this.knex, this.tenant).table('migration_staged_records').where({ migration_job_id: context.migrationJobId, entity_type: entity });
      for await (const batch of stagedRecordBatches(records, APPLY_BATCH_SIZE)) {
        assertMigrationActivityActive(this.signal);
        for (const staged of batch) {
          const payload = typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
          const named = entity === 'organizations' ? typeof staged.custom_field_values === 'string' ? JSON.parse(staged.custom_field_values) : staged.custom_field_values ?? {} : {};
          const edges = deferred.filter(([column]) => payload[column] != null);
          if (!edges.length && !Object.keys(named).length) continue;
          await withTransaction(this.knex, async trx => {
            const update: Record<string, unknown> = {};
            for (const [column, field] of edges) {
              update[columns[column]] = await context.resolveReference(trx, field.target as AmpEntityType, payload[column]);
              if (!update[columns[column]]) throw new Error('Deferred reference has not been applied');
            }
            if (Object.keys(named).length) {
              update.properties = JSON.stringify({ ...await nativeJsonDocument(trx, context, 'properties', JSON.stringify(named)) as object, phone: payload.phone ?? null });
            }
            const id = await context.resolveReference(trx, entity, staged.package_record_id);
            if (!id) throw new Error('Deferred-reference owner has not been applied');
            await tenantDb(trx, this.tenant).table(table).where({ [key]: id }).update(update);
          });
        }
      }
    }
  }

  private async finalizeFolderOwners(context: ApplierContext): Promise<void> {
    const records = tenantDb(this.knex, this.tenant).table('migration_staged_records')
      .where({ migration_job_id: context.migrationJobId, entity_type: 'document_folders' });
    for await (const batch of stagedRecordBatches(records, APPLY_BATCH_SIZE)) {
      assertMigrationActivityActive(this.signal);
      for (const staged of batch) {
        const payload = typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
        await withTransaction(this.knex, trx => restoreFolderOwner(trx, context, staged.package_record_id, payload));
      }
    }
  }

  /**
   * Billing edges of core records, whose targets are written after them: a
   * client's nominated contact, which invoice delivery reads ahead of the
   * client's billing email, the client's own invoice layout, the profile a
   * location, a ticket or an asset bills through, and what an asset came from.
   */
  private async finalizeCoreBillingReferences(context: ApplierContext): Promise<void> {
    for (const edge of CORE_BILLING_REFERENCES) {
      const { entity } = edge;
      const records = tenantDb(this.knex, this.tenant).table('migration_staged_records')
        .where({ migration_job_id: context.migrationJobId, entity_type: entity })
        .whereRaw("payload->>'extension_json' like ?", [`%"${edge.field}":"%`]);
      for await (const batch of stagedRecordBatches(records, APPLY_BATCH_SIZE)) {
        assertMigrationActivityActive(this.signal);
        for (const staged of batch) {
          const payload = typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
          const reference = edge.read(payload.extension_json);
          if (!reference) continue;
          await withTransaction(this.knex, async trx => {
            const id = await context.resolveReference(trx, entity, staged.package_record_id);
            const target = await context.resolveReference(trx, edge.target, reference);
            if (!id || !target) throw new Error(`Unapplied billing reference on ${entity}`);
            await tenantDb(trx, this.tenant).table(edge.table).where({ [edge.key]: id }).update({ [edge.column]: target });
          });
        }
      }
    }
  }

  /** Tenant settings, and billing defaults, that name a board, a user, a service or a tax rate. */
  private async finalizeTenantBillingDefaults(context: ApplierContext): Promise<void> {
    const staged = await tenantDb(this.knex, this.tenant).table('migration_staged_records')
      .where({ migration_job_id: context.migrationJobId, entity_type: 'workspaces' }).first('payload');
    if (!staged) return;
    const payload = typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
    const policy = workspaceBillingPolicy(payload.extension_json);
    await withTransaction(this.knex, async trx => {
      await restoreTenantSettings(trx, context, payload);
      const own = tenantDb(trx, this.tenant);
      const resolve = async (target: AmpEntityType, reference: string) => {
        const id = await context.resolveReference(trx, target, reference);
        if (!id) throw new Error(`Unapplied tenant billing default: ${target}`);
        return id;
      };
      const update: Record<string, unknown> = {};
      for (const [column, target] of Object.entries(tenantBillingDefaultReferences)) {
        const reference = policy.defaultReferences[column as keyof typeof tenantBillingDefaultReferences];
        if (reference) update[column] = await resolve(target, reference);
      }
      // The defaults a tenant saved for itself are replaced as a whole, or not at all.
      if (context.admittedBy && policy.defaults) await own.table('tenant_settings').update({ default_tax_rate_id: null });
      if (policy.creditServiceTypes) {
        const types: string[] = [];
        for (const reference of policy.creditServiceTypes) types.push(await resolve('service_types', reference));
        update.credit_eligible_service_type_ids = JSON.stringify(types);
      }
      if (Object.keys(update).length) await own.table('default_billing_settings').update(update);
      if (policy.defaultTaxRate) await own.table('tenant_settings').update({ default_tax_rate_id: await resolve('tax_rates', policy.defaultTaxRate) });
    });
  }

  private async bindAttachmentOwners(jobId: string, context: ApplierContext): Promise<void> {
    const records = tenantDb(this.knex, this.tenant).table('migration_staged_records')
      .where({ migration_job_id: jobId, entity_type: 'attachment_links' });
    for await (const batch of stagedRecordBatches(records, APPLY_BATCH_SIZE)) {
      assertMigrationActivityActive(this.signal);
      for (const staged of batch) {
        await withTransaction(this.knex, async trx => {
          const payload = typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
          const key = { namespace: staged.namespace, entityType: 'attachment_links', sourceRecordId: staged.source_record_id };
          if (await context.ledger.findMapping(trx, key)) return;
          const file = await context.resolveReference(trx, 'files', payload.file_package_record_id);
          const owner = await context.resolveReference(trx, payload.attachmentOwner.entityType, payload.attachmentOwner.packageRecordId);
          if (!file || !owner) throw new Error('Attachment owner or file has not been applied');
          const own = tenantDb(trx, this.tenant);
          let documentId = owner;
          const document = payload.attachmentOwner.entityType === 'documents' ? await own.table('documents').where({ document_id: owner }).forUpdate().first() : undefined;
          if (document && (!document.file_id || document.file_id === file)) {
            await own.table('documents').where({ document_id: owner }).update({ file_id: file });
          } else {
            documentId = randomUUID();
            await own.table('documents').insert({ tenant: this.tenant, document_id: documentId, document_name: payload.name, user_id: context.actorUserId, created_by: context.actorUserId, file_id: file, mime_type: payload.media_type });
            if (payload.attachmentOwner.entityType === 'ticket_comments') {
              const comment = await own.table('comments').where({ comment_id: owner }).first('ticket_id');
              if (!comment) throw new Error('Conversation attachment has no applied ticket');
              await own.table('ticket_comment_attachments').insert({ tenant: this.tenant, attachment_id: randomUUID(), ticket_id: comment.ticket_id, comment_id: owner, document_id: documentId, created_by: context.actorUserId, state: 'attached', expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000) });
            }
            const nativeType = linkedEntityType(payload.attachmentOwner.entityType) ?? payload.attachmentOwner.entityType;
            await own.table('document_associations').insert({ tenant: this.tenant, association_id: randomUUID(), document_id: documentId, entity_type: nativeType, entity_id: owner });
          }
          await context.ledger.recordCreation(trx, key, { migrationJobId: jobId, migrationStagedRecordId: staged.migration_staged_record_id,
            attempt: context.attempt, action: 'created', targetEntityType: 'documents', targetEntityId: documentId });
        });
      }
    }
  }

  private async applyEntity(
    migrationJobId: string,
    entityType: AmpEntityType,
    context: ApplierContext,
    totals: ApplyRunResult,
    deferEntityPrices: boolean
  ): Promise<boolean> {
    const workspaceApplier =
      entityType === 'services' && !context.targetPolicies
        ? undefined
        : (WORKSPACE_APPLIERS as Partial<Record<AmpEntityType, EntityApplier>>)[entityType];
    const selfColumns = AMP_ENTITY_REFERENCES[entityType].filter(edge => !edge.deferred && edge.targetTable === entityType).map(edge => edge.column);
    const records = tenantDb(this.knex, this.tenant).table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: entityType, validation_state: 'valid' });
    const checkpoint = async () => {
      assertMigrationActivityActive(this.signal);
      return this.cancelRequested(migrationJobId);
    };
    const batches = selfColumns.length
      ? orderedStagedBatches(records, selfColumns, APPLY_BATCH_SIZE, checkpoint)
      : entityType === 'billing_profiles' ? defaultProfilesFirst(records, APPLY_BATCH_SIZE) : stagedRecordBatches(records, APPLY_BATCH_SIZE);
    for await (const batch of batches) {
      if (await checkpoint()) return true;

      const counters = { created: 0, skipped: 0, failed: 0 };

      for (const staged of batch) {
        assertMigrationActivityActive(this.signal);
        // Price-book publication is atomic, but its staged rates must stop
        // between rows as on the catalog importer. Regular AMP jobs retain
        // their established batch cancellation checkpoints.
        if (context.configuration.priceBook && await checkpoint()) {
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
        let retainedFileId: string | undefined;
        const applyRecord = async (trx: Knex.Transaction) => {
          // Historical audit tables still derive tenant from a transaction-local GUC.
          await trx.raw("SELECT set_config('app.current_tenant', ?, true)", [this.tenant]);
          await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`amp-apply:${this.tenant}:${migrationJobId}`]);
          const payload =
            typeof staged.payload === 'string' ? JSON.parse(staged.payload) : staged.payload;
          const identityKey = {
            namespace: staged.namespace,
            entityType,
            sourceRecordId: staged.source_record_id,
          };

          // Partial imports retain their existing carried outcome.
          if (!context.targetPolicies?.transfer && (AMP_BILLING_TABLES as readonly string[]).includes(entityType)) {
            await context.ledger.recordOutcome(trx, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: 'skipped',
              warnings: [CARRIED_NOT_APPLIED],
            });
            counters.skipped += 1;
            return;
          }

          const plannedOutcome = (staged.planned_outcome as MigrationPlannedOutcome | null | undefined) ?? null;

          // Fail fast if a conflicting record ever reaches apply (e.g., direct applier call
          // bypassing preflight or a stale staging row mutated mid-run).
          if (plannedOutcome === 'conflict') {
            await context.ledger.recordOutcome(trx, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: 'failed',
              errors: [
                `Staged record ${staged.package_record_id} has an unresolved reconciliation conflict and cannot be applied.`,
              ],
            });
            counters.failed += 1;
            return;
          }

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

          // Enforce deferral even if the caller bypassed preflight.
          if (plannedOutcome === 'skipped' || deferEntityPrices) {
            const operatorSkipped = parseConflictResolution(staged.conflict_resolution)?.action === 'skip';
            await context.ledger.recordOutcome(trx, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: 'skipped',
              ...(deferEntityPrices && !operatorSkipped && !staged.planned_match_key
                ? { warnings: ['CATALOG_PRICES_DEFERRED'] } : {}),
              ...(entityType === 'time_entries' && !operatorSkipped && !staged.planned_match_key ? { warnings: [TECHNICIAN_WARNING] } : {}),
              targetEntityType: (staged.planned_target_entity_type as string | null | undefined) ?? null,
              targetEntityId: (staged.planned_target_entity_id as string | null | undefined) ?? null,
            });
            counters.skipped += 1;
            return;
          }

          try {
            const customFieldValues = typeof staged.custom_field_values === 'string'
              ? JSON.parse(staged.custom_field_values)
              : staged.custom_field_values ?? {};
            const stagedMeta: StagedApplierMetadata = {
              migrationStagedRecordId: staged.migration_staged_record_id,
              customFieldValues,
              plannedOutcome,
              plannedMatchKey: (staged.planned_match_key as MigrationMatchKey | null | undefined) ?? null,
              plannedTargetEntityType: (staged.planned_target_entity_type as string | null | undefined) ?? null,
              plannedTargetEntityId: (staged.planned_target_entity_id as string | null | undefined) ?? null,
              importerWinsFields: [...parseImporterWinsFields(staged.importer_wins_fields)],
              conflictResolution: parseConflictResolution(staged.conflict_resolution),
            };
            const quiet = context.targetPolicies?.pauseDispatch && ['organizations', 'locations', 'contacts', 'tickets', 'ticket_comments', 'assets'].includes(entityType);
            // A savepoint rolls back partial domain writes and clears a failed SQL transaction before
            // recording a failure outcome. It also prevents orphan threads on application errors.
            const applied = await trx.transaction(async savepoint => {
              if (quiet) return applyQuietCore(savepoint, context, entityType, payload, customFieldValues);
              const applier = workspaceApplier ?? (await import('./entityAppliers')).ENTITY_APPLIERS[entityType];
              return applier.apply(savepoint, context, payload, stagedMeta);
            });
            await context.ledger.recordCreation(trx, identityKey, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: applied.matchedExisting ? 'skipped' : 'created',
              targetEntityType: applied.targetEntityType,
              targetEntityId: applied.targetEntityId,
              warnings: applied.warnings,
            });
            if (entityType === 'files') retainedFileId = applied.targetEntityId;
            if (applied.matchedExisting) counters.skipped += 1;
            else counters.created += 1;
          } catch (error) {
            if (error instanceof UnmappedTechnicianError) {
              await context.ledger.recordOutcome(trx, {
                migrationJobId, migrationStagedRecordId: staged.migration_staged_record_id,
                attempt: context.attempt, action: 'skipped', warnings: [error.message],
              });
              counters.skipped += 1;
              return;
            }
            if (this.signal && (this.signal.aborted || isMigrationConnectionInterruption(error))) throw new MigrationApplyInterruptedError(undefined, { cause: error });
            await context.ledger.recordOutcome(trx, {
              migrationJobId,
              migrationStagedRecordId: staged.migration_staged_record_id,
              attempt: context.attempt,
              action: 'failed',
              errors: [(error as Error).message],
            });
            counters.failed += 1;
          }
        };
        if (entityType === 'files') {
          await withFileUploadTransaction(this.knex, this.tenant, async trx => {
            await applyRecord(trx);
            return { value: undefined, fileIds: retainedFileId ? [retainedFileId] : [] };
          }, this.uploadRegistry);
        } else await withTransaction(this.knex, applyRecord);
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
    return checkpoint();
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
