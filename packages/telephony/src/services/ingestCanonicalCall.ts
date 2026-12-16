import { randomUUID } from 'node:crypto';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { resolveTenantDefaultCountry } from '@alga-psa/tenancy/lib/tenantDefaultCountry';
import type { CanonicalCallRecord, CallMatchResult, TelephonyCallRecordRow } from '../types';
import { canonicalCallRecordSchema } from '../types';
import { isActiveCallClient, matchCallParty } from '../lib/callMatching';
import { normalizeCountryCode, normalizeToE164 } from '../lib/phoneNumbers';
import {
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
  | { status: 'skipped'; reason: 'invalid_payload' }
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
 * Find the ticket-screen click that launched this outbound call. An exact
 * Microsoft user match wins; without one we only accept a single unambiguous
 * intent for the number and time window. This avoids filing a call on the
 * wrong ticket when two technicians dial the same number near-simultaneously.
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
    if (exact.length > 0) return exact[0];

    // A lone intent from a user without a Microsoft account link is still
    // useful. Never fall back across a conflicting, known Teams identity.
    const unbound = eligible.filter((row) => !row.provider_user_id);
    return eligible.length === 1 && unbound.length === 1 ? unbound[0] : null;
  }

  return eligible.length === 1 ? eligible[0] : null;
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
    const zoom = call.provider === 'zoom-phone';
    if (zoom) {
      // Two first deliveries can race before a row exists to lock.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',
        [input.tenantId + ':zoom-phone:' + call.providerCallId]);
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

    const provisional = zoom && call.raw?.provisional === true;
    const wasProvisional = zoom && existing?.raw?.provisional === true;
    const finalized = wasProvisional && !provisional;
    const lockedMatch = existing?.match_status === 'resolved' || Boolean(existing?.ticket_id);
    // Never let a late recording replace a completed call. An audio delivery
    // can still supply the number missing from an early inline transcript.
    const enrichMedia = wasProvisional && provisional && !existing?.interaction_id
      && numberMatch.status === 'matched' && !lockedMatch;
    if (existing && !finalized && !enrichMedia) {
      if (!provisional) {
        await db.table('telephony_call_records')
          .where({ call_record_id: existing.call_record_id }).update(columns);
        if (zoom && existing.interaction_id && existing.match_status !== 'resolved') {
          await refreshCallInteraction({ trx, tenantId: input.tenantId, call, callerE164, calleeE164,
            contactId: existing.matched_contact_id, clientId: existing.matched_client_id }, existing);
        }
      }
      return {
        status: 'ingested' as const,
        callRecordId: existing.call_record_id,
        matchStatus: existing.match_status,
        interactionId: existing.interaction_id,
        created: false,
      };
    }

    let callIntent = !provisional && !lockedMatch && call.direction === 'outbound'
      ? await resolvePendingCallIntent({
          trx,
          tenantId: input.tenantId,
          provider: call.provider,
          providerUserId: call.organizerUserId ?? null,
          phoneNumberE164: counterpartyE164,
          startedAt: call.startedAt,
        })
      : null;

    if (callIntent?.client_id && !await isActiveCallClient(trx, input.tenantId, callIntent.client_id)) callIntent = null;

    const match: CallMatchResult = callIntent
      ? {
          status: 'matched',
          contactId: callIntent.contact_id,
          clientId: callIntent.client_id,
          candidates: [],
        }
      : numberMatch;

    const keepMatch = existing && (lockedMatch || (existing.interaction_id && match.status !== 'matched'));
    const attribution = keepMatch ? {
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
      ticket_id: callIntent?.ticket_id ?? null,
    };
    let callRecordId: string;
    if (existing) {
      callRecordId = existing.call_record_id;
      await db.table('telephony_call_records').where({ call_record_id: callRecordId })
        .update({ ...columns, ...attribution });
    } else {
      const [inserted] = await db.table('telephony_call_records')
        .insert({ ...columns, ...attribution, tenant: input.tenantId, created_at: trx.fn.now() })
        .returning('call_record_id');
      callRecordId = inserted.call_record_id;
    }

    let interactionId = existing?.interaction_id ?? null;
    if (attribution.match_status === 'matched') {
      const interaction = {
        trx, tenantId: input.tenantId, call, callerE164, calleeE164,
        contactId: attribution.matched_contact_id, clientId: attribution.matched_client_id,
        actingUserId: callIntent?.user_id ?? null, ticketId: attribution.ticket_id,
      };
      if (existing && interactionId) {
        await refreshCallInteraction(interaction, existing);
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
    if (existing && (finalized || interactionId !== existing.interaction_id)) {
      const media = await db.table('telephony_call_artifacts').where({ call_record_id: callRecordId })
        .whereNotNull('document_id').select('document_id', 'artifact_type');
      for (const row of media) {
        const link = async (entity_type: string, entity_id: string | null) => {
          if (!entity_id) return;
          const association = { document_id: row.document_id, entity_type, entity_id };
          if (await db.table('document_associations').where(association).first('association_id')) return;
          await db.table('document_associations').insert({
            tenant: input.tenantId, association_id: randomUUID(), ...association, created_at: trx.fn.now(),
          });
        };
        await link('interaction', interactionId);
        if (finalized && row.artifact_type === 'transcript') {
          await link('client', attribution.matched_client_id);
          await link('contact', attribution.matched_contact_id);
        }
      }
    }

    if (callIntent) {
      await db.table('telephony_call_intents')
        .where({ intent_id: callIntent.intent_id, status: 'pending' })
        .update({
          status: 'matched',
          call_record_id: callRecordId,
          matched_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        });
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
  const { createInteractionRecord } = await import('@alga-psa/clients/actions/interactionCreateHelper');
  const interaction = await createInteractionRecord({
    tenant: input.tenantId,
    trx: input.trx,
    interactionData: {
      type_id: typeId,
      user_id: userId,
      client_id: clientId,
      contact_name_id: input.contactId ?? undefined,
      ticket_id: input.ticketId ?? null,
      ...callInteractionDetails(input, await resolveCallJournal(input.trx, input.tenantId, input.call.provider)),
    } as any,
  });

  return interaction.interaction_id;
}

function callInteractionDetails(input: CreateCallInteractionInput, journal: Awaited<ReturnType<typeof resolveCallJournal>>) {
  const titleInput = {
    journal,
    direction: input.call.direction,
    callerNumberE164: input.callerE164,
    callerNumberRaw: input.call.callerNumber?.raw ?? null,
    calleeNumberE164: input.calleeE164,
    calleeNumberRaw: input.call.calleeNumber?.raw ?? null,
  };

  const start = input.call.startedAt ? new Date(input.call.startedAt) : null;
  const end = input.call.endedAt ? new Date(input.call.endedAt) : null;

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
    duration: typeof input.call.durationSeconds === 'number'
      ? Math.max(1, Math.round(input.call.durationSeconds / 60))
      : undefined,
  };
}

async function refreshCallInteraction(input: CreateCallInteractionInput, previous: TelephonyCallRecordRow) {
  const db = tenantDb(input.trx, input.tenantId);
  const journal = await resolveCallJournal(input.trx, input.tenantId, input.call.provider);
  const details = callInteractionDetails(input, journal);
  const current = await db.table('interactions').where({ interaction_id: previous.interaction_id }).first('title', 'notes');
  if (!current) return;
  // Preserve any technician edits to the generated text.
  const old = callInteractionDetails({
    ...input, callerE164: previous.caller_number_e164, calleeE164: previous.callee_number_e164,
    call: {
      provider: previous.provider, direction: previous.direction, durationSeconds: previous.duration_seconds,
      callerNumber: { raw: previous.caller_number_raw }, calleeNumber: { raw: previous.callee_number_raw },
    },
  }, journal);
  await db.table('interactions').where({ interaction_id: previous.interaction_id }).update({
    ...details,
    title: current.title === old.title ? details.title : current.title,
    notes: current.notes === old.notes ? details.notes : current.notes,
    ...(input.clientId && { client_id: input.clientId, contact_name_id: input.contactId }),
    ...(input.actingUserId && { user_id: input.actingUserId, ticket_id: input.ticketId }),
  });
}
