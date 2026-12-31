import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Job } from 'pg-boss';
import type { Knex } from 'knex';
import { recordsExportRefusal } from '@alga-psa/shared/lib/recordsExport/definition';
import { getConnection, runWithTenant } from '@alga-psa/db';
import { packageFormatVersion } from '@alga-psa/migration-spec';
import { StorageService } from '@alga-psa/storage/StorageService';
import { withFileUploadTransaction } from '@alga-psa/storage/fileUploadTransaction';
import { getUploadPolicy } from '@alga-psa/storage/config/storage';
import { tenantExportArtifactMetadata } from '@alga-psa/storage/productArtifacts';
import { AmpExportService, snapshotRowCounts } from '../migrations/AmpExportService';
import { INVOICE_PDF_COUNTS, UNFINISHED_CLOCKS, UNREADABLE_FILE_DETAIL, exclusionCode, hasUnfinishedClock } from '../migrations/transferBlockers';
import { isMigrationConnectionInterruption } from '../migrations/apply/interruption';
import { writeCsvBundle } from '../migrations/csvBundle';
import { RecordsExportStoppedError, runRecordsExport } from '../migrations/recordsExport/run';
import { WorkspaceExportTooLargeError, estimateExportMemory, reserveExportMemory } from '../migrations/exportMemory';
import {
  TENANT_EXPORT_HEARTBEAT_MS,
  TenantExportJobRepository,
  UNKNOWN_EXPORT_FAILURE,
  discardEarlierAttempt,
  releaseArtifacts,
  type TenantExportAttemptStatus,
} from '../migrations/tenantExportJob';
import {
  WorkspaceExportCancelledError,
  WorkspaceExportLimitError,
  type WorkspaceExclusionNote,
  type WorkspaceExportProgressUpdate,
} from '../migrations/workspaceExport';
import {
  TENANT_EXPORT_RETENTION_DAYS,
  type TenantExportArtifact,
  type TenantExportExclusion,
  type TenantExportFailure,
  type TenantExportFormat,
  type TenantExportJobRecord,
  type TenantExportProgress,
} from '../migrations/types';

export interface TenantExportJobData extends Record<string, unknown> {
  tenantId: string;
  userId: string;
  exportJobId: string;
  jobServiceId?: string;
}

/** The finished artifact is bigger than this installation's per-file storage ceiling. */
export class TenantExportArtifactTooLargeError extends Error {
  constructor(
    readonly kind: TenantExportFormat,
    readonly size: number,
    readonly limit: number
  ) {
    super(
      `The ${kind} artifact came to ${size} bytes, more than the ${limit} bytes this installation stores in one file. Export records only, or ask your administrator to raise the storage file-size limit.`
    );
    this.name = 'TenantExportArtifactTooLargeError';
  }
}

/** A running export writes progress at most this often, so a long file capture is still visible. */
const PROGRESS_INTERVAL_MS = 2_000;

const ARTIFACT_MEDIA_TYPES: Record<TenantExportFormat, string> = {
  amp: 'application/vnd.alga.amp+zip',
  csv: 'application/zip',
  records_csv: 'text/csv',
  records_json: 'application/json',
};

/**
 * The package's exclusion rows as the exports screen shows them: one entry per
 * distinct statement, with the code and values that let it be translated, and
 * the number of rows that said the same thing.
 */
