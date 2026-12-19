import { queueVoicemailTicket } from './voicemail';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { resolveTenantDefaultCountry } from '@alga-psa/tenancy/lib/tenantDefaultCountry';
import type { CanonicalCallRecord, CallMatchResult, TelephonyCallRecordRow } from '../types';
import { canonicalCallRecordSchema } from '../types';
import { syncCallDocuments } from '../lib/callArtifactDocuments';
import { isActiveCallClient, isCurrentCallContact, matchCallParty, numberBelongsToAnotherClient } from '../lib/callMatching';
import { matchCallTicketClaim } from './callTicketClaims';
import { normalizeCountryCode, normalizeToE164 } from '../lib/phoneNumbers';
import {
  elementCallProviders,
  resolveCallJournal,
  buildCallInteractionNotes,
  buildCallInteractionTitle,
  resolveCallInteractionTypeId,
  resolveTelephonyActorUserId,
} from '../lib/callInteractions';

export interface IngestCanonicalCallInput {
  tenantId: string;
  call: CanonicalCallRecord;
  /** Provided by tests / callers that already hold a connection. */
  knex?: any;
  /** Overrides the tenant's own-company country for imports/tests. */
  defaultCountryCode?: string | null;
  /**
   * Contact the provider already resolved for this call (3CX echoes the
   * lookup's EntityId back on ReportCall). Wins over number matching when the
   * contact exists and is active.
   */
  preferredContactId?: string | null;
}

export type IngestCanonicalCallOutcome =
  | { status: 'skipped'; reason: 'invalid_payload' | 'conflicting_media'; awaitingElement?: boolean }
  | {
      status: 'ingested';
      callRecordId: string;
      matchStatus: CallMatchResult['status'];
      interactionId: string | null;
      created: boolean;
      /** First definitive element after an earlier media-only event. */
      finalized?: boolean;
    };

interface PendingCallIntentRow {
  intent_id: string;
  user_id: string;
  provider_user_id: string | null;
  ticket_id: string;
  client_id: string | null;
  contact_id: string | null;
  created_at: string | Date;
  expires_at: string | Date;
}

/**
 * Find the ticket-screen click that launched this outbound call. A click that
 * names its user needs that user on the call. Only a click without one (a Teams
 * user with no linked Microsoft account) may match as the single intent for the
 * number and time window. This avoids filing a call on the wrong ticket when
 * two technicians dial the same number near-simultaneously.
 */
async function resolvePendingCallIntent(input: {
  trx: any;
  tenantId: string;
  provider: string;
  providerUserId: string | null;
  phoneNumberE164: string | null;
  startedAt: string | null | undefined;
}): Promise<PendingCallIntentRow | null> {
  if (!input.phoneNumberE164 || !input.startedAt) return null;

  const callStartedAt = new Date(input.startedAt).getTime();
  if (!Number.isFinite(callStartedAt)) return null;

  const rows: PendingCallIntentRow[] = await tenantDb(input.trx, input.tenantId)
    .table('telephony_call_intents')
    .where({
      provider: input.provider,
      status: 'pending',
      phone_number_e164: input.phoneNumberE164,
    })
    .orderBy('created_at', 'desc')
    .limit(20);

  // Allow a small clock-skew margin. The normal window starts when the user
  // clicks and ends at expires_at; delayed Graph delivery does not matter
  // because the CDR's actual started_at is used here.
  const eligible = rows.filter((row) => {
    const createdAt = new Date(row.created_at).getTime();
    const expiresAt = new Date(row.expires_at).getTime();
    return Number.isFinite(createdAt)
      && Number.isFinite(expiresAt)
      && createdAt <= callStartedAt + (5 * 60 * 1000)
      && expiresAt >= callStartedAt - (5 * 60 * 1000);
  });

  if (input.providerUserId) {
    const exact = eligible.filter((row) => row.provider_user_id === input.providerUserId);
    // Clicks for two clients cannot both own the call.
    if (exact.some((row) => row.client_id !== exact[0].client_id)) return null;
    if (exact.length > 0) return exact[0];
  }

  // A lone intent from a user without a Microsoft account link is still
  // useful. Never fall back across a conflicting, known identity.
  return eligible.length === 1 && !eligible[0].provider_user_id ? eligible[0] : null;
}

