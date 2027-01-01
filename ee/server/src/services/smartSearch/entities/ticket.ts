/**
 * Smart search over the Tickets list.
 *
 * Scope: the chip filters. Candidate text: title, number, client, description
 * (from `tickets.attributes.description`, not in the search index), the
 * ticket's current facts (status, closed flag, priority, board, assignee, team,
 * dates) as named text, and comments from `app_search_index` rows of type
 * `ticket_comment`, already flattened to plain text.
 *
 * Comment text goes to an external scorer, so a row is read only when both the
 * visibility columns cached in the index and the live comment admit this reader
 * (`prepareTicketCommentAdmission`). Reindexing is asynchronous and can be lost,
 * so the cached columns alone do not keep a comment since made private, deleted,
 * unpublished or moved out. The text itself is still the indexed copy: an edit
 * to a comment the reader can still see shows up only after reindex.
 */

import type { Knex } from 'knex';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { tenantDb } from '@alga-psa/db';
import { aclPredicateSql, prepareTicketCommentAdmission, type SearchAclPrincipal, type SqlFragment } from '@alga-psa/search/acl';
import { resolveSearchPrincipal, type SearchPrincipalInput } from '@alga-psa/search/runAppSearch';
import { getAllMatchingTicketIds, getTicketReadTargetsByIds, loadTicketListItemsByIds } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { ticketReadFieldHidden, ticketReadMask, ticketRedactionKey } from '@alga-psa/tickets/lib';
import { ticketListFiltersSchema } from '@alga-psa/tickets/schemas/ticket.schema';
import type { TicketSmartSearchRowMetadata, TicketSmartSearchScope } from '@alga-psa/tickets/lib/smartTicketSearch/types';
import type { ITicketListItem, IUserWithRoles } from '@alga-psa/types';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

import { SMART_SEARCH_BUDGETS, type CandidateBudgets } from '../budgets';
import {
  assembleCandidate,
  nonEmpty,
  normalizeRichText,
  toIso,
  type CandidateChild,
  type SmartSearchCandidate,
} from '../candidate';
import type { SmartSearchEntityDefinition } from '../entityDefinition';
import type { RelevancePrompt } from '../scoreBatch';

export type TicketCommentAuthor = 'technician' | 'client' | 'system';

export interface TicketComment {
  author: TicketCommentAuthor;
  text: string;
}

export interface TicketTextRow {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  description: string | null;
  client_name: string | null;
  status_name: string | null;
  is_closed: boolean | null;
  priority_name: string | null;
  board_name: string | null;
  assigned_to_name: string | null;
  assigned_team_name: string | null;
  entered_at: Date | string | null;
  updated_at: Date | string | null;
  closed_at: Date | string | null;
  due_date: Date | string | null;
}

interface CommentIndexRow {
  parent_id: string;
  body: string | null;
  metadata: Record<string, unknown> | null;
  source_updated_at: Date | string;
}

function toAuthor(metadata: Record<string, unknown> | null): TicketCommentAuthor {
  const kind = metadata?.author_kind;
  return kind === 'client' || kind === 'system' ? kind : 'technician';
}

/**
 * The JSON Jev reads for one ticket. Facts are named text so Jev reads them
 * the way a technician would (a status name, not an id; an ISO date, not an
 * epoch). The chips already filter on these; they are here so a query like
 * "closed last week by Sam" or "urgent on the Projects board" can be judged.
 * `comments` must be newest first. Exported for tests.
 */
export function assembleTicketCandidate(
  row: TicketTextRow,
  comments: TicketComment[],
  budgets: CandidateBudgets = SMART_SEARCH_BUDGETS,
  redactedFields: readonly string[] = []
): SmartSearchCandidate {
  const hidden = (field: string) => ticketReadFieldHidden(redactedFields, field);
  return assembleCandidate(
    {
      id: row.ticket_id,
      head: {
        ticket_number: hidden('ticket_number') ? '' : row.ticket_number ?? '',
        title: hidden('title')
          ? 'Restricted ticket'
          : row.title?.trim() || (hidden('ticket_number') ? row.ticket_id : row.ticket_number || row.ticket_id),
        client: hidden('client_name') ? null : nonEmpty(row.client_name),
        status: hidden('status_name') ? null : nonEmpty(row.status_name),
        is_closed: hidden('status_name') ? null : row.is_closed === true,
        priority: hidden('priority_name') ? null : nonEmpty(row.priority_name),
        board: hidden('board_name') ? null : nonEmpty(row.board_name),
        assigned_to: hidden('assigned_to_name') ? null : nonEmpty(row.assigned_to_name),
        assigned_team: hidden('assigned_team_name') ? null : nonEmpty(row.assigned_team_name),
        entered_at: hidden('entered_at') ? null : toIso(row.entered_at),
        updated_at: hidden('updated_at') ? null : toIso(row.updated_at),
        closed_at: hidden('closed_at') ? null : toIso(row.closed_at),
        due_date: hidden('due_date') ? null : toIso(row.due_date),
      },
      description: hidden('description') ? null : row.description,
      sections: [
        {
          key: 'comments',
          items: (redactedFields.length ? [] : comments)
            .map((comment): CandidateChild => ({ author: comment.author, text: comment.text.trim() }))
            .filter((comment) => comment.text.length > 0),
        },
      ],
    },
    budgets
  );
}