export function summarizeExclusions(
  rows: ReadonlyArray<{ package_record_id: string; reason: string; detail: string }>,
  notes: ReadonlyMap<string, WorkspaceExclusionNote>
): TenantExportExclusion[] {
  const grouped = new Map<string, TenantExportExclusion>();
  for (const row of rows) {
    const packageRecordId = String(row.package_record_id);
    const note = notes.get(packageRecordId);
    const code = note?.code ?? exclusionCode(packageRecordId);
    const detail = code === 'FILE_UNREADABLE' ? UNREADABLE_FILE_DETAIL : String(row.detail ?? '');
    const key = [row.reason, code ?? '', note?.entity ?? '', note?.fields ?? '', note?.count ?? '', detail].join('|');
    const existing = grouped.get(key);
    if (existing) {
      existing.occurrences = (existing.occurrences ?? 1) + 1;
      if (note?.names) (existing.names ??= []).push(...note.names);
      continue;
    }
    grouped.set(key, {
      reason: String(row.reason),
      detail,
      ...(code ? { code } : {}),
      ...(note?.entity ? { entity: note.entity } : {}),
      ...(note?.count != null ? { count: note.count } : {}),
      ...(note?.fields ? { fields: note.fields } : {}),
      ...(note?.names ? { names: [...note.names] } : {}),
    });
  }
  return [...grouped.values()];
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), async source => {
    for await (const chunk of source) hash.update(chunk as Buffer);
  });
  return hash.digest('hex');
}

export { WorkspaceExportCancelledError };

/** How the process hosting the export tells it about its own lifecycle. */
export interface TenantExportHost {
  /**
   * Aborted when the host ends this attempt. The reason says what that means:
   * `WorkspaceExportCancelledError` ends the export, anything else only ends
   * this attempt and leaves the export for the next one.
   */
  signal?: AbortSignal;
  /** The host states that the previous attempt of this same job ended or was lost. */
  restart?: boolean;
}

/** This attempt stopped before the export did; another attempt starts it over. */
export class TenantExportInterruptedError extends Error {
  constructor(message = 'The export was interrupted', options?: ErrorOptions) {
    super(message, options);
    this.name = 'TenantExportInterruptedError';
  }
}

/** Another attempt, or recovery, owns the export now. */
class TenantExportSupersededError extends Error {
  constructor() {
    super('This export attempt no longer owns its export');
    this.name = 'TenantExportSupersededError';
  }
}

/**
 * Background tenant data export. The one implementation behind both runners:
 * the Temporal worker in Enterprise and pg-boss, inside the server process, in
 * Community.
 *
 * A row with an `export_kind` holds one list or REST collection instead of the
 * whole tenant: `recordsExport/run.ts` writes it, and everything around the
 * writing is the same.
 *
 * Order of operations: claim the row for this attempt, take one repeatable-read
 * snapshot, write every requested format from it, store each artifact under the
 * tenant's storage prefix, then record the terminal state. Cancellation is
 * honoured at entity and file boundaries and deletes whatever was already
 * stored; any other failure records a readable reason. Either way the
 * per-tenant slot is freed and the temporary directories are removed.
 *
 * An export is never resumed. When a worker is lost or redeployed, its
 * replacement deletes what the first attempt stored and takes a new snapshot;
 * the attempt number on the row keeps a worker that was only cut off, not dead,
 * from adding anything afterwards.
 */
