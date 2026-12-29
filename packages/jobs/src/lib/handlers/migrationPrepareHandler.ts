/**
 * `migration_prepare` — everything between an uploaded source and a staged job,
 * off the web process.
 *
 * The 2026-12-08 incident was this work happening inside a request: a 57 MB
 * ConnectWise export held a production pod's event loop for two minutes until
 * its liveness probe killed it. Here the same work is a background job, and the
 * two steps that own a CPU — conversion and validation — run in a worker thread
 * with a memory ceiling, so neither the Temporal worker nor the CE server misses
 * a heartbeat and a too-large input fails one job instead of a process.
 *
 * One conversion runs per host, because one memory ceiling is what the host's
 * own limit has room for; a host that is already converting hands the job back
 * for later rather than queueing inside its activity slot.
 *
 * The job owns one transition at a time: `uploaded` → `converting` →
 * `inspecting` → `needs_configuration`, or `transfer_review` for a whole tenant
 * whose admin has to read the review first, or
 * `rejected` with the validator's findings, or `failed` with a reason code.
 * Every step is safe to repeat: an already-staged job is a no-op, and a job that
 * died mid-conversion starts again from the source files in storage.
 *
 * It lives in `@alga-psa/jobs` — the horizontal job package — because the
 * Temporal worker runs it natively. The worker is plain Node ESM and must never
 * import the Next server tree (`server/src`, the `@/` alias); a handler that
 * runs there belongs here, with the conversion helpers it needs, in
 * `../migrations`. See docs/architecture/temporal-worker-job-execution.md.
 */
