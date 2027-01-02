'use server';

import { isActiveInternalMspPrincipal } from '@alga-psa/authorization/ticketRecordAuthorization';
import { createMessageTranslator, withAuth } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import {
  RecordsImportRequestError,
  cancelRecordsImport,
  createRecordsImport,
  dismissRecordsImport,
  getLatestRecordsImport,
  getRecordsImportResults,
  getRecordsImportStatus,
} from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import type { RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import type { RecordsImportExisting, RecordsImportRowView, RecordsImportStatus } from '@alga-psa/types';
import { actionError, permissionError, type ActionMessageError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

/**
 * The browser's side of a records import, for every record type. The service decides everything: who may import,
 * whose import it is and what may be shown. A refusal the user can act on becomes an action error.
 */

type Failure = ActionMessageError | ActionPermissionError;

async function answer<T>(work: () => Promise<T>): Promise<T | Failure> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof RecordsImportRequestError)) throw error;
    const refusal = error.code === 'permission' ? permissionError : actionError;
    return refusal(error.message, `common:recordsImport.errors.${error.code}`);
  }
}

/** Returns as soon as the import is stored and queued. */
export const startRecordsImport = withAuth(async (
  user,
  { tenant },
  input: { recordType: string; fileId: string; fileName: string; existing: RecordsImportExisting; options?: Record<string, unknown> },
): Promise<{ migrationJobId: string } | Failure> => {
  if (!isActiveInternalMspPrincipal(user)) {
    return permissionError('Permission denied: Cannot import these records', 'common:recordsImport.errors.permission');
  }
  const { knex } = await createTenantKnex();
  return answer(() => createRecordsImport(knex, tenant, user, input));
});

export const getRecordsImportStatusAction = withAuth(async (
  user, { tenant }, migrationJobId: string,
): Promise<RecordsImportStatus | Failure> => {
  const { knex } = await createTenantKnex();
  return answer(() => getRecordsImportStatus(knex, tenant, user, migrationJobId));
});

/** The caller's newest import of this kind, running or ended. Null without one, or without the permission. */
export const getLatestRecordsImportAction = withAuth(async (
  user, { tenant }, recordType: string,
): Promise<RecordsImportStatus | null> => {
  const { knex } = await createTenantKnex();
  return getLatestRecordsImport(knex, tenant, user, recordType);
});

export const getRecordsImportResultsAction = withAuth(async (
  user, { tenant }, migrationJobId: string, input: { page: number; pageSize: number; onlyProblems: boolean },
): Promise<{ rows: RecordsImportRowView[]; total: number } | Failure> => {
  const { knex } = await createTenantKnex();
  return answer(async () => {
    const { rows, total } = await getRecordsImportResults(knex, tenant, user, migrationJobId, input);
    // One for the whole page: a page has up to 500 rows.
    const translator = createMessageTranslator();
    const translate = ({ text, key, params }: RecordsImportMessage) => (key ? translator(key, text, params) : text);
    return {
      total,
      rows: await Promise.all(rows.map(async (row) => ({
        ...row,
        message: await translate(row.message),
        warnings: await Promise.all(row.warnings.map(translate)),
      }))),
    };
  });
});

export const cancelRecordsImportAction = withAuth(async (
  user, { tenant }, migrationJobId: string,
): Promise<RecordsImportStatus | Failure> => {
  const { knex } = await createTenantKnex();
  return answer(() => cancelRecordsImport(knex, tenant, user, migrationJobId));
});

/** The caller has seen the results: the dialog starts with a new file next time. */
export const dismissRecordsImportAction = withAuth(async (
  user, { tenant }, migrationJobId: string,
): Promise<void | Failure> => {
  const { knex } = await createTenantKnex();
  return answer(() => dismissRecordsImport(knex, tenant, user, migrationJobId));
});
