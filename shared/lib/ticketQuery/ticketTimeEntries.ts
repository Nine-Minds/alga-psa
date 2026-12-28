import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { polymorphicClientsHook, polymorphicUnownedHook, type RelationshipSqlAdapter } from '@alga-psa/authorization/kernel';
import type { IUserWithRoles } from '@alga-psa/types';
import { resolveRosterScope } from './ticketReportRoster';
import type { TimeEntryReportWindow } from './ticketWhereUrl';

export function timeEntryReportClientAdapter(alias: string, userId: string | null): RelationshipSqlAdapter {
  const ownedByClients = polymorphicClientsHook('time_entries', alias);
  const ownedByNoClient = polymorphicUnownedHook('time_entries', alias);
  return {
    applyAssignedUsers: builder => void builder.whereRaw('1 = 0'),
    applyClients(builder, clientIds) {
      builder.where(function inScopeOrOwnClientless() {
        ownedByClients(this, clientIds);
        this.orWhere(function ownClientless() {
          ownedByNoClient(this);
          if (userId) this.where(`${alias}.user_id`, userId);
          else this.whereRaw('1 = 0');
        });
      });
    },
  };
}

/** One entry selection for Time Utilization aggregates and the ticket drill-down. */
export async function openTimeEntryReportPopulation(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
) {
  const [roster, clientRead] = await Promise.all([
    resolveRosterScope(user, knex),
    resolveClientReadScope(knex, {
      tenant, user, resourceType: 'client',
      createAdapter: subject => timeEntryReportClientAdapter('te', subject.userId),
    }),
  ]);
  const db = tenantDb(knex, tenant);
  const entries = db.table('time_entries as te');
  if (clientRead.narrowed) entries.andWhere(builder => clientRead.apply(builder));
  if (roster.userIds) entries.whereIn('te.user_id', roster.userIds);
  return { db, entries, roster };
}

export function filterTimeEntryReportWindow(entries: Knex.QueryBuilder, window: TimeEntryReportWindow) {
  if (window[0] === 'work_date') {
    return entries.whereBetween('te.work_date', [window[1], window[2]]);
  }
  return entries.whereRaw("te.start_time >= ?::timestamptz - (?::int * INTERVAL '1 day')", [window[1], window[2]]);
}
