import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Job } from 'pg-boss';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_FORMAT_VERSION } from '@alga-psa/migration-spec';
import { StorageService } from '@alga-psa/storage/StorageService';
import { withFileUploadTransaction } from '@alga-psa/storage/fileUploadTransaction';
import { getUploadPolicy } from '@alga-psa/storage/config/storage';
import { runWithTenant } from '@/lib/db';
import { getConnection } from '@/lib/db/db';
import { AmpExportService } from './AmpExportService';
import { writeCsvBundle } from './csvBundle';
import { tenantExportArtifactMetadata } from './exportArtifacts';
import {
  WorkspaceExportCancelledError,
  WorkspaceExportLimitError,
  type WorkspaceExclusionNote,
  type WorkspaceExportProgressUpdate,
} from './workspaceExport';
import {
  TENANT_EXPORT_JOB_NAME,
  TENANT_EXPORT_RETENTION_DAYS,
  type TenantExportArtifact,
  type TenantExportExclusion,
  type TenantExportFailure,
  type TenantExportFailureCode,
  type TenantExportFormat,
  type TenantExportJobRecord,
  type TenantExportProfileName,
  type TenantExportProgress,
  type TenantExportState,
  tenantExportStatesInto,
} from './types';

export { TENANT_EXPORT_JOB_NAME };

/** The per-tenant running slot is already taken; `tenant_export_jobs_active_uk` refused the insert. */
export class TenantExportSlotTakenError extends Error {
  constructor() {
    super('An export is already queued or running for this tenant.');
    this.name = 'TenantExportSlotTakenError';
  }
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

function parseJson<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function timestamp(value: unknown): string | null {
  return value == null ? null : new Date(String(value)).toISOString();
}

export function toTenantExportRecord(row: Record<string, unknown>): TenantExportJobRecord {
  const knownFailure = ['LIMIT', 'ARTIFACT_TOO_LARGE', 'RUNNER_LOST', 'NO_PROGRESS'].includes(String(row.error_code));
  const safeFailure = !knownFailure && (row.error || row.error_code) ? tenantExportFailureReason(null) : null;
  return {
    exportJobId: String(row.export_job_id),
    requestedBy: String(row.requested_by),
    state: row.state as TenantExportState,
    formats: parseJson<TenantExportFormat[]>(row.formats, []),
    includeFiles: Boolean(row.include_files),
    profile: (row.profile as TenantExportProfileName) ?? 'tenant_owner',
    jobId: (row.job_id as string | null) ?? null,
    packageId: (row.package_id as string | null) ?? null,
    progress: parseJson<TenantExportProgress | null>(row.progress, null),
    rowCounts: parseJson<Record<string, number>>(row.row_counts, {}),
    exclusions: parseJson<TenantExportExclusion[]>(row.exclusions, []),
    artifacts: parseJson<TenantExportArtifact[]>(row.artifacts, []),
    error: safeFailure?.message ?? (row.error as string | null) ?? null,
    errorCode: safeFailure?.code ?? (row.error_code as TenantExportFailureCode | null) ?? null,
    errorValues: safeFailure ? null : parseJson<Record<string, string | number> | null>(row.error_values, null),
    queuedAt: timestamp(row.queued_at),
    startedAt: timestamp(row.started_at),
    cancelRequestedAt: timestamp(row.cancel_requested_at),
    completedAt: timestamp(row.completed_at),
    expiresAt: timestamp(row.expires_at),
    createdAt: timestamp(row.created_at)!,
    updatedAt: timestamp(row.updated_at)!,
  };
}

/**
 * Typed access to `tenant_export_jobs` / `tenant_export_downloads`. Every query
 * goes through `tenantDb`, so no method can read or write another tenant's
 * export even when handed a foreign export id.
 */
export class TenantExportJobRepository {
  constructor(
    private readonly knex: Knex,
    private readonly tenant: string
  ) {}

  private get db() {
    return tenantDb(this.knex, this.tenant);
  }

