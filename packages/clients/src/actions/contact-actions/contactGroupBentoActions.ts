'use server'

/**
 * Aggregate reads for the contact-group detail page.
 *
 * The ticket summary mirrors the contact bento's fetchTicketSummary exactly —
 * same ticket read scope, same status-backed open count, same urgency rule —
 * except the filter is "linked to this group, or raised by any member of it"
 * instead of one contact. Members come from one statement (contact-scoped, so
 * a caller with a contact-narrowing bundle only ever sees tickets of contacts
 * they may read), and the ticket queries are a handful of IN clauses, never a
 * per member round trip. Related work reuses the contact bento's query over
 * the same member list.
 */

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { hasPermissionAsync } from '../../lib/authHelpers';
import {
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type {
  ContactRelatedWorkSummary,
  ContactTicketSummaryRow,
  ContactTicketsSummary,
} from './contactBentoActions';
import { queryContactRelatedWork } from './contactRelatedWorkQuery';

/**
 * Same shape as the contact bento summary; each row additionally names the
 * requesting member so the group tile can show *who* raised the ticket.
 */
export interface ContactGroupTicketSummaryRow extends ContactTicketSummaryRow {
  requester_name: string | null;
}

export interface ContactGroupTicketsSummary extends Omit<ContactTicketsSummary, 'rows'> {
  rows: ContactGroupTicketSummaryRow[];
}

type GroupReadUser = {
  user_id: string;
  tenant?: string;
  user_type?: string | null;
  clientId?: string | null;
  contact_id?: string | null;
};

function scopedTable(trx: Knex | Knex.Transaction, tenant: string, table: string) {
  return tenantDb(trx, tenant).table(table);
}

// Same rule as the contact bento: tenants name urgencies freely; ITIL urgency (1=High … 5=Low) is the stable signal.
const URGENT_TICKET_CONDITION =
  "(LOWER(COALESCE(u.urgency_name, '')) IN ('critical', 'high', 'urgent') OR COALESCE(t.itil_urgency, 5) <= 2)";

function asCount(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number.parseInt(value, 10) || 0;
  return 0;
}

async function assertCanReadGroups(user: GroupReadUser, groupId: string): Promise<void> {
  if (user.user_type !== 'internal' || !(await hasPermissionAsync(user, 'contact', 'read'))) {
    throw new Error('Permission denied: Cannot read contact groups');
  }
  if (!groupId) throw new Error('VALIDATION_ERROR: Group ID is required');
}

/**
 * Ids of the group's members the caller may read. Group existence is bounded
 * by the caller's client read scope, exactly like getContactGroupById; members
 * are bounded by the contact read scope, like listContactGroupMembers.
 */
async function readableGroupMemberIds(
  db: Knex,
  trx: Knex.Transaction,
  tenant: string,
  user: GroupReadUser,
  groupId: string,
): Promise<string[]> {
  const dbx = tenantDb(trx, tenant);
  const scope = await createClientScopeContext(db, tenant, user as any);
  const groupQuery = dbx.table('contact_groups as g').where('g.group_id', groupId).select('g.group_id');
  dbx.tenantJoin(groupQuery, 'clients as c', 'c.client_id', 'g.client_id');
  (await scope.narrowing('client', 'c')).apply(groupQuery);
  if (!await groupQuery.first()) {
    throw new Error('Contact group not found');
  }

  const memberQuery = dbx.table('contact_group_members as m')
    .where('m.group_id', groupId)
    .select('m.contact_name_id');
  dbx.tenantJoin(memberQuery, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
  const memberRows = await (await scope.narrowing('contact', 'c')).apply(memberQuery);
  return memberRows.map((row: any) => String(row.contact_name_id));
}

/**
 * Tickets linked to the group or raised by its (readable) members, with the
 * counts the detail hero shows.
 */
export const getContactGroupTicketsSummary = withAuth(async (
  user: GroupReadUser,
  { tenant },
  groupId: string,
): Promise<ContactGroupTicketsSummary | ActionMessageError | ActionPermissionError> => {
  try {
    await assertCanReadGroups(user, groupId);
    if (!(await hasPermissionAsync(user, 'ticket', 'read'))) {
      throw new Error('Permission denied: Cannot read tickets');
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    throw error;
  }

  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const dbx = tenantDb(trx, tenant);
    const memberIds = await readableGroupMemberIds(db, trx, tenant, user, groupId);
    const forGroup = <Q extends Knex.QueryBuilder>(query: Q): Q => query.where((builder: Knex.QueryBuilder) => {
      builder.where('t.contact_group_id', groupId);
      if (memberIds.length > 0) builder.orWhereIn('t.contact_name_id', memberIds);
    }) as Q;

    const readable = await createTicketReadScope(trx, tenant, user as IUserWithRoles);

    const rowsQuery = scopedTable(trx, tenant, 'tickets as t')
      .leftJoin('statuses as s', function joinStatus() {
        this.on('s.status_id', '=', 't.status_id').andOn('s.tenant', '=', 't.tenant');
      })
      .leftJoin('priorities as p', function joinPriority() {
        this.on('p.priority_id', '=', 't.priority_id').andOn('p.tenant', '=', 't.tenant');
      })
      .leftJoin('urgencies as u', function joinUrgency() {
        this.on('u.urgency_id', '=', 't.urgency_id').andOn('u.tenant', '=', 't.tenant');
      })
      .select(
        't.ticket_id',
        't.ticket_number',
        't.title',
        't.entered_at',
        't.is_closed',
        't.itil_urgency',
        't.contact_name_id',
        'u.urgency_name as urgency',
        's.name as status_name',
        'p.priority_name',
        dbx.table('contacts as rc').select('rc.full_name').where('rc.contact_name_id', trx.ref('t.contact_name_id')).limit(1).as('requester_name'),
      )
      .orderByRaw('COALESCE(t.is_closed, false) ASC')
      .orderByRaw(`CASE WHEN ${URGENT_TICKET_CONDITION} THEN 0 ELSE 1 END`)
      .orderBy('t.entered_at', 'desc')
      .limit(5);
    const rows = await readable.apply(forGroup(rowsQuery), 't');

    const [openResult, urgentResult, totalResult] = await Promise.all([
      // Status-backed open count — same reasoning as the contact bento (tickets.is_closed is stale on prod rows).
      readable.apply(forGroup(scopedTable(trx, tenant, 'tickets as t')
        .leftJoin('statuses as s', function joinOpenStatuses() {
          this.on('t.status_id', '=', 's.status_id').andOn('t.tenant', '=', 's.tenant');
        })
        .whereRaw('s.is_closed IS NOT TRUE')
        .count<{ count: string | number }[]>('t.ticket_id as count')), 't'),
      readable.apply(forGroup(scopedTable(trx, tenant, 'tickets as t')
        .leftJoin('urgencies as u', function joinUrgency() {
          this.on('u.urgency_id', '=', 't.urgency_id').andOn('u.tenant', '=', 't.tenant');
        })
        .leftJoin('statuses as s', function joinUrgentStatuses() {
          this.on('t.status_id', '=', 's.status_id').andOn('t.tenant', '=', 's.tenant');
        })
        .whereRaw('s.is_closed IS NOT TRUE')
        .whereRaw(URGENT_TICKET_CONDITION)
        .count<{ count: string | number }[]>('t.ticket_id as count')), 't'),
      readable.apply(forGroup(scopedTable(trx, tenant, 'tickets as t')
        .count<{ count: string | number }[]>('t.ticket_id as count')), 't'),
    ]);

    return {
      rows: rows.map((row: any) => ({
        ticket_id: row.ticket_id,
        ticket_number: row.ticket_number ?? null,
        title: row.title ?? null,
        entered_at: row.entered_at ? new Date(row.entered_at).toISOString() : null,
        status_name: row.status_name ?? null,
        is_closed: Boolean(row.is_closed),
        priority_name: row.priority_name ?? null,
        urgency: row.urgency ?? null,
        itil_urgency: row.itil_urgency ?? null,
        requester_name: row.requester_name ?? null,
      })),
      openCount: asCount(openResult[0]?.count),
      urgentCount: asCount(urgentResult[0]?.count),
      totalCount: asCount(totalResult[0]?.count),
    };
  });
});

/** Projects and quotes of the group's (readable) members. */
export const getContactGroupRelatedWork = withAuth(async (
  user: GroupReadUser,
  { tenant },
  groupId: string,
): Promise<ContactRelatedWorkSummary | ActionPermissionError> => {
  try {
    await assertCanReadGroups(user, groupId);
  } catch (error) {
    if (error instanceof Error && error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    throw error;
  }

  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const memberIds = await readableGroupMemberIds(db, trx, tenant, user, groupId);
    return queryContactRelatedWork(trx, tenant, user as IUserWithRoles, memberIds);
  });
});