import { createReadStream } from 'node:fs';
import { open, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { StorageService } from '@alga-psa/storage/StorageService';
import { RecordsImportFileError } from '@alga-psa/shared/lib/recordsImport/file';
import { validateSystemArtifact } from '@alga-psa/storage/config/storage';
import { resolveConfiguredTenantCurrency } from '@alga-psa/inventory/lib/tenantCurrency';
import { AMP_ENTITY_TABLES } from '@alga-psa/migration-spec';
import { AUTOMATIC_SPREADSHEET_PROFILE, upsertMigrationMappingProfile } from '../migrations/migrationMappingProfiles';
import { MigrationStager } from '../migrations/MigrationStager';
import { getJobRunner } from '../jobRunnerAccessor';
import {
  ConversionWorkerError,
  runConversionTask,
  type ConversionNote,
  type ConversionTask,
  type ConversionValidation,
} from '../migrations/conversionWorker';
import { REVIEW_REPORT, WHOLE_TENANT_ENTITY, migrationTargetPolicies, parsePullOptionsRecord, tenantImportScope } from '../migrations/types';
import { MigrationPlanner } from '../migrations/apply/MigrationPlanner';
import { dispatchMigrationApply } from '../migrations/applyDispatch';
import { beginTenantImport } from '../migrations/tenantImportAdmission';
import { loadReview, reviewTenantImport, saveReport } from '../migrations/tenantImportReview';
import { validateConnectWiseFiles } from '../migrations/connectWiseUpload';
import {
  CONVERSION_DEFER_MS,
  maxConcurrentConversions,
  tryAcquireConversionSlot,
} from '../migrations/conversionSlots';
import { MIGRATION_PREPARE_JOB } from '../migrations/migrationJobNames';
import {
  MAX_PERSISTED_FAILURE_DIAGNOSTICS,
  type MigrationFailureCode,
} from '../migrations/migrationFailure';
import { downloadMigrationSources } from '../migrations/migrationSourceFiles';
import {
  assemblePullFeed,
  groupPullParts,
  isPullPartName,
} from '../migrations/pullPartAssembly';
import { mspManagerImportNamespace, validateMspManagerFiles } from '../migrations/mspManagerUpload';
import { validateHaloPsaFiles } from '../migrations/haloPsaUpload';
import { validateSnipeItFiles } from '../migrations/snipeItUpload';
import { spreadsheetFailureFindings } from '../migrations/migrationUploadErrors';
import { packageDigest } from '../migrations/packageFile';
import { assertWorkspacePackageBinding } from '../migrations/workspaceProvenance';
import { PREPARE_CLAIM_STALE_MS, PREPARE_HEARTBEAT_MS } from '../migrations/preparationClaim';
import { prepareRecordsImport, RecordsImportRefusedError } from '../migrations/recordsImport/prepare';
import { parseRecordsImportProfile } from '../migrations/recordsImport/registry';
import { spreadsheetImportNamespace } from '../migrations/spreadsheetNamespace';
import { isMigrationSourceType, type MigrationSourceType } from '../migrations/sourceTypes';

export interface MigrationPrepareJobData extends Record<string, unknown> {
  tenantId: string;
  userId: string;
  migrationJobId: string;
}

/**
 * States a prepare attempt may claim. `failed` is in the set on purpose: a job
 * whose host died during conversion or staging restarts from stored sources.
 * Staging is idempotent under its advisory lock; completed states are untouched.
 */
const CLAIMABLE_STATES = ['uploaded', 'converting', 'inspecting', 'failed'] as const;

/** Failures a second attempt could plausibly survive; the rest are terminal. */
const RETRYABLE_FAILURES = new Set<MigrationFailureCode>([
  'source_missing',
  'conversion_timeout',
  'conversion_worker_unavailable',
  'staging_failed',
]);

const PACKAGE_MIME = 'application/vnd.alga.amp+zip';

interface MigrationJobRow {
  created_target?: boolean;
  target_policies?: unknown;
  records_import: unknown;
  migration_job_id: string;
  state: string;
  owner_user_id: string;
  source_file_id: string | null;
  source_file_name: string;
  source_file_ids: unknown;
  source_type: string | null;
  pull_options: unknown;
  source_account_key: string | null;
  entity_type: string | null;
  /** The mapping the user confirmed for a spreadsheet; null when the headers decide. */
  column_mapping: unknown;
}

export async function handleMigrationPrepareJob(jobId: string, data: MigrationPrepareJobData): Promise<void> {
  const { tenantId, migrationJobId, userId } = data ?? ({} as MigrationPrepareJobData);
  if (!tenantId) throw new Error('tenantId is required in job payload');
  if (!migrationJobId) throw new Error('migrationJobId is required in job payload');
  if (!userId) throw new Error('userId is required in job payload');

  if (await isRecordsImport(tenantId, migrationJobId)) {
    // Read in small pieces on this thread, so it needs no conversion slot.
    await runPreparation(tenantId, userId, migrationJobId);
    return;
  }

  // One conversion per host (see conversionSlots): a second thread's memory
  // ceiling does not fit beside the first in the worker's 2 GiB. A host that is
  // busy hands the job back for later instead of waiting inside its activity,
  // where it would hold one of ten slots and starve every other job.
  const slot = tryAcquireConversionSlot();
  if (!slot) {
    await deferPreparation(tenantId, userId, migrationJobId);
    return;
  }
  try {
    await runPreparation(tenantId, userId, migrationJobId);
  } finally {
    slot();
  }
}

async function isRecordsImport(tenantId: string, migrationJobId: string): Promise<boolean> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex(tenantId);
    const job = await tenantDb(knex, tenantId).table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    return parseRecordsImportProfile(job) !== null;
  });
}

/** Hand the job back to the runner, unclaimed, for a host with a free slot. */
async function deferPreparation(tenantId: string, userId: string, migrationJobId: string): Promise<void> {
  const runner = await getJobRunner();
  // The row is untouched, so it is still `uploaded` (or a stale `converting`
  // this attempt never claimed) and both screens keep polling it.
  await runner.scheduleJobAt(MIGRATION_PREPARE_JOB, {
    tenantId,
    userId,
    migrationJobId,
    metadata: { user_id: userId, migrationJobId },
  }, new Date(Date.now() + CONVERSION_DEFER_MS));
  logger.info('[migration_prepare] host already converting; deferred', {
    tenant: tenantId, migrationJobId, slots: maxConcurrentConversions(), deferredMs: CONVERSION_DEFER_MS,
  });
}