  /** Claim the per-tenant slot by inserting the queued row; the partial unique index is the lock. */
  async create(input: {
    requestedBy: string;
    formats: readonly TenantExportFormat[];
    includeFiles: boolean;
    profile?: TenantExportProfileName;
  }): Promise<TenantExportJobRecord> {
    const queuedAt = new Date();
    try {
      const [row] = await this.db
        .table('tenant_export_jobs')
        .insert({
          tenant: this.tenant,
          requested_by: input.requestedBy,
          state: 'queued',
          formats: JSON.stringify([...input.formats]),
          include_files: input.includeFiles,
          profile: input.profile ?? 'tenant_owner',
          queued_at: queuedAt,
        })
        .returning('*');
      return toTenantExportRecord(row);
    } catch (error) {
      // Postgres says 23505; the uniqueness itself is the slot, so a driver that
      // reports it differently still has to read as "an export is already running".
      const message = error instanceof Error ? error.message : '';
      if (
        String((error as { code?: string }).code) === '23505' ||
        (/tenant_export_jobs/.test(message) && /unique/i.test(message))
      ) {
        throw new TenantExportSlotTakenError();
      }
      throw error;
    }
  }

  /** Link the runner id without overwriting a worker's newer state. */
  async linkRunner(exportJobId: string, jobId: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .update({ job_id: jobId, updated_at: this.knex.fn.now() });
  }

