import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { getAssetTypeBySlug } from '@alga-psa/assets/lib/assetTypeRegistry';
import { coerceAttributeValue, isBuiltinAssetTypeSlug } from '@alga-psa/assets/lib/assetTypeAttributes';
import { planCatalogPrices } from './catalogPricePlan';
import {
  MIGRATION_PHASE_ORDER,
  type MigrationJobConfiguration,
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

  async preflight(migrationJobId: string, reservationUpdatedAt?: unknown): Promise<PreflightResult> {
    // The catalog report and staging flags belong to the same reservation as
    // the final job state. Losing that reservation rolls them all back.
    return withTransaction(this.knex, (trx) =>
      new MigrationPlanner(trx, this.tenant).runPreflight(migrationJobId, reservationUpdatedAt));
  }

  private async runPreflight(migrationJobId: string, reservationUpdatedAt?: unknown): Promise<PreflightResult> {
    const db = tenantDb(this.knex, this.tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!job) {
      throw new Error(`Migration job ${migrationJobId} was not found in this tenant`);
    }
    const configuration = parseConfiguration(job.configuration);

    const stagedCounts = await this.stagedCountsByEntity(migrationJobId);
    const issues: PreflightIssue[] = [];

    await this.resetRecordBlocks(migrationJobId);

    if ((stagedCounts.tickets ?? 0) > 0) {
      issues.push(...(await this.checkTicketConfiguration(migrationJobId, configuration)));
    }
    if ((stagedCounts.assets ?? 0) > 0) {
      issues.push(...(await this.checkAssetConfiguration(migrationJobId, configuration)));
    }
    let serviceMatched = 0;
    if ((stagedCounts.services ?? 0) > 0 || (stagedCounts.catalog_prices ?? 0) > 0) {
      const priceChecks = await this.checkCatalogPriceConfiguration(migrationJobId, configuration, stagedCounts);
      issues.push(...priceChecks.issues);
      serviceMatched = priceChecks.servicesMatched;
    }
    let productSkuMatched = 0;
    if ((stagedCounts.products ?? 0) > 0 || (stagedCounts.vendor_products ?? 0) > 0) {
      const productChecks = await this.checkProductConfiguration(migrationJobId, configuration, stagedCounts);
      issues.push(...productChecks.issues);
      productSkuMatched = productChecks.skuMatchedCount;
    }
    issues.push(...(await this.checkLocationRequirements(migrationJobId)));
    issues.push(...(await this.checkOrphanPlacement(migrationJobId, configuration, stagedCounts)));

    const skipCounts = await this.identityMappedCounts(migrationJobId);
    const blockedCounts = await this.blockedCounts(migrationJobId);

    const plan: PreflightEntityPlan[] = MIGRATION_PHASE_ORDER.filter(
      (entityType) => (stagedCounts[entityType] ?? 0) > 0
    ).map((entityType) => {
      const staged = stagedCounts[entityType] ?? 0;
      // SKU-matched products are mapped to the existing product and left
      // unchanged (a skip), so they are not creates. Already identity-mapped
      // rows are excluded from skuMatchedCount, so nothing is counted twice.
      const skipped =
        (skipCounts[entityType] ?? 0) +
        (entityType === 'products' ? productSkuMatched : 0) +
        (entityType === 'services' ? serviceMatched : 0);
      const blocked = blockedCounts[entityType] ?? 0;
      return {
        entityType,
        stagedCount: staged,
        toSkipIdentityMapped: skipped,
        blocked,
        toCreate: Math.max(0, staged - skipped - blocked),
      };
    });

    const blocking = issues.filter((issue) => issue.severity === 'blocking');
    const state: PreflightResult['state'] = blocking.length > 0 ? 'blocked' : 'ready';
    const preflightedAt = await withTransaction(this.knex, async (trx) => {
      const tx = tenantDb(trx, this.tenant);
      let reservation = tx.table('migration_jobs').where({ migration_job_id: migrationJobId });
      if (reservationUpdatedAt !== undefined) {
        reservation = reservation.where({ state: 'preflighting', updated_at: reservationUpdatedAt });
      }
      const committed = await reservation.update({
        state: reservationUpdatedAt === undefined && ['applying', 'queued'].includes(job.state) ? job.state : state,
        preflighted_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      }).returning(trx.raw(`to_char(preflighted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as version`));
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
        summary: JSON.stringify({ state, issues, plan, preflightedAt: committed[0].version }),
      });
      return committed[0].version;
    });

    return { state, issues, plan, preflightedAt };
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
        targetFilter: (query) => query.where({ status_type: 'ticket' }),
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
      const matched = await validStaged()
        .where({ entity_type: 'products' })
        .whereRaw(`COALESCE(btrim(payload ->> 'sku'), '') <> ''`)
        .whereRaw(existingSku('migration_staged_records', 'sku'), [this.tenant])
        // Rows already identity-mapped (a re-run) are counted as skips already.
        .whereNotExists(function notMapped() {
          this.select(1)
            .from('migration_identity_mappings as m')
            .whereRaw('m.tenant = migration_staged_records.tenant')
            .whereRaw('m.namespace = migration_staged_records.namespace')
            .whereRaw('m.entity_type = migration_staged_records.entity_type')
            .whereRaw('m.source_record_id = migration_staged_records.source_record_id');
        })
        .orderBy('package_record_id')
        .select('package_record_id');
      skuMatchedCount = matched.length;
      if (matched.length > 0) {
        issues.push({
          severity: 'warning',
          code: 'PRODUCT_SKU_MATCHES_EXISTING',
          message: `${matched.length} product(s) match an existing product by SKU; they will be mapped to it and left unchanged, not created.`,
          entityType: 'products',
          recordCount: matched.length,
          sampleRecordIds: matched.slice(0, SAMPLE_LIMIT).map((row: { package_record_id: string }) => row.package_record_id),
        });
      }

      const unmatchedRow = await validStaged()
        .where({ entity_type: 'products' })
        .whereRaw(`NOT (COALESCE(btrim(payload ->> 'sku'), '') <> '' AND ${existingSku('migration_staged_records', 'sku')})`, [this.tenant])
        .count({ count: '*' })
        .first();
      const toCreate = Number(unmatchedRow?.count ?? 0);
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
    // will be created (not SKU-matched) needs one for cost, plus one for the
    // price when it has a price. Flag exactly those rows.
    const needsTenantCurrency = await validStaged()
      .whereIn('entity_type', ['products', 'vendor_products'])
      .where((query) =>
        query
          .where((q) => q.where({ entity_type: 'vendor_products' }).whereRaw(`payload ->> 'cost_currency' IS NULL`))
          .orWhere((q) =>
            q
              .where({ entity_type: 'products' })
              .whereRaw(`NOT (COALESCE(btrim(payload ->> 'sku'), '') <> '' AND ${existingSku('migration_staged_records', 'sku')})`, [this.tenant])
              .where((qq) =>
                qq
                  .whereRaw(`payload ->> 'cost_currency' IS NULL`)
                  .orWhereRaw(`payload ->> 'price_minor' IS NOT NULL AND payload ->> 'price_currency' IS NULL`)
              )
          )
      )
      .first();
    if (needsTenantCurrency) {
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

  private async identityMappedCounts(
    migrationJobId: string
  ): Promise<Partial<Record<AmpEntityType, number>>> {
    const rows = await this.knex
      .table('migration_staged_records as s')
      .join('migration_identity_mappings as m', function join() {
        this.on('m.tenant', 's.tenant')
          .andOn('m.namespace', 's.namespace')
          .andOn('m.entity_type', 's.entity_type')
          .andOn('m.source_record_id', 's.source_record_id');
      })
      .where('s.tenant', this.tenant)
      .where('s.migration_job_id', migrationJobId)
      .groupBy('s.entity_type')
      .select('s.entity_type')
      .count({ count: '*' });
    return Object.fromEntries(rows.map((row) => [row.entity_type, Number(row.count)]));
  }

  private async blockedCounts(
    migrationJobId: string
  ): Promise<Partial<Record<AmpEntityType, number>>> {
    const db = tenantDb(this.knex, this.tenant);
    const rows = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, validation_state: 'blocked' })
      .groupBy('entity_type')
      .select('entity_type')
      .count({ count: '*' });
    return Object.fromEntries(rows.map((row) => [row.entity_type, Number(row.count)]));
  }
}

function hasPresentCustomValue(value: unknown): boolean {
  return value !== undefined && value !== null && (typeof value !== 'string' || value.trim().length > 0);
}

export function parseConfiguration(raw: unknown): MigrationJobConfiguration {
  if (raw === null || raw === undefined) {
    return {};
  }
  if (typeof raw === 'string') {
    return JSON.parse(raw) as MigrationJobConfiguration;
  }
  return raw as MigrationJobConfiguration;
}