async function runPreparation(tenantId: string, userId: string, migrationJobId: string): Promise<void> {
  await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex(tenantId);
    const db = () => tenantDb(knex, tenantId);
    const job: MigrationJobRow | undefined = await db()
      .table('migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first();
    if (!job) throw new Error(`Migration job ${migrationJobId} was not found for tenant ${tenantId}`);

    // Idempotence (FR13): a package that is already validated, staged or
    // refused is not prepared again, however often the job is delivered — and
    // a conversion that is still being stamped belongs to a live attempt, so
    // this delivery is not a second one of it.
    const profile = parseRecordsImportProfile(job);
    const claim = db()
      .table('migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .whereIn('state', CLAIMABLE_STATES as unknown as string[])
      .whereRaw("(state NOT IN ('converting', 'inspecting') OR updated_at <= ?)", [new Date(Date.now() - PREPARE_CLAIM_STALE_MS)]);
    // A records import goes on to apply by itself. Once it was queued, a late
    // delivery must not stage its rows again: they may have been imported. And
    // one that has ended stays ended, because its user was told so.
    if (profile) claim.whereNull('queued_at').whereNot('state', 'failed');
    const claimed = await claim.update({
      state: 'converting',
      failure_code: null,
      failure_diagnostics: null,
      error: null,
      updated_at: knex.fn.now(),
    });
    if (!claimed) {
      logger.info('[migration_prepare] nothing to prepare', { tenant: tenantId, migrationJobId, state: job.state });
      return;
    }

    // Hold the claim for as long as this attempt is alive. The conversion
    // itself is in a thread, so this timer runs on a loop that is free to fire.
    const heartbeat = setInterval(() => {
      void db()
        .table('migration_jobs')
        .where({ migration_job_id: migrationJobId }).whereIn('state', ['converting', 'inspecting', 'needs_configuration'])
        .update({ updated_at: knex.fn.now() })
        .catch((error: unknown) => {
          logger.warn('[migration_prepare] could not stamp the claim', { tenant: tenantId, migrationJobId, error });
        });
    }, PREPARE_HEARTBEAT_MS);
    heartbeat.unref?.();

    const directory = await mkdtemp(join(tmpdir(), 'amp-prepare-'));
    let staging = false;
    try {
      if (profile) {
        staging = true;
        await prepareRecordsImport(knex, tenantId, job, profile, sourceFileIds(job)[0], directory);
        return;
      }
      const prepared = await prepare(knex, tenantId, userId, job, directory);
      // The converter's own notes (a skipped row, an unresolved reference, a
      // column carried as a custom field) are not a refusal, and the operator
      // used to read them in the dialog that waited for the conversion. The
      // conversion now outlives that dialog, so they are persisted here and the
      // job detail shows them before anything is applied.
      await writeConversionNotes(knex, tenantId, migrationJobId, prepared);
      if (!prepared.validation.valid) {
        await reject(knex, tenantId, migrationJobId, prepared.validation);
        return;
      }
      if (prepared.validation.manifest) {
        assertWorkspacePackageBinding(job, tenantId, prepared.packageSha256, prepared.validation.manifest);
      }
      await db().table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
        state: 'inspecting',
        source_file_id: prepared.packageFileId,
        source_file_name: prepared.packageFileName,
        package_sha256: prepared.packageSha256,
        updated_at: knex.fn.now(),
      });
      const wholeTenant = !job.created_target && job.source_type === 'amp' && prepared.validation.manifest?.source_system === 'alga-psa'
        && Boolean(prepared.validation.rowCounts.workspaces);
      if (wholeTenant) {
        const review = await reviewTenantImport(knex, tenantId, { packagePath: prepared.packagePath, validation: prepared.validation });
        // Uploading a package grants nothing: until the tenant's admin has read the review
        // and started the import, the bytes are kept and no record is staged. What is read
        // again after that must still be what they accepted.
        const admitted = tenantImportScope(migrationTargetPolicies(job));
        if (!admitted || review.state !== 'ready' || !isDeepStrictEqual(storedForm(review.gaps), admitted.gaps)
          || !isDeepStrictEqual(storedForm(review.counts), admitted.counts)) {
          await saveReport(knex, tenantId, migrationJobId, REVIEW_REPORT, review);
          await db().table('migration_jobs').where({ migration_job_id: migrationJobId, state: 'inspecting' }).update({
            state: review.state === 'blocked' ? 'blocked' : 'transfer_review', source_system: 'alga-psa', entity_type: WHOLE_TENANT_ENTITY,
            target_policies: '{}', updated_at: knex.fn.now(),
          });
          return;
        }
      }
      staging = true;
      logger.info('[migration_prepare] staging natively', {
        tenant: tenantId, migrationJobId, handler: 'handleMigrationPrepareJob',
      });
      const { sourceSignature } = prepared;
      const entityType = job.entity_type;
      const mapping = job.column_mapping as Record<string, string> | null;
      const rememberMapping = job.source_type === 'generic' && entityType && mapping && sourceSignature
        ? (trx: Knex.Transaction) => upsertMigrationMappingProfile(trx, tenantId, job.owner_user_id ?? userId, {
          entityType, sourceSignature, name: AUTOMATIC_SPREADSHEET_PROFILE, mapping,
        })
        : undefined;
      const staged = await new MigrationStager(knex, tenantId).stage(migrationJobId, prepared.packagePath, {
        valid: prepared.validation.valid,
        diagnostics: prepared.validation.diagnostics,
        diagnosticCount: prepared.validation.diagnosticCount,
        rowCounts: prepared.validation.rowCounts,
        ...(prepared.validation.manifest ? { manifest: prepared.validation.manifest } : {}),
      }, rememberMapping);
      logger.info('[migration_prepare] staged', {
        tenant: tenantId, migrationJobId, rejected: staged.rejected, counts: staged.stagedCounts,
      });
      if (wholeTenant && !staged.rejected) await startTenantImport(knex, tenantId, migrationJobId);
    } catch (error) {
      if (profile) {
        // A slow attempt must not overwrite the end another one wrote meanwhile.
        const own = () => db().table('migration_jobs')
          .where({ migration_job_id: migrationJobId }).whereIn('state', ['converting', 'inspecting']);
        if (error instanceof RecordsImportRefusedError || error instanceof RecordsImportFileError) {
          await own().update({
            state: 'failed', failure_code: error.code, error: error.message.slice(0, 2000),
            completed_at: knex.fn.now(), updated_at: knex.fn.now(),
          });
          return;
        }
        // The host's or the storage's trouble: the import goes back to waiting, for the runner's retry or the sweep.
        await own().update({ state: 'uploaded', updated_at: knex.fn.now() });
        throw error;
      }
      const code = staging ? 'staging_failed' : failureCodeOf(error);
      if (code === 'package_rejected') {
        // A connector validates its own output and raises the refusal instead
        // of returning it, but it is the same refusal the .amp and spreadsheet
        // paths report through `valid: false`: the package does not conform and
        // nothing was staged. One outcome, one state — `rejected`, with the
        // validator's findings — rather than "Failed" for a ConnectWise export
        // and "Rejected" for a spreadsheet that broke the same limit.
        await reject(knex, tenantId, migrationJobId, refusalOf(error));
        logger.info('[migration_prepare] package refused by the validator', {
          tenant: tenantId, migrationJobId, findings: diagnosticsOf(error).length,
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[migration_prepare] failed', {
        tenant: tenantId, migrationJobId, failureCode: code, error: message,
      });
      const diagnostics = diagnosticsOf(error);
      // Generic spreadsheet failures are rendered from their code and safe row findings.
      const spreadsheet = job.source_type === 'generic';
      const summary = error instanceof Error ? message.slice(0, 2000) : message;
      await fail(knex, tenantId, migrationJobId, code, spreadsheet ? null : summary,
        spreadsheet ? spreadsheetFailureFindings(code, diagnostics) : diagnostics);
      // Only a failure another attempt could survive is reported to the runner;
      // a refused package would otherwise be converted twice more for nothing.
      if (RETRYABLE_FAILURES.has(code)) throw error;
    } finally {
      clearInterval(heartbeat);
      // FR14: the temporary directory goes, on every path out.
      await rm(directory, { recursive: true, force: true });
    }
  });
}

