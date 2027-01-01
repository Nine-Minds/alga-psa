/**
 * A saved draft keeps the files it selects: cleanup spares them until the draft is discarded or
 * published. Registering is a side effect of the server entry.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { registerConversationFileRetention, type ConversationFileRetentionHook } from './retention';

/** Drafts store selected ids as the client sent them, so the match ignores case. Cleared drafts
 * hold no selection (table check constraint). */
const claimedByDrafts: ConversationFileRetentionHook = async (trx: Knex.Transaction, tenant, fileIds) => {
  const rows: Array<{ file_id: string }> = await tenantDb(trx, tenant).table('conversation_drafts')
    .crossJoin(trx.raw('jsonb_array_elements_text(conversation_drafts.selected_files) as selected(id)'))
    .whereRaw('lower(selected.id) = any(?::text[])', [fileIds.map(id => id.toLowerCase())])
    .distinct(trx.raw('lower(selected.id) as file_id'));
  return new Set(rows.map(row => row.file_id));
};

registerConversationFileRetention('conversation-drafts', claimedByDrafts);
