'use server';

/**
 * Server side of the incoming-call card (#alga-2026-0003510).
 *
 * The card is a floating surface on a page that may be anything, so every one
 * of these actions re-checks the ids the browser sends: tenant first, then the
 * agent's own client access. A card never widens what its agent may see.
 */

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import logger from '@alga-psa/core/logger';
import { createTenantKnex } from '@alga-psa/db';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { createIncomingCallLookups } from '@alga-psa/telephony/services/incomingCallPayload';
import { resolveAgentCallScope } from '@/lib/telephony/callPartyScope';
import { matchCallParty, resolveTenantPhoneCountryCode } from '@alga-psa/telephony';
import { normalizeToE164 } from '@alga-psa/telephony/lib/phoneNumbers';
import type {
  IncomingCallCandidate,
  IncomingCallClient,
  IncomingCallContact,
  IncomingCallInteraction,
  IncomingCallMatchStatus,
  IncomingCallTicket,
} from '@alga-psa/telephony/types';
import {
  getContactByContactNameId,
  updateContact,
} from '@alga-psa/clients/actions/contact-actions/contactActions';
import { addTicketCommentWithCache } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

export interface CallCardPartyResult {
  success: boolean;
  error?: string;
  /** Translation key for `error`, resolved by the action boundary. */
  messageKey?: string;
  matchStatus?: IncomingCallMatchStatus;
  contact?: IncomingCallContact | null;
  client?: IncomingCallClient | null;
  tickets?: IncomingCallTicket[];
  interactions?: IncomingCallInteraction[];
  candidates?: IncomingCallCandidate[];
}

function isClientPortalUser(user: { user_type?: string }): boolean {
  return user?.user_type === 'client';
}

/** A surface this principal has no business on at all; keyed like every other refusal. */
const accessDenied = () => ({
  success: false as const,
  error: 'Access denied',
  messageKey: 'common:errors.auth.accessDenied',
});

/**
 * A nested action's refusal with its own translation key kept: the contact and
 * comment paths key their messages, and dropping the key here would put the one
 * English sentence on an otherwise translated card.
 */
function nestedError(value: unknown): { error: string; messageKey?: string } {
  const keyed = value as { messageKey?: unknown };
  return {
    error: getErrorMessage(value),
    ...(typeof keyed?.messageKey === 'string' ? { messageKey: keyed.messageKey } : {}),
  };
}

/** The clients and boards this agent may read, resolved once per action. */
const agentScope = (knex: any, tenant: string, user: any) =>
  resolveAgentCallScope(knex, tenant, user, new RequestLocalAuthorizationCache());

/**
 * Re-loads the card for the party the agent picked (or searched for).
 *
 * This is the only way a card changes who it is about, so it is also where the
 * picked ids are verified: an id the agent could not open is refused outright
 * rather than quietly loading a blank card.
 */
export const resolveCallCardParty = withAuth(async (
  user,
  { tenant },
  input: {
    contactId?: string | null;
    clientId?: string | null;
    numberE164?: string | null;
    /** The call's claim, when one is already open: the pick belongs on it. */
    claimId?: string | null;
  },
): Promise<CallCardPartyResult> => {
  if (isClientPortalUser(user as any)) {
    return accessDenied();
  }
  const { knex } = await createTenantKnex();
  if (!(await hasPermission(user as any, 'contact', 'read', knex))) {
    return {
      success: false,
      error: 'You do not have permission to read contacts.',
      messageKey: 'msp/core:telephony.incomingCall.errors.noContactPermission',
    };
  }

  const scope = await agentScope(knex, tenant, user);
  const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenant);
  const lookups = createIncomingCallLookups({
    knex,
    tenantId: tenant,
    defaultCountryCode,
    matchCallParty,
    readableClientIds: scope.clientIds,
    readableBoardIds: scope.boardIds,
  });

  let contact: IncomingCallContact | null = null;
  let clientId = input.clientId ?? null;
  if (input.contactId) {
    const loaded = await lookups.loadContact(input.contactId);
    if (!loaded) {
      return {
        success: false,
        error: 'That contact is not available to you.',
        messageKey: 'msp/core:telephony.incomingCall.errors.contactUnavailable',
      };
    }
    const { clientId: contactClientId, ...rest } = loaded;
    contact = rest;
    clientId = clientId ?? contactClientId;
  }
  const client = clientId ? await lookups.loadClient(clientId) : null;
  if (clientId && !client) {
    return {
      success: false,
      error: 'That client is not available to you.',
      messageKey: 'msp/core:telephony.incomingCall.errors.clientUnavailable',
    };
  }
  if (!contact && !client) {
    return {
      success: false,
      error: 'Pick a contact or a client for this call.',
      messageKey: 'msp/core:telephony.incomingCall.errors.pickParty',
    };
  }

  let tickets: IncomingCallTicket[] = [];
  if (contact) tickets = await lookups.loadOpenTickets({ contactId: contact.id });
  if (tickets.length === 0 && client) tickets = await lookups.loadOpenTickets({ clientId: client.id });
  const interactions = contact ? await lookups.loadRecentInteractions(contact.id) : [];

  // The pick is the agent correcting who is on the phone, so it must reach the
  // journaled call: ingestion files the interaction to the claim's party. Only
  // a claim this agent already opened is touched — picking a caller is not
  // itself a promise to write a ticket, so it never opens one.
  if (input.claimId) {
    const telephony = await import('@alga-psa/telephony');
    const claim = await telephony.getCallTicketClaim(tenant, input.claimId, knex);
    if (claim && claim.user_id === (user as any).user_id && claim.status === 'pending') {
      await telephony.setCallTicketClaimParty({
        tenantId: tenant,
        claimId: claim.claim_id,
        contactId: contact?.id ?? null,
        clientId: client?.id ?? null,
        knex,
      });
    }
  }

  return {
    success: true,
    matchStatus: 'resolved',
    contact,
    client,
    tickets,
    interactions,
    candidates: [],
  };
});