/** A value as the database hands it back. */
const storedForm = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** The admin already started this import; staging was the last step before its first write. */
async function startTenantImport(knex: Knex, tenant: string, migrationJobId: string): Promise<void> {
  const plan = await new MigrationPlanner(knex, tenant).preflight(migrationJobId);
  if (plan.state !== 'ready') {
    const review = await loadReview(knex, tenant, migrationJobId);
    // Nothing was written, so the start is withdrawn: the package can be checked again.
    await knex.transaction(async trx => {
      await saveReport(trx, tenant, migrationJobId, REVIEW_REPORT, { ...review, state: 'blocked',
        blockers: plan.issues.filter(issue => issue.severity === 'blocking').map(issue => ({ code: issue.code, ...(issue.entityType ? { entity: issue.entityType } : {}) })) });
      await tenantDb(trx, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).update({ target_policies: '{}', updated_at: trx.fn.now() });
    });
    return;
  }
  if (!await beginTenantImport(knex, tenant, migrationJobId)) return;
  const { owner_user_id: userId } = await tenantDb(knex, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).first('owner_user_id');
  await dispatchMigrationApply(knex, tenant, { migrationJobId, userId });
}

/** What the conversion thread reported about one source. */
interface ConvertedSource {
  sourceSignature?: string;
  validation: ConversionValidation;
  /** What the converter noticed about the source; empty for an uploaded package. */
  conversionNotes: ConversionNote[];
  /** Notes before bounding, so the operator sees how many were left out. */
  conversionNoteCount: number;
}

