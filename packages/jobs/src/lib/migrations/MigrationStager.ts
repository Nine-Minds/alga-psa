import { readFileSync } from 'node:fs';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { AMP_BILLING_TABLES, AMP_ENTITY_TABLES, AMP_OPTIONAL_DOMAIN_TABLES, AMP_WORKSPACE_TABLES, type AmpEntityType } from '@alga-psa/migration-spec';
import {
  AmpSqliteReader,
  validateAmpPackage,
  type AmpDiagnostic,
  type AmpValidationResult,
} from '@alga-psa/migration-sdk';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { isExternalPsaSource } from './sourceTypes';
import { EXCLUSION_REPORT_PREFIX, parsePullOptionsRecord, migrationPhaseFor, migrationTargetPolicies } from './types';
import { assertWorkspacePackageBinding, workspacePackageDigest } from './workspaceProvenance';

const STAGING_BATCH_SIZE = 500;

export interface StagingResult {
  validation: AmpValidationResult;
  stagedCounts: Partial<Record<AmpEntityType, number>>;
  /** True when validation produced blocking diagnostics; nothing was staged. */
  rejected: boolean;
}

/**
 * Copies allowlisted package rows into Postgres staging. The package is fully
 * validated first; an invalid package stages nothing and the job is rejected.
 * After staging, retries and application read Postgres — never the file — so
 * they are deterministic even if object storage is briefly unavailable.
 */
export class MigrationStager {
  constructor(
    private readonly knex: Knex,
    private readonly tenant: string
  ) {}

  /**
   * Checks the same allowlisted tables that staging reads. Upload routes call
   * this before persisting either a file or a migration job, so an otherwise
   * valid but empty package cannot leave cleanup work behind.
   */
  static hasImportableRecords(packagePath: string): boolean {
    const reader = new AmpSqliteReader(packagePath);
    try {
      const presentTables = reader.tableNames();
      return AMP_ENTITY_TABLES.some((entityType) => {
        if (!presentTables.includes(entityType)) {
          return false;
        }
        return !reader.readRows(entityType, 1).next().done;
      });
    } finally {
      reader.close();
    }
  }

