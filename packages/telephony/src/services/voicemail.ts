import { randomUUID } from 'node:crypto';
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
    user_id: owner, created_by: owner, order_number: 0, is_client_visible: false,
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

// Audio and transcript have independent deliveries. Use the ticket association
// as a receipt so retries never post the same transcript twice.
export async function voicemailForTicket(db: TenantDb, call: TelephonyCallRecordRow, providerArtifactId: string) {
  const findDocument = async (type: string) => (await db.table('telephony_call_artifacts')
    .where({ call_record_id: call.call_record_id, artifact_type: type, provider_artifact_id: providerArtifactId })
    .first('document_id'))?.document_id;
  const audio = await findDocument('voicemail');
  if (!audio) return null;
  const transcript = await findDocument('transcript');
  const block = transcript && await db.table('document_block_content')
    .where({ document_id: transcript }).first('block_data');
  const blocks = typeof block?.block_data === 'string' ? JSON.parse(block.block_data) : block?.block_data;
  const text: string = blocks?.[0]?.content?.[0]?.text ?? '';
  return {
    text,
    async attach(ticketId: string, trx: any, includedInDescription = false) {
      for (const documentId of [audio, transcript]) {
        if (!documentId) continue;
        const association = { document_id: documentId, entity_type: 'ticket', entity_id: ticketId };
        if (await db.table('document_associations').where(association).first()) continue;
        await db.table('document_associations').insert({
          tenant: call.tenant, association_id: randomUUID(), ...association, created_at: new Date(),
        });
        if (documentId === transcript && text && !includedInDescription) {
          const { TicketModel } = await import('@alga-psa/shared/models/ticketModel');
          await TicketModel.createComment({
            ticket_id: ticketId, content: text, author_type: 'system', is_internal: true,
            metadata: { source: 'voicemail', call_record_id: call.call_record_id, provider_artifact_id: providerArtifactId },
          }, call.tenant, trx);
        }
      }
    },
  };
}