interface PreparedPackage extends ConvertedSource {
  packagePath: string;
  packageFileId: string;
  packageFileName: string;
  packageSha256: string;
}

async function prepare(
  knex: Knex,
  tenant: string,
  userId: string,
  job: MigrationJobRow,
  directory: string,
): Promise<PreparedPackage> {
  const sourceType = isMigrationSourceType(job.source_type) ? job.source_type : 'amp';
  const fileIds = sourceFileIds(job);
  if (fileIds.length === 0) {
    throw new ConversionWorkerError('source_missing', `Migration job ${job.migration_job_id} names no source files`);
  }

  if (sourceType === 'amp') {
    // The operator's own package is already the job's source artifact; it only
    // has to come down to disk, prove it is an AMP 2 container, and be validated.
    const [downloaded] = await downloadMigrationSources([{ fileId: fileIds[0], name: 'package.amp' }], directory);
    if (await startsWithSqliteHeader(downloaded.path)) {
      throw new ConversionWorkerError('unsupported_format',
        'This file is an AMP 1.x SQLite package; AMP 2 packages are ZIP containers and there is no conversion path');
    }
    const { validation } = await convert({ kind: 'validate', packagePath: downloaded.path });
    if (validation.valid) requireImportableRecords(validation, 'The uploaded package');
    return {
      validation,
      conversionNotes: [],
      conversionNoteCount: 0,
      packagePath: downloaded.path,
      packageFileId: downloaded.fileId,
      packageFileName: job.source_file_name,
      packageSha256: downloaded.sha256,
    };
  }

  const outputPath = join(directory, 'converted.amp');
  const task = await conversionFor(knex, tenant, job, sourceType, fileIds, directory, outputPath);
  const converted = await convert(task);
  const { validation } = converted;
  if (!validation.valid) {
    return { ...converted, packagePath: outputPath, packageFileId: job.source_file_id ?? '', packageFileName: job.source_file_name, packageSha256: '' };
  }
  if (sourceType === 'generic' && !hasImportableRecords(validation)) {
    await writeConversionNotes(knex, tenant, job.migration_job_id, converted);
  }
  requireImportableRecords(validation, 'The converted package');

  const { size } = await stat(outputPath);
  try {
    // FR27/F051: a converted package lives within the storage upload limit, the
    // same one documents get. Checked before the upload so the job reports the
    // size reason rather than a storage refusal.
    await validateSystemArtifact(size);
  } catch (error) {
    throw new ConversionWorkerError('package_too_large',
      `The converted package is ${size} bytes, which storage will not accept: ${error instanceof Error ? error.message : String(error)}`);
  }
  const packageFileName = `${job.source_file_name}.amp`;
  const sha256 = await packageDigest(outputPath);
  const stored = await StorageService.uploadStream(tenant, createReadStream(outputPath), packageFileName, {
    mime_type: PACKAGE_MIME,
    uploaded_by_id: userId,
    size,
    origin: 'system-artifact',
    metadata: { alga_artifact: 'migration-package' },
  });
  return { ...converted, packagePath: outputPath, packageFileId: stored.file_id, packageFileName, packageSha256: sha256 };
}