  /**
   * Dispatch failed before any worker could see the job: drop our own still-queued
   * row so the tenant slot is free again. A newer state means a worker did start.
   */
  async releaseUnscheduled(exportJobId: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId, state: 'queued' })
      .whereNull('started_at')
      .delete();
  }

  /** Move queued → running for this runner attempt. False when another attempt owns it. */
  async claim(exportJobId: string, jobId: string): Promise<boolean> {
    const claimed = await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('running'))
      .where(builder => builder.whereNull('job_id').orWhere('job_id', jobId))
      .update({
        state: 'running',
        job_id: jobId,
        started_at: this.knex.fn.now(),
        error: null,
        error_code: null,
        error_values: null,
        updated_at: this.knex.fn.now(),
      });
    return claimed > 0;
  }

  /** Claim an upload in the same transaction that releases its recovery ownership. */
  async recordArtifact(exportJobId: string, artifact: TenantExportArtifact): Promise<void> {
    const row = await this.db.table('tenant_export_jobs')
      .where({ export_job_id: exportJobId, state: 'running' }).forUpdate().first();
    if (!row) throw new Error('Export ended before its artifact could be claimed');
    const current = toTenantExportRecord(row);
    const artifacts = [...current.artifacts.filter(stored => stored.fileId !== artifact.fileId), artifact];
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .update({ artifacts: JSON.stringify(artifacts), updated_at: this.knex.fn.now() });
  }

  /** What is left in storage for this export; retention sweeps whatever stays. */
  async setArtifacts(exportJobId: string, artifacts: readonly TenantExportArtifact[]): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .update({ artifacts: JSON.stringify([...artifacts]), updated_at: this.knex.fn.now() });
  }

  async saveProgress(exportJobId: string, progress: TenantExportProgress): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId, state: 'running' })
      .update({ progress: JSON.stringify(progress), updated_at: this.knex.fn.now() });
  }

  /**
   * Touch the row while a long write is in flight. Recovery reads `updated_at`
   * to tell a live export from a worker that died under one, and the write
   * phase (SQLite build, ZIP, validation, upload) reports no progress of its
   * own.
   */
  async heartbeat(exportJobId: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId, state: 'running' })
      .update({ updated_at: this.knex.fn.now() });
  }

  /** False when the row is no longer ours to complete: recovery or a cancel got there first. */
  async complete(
    exportJobId: string,
    result: {
      packageId: string | null;
      rowCounts: Record<string, number>;
      exclusions: readonly TenantExportExclusion[];
      artifacts: readonly TenantExportArtifact[];
      expiresAt: Date;
    }
  ): Promise<boolean> {
    const completed = await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('completed'))
      .whereNull('cancel_requested_at')
      .update({
        state: 'completed',
        package_id: result.packageId,
        row_counts: JSON.stringify(result.rowCounts),
        exclusions: JSON.stringify([...result.exclusions]),
        artifacts: JSON.stringify([...result.artifacts]),
        error: null,
        error_code: null,
        error_values: null,
        completed_at: this.knex.fn.now(),
        expires_at: result.expiresAt,
        updated_at: this.knex.fn.now(),
      });
    return completed > 0;
  }

  /**
   * Record a readable reason and free the tenant slot. The reason is stored
   * twice: the English sentence for logs and support, and the code plus values
   * the Exports screen renders in the admin's language.
   *
   * The artifact list is left alone: a failed export may own bytes its worker
   * never got to delete, and that list is the only record retention has of
   * them. Nothing offers them for download — the route serves `completed` rows
   * only.
   */
  async fail(exportJobId: string, failure: TenantExportFailure): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('failed'))
      .update({
        state: 'failed',
        error: failure.message.slice(0, 2000),
        error_code: failure.code,
        error_values: failure.values ? JSON.stringify(failure.values) : null,
        completed_at: this.knex.fn.now(),
        updated_at: this.knex.fn.now(),
      });
  }

  async requestCancel(exportJobId: string): Promise<boolean> {
    const marked = await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', ['queued', 'running'])
      .whereNull('cancel_requested_at')
      .update({ cancel_requested_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    return marked > 0;
  }

  /** Artifacts, as in `fail()`, are whatever is still in storage for retention to sweep. */
  async markCancelled(exportJobId: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('cancelled'))
      .update({
        state: 'cancelled',
        completed_at: this.knex.fn.now(),
        updated_at: this.knex.fn.now(),
      });
  }

  /**
   * The bytes are gone, the record of them is not: an expired row still says
   * what it contained and how big it was. The download route refuses any state
   * but `completed`, so keeping the inventory offers nothing to download.
   */
  async markExpired(exportJobId: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('expired'))
      .update({
        state: 'expired',
        updated_at: this.knex.fn.now(),
      });
  }

  async get(exportJobId: string): Promise<TenantExportJobRecord | null> {
    const row = await this.db.table('tenant_export_jobs').where({ export_job_id: exportJobId }).first();
    return row ? toTenantExportRecord(row) : null;
  }

  async list(limit = 50): Promise<TenantExportJobRecord[]> {
    const rows = await this.db.table('tenant_export_jobs').orderBy('created_at', 'desc').limit(limit);
    return rows.map(toTenantExportRecord);
  }

  async active(): Promise<TenantExportJobRecord | null> {
    const row = await this.db
      .table('tenant_export_jobs')
      .whereIn('state', ['queued', 'running'])
      .orderBy('created_at', 'desc')
      .first();
    return row ? toTenantExportRecord(row) : null;
  }

  /** Cheap re-read used at entity and file boundaries by the runner. */
  async isCancelRequested(exportJobId: string): Promise<boolean> {
    const row = await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .first('cancel_requested_at');
    return Boolean(row?.cancel_requested_at);
  }

  async recordDownload(exportJobId: string, artifactKind: TenantExportFormat, userId: string): Promise<void> {
    await this.db.table('tenant_export_downloads').insert({
      tenant: this.tenant,
      export_job_id: exportJobId,
      artifact_kind: artifactKind,
      user_id: userId,
    });
  }

  async listDownloads(
    exportJobId: string,
    limit = 100
  ): Promise<Array<{ downloadId: string; artifactKind: string; userId: string; downloadedAt: string }>> {
    const rows = await this.db
      .table('tenant_export_downloads')
      .where({ export_job_id: exportJobId })
      .orderBy('downloaded_at', 'desc')
      .limit(limit);
    return rows.map(row => ({
      downloadId: String(row.download_id),
      artifactKind: String(row.artifact_kind),
      userId: String(row.user_id),
      downloadedAt: timestamp(row.downloaded_at)!,
    }));
  }
}

export interface TenantExportJobData extends Record<string, unknown> {
  tenantId: string;
  userId: string;
  exportJobId: string;
  jobServiceId?: string;
}

/** A running export writes progress at most this often, so a long file capture is still visible. */
const PROGRESS_INTERVAL_MS = 2_000;