  /** Preparation passes its thread's result for this same local file. */
  async stage(migrationJobId: string, packagePath: string, validated?: AmpValidationResult): Promise<StagingResult> {
    const validation = validated ?? validateAmpPackage(packagePath);
    const stagedCounts: Partial<Record<AmpEntityType, number>> = {};

    if (!validation.valid || !validation.manifest) {
      await withTransaction(this.knex, async (trx) => {
        const db = tenantDb(trx, this.tenant);
        await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
          state: 'rejected',
          error: summarizeDiagnostics(validation.diagnostics, validation.diagnosticCount),
          manifest: validation.manifest ? JSON.stringify(validation.manifest) : null,
          planned_outcome_counts: null,
          updated_at: trx.fn.now(),
        });
        // Keep the full diagnostics retrievable after the upload response is
        // gone; a rejected job must stay explainable from its detail view.
        await db
          .table('migration_reports')
          .where({ migration_job_id: migrationJobId })
          .where(q => q.where('report_type', 'inspection').orWhere('report_type', 'like', `${EXCLUSION_REPORT_PREFIX}%`))
          .delete();
        await db.table('migration_reports').insert({
          tenant: this.tenant,
          migration_job_id: migrationJobId,
          report_type: 'inspection',
          summary: JSON.stringify({ diagnostics: validation.diagnostics, diagnosticCount: validation.diagnosticCount }),
        });
      });
      return { validation, stagedCounts, rejected: true };
    }

    const manifest = validation.manifest;
    const digest = await workspacePackageDigest(packagePath);
    const reader = new AmpSqliteReader(packagePath);
    try {
      await withTransaction(this.knex, async (trx) => {
        const db = tenantDb(trx, this.tenant);

        const job = await db
          .table('migration_jobs')
          .where({ migration_job_id: migrationJobId })
          .first();
        if (!job) {
          throw new Error(`Migration job ${migrationJobId} was not found in this tenant`);
        }

        assertWorkspacePackageBinding(job, this.tenant, digest, manifest);

        const excluded = new Set(parsePullOptionsRecord(job.pull_options)?.excludeRecordTypes);
        // A price is a second projection of a ConnectWise product or an
        // expanded MSP Manager service rate. Neither has a separate switch.
        if ((manifest.source_system === 'connectwise-psa' && excluded.has('products'))
          || (manifest.source_system === 'nable-msp-manager' && excluded.has('contracts'))) {
          excluded.add('catalog_prices');
        }
        // HaloPSA items also carry the supplier offers.
        if (manifest.source_system === 'halopsa' && excluded.has('products')) {
          excluded.add('catalog_prices');
          excluded.add('vendor_products');
        }
        // The review named the records of a type this installation does not have; the package keeps them.
        if (migrationTargetPolicies(job)?.transfer) {
          for (const entity of AMP_OPTIONAL_DOMAIN_TABLES) if (validation.rowCounts[entity] && !await trx.schema.hasTable(WORKSPACE_MAPPING[entity].table)) excluded.add(entity);
        }
        const workspace = AMP_WORKSPACE_TABLES.some(entity => entity !== 'services' && !AMP_BILLING_TABLES.includes(entity) && (validation.rowCounts[entity] ?? 0) > 0) || (validation.rowCounts.attachments ?? 0) > 0;
        if (workspace && !migrationTargetPolicies(job)) {
          throw new Error('Full workspace AMP import requires a fresh installation target with all safety policies');
        }

        await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`amp-stage:${this.tenant}:${migrationJobId}`]);

        await db.table('migration_staged_attachments').where({ migration_job_id: migrationJobId }).delete();
        // Only the bytes of ordinary attachments are staged. A protected file's bytes stay in the
        // package: nothing here may make them readable, so they never reach the database.
        const presentTables = reader.tableNames();
        const staging = new Set(presentTables.includes('attachments') ? reader.allRows('attachments').map(row => String(row.sha256)) : []);
        for (const sha256 of reader.attachmentDigests().filter(digest => staging.has(digest))) {
          const content = readFileSync(reader.attachmentPath(sha256)!);
          await db.table('migration_staged_attachments').insert({ tenant: this.tenant, migration_job_id: migrationJobId, sha256, size: content.length, content });
        }
        // The manifest commits atomically with staging. The binding above proves
        // identical bytes on resume. Refresh expired blobs, but keep record IDs
        // and their cascading attempt history intact.
        if (migrationTargetPolicies(job)?.transfer && job.manifest) {
          Object.assign(stagedCounts, migrationTargetPolicies(job)?.transfer?.counts);
          return;
        }
        await db.table('migration_staged_records').where({ migration_job_id: migrationJobId }).delete();
        await db.table('migration_job_entities').where({ migration_job_id: migrationJobId }).delete();

        const attachmentIndex = new Map<string, Record<string, unknown>>();
        // Attachments owned by something other than a file each need a synthetic
        // file row written for them below, so they are counted here: the
        // validator counts entity tables only, and `attachments` is not one.
        let directAttachments = 0;
        for (const attachment of reader.allRows('attachments')) {
          // Native files are regular ledger entities; their binary payload is a separate, verified index.
          if (attachment.entity_type === 'files') {
            const key = String(attachment.entity_package_record_id);
            if (attachmentIndex.has(key)) throw new Error('A file must own exactly one attachment');
            attachmentIndex.set(key, attachment);
          } else directAttachments += 1;
        }
        for (const entityType of AMP_ENTITY_TABLES) {
          if (excluded.has(entityType)) continue;
          // A package whose documents all hang off tickets, comments or projects
          // carries no native file row at all; its files phase exists for the
          // synthetic rows alone.
          const syntheticFiles = entityType === 'files' && directAttachments > 0;
          if (!syntheticFiles && (!presentTables.includes(entityType) ||
            (entityType !== 'services' && !validation.rowCounts[entityType] && (AMP_WORKSPACE_TABLES as readonly string[]).includes(entityType)))) {
            continue;
          }
          let staged = 0;
          let batch: Record<string, unknown>[] = [];

          const flush = async () => {
            if (batch.length === 0) {
              return;
            }
            await db.table('migration_staged_records').insert(
              batch.map((row) => ({
                tenant: this.tenant,
                migration_job_id: migrationJobId,
                entity_type: entityType,
                package_record_id: String(row.package_record_id),
                source_record_id: String(row.source_record_id),
                namespace: String(row.external_identifier_namespace),
                payload: JSON.stringify(entityType === 'files' ? { ...row, attachment: row.attachment ?? attachmentIndex.get(String(row.package_record_id)) } : row),
                custom_field_values: JSON.stringify({}),
                source_created_at: (row.created_at as string | null) ?? null,
                source_updated_at: (row.updated_at as string | null) ?? null,
                validation_state: 'valid',
                validation_errors: '[]',
              }))
            );
            const links = batch.filter(row => row.attachmentOwner != null);
            if (links.length) await db.table('migration_staged_records').insert(links.map(row => ({
              tenant: this.tenant, migration_job_id: migrationJobId, entity_type: 'attachment_links',
              package_record_id: `attachment-owner:${row.package_record_id}`, source_record_id: String(row.source_record_id), namespace: String(row.external_identifier_namespace),
              payload: JSON.stringify({ ...row, file_package_record_id: row.package_record_id }), custom_field_values: '{}', validation_state: 'valid', validation_errors: '[]',
            })));
            staged += batch.length;
            batch = [];
          };

          if (entityType === 'files') {
            for (const attachment of reader.allRows('attachments').filter(row => row.entity_type !== 'files')) {
              batch.push({ package_record_id: `attachment-file:${attachment.package_record_id}`, source_record_id: `attachment:${attachment.package_record_id}`,
                external_identifier_namespace: `amp:${manifest.package_id}`, name: attachment.file_name ?? 'attachment', media_type: attachment.media_type ?? 'application/octet-stream', size: attachment.size,
                attachment, attachmentOwner: { entityType: attachment.entity_type, packageRecordId: attachment.entity_package_record_id } });
              if (batch.length >= STAGING_BATCH_SIZE) await flush();
            }
          }
          for (const row of presentTables.includes(entityType) ? reader.readRows(entityType, STAGING_BATCH_SIZE) : []) {
            batch.push(row);
            if (batch.length >= STAGING_BATCH_SIZE) {
              await flush();
            }
          }
          await flush();

          stagedCounts[entityType] = staged;
          await db.table('migration_job_entities').insert({
            tenant: this.tenant,
            migration_job_id: migrationJobId,
            entity_type: entityType,
            phase: migrationPhaseFor(entityType),
            state: 'pending',
            planned_count: staged,
          });
        }

        if (presentTables.includes('custom_field_values')) {
          const grouped = new Map<string, { entityType: string; packageRecordId: string; fields: Record<string, unknown> }>();
          for (const row of reader.readRows('custom_field_values', STAGING_BATCH_SIZE)) {
            const entityType = String(row.entity_type);
            if (excluded.has(entityType)) continue;
            const packageRecordId = String(row.entity_package_record_id);
            const key = `${entityType}\0${packageRecordId}`;
            let item = grouped.get(key);
            if (!item) {
              item = { entityType, packageRecordId, fields: Object.create(null) as Record<string, unknown> };
              grouped.set(key, item);
            }
            item.fields[String(row.field_name)] = JSON.parse(String(row.value_json));
            if (grouped.size >= STAGING_BATCH_SIZE) {
              await flushCustomFields(grouped, trx, migrationJobId, this.tenant);
            }
          }
          await flushCustomFields(grouped, trx, migrationJobId, this.tenant);
        }

        // Attachment inventories can dwarf the rest of the inspection. Keep
        // large external lists in ordered pages and the count in the summary.
        const report = { tenant: this.tenant, migration_job_id: migrationJobId };
        await db.table('migration_reports').where({ migration_job_id: migrationJobId })
          .where(q => q.where('report_type', 'inspection').orWhere('report_type', 'like', `${EXCLUSION_REPORT_PREFIX}%`)).delete();
        const exclusions: Record<string, unknown>[] = [];
        let exclusionPages = 0;
        let attachmentExclusionCount = 0;
        const flushPage = async () => {
          await db.table('migration_reports').insert({
            ...report, report_type: `${EXCLUSION_REPORT_PREFIX}${exclusionPages}`,
            summary: JSON.stringify({ exclusions }),
          });
          exclusionPages++;
          exclusions.length = 0;
        };
        if (presentTables.includes('exclusions')) {
          const paged = isExternalPsaSource(manifest.source_system) && reader.rowCount('exclusions') > STAGING_BATCH_SIZE;
          for (const row of reader.readRows('exclusions')) {
            if (row.reason === 'attachment_unreadable') {
              if (excluded.has('attachments')) continue;
              attachmentExclusionCount++;
            }
            exclusions.push(row);
            if (paged && exclusions.length === STAGING_BATCH_SIZE) await flushPage();
          }
          if (paged && exclusions.length) await flushPage();
        }
        const protectedFileCount = presentTables.includes('protected_files') ? reader.rowCount('protected_files') : 0;
        await db.table('migration_reports').insert({ ...report, report_type: 'inspection',
          summary: JSON.stringify({ diagnostics: validation.diagnostics, exclusions, exclusionPages, attachmentExclusionCount,
            ...(protectedFileCount ? { protectedFileCount } : {}) }) });
        await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
          state: 'needs_configuration',
          package_id: manifest.package_id,
          format_version: manifest.format_version,
          producer_name: manifest.producer_name,
          producer_version: manifest.producer_version,
          source_system: manifest.source_system,
          manifest: JSON.stringify(manifest),
          planned_outcome_counts: null,
          error: null,
          updated_at: trx.fn.now(),
        });
      });
    } finally {
      reader.close();
    }

    return { validation, stagedCounts, rejected: false };
  }
}