/**
 * "Save this number to the contact" — an explicit choice, never a side effect
 * of answering a call. Goes through the contact update path so the phone-row
 * validation (and the default-number rule) is the same as the contact screen's.
 */
export const saveCallerNumberToContact = withAuth(async (
  user,
  { tenant },
  input: { contactId: string; phoneNumber: string },
): Promise<{ success: boolean; error?: string; messageKey?: string }> => {
  if (isClientPortalUser(user as any)) {
    return accessDenied();
  }
  const { knex } = await createTenantKnex();
  const scope = await agentScope(knex, tenant, user);

  const unavailable = {
    success: false as const,
    error: 'That contact is not available to you.',
    messageKey: 'msp/core:telephony.incomingCall.errors.contactUnavailable',
  };
  const contact = await getContactByContactNameId(input.contactId);
  if (!contact) {
    return unavailable;
  }
  if (scope.clientIds !== null && contact.client_id && !scope.clientIds.includes(contact.client_id)) {
    return unavailable;
  }

  const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenant);
  const normalized = normalizeToE164(input.phoneNumber, { defaultCountryCode });
  const phoneNumber = normalized ?? input.phoneNumber.trim();
  if (!phoneNumber) {
    return {
      success: false,
      error: 'That is not a phone number we can store.',
      messageKey: 'msp/core:telephony.incomingCall.errors.badNumber',
    };
  }

  const existing = contact.phone_numbers ?? [];
  const digits = (value: string) => value.replace(/\D+/g, '');
  if (existing.some((row) => digits(row.phone_number ?? '') === digits(phoneNumber))) {
    return { success: true };
  }

  const result = await updateContact({
    contact_name_id: input.contactId,
    phone_numbers: [
      ...existing.map((row) => ({
        contact_phone_number_id: row.contact_phone_number_id,
        phone_number: row.phone_number,
        extension: row.extension ?? null,
        canonical_type: row.canonical_type ?? null,
        custom_phone_type_id: row.custom_phone_type_id ?? null,
        is_default: row.is_default,
        display_order: row.display_order,
      })),
      {
        phone_number: phoneNumber,
        canonical_type: 'work',
        is_default: existing.length === 0,
        display_order: existing.length,
      },
    ] as any,
  } as any);

  if (isActionMessageError(result) || isActionPermissionError(result)) {
    return { success: false, ...nestedError(result) };
  }
  return { success: true };
});

/**
 * Links the live call to a ticket the agent chose, so the call's interaction
 * and the notes they typed land on that ticket. The claim is what carries the
 * link into ingestion, which is also what keeps the automatic ticket from
 * adding a second one for the same call.
 */