/** An export whose row has not been touched for this long had its worker die under it. */
export const TENANT_EXPORT_STALE_MINUTES = 20;

/** How often a running export touches its row, well inside TENANT_EXPORT_STALE_MINUTES. */
export const TENANT_EXPORT_HEARTBEAT_MS = 60_000;

const ARTIFACT_MEDIA_TYPES: Record<TenantExportFormat, string> = {
  amp: 'application/vnd.alga.amp+zip',
  csv: 'application/zip',
};

/**
 * Exclusions declared outside the record extractor, by the stable
 * `package_record_id` their producer gives them. Everything else arrives as a
 * structured note through `signals.onExclusion`.
 */
const EXCLUSION_CODES_BY_ID: Record<string, string> = {
  'credential-vault-excluded': 'CREDENTIALS',
  'commercial-catalog-excluded': 'PRODUCT_CATALOG',
  'provider-state-excluded': 'PROVIDER_STATE',
  'msp-private-stores-excluded': 'MSP_PRIVATE_STORES',
  'cross-tenant-stores-excluded': 'CROSS_TENANT_STORES',
  'files-not-requested': 'FILES_NOT_REQUESTED',
};

const EXCLUSION_CODES_BY_PREFIX: Array<[string, string]> = [
  ['unreadable-file:', 'FILE_UNREADABLE'],
  ['private-conversation-file:', 'CONVERSATION_FILE_PRIVATE'],
  ['unlinked-conversation-file:', 'CONVERSATION_FILE_UNLINKED'],
  ['unreadable-conversation-file:', 'CONVERSATION_FILE_UNREADABLE'],
];

