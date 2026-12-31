/**
 * What a screen or the REST API can ask of a records export, for any kind of record. An export belongs to the person
 * who started it, and only while they may still read its records; anyone else gets the answer for an export that
 * does not exist. The server actions and API routes are thin wrappers around these.
 */
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import {
  RecordsExportRefusedError,
  recordsExportRefusal,
  type RecordsExportDefinition,
  type RecordsExportFormat,
  type RecordsExportOrigin,
} from '@alga-psa/shared/lib/recordsExport/definition';
import type { IUserWithRoles, RecordsExportFailureCode, RecordsExportStatus } from '@alga-psa/types';
import { getJobRunner } from '../../jobRunnerAccessor';
import {
  TENANT_EXPORT_JOB_NAME,
  TenantExportJobRepository,
  TenantExportSlotTakenError,
  reconcileTenantExportRunnerFailure,
} from '../tenantExportJob';
import { isTenantImportActiveError, unlessHeld } from '../tenantHold';
import type { RecordsExportRequest, TenantExportFailureCode, TenantExportJobRecord } from '../types';
import { recordsExportDefinition } from './registry';

export class RecordsExportRequestError extends Error {
  constructor(
    readonly code: 'permission' | 'not_found' | 'already_running' | 'tenant_import_active' | 'invalid',
    message: string,
    /** The running export, for `already_running`. */
    readonly exportJobId?: string,
  ) {
    super(message);
    this.name = 'RecordsExportRequestError';
  }
}

/** Who is asking. A REST caller is the owner of the key together with the key. */
export interface RecordsExportViewer {
  user: IUserWithRoles;
  apiKeyId?: string;
}

const notFound = () => new RecordsExportRequestError('not_found', 'This export no longer exists.');

async function mayRead(knex: Knex, tenant: string, user: IUserWithRoles, definition: RecordsExportDefinition | undefined): Promise<boolean> {
  return Boolean(definition && user.user_type === 'internal' && await hasPermission({ ...user, tenant }, definition.resource, 'read', knex));
}

/**
 * Whether this viewer may see and download the export: their own, still permitted, and with the same key when a key
 * started it. An administrator is no exception, because a file can hold more than its reader may see.
 */
export async function ownsRecordsExport(
  knex: Knex, tenant: string, viewer: RecordsExportViewer, record: TenantExportJobRecord,
): Promise<boolean> {
  return record.exportKind !== null
    && record.requestedBy === viewer.user.user_id
    && record.request?.apiKeyId === viewer.apiKeyId
    && await mayRead(knex, tenant, viewer.user, recordsExportDefinition(record.exportKind));
}

export interface CreateRecordsExportInput {
  source: string;
  origin: RecordsExportOrigin;
  format?: RecordsExportFormat;
  params: unknown;
  apiKeyId?: string;
  sessionId?: string;
}

/** Starts an export and returns at once. */
export async function createRecordsExport(
  knex: Knex, tenant: string, user: IUserWithRoles, input: CreateRecordsExportInput,
): Promise<{ exportJobId: string }> {
  const definition = recordsExportDefinition(input.source);
  if (!await mayRead(knex, tenant, user, definition) || definition!.origin !== input.origin) {
    throw new RecordsExportRequestError('permission', 'Permission denied: Cannot export these records');
  }
  const { source, needsSession, formats } = definition!;
  const format = input.format ?? 'csv';
  let request: RecordsExportRequest;
  try {
    if (!formats.includes(format)) throw new RecordsExportRefusedError('INVALID', `Format ${format} is not offered for this export.`);
    const params = definition!.parseParams(input.params);
    request = {
      params: await definition!.prepare?.(knex, tenant, user, params) ?? params,
      format,
      origin: input.origin,
      ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
      ...(needsSession && input.sessionId ? { sessionId: input.sessionId } : {}),
    };
  } catch (error) {
    const refusal = recordsExportRefusal(error);
    if (!refusal) throw error;
    throw new RecordsExportRequestError(refusal === 'INVALID' ? 'invalid' : 'permission', (error as Error).message);
  }

  const repository = new TenantExportJobRepository(knex, tenant);
  // An export whose worker died must not hold the slot until someone looks at it.
  const running = async () => {
    const latest = await repository.latestRecordsExport(user.user_id, source);
    return latest && ['queued', 'running'].includes(latest.state) ? latest : null;
  };
  const before = await running();
  if (before) await reconcileTenantExportRunnerFailure(knex, tenant, before.exportJobId);

  let record: TenantExportJobRecord;
  try {
    record = await unlessHeld(knex, tenant, (trx) => new TenantExportJobRepository(trx, tenant).create({
      requestedBy: user.user_id,
      formats: [format === 'json' ? 'records_json' : 'records_csv'],
      includeFiles: false,
      records: { exportKind: source, request },
    }));
  } catch (error) {
    if (isTenantImportActiveError(error)) {
      throw new RecordsExportRequestError('tenant_import_active', 'A full import into this workspace is not finished.');
    }
    if (error instanceof TenantExportSlotTakenError) {
      throw new RecordsExportRequestError('already_running', 'You already have an export of this list running.', (await running())?.exportJobId);
    }
    throw error;
  }

  const { exportJobId } = record;
  try {
    const { jobId } = await (await getJobRunner()).scheduleJob(TENANT_EXPORT_JOB_NAME, {
      tenantId: tenant, userId: user.user_id, exportJobId, metadata: { user_id: user.user_id, exportJobId },
    });
    if (!jobId) throw new Error('Export scheduling completed without returning a job id.');
    await repository.linkRunner(exportJobId, jobId);
  } catch (error) {
    // Only a still-queued row: a worker that already claimed it owns its lifecycle from that point.
    await repository.releaseUnscheduled(exportJobId);
    throw error;
  }
  return { exportJobId };
}

