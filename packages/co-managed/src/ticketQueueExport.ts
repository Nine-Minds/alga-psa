import { serves } from '@alga-psa/core/capability';
import { tenantDb } from '@alga-psa/db';
import {
  RECORDS_EXPORT_BATCH_ROWS,
  RecordsExportRefusedError,
  type RecordsExportContext,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { isCoManagedSharedWorkError, type CoManagedSessionActor } from './sharedWorkIdentity';
import { exportCoManagedTicketQueue, snapshotCoManagedTicketQueueRequest, type CoManagedTicketQueueItem, type CoManagedTicketQueueRequest } from './ticketQueue';

/** Stable names for machines: the workspace and the relationship tell equal ticket numbers apart. */
const COLUMNS = [
  'workspace_tenant', 'relationship_id', 'ticket_id', 'workspace_name', 'ticket_number', 'title', 'status_name', 'priority_name',
  'is_closed', 'responsibility', 'entered_at', 'updated_at',
] as const;

/** All rows are in memory at once (about 4 MB for 1,000, measured), unlike in the exports that page through their list. */
const MAX_ROWS = 100_000;

const toRow = (item: CoManagedTicketQueueItem) => ({
  ...item.fields,
  workspace_tenant: item.tenant, relationship_id: item.relationshipId, ticket_id: item.ticketId, workspace_name: item.workspaceName,
});

async function sessionIsLive({ knex }: Pick<RecordsExportContext, 'knex'>, actor: CoManagedSessionActor): Promise<boolean> {
  return Boolean(await tenantDb(knex, actor.tenant).table('sessions').where({ session_id: actor.sessionId, user_id: actor.userId })
    .whereNull('revoked_at').where('expires_at', '>', knex.fn.now()).first('session_id'));
}

const sessionEnded = () => new RecordsExportRefusedError('SESSION_ENDED', 'The session that started this export has ended.');

async function assertServed(tenant: string): Promise<void> {
  if (!(await serves('co-managed', tenant)).served) throw new RecordsExportRefusedError('PERMISSION_DENIED', 'This feature is not available.');
}

/**
 * The customer tickets a technician sees, across workspaces. Access to them follows the technician's session, so the
 * export runs under the one that started it. The queue read locks the facts it decides from, which the read-only
 * snapshot of the engine cannot do; it therefore reads in a transaction of its own, and one statement gives all rows.
 */
export const coManagedTicketQueueExport: RecordsExportDefinition = {
  source: 'co_managed_tickets',
  origin: 'list',
  resource: 'ticket',
  formats: ['csv'],
  needsSession: true,
  maxRows: MAX_ROWS,
  parseParams(raw) {
    try {
      const { page: _page, pageSize: _pageSize, ...filters } = snapshotCoManagedTicketQueueRequest(raw as CoManagedTicketQueueRequest);
      return filters;
    } catch {
      throw new RecordsExportRefusedError('INVALID', 'The ticket filters are not valid.');
    }
  },
  fileName: ({ view }) => `co-managed-${view}-tickets`,
  async prepare(_knex, tenant, _user, params) {
    await assertServed(tenant);
    return params;
  },
  async open(context) {
    const { knex, tenant, user, params, sessionId } = context;
    await assertServed(tenant);
    if (!sessionId) throw sessionEnded();
    const actor: CoManagedSessionActor = { kind: 'session', tenant, userId: user.user_id, sessionId };
    let items: CoManagedTicketQueueItem[];
    try {
      items = await exportCoManagedTicketQueue(knex, actor, params as unknown as CoManagedTicketQueueRequest, MAX_ROWS + 1);
    } catch (error) {
      if (!isCoManagedSharedWorkError(error)) throw error;
      if (!await sessionIsLive(context, actor)) throw sessionEnded();
      throw new RecordsExportRefusedError('PERMISSION_DENIED', error.message);
    }
    return {
      columns: COLUMNS.map((key) => ({ key, header: key })),
      // Spreadsheets read the file as UTF-8 by this mark.
      envelope: { head: '\uFEFF', tail: '' },
      rows: (async function* () {
        for (let start = 0; start < items.length; start += RECORDS_EXPORT_BATCH_ROWS) {
          if (!await sessionIsLive(context, actor)) throw sessionEnded();
          yield items.slice(start, start + RECORDS_EXPORT_BATCH_ROWS).map(toRow);
        }
      })(),
    };
  },
};
