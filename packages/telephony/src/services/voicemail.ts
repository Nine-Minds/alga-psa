import { randomUUID } from 'node:crypto';
import { visibilityAudienceColumns } from '@alga-psa/shared/lib/documentCreationAudience';
import { resolveCallJournal } from '../lib/callInteractions';
import type { TenantDb } from '@alga-psa/db';
import type { TelephonyCallRecordRow } from '../types';

export async function createVoicemailDocument(db: TenantDb, call: TelephonyCallRecordRow, fileId: string, owner: string) {
  const file = await db.table('external_files').where({ file_id: fileId })
    .first('original_name', 'file_size', 'mime_type', 'storage_path');
  if (!file) throw new Error('Voicemail upload missing');
  const documentId = randomUUID();
  await db.table('documents').insert({
    tenant: call.tenant, document_id: documentId, document_name: file.original_name,
    file_id: fileId, file_size: file.file_size, mime_type: file.mime_type, storage_path: file.storage_path,
    user_id: owner, created_by: owner, order_number: 0, ...visibilityAudienceColumns(false),
    entered_at: new Date(), updated_at: new Date(),
  });
  if (call.interaction_id) {
    await db.table('document_associations').insert({
      tenant: call.tenant, association_id: randomUUID(), document_id: documentId,
      entity_type: 'interaction', entity_id: call.interaction_id, created_at: new Date(),
    });
  }
  return documentId;
}

// Persist filing work with the media. Even a crash between upload commit
// and the ticket job must leave something for the next sweep to find.
export async function queueVoicemailTicket(db: TenantDb, call: TelephonyCallRecordRow) {
  if (!call.matched_client_id) return;
  const policy = await db.table('telephony_providers').where({ provider: call.provider, status: 'active' })
    .first('voicemail_create_tickets');
  if (policy?.voicemail_create_tickets) {
    await db.table('telephony_call_records').where({ call_record_id: call.call_record_id })
      .update({ voicemail_ticket_due_at: new Date() });
  }
}

// The caller holds the call lock. Commit each artifact's receipt in the
// transaction that creates the ticket, attachment and optional comment.
export async function voicemailForTicket(db: TenantDb, call: TelephonyCallRecordRow, providerArtifactId: string) {
  const key = { call_record_id: call.call_record_id, provider_artifact_id: providerArtifactId };
  const findArtifact = (artifact_type: string) => db.table('telephony_call_artifacts')
    .where({ ...key, artifact_type }).first('artifact_type', 'document_id', 'filed_ticket_ids');
  const audio = await findArtifact('voicemail');
  if (!audio?.document_id) return null;
  const transcript = await findArtifact('transcript');
  return {
    async attach(ticketId: string, trx: any) {
      for (const artifact of [audio, transcript]) {
        if (!artifact?.document_id || artifact.filed_ticket_ids?.includes(ticketId)) continue;
        const association = { document_id: artifact.document_id, entity_type: 'ticket', entity_id: ticketId };
        const linked = await db.table('document_associations').where(association).first();
        if (!linked) {
          await db.table('document_associations').insert({
            tenant: call.tenant, association_id: randomUUID(), ...association, created_at: new Date(),
          });
        }
        // Ticket descriptions follow the ticket into a new client's portal.
        // Keep even transcripts received before ticket creation internal.
        if (artifact === transcript) {
          const { TicketModel } = await import('@alga-psa/shared/models/ticketModel');
          const journal = await resolveCallJournal(trx, call.tenant, call.provider);
          await TicketModel.createComment({
            ticket_id: ticketId, content: journal?.('callArtifacts.voicemail', 'Voicemail') ?? 'Voicemail',
            author_type: 'system', is_system_generated: true, is_internal: true,
            metadata: { source: 'voicemail', call_record_id: call.call_record_id, provider_artifact_id: providerArtifactId },
          }, call.tenant, trx);
        }
        await db.table('telephony_call_artifacts').where({ ...key, artifact_type: artifact.artifact_type })
          .update({ filed_ticket_ids: [...(artifact.filed_ticket_ids ?? []), ticketId] });
      }
    },
  };
}