export const linkCallToTicket = withAuth(async (
  user,
  { tenant },
  input: {
    ticketId: string;
    provider: string;
    callId?: string | null;
    numberE164?: string | null;
    ringAt?: string | null;
    notes?: string | null;
  },
): Promise<{ success: boolean; error?: string; messageKey?: string; claimId?: string }> => {
  if (isClientPortalUser(user as any)) {
    return accessDenied();
  }
  const { knex } = await createTenantKnex();

  // Linking writes to the ticket: the call's ledger row is stamped with it and
  // the call's interaction is re-pointed onto it. Those are the same two writes
  // the call list's own link path demands `ticket:update` for, so reading the
  // ticket the card offered is not enough to file a call on it.
  if (!(await hasPermission(user as any, 'ticket', 'update', knex))) {
    return {
      success: false,
      error: 'You do not have permission to update tickets.',
      messageKey: 'msp/core:telephony.incomingCall.errors.noTicketUpdatePermission',
    };
  }

  let ticket;
  try {
    ticket = await authorizeTicketRecordAccess({
      trx: knex,
      tenant,
      user: user as any,
      ticketId: input.ticketId,
      action: 'update',
    });
  } catch (error) {
    // Whatever the authorization path refused for, the agent's answer is the
    // same one sentence — and a translated one: the raw reason goes to the log,
    // not onto a page in somebody else's language.
    logger.warn('[Telephony] A ticket could not be opened for a call link', {
      tenant,
      ticketId: input.ticketId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      success: false,
      error: 'That ticket is not available to you.',
      messageKey: 'msp/core:telephony.incomingCall.errors.ticketUnavailable',
    };
  }

  const telephony = await import('@alga-psa/telephony');
  // A card with no provider (or one we do not know) claims as the softphone
  // link does, so the claim still finds the call whichever PBX journals it.
  const provider = input.provider || telephony.MANUAL_CALL_PROVIDER;
  const ringAt = input.ringAt ?? null;

  // The journaled call, looked for *before* anything is written, and with the
  // same facts the claim below will carry — so the row this refuses over and
  // the row it later stamps can never be two different rows. Found through the
  // shared claim rule, so an older unticketed call from the same number is
  // never re-pointed at this one's ticket.
  const record = await telephony.findCallRecordForClaim({
    knex,
    tenantId: tenant,
    claim: {
      provider,
      provider_call_id: input.callId ?? null,
      phone_number_e164: input.numberE164 ?? null,
      ring_at: ringAt,
      created_at: new Date().toISOString(),
    },
  });

  // Once the hangup has journaled the call, its interaction belongs to the
  // client the call was attributed to. Linking it to another client's ticket
  // would leave that interaction hanging on a ticket its own client cannot
  // reach — and hide the call from everyone who can open the ticket. The same
  // boundary the call list's own "link to ticket" keeps. A Zoom Phone call still
  // to be journaled is held to the client its number matches.
  const otherClient = record
    ? Boolean(record.matched_client_id && ticket.client_id && record.matched_client_id !== ticket.client_id)
    : await telephony.claimClientConflictsWithNumber({
        knex,
        tenantId: tenant,
        provider,
        phoneNumberE164: input.numberE164 ?? null,
        clientId: ticket.client_id ?? null,
      });
  if (otherClient) {
    return {
      success: false,
      error: 'That ticket does not belong to the client this call is attributed to.',
      messageKey: 'msp/core:telephony.incomingCall.errors.ticketOtherClient',
    };
  }

  const claim = await telephony.openCallTicketClaim({
    tenantId: tenant,
    provider,
    providerCallId: input.callId ?? null,
    phoneNumberE164: input.numberE164 ?? null,
    userId: (user as any).user_id,
    clientId: ticket.client_id ?? null,
    contactId: ticket.contact_name_id ?? null,
    ringAt,
    knex,
  });
  await telephony.settleCallTicketClaim({
    tenantId: tenant,
    claimId: claim.claim_id,
    ticketId: input.ticketId,
    knex,
  });

  // The call is already journaled: point that row (and its interaction) at the
  // ticket too, without ever overwriting a ticket the automatic path won.
  if (record?.call_record_id) {
    const attached = await telephony.attachClaimTicketToCall({
      tenantId: tenant,
      callRecordId: record.call_record_id,
      ticketId: input.ticketId,
      knex,
    });
    // The ticket or the call changed clients since the check above.
    if (attached.refused) {
      return {
        success: false,
        error: 'That ticket does not belong to the client this call is attributed to.',
        messageKey: 'msp/core:telephony.incomingCall.errors.ticketOtherClient',
      };
    }
  }

  const notes = (input.notes ?? '').trim();
  if (notes) {
    const comment = await addTicketCommentWithCache(input.ticketId, notes, true, false);
    if (isActionMessageError(comment) || isActionPermissionError(comment)) {
      // The link is done; say that the notes did not make it so the agent can
      // copy them rather than lose them.
      logger.warn('[Telephony] Call linked to a ticket but the notes were refused', {
        tenant,
        ticketId: input.ticketId,
      });
      return { success: false, ...nestedError(comment), claimId: claim.claim_id };
    }
  }

  return { success: true, claimId: claim.claim_id };
});
