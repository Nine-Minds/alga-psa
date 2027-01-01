import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery, tenantJoinIndexerTable } from '../tenantScopedIndexerQuery';
import { flattenBlockNote, flattenMarkdown } from '../normalize';
import type { EntityIndexer, SearchDoc } from '@alga-psa/types';
import { recordPath } from '@alga-psa/types';
import { commentAudienceSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';

interface TicketCommentSearchRow {
  comment_id: string;
  ticket_id: string;
  note: string | null;
  markdown_content: string | null;
  is_internal: boolean | null;
  author_type: string | null;
  /** 'requester' | 'shared_it' | 'organization_private' from commentAudienceSql (inconsistent rows resolve private). */
  audience?: string | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
  ticket_title: string | null;
  ticket_number: string | null;
  /** The ticket's client; scopes the comment for client-portal readers. */
  ticket_client_id?: string | null;
}

function resolveCommentBody(row: TicketCommentSearchRow): string | undefined {
  if (row.markdown_content && row.markdown_content.trim()) {
    return flattenMarkdown(row.markdown_content);
  }
  const note = row.note?.trim();
  if (note) {
    const looksLikeBlockNoteJson = note.startsWith('[') || note.startsWith('{');
    return looksLikeBlockNoteJson ? flattenBlockNote(note) : flattenMarkdown(note);
  }
  return undefined;
}

/**
 * Who wrote the comment, as the reader of a ticket thread would classify it.
 * Recorded in `metadata.author_kind` so consumers that reason over the thread
 * (smart ticket search builds per-ticket state from these rows) can label each
 * comment without joining back to `comments`. Rows indexed before this field
 * existed carry no value; readers treat that as `technician`.
 */
export type SearchCommentAuthorKind = 'technician' | 'client' | 'system';

export function toCommentAuthorKind(authorType: string | null | undefined): SearchCommentAuthorKind {
  switch ((authorType ?? '').toLowerCase()) {
    case 'client':
    case 'contact':
      return 'client';
    case 'system':
      return 'system';
    default:
      return 'technician';
  }
}

function compactJoin(values: Array<string | null | undefined>): string | undefined {
  const joined = values.map((value) => value?.trim()).filter(Boolean).join(' | ');
  return joined || undefined;
}

function toSourceUpdatedAt(row: TicketCommentSearchRow): Date {
  const value = row.updated_at ?? row.created_at;
  return value ? new Date(value) : new Date();
}

function toSearchDoc(tenant: string, row: TicketCommentSearchRow): SearchDoc {
  return {
    tenant,
    objectType: 'ticket_comment',
    objectId: row.comment_id,
    parentType: 'ticket',
    parentId: row.ticket_id,
    title: row.ticket_title ?? row.ticket_number ?? row.ticket_id,
    subtitle: compactJoin([row.ticket_title, row.ticket_number]),
    body: resolveCommentBody(row),
    // LEVERAGE: pattern record-links — URL comes from the shared recordPath resolver (@alga-psa/types), not an inline template.
    url: `${recordPath('ticket', row.ticket_id)}#comment-${row.comment_id}`,
    // `audience` is carried on the row so a reader whose organization is not the owning tenant's
    // staff (a seat technician) is filtered by it in the index; a row indexed before it existed
    // has none and is hidden from such a reader until it is re-indexed.
    metadata: { author_kind: toCommentAuthorKind(row.author_type), ...(row.audience ? { audience: row.audience } : {}) },
    acl: {
      requiredPermission: 'ticket:read',
      clientScopeId: row.ticket_client_id ?? undefined,
      // Only a requester-audience comment is searchable by non-staff. A missing audience (legacy
      // fixtures) falls back to the flag; an inconsistent row resolves private and is internal-only.
      isInternalOnly: row.audience ? row.audience !== 'requester' : (row.is_internal ?? false),
    },
    sourceUpdatedAt: toSourceUpdatedAt(row),
  };
}

function baseTicketCommentQuery(knex: Knex, tenant: string) {
  const query = createTenantScopedIndexerQuery<TicketCommentSearchRow>(knex, 'comments as c', 'c', tenant);
  tenantJoinIndexerTable(knex, tenant, query, 'tickets as t', 't.ticket_id', 'c.ticket_id');
  tenantJoinIndexerTable(knex, tenant, query, 'comment_threads as ct', 'ct.thread_id', 'c.thread_id', { type: 'left' });
  tenantJoinIndexerTable(knex, tenant, query, 'comments as rc', 'rc.comment_id', 'ct.root_comment_id', { type: 'left' });

  return query
    .whereNull('c.deleted_at')
    .where('c.publish_state', 'published')
    // A named conversation is not indexed; loading one returns nothing, which removes any row.
    .whereRaw('?', [mainStreamThreadSql(knex, 'ct')])
    .select(
      'c.comment_id',
      'c.ticket_id',
      'c.note',
      'c.markdown_content',
      'c.is_internal',
      'c.author_type',
      'c.created_at',
      'c.updated_at',
      't.title as ticket_title',
      't.ticket_number',
      't.client_id as ticket_client_id',
      // LEVERAGE: pattern comment-audience-sql — the one audience predicate, shared with portal reads and the search ACL.
      knex.raw('(?) as audience', [commentAudienceSql(knex, 'ct', 'rc', 'c')]) as unknown as string,
    );
}

export const ticketCommentIndexer: EntityIndexer = {
  objectType: 'ticket_comment',
  sourceEvents: ['TICKET_COMMENT_ADDED', 'TICKET_COMMENT_UPDATED', 'TICKET_COMMENT_DELETED'],

  async loadOne(knex: Knex, tenant: string, id: string): Promise<SearchDoc | null> {
    const row = await baseTicketCommentQuery(knex, tenant)
      .andWhere('c.comment_id', id)
      .first();

    return row ? toSearchDoc(tenant, row) : null;
  },

  async loadBatch(
    knex: Knex,
    tenant: string,
    cursor: string | null | undefined,
    limit: number,
  ): Promise<SearchDoc[]> {
    const query = baseTicketCommentQuery(knex, tenant)
      .orderBy('c.comment_id', 'asc')
      .limit(limit);

    if (cursor) {
      query.andWhere('c.comment_id', '>', cursor);
    }

    const rows = await query;
    return rows.map((row) => toSearchDoc(tenant, row));
  },
};
