import type { Knex } from 'knex';
import type { ITicketListFilters, ITicketListItem, IUserWithRoles } from '@alga-psa/types';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { tenantDb } from '@alga-psa/db';
import {
  RecordsExportRefusedError,
  parseRecordsExportIds,
  recordsExportBatches,
  type RecordsExportContext,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { displayAudienceForUser } from '@alga-psa/tags/lib/tagDisplayRules';
import { ticketListFiltersSchema } from '../../schemas/ticket.schema';
import {
  applyTicketListSort,
  applyTicketReadAuthorizationSql,
  buildTicketListBaseQuery,
  bundleChildReadScope,
  cleanFilterValues,
  decideTicketReadTargets,
  openReadableTicketList,
  readableTicketListItemsForTargets,
} from '../ticketListRead';
import { loadTicketRowsByReadTargets } from '../ticketListReadProjection';
import { TICKET_STATUS_FILTER_ALL } from '../ticketStatusFilter';
import { resolveTicketListViews, ticketListViewPredicates } from '../ticketListViews';

const COLUMNS = {
  ticket_number: 'Ticket Number',
  title: 'Title',
  status: 'Status',
  is_closed: 'Is Closed',
  priority: 'Priority',
  board: 'Board',
  category: 'Category',
  subcategory: 'Subcategory',
  client: 'Client',
  contact: 'Contact',
  contact_group: 'Contact Group',
  assigned_to: 'Assigned To',
  assigned_team: 'Assigned Team',
  entered_by: 'Entered By',
  updated_by: 'Updated By',
  closed_by: 'Closed By',
  entered_at: 'Entered At',
  updated_at: 'Updated At',
  latest_activity_at: 'Last Activity',
  closed_at: 'Closed At',
  due_date: 'Due Date',
  response_state: 'Response State',
  ticket_origin: 'Ticket Origin',
  tags: 'Tags',
} as const;

const RESPONSE_STATES: Record<string, string> = {
  awaiting_client: 'Awaiting Client',
  awaiting_internal: 'Awaiting Internal',
};

const ORIGINS: Record<string, string> = {
  email: 'Email',
  client_portal: 'Client Portal',
  manual: 'Manual',
  recurring: 'Recurring',
};

/** The list without a filter: what selected tickets are looked up in. */
const NO_FILTERS: ITicketListFilters = { boardFilterState: 'all', bundleView: 'individual', statusId: TICKET_STATUS_FILTER_ALL };

interface TicketListExportParams {
  /** Without ids: every ticket the filters match. */
  ticketIds?: string[];
  filters: ITicketListFilters;
  fields: string[];
}

function parseParams(raw: unknown): Record<string, unknown> {
  const input = (raw ?? {}) as Record<string, unknown>;
  const asked = input.fields;
  const fields = Object.keys(COLUMNS).filter((key) => asked === undefined || (Array.isArray(asked) && asked.includes(key)));
  if (fields.length === 0) throw new RecordsExportRefusedError('INVALID', 'Select at least one field to export.');
  const selected = input.mode === 'selected';
  if (!selected && input.mode !== 'matching') throw new RecordsExportRefusedError('INVALID', 'Unknown export mode.');
  const filters = ticketListFiltersSchema.safeParse(
    selected ? { ...NO_FILTERS, sortBy: input.sortBy, sortDirection: input.sortDirection } : input.filters,
  );
  if (!filters.success) throw new RecordsExportRefusedError('INVALID', 'The ticket filters are not valid.');
  return {
    ...(selected ? { ticketIds: parseRecordsExportIds(input.ticketIds) } : {}),
    filters: cleanFilterValues(filters.data as ITicketListFilters),
    fields,
  };
}

/** The clauses of the view on screen travel with the export instead of its name, so the worker need not know the view. */
async function prepare(knex: Knex, tenant: string, user: IUserWithRoles, params: Record<string, unknown>) {
  const { listView, ...filters } = params.filters as ITicketListFilters;
  if (!listView) return params;
  const subject = await resolveAuthorizationSubject(knex, { tenant, user });
  const view = ticketListViewPredicates(await resolveTicketListViews({ tenant, subject }), listView);
  return { ...params, filters: { ...filters, where: { join: 'and', clauses: [...view, ...(filters.where?.clauses ?? [])] } } };
}

/** The ids the export is made of, in the order of the list. Which of them may be read is decided batch by batch. */
async function orderedTicketIds(
  { trx, tenant }: RecordsExportContext,
  { ticketIds, filters }: TicketListExportParams,
  list: Awaited<ReturnType<typeof openReadableTicketList>>,
): Promise<string[]> {
  // Where the policy cannot be expressed in SQL a partly narrowed query must not run: the per-ticket decision is enough.
  const narrowed = list.scopedQuery.clone();
  const query = applyTicketReadAuthorizationSql(narrowed, trx, tenant, list.authorizationContext).supported
    ? narrowed.builder
    : list.builder;
  if (ticketIds) query.whereRaw('t.ticket_id = ANY(?::uuid[])', [ticketIds]);
  const rows: Array<{ ticket_id: string }> = await applyTicketListSort(query, tenant, filters).select('t.ticket_id');
  return rows.map((row) => row.ticket_id);
}

const isRestricted = (ticket: ITicketListItem) =>
  (ticket as { __ticket_read_has_redactions?: boolean }).__ticket_read_has_redactions === true;

interface Labels {
  users: Map<string, string>;
  categories: Map<string, string>;
  tags: Map<string, string[]>;
}

/** Names the list query does not carry, for one batch. */
async function loadLabels(trx: Knex.Transaction, tenant: string, tickets: ITicketListItem[]): Promise<Labels> {
  const db = tenantDb(trx, tenant);
  const ids = (key: (ticket: ITicketListItem) => Array<string | null | undefined>) =>
    [...new Set(tickets.flatMap(key).filter((id): id is string => Boolean(id)))];
  const userIds = ids((ticket) => [ticket.updated_by, ticket.closed_by]);
  const categoryIds = ids((ticket) => [ticket.subcategory_id]);
  // As on the list, a ticket with restricted fields shows no tags.
  const taggedIds = ids((ticket) => [isRestricted(ticket) ? null : ticket.ticket_id]);
  const users = userIds.length
    ? await db.table('users').whereIn('user_id', userIds).select('user_id', trx.raw("CONCAT(first_name, ' ', last_name) as name")) as Array<{ user_id: string; name: string }>
    : [];
  const categories = categoryIds.length
    ? await db.table('categories').whereIn('category_id', categoryIds).select('category_id', 'category_name') as Array<{ category_id: string; category_name: string | null }>
    : [];
  const mappings: Array<{ tagged_id: string; tag_text: string }> = taggedIds.length
    ? await db.tenantJoin(db.table('tag_mappings as tm'), 'tag_definitions as td', 'tm.tag_id', 'td.tag_id')
      .where('tm.tagged_type', 'ticket').whereIn('tm.tagged_id', taggedIds)
      .orderBy('td.tag_text').select('tm.tagged_id', 'td.tag_text')
    : [];
  const tags = new Map<string, string[]>();
  for (const { tagged_id, tag_text } of mappings) tags.set(tagged_id, [...(tags.get(tagged_id) ?? []), tag_text]);
  return {
    users: new Map(users.map((user) => [user.user_id, user.name])),
    categories: new Map(categories.map((category) => [category.category_id, category.category_name ?? ''])),
    tags,
  };
}

function isoDate(value: string | Date | null | undefined): string {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : '';
}

function toRow(ticket: ITicketListItem, { users, categories, tags }: Labels): Record<keyof typeof COLUMNS, string> {
  const state = ticket.response_state ?? '';
  const origin = ticket.ticket_origin ?? '';
  return {
    ticket_number: ticket.ticket_number ?? '',
    title: ticket.title ?? '',
    status: ticket.status_name ?? '',
    is_closed: ticket.is_closed ? 'Yes' : isRestricted(ticket) && ticket.is_closed === null ? '' : 'No',
    priority: ticket.priority_name ?? '',
    board: ticket.board_name ?? '',
    category: ticket.category_name ?? '',
    subcategory: categories.get(ticket.subcategory_id ?? '') ?? '',
    client: ticket.client_name ?? '',
    contact: ticket.contact_name_id ? ticket.contact_name ?? '' : '',
    contact_group: ticket.contact_group_name ?? '',
    assigned_to: ticket.assigned_to_name ?? '',
    assigned_team: ticket.assigned_team_name ?? '',
    entered_by: ticket.entered_by_name ?? '',
    updated_by: users.get(ticket.updated_by ?? '') ?? '',
    closed_by: users.get(ticket.closed_by ?? '') ?? '',
    entered_at: isoDate(ticket.entered_at),
    updated_at: isoDate(ticket.updated_at),
    latest_activity_at: isoDate(ticket.latest_activity_at),
    closed_at: isoDate(ticket.closed_at),
    due_date: isoDate(ticket.due_date),
    response_state: RESPONSE_STATES[state] ?? state,
    ticket_origin: ORIGINS[origin] ?? origin,
    tags: (tags.get(ticket.ticket_id ?? '') ?? []).join(', '),
  };
}

export const ticketListExport: RecordsExportDefinition = {
  source: 'tickets',
  origin: 'list',
  resource: 'ticket',
  formats: ['csv'],
  parseParams,
  prepare,
  fileName: () => `tickets-export-${new Date().toISOString().slice(0, 10)}`,
  async open(context) {
    const { trx, tenant, user } = context;
    const params = context.params as unknown as TicketListExportParams;
    const list = await openReadableTicketList(trx, tenant, user, params.filters);
    const { authorizationContext } = list;
    const ids = await orderedTicketIds(context, params, list);
    // Rows are looked up by id, so the filters and the search do not have to run again for every batch.
    const { builder } = await buildTicketListBaseQuery(trx, tenant, user, NO_FILTERS);
    const childScope = bundleChildReadScope(authorizationContext);
    return {
      columns: params.fields.map((key) => ({ key, header: COLUMNS[key as keyof typeof COLUMNS] })),
      rows: recordsExportBatches(ids, async (batch) => {
        const targets = await decideTicketReadTargets(trx, tenant, authorizationContext, batch);
        const rows = await loadTicketRowsByReadTargets(trx, tenant, builder, displayAudienceForUser(user), targets, batch, childScope);
        const tickets = readableTicketListItemsForTargets(rows, targets);
        const labels = await loadLabels(trx, tenant, tickets);
        return tickets.map((ticket) => toRow(ticket, labels));
      }),
    };
  },
};
