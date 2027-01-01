import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import {
  TENANT_EXPORT_FAILURE_CODES,
  TENANT_EXPORT_JOB_NAME,
  type RecordsExportRequest,
  type TenantExportArtifact,
  type TenantExportExclusion,
  type TenantExportFailure,
  type TenantExportFailureCode,
  type TenantExportFormat,
  type TenantExportJobRecord,
  type TenantExportJobView,
  type TenantExportProfileName,
  type TenantExportProgress,
  type TenantExportState,
  tenantExportStatesInto,
} from './types';

export { TENANT_EXPORT_JOB_NAME };

/**
 * The running slot is already taken, and the unique index refused the insert: `tenant_export_jobs_tenant_active_uk`
 * holds one whole-tenant export per tenant, `tenant_export_jobs_records_active_uk` one records export per person and kind.
 */
export class TenantExportSlotTakenError extends Error {
  constructor() {
    super('An export is already queued or running for this tenant.');
    this.name = 'TenantExportSlotTakenError';
  }
}

/** A failure with no reason an admin could act on. */
export const UNKNOWN_EXPORT_FAILURE: TenantExportFailure = {
  message: 'The export failed before it could be written. Try again; if it keeps failing, contact support.',
  code: 'UNKNOWN',
};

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
  const knownFailure = row.error_code !== 'UNKNOWN' && (TENANT_EXPORT_FAILURE_CODES as readonly string[]).includes(String(row.error_code));
  const safeFailure = !knownFailure && (row.error || row.error_code) ? UNKNOWN_EXPORT_FAILURE : null;
  return {
    exportJobId: String(row.export_job_id),
    exportKind: (row.export_kind as string | null) ?? null,
    request: parseJson<RecordsExportRequest | null>(row.request, null),
    dismissedAt: timestamp(row.dismissed_at),
    requestedBy: String(row.requested_by),
    state: row.state as TenantExportState,
    formats: parseJson<TenantExportFormat[]>(row.formats, []),
    includeFiles: Boolean(row.include_files),
    profile: (row.profile as TenantExportProfileName) ?? 'tenant_owner',
    jobId: (row.job_id as string | null) ?? null,
    attempt: Number(row.attempt ?? 0),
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

/** What the Exports screen receives. File-store ids stay on the server: the download route takes the export and a format. */
export function toTenantExportView(record: TenantExportJobRecord): TenantExportJobView {
  const { artifacts, jobId: _jobId, attempt: _attempt, request, dismissedAt: _dismissedAt, ...rest } = record;
  return {
    ...rest, origin: request?.origin ?? null, subjectName: request?.subject?.name ?? null,
    artifacts: artifacts.map(({ fileId: _fileId, ...artifact }) => artifact),
  };
}

/** Whether the attempt asking still owns a live export. */
export type TenantExportAttemptStatus = 'live' | 'cancel_requested' | 'lost';

/**
 * Typed access to `tenant_export_jobs` / `tenant_export_downloads`. Every query
 * goes through `tenantDb`, so no method can read or write another tenant's
 * export even when handed a foreign export id.
 *
 * A repository made for one `attempt` changes the row only while that attempt
 * owns it. A worker that lost contact with Temporal may still be running when
 * its replacement claims the export; from that moment nothing it does reaches
 * the row, so it can neither record a second artifact nor end its successor.
 */
export class TenantExportJobRepository {
  constructor(
    private readonly knex: Knex,
    private readonly tenant: string,
    private readonly attempt?: number
  ) {}

  private get db() {
    return tenantDb(this.knex, this.tenant);
  }

  private row(exportJobId: string): Knex.QueryBuilder {
    const query = this.db.table('tenant_export_jobs').where({ export_job_id: exportJobId });
    return this.attempt === undefined ? query : query.where({ attempt: this.attempt });
  }

  /** Claim the running slot by inserting the queued row; the partial unique index is the lock. */
  async create(input: {
    requestedBy: string;
    formats: readonly TenantExportFormat[];
    includeFiles: boolean;
    profile?: TenantExportProfileName;
    records?: { exportKind: string; request: RecordsExportRequest };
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
          ...(input.records
            ? { export_kind: input.records.exportKind, request: JSON.stringify(input.records.request) }
            : {}),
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

  /**
   * Move queued → running and return the attempt that now owns the export, or
   * null when another delivery does. `restart` is the runner's statement that
   * the previous attempt of this same job ended or was lost: the export starts
   * over from a new snapshot under the next attempt number.
   */
  async claim(exportJobId: string, jobId: string, options: { restart?: boolean } = {}): Promise<TenantExportJobRecord | null> {
    const [row] = await this.row(exportJobId)
      .where(state => {
        state.whereIn('state', tenantExportStatesInto('running'));
        if (options.restart) state.orWhere({ state: 'running', job_id: jobId });
      })
      .where(builder => builder.whereNull('job_id').orWhere('job_id', jobId))
      .update({
        state: 'running',
        job_id: jobId,
        attempt: this.knex.raw('attempt + 1'),
        started_at: this.knex.fn.now(),
        progress: '{}',
        error: null,
        error_code: null,
        error_values: null,
        updated_at: this.knex.fn.now(),
      })
      .returning('*');
    return row ? toTenantExportRecord(row) : null;
  }

  /** Claim an upload in the same transaction that releases its recovery ownership. */
  async recordArtifact(exportJobId: string, artifact: TenantExportArtifact): Promise<void> {
    const row = await this.row(exportJobId).where({ state: 'running' }).forUpdate().first();
    if (!row) throw new Error('Export ended before its artifact could be claimed');
    const current = toTenantExportRecord(row);
    const artifacts = [...current.artifacts.filter(stored => stored.fileId !== artifact.fileId), artifact];
    await this.row(exportJobId)
      .update({ artifacts: JSON.stringify(artifacts), updated_at: this.knex.fn.now() });
  }

  /** What is left in storage for this export; retention sweeps whatever stays. */
  async setArtifacts(exportJobId: string, artifacts: readonly TenantExportArtifact[]): Promise<void> {
    await this.row(exportJobId)
      .update({ artifacts: JSON.stringify([...artifacts]), updated_at: this.knex.fn.now() });
  }

  async saveProgress(exportJobId: string, progress: TenantExportProgress): Promise<void> {
    await this.row(exportJobId).where({ state: 'running' })
      .update({ progress: JSON.stringify(progress), updated_at: this.knex.fn.now() });
  }

  /**
   * Touch the row while a long write is in flight, and learn whether the
   * attempt should go on. Recovery reads `updated_at` to tell a live export
   * from a worker that died under one, and the write phase (SQLite build, ZIP,
   * validation, upload) reports no progress of its own.
   */
  async heartbeat(exportJobId: string): Promise<TenantExportAttemptStatus> {
    const [row] = await this.row(exportJobId).where({ state: 'running' })
      .update({ updated_at: this.knex.fn.now() })
      .returning(['export_job_id', 'cancel_requested_at']);
    if (!row) return 'lost';
    return row.cancel_requested_at ? 'cancel_requested' : 'live';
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
    const completed = await this.row(exportJobId)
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
    await this.row(exportJobId)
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
    const marked = await this.row(exportJobId)
      .whereIn('state', ['queued', 'running'])
      .whereNull('cancel_requested_at')
      .update({ cancel_requested_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
    return marked > 0;
  }

  /** Artifacts, as in `fail()`, are whatever is still in storage for retention to sweep. */
  async markCancelled(exportJobId: string): Promise<void> {
    await this.row(exportJobId)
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
    await this.row(exportJobId)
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

  /** The newest exports of each sort, so that many small list exports do not push a workspace export out of the history. */
  async list(limit = 50): Promise<TenantExportJobRecord[]> {
    const newest = (where: (query: Knex.QueryBuilder) => Knex.QueryBuilder) =>
      where(this.db.table('tenant_export_jobs')).orderBy('created_at', 'desc').limit(limit);
    const rows = [
      ...await newest(query => query.whereNull('export_kind')),
      ...await newest(query => query.whereNotNull('export_kind')),
    ].sort((left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime());
    return rows.map(toTenantExportRecord);
  }

  /** The running export of the whole tenant. */
  async active(): Promise<TenantExportJobRecord | null> {
    const row = await this.db
      .table('tenant_export_jobs')
      .whereIn('state', ['queued', 'running'])
      .whereNull('export_kind')
      .orderBy('created_at', 'desc')
      .first();
    return row ? toTenantExportRecord(row) : null;
  }

  /** This person's newest export of one kind, running or ended: of any subject, of this one, or (null) of none. */
  async latestRecordsExport(requestedBy: string, exportKind: string, subjectId?: string | null): Promise<TenantExportJobRecord | null> {
    const query = this.db.table('tenant_export_jobs').where({ requested_by: requestedBy, export_kind: exportKind });
    if (subjectId !== undefined) query.whereRaw("request #>> '{subject,id}' IS NOT DISTINCT FROM ?::text", [subjectId]);
    const row = await query
      .orderBy('created_at', 'desc')
      .first();
    return row ? toTenantExportRecord(row) : null;
  }

  async dismiss(exportJobId: string): Promise<void> {
    await this.row(exportJobId).whereNotIn('state', ['queued', 'running']).whereNull('dismissed_at')
      .update({ dismissed_at: this.knex.fn.now() });
  }

  /** Cheap re-read used at entity and file boundaries by the runner. */
  async attemptStatus(exportJobId: string): Promise<TenantExportAttemptStatus> {
    const row = await this.row(exportJobId).first('state', 'cancel_requested_at');
    if (row?.state !== 'running') return 'lost';
    return row.cancel_requested_at ? 'cancel_requested' : 'live';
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

/** An export whose row has not been touched for this long had its worker die under it. */
export const TENANT_EXPORT_STALE_MINUTES = 20;

/** How often a running export touches its row, well inside TENANT_EXPORT_STALE_MINUTES. */
export const TENANT_EXPORT_HEARTBEAT_MS = 60_000;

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
export async function releaseArtifacts(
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
 * Every file an export owns, by the job's inventory and by the marker written
 * with the file itself. The marker also finds a file whose worker died between
 * storing it and recording it.
 */
async function ownedArtifactFileIds(knex: Knex, tenant: string, record: TenantExportJobRecord): Promise<string[]> {
  const files = await tenantDb(knex, tenant).table('external_files')
    .where({ is_deleted: false })
    .whereRaw("metadata ->> 'alga_artifact' = ?", ['tenant-export'])
    .whereRaw("metadata ->> 'export_job_id' = ?", [record.exportJobId])
    .select('file_id');
  return [...new Set([...record.artifacts.map(artifact => artifact.fileId), ...files.map(file => String(file.file_id))])];
}

/**
 * Remove what an earlier attempt of this export left behind, before the new
 * attempt takes its own snapshot. The caller has already claimed the row, so
 * the earlier attempt can add nothing more. A file storage refuses to delete
 * keeps its marker, and retention removes it.
 */
export async function discardEarlierAttempt(
  knex: Knex,
  tenant: string,
  record: TenantExportJobRecord
): Promise<void> {
  const fileIds = await ownedArtifactFileIds(knex, tenant, record);
  if (fileIds.length === 0) return;
  const { remaining } = await discardArtifacts(tenant, fileIds.map(fileId => ({ fileId })), record.requestedBy);
  const left = new Set(remaining.map(artifact => artifact.fileId));
  await new TenantExportJobRepository(knex, tenant, record.attempt)
    .setArtifacts(record.exportJobId, record.artifacts.filter(artifact => left.has(artifact.fileId)));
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
    // Fenced to the attempt that was read: one that claimed the export since is alive.
    await new TenantExportJobRepository(knex, tenant, record.attempt).fail(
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
    const fileIds = await ownedArtifactFileIds(knex, tenant, record);
    const { remaining } = await discardArtifacts(tenant, fileIds.map(fileId => ({ fileId })), record.requestedBy);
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