export async function handleTenantExportJob(
  job: Job<TenantExportJobData>,
  host: TenantExportHost = {}
): Promise<void> {
  const { tenantId, userId, exportJobId } = job.data;
  if (!tenantId) throw new Error('tenantId is required in job payload');
  if (!exportJobId) throw new Error('exportJobId is required in job payload');
  if (!userId) throw new Error('userId is required in job payload');

  await runWithTenant(tenantId, async () => {
    const knex = await getConnection(tenantId);
    // Claim first: a duplicate or late delivery must not export twice.
    const record = await new TenantExportJobRepository(knex, tenantId)
      .claim(exportJobId, job.data.jobServiceId ?? job.id, { restart: host.restart });
    if (!record) return;
    const repository = new TenantExportJobRepository(knex, tenantId, record.attempt);

    const stored: TenantExportArtifact[] = [];
    const ended = new AbortController();
    const signal = host.signal ? AbortSignal.any([host.signal, ended.signal]) : ended.signal;
    const follow = (status: TenantExportAttemptStatus) => {
      if (status === 'lost') ended.abort(new TenantExportSupersededError());
      if (status === 'cancel_requested') ended.abort(new WorkspaceExportCancelledError());
    };
    // The write phase reports no progress of its own, so the row is touched on
    // a timer: without it a large export looks abandoned to recovery.
    const heartbeat = setInterval(() => {
      void repository.heartbeat(exportJobId).then(follow).catch(error =>
        console.warn('[tenant-export] could not record a heartbeat', error)
      );
    }, TENANT_EXPORT_HEARTBEAT_MS);
    heartbeat.unref?.();
    const assertActive = async () => {
      signal.throwIfAborted();
      follow(await repository.attemptStatus(exportJobId));
      signal.throwIfAborted();
    };
    try {
      if (record.attempt > 1) await discardEarlierAttempt(knex, tenantId, record);
      const run = { knex, tenant: tenantId, userId, record, repository, stored, signal, assertActive };
      const result = await (record.exportKind ? exportRecords(run) : runTenantExport(run));
      const completed = await repository.complete(exportJobId, {
        packageId: result.packageId,
        rowCounts: result.rowCounts,
        exclusions: result.exclusions,
        artifacts: stored,
        expiresAt: new Date(Date.now() + TENANT_EXPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000),
      });
      // A cancel or recovery ended this export while it was being written.
      // Nothing will ever offer these bytes, so the error path deletes them.
      if (!completed) {
        await assertActive();
        throw new TenantExportSupersededError();
      }
    } catch (error) {
      // An aborted stream or query surfaces as its own error; the reason the
      // attempt was ended is what decides what happens next.
      const cause = signal.aborted ? signal.reason : error;
      // A cancelled, failed or interrupted attempt keeps no artifact: the bytes
      // are a snapshot nobody asked for any more.
      await releaseArtifacts(repository, tenantId, exportJobId, stored, userId);
      if (cause instanceof TenantExportSupersededError) {
        console.warn('[tenant-export] export %s was ended elsewhere; its artifacts were discarded', exportJobId);
        return;
      }
      if (cause instanceof WorkspaceExportCancelledError) {
        await repository.markCancelled(exportJobId);
        return;
      }
      // Only a host that retries hands in a signal. The row stays `running` for
      // the next attempt; if none comes, recovery reports the lost worker.
      if (host.signal && (host.signal.aborted || isMigrationConnectionInterruption(cause))) {
        throw new TenantExportInterruptedError(undefined, { cause });
      }
      console.error('[tenant-export] export %s failed', exportJobId, cause);
      await repository.fail(exportJobId, tenantExportFailureReason(cause));
      throw cause;
    } finally {
      clearInterval(heartbeat);
    }
  });
}

/**
 * What the history row shows a tenant admin; never a stack or a connection
 * string. A recognised failure also carries its code and values, so the screens
 * state it in the admin's language instead of showing this English sentence.
 */
export function tenantExportFailureReason(error: unknown): TenantExportFailure {
  if (error instanceof WorkspaceExportLimitError) {
    return {
      message: error.message,
      code: 'LIMIT',
      // The limit and the entity, not a count: the extractor stops reading one
      // row past the limit, so it never knows how many rows the tenant has.
      values: { limit: error.limit, value: error.value, entity: error.entity },
    };
  }
  if (error instanceof WorkspaceExportTooLargeError) {
    return {
      message: error.message,
      code: 'TOO_LARGE',
      values: { required: error.requiredMb, available: error.availableMb, entity: error.entity },
    };
  }
  if (error instanceof TenantExportArtifactTooLargeError) {
    return {
      message: error.message,
      code: 'ARTIFACT_TOO_LARGE',
      values: { kind: error.kind, size: error.size, limit: error.limit },
    };
  }
  if (error instanceof RecordsExportStoppedError) return { message: error.message, code: error.code };
  const refusal = recordsExportRefusal(error);
  if (refusal) return { message: (error as Error).message, code: refusal === 'INVALID' ? 'UNSUPPORTED' : refusal };
  return UNKNOWN_EXPORT_FAILURE;
}

