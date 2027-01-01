/**
 * Writes one records export: the part of the tenant export job for rows with an `export_kind`.
 *
 * Everything is read in one read-only snapshot, in batches that go straight to a file, so an export costs the
 * memory of one batch and holds exactly the rows the database had at one moment. Community runs this inside the web
 * server, hence the turn for the event loop after every batch.
 */
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { finished } from 'node:stream/promises';
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import { csvLine } from '@alga-psa/shared/lib/recordsExport/csv';
import type { RecordsExportContent, RecordsExportDefinition, RecordsExportFormat } from '@alga-psa/shared/lib/recordsExport/definition';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  WORKSPACE_EXPORT_ROWS_PER_ENTITY,
  type TenantExportFailureCode,
  type TenantExportFormat,
  type TenantExportJobRecord,
  type TenantExportProgress,
} from '../types';
import { WorkspaceExportLimitError } from '../workspaceExport';
import { recordsExportDefinition } from './registry';

/** The export may not go on, for a reason its owner is told. */
export class RecordsExportStoppedError extends Error {
  constructor(readonly code: TenantExportFailureCode, message: string) {
    super(message);
    this.name = 'RecordsExportStoppedError';
  }
}

export interface RecordsExportRun {
  knex: Knex;
  tenant: string;
  record: TenantExportJobRecord;
  /** Throws once the export was cancelled or taken over. */
  assertActive(): Promise<void>;
  saveProgress(progress: TenantExportProgress): Promise<void>;
  store(file: { kind: TenantExportFormat; path: string; fileName: string }): Promise<void>;
  maxRows?: number;
}

const PROGRESS_INTERVAL_MS = 1_000;

/** The requester as they are now, or why the export may not run in their name. */
async function requester(run: RecordsExportRun, definition: RecordsExportDefinition): Promise<IUserWithRoles> {
  const { knex, tenant, record } = run;
  const found = await getUserWithRoles(record.requestedBy, tenant) as IUserWithRoles | null;
  if (!found || found.is_inactive || found.user_type !== 'internal') {
    throw new RecordsExportStoppedError('REQUESTER_UNAVAILABLE', 'The person who started this export is no longer active.');
  }
  const user = { ...found, tenant };
  const apiKeyId = record.request?.apiKeyId;
  const keyUsable = !apiKeyId || Boolean(await tenantDb(knex, tenant).table('api_keys')
    .where({ api_key_id: apiKeyId, user_id: user.user_id, active: true })
    .where((key) => key.whereNull('expires_at').orWhere('expires_at', '>', knex.fn.now()))
    .first('api_key_id'));
  if (!keyUsable || !await hasPermission(user, definition.resource, 'read', knex)) {
    throw new RecordsExportStoppedError('PERMISSION_DENIED', 'The person who started this export may no longer read these records.');
  }
  return user;
}

export async function runRecordsExport(run: RecordsExportRun): Promise<{ rows: number }> {
  const { knex, tenant, record } = run;
  const definition = recordsExportDefinition(record.exportKind!);
  if (!definition || !record.request) throw new RecordsExportStoppedError('UNSUPPORTED', `No export for ${record.exportKind}`);
  const { params, format, apiKeyId, sessionId } = record.request;
  const user = await requester(run, definition);

  const directory = await mkdtemp(join(tmpdir(), 'records-export-'));
  try {
    const path = join(directory, `records.${format}`);
    const rows = await knex.transaction(async (trx) => {
      const content = await definition.open({
        trx, knex, tenant, user, params, format, ...(apiKeyId ? { apiKeyId } : {}), ...(sessionId ? { sessionId } : {}),
      });
      return writeRows(run, content, format, path, Math.min(run.maxRows ?? WORKSPACE_EXPORT_ROWS_PER_ENTITY, definition.maxRows ?? Infinity));
    }, { isolationLevel: 'repeatable read', readOnly: true });
    await run.assertActive();
    await run.store({
      kind: format === 'json' ? 'records_json' : 'records_csv', path, fileName: `${definition.fileName(params)}.${format}`,
    });
    return { rows };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function writeRows(run: RecordsExportRun, content: RecordsExportContent, format: RecordsExportFormat, path: string, limit: number): Promise<number> {
  const source = run.record.exportKind!;
  const file = createWriteStream(path);
  // Listened to from the start: an error between two writes would otherwise end the process.
  const closed = finished(file);
  closed.catch(() => {});
  const write = async (text: string) => {
    if (text && !file.write(text)) await Promise.race([once(file, 'drain'), closed]);
  };
  const json = format === 'json';
  const line = json
    ? (row: Record<string, unknown>) => JSON.stringify(row)
    : (row: Record<string, unknown>) => csvLine(content.columns.map(({ key }) => row[key]));
  let rows = 0;
  let reported = 0;
  try {
    await write(content.envelope?.head ?? (json ? '[' : ''));
    if (!json) await write(csvLine(content.columns.map(({ header }) => header)));
    for await (const batch of content.rows) {
      if (rows + batch.length > limit) throw new WorkspaceExportLimitError('rowsPerEntity', source, limit);
      const separator = json ? ',' : '\n';
      const text = batch.map(line).join(separator);
      await write(batch.length === 0 ? '' : json && rows === 0 ? text : `${separator}${text}`);
      rows += batch.length;
      if (Date.now() - reported >= PROGRESS_INTERVAL_MS) {
        reported = Date.now();
        await run.saveProgress({ entity: source, entitiesDone: 0, entitiesTotal: 1, rows, files: 0 });
      }
      await run.assertActive();
      await nextTurn();
    }
    await write(content.envelope?.tail ?? (json ? ']' : ''));
    file.end();
    await closed;
    return rows;
  } finally {
    file.destroy();
  }
}
