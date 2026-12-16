import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { TelephonyCallRecordRow } from '../types';
import { queueVoicemailTicket } from './voicemail';
import { syncCallDocuments } from '../lib/callArtifactDocuments';
import { autoCreateTicketForCall, type TicketCreationDefaults } from './autoTicketFromCall';
import { createCallInteraction, interactionCallFields } from './ingestCanonicalCall';

export interface ResolveCallMatchInput {
  tenantId: string;
  callRecordId: string;
  contactId?: string | null;
  clientId?: string | null;
  user?: import('@alga-psa/types').IUserWithRoles;
  knex?: any;
  /** The server checks entitlement and supplies tenant board defaults. */
  getVoicemailTicketDefaults?: (provider: string) => Promise<TicketCreationDefaults | null>;
}

export type ResolveCallMatchOutcome =
  | { status: 'not_found' }
  | { status: 'already_resolved'; interactionId: string | null }
  | { status: 'resolved'; interactionId: string | null };

/**
 * Dispatcher path: attach an unmatched/ambiguous call to a contact or client.
 * Resolving is what mints the interaction, so the call finally shows up on the
 * timeline it belongs to.
 */
export async function resolveCallMatch(input: ResolveCallMatchInput): Promise<ResolveCallMatchOutcome> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;

  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, input.tenantId);
    const record: TelephonyCallRecordRow | undefined = await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .forUpdate().first();

    if (!record) {
      return { status: 'not_found' as const };
    }

    if (record.interaction_id) {
      return { status: 'already_resolved' as const, interactionId: record.interaction_id };
    }

    const contactId = input.contactId ?? null;
    if (!contactId && !input.clientId) {
      throw new Error('Resolving a call requires a contact or a client');
    }

    // The selected client is a snapshot. Only a verified merge can
    // reconcile that snapshot with a different current contact owner.
    const contact = contactId ? await db.table('contacts').where({ contact_name_id: contactId })
      .forUpdate().first('client_id', 'is_inactive') : null;
    if (contactId && (!contact || contact.is_inactive)) throw new Error('Contact is no longer active.');
    let clientId = input.clientId ?? contact?.client_id;
    if (!clientId) {
      // An interaction with no client is invisible on every timeline, so say so
      // rather than record a "resolved" call that never appears anywhere.
      throw new Error('That contact is not associated with a client. Pick a client for this call instead.');
    }

    const visited = new Set<string>();
    while (clientId) {
      if (visited.has(clientId)) throw new Error('Invalid client merge history.');
      visited.add(clientId);
      const client = await db.table('clients').where({ client_id: clientId })
        .forUpdate().first('is_inactive', 'merged_into_client_id');
      if (!client || (client.is_inactive && !client.merged_into_client_id)) throw new Error('Client is no longer active.');
      if (!client.merged_into_client_id) break;
      if (!client.is_inactive) throw new Error('Invalid client merge history.');
      clientId = client.merged_into_client_id;
    }

    if (contact && contact.client_id !== clientId) {
      throw new Error('The contact’s client has changed. Choose the call attribution again.');
    }

    const interactionId = await createCallInteraction({
      trx,
      tenantId: input.tenantId,
      ...interactionCallFields(record),
      contactId,
      clientId,
      actingUserId: input.user?.user_id,
      user: input.user,
    });

    await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .update({
        match_status: 'resolved',
        matched_contact_id: contactId,
        matched_client_id: clientId,
        interaction_id: interactionId,
        updated_at: trx.fn.now(),
      });

    if (interactionId) {
      const voicemailIds = await syncCallDocuments(db, record, {
        interactionId, clientId, contactId, provisional: false,
      });
      if (voicemailIds.length && input.getVoicemailTicketDefaults) {
        const policy = await db.table('telephony_providers').where({ provider: record.provider, status: 'active' })
          .first('voicemail_create_tickets');
        const defaults = policy?.voicemail_create_tickets && await input.getVoicemailTicketDefaults(record.provider);
        if (defaults) {
          for (const voicemailArtifactId of voicemailIds) {
            const outcome = await autoCreateTicketForCall({
              tenantId: input.tenantId, callRecordId: input.callRecordId, knex: trx, defaults, voicemailArtifactId,
            });
            if (outcome.status === 'skipped' && outcome.reason === 'no_defaults') {
              await queueVoicemailTicket(db, { ...record, matched_client_id: clientId });
              break;
            }
          }
        }
      }
    }

    logger.info('[Telephony] Call manually resolved', {
      tenantId: input.tenantId,
      callRecordId: input.callRecordId,
      interactionId,
    });

    return { status: 'resolved' as const, interactionId };
  });
}
