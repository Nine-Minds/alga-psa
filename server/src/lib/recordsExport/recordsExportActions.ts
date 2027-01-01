'use server';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import {
  RecordsExportRequestError,
  cancelRecordsExport,
  createRecordsExport,
  dismissRecordsExport,
  getLatestRecordsExport,
  getRecordsExportStatus,
} from '@alga-psa/jobs/lib/migrations/recordsExport/service';
import { coManagedBrowserActor } from '@/lib/co-managed/browserActor';
import { recordsExportDefinition } from '@alga-psa/jobs/lib/migrations/recordsExport/registry';
import type { RecordsExportStatus } from '@alga-psa/types';
import { actionError, permissionError, type ActionMessageError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

/**
 * The browser's side of a records export, for every list. The service decides everything: who may export, whose
 * export it is and what may be shown. A refusal the user can act on becomes an action error.
 */

type Failure = ActionMessageError | ActionPermissionError;

async function answer<T>(work: () => Promise<T>): Promise<T | Failure> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof RecordsExportRequestError)) throw error;
    if (error.subjectName) return actionError(error.message, 'common:recordsExport.errors.already_running_elsewhere', { name: error.subjectName });
    const refusal = error.code === 'permission' ? permissionError : actionError;
    return refusal(error.message, `common:recordsExport.errors.${error.code}`);
  }
}

/** Returns as soon as the export is stored and queued. */
export const startRecordsExport = withAuth(async (
  user, { tenant }, input: { source: string; params: Record<string, unknown> },
): Promise<{ exportJobId: string } | Failure> => {
  const { knex } = await createTenantKnex();
  const sessionId = recordsExportDefinition(input.source)?.needsSession ? (await coManagedBrowserActor(user, tenant)).sessionId : undefined;
  return answer(() => createRecordsExport(knex, tenant, user, {
    source: input.source, params: input.params, origin: 'list', ...(sessionId ? { sessionId } : {}),
  }));
});

export const getRecordsExportStatusAction = withAuth(async (
  user, { tenant }, exportJobId: string,
): Promise<RecordsExportStatus | Failure> => {
  const { knex } = await createTenantKnex();
  return answer(() => getRecordsExportStatus(knex, tenant, { user }, exportJobId));
});

/** The caller's newest export of this list, running or ended. Null without one, or without the permission. */
export const getLatestRecordsExportAction = withAuth(async (
  user, { tenant }, source: string, subjectId?: string,
): Promise<RecordsExportStatus | null> => {
  const { knex } = await createTenantKnex();
  return getLatestRecordsExport(knex, tenant, user, source, subjectId);
});

export const cancelRecordsExportAction = withAuth(async (
  user, { tenant }, exportJobId: string,
): Promise<RecordsExportStatus | Failure> => {
  const { knex } = await createTenantKnex();
  return answer(() => cancelRecordsExport(knex, tenant, { user }, exportJobId));
});

/** The caller has seen the result: the list stops showing it. */
export const dismissRecordsExportAction = withAuth(async (
  user, { tenant }, exportJobId: string,
): Promise<void | Failure> => {
  const { knex } = await createTenantKnex();
  return answer(() => dismissRecordsExport(knex, tenant, user, exportJobId));
});
