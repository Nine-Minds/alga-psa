import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** Artifacts expire this long after the export completed; the retention job then deletes the bytes. */
export const TENANT_EXPORT_RETENTION_DAYS = 7;

export const TENANT_EXPORT_JOB_NAME = 'tenant_export';

export type TenantExportState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';
export type TenantExportFormat = 'amp' | 'csv';
export type TenantExportProfileName = 'tenant_owner';

/** A stored artifact: the file-store id of the bytes, with the digest the download is checked against. */
export interface TenantExportArtifact {
  kind: TenantExportFormat;
  fileId: string;
  fileName: string;
  size: number;
  sha256: string;
}

/** What the runner has read so far; the exports view polls this while a job is active. */
export interface TenantExportProgress {
  entity: string | null;
  entitiesDone: number;
  entitiesTotal: number;
  rows: number;
  files: number;
}

export interface TenantExportExclusion {
  reason: string;
  detail: string;
}

export interface TenantExportJobRecord {
  exportJobId: string;
  requestedBy: string;
  state: TenantExportState;
  formats: TenantExportFormat[];
  includeFiles: boolean;
  profile: TenantExportProfileName;
  jobId: string | null;
  packageId: string | null;
  progress: TenantExportProgress | null;
  rowCounts: Record<string, number>;
  exclusions: TenantExportExclusion[];
  artifacts: TenantExportArtifact[];
  error: string | null;
  queuedAt: string | null;
  startedAt: string | null;
  cancelRequestedAt: string | null;
  completedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * The only legal state moves. Every repository mutation derives its `WHERE
 * state IN (...)` from this map, so an illegal move (completed → running,
 * expired → completed) updates no row rather than rewriting history.
 */
export const TENANT_EXPORT_TRANSITIONS: Readonly<Record<TenantExportState, readonly TenantExportState[]>> = Object.freeze({
  queued: ['running', 'cancelled', 'failed'],
  running: ['completed', 'failed', 'cancelled'],
  completed: ['expired'],
  failed: [],
  cancelled: [],
  expired: [],
});

export function canTransitionTenantExport(from: TenantExportState, to: TenantExportState): boolean {
  return (TENANT_EXPORT_TRANSITIONS[from] ?? []).includes(to);
}

/** States an export may legally move into `to` from. */
export function tenantExportStatesInto(to: TenantExportState): TenantExportState[] {
  return (Object.keys(TENANT_EXPORT_TRANSITIONS) as TenantExportState[]).filter(from =>
    canTransitionTenantExport(from, to)
  );
}

/** The per-tenant running slot is already taken; `tenant_export_jobs_active_uk` refused the insert. */
export class TenantExportSlotTakenError extends Error {
  constructor() {
    super('An export is already queued or running for this tenant.');
    this.name = 'TenantExportSlotTakenError';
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
    error: (row.error as string | null) ?? null,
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
      if (String((error as { code?: string }).code) === '23505') throw new TenantExportSlotTakenError();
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
        updated_at: this.knex.fn.now(),
      });
    return claimed > 0;
  }

  async saveProgress(exportJobId: string, progress: TenantExportProgress): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId, state: 'running' })
      .update({ progress: JSON.stringify(progress), updated_at: this.knex.fn.now() });
  }

  async complete(
    exportJobId: string,
    result: {
      packageId: string | null;
      rowCounts: Record<string, number>;
      exclusions: readonly TenantExportExclusion[];
      artifacts: readonly TenantExportArtifact[];
      expiresAt: Date;
    }
  ): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('completed'))
      .update({
        state: 'completed',
        package_id: result.packageId,
        row_counts: JSON.stringify(result.rowCounts),
        exclusions: JSON.stringify([...result.exclusions]),
        artifacts: JSON.stringify([...result.artifacts]),
        error: null,
        completed_at: this.knex.fn.now(),
        expires_at: result.expiresAt,
        updated_at: this.knex.fn.now(),
      });
  }

  /** Record a readable reason and free the tenant slot. */
  async fail(exportJobId: string, error: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('failed'))
      .update({
        state: 'failed',
        error: error.slice(0, 2000),
        artifacts: JSON.stringify([]),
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

  async markCancelled(exportJobId: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('cancelled'))
      .update({
        state: 'cancelled',
        artifacts: JSON.stringify([]),
        completed_at: this.knex.fn.now(),
        updated_at: this.knex.fn.now(),
      });
  }

  async markExpired(exportJobId: string): Promise<void> {
    await this.db
      .table('tenant_export_jobs')
      .where({ export_job_id: exportJobId })
      .whereIn('state', tenantExportStatesInto('expired'))
      .update({
        state: 'expired',
        artifacts: JSON.stringify([]),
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