interface TenantExportRun {
  knex: Knex;
  tenant: string;
  userId: string;
  record: TenantExportJobRecord;
  repository: TenantExportJobRepository;
  stored: TenantExportArtifact[];
  signal: AbortSignal;
  assertActive: () => Promise<void>;
}

interface TenantExportOutcome {
  packageId: string | null;
  rowCounts: Record<string, number>;
  exclusions: TenantExportExclusion[];
}

async function exportRecords(run: TenantExportRun): Promise<TenantExportOutcome> {
  const { knex, tenant, userId, record, repository, stored, signal, assertActive } = run;
  const { rows } = await runRecordsExport({
    knex, tenant, record, assertActive,
    saveProgress: progress => repository.saveProgress(record.exportJobId, progress),
    store: async file => {
      stored.push(await storeTenantExportArtifact({ knex, tenant, userId, record, signal, ...file }));
    },
  });
  return { packageId: null, rowCounts: { [record.exportKind!]: rows }, exclusions: [] };
}

async function runTenantExport(run: TenantExportRun): Promise<TenantExportOutcome> {
  // Asked before the snapshot opens: waiting for memory must not hold one.
  const estimate = await estimateExportMemory(run.knex, run.tenant, { includeBilling: true, assertActive: run.assertActive });
  const release = await reserveExportMemory(estimate, run.assertActive);
  try {
    return await writeTenantExport(run);
  } finally {
    release();
  }
}

async function writeTenantExport(run: TenantExportRun): Promise<TenantExportOutcome> {
  const { knex, tenant, userId, record, repository, stored, signal, assertActive } = run;
  const service = new AmpExportService(knex, tenant);

  const progress: TenantExportProgress = { entity: null, entitiesDone: 0, entitiesTotal: 0, rows: 0, files: 0 };
  let lastWrite = 0;
  const notes = new Map<string, WorkspaceExclusionNote>();
  const signals = {
    onExclusion: (note: WorkspaceExclusionNote) => {
      notes.set(note.packageRecordId, note);
    },
    onProgress: async (update: WorkspaceExportProgressUpdate) => {
      progress.entity = update.entity;
      if (update.entitiesDone != null) progress.entitiesDone = update.entitiesDone;
      if (update.entitiesTotal != null) progress.entitiesTotal = update.entitiesTotal;
      if (update.rows != null) progress.rows = update.rows;
      if (update.files != null) progress.files = update.files;
      const renderingStarts = update.pdfs && !progress.pdfs;
      if (update.pdfs) progress.pdfs = update.pdfs;
      if (!renderingStarts && Date.now() - lastWrite < PROGRESS_INTERVAL_MS) return;
      lastWrite = Date.now();
      await repository.saveProgress(record.exportJobId, { ...progress });
    },
    assertNotCancelled: assertActive,
    abortSignal: signal,
  };

  const { maxFileSize } = await getUploadPolicy();
  const invoicePdfs = { userId, exportJobId: record.exportJobId, attempt: record.attempt, maxArtifactBytes: maxFileSize };

  return service.withTenantOwnerSnapshot({ includeFiles: record.includeFiles, signals, invoicePdfs }, async snapshot => {
    await signals.assertNotCancelled();
    const rowCounts = snapshotRowCounts(snapshot);
    const unfinished = snapshot.rows.tickets?.filter(ticket => hasUnfinishedClock({ ...ticket })).length;
    if (unfinished) rowCounts[UNFINISHED_CLOCKS] = unfinished;
    for (const { origin } of snapshot.invoicePdfs?.values() ?? []) {
      rowCounts[INVOICE_PDF_COUNTS[origin]] = (rowCounts[INVOICE_PDF_COUNTS[origin]] ?? 0) + 1;
    }
    const exclusions = summarizeExclusions(snapshot.rows.exclusions ?? [], notes);
    let packageId: string | null = null;
    // storeTenantExportArtifact commits the job inventory and releases durable
    // upload ownership atomically. Only committed artifacts enter local cleanup.
    const keep = async (artifact: TenantExportArtifact) => {
      stored.push(artifact);
    };

    if (record.formats.includes('amp')) {
      // writeAmpPackage runs the SDK validator and refuses a non-conforming
      // package, so a stored .amp artifact is always importable.
      const amp = await service.writeAmpPackage(snapshot, signal);
      try {
        packageId = amp.manifest.package_id;
        await keep(await storeTenantExportArtifact({
          knex, tenant, userId, record, signal, kind: 'amp', path: amp.path,
          fileName: `alga-export-${amp.manifest.package_id}.amp`,
        }));
      } finally {
        await amp.dispose();
      }
    }

    if (record.formats.includes('csv')) {
      await signals.assertNotCancelled();
      // The bundle shares the .amp package id when both were asked for, so the
      // two artifacts of one export are provably the same snapshot.
      packageId ??= randomUUID();
      const bundle = await writeCsvBundle({
        rows: snapshot.rows,
        attachments: snapshot.attachments,
        streamed: snapshot.streamed,
        includeFiles: record.includeFiles,
        invoicePdfs: snapshot.invoicePdfs,
        signal,
        manifest: {
          packageId,
          formatVersion: packageFormatVersion(snapshot.rows),
          producerName: 'alga-export',
          producerVersion: '1.0.0',
          exportStartedAt: snapshot.window.startedAt,
          exportCompletedAt: snapshot.window.completedAt,
        },
      });
      try {
        await keep(await storeTenantExportArtifact({
          knex, tenant, userId, record, signal, kind: 'csv', path: bundle.path,
          fileName: `alga-export-${packageId}-csv.zip`,
        }));
      } finally {
        await bundle.dispose();
      }
    }

    await signals.assertNotCancelled();
    return { packageId, rowCounts, exclusions };
  });
}