/**
 * A package with nothing in any allowlisted table stages nothing and applies
 * nothing, so it is refused here rather than landing in Configure with zero
 * rows. The same refusal the upload route made before conversion moved into a
 * job — the row counts come from the thread's validation, so the host never
 * opens the package to find out.
 */
function hasImportableRecords(validation: ConversionValidation): boolean {
  return AMP_ENTITY_TABLES.some((entity) => (validation.rowCounts[entity] ?? 0) > 0);
}

function requireImportableRecords(validation: ConversionValidation, subject: string): void {
  if (hasImportableRecords(validation)) return;
  throw new ConversionWorkerError('no_importable_records', `${subject} carries no record any entity could import`);
}

/** What the thread is asked to do, and with which source files on disk. */
async function conversionFor(
  knex: Knex,
  tenant: string,
  job: MigrationJobRow,
  sourceType: Exclude<MigrationSourceType, 'amp'>,
  fileIds: string[],
  directory: string,
  outputPath: string,
): Promise<ConversionTask> {
  if (sourceType === 'generic') {
    // After an earlier attempt that got past the conversion, the job is named after its package: `people.xlsx.amp`.
    const extension = /\.xlsx(\.amp)*$/i.test(job.source_file_name) ? 'xlsx' : 'csv';
    const [downloaded] = await downloadMigrationSources([{ fileId: fileIds[0], name: `source.${extension}` }], directory);
    // The namespace derives from the source bytes, so the same spreadsheet
    // uploaded twice keeps its identities — including across a retry, which is
    // why the digest comes from the download rather than from the request.
    const defaultCurrency = (await resolveConfiguredTenantCurrency(knex, tenant)) ?? undefined;
    return {
      kind: 'spreadsheet',
      inputPath: downloaded.path,
      outputPath,
      workDir: directory,
      namespace: spreadsheetImportNamespace(tenant, downloaded.sha256),
      entityType: job.entity_type ?? '',
      sourceSystem: 'csv-upload',
      ...(defaultCurrency ? { defaultCurrency } : {}),
      ...(job.column_mapping ? { mapping: job.column_mapping as Record<string, string> } : {}),
    };
  }

  // The canonical basenames come from the connector's own allowlist, never from
  // the uploaded file names, and the set is re-checked here: the files were
  // validated at job creation, but the job row is what this attempt reads.
  const excludeRecordTypes = parsePullOptionsRecord(job.pull_options)?.excludeRecordTypes ?? [];
  const rows = await uploadedNames(fileIds);
  const validate = sourceType === 'connectwise-psa-csv'
    ? validateConnectWiseFiles
    : sourceType === 'snipeit'
      ? validateSnipeItFiles
      : sourceType === 'halopsa-rest'
        ? validateHaloPsaFiles
        : validateMspManagerFiles;
  if (rows.some((row) => isPullPartName(row.name))) {
    // A pulled job's sources are the part objects a pull stored (FR22), so the
    // feed the connector reads is the assembly of its parts. The file set is
    // validated by feed name, with each feed's size the sum of its parts.
    await assemblePulledSources(rows, directory, validate, excludeRecordTypes);
  } else {
    const validated = validate(rows.map(({ name, size }) => ({ name, size })), { maxTotalBytes: null, excludeRecordTypes });
    const requests = validated.map((file, index) => ({ fileId: rows[index].fileId, name: file.name }));
    await downloadMigrationSources(requests, directory);
  }
  const defaultCurrency = (await resolveConfiguredTenantCurrency(knex, tenant)) ?? undefined;
  return {
    kind: 'connector',
    connector: sourceType,
    excludeRecordTypes,
    inputDir: directory,
    outputPath,
    namespace: mspManagerImportNamespace(tenant, job.source_account_key ?? 'default'),
    ...(defaultCurrency ? { defaultCurrency } : {}),
  };
}