async function resolvePreferredContactMatch(
  knex: any,
  tenantId: string,
  contactId: string | null | undefined,
): Promise<CallMatchResult | null> {
  if (!contactId) return null;

  const contact = await tenantDb(knex, tenantId).table('contacts')
    .where({ contact_name_id: contactId })
    .first('contact_name_id', 'client_id', 'is_inactive');
  if (!contact || contact.is_inactive === true ||
      (contact.client_id && !await isActiveCallClient(knex, tenantId, contact.client_id))) {
    logger.info('[Telephony] Preferred contact is missing or inactive; falling back to number matching', {
      tenantId,
      contactId,
    });
    return null;
  }

  return {
    status: 'matched',
    contactId: contact.contact_name_id,
    clientId: contact.client_id ?? null,
    candidates: [],
  };
}

/**
 * Idempotent ingestion of one canonical call.
 *
 * Keyed on (tenant, provider, provider_call_id): Graph re-delivers change
 * notifications, and Temporal retries the job, so a second run must update the
 * ledger row and never mint a second interaction.
 *
 * Interaction policy (F027): only a *matched* call gets an interaction on
 * ingest. Unmatched/ambiguous calls stay in the ledger until a human resolves
 * them, because an interaction with no client is invisible on every timeline
 * and an interaction on the wrong client is worse than none.
 */
