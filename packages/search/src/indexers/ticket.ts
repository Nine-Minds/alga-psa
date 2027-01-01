import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery, tenantJoinIndexerTable } from '../tenantScopedIndexerQuery';
import type { EntityIndexer, SearchDoc } from '@alga-psa/types';
import { recordPath } from '@alga-psa/types';

interface TicketSearchRow {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  client_id: string | null;
  client_name: string | null;
  /**
   * The ticket's number in the system it came from, when one is recorded as an
   * origin external link (an AMP import, a mirrored issue). Indexed so a tech
   * or client quoting the old number still finds the ticket.
   */
  origin_external_id?: string | null;
  entered_at?: Date | string | null;
  updated_at?: Date | string | null;
}

function compactJoin(values: Array<string | null | undefined>): string | undefined {
  const joined = values.map((value) => value?.trim()).filter(Boolean).join(' | ');
  return joined || undefined;
}

function toSourceUpdatedAt(row: TicketSearchRow): Date {
  const value = row.updated_at ?? row.entered_at;
  return value ? new Date(value) : new Date();
}

function toSearchDoc(tenant: string, row: TicketSearchRow): SearchDoc {
  const identifier = row.ticket_number ?? undefined;
  const originIdentifier = row.origin_external_id?.trim() || undefined;

  return {
    tenant,
    objectType: 'ticket',
    objectId: row.ticket_id,
    title: row.title ?? identifier ?? row.ticket_id,
    subtitle: compactJoin([row.client_name, identifier, originIdentifier]),
    // LEVERAGE: pattern record-links — URL comes from the shared recordPath resolver (@alga-psa/types), not an inline template.
    url: recordPath('ticket', row.ticket_id),
    metadata: identifier || originIdentifier
      ? { ...(identifier ? { identifier } : {}), ...(originIdentifier ? { originIdentifier } : {}) }
      : undefined,
    acl: {
      requiredPermission: 'ticket:read',
      clientScopeId: row.client_id ?? undefined,
    },
    sourceUpdatedAt: toSourceUpdatedAt(row),
  };
}

function baseTicketQuery(knex: Knex, tenant: string) {
  const query = createTenantScopedIndexerQuery<TicketSearchRow>(knex, 'tickets as t', 't', tenant);
  tenantJoinIndexerTable(knex, tenant, query, 'clients as c', 'c.client_id', 't.client_id', { type: 'left' });
  // Shared ticket search documents may be returned to clients. Only public
  // origin identifiers can be included in any searchable/displayed field.
  // At most one row per ticket
  // (external_entity_links_origin_unique).
  tenantJoinIndexerTable(knex, tenant, query, 'external_entity_links as oel', 'oel.entity_id', 't.ticket_id', {
    type: 'left',
    on: (join) => {
      join.andOnVal('oel.entity_type', 'ticket').andOnVal('oel.relationship', 'origin').andOnVal('oel.portal_visible', true);
    },
  });

  return query
    .select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.entered_at',
      't.updated_at',
      't.client_id',
      'c.client_name',
      'oel.external_id as origin_external_id',
    );
}

export const ticketIndexer: EntityIndexer = {
  objectType: 'ticket',
  sourceEvents: ['TICKET_CREATED', 'TICKET_UPDATED', 'TICKET_CLOSED', 'TICKET_ASSIGNED', 'TICKET_DELETED',
    'TICKET_EXTERNAL_LINK_ADDED', 'TICKET_EXTERNAL_LINK_UPDATED', 'TICKET_EXTERNAL_LINK_REMOVED'],

  async loadOne(knex: Knex, tenant: string, id: string): Promise<SearchDoc | null> {
    const row = await baseTicketQuery(knex, tenant)
      .andWhere('t.ticket_id', id)
      .first();

    return row ? toSearchDoc(tenant, row) : null;
  },

  async loadBatch(
    knex: Knex,
    tenant: string,
    cursor: string | null | undefined,
    limit: number,
  ): Promise<SearchDoc[]> {
    const query = baseTicketQuery(knex, tenant)
      .orderBy('t.ticket_id', 'asc')
      .limit(limit);

    if (cursor) {
      query.andWhere('t.ticket_id', '>', cursor);
    }

    const rows = await query;
    return rows.map((row) => toSearchDoc(tenant, row));
  },
};