function exclusionCode(packageRecordId: string): string | undefined {
  return (
    EXCLUSION_CODES_BY_ID[packageRecordId] ??
    EXCLUSION_CODES_BY_PREFIX.find(([prefix]) => packageRecordId.startsWith(prefix))?.[1]
  );
}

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
    const detail = String(row.detail ?? '');
    const key = [row.reason, code ?? '', note?.entity ?? '', note?.fields ?? '', note?.count ?? '', detail].join('|');
    const existing = grouped.get(key);
    if (existing) {
      existing.occurrences = (existing.occurrences ?? 1) + 1;
      continue;
    }
    grouped.set(key, {
      reason: String(row.reason),
      detail,
      ...(code ? { code } : {}),
      ...(note?.entity ? { entity: note.entity } : {}),
      ...(note?.count != null ? { count: note.count } : {}),
      ...(note?.fields ? { fields: note.fields } : {}),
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

/**
 * Background tenant data export.
 *
 * Order of operations: claim the queued row for this attempt, take one
 * repeatable-read snapshot, write every requested format from it, store each
 * artifact under the tenant's storage prefix, then record the terminal state.
 * Cancellation is honoured at entity and file boundaries and deletes whatever
 * was already stored; any other failure records a readable reason. Either way
 * the per-tenant slot is freed and the temporary directories are removed.
 */
export async function handleTenantExportJob(job: Job<TenantExportJobData>): Promise<void> {
  const { tenantId, userId, exportJobId } = job.data;
  if (!tenantId) throw new Error('tenantId is required in job payload');
  if (!exportJobId) throw new Error('exportJobId is required in job payload');
  if (!userId) throw new Error('userId is required in job payload');

  await runWithTenant(tenantId, async () => {
    const knex = await getConnection(tenantId);
    const repository = new TenantExportJobRepository(knex, tenantId);
    const runnerJobId = job.data.jobServiceId ?? job.id;
    // Claim first: a duplicate or late delivery must not export twice.
    if (!(await repository.claim(exportJobId, runnerJobId))) return;
    const record = await repository.get(exportJobId);
    if (!record) return;

    const stored: TenantExportArtifact[] = [];
    // The write phase reports no progress of its own, so the row is touched on
    // a timer: without it a large export looks abandoned to recovery.
    const heartbeat = setInterval(() => {
      void repository.heartbeat(exportJobId).catch(error =>
        console.warn('[tenant-export] could not record a heartbeat', error)
      );
    }, TENANT_EXPORT_HEARTBEAT_MS);
    heartbeat.unref?.();
    try {
      const result = await runTenantExport({ knex, tenant: tenantId, userId, record, repository, stored });
      const completed = await repository.complete(exportJobId, {
        packageId: result.packageId,
        rowCounts: result.rowCounts,
        exclusions: result.exclusions,
        artifacts: stored,
        expiresAt: new Date(Date.now() + TENANT_EXPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000),
      });
      // Someone else ended this export while we were writing (a cancel, or
      // recovery deciding the worker was lost). Nothing will ever offer these
      // bytes for download, so they are deleted here; whatever storage refuses
      // to delete stays on the row for retention to sweep.
      if (!completed) {
        console.warn('[tenant-export] export %s was ended elsewhere; discarding its artifacts', exportJobId);
        await releaseArtifacts(repository, tenantId, exportJobId, stored, userId);
        if (await repository.isCancelRequested(exportJobId)) await repository.markCancelled(exportJobId);
      }
    } catch (error) {
      // A cancelled or failed export keeps no downloadable artifact: the bytes
      // are a snapshot nobody asked for any more.
      await releaseArtifacts(repository, tenantId, exportJobId, stored, userId);
      if (error instanceof WorkspaceExportCancelledError) {
        await repository.markCancelled(exportJobId);
        return;
      }
      console.error('[tenant-export] export %s failed', exportJobId, error);
      await repository.fail(exportJobId, tenantExportFailureReason(error));
      throw error;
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
  if (error instanceof TenantExportArtifactTooLargeError) {
    return {
      message: error.message,
      code: 'ARTIFACT_TOO_LARGE',
      values: { kind: error.kind, size: error.size, limit: error.limit },
    };
  }
  return {
    message: 'The export failed before it could be written. Try again; if it keeps failing, contact support.',
    code: 'UNKNOWN',
  };
}

async function runTenantExport(context: {
  knex: Knex;
  tenant: string;
  userId: string;
  record: TenantExportJobRecord;
  repository: TenantExportJobRepository;
  stored: TenantExportArtifact[];
}): Promise<{ packageId: string | null; rowCounts: Record<string, number>; exclusions: TenantExportExclusion[] }> {
  const { knex, tenant, userId, record, repository, stored } = context;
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
      if (Date.now() - lastWrite < PROGRESS_INTERVAL_MS) return;
      lastWrite = Date.now();
      await repository.saveProgress(record.exportJobId, { ...progress });
    },
    assertNotCancelled: async () => {
      if (await repository.isCancelRequested(record.exportJobId)) throw new WorkspaceExportCancelledError();
    },
  };

  return service.withTenantOwnerSnapshot({ includeFiles: record.includeFiles, signals }, async snapshot => {
    await signals.assertNotCancelled();
    const rowCounts = Object.fromEntries(
      Object.entries(snapshot.rows).map(([table, tableRows]) => [table, tableRows?.length ?? 0])
    );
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
      const amp = await service.writeAmpPackage(snapshot);
      try {
        packageId = amp.manifest.package_id;
        await keep(await storeTenantExportArtifact({
          knex, tenant, userId, exportJobId: record.exportJobId, kind: 'amp', path: amp.path,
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
        includeFiles: record.includeFiles,
        manifest: {
          packageId,
          formatVersion: AMP_FORMAT_VERSION,
          producerName: 'alga-export',
          producerVersion: '1.0.0',
          exportStartedAt: snapshot.window.startedAt,
          exportCompletedAt: snapshot.window.completedAt,
        },
      });
      try {
        await keep(await storeTenantExportArtifact({
          knex, tenant, userId, exportJobId: record.exportJobId, kind: 'csv', path: bundle.path,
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
  exportJobId: string;
  kind: TenantExportFormat;
  path: string;
  fileName: string;
}): Promise<TenantExportArtifact> {
  const sha256 = await sha256OfFile(input.path);
  const { size } = await stat(input.path);
  // The provider's per-file ceiling can be lower than the AMP package limit, so
  // say so in the tenant's own terms rather than relaying a byte count.
  const { maxFileSize } = await getUploadPolicy();
  if (size > maxFileSize) {
    throw new TenantExportArtifactTooLargeError(input.kind, size, maxFileSize);
  }
  return withFileUploadTransaction(input.knex, input.tenant, async trx => {
    const stream = createReadStream(input.path);
    try {
      const file = await StorageService.uploadStream(input.tenant, stream, input.fileName, {
        mime_type: ARTIFACT_MEDIA_TYPES[input.kind],
        uploaded_by_id: input.userId,
        size,
        origin: 'system-artifact',
        metadata: tenantExportArtifactMetadata({ exportJobId: input.exportJobId, kind: input.kind }),
      });
      const artifact = { kind: input.kind, fileId: file.file_id, fileName: input.fileName, size, sha256 };
      await new TenantExportJobRepository(trx, input.tenant).recordArtifact(input.exportJobId, artifact);
      return { value: artifact, fileIds: [file.file_id] };
    } finally {
      stream.destroy();
    }
  });
}

/**
 * Delete stored artifact bytes. An export artifact was never a document, so its
 * deletion publishes no document event either, and bytes storage has already
 * lost are the desired end state. A failure is logged rather than raised and
 * reported back as the artifact that is still there, so a caller that promised
 * the bytes are gone (retention) can leave the row alone and sweep it again
 * instead of claiming otherwise.
 */
async function discardArtifacts<T extends Pick<TenantExportArtifact, 'fileId'>>(
  tenant: string,
  artifacts: readonly T[],
  userId: string
): Promise<{ remaining: T[] }> {
  const remaining: T[] = [];
  for (const artifact of artifacts) {
    try {
      await StorageService.deleteSystemArtifact(tenant, artifact.fileId, userId);
    } catch (error) {
      remaining.push(artifact);
      console.warn('[tenant-export] could not delete an export artifact', error);
    }
  }
  return { remaining };
}

/**
 * Give up the artifacts of an export that will never be downloaded, and leave
 * the row holding exactly what is still in storage: an artifact storage refused
 * to delete has to stay findable, or its bytes — a full copy of the tenant's
 * data — would sit in the tenant prefix with nothing able to name them.
 */
async function releaseArtifacts(
  repository: TenantExportJobRepository,
  tenant: string,
  exportJobId: string,
  artifacts: readonly TenantExportArtifact[],
  userId: string
): Promise<void> {
  const { remaining } = await discardArtifacts(tenant, artifacts, userId);
  try {
    await repository.setArtifacts(exportJobId, remaining);
  } catch (error) {
    console.warn('[tenant-export] could not record the artifacts left in storage', error);
  }
}

/**
 * Best-effort recovery on the read screens, modeled on the migration runner's:
 * an export whose runner row reports failure, or whose row has not been touched
 * for TENANT_EXPORT_STALE_MINUTES, had its worker die and is marked failed so
 * the tenant can start another export. A live run touches its row every
 * TENANT_EXPORT_HEARTBEAT_MS even while writing an artifact, so a long export
 * is never mistaken for an abandoned one; and if this call races a worker that
 * is about to finish, that worker's `complete()` matches no row and it deletes
 * its own artifacts instead of orphaning them.
 */
export async function reconcileTenantExportRunnerFailure(
  knex: Knex,
  tenant: string,
  exportJobId: string
): Promise<void> {
  try {
    const repository = new TenantExportJobRepository(knex, tenant);
    const record = await repository.get(exportJobId);
    if (!record || !['queued', 'running'].includes(record.state)) return;
    const stale = Date.now() - new Date(record.updatedAt).getTime() > TENANT_EXPORT_STALE_MINUTES * 60 * 1000;
    const runner = record.jobId
      ? await tenantDb(knex, tenant).table('jobs').where({ job_id: record.jobId }).first()
      : undefined;
    const runnerLost = Boolean(runner && ['failed', 'cancelled'].includes(String(runner.status)));
    if (!stale && !runnerLost) return;
    await repository.fail(
      exportJobId,
      runnerLost
        ? {
            message: 'The worker running this export reported a failure. Nothing was stored; run the export again.',
            code: 'RUNNER_LOST',
          }
        : {
            message: `This export stopped reporting progress for more than ${TENANT_EXPORT_STALE_MINUTES} minutes and was marked failed. Run it again.`,
            code: 'NO_PROGRESS',
            values: { minutes: TENANT_EXPORT_STALE_MINUTES },
          }
    );
  } catch {
    // Recovery is an optimisation on a read path; an unavailable runner table
    // must not keep the exports list from rendering.
    console.warn('[tenant-export] runner reconciliation unavailable; preserving current state.');
  }
}

/**
 * Retention: delete the bytes of every export past its expiry and mark the row
 * `expired`, keeping who ran it, when, and what it contained. Idempotent, and
 * tolerant of artifacts storage has already lost.
 *
 * A `completed` row is only marked `expired` once its bytes are provably gone:
 * the state is the product's statement that the artifacts were deleted, so a row
 * marked while a deletion failed would never be retried. The download route
 * refuses anything past `expires_at`, so a row left `completed` for the next
 * sweep offers nothing to download meanwhile.
 *
 * A `failed` or `cancelled` row owns bytes only when its worker died before it
 * could delete them (or storage refused). Those are partial artifacts nothing
 * can download, so they go on the first sweep rather than at an expiry they
 * never had, and the row's artifact list is cleared once they are gone.
 */
export async function expireTenantExports(knex: Knex, tenant: string): Promise<number> {
  const db = tenantDb(knex, tenant);
  // A dead worker must be recoverable even if nobody opens export history.
  const active = await db.table('tenant_export_jobs').whereIn('state', ['queued', 'running'])
    .orderBy('updated_at').limit(200).select('export_job_id');
  for (const row of active) await reconcileTenantExportRunnerFailure(knex, tenant, row.export_job_id);
  // Older workers had no upload session: a committed file row may never have
  // reached the job inventory. Discover it by its server-written metadata.
  const unlinkedFiles = () => db.table('external_files')
    .where({ is_deleted: false })
    .whereRaw("metadata ->> 'alga_artifact' = ?", ['tenant-export'])
    .whereRaw("metadata ->> 'export_job_id' = tenant_export_jobs.export_job_id::text");
  const rows = await db
    .table('tenant_export_jobs')
    .whereIn('state', ['completed', 'failed', 'cancelled', 'expired'])
    .where(candidate => candidate
      .where(inventory => inventory.whereNot('state', 'expired').whereNot('artifacts', '[]'))
      .orWhereExists(unlinkedFiles().select('file_id')))
    .where(candidate =>
      candidate.whereIn('state', ['failed', 'cancelled', 'expired']).orWhere(expired =>
        expired
          .where({ state: 'completed' })
          .whereNotNull('expires_at')
          .where('expires_at', '<=', knex.fn.now())
      )
    )
    .limit(200);
  const repository = new TenantExportJobRepository(knex, tenant);
  let swept = 0;
  for (const row of rows) {
    const record = toTenantExportRecord(row);
    const files = await db.table('external_files')
      .where({ is_deleted: false })
      .whereRaw("metadata ->> 'alga_artifact' = ?", ['tenant-export'])
      .whereRaw("metadata ->> 'export_job_id' = ?", [record.exportJobId])
      .select('file_id');
    const fileIds = new Set([...record.artifacts.map(artifact => artifact.fileId), ...files.map(file => String(file.file_id))]);
    const { remaining } = await discardArtifacts(tenant, [...fileIds].map(fileId => ({ fileId })), record.requestedBy);
    if (remaining.length > 0) {
      console.warn(
        '[tenant-export] %d artifact(s) of export %s could not be deleted; retrying on the next sweep',
        remaining.length,
        record.exportJobId
      );
      continue;
    }
    // An expired export still says what it contained and how big it was; an
    // ended one has nothing to account for, so its list goes with its bytes.
    if (record.state === 'completed') await repository.markExpired(record.exportJobId);
    else if (record.state !== 'expired') await repository.setArtifacts(record.exportJobId, []);
    swept += 1;
  }
  return swept;
}
