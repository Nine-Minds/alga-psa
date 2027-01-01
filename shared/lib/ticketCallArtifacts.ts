import { mainStreamCommentSql } from './commentAudience';
import type { Knex } from 'knex';
import { tenantDb, type TenantDb } from '@alga-psa/db';
import { joinCallClient, loadMergedClients } from './callClients';

// A ticket can change clients without changing its document associations.
// Check the live ticket and call in the same statement as the attachment.
// Bind the ticket: Citus refuses this subquery in the document list when it
// takes the ticket from document_associations.
export async function restrictTicketCallDocuments(query: Knex.QueryBuilder, db: TenantDb, ticketId: string): Promise<void> {
  const merged = await loadMergedClients(db);
  query.whereNotExists(function () {
    this.select('media.artifact_id').from('telephony_call_artifacts as media')
      .join('telephony_call_records as origin', function () {
        this.on('origin.tenant', 'media.tenant').andOn('origin.call_record_id', 'media.call_record_id');
      })
      .leftJoin('tickets as target', function () {
        this.on('target.tenant', 'media.tenant').andOnVal('target.ticket_id', ticketId);
      });
    const client = joinCallClient(this, 'origin', merged, db.tenant);
    this.whereRaw('media.tenant = da.tenant')
      .whereRaw('media.document_id = da.document_id')
      .whereRaw(`(${client.sql} IS NULL OR ${client.sql} IS DISTINCT FROM target.client_id)`,
        [...client.bindings, ...client.bindings]);
  });
}

// Keep transcript text only on its source document. A comment carries a
// reference, so other readers (search, exports, notifications) never copy
// the message into a new client's ticket. Also filter legacy inline copies.
export async function resolveVoicemailComments<T extends Record<string, any>>(
  knex: Knex, tenant: string, comments: T[],
): Promise<T[]> {
  const references = comments.filter((row) => row.metadata?.source === 'voicemail');
  if (!references.length) return comments;

  const db = tenantDb(knex, tenant);
  const query = db.table('comments as vm')
    .whereIn('vm.comment_id', references.map((row) => row.comment_id))
    .where({ 'vm.is_internal': true, 'vm.user_id': null, 'vm.contact_id': null })
    .whereRaw('?', [mainStreamCommentSql(knex, 'vm')]);
  db.tenantJoin(query, 'tickets as target', 'vm.ticket_id', 'target.ticket_id');
  db.tenantJoin(query, 'telephony_call_records as origin', 'target.client_id', 'origin.matched_client_id');
  db.tenantJoin(query, 'telephony_call_artifacts as media', 'origin.call_record_id', 'media.call_record_id');
  db.tenantJoin(query, 'document_associations as link', 'media.document_id', 'link.document_id');
  db.tenantJoin(query, 'document_block_content as body', 'media.document_id', 'body.document_id');
  const rows = await query.where({ 'media.artifact_type': 'transcript', 'link.entity_type': 'ticket' })
    .whereRaw('link.entity_id = vm.ticket_id')
    .whereRaw("origin.call_record_id::text = vm.metadata->>'call_record_id'")
    .whereRaw("media.provider_artifact_id = vm.metadata->>'provider_artifact_id'")
    .whereNull('vm.deleted_at')
    .whereRaw('vm.ticket_id = ANY(media.filed_ticket_ids)')
    .select('vm.comment_id', knex.raw("body.block_data::jsonb #>> '{0,content,0,text}' as transcript"));
  const text = new Map(rows.map(row => [row.comment_id, row.transcript]));
  return comments.flatMap((row) => {
    if (row.metadata?.source !== 'voicemail') return [row];
    const note = text.get(row.comment_id);
    return note ? [{ ...row, note }] : [];
  });
}
