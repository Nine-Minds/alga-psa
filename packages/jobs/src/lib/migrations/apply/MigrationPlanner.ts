import { activeMspTechnicians, lookupMappedTechnicianUserId, TECHNICIAN_WARNING } from '../technicianUserMapping';
import { stagedRecordBatches } from './stagedRecordBatches';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { predictHistoryIssues } from './historyPlanning';
import { validateTicketBoardConfiguration } from './ticketBoardConfiguration';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { AMP_BILLING_TABLES, AMP_CORE_DETAIL_FIELDS, type AmpEntityType } from '@alga-psa/migration-spec';
import { getAssetTypeBySlug } from '@alga-psa/assets/lib/assetTypeRegistry';
import { coerceAttributeValue, isBuiltinAssetTypeSlug } from '@alga-psa/assets/lib/assetTypeAttributes';
import { isLicensedUserType } from '@alga-psa/types';
import { planCatalogPrices } from '../catalogPricePlan';
import { isExternalPsaSource } from '../sourceTypes';
import { operatorExclusions } from '../pullReview';
import { catalogImportPolicy } from '../priceBookJobIdentity';
import {
  computeReconciliationPlan,
  type ReconciliationPlanResult,
} from '../reconciliation';
import {
  extractCheckoutUserHolderIdentity,
  lookupMappedCheckoutUserId,
} from '../checkoutUserMapping';
import {
  asNonEmptyString,
  parseConflictResolution,
} from '../reconciliationEnrichment';
import {
  MIGRATION_PHASE_ORDER,
  migrationTargetPolicies,
  tenantImportScope,
  parseConfiguration,
  parsePullOptionsRecord,
  type MigrationJobConfiguration,
  type MigrationPlannedOutcome,
  type MigrationPlannedOutcomeCounts,
  type PreflightCarriedSummary,
  type PreflightEntityPlan,
  type PreflightIssue,
  type PreflightResult,
} from '../types';

const SAMPLE_LIMIT = 20;

/**
 * Outside admitted transfers a billing entity is carried for reference
 * (`MigrationDomainApplier` records it as skipped with `CARRIED_NOT_APPLIED`),
 * so the plan counts its staged rows as carried instead of promising creates
 * the apply step is going to skip.
 */
export function carryBillingEntity(entry: PreflightEntityPlan): PreflightEntityPlan {
  if (!(AMP_BILLING_TABLES as readonly string[]).includes(entry.entityType)) return entry;
  return { ...entry, carriedNotApplied: entry.stagedCount, toCreate: 0 };
}

/** Say on the plan screen that a staged billing record will not become an Alga record. */
export function carriedNotAppliedIssues(plan: readonly PreflightEntityPlan[], workspaceTarget = false): PreflightIssue[] {
  const carried = plan.reduce((total, entry) => total + (entry.carriedNotApplied ?? 0), 0);
  if (carried === 0) return [];
  return [
    {
      severity: workspaceTarget ? 'blocking' : 'warning',
      code: 'BILLING_CARRIED_NOT_APPLIED',
      message: `Billing records carried for reference and not created: ${carried}. This importer does not restore financial state. ${workspaceTarget ? 'A fresh workspace cannot proceed. Keep the source and package and upgrade to a destination with billing restoration and balance reconciliation.' : 'This partial import is not a complete tenant transfer.'}`,
      recordCount: carried,
    },
  ];
}

/**
 * Resolves operator configuration against tenant reference data and produces
 * the dry-run plan for all staged entities. Preflight never creates an Alga
 * entity; it only reads staging, the identity ledger, and tenant reference
 * tables, then records the plan.
 */
export class MigrationPlanner {
  constructor(
    private readonly knex: Knex,
    private readonly tenant: string
  ) {}

  async preflight(
    migrationJobId: string,
    options: { applying?: boolean; reservationUpdatedAt?: unknown } = {}
  ): Promise<PreflightResult> {
    // The catalog report and staging flags belong to the same reservation as
    // the final job state. Losing that reservation rolls them all back.
    return withTransaction(this.knex, (trx) =>
      new MigrationPlanner(trx, this.tenant).runPreflight(migrationJobId, options));
  }