export async function ingestCanonicalCall(
  input: IngestCanonicalCallInput,
): Promise<IngestCanonicalCallOutcome> {
  const parsed = canonicalCallRecordSchema.safeParse(input.call);
  if (!parsed.success) {
    logger.warn('[Telephony] Rejecting call with an invalid canonical payload', {
      tenantId: input.tenantId,
      issues: parsed.error.issues.map((issue) => issue.path.join('.')),
    });
    return { status: 'skipped', reason: 'invalid_payload' };
  }

  const call = parsed.data;
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;


  const defaultCountryCode = normalizeCountryCode(input.defaultCountryCode)
    ?? await resolveTenantPhoneCountryCode(knex, input.tenantId);

  const callerE164 = normalizeToE164(call.callerNumber?.e164 ?? call.callerNumber?.raw, {
    defaultCountryCode,
  });
  const calleeE164 = normalizeToE164(call.calleeNumber?.e164 ?? call.calleeNumber?.raw, {
    defaultCountryCode,
  });

  // The counterparty is whoever is not us: the caller on the way in, the callee
  // on the way out.
  const counterpartyE164 = call.direction === 'outbound' ? calleeE164 : callerE164;
  const preferredMatch = await resolvePreferredContactMatch(knex, input.tenantId, input.preferredContactId);
  const numberMatch = preferredMatch ?? await matchCallParty({
    knex,
    tenantId: input.tenantId,
    phoneNumber: counterpartyE164,
    defaultCountryCode,
  });

  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, input.tenantId);
    const multiElement = elementCallProviders.has(call.provider);
    if (multiElement) {
      // Two first deliveries can race before a row exists to lock.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',
        [`${input.tenantId}:${call.provider}:${call.providerCallId}`]);
    }
    const existing: TelephonyCallRecordRow | undefined = await db.table('telephony_call_records')
      .where({ provider: call.provider, provider_call_id: call.providerCallId })
      .forUpdate().first();

    const columns = {
      provider: call.provider,
      provider_call_id: call.providerCallId,
      direction: call.direction,
      caller_number_raw: call.callerNumber?.raw ?? null,
      caller_number_e164: callerE164,
      callee_number_raw: call.calleeNumber?.raw ?? null,
      callee_number_e164: calleeE164,
      organizer_user_id: call.organizerUserId ?? null,
      modality: call.modality ?? null,
      started_at: call.startedAt ?? null,
      ended_at: call.endedAt ?? null,
      duration_seconds: call.durationSeconds ?? null,
      raw: JSON.stringify(call.raw ?? {}),
      updated_at: trx.fn.now(),
    };

    const provisional = multiElement && call.raw?.provisional === true;
    const wasProvisional = multiElement && existing?.raw?.provisional === true;
    const finalized = wasProvisional && !provisional;
    // An older element may be retried after its successor. Never let it
    // reverse attribution, but still allow a retry of the ticket policy.
    const priorElements = Array.isArray(existing?.raw?.previousElementIds) ? existing.raw.previousElementIds : [];
    const superseded = multiElement && existing && !wasProvisional && !provisional && (
      (call.raw?.callElementId && priorElements.includes(call.raw.callElementId))
      || isEarlierElement(call, existing)
      || isSameElement(call, existing)
    );
    const lockedMatch = existing?.match_status === 'resolved' || Boolean(existing?.ticket_id);
    // A technician can edit the interaction independently. Only adopt
    // edits within the ledger client. A client merge updates both rows.
    const current = multiElement && existing?.interaction_id ? await db.table('interactions')
      .where({ interaction_id: existing.interaction_id }).forUpdate().first() : null;
    if (multiElement && existing?.interaction_id && current?.client_id !== existing.matched_client_id) {
      return { status: 'skipped' as const, reason: 'conflicting_media' as const };
    }
    const changedContact = current && existing && (current.contact_name_id ?? null) !== existing.matched_contact_id;
    if (current?.contact_name_id && !await isCurrentCallContact(db, current.contact_name_id, current.client_id)) {
      return { status: 'skipped' as const, reason: 'conflicting_media' as const };
    }
    if (current?.ticket_id && (changedContact || current.ticket_id !== existing?.ticket_id)) {
      const ticket = await db.table('tickets').where({ ticket_id: current.ticket_id })
        .forUpdate().first('client_id');
      if (!current.client_id || ticket?.client_id !== current.client_id) {
        return { status: 'skipped' as const, reason: 'conflicting_media' as const };
      }
    }
    const moved = current && existing && (changedContact || (current.ticket_id ?? null) !== (existing.ticket_id ?? null));

    // A media event can identify a missing party even after completion.
    // It cannot replace a different number, a resolved party or leg timing.
    const outbound = existing?.direction === 'outbound';
    const previousNumber = outbound ? existing.callee_number_e164 : existing?.caller_number_e164;
    const previousParty = previousNumber || (outbound ? existing?.callee_number_raw : existing?.caller_number_raw);
    const nextParty = counterpartyE164 || (call.direction === 'outbound' ? columns.callee_number_raw : columns.caller_number_raw);
    const differentParty = nextParty && (outbound !== (call.direction === 'outbound')
      || (previousParty && previousParty !== nextParty));
    const differentClient = existing?.matched_client_id && numberMatch.clientId
      && existing.matched_client_id !== numberMatch.clientId;
    // A call ID can span clients. A pending download already owns its
    // attribution, just like a completed document.
    const media = multiElement && existing ? await db.table('telephony_call_artifacts')
      .where({ call_record_id: existing.call_record_id }).select('artifact_type', 'provider_artifact_id') : [];
    const hasMedia = media.length > 0;
    const hasVoicemail = media.some(row => row.artifact_type === 'voicemail'
      || row.provider_artifact_id?.startsWith('voicemail:'));
    const sameMedia = provisional && call.raw?.mediaArtifactId &&
      media.some(row => row.provider_artifact_id === call.raw?.mediaArtifactId);
    // The timeline advances independently of recording delivery. Only
    // remember completed legs proven to share this number and client.
    // previousElementIds alone also includes transfers between clients.
    const leg = existing?.raw?.mediaCallElementId ?? existing?.raw?.callElementId;
    const elementId = call.raw?.callElementId;
    const partyLegs = new Set(Array.isArray(existing?.raw?.samePartyElementIds) ? existing.raw.samePartyElementIds : []);
    const recording = typeof call.raw?.mediaArtifactId === 'string' && !call.raw.mediaArtifactId.startsWith('voicemail:');
    const provenMediaLeg = provisional && elementId && partyLegs.has(elementId)
      && (nextParty ? numberMatch.clientId === existing?.matched_client_id : recording);
    const sameLeg = (leg && leg === elementId) || provenMediaLeg;
    // Without a party, keep the original leg intact until that leg (or
    // another delivery of the same media) supplies the missing number.
    // An unrelated completion must not supersede even a timestamp-less leg.
    const conflictingLeg = leg && call.raw?.callElementId && !sameLeg;
    const missingProof = !sameLeg && !sameMedia && (!nextParty || (hasMedia && !previousParty));
    const sameCallerCompletion = !provisional && previousParty && previousParty === nextParty
      && !differentParty && !differentClient;
    // A ticket or manual resolution also locks the originating leg before
    // media arrives. Never let a transfer vouch for a numberless voicemail.
    const lockedParty = previousParty && (lockedMatch || moved || (existing?.interaction_id && !numberMatch.clientId));
    if (multiElement && existing && (provisional || hasMedia || lockedParty) && !sameCallerCompletion
      && (conflictingLeg || missingProof || differentParty || differentClient)) {
      // A different element is not proof of a different party. Let the
      // adapter retain the pointer privately until its completion arrives.
      const awaitingElement = provisional && !wasProvisional && conflictingLeg
        && call.raw?.mediaArtifactId && !priorElements.includes(elementId)
        && !differentParty && !differentClient;
      return { status: 'skipped' as const, reason: 'conflicting_media' as const,
        ...(awaitingElement ? { awaitingElement: true } : {}) };
    }
    const verifiedTransfer = sameCallerCompletion && existing?.matched_client_id
      && existing.matched_client_id === numberMatch.clientId && !wasProvisional;
    if (verifiedTransfer && existing?.raw.callElementId) partyLegs.add(existing.raw.callElementId);
    if (verifiedTransfer && elementId && !priorElements.includes(elementId)) partyLegs.add(elementId);

    // Remember even an unmatched caller on a sparse leg. Otherwise later
    // media from a different number could claim the first caller's audio.
    const enrichMedia = provisional && !existing?.interaction_id && !lockedMatch && nextParty && !previousParty;
    if (existing && !moved && (!multiElement || superseded || (provisional && !enrichMedia))) {
      if (!multiElement) {
        await db.table('telephony_call_records')
          .where({ call_record_id: existing.call_record_id }).update(columns);
      } else if (superseded && verifiedTransfer && elementId && elementId !== existing.raw.callElementId
        && !priorElements.includes(elementId)) {
        // An earlier completion can arrive last. Record its proof without
        // rewinding the timeline or changing the interaction.
        await db.table('telephony_call_records').where({ call_record_id: existing.call_record_id })
          .update({ raw: JSON.stringify({ ...existing.raw, samePartyElementIds: [...partyLegs],
            previousElementIds: [...priorElements, elementId] }), updated_at: columns.updated_at });
      } else if (sameMedia && !leg && call.raw?.callElementId) {
        // The transcript and audio can carry different subsets of fields.
        // Remember a newly proven leg even if both omit the caller.
        await db.table('telephony_call_records').where({ call_record_id: existing.call_record_id })
          .update({ raw: JSON.stringify({ ...existing.raw, callElementId: call.raw.callElementId }), updated_at: columns.updated_at });
      }
      return {
        status: 'ingested' as const,
        callRecordId: existing.call_record_id,
        matchStatus: existing.match_status,
        interactionId: existing.interaction_id,
        created: false,
      };
    }

    const preserveElement = existing && (superseded || (provisional && (!wasProvisional || moved)));
    if (multiElement && existing && !preserveElement && (!wasProvisional || hasMedia) && existing.raw?.callElementId) {
      const previous = existing.raw.callElementId;
      const element = hasMedia && !call.raw?.callElementId ? previous : call.raw?.callElementId;
      columns.raw = JSON.stringify({
        ...call.raw, callElementId: element,
        ...(hasMedia && leg !== element && { mediaCallElementId: leg }),
        ...(verifiedTransfer && { samePartyElementIds: [...partyLegs] }),
        previousElementIds: previous === element ? priorElements : [...priorElements, previous],
      });
    }

    const protectMedia = hasMedia && (existing?.matched_client_id || (previousParty && !nextParty));
    // Only an untouched, provider-authored interaction may follow a
    // transfer. Check under the interaction lock, before consuming an intent.
    if (existing && current && !moved && !lockedMatch && !superseded && !provisional
      && (differentClient || numberMatch.contactId !== existing.matched_contact_id)) {
      const original = await callInteractionDetails({
        trx, tenantId: input.tenantId, ...interactionCallFields(existing),
        contactId: existing.matched_contact_id, clientId: existing.matched_client_id,
      }, await resolveCallJournal(trx, input.tenantId, call.provider));
      if (current.notes !== original.notes || current.title !== original.title
        || await db.table('document_associations').where({ entity_type: 'interaction', entity_id: current.interaction_id }).first()) {
        return { status: 'skipped' as const, reason: 'conflicting_media' as const };
      }
    }
    const mayConsumeIntent = !hasVoicemail && (!existing || finalized || !existing.interaction_id);
    let callIntent = mayConsumeIntent && !provisional && !lockedMatch && !moved && call.direction === 'outbound'
      ? await resolvePendingCallIntent({
          trx,
          tenantId: input.tenantId,
          provider: call.provider,
          providerUserId: call.organizerUserId ?? null,
          phoneNumberE164: counterpartyE164,
          startedAt: call.startedAt,
        })
      : null;

    if (callIntent) {
      // The click is a snapshot. Lock the current ticket and check its
      // party before claiming the intent, in the same transaction as filing.
      const ticket = await db.table('tickets').where({ ticket_id: callIntent.ticket_id })
        .forUpdate().first('client_id', 'contact_name_id');
      if (!callIntent.client_id || ticket?.client_id !== callIntent.client_id
        || numberBelongsToAnotherClient(numberMatch, callIntent.client_id)
        || (hasMedia && existing?.matched_client_id && existing.matched_client_id !== callIntent.client_id)
        || (ticket.contact_name_id ?? null) !== callIntent.contact_id
        || !await isActiveCallClient(trx, input.tenantId, callIntent.client_id)) {
        callIntent = null;
      } else {
        // An inactive contact on the ticket does not stop the call from being
        // filed there, only from being filed under that contact.
        if (callIntent.contact_id && !await isCurrentCallContact(db, callIntent.contact_id, callIntent.client_id)) {
          callIntent.contact_id = null;
        }
        const claimed = await db.table('telephony_call_intents')
          .where({ intent_id: callIntent.intent_id, status: 'pending' })
          .update({ status: 'matched', matched_at: trx.fn.now(), updated_at: trx.fn.now() });
        if (claimed !== 1) callIntent = null;
      }
    }

    // A ticket the technician started from the card (or the softphone link)
    // while the call was up: its party wins over an unmatched or ambiguous
    // number, and its ticket is stamped on the ledger row so the auto-ticket tail sees the
    // call as already ticketed.
    let claim = callIntent || existing
      ? null
      : await matchCallTicketClaim({
          trx,
          tenantId: input.tenantId,
          provider: call.provider,
          providerCallId: call.providerCallId,
          phoneNumberE164: counterpartyE164,
          startedAt: call.startedAt ?? null,
        });

    // Call media follows the call, so a claim for another client than the
    // number's is dropped. The quick form tells the technician.
    if (claim) {
      claim.client_id ??= await resolveInteractionClientId(trx, input.tenantId, null, claim.contact_id);
      const clientId = claim.client_id ?? numberMatch.clientId;
      const ticket = claim.ticket_id && await db.table('tickets').where({ ticket_id: claim.ticket_id })
        .forUpdate().first('client_id');
      if ((numberMatch.clientId && clientId !== numberMatch.clientId)
        || (claim.ticket_id && (!clientId || ticket?.client_id !== clientId))) claim = null;
    }

    const match: CallMatchResult = callIntent
      ? {
          status: 'matched',
          contactId: callIntent.contact_id,
          clientId: callIntent.client_id,
          candidates: [],
        }
      : claim && (claim.contact_id || claim.client_id)
        ? {
            status: 'matched',
            contactId: claim.contact_id,
            clientId: claim.client_id,
            candidates: [],
          }
        : numberMatch;

    const keepMatch = existing && (lockedMatch || (protectMedia && !callIntent) || (existing.interaction_id && !match.clientId));
    const attribution = moved ? {
      match_status: 'resolved' as const,
      matched_contact_id: current.contact_name_id ?? null,
      matched_client_id: current.client_id,
      match_candidates: '[]',
      ticket_id: current.ticket_id ?? null,
      ...(existing.ticket_id && !current.ticket_id && { ticket_unlinked: true }),
    } : keepMatch ? {
      match_status: existing.match_status,
      matched_contact_id: existing.matched_contact_id,
      matched_client_id: existing.matched_client_id,
      match_candidates: JSON.stringify(existing.match_candidates),
      ticket_id: existing.ticket_id,
    } : {
      match_status: match.status,
      matched_contact_id: match.contactId,
      matched_client_id: match.clientId,
      match_candidates: JSON.stringify(match.candidates),
      ticket_id: callIntent?.ticket_id ?? claim?.ticket_id ?? null,
      ...(!existing && { auto_ticket_state: claim && !claim.ticket_id ? 'deferred' : null }),
    };
    if (attribution.matched_contact_id && attribution.matched_contact_id !== current?.contact_name_id
      && !await isCurrentCallContact(db, attribution.matched_contact_id, attribution.matched_client_id)) {
      if (multiElement) return { status: 'skipped' as const, reason: 'conflicting_media' as const };
      // A single record is never sent again. Keep the call without the contact.
      attribution.matched_contact_id = null;
    }
    const changedParty = existing && (attribution.matched_client_id !== existing.matched_client_id
      || attribution.matched_contact_id !== existing.matched_contact_id);
    // A transfer leg or partial element must not put a different party's
    // number on an already assigned ticket or human-resolved interaction.
    if (multiElement && existing && (keepMatch || moved) && !previousParty && !sameLeg) {
      columns.raw = JSON.stringify({ ...existing.raw, provisional });
    }
    if (existing && (keepMatch || moved) && (previousParty !== nextParty || differentParty)) {
      columns.direction = existing.direction;
      columns.caller_number_raw = existing.caller_number_raw;
      columns.caller_number_e164 = existing.caller_number_e164;
      columns.callee_number_raw = existing.callee_number_raw;
      columns.callee_number_e164 = existing.callee_number_e164;
    }
    // When only attribution changes, leave the original element intact.
    const patch = preserveElement ? {
      updated_at: columns.updated_at,
      ...(enrichMedia && (outbound
        ? { callee_number_raw: columns.callee_number_raw, callee_number_e164: calleeE164 }
        : { caller_number_raw: columns.caller_number_raw, caller_number_e164: callerE164 })),
    } : columns;
    let callRecordId: string;
    if (existing) {
      callRecordId = existing.call_record_id;
      await db.table('telephony_call_records').where({ call_record_id: callRecordId })
        .update({ ...patch, ...attribution });
    } else {
      const [inserted] = await db.table('telephony_call_records')
        .insert({ ...columns, ...attribution, tenant: input.tenantId, created_at: trx.fn.now() })
        .returning('call_record_id');
      callRecordId = inserted.call_record_id;
    }

    let interactionId = existing?.interaction_id ?? null;
    if (attribution.match_status === 'matched' || (interactionId && attribution.match_status === 'resolved')) {
      const interaction = {
        trx, tenantId: input.tenantId,
        ...interactionCallFields(existing && preserveElement ? { ...existing, ...patch } : columns),
        contactId: attribution.matched_contact_id, clientId: attribution.matched_client_id,
        actingUserId: callIntent?.user_id ?? claim?.user_id ?? null, ticketId: attribution.ticket_id,
      };
      if (existing && interactionId) {
        if (current) await refreshCallInteraction(interaction, existing, current);
      } else {
        interactionId = await createCallInteraction(interaction);
        if (interactionId) {
          await db.table('telephony_call_records')
            .where({ call_record_id: callRecordId })
            .update({ interaction_id: interactionId, updated_at: trx.fn.now() });
        }
      }
    }

    // A media-only event can precede the number or the originating ticket.
    // Defer direct transcript links until the party is definitive and attach
    // any earlier documents to a newly created interaction.
    if (existing && (finalized || changedParty || interactionId !== existing.interaction_id)) {
      if (hasVoicemail) await queueVoicemailTicket(db, { ...existing, matched_client_id: attribution.matched_client_id });
      await syncCallDocuments(db, existing, {
        interactionId, clientId: attribution.matched_client_id, contactId: attribution.matched_contact_id,
        provisional: provisional && wasProvisional && attribution.match_status !== 'resolved',
      });
    }

    if (callIntent) {
      await db.table('telephony_call_intents')
        .where({ intent_id: callIntent.intent_id })
        .update({ call_record_id: callRecordId });
    }

    return {
      status: 'ingested' as const,
      callRecordId,
      matchStatus: attribution.match_status,
      interactionId,
      created: !existing,
      ...(finalized ? { finalized: true } : {}),
    };
  });
}

