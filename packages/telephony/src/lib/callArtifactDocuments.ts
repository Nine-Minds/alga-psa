import { randomUUID } from 'node:crypto';
import { visibilityAudienceColumns } from '@alga-psa/shared/lib/documentCreationAudience';
import { type TenantDb, tenantDb, withTransaction } from '@alga-psa/db';
import { isCurrentCallContact } from './callMatching';
import type { CallArtifactPayload, TelephonyCallRecordRow } from '../types';

export interface CreateCallTranscriptDocumentInput {
  tenantId: string;
  knex: any;
  callRecordId: string;
  /** Interaction title of the call ("Inbound call from +1 (555) 123-4567"). */
  title: string;
  transcriptLabel?: string;
  artifact: CallArtifactPayload;
  actorUserId: string;
  clientId: string | null;
  contactNameId: string | null;
  interactionId?: string | null;
  isClientVisible: boolean;
}

function transcriptBlockData(content: string) {
  return [
    {
      type: 'paragraph',
      props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
      content: [{ type: 'text', text: content, styles: {} }],
    },
  ];
}

/**
 * Persist a call transcript as a block document associated with whoever the
 * call was matched to — the same shape meeting transcripts take, so the
 * transcript shows up on the client/contact document lists technicians
 * already use — and with the Call interaction itself, so the interaction view
 * can find the transcript of that specific call.
 */
export async function createCallTranscriptDocument(
  input: CreateCallTranscriptDocumentInput,
): Promise<string> {
  const documentId = randomUUID();
  const contentId = randomUUID();

  await withTransaction(input.knex, async (trx: any) => {
    const db = tenantDb(trx, input.tenantId);

    await db.table('documents').insert({
      document_id: documentId,
      document_name: `${input.transcriptLabel ?? 'Call transcript'} - ${input.title}`,
      user_id: input.actorUserId,
      created_by: input.actorUserId,
      tenant: input.tenantId,
      type_id: null,
      order_number: 0,
      // System writer: requester when the tenant exposes call artifacts in the portal, otherwise organization_private.
      ...visibilityAudienceColumns(Boolean(input.isClientVisible)),
      entered_at: new Date(),
      updated_at: new Date(),
    });

    await db.table('document_block_content').insert({
      content_id: contentId,
      document_id: documentId,
      block_data: JSON.stringify(transcriptBlockData(input.artifact.transcriptContent ?? '')),
      tenant: input.tenantId,
      created_at: new Date(),
      updated_at: new Date(),
    });

    const contactId = input.contactNameId
      && !await isCurrentCallContact(db, input.contactNameId, input.clientId) ? null : input.contactNameId;
    const associations: Array<[string, string | null | undefined]> = [
      ['client', input.clientId],
      ['contact', contactId],
      ['interaction', input.interactionId],
    ];
    for (const [entityType, entityId] of associations) {
      if (!entityId) continue;
      await db.table('document_associations').insert({
        association_id: randomUUID(),
        document_id: documentId,
        entity_id: entityId,
        entity_type: entityType,
        tenant: input.tenantId,
        created_at: new Date(),
      });
    }
  });

  return documentId;
}

/** The call's interaction, unless a technician moved it to another client. The
 * call's transcript and summary must not be written there. */
export async function ownCallInteractionId(
  db: TenantDb, call: Pick<TelephonyCallRecordRow, 'interaction_id' | 'matched_client_id'>,
): Promise<string | null> {
  if (!call.interaction_id) return null;
  const interaction = await db.table('interactions')
    .where({ interaction_id: call.interaction_id }).forUpdate().first('client_id');
  return interaction?.client_id === call.matched_client_id ? call.interaction_id : null;
}

// Media can arrive before the call has an interaction. The caller holds
// the call lock while updating its attribution and document associations.
export async function syncCallDocuments(
  db: TenantDb,
  previous: TelephonyCallRecordRow,
  next: { interactionId: string | null; clientId: string | null; contactId: string | null; provisional: boolean },
) {
  const media = await db.table('telephony_call_artifacts').where({ call_record_id: previous.call_record_id })
    .whereNotNull('document_id').select('document_id', 'artifact_type', 'provider_artifact_id');
  const voicemailIds: string[] = [];
  for (const row of media) {
    const link = async (entity_type: string, entity_id: string | null, oldId?: string | null) => {
      if (oldId && oldId !== entity_id) {
        await db.table('document_associations')
          .where({ document_id: row.document_id, entity_type, entity_id: oldId }).delete();
      }
      if (!entity_id) return;
      const association = { document_id: row.document_id, entity_type, entity_id };
      if (await db.table('document_associations').where(association).first('association_id')) return;
      await db.table('document_associations').insert({
        tenant: previous.tenant, association_id: randomUUID(), ...association, created_at: new Date(),
      });
    };
    await link('interaction', next.interactionId);
    if (!next.provisional && row.artifact_type === 'transcript') {
      await link('client', next.clientId, previous.matched_client_id);
      await link('contact', next.contactId, previous.matched_contact_id);
    }
    if (row.artifact_type === 'voicemail') voicemailIds.push(row.provider_artifact_id);
  }
  return voicemailIds;
}

/** The oldest active internal user: owner of system-filed call documents. */
export async function resolveCallDocumentOwner(db: any): Promise<string | null> {
  const row = await db.table('users')
    .where({ user_type: 'internal', is_inactive: false })
    .orderBy('created_at', 'asc')
    .first('user_id');
  return row?.user_id ?? null;
}

export const CALL_SUMMARY_NOTES_PREFIX = 'Summary: ';

/**
 * Append the provider's call summary to the interaction notes. Idempotent:
 * a summary already present in the notes is not appended again.
 */
export async function appendCallSummaryToInteraction(input: {
  db: TenantDb;
  interactionId: string | null | undefined;
  summary: string | null | undefined;
  now?: Date | string;
}): Promise<boolean> {
  const summary = (input.summary ?? '').trim();
  if (!input.interactionId || !summary) return false;

  const interaction = await input.db.table('interactions')
    .where({ interaction_id: input.interactionId })
    .first('notes');
  if (!interaction) return false;

  const block = `${CALL_SUMMARY_NOTES_PREFIX}${summary}`;
  const notes = typeof interaction.notes === 'string' ? interaction.notes : '';
  if (notes.includes(block)) return false;

  // interactions carries no updated_at column.
  await input.db.table('interactions')
    .where({ interaction_id: input.interactionId })
    .update({ notes: notes ? `${notes}\n\n${block}` : block });
  return true;
}