/**
 * Artifacts live in tenant storage under the tenant's own prefix, as file-store
 * rows with no `documents` row: they never appear in a document list. The row
 * is marked as product output so the next export of this tenant does not carry
 * this one as a file.
 */
export async function storeTenantExportArtifact(input: {
  knex: Knex;
  tenant: string;
  userId: string;
  record: Pick<TenantExportJobRecord, 'exportJobId' | 'attempt'>;
  signal?: AbortSignal;
  kind: TenantExportFormat;
  path: string;
  fileName: string;
}): Promise<TenantExportArtifact> {
  const { exportJobId, attempt } = input.record;
  const sha256 = await sha256OfFile(input.path);
  const { size } = await stat(input.path);
  // The provider's per-file ceiling can be lower than the AMP package limit, so
  // say so in the tenant's own terms rather than relaying a byte count.
  const { maxFileSize } = await getUploadPolicy();
  if (size > maxFileSize) {
    throw new TenantExportArtifactTooLargeError(input.kind, size, maxFileSize);
  }
  return withFileUploadTransaction(input.knex, input.tenant, async trx => {
    const stream = createReadStream(input.path, { signal: input.signal });
    // The provider listens only once it starts reading. An abort before that
    // would be an error nobody handles, which ends the whole process; the upload
    // itself still fails on the destroyed stream.
    stream.on('error', () => {});
    try {
      const file = await StorageService.uploadStream(input.tenant, stream, input.fileName, {
        mime_type: ARTIFACT_MEDIA_TYPES[input.kind],
        uploaded_by_id: input.userId,
        size,
        origin: 'system-artifact',
        metadata: tenantExportArtifactMetadata({ exportJobId, kind: input.kind }),
      });
      const artifact = { kind: input.kind, fileId: file.file_id, fileName: input.fileName, size, sha256 };
      await new TenantExportJobRepository(trx, input.tenant, attempt).recordArtifact(exportJobId, artifact);
      return { value: artifact, fileIds: [file.file_id] };
    } finally {
      stream.destroy();
    }
  });
}