async function loadTicketTextRows(
  trx: Knex.Transaction,
  tenant: string,
  ticketIds: string[],
  redactedFields: readonly string[]
): Promise<TicketTextRow[]> {
  const mask = ticketReadMask(redactedFields);
  if (mask.dropResource || ticketIds.length === 0) return [];
  const text = (expression: string, field: string, alias = field, neutral?: string) => {
    if (ticketReadFieldHidden(redactedFields, field)) {
      return field === 'title' && neutral
        ? trx.raw('?::text as ??', [neutral, alias])
        : trx.raw('NULL::text as ??', [alias]);
    }
    return trx.raw(`${expression} as ??`, [alias]);
  };
  const date = (field: string) => ticketReadFieldHidden(redactedFields, field)
    ? trx.raw('NULL::timestamptz as ??', [field])
    : `t.${field}`;
  const db = tenantDb(trx, tenant);
  const query = db.table('tickets as t');
  db.tenantJoin(query, 'clients as comp', 't.client_id', 'comp.client_id', { type: 'left' });
  db.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
  db.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', {
    type: 'left',
    on: (join) => join.andOnVal('p.item_type', '=', 'ticket'),
  });
  db.tenantJoin(query, 'boards as b', 't.board_id', 'b.board_id', { type: 'left' });
  db.tenantJoin(query, 'users as au', 't.assigned_to', 'au.user_id', { type: 'left' });
  db.tenantJoin(query, 'teams as tm', 't.assigned_team_id', 'tm.team_id', { type: 'left' });
  return query
    .whereIn('t.ticket_id', ticketIds)
    .select(
      't.ticket_id',
      text('t.ticket_number', 'ticket_number'),
      text('t.title', 'title', 'title', 'Restricted ticket'),
      mask.fields.has('attributes') || ticketReadFieldHidden(redactedFields, 'description')
        ? trx.raw('NULL::text as description')
        : trx.raw("t.attributes->>'description' as description"),
      text('comp.client_name', 'client_name'),
      text('s.name', 'status_name'),
      ticketReadFieldHidden(redactedFields, 'is_closed')
        ? trx.raw('NULL::boolean as is_closed')
        : 's.is_closed',
      text('p.priority_name', 'priority_name'),
      text('b.board_name', 'board_name'),
      text("NULLIF(TRIM(CONCAT(au.first_name, ' ', au.last_name)), '')", 'assigned_to_name'),
      text('tm.team_name', 'assigned_team_name'),
      date('entered_at'),
      date('updated_at'),
      date('closed_at'),
      date('due_date')
    );
}

async function loadVisibleCommentRows(
  trx: Knex.Transaction,
  tenant: string,
  principal: SearchAclPrincipal,
  admission: SqlFragment,
  ticketIds: string[]
): Promise<CommentIndexRow[]> {
  const acl = aclPredicateSql(principal);
  // LEVERAGE: friction search-acl-alias — aclPredicateSql's board clause assumes the index is aliased `s`; every reader must match it.
  // Newest first per ticket, capped per ticket so a 400-comment thread does not
  // pull 400 rows the budget will throw away. ROW_NUMBER keeps the query one
  // round trip for the whole chunk; the outer filter is on the ranked set.
  const ranked = tenantDb(trx, tenant)
    .table('app_search_index as s')
    .where('s.object_type', 'ticket_comment')
    .whereIn('s.parent_id', ticketIds)
    .whereRaw(acl.sql, acl.bindings)
    // Inside the ranked set: a hidden row is never selected and never takes a place under the cap.
    .whereRaw(admission.sql, admission.bindings)
    .select(
      's.parent_id',
      's.body',
      's.metadata',
      's.source_updated_at',
      trx.raw('ROW_NUMBER() OVER (PARTITION BY s.parent_id ORDER BY s.source_updated_at DESC) AS rn')
    )
    .as('ranked');

  return trx
    .from(ranked)
    .where('rn', '<=', SMART_SEARCH_BUDGETS.childRowsPerCandidateFetchLimit)
    .orderBy([{ column: 'parent_id' }, { column: 'source_updated_at', order: 'desc' }])
    .select('parent_id', 'body', 'metadata', 'source_updated_at');
}