  private async runPreflight(
    migrationJobId: string,
    options: { applying?: boolean; reservationUpdatedAt?: unknown } = {}
  ): Promise<PreflightResult> {
    const db = tenantDb(this.knex, this.tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!job) {
      throw new Error(`Migration job ${migrationJobId} was not found in this tenant`);
    }
    const configuration = parseConfiguration(job.configuration);
    const transfer = migrationTargetPolicies(job)?.transfer;
    const tenantImport = tenantImportScope(migrationTargetPolicies(job));

    const stagedCounts = await this.stagedCountsByEntity(migrationJobId);
    const issues: PreflightIssue[] = [];

    await this.resetRecordBlocks(migrationJobId);
    const reconciliation = await computeReconciliationPlan(
      this.knex,
      this.tenant,
      migrationJobId,
      configuration,
      { createAll: Boolean(tenantImport) }
    );

    if (!transfer && (stagedCounts.tickets ?? 0) > 0) {
      issues.push(...(await this.checkTicketConfiguration(migrationJobId, configuration)));
    }
    if (!transfer && (stagedCounts.assets ?? 0) > 0) {
      issues.push(...(await this.checkAssetConfiguration(migrationJobId, configuration)));
    }
    // Every packaged record of a whole tenant is restored, so an address it leaves empty is filled in instead.
    if (!tenantImport) issues.push(...(await this.checkLocationRequirements(migrationJobId)));
    if ((stagedCounts.checkouts ?? 0) > 0) {
      issues.push(...(await this.checkCheckoutConfiguration(migrationJobId, configuration)));
    }
    if (stagedCounts.time_entries) {
      issues.push(...await this.checkTechnicians(migrationJobId, configuration));
    }
    let serviceMatched = 0;
    // External imports have no reviewed book or effective date. Preserve
    // the prices for separate review without publishing them on apply.
    const { deferPrices } = catalogImportPolicy(job, new Set(Object.keys(stagedCounts)));
    if (deferPrices) {
      const deferred = await db.table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: 'catalog_prices', planned_outcome: 'new' })
        .update({ planned_outcome: 'skipped' });
      if (deferred) issues.push({
        severity: 'warning', code: 'CATALOG_PRICES_DEFERRED', entityType: 'catalog_prices', recordCount: Number(deferred),
        message: 'Download the staged prices and import them through Price books to review their effective date. This job skips price changes.',
      });
    } else if (!migrationTargetPolicies(job) && ((stagedCounts.services ?? 0) > 0 || (stagedCounts.catalog_prices ?? 0) > 0)) {
      const priceChecks = await this.checkCatalogPriceConfiguration(migrationJobId, configuration, stagedCounts);
      issues.push(...priceChecks.issues);
      serviceMatched = priceChecks.servicesMatched;
    }
    const inspection = await db.table('migration_reports')
      .where({ migration_job_id: migrationJobId, report_type: 'inspection' }).first('summary');
    const summary = typeof inspection?.summary === 'string' ? JSON.parse(inspection.summary) : inspection?.summary;
    if (summary?.protectedFileCount) issues.push({
      severity: 'warning', code: 'PROTECTED_FILES_HELD_BACK', recordCount: summary.protectedFileCount,
      message: 'Files from named ticket conversations are held back. Their conversations are not part of the package, so they are not imported.',
    });
    if (isExternalPsaSource(job.source_system)) {
      // Older jobs only stored the inline list.
      const omitted = summary?.attachmentExclusionCount
        ?? summary?.exclusions?.filter((item: { reason: string }) => item.reason === 'attachment_unreadable').length;
      if (omitted) issues.push({
        severity: 'warning', code: 'ATTACHMENT_FILES_EXCLUDED', recordCount: omitted,
        message: 'Ticket attachment files are unavailable. Download the exclusion list for file names, sizes and tickets.',
      });
    }
    if ((stagedCounts.products ?? 0) > 0 || (stagedCounts.vendor_products ?? 0) > 0) {
      const productChecks = await this.checkProductConfiguration(
        migrationJobId,
        configuration,
        stagedCounts
      );
      issues.push(...productChecks.issues);
    }
    if ((stagedCounts.product_stock ?? 0) > 0) {
      issues.push(...(await this.checkStockInventorySettingsChanges(migrationJobId)));
    }
    issues.push(...(await this.checkOrphanPlacement(migrationJobId, configuration, stagedCounts, Boolean(transfer))));
    issues.push(...(await this.blockReconciliationConflicts(migrationJobId, reconciliation)));

    // An operator skip has no target. An identity skip still resolves through the ledger.
    for (const [entity, parent, field, code, message] of [
      ['contracts', 'organizations', 'organization_package_record_id', 'CONTRACT_OWNER_UNAVAILABLE',
        'Resolve the organization for each contract before applying the import.'],
      ['time_entries', 'tickets', 'ticket_package_record_id', 'TIME_ENTRY_TICKET_UNAVAILABLE',
        'Resolve the ticket for each time entry before applying the import.'],
    ] as const) {
      if (!stagedCounts[entity]) continue;
      const liveTargets = parent === 'tickets'
        ? db.table('tickets').select('ticket_id')
        : db.table('clients').select('client_id');
      const available = db.table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: parent, validation_state: 'valid' })
        .where(query => query.where({ planned_outcome: 'new' }).orWhereIn('planned_target_entity_id', liveTargets))
        .select('package_record_id');
      const blocked = await this.blockRecords(migrationJobId, entity, query => query
        .where({ planned_outcome: 'new' })
        .whereRaw("COALESCE(payload ->> ?, '') NOT IN (?)", [field, available]), { code, message });
      if (blocked.count) issues.push({
        severity: 'blocking', code, message, entityType: entity,
        recordCount: blocked.count, sampleRecordIds: blocked.sample,
      });
    }

    const carried = await this.summarizeCarriedHistory(migrationJobId, stagedCounts);
    issues.push(...(await this.checkCarriedDates(migrationJobId, stagedCounts, configuration)));

    const outcomeRows = await db.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId })
      .groupBy('entity_type', 'planned_outcome', 'planned_match_key', 'validation_state')
      .select('entity_type', 'planned_outcome', 'planned_match_key', 'validation_state')
      .count({ count: '*' });
    const plannedOutcomeCounts: MigrationPlannedOutcomeCounts = {
      matched: 0,
      new: 0,
      skipped: 0,
      conflict: 0,
      byEntity: {},
    };
    for (const row of outcomeRows) {
      const entity = row.entity_type as AmpEntityType;
      const outcome = row.planned_outcome as MigrationPlannedOutcome | null;
      if (!outcome || !(outcome in plannedOutcomeCounts)) continue;
      const count = Number(row.count);
      const entityTotals =
        plannedOutcomeCounts.byEntity[entity] ??
        (plannedOutcomeCounts.byEntity[entity] = { matched: 0, new: 0, skipped: 0, conflict: 0 });
      entityTotals[outcome] += count;
      plannedOutcomeCounts[outcome] += count;
    }
    const plan: PreflightEntityPlan[] = MIGRATION_PHASE_ORDER.filter(
      entityType => (stagedCounts[entityType] ?? 0) > 0
    ).map(entityType => {
      const entry: PreflightEntityPlan = {
        entityType, stagedCount: stagedCounts[entityType] ?? 0,
        toCreate: 0, matched: 0, toSkipIdentityMapped: 0, conflicts: 0, blocked: 0,
      };
      for (const row of outcomeRows.filter(row => row.entity_type === entityType)) {
        const count = Number(row.count);
        if (row.planned_outcome === 'conflict') entry.conflicts += count;
        if (row.validation_state === 'blocked') entry.blocked += count;
        else if (row.planned_outcome === 'skipped' || (entityType === 'products'
          && row.planned_outcome === 'matched' && row.planned_match_key === 'sku')) {
          entry.toSkipIdentityMapped += count;
        } else if (row.planned_outcome === 'matched') entry.matched += count;
        else entry.toCreate += count;
      }
      if (entityType === 'services' && serviceMatched > 0) {
        const matchedServices = Math.min(entry.toCreate, serviceMatched);
        entry.toCreate -= matchedServices;
        entry.toSkipIdentityMapped += matchedServices;
      }
      return transfer ? entry : carryBillingEntity(entry);
    });
    issues.push(...carriedNotAppliedIssues(plan, Boolean(migrationTargetPolicies(job))));
    if (!transfer) issues.push(...await this.checkCoreDetails(migrationJobId));

    const drafts = plan.find(entry => entry.entityType === 'contracts')?.toCreate;
    if (drafts) issues.push({
      severity: 'warning', code: 'CONTRACTS_IMPORTED_AS_DRAFTS', entityType: 'contracts', recordCount: drafts,
      message: `${drafts} contract(s) will be imported as inactive drafts requiring manual activation.`,
    });

    const excluded = parsePullOptionsRecord(job.pull_options)?.excludeRecordTypes ?? [];
    const selection = excluded.length ? { excludedRecordTypes: operatorExclusions(excluded,
      typeof job.pull_progress === 'string' ? JSON.parse(job.pull_progress) : job.pull_progress) } : {};
    const blocking = issues.filter((issue) => issue.severity === 'blocking');
    const state: PreflightResult['state'] = blocking.length > 0 ? 'blocked' : 'ready';
    const preflightedAt = await withTransaction(this.knex, async (trx) => {
      const tx = tenantDb(trx, this.tenant);
      let reservation = tx.table('migration_jobs').where({ migration_job_id: migrationJobId });
      if (options.reservationUpdatedAt !== undefined) {
        reservation = reservation.where({ state: 'preflighting', updated_at: options.reservationUpdatedAt });
      }
      const nextState = options.applying
        ? undefined
        : (options.reservationUpdatedAt === undefined && ['applying', 'queued'].includes(job.state) ? job.state : state);
      // Read first: Citus refuses to_char in RETURNING on a distributed table.
      const stamp = await trx.raw(`select to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as version`);
      const version = stamp.rows[0].version as string;
      const committed = await reservation.update({
        ...(nextState !== undefined ? { state: nextState } : {}),
        planned_outcome_counts: JSON.stringify(plannedOutcomeCounts),
        preflighted_at: version,
        updated_at: trx.fn.now(),
      }).returning('migration_job_id');
      if (!committed.length) {
        throw new Error('This preflight was superseded by a newer request. Reopen the job to see the current preview.');
      }
      await tx
        .table('migration_reports')
        .where({ migration_job_id: migrationJobId, report_type: 'preflight' })
        .delete();
      await tx.table('migration_reports').insert({
        tenant: this.tenant,
        migration_job_id: migrationJobId,
        report_type: 'preflight',
        summary: JSON.stringify({ state, issues, plan, ...selection, ...(carried ? { carried } : {}), preflightedAt: version }),
      });
      return version;
    });

    return { state, issues, plan, ...selection, ...(carried ? { carried } : {}), preflightedAt };
  }

  /**
   * Count what the package carries beyond the records themselves, so the plan
   * can say whether ticket history survives this import. Read-only.
   */
  private async summarizeCarriedHistory(
    migrationJobId: string,
    stagedCounts: Partial<Record<AmpEntityType, number>>
  ): Promise<PreflightCarriedSummary | undefined> {
    if ((stagedCounts.tickets ?? 0) === 0 && (stagedCounts.ticket_comments ?? 0) === 0) {
      return undefined;
    }
    const db = tenantDb(this.knex, this.tenant);
    const staged = (entityType: AmpEntityType) =>
      db.table('migration_staged_records').where({ migration_job_id: migrationJobId, entity_type: entityType });
    const count = async (entityType: AmpEntityType, predicate: string): Promise<number> => {
      const row = await staged(entityType).whereRaw(predicate).count({ count: '*' }).first();
      return Number(row?.count ?? 0);
    };
    const present = (column: string) => `COALESCE(BTRIM(payload ->> '${column}'), '') <> ''`;

    return {
      ticketsWithCreatedAt: await count('tickets', present('created_at')),
      ticketsWithClosedAt: await count('tickets', present('closed_at')),
      ticketsWithSourceNumber: await count('tickets', present('source_ticket_number')),
      commentsWithCreatedAt: await count('ticket_comments', present('created_at')),
      // An author is showable when the package names a contact to match or
      // carries the writer's own name; anything else lands as a system note.
      commentsWithResolvableAuthor: await count(
        'ticket_comments',
        `(${present('author_package_record_id')} OR ${present('author_name')})`
      ),
    };
  }

  /** Use the write-time rules, including the effective opening date on re-runs. */
  private async checkCarriedDates(
    migrationJobId: string,
    stagedCounts: Partial<Record<AmpEntityType, number>>,
    configuration: MigrationJobConfiguration,
  ): Promise<PreflightIssue[]> {
    if (!(stagedCounts.tickets || stagedCounts.ticket_comments)) return [];
    const db = tenantDb(this.knex, this.tenant);
    const tickets = db.table('migration_staged_records as s')
      .leftJoin('migration_identity_mappings as m', function () {
        this.on('m.tenant', 's.tenant').andOn('m.namespace', 's.namespace')
          .andOn('m.entity_type', 's.entity_type').andOn('m.source_record_id', 's.source_record_id');
      })
      .leftJoin('tickets as t', function () {
        this.on('t.tenant', 's.tenant').andOn('t.ticket_id', 'm.target_entity_id');
      })
      .where({ 's.migration_job_id': migrationJobId, 's.entity_type': 'tickets' })
      .select('s.package_record_id', 's.payload', this.knex.raw('t.entered_at::text as "existingEnteredAt"'));
    const comments = db.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'ticket_comments' })
      .select('package_record_id', 'payload');
    const statuses = await db.table('statuses').where({ status_type: 'ticket' }).select('status_id', 'is_closed');
    const boardDefaultStatusId = configuration.tickets?.boardId
      ? await withTransaction(this.knex, (trx) => TicketModel.getDefaultStatusId(this.tenant, trx, configuration.tickets!.boardId))
      : null;
    const statusMap = new Map(statuses.map((status) => [status.status_id, status.is_closed === true]));
    const now = new Date();
    const issues = new Map<string, PreflightIssue>();
    const merge = (batchIssues: PreflightIssue[]) => {
      for (const issue of batchIssues) {
        const prior = issues.get(issue.code);
        if (!prior) issues.set(issue.code, issue);
        else {
          prior.recordCount = (prior.recordCount ?? 0) + (issue.recordCount ?? 0);
          prior.sampleRecordIds = [...(prior.sampleRecordIds ?? []), ...(issue.sampleRecordIds ?? [])].slice(0, SAMPLE_LIMIT);
        }
      }
    };
    for await (const batch of stagedRecordBatches(tickets, 500, 's.package_record_id')) {
      merge(predictHistoryIssues(batch, [], configuration.tickets, statusMap, now, boardDefaultStatusId));
    }
    for await (const batch of stagedRecordBatches(comments)) {
      // Resolve only this page's parent opening dates, including ledger-matched
      // tickets. Never retain the entire ticket/date map alongside comments.
      const parentIds = [...new Set(batch.map(row => {
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        return payload.ticket_package_record_id;
      }).filter(Boolean))];
      const parents = parentIds.length ? await tickets.clone().whereIn('s.package_record_id', parentIds).limit(500) : [];
      merge(predictHistoryIssues(parents, batch, configuration.tickets, statusMap, now, boardDefaultStatusId)
        .filter(issue => issue.entityType === 'ticket_comments'));
    }
    return [...issues.values()];
  }

  private async stagedCountsByEntity(
    migrationJobId: string
  ): Promise<Partial<Record<AmpEntityType, number>>> {
    const db = tenantDb(this.knex, this.tenant);
    const rows = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId })
      .groupBy('entity_type')
      .select('entity_type')
      .count({ count: '*' });
    return Object.fromEntries(rows.map((row) => [row.entity_type, Number(row.count)]));
  }

  /** Only a full transfer writes the details AMP 2.10 added to the core records. */
  private async checkCoreDetails(migrationJobId: string): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    for (const [entityType, fields] of Object.entries(AMP_CORE_DETAIL_FIELDS)) {
      const row = await tenantDb(this.knex, this.tenant).table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: entityType })
        .whereRaw('jsonb_exists_any(jsonb_strip_nulls(payload), ?::text[])', [Object.keys(fields)]).count({ count: '*' }).first();
      const recordCount = Number(row?.count ?? 0);
      if (recordCount) issues.push({
        severity: 'warning', code: 'DETAILS_CARRIED_NOT_APPLIED', entityType: entityType as AmpEntityType, recordCount,
        message: `${recordCount} ${entityType} carry details that only a full workspace import applies. The records are imported without them.`,
      });
    }
    return issues;
  }

  private async resetRecordBlocks(migrationJobId: string): Promise<void> {
    const db = tenantDb(this.knex, this.tenant);
    await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId })
      .update({ validation_state: 'valid', validation_errors: '[]' });
  }

  private async blockRecords(
    migrationJobId: string,
    entityType: AmpEntityType,
    where: (query: Knex.QueryBuilder) => Knex.QueryBuilder,
    reason: { code: string; message: string }
  ): Promise<{ count: number; sample: string[] }> {
    const db = tenantDb(this.knex, this.tenant);
    // Grouped: a caller's top-level OR must not escape the tenant/job/entity scope.
    const base = () =>
      db
        .table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: entityType })
        .where((query) => {
          where(query);
        });
    const sampleRows = await base()
      .orderBy('package_record_id')
      .limit(SAMPLE_LIMIT)
      .select('package_record_id');
    const updated = await base().update({
      validation_state: 'blocked',
      validation_errors: JSON.stringify([reason]),
    });
    return {
      count: Number(updated),
      sample: sampleRows.map((row: { package_record_id: string }) => row.package_record_id),
    };
  }

  private async distinctPayloadValues(
    migrationJobId: string,
    entityType: AmpEntityType,
    field: string,
    options: { excludeSkipped?: boolean } = {}
  ): Promise<string[]> {
    const db = tenantDb(this.knex, this.tenant);
    let query = db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: entityType })
      .whereRaw(`payload ->> ? IS NOT NULL`, [field]);
    if (options.excludeSkipped) {
      query = query.whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`);
    }
    const rows = await query.distinct(this.knex.raw(`payload ->> ? AS value`, [field]));
    return rows.map((row: { value: string }) => row.value);
  }

  /**
   * Dry-run checks for a price book import: new services need a service type
   * and billing method, and every price row resolves to one outcome with the
   * same `resolveCatalogItemKey` the applier calls. Rows that cannot be imported
   * are marked blocked (a warning, since the rest still applies); a missing
   * currency or price book blocks the whole job. The row-level plan is stored as
   * its own report so the preview can page it.
   */
  async checkCatalogPriceConfiguration(
    migrationJobId: string,
    configuration: MigrationJobConfiguration,
    _stagedCounts: Partial<Record<AmpEntityType, number>>
  ): Promise<{ issues: PreflightIssue[]; servicesMatched: number }> {
    const db = tenantDb(this.knex, this.tenant);
    const result = await planCatalogPrices(this.knex, this.tenant, migrationJobId, configuration);
    const issues = [...result.issues];

    const grouped = new Map<string, { entityType: AmpEntityType; code: string; message: string; ids: string[] }>();
    for (const block of result.blocks) {
      const key = `${block.entityType}|${block.code}|${block.message}`;
      const entry = grouped.get(key) ?? { entityType: block.entityType, code: block.code, message: block.message, ids: [] };
      entry.ids.push(block.packageRecordId);
      grouped.set(key, entry);
    }
    for (const { entityType, code, message, ids } of grouped.values()) {
      for (let offset = 0; offset < ids.length; offset += 1000) {
        await this.blockRecords(
          migrationJobId,
          entityType,
          (query) => query.whereIn('package_record_id', ids.slice(offset, offset + 1000)),
          { code, message }
        );
      }
    }

    if (result.servicesToCreate > 0) {
      const services = configuration.services;
      if (!services?.serviceTypeId) {
        issues.push({
          severity: 'blocking',
          code: 'CONFIG_SERVICE_TYPE_REQUIRED',
          message: `${result.servicesToCreate} new service(s) need a service type; choose one in Configure.`,
          entityType: 'services',
        });
      } else {
        const type = await db.table('service_types').where({ id: services.serviceTypeId, is_active: true }).first();
        if (!type) {
          issues.push({
            severity: 'blocking',
            code: 'CONFIG_SERVICE_TYPE_NOT_FOUND',
            message: 'The configured service type does not exist or is inactive in this tenant.',
            entityType: 'services',
          });
        }
      }
      if (!services?.billingMethod || !['fixed', 'hourly', 'usage'].includes(services.billingMethod)) {
        issues.push({
          severity: 'blocking',
          code: 'CONFIG_SERVICE_BILLING_METHOD_REQUIRED',
          message: `${result.servicesToCreate} new service(s) need a billing method; choose one in Configure.`,
          entityType: 'services',
        });
      }
    }

    await withTransaction(this.knex, async (trx) => {
      const tx = tenantDb(trx, this.tenant);
      await tx.table('migration_reports').where({ migration_job_id: migrationJobId, report_type: 'catalog_price_plan' }).delete();
      await tx.table('migration_reports').insert({
        tenant: this.tenant,
        migration_job_id: migrationJobId,
        report_type: 'catalog_price_plan',
        summary: JSON.stringify(result.plan),
      });
    });
    return { issues, servicesMatched: result.servicesMatched };
  }

  private async checkTicketConfiguration(
    migrationJobId: string,
    configuration: MigrationJobConfiguration
  ): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    const db = tenantDb(this.knex, this.tenant);
    const ticketConfig = configuration.tickets;

    if (!ticketConfig) {
      issues.push({
        severity: 'blocking',
        code: 'CONFIG_TICKETS_MISSING',
        message: 'Tickets are staged but no ticket configuration (board, status and priority mappings, default requester client) has been provided.',
        entityType: 'tickets',
      });
      return issues;
    }

    for (const message of await validateTicketBoardConfiguration(this.knex, this.tenant, ticketConfig)) {
      issues.push({ severity: 'blocking', code: 'CONFIG_TICKET_BOARD_MISMATCH', message, entityType: 'tickets' });
    }
    const board = await db.table('boards').where({ board_id: ticketConfig.boardId }).first();
    if (!board) {
      issues.push({
        severity: 'blocking',
        code: 'CONFIG_BOARD_NOT_FOUND',
        message: 'The configured target board does not exist in this tenant.',
        entityType: 'tickets',
      });
    }

    const defaultRequester = await db
      .table('clients')
      .where({ client_id: ticketConfig.defaultRequesterClientId })
      .first();
    if (!defaultRequester) {
      issues.push({
        severity: 'blocking',
        code: 'CONFIG_DEFAULT_REQUESTER_NOT_FOUND',
        message: 'The configured default requester client does not exist in this tenant.',
        entityType: 'tickets',
      });
    }

    if (ticketConfig.defaultAssigneeId) {
      const assignee = await db.table('users').where({ user_id: ticketConfig.defaultAssigneeId }).first();
      if (!assignee) {
        issues.push({
          severity: 'blocking',
          code: 'CONFIG_DEFAULT_ASSIGNEE_NOT_FOUND',
          message: 'The configured default assignee does not exist in this tenant.',
          entityType: 'tickets',
        });
      }
    }

    issues.push(
      ...(await this.checkNameMapping(migrationJobId, 'tickets', 'status_name', ticketConfig.statusMapping, {
        table: 'statuses',
        idColumn: 'status_id',
        unmappedCode: 'TICKET_STATUS_UNMAPPED',
        missingTargetCode: 'CONFIG_STATUS_NOT_FOUND',
        label: 'status',
        targetFilter: (query) => query.where({ status_type: 'ticket', board_id: ticketConfig.boardId }),
      }))
    );
    issues.push(
      ...(await this.checkNameMapping(migrationJobId, 'tickets', 'priority_name', ticketConfig.priorityMapping, {
        table: 'priorities',
        idColumn: 'priority_id',
        unmappedCode: 'TICKET_PRIORITY_UNMAPPED',
        missingTargetCode: 'CONFIG_PRIORITY_NOT_FOUND',
        label: 'priority',
      }))
    );

    return issues;
  }

  private async checkAssetConfiguration(
    migrationJobId: string,
    configuration: MigrationJobConfiguration
  ): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    const db = tenantDb(this.knex, this.tenant);
    const activeAssetRow = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'assets' })
      .whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`)
      .count({ count: '*' })
      .first();
    if (Number(activeAssetRow?.count ?? 0) === 0) {
      return issues;
    }

    const assetConfig = configuration.assets;
    if (!assetConfig) {
      issues.push({
        severity: 'blocking',
        code: 'CONFIG_ASSETS_MISSING',
        message: 'Assets are staged but no asset type mapping has been provided.',
        entityType: 'assets',
      });
      return issues;
    }

    const names = await this.distinctPayloadValues(migrationJobId, 'assets', 'asset_type_name', {
      excludeSkipped: true,
    });
    const unmapped = names.filter((name) => !Object.prototype.hasOwnProperty.call(assetConfig.assetTypeMapping, name) || !assetConfig.assetTypeMapping[name]);
    if (unmapped.length > 0) {
      const blocked = await this.blockRecords(
        migrationJobId,
        'assets',
        (query) =>
          query
            .whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`)
            .whereRaw(`payload ->> 'asset_type_name' = ANY(?)`, [unmapped]),
        {
          code: 'ASSET_TYPE_UNMAPPED',
          message: `Asset type is not mapped: ${unmapped.join(', ')}`,
        }
      );
      issues.push({
        severity: 'blocking',
        code: 'ASSET_TYPE_UNMAPPED',
        message: `${unmapped.length} source asset type name(s) are not mapped: ${unmapped.slice(0, 10).join(', ')}.`,
        entityType: 'assets',
        recordCount: blocked.count,
        sampleRecordIds: blocked.sample,
      });
    }

    const slugs = [...new Set(Object.values(assetConfig.assetTypeMapping).filter(Boolean))];
    const types = new Map<string, Awaited<ReturnType<typeof getAssetTypeBySlug>>>();
    for (const slug of slugs) {
      const type = await getAssetTypeBySlug(this.knex, this.tenant, slug);
      types.set(slug, type);
      if (!type && !isBuiltinAssetTypeSlug(slug)) issues.push({ severity: 'blocking', code: 'CONFIG_ASSET_TYPE_NOT_FOUND', message: `Mapped asset type "${slug}" does not exist in this tenant.`, entityType: 'assets' });
    }

    const sourceTypesForSlug = new Map<string, Set<string>>();
    for (const [sourceName, slug] of Object.entries(assetConfig.assetTypeMapping)) {
      if (!slug) continue;
      const namesForSlug = sourceTypesForSlug.get(slug) ?? new Set<string>();
      namesForSlug.add(sourceName);
      sourceTypesForSlug.set(slug, namesForSlug);
    }
    const customMapping = assetConfig.customFieldMapping ?? {};
    let mappingInvalid = false;
    for (const [slug, sourceMap] of Object.entries(customMapping)) {
      const type = types.get(slug);
      const invalid = !type || type.is_builtin || !sourceTypesForSlug.has(slug);
      const keys = Object.values(sourceMap);
      if (invalid || keys.some((key) => !type?.fields_schema.some((field) => field.key === key)) || new Set(keys).size !== keys.length) mappingInvalid = true;
    }
    if (mappingInvalid) issues.push({ severity: 'blocking', code: 'CONFIG_ASSET_FIELD_MAPPING_INVALID', message: 'Custom field mappings must target fields on a custom type that is mapped from at least one source type, without duplicate target keys.', entityType: 'assets' });

    // Validate optional operator-supplied status and vendor mappings.
    const statusMapping = assetConfig.statusMapping ?? {};
    const mappedStatusSlugs = [...new Set(Object.values(statusMapping).filter(Boolean))];
    if (mappedStatusSlugs.length > 0) {
      const existingStatuses = await db
        .table('asset_statuses')
        .where({ is_active: true })
        .whereIn('slug', mappedStatusSlugs)
        .select<{ slug: string }[]>('slug');
      const validSlugs = new Set(existingStatuses.map((s) => s.slug));
      for (const slug of mappedStatusSlugs) {
        if (!validSlugs.has(slug)) {
          issues.push({
            severity: 'blocking',
            code: 'CONFIG_ASSET_STATUS_NOT_FOUND',
            message: `Mapped asset status "${slug}" does not exist or is inactive in this tenant.`,
            entityType: 'assets',
          });
        }
      }
    }

    const vendorMapping = assetConfig.vendorMapping ?? {};
    const mappedVendorIds = [...new Set(Object.values(vendorMapping).filter(Boolean))];
    if (mappedVendorIds.length > 0) {
      const existingVendors = await db
        .table<{ vendor_id: string }>('vendors')
        .whereIn('vendor_id', mappedVendorIds)
        .select('vendor_id');
      const validVendors = new Set(existingVendors.map((v) => v.vendor_id));
      for (const vendorId of mappedVendorIds) {
        if (!validVendors.has(vendorId)) {
          issues.push({
            severity: 'blocking',
            code: 'CONFIG_ASSET_VENDOR_NOT_FOUND',
            message: `Mapped vendor does not exist in this tenant.`,
            entityType: 'assets',
          });
        }
      }
    }

    const failures = new Map<string, string>();
    const requiredMissing = new Set<string>();
    let lastPackageRecordId = '';
    for (;;) {
      const rows = await db.table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: 'assets', validation_state: 'valid' })
        .whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`)
        .where('package_record_id', '>', lastPackageRecordId)
        .orderBy('package_record_id')
        .limit(500)
        .select('package_record_id', 'payload', 'custom_field_values');
      if (rows.length === 0) break;
      lastPackageRecordId = rows[rows.length - 1].package_record_id;
      for (const row of rows) {
      const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      const slug = Object.prototype.hasOwnProperty.call(assetConfig.assetTypeMapping, payload.asset_type_name) ? assetConfig.assetTypeMapping[payload.asset_type_name] : '';
      const sourceMap = Object.prototype.hasOwnProperty.call(customMapping, slug) ? customMapping[slug] : {};
      const values = typeof row.custom_field_values === 'string' ? JSON.parse(row.custom_field_values) : row.custom_field_values ?? {};
      const fields = types.get(slug)?.fields_schema ?? [];
      for (const field of fields.filter((candidate) => candidate.required)) {
        if (!Object.values(sourceMap).includes(field.key) || !Object.entries(sourceMap).some(([sourceName, key]) => key === field.key && hasPresentCustomValue(values[sourceName]))) {
          requiredMissing.add(row.package_record_id);
          break;
        }
      }
      for (const [sourceName, key] of Object.entries(sourceMap)) {
        const value = Object.prototype.hasOwnProperty.call(values, sourceName) ? values[sourceName] : undefined;
        if (!hasPresentCustomValue(value)) continue;
        const field = fields.find((candidate) => candidate.key === key);
        if (!field) continue;
        const coerced = coerceAttributeValue(field, value);
        if (coerced.ok === false) {
          const valueDescription = typeof value === 'string' ? value : JSON.stringify(value) ?? '[value]';
          failures.set(row.package_record_id, `"${sourceName}" value "${valueDescription}" ${coerced.reason}`);
          break;
        }
      }
      }
    }
    if (failures.size) {
      const ids = [...failures.keys()];
      const byMessage = [...failures.entries()];
      for (const [id, message] of byMessage) await this.blockRecords(migrationJobId, 'assets', (query) => query.where({ package_record_id: id }), { code: 'ASSET_CUSTOM_FIELD_INVALID', message });
      issues.push({ severity: 'blocking', code: 'ASSET_CUSTOM_FIELD_INVALID', message: `${failures.size} asset record(s) have custom field values that cannot be imported: ${byMessage.slice(0, 10).map(([id, reason]) => `${id}: ${reason}`).join('; ')}.`, entityType: 'assets', recordCount: failures.size, sampleRecordIds: ids.slice(0, SAMPLE_LIMIT) });
    }
    if (requiredMissing.size) issues.push({ severity: 'warning', code: 'ASSET_CUSTOM_FIELD_REQUIRED_MISSING', message: `${requiredMissing.size} asset record(s) are missing one or more required custom fields; they can be completed when the assets are edited.`, entityType: 'assets', recordCount: requiredMissing.size, sampleRecordIds: [...requiredMissing].slice(0, SAMPLE_LIMIT) });
    return issues;
  }

  private async checkNameMapping(
    migrationJobId: string,
    entityType: AmpEntityType,
    field: string,
    mapping: Record<string, string>,
    options: {
      table: string;
      idColumn: string;
      unmappedCode: string;
      missingTargetCode: string;
      label: string;
      targetFilter?: (query: Knex.QueryBuilder) => Knex.QueryBuilder;
    }
  ): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    const db = tenantDb(this.knex, this.tenant);

    const names = await this.distinctPayloadValues(migrationJobId, entityType, field);
    const unmapped = names.filter((name) => !mapping[name]);
    if (unmapped.length > 0) {
      const blocked = await this.blockRecords(
        migrationJobId,
        entityType,
        (query) => query.whereRaw(`payload ->> '${field}' = ANY(?)`, [unmapped]),
        {
          code: options.unmappedCode,
          message: `Source ${options.label} is not mapped: ${unmapped.join(', ')}`,
        }
      );
      issues.push({
        severity: 'blocking',
        code: options.unmappedCode,
        message: `${unmapped.length} source ${options.label} name(s) are not mapped: ${unmapped.slice(0, 10).join(', ')}.`,
        entityType,
        recordCount: blocked.count,
        sampleRecordIds: blocked.sample,
      });
    }

    const mappedTargets = [...new Set(Object.values(mapping))];
    if (mappedTargets.length > 0) {
      let query = db.table(options.table).whereIn(options.idColumn, mappedTargets);
      if (options.targetFilter) {
        query = options.targetFilter(query);
      }
      const found = await query.select(options.idColumn);
      const foundIds = new Set(found.map((row: Record<string, string>) => row[options.idColumn]));
      const missing = mappedTargets.filter((target) => !foundIds.has(target));
      if (missing.length > 0) {
        issues.push({
          severity: 'blocking',
          code: options.missingTargetCode,
          message: `${missing.length} mapped ${options.label} target(s) do not exist in this tenant.`,
          entityType,
        });
      }
    }

    return issues;
  }

  /**
   * Opening stock turns an existing (SKU-matched) product into a stock-tracked accessory,
   * consumable or component. Report each matched product whose inventory settings will change
   * (no settings row, stock tracking off, or asset role "none") so the operator is not surprised.
   */
  private async checkStockInventorySettingsChanges(migrationJobId: string): Promise<PreflightIssue[]> {
    const db = tenantDb(this.knex, this.tenant);
    const staged = () => db.table('migration_staged_records').where({ migration_job_id: migrationJobId, validation_state: 'valid' });
    const stockRows = await staged().where({ entity_type: 'product_stock' }).select('package_record_id', 'payload');
    const matchedProducts = await staged()
      .where({ entity_type: 'products', planned_outcome: 'matched' })
      .whereNotNull('planned_target_entity_id')
      .select('package_record_id', 'planned_target_entity_id');
    const serviceByProduct = new Map<string, string>(
      matchedProducts.map((row: { package_record_id: string; planned_target_entity_id: string }) =>
        [row.package_record_id, row.planned_target_entity_id] as [string, string]),
    );
    const rows: Array<{ stock_id: string; service_id: string }> = [];
    for (const row of stockRows as Array<{ package_record_id: string; payload: unknown }>) {
      const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as Record<string, unknown> | null;
      const serviceId = serviceByProduct.get(String(payload?.product_package_record_id ?? ''));
      if (serviceId) rows.push({ stock_id: row.package_record_id, service_id: serviceId });
    }
    if (rows.length === 0) return [];
    const configured = await db.table('product_inventory_settings')
      .whereIn('service_id', rows.map((row: { service_id: string }) => row.service_id))
      .where({ track_stock: true })
      .whereNot({ asset_role: 'none' })
      .select('service_id');
    const alreadyStockRole = new Set(configured.map((row: { service_id: string }) => row.service_id));
    const changing = rows.filter((row: { service_id: string }) => !alreadyStockRole.has(row.service_id));
    if (changing.length === 0) return [];
    return [{
      severity: 'warning',
      code: 'PRODUCT_INVENTORY_SETTINGS_CHANGE',
      message: `${changing.length} existing product(s) matched by SKU will become stock-tracked with the Snipe-IT role; their on-hand stock at the matched location will be set to Snipe-IT's quantity.`,
      entityType: 'product_stock',
      recordCount: changing.length,
      sampleRecordIds: changing.slice(0, SAMPLE_LIMIT).map((row: { stock_id: string }) => row.stock_id),
    }];
  }

  /**
   * Dry-run checks for products and vendor price lists. Read-only apart from
   * marking records blocked: SKU matches are reported (never created), the
   * service type needed for NEW products is validated, and money without a
   * currency requires a configured tenant currency.
   */
  private async checkProductConfiguration(
    migrationJobId: string,
    configuration: MigrationJobConfiguration,
    stagedCounts: Partial<Record<AmpEntityType, number>>
  ): Promise<{ issues: PreflightIssue[]; skuMatchedCount: number }> {
    const issues: PreflightIssue[] = [];
    let skuMatchedCount = 0;
    const db = tenantDb(this.knex, this.tenant);
    const staged = () => db.table('migration_staged_records').where({ migration_job_id: migrationJobId });
    const validStaged = () => staged().where({ validation_state: 'valid' });
    // payloadKey is a fixed literal (never user data). The payload side is
    // trimmed like normalizeProductSku (JS String.trim: any whitespace); the
    // catalog side is btrim'd exactly as findProductBySkuCore does.
    const existingSku = (alias: string, payloadKey: 'sku' | 'product_sku') =>
      `EXISTS (SELECT 1 FROM service_catalog sc WHERE sc.tenant = ? AND sc.item_kind = 'product' AND btrim(sc.sku) = regexp_replace(${alias}.payload ->> '${payloadKey}', '^[[:space:]]+|[[:space:]]+$', '', 'g'))`;

    if ((stagedCounts.products ?? 0) > 0) {
      const matched = validStaged().where({ entity_type: 'products', planned_outcome: 'matched', planned_match_key: 'sku' });
      skuMatchedCount = Number((await matched.clone().count({ count: '*' }).first())?.count ?? 0);
      if (skuMatchedCount > 0) {
        const sample = await matched.clone().orderBy('package_record_id').limit(SAMPLE_LIMIT).select('package_record_id');
        issues.push({
          severity: 'warning', code: 'PRODUCT_SKU_MATCHES_EXISTING',
          message: `${skuMatchedCount} product(s) match an existing product by SKU; they will be mapped to it and left unchanged, not created.`,
          entityType: 'products', recordCount: skuMatchedCount,
          sampleRecordIds: sample.map(row => row.package_record_id),
        });
      }
      const toCreate = Number((await validStaged().where({ entity_type: 'products' })
        .whereNotIn('planned_outcome', ['matched', 'skipped']).count({ count: '*' }).first())?.count ?? 0);
      const serviceTypeId = configuration.products?.serviceTypeId;
      if (toCreate > 0) {
        if (!serviceTypeId) {
          issues.push({
            severity: 'blocking',
            code: 'CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED',
            message: `${toCreate} new product(s) need a service type; choose one in Configure.`,
            entityType: 'products',
          });
        } else {
          const type = await db.table('service_types').where({ id: serviceTypeId, is_active: true }).first();
          if (!type) {
            issues.push({
              severity: 'blocking',
              code: 'CONFIG_PRODUCT_SERVICE_TYPE_NOT_FOUND',
              message: 'The configured product service type does not exist or is inactive in this tenant.',
              entityType: 'products',
            });
          }
        }
      }
    }

    if ((stagedCounts.vendor_products ?? 0) > 0) {
      // A SKU-only offer must resolve to an existing product or to a staged one.
      const unresolved = await this.blockRecords(
        migrationJobId,
        'vendor_products',
        (query) =>
          query
            .whereRaw(`payload ->> 'product_package_record_id' IS NULL`)
            // Two NOT EXISTS, not NOT (EXISTS OR EXISTS): Citus refuses the OR of two subqueries.
            .whereRaw(`NOT ${existingSku('migration_staged_records', 'product_sku')}`, [this.tenant])
            .whereRaw(
              `NOT EXISTS (
                SELECT 1 FROM migration_staged_records p
                WHERE p.tenant = migration_staged_records.tenant
                  AND p.migration_job_id = migration_staged_records.migration_job_id
                  AND p.entity_type = 'products'
                  AND btrim(p.payload ->> 'sku') = btrim(migration_staged_records.payload ->> 'product_sku'))`
            ),
        { code: 'VENDOR_PRODUCT_UNRESOLVED', message: 'No existing or staged product has this product SKU.' }
      );
      if (unresolved.count > 0) {
        issues.push({
          severity: 'blocking',
          code: 'VENDOR_PRODUCT_UNRESOLVED',
          message: `${unresolved.count} vendor price-list row(s) reference a SKU that matches no existing or staged product.`,
          entityType: 'vendor_products',
          recordCount: unresolved.count,
          sampleRecordIds: unresolved.sample,
        });
      }
    }

    // The appliers resolve the tenant currency whenever a currency cell is
    // blank: every vendor offer needs a cost currency, and every product that
    // will be created (not SKU-matched or identity-skipped) needs one for cost,
    // plus one for the price when it has a price. Flag exactly those rows.
    const productNeedsTenantCurrency = Boolean(await validStaged()
      .where({ entity_type: 'products' }).whereNotIn('planned_outcome', ['matched', 'skipped'])
      .whereRaw(`(payload ->> 'cost_currency' IS NULL OR (payload ->> 'price_minor' IS NOT NULL AND payload ->> 'price_currency' IS NULL))`)
      .first('package_record_id'));
    const vendorProductNeedsTenantCurrency =
      !productNeedsTenantCurrency && (stagedCounts.vendor_products ?? 0) > 0
        ? Boolean(
            await validStaged()
              .where({ entity_type: 'vendor_products' })
              .whereRaw(`payload ->> 'cost_currency' IS NULL`)
              .first()
          )
        : false;
    if (productNeedsTenantCurrency || vendorProductNeedsTenantCurrency) {
      const row = await db.table('default_billing_settings').select('default_currency_code').first();
      if (!row?.default_currency_code?.trim()) {
        issues.push({
          severity: 'blocking',
          code: 'CONFIG_TENANT_CURRENCY_MISSING',
          message: 'Some product amounts have no currency and this tenant has no default billing currency; set one in billing settings or add a currency column.',
        });
      }
    }
    return { issues, skuMatchedCount };
  }

  private async checkTechnicians(jobId: string, configuration: MigrationJobConfiguration): Promise<PreflightIssue[]> {
    const db = tenantDb(this.knex, this.tenant);
    const active = new Set(await activeMspTechnicians(db).pluck('user_id'));
    const scope = { migration_job_id: jobId, entity_type: 'time_entries' };
    const query = db.table('migration_staged_records').where(scope).where({ planned_outcome: 'new' })
      .select('package_record_id', 'payload');
    let count = 0;
    const sample: string[] = [];
    for await (const rows of stagedRecordBatches(query)) {
      const skipped = rows.filter(row => {
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        const id = lookupMappedTechnicianUserId(configuration.technicians?.userMapping, payload);
        return !id || !active.has(id);
      }).map(row => row.package_record_id);
      if (!skipped.length) continue;
      await db.table('migration_staged_records').where(scope).whereIn('package_record_id', skipped)
        .update({ planned_outcome: 'skipped' });
      count += skipped.length;
      sample.push(...skipped.slice(0, SAMPLE_LIMIT - sample.length));
    }
    return count ? [{
      severity: 'warning', code: TECHNICIAN_WARNING, entityType: 'time_entries',
      recordCount: count, sampleRecordIds: sample,
      message: `${count} time entries will be skipped. Map their technicians to active MSP users in Configure.`,
    }] : [];
  }

  private async checkCheckoutConfiguration(
    migrationJobId: string,
    configuration: MigrationJobConfiguration
  ): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    const db = tenantDb(this.knex, this.tenant);
    const userMapping = configuration.checkouts?.userMapping ?? {};

    const stagedCheckouts = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'checkouts' })
      .select<
        Array<{
          migration_staged_record_id: string;
          package_record_id: string;
          payload: unknown;
          planned_outcome: string | null;
          planned_match_key: string | null;
          conflict_resolution: unknown;
        }>
      >(
        'migration_staged_record_id',
        'package_record_id',
        'payload',
        'planned_outcome',
        'planned_match_key',
        'conflict_resolution'
      );

    const unresolvedHistoryPkgIds: string[] = [];
    const activeRows: Array<{
      migrationStagedRecordId: string;
      packageRecordId: string;
      payload: Record<string, unknown>;
      isClosed: boolean;
    }> = [];

    for (const row of stagedCheckouts) {
      if (row.planned_outcome === 'skipped') {
        // Already-imported checkouts skipped via identity_mapping never warn or block.
        if (row.planned_match_key === 'identity_mapping') {
          continue;
        }
        const conflictResolution = parseConflictResolution(row.conflict_resolution);
        if (conflictResolution?.action !== 'skip') {
          unresolvedHistoryPkgIds.push(row.package_record_id);
        }
        continue;
      }
      const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as Record<string, unknown>;
      const isClosed = payload.is_open === 0 || asNonEmptyString(payload.checked_in_at) !== null;
      activeRows.push({
        migrationStagedRecordId: row.migration_staged_record_id,
        packageRecordId: row.package_record_id,
        payload,
        isClosed,
      });
    }

    const users = await db
      .table<{
        user_id: string;
        email: string | null;
        username: string | null;
        user_type: string | null;
        is_inactive: boolean | null;
      }>('users')
      .select('user_id', 'email', 'username', 'user_type', 'is_inactive');

    const activeMspUsersById = new Map<string, { user_id: string }>();
    const activeMspUsersByEmail = new Map<string, string>();
    const activeMspUsersByUsername = new Map<string, string>();
    const allLicensedMspUsersById = new Map<string, { user_id: string }>();
    const allLicensedMspUsersByEmail = new Map<string, string>();
    const allLicensedMspUsersByUsername = new Map<string, string>();

    // Populate active users first so active matches always win over inactive on collision.
    for (const user of users) {
      if (!isLicensedUserType(user.user_type)) continue;
      if (user.is_inactive !== false) continue;
      activeMspUsersById.set(user.user_id, { user_id: user.user_id });
      allLicensedMspUsersById.set(user.user_id, { user_id: user.user_id });
      const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
      if (email) {
        if (!activeMspUsersByEmail.has(email)) activeMspUsersByEmail.set(email, user.user_id);
        if (!allLicensedMspUsersByEmail.has(email)) allLicensedMspUsersByEmail.set(email, user.user_id);
      }
      const username = typeof user.username === 'string' ? user.username.trim().toLowerCase() : '';
      if (username) {
        if (!activeMspUsersByUsername.has(username)) activeMspUsersByUsername.set(username, user.user_id);
        if (!allLicensedMspUsersByUsername.has(username)) allLicensedMspUsersByUsername.set(username, user.user_id);
      }
    }
    for (const user of users) {
      if (!isLicensedUserType(user.user_type)) continue;
      if (user.is_inactive === false) continue;
      allLicensedMspUsersById.set(user.user_id, { user_id: user.user_id });
      const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
      if (email && !allLicensedMspUsersByEmail.has(email)) allLicensedMspUsersByEmail.set(email, user.user_id);
      const username = typeof user.username === 'string' ? user.username.trim().toLowerCase() : '';
      if (username && !allLicensedMspUsersByUsername.has(username)) allLicensedMspUsersByUsername.set(username, user.user_id);
    }

    const openMappedTargetIds = new Set<string>();
    const closedMappedTargetIds = new Set<string>();
    const unresolvedOpenUserIds: string[] = [];
    const newlySkippedHistoryIds: string[] = [];

    // Collect non-user staged references used by closed history rows so we can detect
    // any holder or item whose staged record is blocked (e.g. location missing address)
    // or operator-skipped without an identity mapping.
    const refIdsByEntity = new Map<AmpEntityType, Set<string>>();
    const addRef = (entityType: AmpEntityType, pkgId: string | null) => {
      if (!pkgId) return;
      let set = refIdsByEntity.get(entityType);
      if (!set) {
        set = new Set<string>();
        refIdsByEntity.set(entityType, set);
      }
      set.add(pkgId);
    };
    const closedNonUserRefChecks: Array<{
      migrationStagedRecordId: string;
      packageRecordId: string;
      refs: Array<{ entityType: AmpEntityType; packageRecordId: string }>;
    }> = [];

    for (const row of activeRows) {
      const holderKind = asNonEmptyString(row.payload.holder_kind);
      if (holderKind === 'user') {
        const identity = extractCheckoutUserHolderIdentity(row.payload);
        const mapped = lookupMappedCheckoutUserId(userMapping, row.payload);
        if (!row.isClosed) {
          if (mapped) openMappedTargetIds.add(mapped);
          const resolved =
            (mapped && activeMspUsersById.has(mapped) ? mapped : null) ||
            (identity.emailLower ? activeMspUsersByEmail.get(identity.emailLower) ?? null : null) ||
            (identity.extLower ? activeMspUsersByUsername.get(identity.extLower) ?? null : null);
          if (!resolved) {
            unresolvedOpenUserIds.push(row.packageRecordId);
          }
        } else {
          if (mapped) closedMappedTargetIds.add(mapped);
          const resolved =
            (mapped && allLicensedMspUsersById.has(mapped) ? mapped : null) ||
            (identity.emailLower ? allLicensedMspUsersByEmail.get(identity.emailLower) ?? null : null) ||
            (identity.extLower ? allLicensedMspUsersByUsername.get(identity.extLower) ?? null : null);
          if (!resolved) {
            newlySkippedHistoryIds.push(row.migrationStagedRecordId);
            unresolvedHistoryPkgIds.push(row.packageRecordId);
          }
        }
      } else if (row.isClosed) {
        const refs: Array<{ entityType: AmpEntityType; packageRecordId: string }> = [];
        const itemRef = asNonEmptyString(row.payload.item_package_record_id);
        if (itemRef) {
          addRef('assets', itemRef);
          refs.push({ entityType: 'assets', packageRecordId: itemRef });
        }
        const holderRefMap: Partial<Record<string, { entityType: AmpEntityType; field: string }>> = {
          contact: { entityType: 'contacts', field: 'holder_contact_package_record_id' },
          location: { entityType: 'locations', field: 'holder_location_package_record_id' },
          asset: { entityType: 'assets', field: 'holder_asset_package_record_id' },
          client: { entityType: 'organizations', field: 'holder_organization_package_record_id' },
        };
        const holderSpec = holderKind ? holderRefMap[holderKind] : undefined;
        const holderRef = holderSpec ? asNonEmptyString(row.payload[holderSpec.field]) : null;
        if (holderSpec && holderRef) {
          addRef(holderSpec.entityType, holderRef);
          refs.push({ entityType: holderSpec.entityType, packageRecordId: holderRef });
        }
        if (refs.length > 0) {
          closedNonUserRefChecks.push({
            migrationStagedRecordId: row.migrationStagedRecordId,
            packageRecordId: row.packageRecordId,
            refs,
          });
        }
      }
    }

    if (closedNonUserRefChecks.length > 0 && refIdsByEntity.size > 0) {
      const unresolvableRefKeys = new Set<string>();
      for (const [entityType, ids] of refIdsByEntity.entries()) {
        const refRows = await db
          .table('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: entityType })
          .whereIn('package_record_id', [...ids])
          .where((query) =>
            query
              .where({ validation_state: 'blocked' })
              .orWhere((sub) =>
                sub.where({ planned_outcome: 'skipped' }).whereNull('planned_match_key')
              )
          )
          .select<{ package_record_id: string }[]>('package_record_id');
        for (const refRow of refRows) {
          unresolvableRefKeys.add(`${entityType}:${refRow.package_record_id}`);
        }
      }

      for (const check of closedNonUserRefChecks) {
        if (check.refs.some((ref) => unresolvableRefKeys.has(`${ref.entityType}:${ref.packageRecordId}`))) {
          newlySkippedHistoryIds.push(check.migrationStagedRecordId);
          unresolvedHistoryPkgIds.push(check.packageRecordId);
        }
      }
    }

    if (activeRows.length > 0) {
      for (const [sourceKey, targetUserId] of Object.entries(userMapping)) {
        if (!targetUserId) continue;
        const isLicensed = allLicensedMspUsersById.has(targetUserId);
        const isActive = activeMspUsersById.has(targetUserId);
        const allowedForClosedOnly =
          isLicensed && !isActive && closedMappedTargetIds.has(targetUserId) && !openMappedTargetIds.has(targetUserId);
        if (!isLicensed || (!isActive && !allowedForClosedOnly)) {
          issues.push({
            severity: 'blocking',
            code: 'CONFIG_CHECKOUT_USER_INVALID',
            message: `Mapped MSP user for "${sourceKey}" is missing, inactive, or not a licensed MSP user.`,
            entityType: 'checkouts',
          });
        }
      }
    }

    if (newlySkippedHistoryIds.length > 0) {
      for (let offset = 0; offset < newlySkippedHistoryIds.length; offset += 500) {
        await db
          .table('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: 'checkouts' })
          .whereIn('migration_staged_record_id', newlySkippedHistoryIds.slice(offset, offset + 500))
          .update({
            planned_outcome: 'skipped',
            planned_match_key: null,
            planned_target_entity_type: null,
            planned_target_entity_id: null,
          });
      }
    }

    if (unresolvedOpenUserIds.length > 0) {
      const blocked = await this.blockRecords(
        migrationJobId,
        'checkouts',
        (query) => query.whereIn('package_record_id', unresolvedOpenUserIds),
        {
          code: 'CHECKOUT_USER_UNMAPPED',
          message: 'Open checkout holder is an MSP staff user that does not match an active licensed MSP user in this tenant; map the user in Configure.',
        }
      );
      issues.push({
        severity: 'blocking',
        code: 'CHECKOUT_USER_UNMAPPED',
        message: `${blocked.count} open checkout(s) reference an MSP staff user that could not be matched to an active licensed user.`,
        entityType: 'checkouts',
        recordCount: blocked.count,
        sampleRecordIds: blocked.sample,
      });
    }

    if (unresolvedHistoryPkgIds.length > 0) {
      const sortedUnresolved = [...new Set(unresolvedHistoryPkgIds)].sort();
      issues.push({
        severity: 'warning',
        code: 'CHECKOUT_HISTORY_HOLDER_UNRESOLVED',
        message: `${sortedUnresolved.length} historical checkout(s) have a holder that could not be resolved in this tenant and will be skipped.`,
        entityType: 'checkouts',
        recordCount: sortedUnresolved.length,
        sampleRecordIds: sortedUnresolved.slice(0, SAMPLE_LIMIT),
      });
    }

    return issues;
  }

  private async checkOrphanPlacement(
    migrationJobId: string,
    configuration: MigrationJobConfiguration,
    stagedCounts: Partial<Record<AmpEntityType, number>>,
    transfer = false
  ): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    const db = tenantDb(this.knex, this.tenant);

    if (configuration.defaultClientId) {
      const client = await db.table('clients').where({ client_id: configuration.defaultClientId }).first();
      if (!client) {
        issues.push({
          severity: 'blocking',
          code: 'CONFIG_DEFAULT_CLIENT_NOT_FOUND',
          message: 'The configured default client does not exist in this tenant.',
        });
        return issues;
      }
    }

    // A transfer restores a contact without a client as it stood at the source.
    for (const entityType of transfer ? (['assets'] as const) : (['contacts', 'assets'] as const)) {
      if ((stagedCounts[entityType] ?? 0) === 0) {
        continue;
      }
      const orphanRows = await db
        .table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: entityType })
        .whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`)
        .whereRaw(`payload ->> 'organization_package_record_id' IS NULL`)
        .count({ count: '*' })
        .first();
      const orphans = Number(orphanRows?.count ?? 0);
      if (orphans > 0 && !configuration.defaultClientId) {
        const blocked = await this.blockRecords(
          migrationJobId,
          entityType,
          (query) =>
            query
              .whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`)
              .whereRaw(`payload ->> 'organization_package_record_id' IS NULL`),
          {
            code: 'ORPHAN_NO_DEFAULT_CLIENT',
            message: 'Record has no organization and no default client is configured.',
          }
        );
        issues.push({
          severity: 'blocking',
          code: 'ORPHAN_NO_DEFAULT_CLIENT',
          message: `${orphans} ${entityType} record(s) have no organization; configure a default client to place them.`,
          entityType,
          recordCount: blocked.count,
          sampleRecordIds: blocked.sample,
        });
      }
    }

    return issues;
  }

  /** The client location model needs an address AMP treats as optional. Such
   * locations are left out (a client needs no location) and the rest imports;
   * appliers drop references to them. */
  private async checkLocationRequirements(migrationJobId: string): Promise<PreflightIssue[]> {
    const db = tenantDb(this.knex, this.tenant);
    const rows = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'locations' })
      .whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`)
      .where((query) => query
        .whereRaw("COALESCE(BTRIM(payload ->> 'address_line1'), '') = ''")
        .orWhereRaw("COALESCE(BTRIM(payload ->> 'city'), '') = ''")
        .orWhereRaw("COALESCE(BTRIM(payload ->> 'country_code'), '') !~ '^[A-Za-z]{2}$'"))
      .count({ count: '*' })
      .first();
    const count = Number(rows?.count ?? 0);
    if (count === 0) return [];
    const blocked = await this.blockRecords(
      migrationJobId,
      'locations',
      (query) => query
        .whereRaw(`planned_outcome IS DISTINCT FROM 'skipped'`)
        .where((sub) =>
          sub
            .whereRaw("COALESCE(BTRIM(payload ->> 'address_line1'), '') = ''")
            .orWhereRaw("COALESCE(BTRIM(payload ->> 'city'), '') = ''")
            .orWhereRaw("COALESCE(BTRIM(payload ->> 'country_code'), '') !~ '^[A-Za-z]{2}$'")
        ),
      {
        code: 'LOCATION_REQUIRED_ADDRESS_MISSING',
        message: 'Location requires address line 1, city, and a two-letter country code for the target location model.',
      }
    );
    return [{
      severity: 'warning',
      code: 'LOCATION_REQUIRED_ADDRESS_MISSING',
      message: `${count} location record(s) are missing target-required address fields and will not be imported.`,
      entityType: 'locations',
      recordCount: blocked.count,
      sampleRecordIds: blocked.sample,
    }];
  }

  private async blockReconciliationConflicts(
    migrationJobId: string,
    reconciliation: ReconciliationPlanResult
  ): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    const entityTypes = MIGRATION_PHASE_ORDER.filter((entityType) =>
      reconciliation.counts.byEntity[entityType]?.conflict
    );

    for (const entityType of entityTypes) {
      const conflictQuery = tenantDb(this.knex, this.tenant).table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: entityType, planned_outcome: 'conflict' });
      const tagCount = Number((await conflictQuery.clone().where('planned_match_key', 'asset_tag')
        .count({ count: '*' }).first())?.count ?? 0);
      const otherCount = (reconciliation.counts.byEntity[entityType]?.conflict ?? 0) - tagCount;

      if (tagCount > 0) {
        const blocked = await this.blockRecords(
          migrationJobId,
          entityType,
          (query) => query.where({ planned_outcome: 'conflict', planned_match_key: 'asset_tag' }),
          {
            code: 'ASSET_TAG_CONFLICT',
            message: 'Asset tag conflicts with an existing asset, tag claim, or another staged record.',
          }
        );
        issues.push({
          severity: 'blocking',
          code: 'ASSET_TAG_CONFLICT',
          message: `${blocked.count} ${entityType} record(s) have a conflicting asset tag; resolve them before applying.`,
          entityType,
          recordCount: blocked.count,
          sampleRecordIds: blocked.sample,
        });
      }

      if (otherCount > 0) {
        const blocked = await this.blockRecords(
          migrationJobId,
          entityType,
          (query) => query.where('planned_outcome', 'conflict').whereRaw('planned_match_key IS DISTINCT FROM ?', ['asset_tag']),
          {
            code: 'RECONCILIATION_CONFLICT',
            message: 'Record matches multiple existing records and must be resolved before applying.',
          }
        );
        issues.push({
          severity: 'blocking',
          code: 'RECONCILIATION_CONFLICT',
          message: `${blocked.count} ${entityType} record(s) have reconciliation conflicts; resolve them before applying.`,
          entityType,
          recordCount: blocked.count,
          sampleRecordIds: blocked.sample,
        });
      }
    }

    return issues;
  }


}

function hasPresentCustomValue(value: unknown): boolean {
  return value !== undefined && value !== null && (typeof value !== 'string' || value.trim().length > 0);
}

export { parseConfiguration } from '../types';