/**
 * Use the MSP's own default company location as the tenant-wide numbering
 * context, via the shared tenancy resolver rather than a third copy of the
 * same SQL.
 *
 * Two deliberate differences from the query this replaces: the shared resolver
 * falls back through `is_default` then `is_billing_address` instead of
 * requiring the strictly default location, and it validates the code against
 * the `countries` reference table. Both make it slightly more permissive, which
 * is what we want for number normalization — a tenant whose only active
 * location is their billing address now gets a numbering context instead of
 * none.
 *
 * `normalizeCountryCode` still guards the result, so a country libphonenumber
 * does not support, or the 'XX' placeholder, produces no default rather than
 * silently assuming North America.
 */
export async function resolveTenantPhoneCountryCode(
  knex: any,
  tenantId: string,
): Promise<string | null> {
  const country = await resolveTenantDefaultCountry(knex, tenantId);
  return normalizeCountryCode(country?.code) ?? null;
}

// A retry of the current element must not resolve a reassigned phone number
// against today's directory. Sparse deliveries may have no element ID.
function isSameElement(call: CanonicalCallRecord, existing: TelephonyCallRecordRow) {
  if (call.raw?.callElementId !== existing.raw?.callElementId) return false;
  if (call.raw?.callElementId && call.raw.eventTimestamp != null && call.raw.eventTimestamp === existing.raw?.eventTimestamp) return true;
  const time = (value?: string | Date | null) => value ? new Date(value).getTime() : null;
  return time(call.startedAt) === time(existing.started_at) && time(call.endedAt) === time(existing.ended_at)
    && (call.durationSeconds ?? null) === existing.duration_seconds && call.direction === existing.direction
    && (call.callerNumber?.raw ?? null) === existing.caller_number_raw
    && (call.calleeNumber?.raw ?? null) === existing.callee_number_raw;
}