/**
 * Write a pulled job's part objects into `directory` as the feed files the
 * connector expects, streaming (FR22/FR5).
 *
 * The file set is checked the same way an upload's is — by the connector's own
 * allowlist — but on the feed names the parts assemble to, so a pull that
 * stored four parts of `TicketsView.json` satisfies the same rule as one
 * uploaded file of that name. Nothing is held in memory: each part is streamed
 * out of storage and through the envelope-stripping transform into the open
 * feed file.
 */
async function assemblePulledSources(
  rows: readonly { fileId: string; name: string; size: number }[],
  directory: string,
  validate: typeof validateMspManagerFiles,
  excludeRecordTypes: readonly string[],
): Promise<void> {
  const grouped = groupPullParts(rows.map((row) => ({
    name: row.name,
    open: async () => {
      const storage = new StorageService();
      try {
        return await storage.getFileReadStream(row.fileId);
      } catch (error) {
        throw new ConversionWorkerError('source_missing',
          `A pulled part of this import is no longer stored (${row.name}): ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  })));

  const feeds = [...grouped.entries()].map(([feedFile, parts]) => ({
    name: feedFile,
    size: parts.reduce((total, part) => total + (rows.find((row) => row.name === part.name)?.size ?? 0), 0),
  }));
  validate(feeds, { maxTotalBytes: null, excludeRecordTypes });

  for (const [feedFile, parts] of grouped) {
    const assembled = await assemblePullFeed(feedFile, parts, directory);
    logger.info('[migration_prepare] assembled a pulled feed', {
      feed: assembled.name, parts: assembled.parts, bytes: assembled.bytes,
    });
  }
}

/** The uploaded name and size behind each file id, in the job's order. */
async function uploadedNames(
  fileIds: string[],
): Promise<Array<{ fileId: string; name: string; size: number }>> {
  const files: Array<{ fileId: string; name: string; size: number }> = [];
  for (const fileId of fileIds) {
    // The file store is the surviving record of an upload; its session row may
    // already have been swept. A deleted file reads as missing here.
    const file = await StorageService.getFileMetadata(fileId).catch(() => null);
    if (!file) {
      throw new ConversionWorkerError('source_missing', `Migration source file ${fileId} is no longer stored`);
    }
    files.push({ fileId, name: String(file.original_name), size: Number(file.file_size) });
  }
  return files;
}

async function convert(task: ConversionTask): Promise<ConvertedSource> {
  const result = await runConversionTask(task);
  if (!result.validation) {
    throw new ConversionWorkerError('conversion_failed', 'The conversion thread returned no validation result');
  }
  const conversionNotes = result.conversionDiagnostics ?? [];
  return {
    validation: result.validation,
    sourceSignature: result.sourceSignature,
    conversionNotes,
    conversionNoteCount: result.conversionDiagnosticCount ?? conversionNotes.length,
  };
}

function sourceFileIds(job: MigrationJobRow): string[] {
  const raw = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
  const ids = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : [];
  // A job created by the pre-background upload routes has no source list; its
  // package is the stored artifact, which is all the .amp path needs.
  return ids.length > 0 ? ids : job.source_file_id ? [job.source_file_id] : [];
}

async function reject(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  validation: ConversionValidation,
): Promise<void> {
  const diagnostics = validation.diagnostics.slice(0, MAX_PERSISTED_FAILURE_DIAGNOSTICS);
  await tenantDb(knex, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
    state: 'rejected',
    failure_code: 'package_rejected' satisfies MigrationFailureCode,
    failure_diagnostics: JSON.stringify(diagnostics),
    error: summarize(diagnostics.map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`), validation.diagnosticCount),
    manifest: validation.manifest ? JSON.stringify(validation.manifest) : null,
    updated_at: knex.fn.now(),
  });
  await writeInspectionReport(knex, tenant, migrationJobId, diagnostics);
}

async function fail(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  code: MigrationFailureCode,
  message: string | null,
  diagnostics: ConversionValidation['diagnostics'],
): Promise<void> {
  const bounded = diagnostics.slice(0, MAX_PERSISTED_FAILURE_DIAGNOSTICS);
  await tenantDb(knex, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
    state: 'failed',
    failure_code: code,
    failure_diagnostics: bounded.length > 0 ? JSON.stringify(bounded) : null,
    error: message,
    completed_at: knex.fn.now(),
    updated_at: knex.fn.now(),
  }).catch((updateError) => {
    logger.error('[migration_prepare] could not record the failure', { tenant, migrationJobId, updateError });
  });
  if (bounded.length > 0) await writeInspectionReport(knex, tenant, migrationJobId, bounded);
}

/**
 * The converter's notes about the source, kept for the job detail to show.
 *
 * A separate report type from `inspection`: these are not reasons a package was
 * refused but facts about a package that was accepted — rows skipped, columns
 * carried as custom fields, references left unresolved — and they matter most
 * on the path that succeeded. Bounded like every other persisted finding list,
 * and rewritten on each attempt so a retry never shows two conversions' notes.
 */
async function writeConversionNotes(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  converted: ConvertedSource,
): Promise<void> {
  if (converted.conversionNotes.length === 0) return;
  const db = tenantDb(knex, tenant);
  await db.table('migration_reports').where({ migration_job_id: migrationJobId, report_type: 'conversion' }).delete();
  await db.table('migration_reports').insert({
    tenant,
    migration_job_id: migrationJobId,
    report_type: 'conversion',
    summary: JSON.stringify({
      diagnostics: converted.conversionNotes.slice(0, MAX_PERSISTED_FAILURE_DIAGNOSTICS),
      diagnosticCount: converted.conversionNoteCount,
    }),
  });
}

/** The findings outlive the job's own row limit: the detail view reads them here. */
async function writeInspectionReport(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  diagnostics: ConversionValidation['diagnostics'],
): Promise<void> {
  const db = tenantDb(knex, tenant);
  await db.table('migration_reports').where({ migration_job_id: migrationJobId, report_type: 'inspection' }).delete();
  await db.table('migration_reports').insert({
    tenant,
    migration_job_id: migrationJobId,
    report_type: 'inspection',
    summary: JSON.stringify({ diagnostics }),
  });
}

function summarize(messages: string[], total: number): string {
  const head = messages.slice(0, 5);
  const remainder = total - head.length;
  return remainder > 0 ? `${head.join(' | ')} (+${remainder} more)` : head.join(' | ');
}

function failureCodeOf(error: unknown): MigrationFailureCode {
  return error instanceof ConversionWorkerError ? error.code : 'conversion_failed';
}

function diagnosticsOf(error: unknown): ConversionValidation['diagnostics'] {
  return error instanceof ConversionWorkerError ? error.diagnostics : [];
}

/** A raised refusal, in the shape a returned one has, so both are persisted alike. */
function refusalOf(error: unknown): ConversionValidation {
  const diagnostics = diagnosticsOf(error);
  return {
    valid: false,
    diagnostics,
    diagnosticCount: error instanceof ConversionWorkerError ? error.diagnosticCount : diagnostics.length,
    manifest: null,
    rowCounts: {},
  };
}

/**
 * AMP 1.x packages were bare SQLite files. AMP 2 is a ZIP container with no
 * conversion path, so the job says that plainly instead of reporting an
 * unreadable package the operator would upload again.
 */
async function startsWithSqliteHeader(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await file.read(header, 0, 16, 0);
    return bytesRead === 16 && header.toString('latin1') === 'SQLite format 3\u0000';
  } finally {
    await file.close();
  }
}