async function ownRecord(knex: Knex, tenant: string, viewer: RecordsExportViewer, exportJobId: string): Promise<TenantExportJobRecord> {
  const wellFormed = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(exportJobId));
  const record = wellFormed ? await new TenantExportJobRepository(knex, tenant).get(exportJobId) : null;
  if (!record || !await ownsRecordsExport(knex, tenant, viewer, record)) throw notFound();
  return record;
}

const FAILURES: Partial<Record<TenantExportFailureCode, RecordsExportFailureCode>> = {
  LIMIT: 'limit',
  ARTIFACT_TOO_LARGE: 'too_large',
  REQUESTER_UNAVAILABLE: 'requester_unavailable',
  PERMISSION_DENIED: 'permission_denied',
  SESSION_ENDED: 'session_ended',
  RUNNER_LOST: 'interrupted',
  NO_PROGRESS: 'interrupted',
};

function toStatus(record: TenantExportJobRecord): RecordsExportStatus {
  const expired = record.state === 'completed' && record.expiresAt !== null && new Date(record.expiresAt).getTime() <= Date.now();
  const failureCode = record.state === 'failed' ? FAILURES[record.errorCode ?? 'UNKNOWN'] ?? 'unknown' : null;
  const value = failureCode === 'limit' ? record.errorValues?.value : failureCode === 'too_large' ? record.errorValues?.limit : undefined;
  return {
    exportJobId: record.exportJobId,
    source: record.exportKind!,
    state: expired ? 'expired' : record.state,
    rows: record.rowCounts[record.exportKind!] ?? record.progress?.rows ?? 0,
    fileName: record.artifacts[0]?.fileName ?? null,
    size: record.artifacts[0]?.size ?? null,
    cancelRequested: record.cancelRequestedAt !== null,
    dismissed: record.dismissedAt !== null,
    failureCode,
    failureValue: value === undefined ? null : Number(value),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}

/** Also ends an export whose worker died, so looking at it is enough to be able to start another. */
export async function getRecordsExportStatus(
  knex: Knex, tenant: string, viewer: RecordsExportViewer, exportJobId: string,
): Promise<RecordsExportStatus> {
  let record = await ownRecord(knex, tenant, viewer, exportJobId);
  if (record.state === 'queued' || record.state === 'running') {
    await reconcileTenantExportRunnerFailure(knex, tenant, exportJobId);
    record = await ownRecord(knex, tenant, viewer, exportJobId);
  }
  return toStatus(record);
}

/** The person's newest export of this list, running or ended. Null without one, or without the permission. */
export async function getLatestRecordsExport(
  knex: Knex, tenant: string, user: IUserWithRoles, source: string,
): Promise<RecordsExportStatus | null> {
  const record = await new TenantExportJobRepository(knex, tenant).latestRecordsExport(user.user_id, source);
  if (!record) return null;
  try {
    return await getRecordsExportStatus(knex, tenant, { user }, record.exportJobId);
  } catch (error) {
    if (error instanceof RecordsExportRequestError) return null;
    throw error;
  }
}

/** A worker busy with the export stops after its current batch; an export nobody works on ends here and now. */
export async function cancelRecordsExport(
  knex: Knex, tenant: string, viewer: RecordsExportViewer, exportJobId: string,
): Promise<RecordsExportStatus> {
  const record = await ownRecord(knex, tenant, viewer, exportJobId);
  const repository = new TenantExportJobRepository(knex, tenant);
  await repository.requestCancel(exportJobId);
  if (record.state === 'queued') await repository.markCancelled(exportJobId);
  return toStatus(await ownRecord(knex, tenant, viewer, exportJobId));
}

/** The person has seen the result: the list no longer shows it. The file stays on the Exports screen until it expires. */
export async function dismissRecordsExport(knex: Knex, tenant: string, user: IUserWithRoles, exportJobId: string): Promise<void> {
  await ownRecord(knex, tenant, { user }, exportJobId);
  await new TenantExportJobRepository(knex, tenant).dismiss(exportJobId);
}