// Completion times describe the actual legs even if webhooks were delayed.
// Use the provider event clock as a tie-breaker or for sparse elements.
function isEarlierElement(call: CanonicalCallRecord, existing: TelephonyCallRecordRow) {
  for (const [next, previous] of [[call.endedAt, existing.ended_at], [call.startedAt, existing.started_at]]) {
    if (!next || !previous) continue;
    const delta = new Date(next).getTime() - new Date(previous).getTime();
    if (delta) return delta < 0;
  }
  const next = call.raw?.eventTimestamp;
  const previous = existing.raw?.eventTimestamp;
  return typeof next === 'number' && typeof previous === 'number' && next < previous;
}

export function interactionCallFields(record: Pick<TelephonyCallRecordRow,
  'provider' | 'direction' | 'duration_seconds' | 'started_at' | 'ended_at'
  | 'caller_number_raw' | 'caller_number_e164' | 'callee_number_raw' | 'callee_number_e164'>) {
  return {
    call: {
      direction: record.direction,
      provider: record.provider,
      durationSeconds: record.duration_seconds,
      startedAt: record.started_at ? new Date(record.started_at).toISOString() : null,
      endedAt: record.ended_at ? new Date(record.ended_at).toISOString() : null,
      callerNumber: { raw: record.caller_number_raw },
      calleeNumber: { raw: record.callee_number_raw },
    },
    callerE164: record.caller_number_e164,
    calleeE164: record.callee_number_e164,
  };
}