async function flushCustomFields(
  grouped: Map<string, { entityType: string; packageRecordId: string; fields: Record<string, unknown> }>,
  trx: Knex.Transaction,
  migrationJobId: string,
  tenant: string
): Promise<void> {
  if (grouped.size === 0) return;
  const items = [...grouped.values()];
  const tuples = items.map(() => '(?::text, ?::text, ?::jsonb)').join(', ');
  const bindings = items.flatMap((item) => [item.entityType, item.packageRecordId, JSON.stringify(item.fields)]);
  await trx.raw(
    `UPDATE migration_staged_records AS s
     SET custom_field_values = s.custom_field_values || v.fields
     FROM (VALUES ${tuples}) AS v(entity_type, package_record_id, fields)
     WHERE s.tenant = ? AND s.migration_job_id = ?
       AND s.entity_type = v.entity_type AND s.package_record_id = v.package_record_id`,
    [...bindings, tenant, migrationJobId]
  );
  grouped.clear();
}

function summarizeDiagnostics(diagnostics: AmpDiagnostic[], diagnosticCount = diagnostics.length): string {
  const head = diagnostics.slice(0, 5).map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`);
  const remainder = diagnosticCount - head.length;
  return remainder > 0 ? `${head.join(' | ')} (+${remainder} more)` : head.join(' | ');
}
