'use server'

import { localizeActionError, withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  CsvImportRequestError,
  acknowledgeCsvImportRun,
  addCsvImportRows,
  cancelCsvImportRun,
  createCsvImportRun,
  getCsvImportRun,
  getLatestCsvImportRun,
  listCsvImportRows,
  recoverCsvImportRuns,
  startCsvImportRun,
  toCsvImportStatus,
  type CsvImportRunRow,
} from '@alga-psa/shared/lib/csvImport/runStore';
import {
  isCsvImportActive,
  type CsvImportEntityType,
  type CsvImportMessage,
  type CsvImportRowOutcome,
  type CsvImportStatus,
} from '@alga-psa/shared/lib/csvImport/types';
import type { IUserWithRoles } from '@alga-psa/types';
import { actionError, permissionError, type ActionMessageError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { Knex } from 'knex';
import { hasMspPermission } from '../lib/authHelpers';

/**
 * The browser's side of a background CSV import. Every action checks the caller's permission again and works
 * only on runs the caller started; another user's run is answered like one that does not exist.
 */

type ActionFailure = ActionMessageError | ActionPermissionError;

export interface CsvImportResultRow {
  rowIndex: number;
  /** `pending` only in a run that ended before it got to this row. */
  outcome: CsvImportRowOutcome | 'pending';
  message: string;
  warnings: string[];
  /** Name and email of the record, or of the CSV row when nothing was saved. Null when no longer visible. */
  name: string | null;
  email: string | null;
  /** The CSV row as it was sent, for rows that were not imported. */
  originalData: Record<string, any> | null;
}

const ENTITIES: Record<CsvImportEntityType, { resource: 'client' | 'contact'; table: string; id: string; columns: string[] }> = {
  clients: { resource: 'client', table: 'clients', id: 'client_id', columns: ['client_name as name'] },
  contacts: { resource: 'contact', table: 'contacts', id: 'contact_name_id', columns: ['full_name as name', 'email'] },
};

const denied = () => permissionError('Permission denied: Cannot import these records', 'common:csvImport.errors.permission');
const notFound = () => actionError('This import no longer exists.', 'common:csvImport.errors.not_found');

async function mayImport(user: IUserWithRoles, entityType: CsvImportEntityType, updateExisting: boolean, knex: Knex): Promise<boolean> {
  const resource = ENTITIES[entityType]?.resource;
  if (!resource || !await hasMspPermission(user, resource, 'create', knex)) return false;
  return !updateExisting || hasMspPermission(user, resource, 'update', knex);
}

/** The caller's own run, or the error to answer with. */
async function ownRun(user: IUserWithRoles, tenant: string, knex: Knex, importRunId: string): Promise<CsvImportRunRow | ActionFailure> {
  const run = /^[0-9a-f-]{36}$/i.test(String(importRunId)) ? await getCsvImportRun(knex, tenant, importRunId) : undefined;
  if (!run || run.requested_by !== user.user_id) return notFound();
  return await mayImport(user, run.entity_type, run.options.updateExisting, knex) ? run : denied();
}

const isRun = (value: CsvImportRunRow | ActionFailure): value is CsvImportRunRow => 'import_run_id' in value;

/** A refusal the user can act on becomes an action error; anything else stays an exception. */
async function answer<T>(work: () => Promise<T>): Promise<T | ActionFailure> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CsvImportRequestError) return actionError(error.message, `common:csvImport.errors.${error.code}`);
    throw error;
  }
}

export const createCsvImport = withAuth(async (
  user, { tenant }, input: { entityType: CsvImportEntityType; totalRows: number; updateExisting: boolean },
): Promise<{ importRunId: string } | ActionFailure> => {
  const { knex } = await createTenantKnex();
  const updateExisting = input.updateExisting === true;
  if (!await mayImport(user, input.entityType, updateExisting, knex)) return denied();
  return answer(async () => ({
    importRunId: await createCsvImportRun(knex, tenant, {
      entityType: input.entityType, requestedBy: user.user_id, totalRows: input.totalRows, options: { updateExisting },
    }),
  }));
});

export const uploadCsvImportRows = withAuth(async (
  user, { tenant }, importRunId: string, startIndex: number, rows: Array<Record<string, unknown>>,
): Promise<{ stored: true } | ActionFailure> => {
  const { knex } = await createTenantKnex();
  const run = await ownRun(user, tenant, knex, importRunId);
  if (!isRun(run)) return run;
  return answer(async () => {
    await addCsvImportRows(knex, tenant, { importRunId, requestedBy: user.user_id, startIndex, rows });
    return { stored: true as const };
  });
});

/** Returns as soon as the import is queued. */
export const startCsvImport = withAuth(async (user, { tenant }, importRunId: string): Promise<CsvImportStatus | ActionFailure> => {
  const { knex } = await createTenantKnex();
  const run = await ownRun(user, tenant, knex, importRunId);
  if (!isRun(run)) return run;
  return answer(async () => {
    await startCsvImportRun(knex, tenant, { importRunId, requestedBy: user.user_id });
    return toCsvImportStatus((await getCsvImportRun(knex, tenant, importRunId))!);
  });
});