export interface CreateCallInteractionInput {
  trx: any;
  tenantId: string;
  call: Pick<CanonicalCallRecord, 'direction' | 'provider' | 'durationSeconds' | 'startedAt' | 'endedAt'> & {
    callerNumber?: CanonicalCallRecord['callerNumber'];
    calleeNumber?: CanonicalCallRecord['calleeNumber'];
  };
  callerE164: string | null;
  calleeE164: string | null;
  contactId: string | null;
  clientId: string | null;
  actingUserId?: string | null;
  user?: import('@alga-psa/types').IUserWithRoles;
  ticketId?: string | null;
}

/**
 * The client an interaction will actually be filed under: the explicit one, or
 * the matched contact's. `contacts.client_id` is nullable by design, so a
 * contact match does not guarantee a client.
 */
export async function resolveInteractionClientId(
  trx: any,
  tenantId: string,
  clientId: string | null,
  contactId: string | null,
): Promise<string | null> {
  if (clientId) {
    return clientId;
  }
  if (!contactId) {
    return null;
  }

  const contact = await tenantDb(trx, tenantId).table('contacts')
    .where({ contact_name_id: contactId })
    .first('client_id');

  return contact?.client_id ?? null;
}

/**
 * Minutes to journal for a call, or undefined for no duration at all.
 *
 * The 1-minute floor exists so a 20-second answered call is not recorded as
 * zero; it must not apply to a call that never connected.
 */
