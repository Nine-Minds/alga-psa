import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { predictHistoryIssues } from './historyPlanning';
import { validateTicketBoardConfiguration } from './ticketBoardConfiguration';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { getAssetTypeBySlug } from '@alga-psa/assets/lib/assetTypeRegistry';
import { coerceAttributeValue, isBuiltinAssetTypeSlug } from '@alga-psa/assets/lib/assetTypeAttributes';
import { isLicensedUserType } from '@alga-psa/types';
import {
  computeReconciliationPlan,
  persistReconciliationDecisions,
  type ReconciliationPlanResult,
} from './reconciliation';
import {
  MIGRATION_PHASE_ORDER,
  parseConfiguration,
  type MigrationJobConfiguration,
  type PreflightCarriedSummary,
  type PreflightEntityPlan,
  type PreflightIssue,
  type PreflightResult,
} from './types';

const SAMPLE_LIMIT = 20;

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

  async preflight(migrationJobId: string, options: { applying?: boolean } = {}): Promise<PreflightResult> {
    const db = tenantDb(this.knex, this.tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!job) {
      throw new Error(`Migration job ${migrationJobId} was not found in this tenant`);
    }
    const configuration = parseConfiguration(job.configuration);

    const stagedCounts = await this.stagedCountsByEntity(migrationJobId);
    const issues: PreflightIssue[] = [];

    await this.resetRecordBlocks(migrationJobId);
    const reconciliation = await computeReconciliationPlan(
      this.knex,
      this.tenant,
      migrationJobId,
      configuration
    );

    if ((stagedCounts.tickets ?? 0) > 0) {
      issues.push(...(await this.checkTicketConfiguration(migrationJobId, configuration)));
    }
    if ((stagedCounts.assets ?? 0) > 0) {
      issues.push(...(await this.checkAssetConfiguration(migrationJobId, configuration)));
    }
    if ((stagedCounts.checkouts ?? 0) > 0) {
      issues.push(...(await this.checkCheckoutConfiguration(migrationJobId, configuration)));
    }
    if ((stagedCounts.products ?? 0) > 0 || (stagedCounts.vendor_products ?? 0) > 0) {
      const productChecks = await this.checkProductConfiguration(
        migrationJobId,
        configuration,
        stagedCounts,
        reconciliation
      );
      issues.push(...productChecks.issues);
    }
    issues.push(...(await this.checkLocationRequirements(migrationJobId)));
    issues.push(...(await this.checkOrphanPlacement(migrationJobId, configuration, stagedCounts)));
    issues.push(...(await this.blockReconciliationConflicts(migrationJobId, reconciliation)));

    const carried = await this.summarizeCarriedHistory(migrationJobId, stagedCounts);
    issues.push(...(await this.checkCarriedDates(migrationJobId, stagedCounts, configuration)));

    const blockedIds = await this.blockedRecordIds(migrationJobId);

    const plan: PreflightEntityPlan[] = MIGRATION_PHASE_ORDER.filter(
      (entityType) => (stagedCounts[entityType] ?? 0) > 0
    ).map((entityType) => {
      const staged = stagedCounts[entityType] ?? 0;
      const entityDecisions = reconciliation.decisionsByEntity.get(entityType) ?? [];
      let toCreate = 0;
      let matched = 0;
      let toSkipIdentityMapped = 0;
      let conflicts = 0;
      let blocked = 0;

      for (const decision of entityDecisions) {
        if (decision.outcome === 'conflict') {
          conflicts += 1;
        }
        if (blockedIds.has(decision.migrationStagedRecordId)) {
          blocked += 1;
          continue;
        }
        if (entityType === 'products' && decision.outcome === 'matched' && decision.matchKey === 'sku') {
          // SKU-matched products are mapped to the existing product and left
          // unchanged (a skip), so they are counted once as skips, not matched.
          toSkipIdentityMapped += 1;
        } else if (decision.outcome === 'skipped') {
          toSkipIdentityMapped += 1;
        } else if (decision.outcome === 'matched') {
          matched += 1;
        } else {
          toCreate += 1;
        }
      }

      return {
        entityType,
        stagedCount: staged,
        toCreate,
        matched,
        toSkipIdentityMapped,
        conflicts,
        blocked,
      };
    });

    const blocking = issues.filter((issue) => issue.severity === 'blocking');
    const state: PreflightResult['state'] = blocking.length > 0 ? 'blocked' : 'ready';
    const preflightedAt = new Date().toISOString();

    await withTransaction(this.knex, async (trx) => {
      const tx = tenantDb(trx, this.tenant);
      await persistReconciliationDecisions(trx, this.tenant, migrationJobId, reconciliation.decisions);
      await tx.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
        ...(options.applying ? {} : { state }),
        planned_outcome_counts: JSON.stringify(reconciliation.counts),
        preflighted_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
      await tx
        .table('migration_reports')
        .where({ migration_job_id: migrationJobId, report_type: 'preflight' })
        .delete();
      await tx.table('migration_reports').insert({
        tenant: this.tenant,
        migration_job_id: migrationJobId,
        report_type: 'preflight',
        summary: JSON.stringify({ state, issues, plan, ...(carried ? { carried } : {}), preflightedAt }),
      });
    });

    return { state, issues, plan, ...(carried ? { carried } : {}), preflightedAt };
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
    const tickets = await db.table('migration_staged_records as s')
      .leftJoin('migration_identity_mappings as m', function () {
        this.on('m.tenant', 's.tenant').andOn('m.namespace', 's.namespace')
          .andOn('m.entity_type', 's.entity_type').andOn('m.source_record_id', 's.source_record_id');
      })
      .leftJoin('tickets as t', function () {
        this.on('t.tenant', 's.tenant').andOn('t.ticket_id', 'm.target_entity_id');
      })
      .where({ 's.migration_job_id': migrationJobId, 's.entity_type': 'tickets' })
      .select('s.package_record_id', 's.payload', this.knex.raw('t.entered_at::text as "existingEnteredAt"'));
    const comments = await db.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'ticket_comments' })
      .select('package_record_id', 'payload');
    const statuses = await db.table('statuses').where({ status_type: 'ticket' }).select('status_id', 'is_closed');
    const boardDefaultStatusId = configuration.tickets?.boardId
      ? await withTransaction(this.knex, (trx) => TicketModel.getDefaultStatusId(this.tenant, trx, configuration.tickets!.boardId))
      : null;
    return predictHistoryIssues(tickets, comments, configuration.tickets,
      new Map(statuses.map((status) => [status.status_id, status.is_closed === true])), new Date(), boardDefaultStatusId);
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
    const base = () =>
      where(
        db
          .table('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: entityType })
      );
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
    field: string
  ): Promise<string[]> {
    const db = tenantDb(this.knex, this.tenant);
    const rows = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: entityType })
      .whereRaw(`payload ->> ? IS NOT NULL`, [field])
      .distinct(this.knex.raw(`payload ->> ? AS value`, [field]));
    return rows.map((row: { value: string }) => row.value);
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

    const names = await this.distinctPayloadValues(migrationJobId, 'assets', 'asset_type_name');
    const unmapped = names.filter((name) => !Object.prototype.hasOwnProperty.call(assetConfig.assetTypeMapping, name) || !assetConfig.assetTypeMapping[name]);
    if (unmapped.length > 0) {
      const blocked = await this.blockRecords(
        migrationJobId,
        'assets',
        (query) => query.whereRaw(`payload ->> 'asset_type_name' = ANY(?)`, [unmapped]),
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

    const db = tenantDb(this.knex, this.tenant);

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
   * Dry-run checks for products and vendor price lists. Read-only apart from
   * marking records blocked: SKU matches are reported (never created), the
   * service type needed for NEW products is validated, and money without a
   * currency requires a configured tenant currency.
   */
  private async checkProductConfiguration(
    migrationJobId: string,
    configuration: MigrationJobConfiguration,
    stagedCounts: Partial<Record<AmpEntityType, number>>,
    reconciliation: ReconciliationPlanResult
  ): Promise<{ issues: PreflightIssue[]; skuMatchedCount: number }> {
    const issues: PreflightIssue[] = [];
    let skuMatchedCount = 0;
    const db = tenantDb(this.knex, this.tenant);
    const staged = () => db.table('migration_staged_records').where({ migration_job_id: migrationJobId });
    // payloadKey is a fixed literal (never user data). The payload side is
    // trimmed like normalizeProductSku (JS String.trim: any whitespace); the
    // catalog side is btrim'd exactly as findProductBySkuCore does.
    const existingSku = (alias: string, payloadKey: 'sku' | 'product_sku') =>
      `EXISTS (SELECT 1 FROM service_catalog sc WHERE sc.tenant = ? AND sc.item_kind = 'product' AND btrim(sc.sku) = regexp_replace(${alias}.payload ->> '${payloadKey}', '^[[:space:]]+|[[:space:]]+$', '', 'g'))`;

    const productDecisions = reconciliation.decisionsByEntity.get('products') ?? [];
    const productsToCreate = productDecisions.filter(
      (decision) => decision.outcome !== 'matched' && decision.outcome !== 'skipped'
    );

    if ((stagedCounts.products ?? 0) > 0) {
      const matched = productDecisions.filter(
        (decision) => decision.outcome === 'matched' && decision.matchKey === 'sku'
      );
      skuMatchedCount = matched.length;
      if (matched.length > 0) {
        issues.push({
          severity: 'warning',
          code: 'PRODUCT_SKU_MATCHES_EXISTING',
          message: `${matched.length} product(s) match an existing product by SKU; they will be mapped to it and left unchanged, not created.`,
          entityType: 'products',
          recordCount: matched.length,
          sampleRecordIds: matched.slice(0, SAMPLE_LIMIT).map((decision) => decision.packageRecordId),
        });
      }

      const toCreate = productsToCreate.length;
      const serviceTypeId = configuration.products?.serviceTypeId;
      if (toCreate > 0 && !serviceTypeId) {
        issues.push({
          severity: 'blocking',
          code: 'CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED',
          message: `${toCreate} new product(s) need a service type; choose one in Configure.`,
          entityType: 'products',
        });
      } else if (serviceTypeId) {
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

    if ((stagedCounts.vendor_products ?? 0) > 0) {
      // A SKU-only offer must resolve to an existing product or to a staged one.
      const unresolved = await this.blockRecords(
        migrationJobId,
        'vendor_products',
        (query) =>
          query
            .whereRaw(`payload ->> 'product_package_record_id' IS NULL`)
            .whereRaw(
              `NOT (${existingSku('migration_staged_records', 'product_sku')} OR EXISTS (
                SELECT 1 FROM migration_staged_records p
                WHERE p.tenant = migration_staged_records.tenant
                  AND p.migration_job_id = migration_staged_records.migration_job_id
                  AND p.entity_type = 'products'
                  AND btrim(p.payload ->> 'sku') = btrim(migration_staged_records.payload ->> 'product_sku')))`,
              [this.tenant]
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
    const productNeedsTenantCurrency = productsToCreate.some(
      (decision) =>
        decision.payload.cost_currency == null ||
        (decision.payload.price_minor != null && decision.payload.price_currency == null)
    );
    const vendorProductNeedsTenantCurrency =
      !productNeedsTenantCurrency && (stagedCounts.vendor_products ?? 0) > 0
        ? Boolean(
            await staged()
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

  private async checkCheckoutConfiguration(
    migrationJobId: string,
    configuration: MigrationJobConfiguration
  ): Promise<PreflightIssue[]> {
    const issues: PreflightIssue[] = [];
    const db = tenantDb(this.knex, this.tenant);
    const userMapping = configuration.checkouts?.userMapping ?? {};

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
    for (const user of users) {
      if (user.is_inactive !== false) continue;
      if (!isLicensedUserType(user.user_type)) continue;
      activeMspUsersById.set(user.user_id, { user_id: user.user_id });
      const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
      if (email && !activeMspUsersByEmail.has(email)) activeMspUsersByEmail.set(email, user.user_id);
      const username = typeof user.username === 'string' ? user.username.trim().toLowerCase() : '';
      if (username && !activeMspUsersByUsername.has(username)) activeMspUsersByUsername.set(username, user.user_id);
    }

    for (const [sourceKey, targetUserId] of Object.entries(userMapping)) {
      if (!targetUserId) continue;
      if (!activeMspUsersById.has(targetUserId)) {
        issues.push({
          severity: 'blocking',
          code: 'CONFIG_CHECKOUT_USER_INVALID',
          message: `Mapped MSP user for "${sourceKey}" is missing, inactive, or not a licensed MSP user.`,
          entityType: 'checkouts',
        });
      }
    }

    const openUserCheckouts = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'checkouts' })
      .whereRaw(`payload ->> 'holder_kind' = 'user'`)
      .whereRaw(`COALESCE(payload ->> 'is_open', '1') <> '0'`)
      .whereRaw(`payload ->> 'checked_in_at' IS NULL`)
      .select<{ package_record_id: string; payload: unknown }[]>('package_record_id', 'payload');

    const unresolvedIds: string[] = [];
    for (const row of openUserCheckouts) {
      const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as Record<string, unknown>;
      const email = typeof payload.holder_user_email === 'string' ? payload.holder_user_email.trim().toLowerCase() : '';
      const extId = typeof payload.holder_external_identifier === 'string' ? payload.holder_external_identifier.trim() : '';
      const extLower = extId.toLowerCase();
      const mapped =
        (email && userMapping[email]) ||
        (extId && userMapping[extId]) ||
        (typeof payload.holder_user_email === 'string' && userMapping[payload.holder_user_email.trim()]) ||
        null;
      const resolved =
        (mapped && activeMspUsersById.has(mapped) ? mapped : null) ||
        (email ? activeMspUsersByEmail.get(email) ?? null : null) ||
        (extLower ? activeMspUsersByUsername.get(extLower) ?? null : null);
      if (!resolved) {
        unresolvedIds.push(row.package_record_id);
      }
    }

    if (unresolvedIds.length > 0) {
      const blocked = await this.blockRecords(
        migrationJobId,
        'checkouts',
        (query) => query.whereIn('package_record_id', unresolvedIds),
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

    return issues;
  }

  private async checkOrphanPlacement(
    migrationJobId: string,
    configuration: MigrationJobConfiguration,
    stagedCounts: Partial<Record<AmpEntityType, number>>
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

    for (const entityType of ['contacts', 'assets'] as const) {
      if ((stagedCounts[entityType] ?? 0) === 0) {
        continue;
      }
      const orphanRows = await db
        .table('migration_staged_records')
        .where({ migration_job_id: migrationJobId, entity_type: entityType })
        .whereRaw(`payload ->> 'organization_package_record_id' IS NULL`)
        .count({ count: '*' })
        .first();
      const orphans = Number(orphanRows?.count ?? 0);
      if (orphans > 0 && !configuration.defaultClientId) {
        const blocked = await this.blockRecords(
          migrationJobId,
          entityType,
          (query) => query.whereRaw(`payload ->> 'organization_package_record_id' IS NULL`),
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

  /** Locations are created through the client domain model, whose address
   * invariant is stricter than AMP's portable optional address fields. Flag
   * incompatible records during dry-run rather than failing an apply batch. */
  private async checkLocationRequirements(migrationJobId: string): Promise<PreflightIssue[]> {
    const db = tenantDb(this.knex, this.tenant);
    const rows = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'locations' })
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
        .whereRaw("COALESCE(BTRIM(payload ->> 'address_line1'), '') = ''")
        .orWhereRaw("COALESCE(BTRIM(payload ->> 'city'), '') = ''")
        .orWhereRaw("COALESCE(BTRIM(payload ->> 'country_code'), '') !~ '^[A-Za-z]{2}$'"),
      {
        code: 'LOCATION_REQUIRED_ADDRESS_MISSING',
        message: 'Location requires address line 1, city, and a two-letter country code for the target location model.',
      }
    );
    return [{
      severity: 'blocking',
      code: 'LOCATION_REQUIRED_ADDRESS_MISSING',
      message: `${count} location record(s) are missing target-required address fields.`,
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
      reconciliation.decisionsByEntity.has(entityType)
    );

    for (const entityType of entityTypes) {
      const conflicts = (reconciliation.decisionsByEntity.get(entityType) ?? []).filter(
        (decision) => decision.outcome === 'conflict'
      );
      if (conflicts.length === 0) continue;

      const assetTagConflictIds = conflicts
        .filter((decision) => decision.matchKey === 'asset_tag')
        .map((decision) => decision.migrationStagedRecordId);
      const otherConflictIds = conflicts
        .filter((decision) => decision.matchKey !== 'asset_tag')
        .map((decision) => decision.migrationStagedRecordId);

      if (assetTagConflictIds.length > 0) {
        const blocked = await this.blockRecords(
          migrationJobId,
          entityType,
          (query) => query.whereIn('migration_staged_record_id', assetTagConflictIds),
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

      if (otherConflictIds.length > 0) {
        const blocked = await this.blockRecords(
          migrationJobId,
          entityType,
          (query) => query.whereIn('migration_staged_record_id', otherConflictIds),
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

  private async blockedRecordIds(migrationJobId: string): Promise<Set<string>> {
    const db = tenantDb(this.knex, this.tenant);
    const rows = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, validation_state: 'blocked' })
      .select('migration_staged_record_id');
    return new Set(rows.map((row: { migration_staged_record_id: string }) => row.migration_staged_record_id));
  }
}

function hasPresentCustomValue(value: unknown): boolean {
  return value !== undefined && value !== null && (typeof value !== 'string' || value.trim().length > 0);
}

export { parseConfiguration } from './types';