/** Also puts a run whose worker died back in the queue, so looking at it is enough to get it moving. */
export const getCsvImportStatus = withAuth(async (user, { tenant }, importRunId: string): Promise<CsvImportStatus | ActionFailure> => {
  const { knex } = await createTenantKnex();
  const run = await ownRun(user, tenant, knex, importRunId);
  if (!isRun(run)) return run;
  if (!isCsvImportActive(run.state) || !await recoverCsvImportRuns(knex, tenant, importRunId)) return toCsvImportStatus(run);
  return toCsvImportStatus((await getCsvImportRun(knex, tenant, importRunId))!);
});

/** The caller's newest import of this kind, running or ended. Null without one, or without the permission. */
export const getLatestCsvImport = withAuth(async (
  user, { tenant }, entityType: CsvImportEntityType,
): Promise<CsvImportStatus | null> => {
  const { knex } = await createTenantKnex();
  if (!ENTITIES[entityType]) return null;
  const run = await getLatestCsvImportRun(knex, tenant, { entityType, requestedBy: user.user_id });
  return run && await mayImport(user, entityType, run.options.updateExisting, knex) ? toCsvImportStatus(run) : null;
});

export const cancelCsvImport = withAuth(async (user, { tenant }, importRunId: string): Promise<CsvImportStatus | ActionFailure> => {
  const { knex } = await createTenantKnex();
  const run = await ownRun(user, tenant, knex, importRunId);
  if (!isRun(run)) return run;
  await cancelCsvImportRun(knex, tenant, { importRunId, requestedBy: user.user_id });
  return toCsvImportStatus((await getCsvImportRun(knex, tenant, importRunId))!);
});

/** The caller has seen the results: the dialog starts with a new file next time. */
export const acknowledgeCsvImport = withAuth(async (user, { tenant }, importRunId: string): Promise<void | ActionFailure> => {
  const { knex } = await createTenantKnex();
  const run = await ownRun(user, tenant, knex, importRunId);
  if (!isRun(run)) return run;
  await acknowledgeCsvImportRun(knex, tenant, { importRunId, requestedBy: user.user_id });
});

async function translate({ text, key, params }: CsvImportMessage): Promise<string> {
  if (!key) return text;
  const localized = await localizeActionError({ actionError: text, messageKey: key, messageParams: params });
  return localized.actionError;
}

/** Name and email of saved records, read through the caller's current client scope. */
async function visibleRecords(
  knex: Knex, tenant: string, user: IUserWithRoles, entityType: CsvImportEntityType, ids: string[],
): Promise<Map<string, { name: string | null; email: string | null }>> {
  const { resource, table, id, columns } = ENTITIES[entityType];
  if (ids.length === 0 || !await hasMspPermission(user, resource, 'read', knex)) return new Map();
  const narrowing = await (await createClientScopeContext(knex, tenant, user)).narrowing(resource, table);
  const records = await narrowing.apply(tenantDb(knex, tenant).table(table).whereIn(`${table}.${id}`, ids))
    .select(`${table}.${id} as id`, ...columns.map((column) => `${table}.${column}`));
  return new Map((records as Array<{ id: string; name: string | null; email?: string | null }>)
    .map((record) => [record.id, { name: record.name, email: record.email ?? null }]));
}

export const getCsvImportResults = withAuth(async (
  user, { tenant }, importRunId: string, input: { page: number; pageSize: number; onlyProblems: boolean },
): Promise<{ rows: CsvImportResultRow[]; total: number } | ActionFailure> => {
  const { knex } = await createTenantKnex();
  const run = await ownRun(user, tenant, knex, importRunId);
  if (!isRun(run)) return run;
  if (isCsvImportActive(run.state)) return { rows: [], total: 0 };

  const { rows, total } = await listCsvImportRows(knex, tenant, {
    importRunId, page: input.page, pageSize: input.pageSize, onlyProblems: input.onlyProblems === true,
  });
  const records = await visibleRecords(
    knex, tenant, user, run.entity_type, rows.flatMap((row) => (row.record_id ? [row.record_id] : [])),
  );
  return {
    total,
    rows: await Promise.all(rows.map(async (row): Promise<CsvImportResultRow> => {
      const record = row.record_id ? records.get(row.record_id) : undefined;
      const original = row.payload as Record<string, any> | null;
      return {
        rowIndex: row.row_index,
        outcome: row.outcome ?? 'pending',
        message: await translate(row.outcome
          ? { text: row.message ?? '', key: row.message_key ?? undefined, params: row.message_params ?? undefined }
          : { text: 'Not imported: the import ended before this row.', key: 'common:csvImport.rowNotProcessed' }),
        warnings: await Promise.all((row.warnings ?? []).map(translate)),
        name: record?.name ?? original?.client_name ?? original?.full_name ?? null,
        email: record?.email ?? original?.email ?? null,
        originalData: original,
      };
    })),
  };
});