export function callDurationMinutes(
  direction: string | null | undefined,
  durationSeconds: number | null | undefined,
): number | undefined {
  if (typeof durationSeconds !== 'number') return undefined;
  if (direction === 'missed' || durationSeconds <= 0) return undefined;
  return Math.max(1, Math.round(durationSeconds / 60));
}

export async function createCallInteraction(input: CreateCallInteractionInput): Promise<string | null> {
  // `createInteractionRecord` throws when no client can be resolved, and this
  // runs inside the ingestion transaction — letting it throw rolls the ledger
  // insert back, so the call is lost entirely and every retry loses it again.
  const clientId = await resolveInteractionClientId(input.trx, input.tenantId, input.clientId, input.contactId);
  if (!clientId) {
    logger.warn('[Telephony] Matched party has no client; leaving the call for manual attribution', {
      tenantId: input.tenantId,
      contactId: input.contactId,
    });
    return null;
  }

  const typeId = await resolveCallInteractionTypeId(input.trx, input.tenantId);
  if (!typeId) {
    logger.warn('[Telephony] Call interaction type is not configured; skipping interaction', {
      tenantId: input.tenantId,
    });
    return null;
  }

  const userId = await resolveTelephonyActorUserId(input.trx, input.tenantId, input.actingUserId);
  if (!userId) {
    logger.warn('[Telephony] No internal user to own the call interaction; skipping interaction', {
      tenantId: input.tenantId,
    });
    return null;
  }

  // Cross-vertical dynamic import (see custom-rules/no-feature-to-feature-imports):
  // the telephony core stays free of a static dependency on the clients vertical.
  const { createInteractionRecord, publishInteractionCreatedSideEffects } = await import('@alga-psa/clients/actions/interactionCreateHelper');
  const interaction = await createInteractionRecord({
    tenant: input.tenantId,
    trx: input.trx,
    user: input.user,
    interactionData: {
      type_id: typeId,
      user_id: userId,
      client_id: clientId,
      contact_name_id: input.contactId ?? undefined,
      ticket_id: input.ticketId ?? null,
      ...await callInteractionDetails(input, await resolveCallJournal(input.trx, input.tenantId, input.call.provider)),
    } as any,
  });

  if (elementCallProviders.has(input.call.provider)) {
    registerAfterCommit(input.trx, () => publishInteractionCreatedSideEffects({
      tenant: input.tenantId, interaction, user: input.user, revalidate: false,
    }));
  }
  return interaction.interaction_id;
}