export async function loadTicketCandidates(
  trx: Knex.Transaction,
  tenant: string,
  user: SearchPrincipalInput,
  ticketIds: string[],
  redactions: ReadonlyMap<string, readonly string[]>
): Promise<SmartSearchCandidate[]> {
  if (ticketIds.length === 0) {
    return [];
  }
  const groups = new Map<string, { redactedFields: readonly string[]; ids: string[] }>();
  for (const id of ticketIds) {
    const fields = redactions.get(id);
    if (!Array.isArray(fields)) continue; // Enumeration metadata is required; absent means no candidate.
    const key = ticketRedactionKey(fields);
    const group = groups.get(key) ?? { redactedFields: fields, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }
  const ticketRows: TicketTextRow[] = [];
  const commentsByTicket = new Map<string, TicketComment[]>();
  const principal = await resolveSearchPrincipal(trx, tenant, user);
  if (principal?.scopeFault || principal?.clientAccess?.mode === 'denied') {
    return [];
  }
  const identity = principal?.policySubjects?.[0]?.user ?? ('user' in user ? user.user : user);
  const requestCache = new RequestLocalAuthorizationCache();
  for (const group of groups.values()) {
    const mask = ticketReadMask(group.redactedFields);
    if (mask.dropResource) continue;
    ticketRows.push(...await loadTicketTextRows(trx, tenant, group.ids, group.redactedFields));
    // Comments have no independent field projection. Do not query their bodies for any redacted ticket.
    if (group.redactedFields.length > 0) continue;
    const admission = await prepareTicketCommentAdmission(trx, principal, identity, group.ids, requestCache);
    const commentRows = await loadVisibleCommentRows(trx, tenant, principal, admission, group.ids);
    for (const row of commentRows) {
      const text = normalizeRichText(row.body);
      if (!text) continue;
      const list = commentsByTicket.get(row.parent_id) ?? [];
      list.push({ author: toAuthor(row.metadata), text });
      commentsByTicket.set(row.parent_id, list);
    }
  }

  const rowsById = new Map(ticketRows.map((row) => [row.ticket_id, row] as const));
  const candidates: SmartSearchCandidate[] = [];
  for (const ticketId of ticketIds) {
    const row = rowsById.get(ticketId);
    if (!row) {
      // Filtered out or deleted between enumeration and load; the runner
      // reports it as unscored rather than guessing.
      continue;
    }
    candidates.push(assembleTicketCandidate(row, commentsByTicket.get(ticketId) ?? [], SMART_SEARCH_BUDGETS, redactions.get(ticketId) ?? []));
  }
  return candidates;
}

export const TICKET_RELEVANCE: RelevancePrompt = {
  question: (ref, index) =>
    `Is the support ticket with ref \`${ref}\` (at \`candidates[${index}]\`) about the ` +
    'problem, request, person, device, or subject described by `query`, judging from its ' +
    'title, description, and comments? Judge only that candidate. A ticket whose title, ' +
    'description, and comments say nothing about what `query` describes is not about it. ' +
    'The candidate also carries its current status, is_closed flag, priority, board, ' +
    'assigned_to, assigned_team, and entered_at, updated_at, closed_at, and due_date as ' +
    'ISO 8601 date-times; use those only when `query` refers to such things.',
  criteria: {
    true:
      'The ticket concerns what the query describes, even when it uses different words, ' +
      'names a specific product or vendor where the query names a category, or describes ' +
      'a symptom of the same underlying problem. When the query mentions a status, whether ' +
      'the ticket is closed, a priority, a board, an assignee or team, or a time such as a ' +
      'due date or when it was opened, updated, or closed, the ticket matches on those too.',
    false:
      'The ticket is about a different problem, request, or subject, or its title, description, ' +
      'and comments say nothing about what the query describes, or the query names a status, ' +
      'closed state, priority, board, assignee, team, or time that the ticket does not match. ' +
      'An empty description with no comments is not evidence of relevance. Sharing a client, a ' +
      'technician, a device type, or a few incidental words the query does not ask about does ' +
      'not make it relevant.',
  },
};

export const ticketSmartSearch: SmartSearchEntityDefinition<TicketSmartSearchScope, ITicketListItem, TicketSmartSearchRowMetadata> = {
  entity: 'ticket',
  permissionResource: 'ticket',
  noun: 'tickets',
  scopeSchema: ticketListFiltersSchema,
  normalizeScope: (scope) => ({ ...scope, searchQuery: '' }),
  enumerate: async (scope) => {
    const ids = await getAllMatchingTicketIds(scope);
    if (!Array.isArray(ids)) return ids;
    return getTicketReadTargetsByIds(ids);
  },
  loadCandidates: loadTicketCandidates,
  hydrateRows: async (scope, ids, redactions) => {
    const result = await loadTicketListItemsByIds(scope, ids, Object.fromEntries(redactions));
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      return result;
    }
    return { rows: result.tickets, metadata: result.metadata };
  },
  rowId: (ticket) => ticket.ticket_id as string,
  relevance: TICKET_RELEVANCE,
};
