import { readFileSync } from 'node:fs';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { AMP_ENTITY_TABLES, AMP_WORKSPACE_TABLES, type AmpEntityType } from '@alga-psa/migration-spec';
import {
  AmpSqliteReader,
  validateAmpPackage,
  type AmpDiagnostic,
  type AmpValidationResult,
} from '@alga-psa/migration-sdk';
import { packageDigest } from '@alga-psa/jobs/lib/migrations/packageFile';
import { migrationPhaseFor, migrationTargetPolicies } from './types';

const STAGING_BATCH_SIZE = 500;

export interface StagingResult {
  validation: AmpValidationResult;
  stagedCounts: Partial<Record<AmpEntityType, number>>;
  /** True when validation produced blocking diagnostics; nothing was staged. */
  rejected: boolean;
}

/**
 * A validation result produced elsewhere, with the package it describes.
 *
 * `migration_prepare` validates in its worker thread, so staging would
 * otherwise scan the whole package a second time on the main thread — 88 µs per
 * row, enough on its own to miss a liveness probe. Passing the result instead
 * is only safe if it provably belongs to these bytes, which is what the digest
 * is for: staging re-reads the file, and a mismatch refuses rather than stages.
 */
export interface TrustedValidation {
  validation: AmpValidationResult;
  /** sha256 the package had when that result was produced. */
  packageSha256: string;
}

/** Thrown when a trusted validation result does not belong to the stored package. */
export class PackageChecksumMismatchError extends Error {
  constructor(expected: string, actual: string) {
    super(`The stored package hashes to ${actual} but its validation ran against ${expected}`);
    this.name = 'PackageChecksumMismatchError';
  }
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

  /**
   * The handed-over validation result, once the package it describes is proven
   * to be the one on disk. Never falls back to validating here: a mismatch is a
   * refusal, because staging without validating unverified bytes is exactly
   * what the checksum exists to prevent.
   */
  private async verifiedValidation(packagePath: string, trusted: TrustedValidation): Promise<AmpValidationResult> {
    const actual = await packageDigest(packagePath);
    if (actual !== trusted.packageSha256) {
      throw new PackageChecksumMismatchError(trusted.packageSha256, actual);
    }
    return trusted.validation;
  }

  async stage(migrationJobId: string, packagePath: string, trusted?: TrustedValidation): Promise<StagingResult> {
    const validation = trusted
      ? await this.verifiedValidation(packagePath, trusted)
      : validateAmpPackage(packagePath);
    const stagedCounts: Partial<Record<AmpEntityType, number>> = {};

    if (!validation.valid || !validation.manifest) {
      await withTransaction(this.knex, async (trx) => {
        const db = tenantDb(trx, this.tenant);
        await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
          state: 'rejected',
          error: summarizeDiagnostics(validation.diagnostics),
          manifest: validation.manifest ? JSON.stringify(validation.manifest) : null,
          planned_outcome_counts: null,
          updated_at: trx.fn.now(),
        });
        // Keep the full diagnostics retrievable after the upload response is
        // gone; a rejected job must stay explainable from its detail view.
        await db
          .table('migration_reports')
          .where({ migration_job_id: migrationJobId, report_type: 'inspection' })
          .delete();
        await db.table('migration_reports').insert({
          tenant: this.tenant,
          migration_job_id: migrationJobId,
          report_type: 'inspection',
          summary: JSON.stringify({ diagnostics: validation.diagnostics }),
        });
      });
      return { validation, stagedCounts, rejected: true };
    }

    const manifest = validation.manifest;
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

        const workspace = AMP_WORKSPACE_TABLES.some(entity => entity !== 'services' && (validation.rowCounts[entity] ?? 0) > 0) || (validation.rowCounts.attachments ?? 0) > 0;
        if (workspace && !migrationTargetPolicies(job)) {
          throw new Error('Full workspace AMP import requires a fresh installation target with all safety policies');
        }

        await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`amp-stage:${this.tenant}:${migrationJobId}`]);
        // Staging is idempotent per job: restage replaces prior staging.
        await db.table('migration_staged_records').where({ migration_job_id: migrationJobId }).delete();
        await db.table('migration_job_entities').where({ migration_job_id: migrationJobId }).delete();

        await db.table('migration_staged_attachments').where({ migration_job_id: migrationJobId }).delete();
        for (const sha256 of reader.attachmentDigests()) {
          const content = readFileSync(reader.attachmentPath(sha256)!);
          await db.table('migration_staged_attachments').insert({ tenant: this.tenant, migration_job_id: migrationJobId, sha256, size: content.length, content });
        }
        const attachmentIndex = new Map<string, Record<string, unknown>>();
        for (const attachment of reader.allRows('attachments')) {
          // Native files are regular ledger entities; their binary payload is a separate, verified index.
          if (attachment.entity_type === 'files') {
            const key = String(attachment.entity_package_record_id);
            if (attachmentIndex.has(key)) throw new Error('A file must own exactly one attachment');
            attachmentIndex.set(key, attachment);
          }
        }
        const presentTables = reader.tableNames();
        for (const entityType of AMP_ENTITY_TABLES) {
          if (!presentTables.includes(entityType) || (entityType !== 'services' && !validation.rowCounts[entityType] && (AMP_WORKSPACE_TABLES as readonly string[]).includes(entityType))) {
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
          for (const row of reader.readRows(entityType, STAGING_BATCH_SIZE)) {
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

        await db.table('migration_reports').where({ migration_job_id: migrationJobId, report_type: 'inspection' }).delete();
        await db.table('migration_reports').insert({ tenant: this.tenant, migration_job_id: migrationJobId, report_type: 'inspection',
          summary: JSON.stringify({ diagnostics: validation.diagnostics, exclusions: reader.allRows('exclusions') }) });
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

function summarizeDiagnostics(diagnostics: AmpDiagnostic[]): string {
  const head = diagnostics.slice(0, 5).map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`);
  const remainder = diagnostics.length - head.length;
  return remainder > 0 ? `${head.join(' | ')} (+${remainder} more)` : head.join(' | ');
}