async function callInteractionDetails(input: CreateCallInteractionInput, journal: Awaited<ReturnType<typeof resolveCallJournal>>) {
  const titleInput = {
    journal,
    direction: input.call.direction,
    callerNumberE164: input.callerE164,
    callerNumberRaw: input.call.callerNumber?.raw ?? null,
    calleeNumberE164: input.calleeE164,
    calleeNumberRaw: input.call.calleeNumber?.raw ?? null,
  };

  const start = input.call.startedAt ? new Date(input.call.startedAt) : null;
  let end = input.call.endedAt ? new Date(input.call.endedAt) : null;
  let duration = callDurationMinutes(input.call.direction, input.call.durationSeconds);
  if (elementCallProviders.has(input.call.provider)) {
    const { reconcileInteractionDuration } = await import('@alga-psa/clients/lib/durationHelpers');
    const window = { start_time: start, end_time: end, duration: (input.call.durationSeconds ?? 0) / 60 };
    const result = reconcileInteractionDuration(window);
    // Retain invalid provider ranges in the ledger only.
    if (result.ok === false) end = null;
    // The range wins for answered calls. One under half a minute keeps the
    // one-minute floor, and a call nobody took has no billable time.
    if (!result.ok || input.call.direction === 'missed') duration = undefined;
    else duration = result.duration ?? duration;
  }

  return {
    title: buildCallInteractionTitle(titleInput),
    notes: buildCallInteractionNotes({
      ...titleInput,
      provider: input.call.provider,
      durationSeconds: input.call.durationSeconds ?? null,
    }),
    start_time: start ?? undefined,
    end_time: end ?? undefined,
    interaction_date: start ?? undefined,
    // `interactions.duration` is minutes everywhere else in the product.
    duration,
  };
}

async function refreshCallInteraction(
  input: CreateCallInteractionInput, previous: TelephonyCallRecordRow, current: any,
) {
  const journal = await resolveCallJournal(input.trx, input.tenantId, input.call.provider);
  const details = await callInteractionDetails(input, journal);
  const old = await callInteractionDetails({
    ...input, ...interactionCallFields(previous),
  }, journal);

  // Only change values still owned by the provider. Treat the entire time
  // window as a unit so an edited start never gets a provider-derived end.
  const patch: Record<string, unknown> = {};
  for (const key of ['title', 'notes'] as const) {
    if (current[key] === old[key] && old[key] !== details[key]) patch[key] = details[key];
  }
  const time = (value?: Date | string) => value ? new Date(value).getTime() : null;
  if (time(current.start_time) === time(old.start_time) && time(current.end_time) === time(old.end_time)
      && (current.duration ?? null) === (old.duration ?? null)) {
    for (const key of ['start_time', 'end_time'] as const) {
      if (time(old[key]) !== time(details[key])) patch[key] = details[key] ?? null;
    }
    if (old.duration !== details.duration) patch.duration = details.duration ?? null;
    if (details.interaction_date && time(current.interaction_date) === time(old.interaction_date)
        && time(old.interaction_date) !== time(details.interaction_date)) patch.interaction_date = details.interaction_date;
  }
  if (input.clientId && current.client_id !== input.clientId) patch.client_id = input.clientId;
  if ((current.contact_name_id ?? null) !== input.contactId) patch.contact_name_id = input.contactId;
  if (input.actingUserId) Object.assign(patch, { user_id: input.actingUserId, ticket_id: input.ticketId });
  const changedFields = Object.keys(patch);
  if (!changedFields.length) return;

  await tenantDb(input.trx, input.tenantId).table('interactions')
    .where({ interaction_id: current.interaction_id }).update(patch);
  const { syncInteractionScheduleEntries, publishInteractionSearchEvent } =
    await import('@alga-psa/clients/actions/interactionCreateHelper');
  const updated = { ...current, ...patch };
  if (changedFields.some(key => ['title', 'start_time', 'end_time', 'duration'].includes(key))) {
    await syncInteractionScheduleEntries(input.trx, input.tenantId, updated);
  }
  registerAfterCommit(input.trx, () => publishInteractionSearchEvent('INTERACTION_UPDATED', input.tenantId,
    updated.interaction_id, { clientId: updated.client_id, contactId: updated.contact_name_id, changedFields }));
}
