import React from 'react';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getSession } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex } from '@alga-psa/db';
import { resolveReadableScope } from '@alga-psa/authorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { getTicketFormData } from '@alga-psa/tickets/actions/ticketFormActions';
import {
  fetchServicesForTimeEntry,
  resolveDefaultTicketTimeEntryService,
} from '@alga-psa/scheduling/actions/timeEntryActions';
import { resolveTimeEntryMode, serviceRequiredForTimeEntry } from '@alga-psa/scheduling/lib/timeEntryMode';
import { matchCallParty, resolveTenantPhoneCountryCode } from '@alga-psa/telephony';
import { normalizeToE164 } from '@alga-psa/telephony/lib/phoneNumbers';
import {
  parseQuickCallDirection,
  parseQuickCallNumber,
  parseQuickCallRingAt,
  quickCallClaimsOnOpen,
} from '@alga-psa/telephony/lib/quickCallRoute';
import {
  createIncomingCallLookups,
  resolveQuickCallParty,
} from '@alga-psa/telephony/services/incomingCallPayload';
import type { IncomingCallCandidate } from '@alga-psa/telephony/types';
import { QuickCallTicketForm } from '@/components/telephony/QuickCallTicketForm';
import { QuickCallPartyPicker } from '@/components/telephony/QuickCallPartyPicker';

/**
 * The softphone link: `/msp/call?number=+15551234567` (optional `callId`,
 * `direction`, `provider`).
 *
 * Any softphone that can open a URL on pickup lands the technician here with
 * the caller already resolved. Sign-in is enforced by the middleware and the
 * msp layout, which preserve the link as the callback, so the technician comes
 * straight back to this call after logging in.
 *
 * This is a GET, so it only ever reads: it resolves the number and prefills the
 * quick form. Nothing is created until the technician saves.
 */

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'msp/core');
  return { title: t('telephony.quickCall.heading', { defaultValue: 'Log this call' }) };
}

export default async function QuickCallPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const first = (value: string | string[] | undefined): string | null =>
    Array.isArray(value) ? value[0] ?? null : value ?? null;

  const { t } = await getServerTranslation(undefined, 'msp/core');
  const parsed = parseQuickCallNumber(first(params.number));
  const direction = parseQuickCallDirection(first(params.direction));
  const callId = first(params.callId);
  const provider = first(params.provider);
  // The call's ring time, when whoever opened the link knows it (the card
  // always does). It is what matches the claim to the journaled call, so a
  // screen opened well into the conversation still suppresses the automatic
  // ticket; a missing or absurd value falls back to "now" at claim time.
  const ringAt = parseQuickCallRingAt(first(params.ringAt));

  const session = await getSession();
  const user = session?.user;
  if (!user?.tenant || !user.id) {
    // The layout redirects an anonymous visitor to sign-in; this is only the
    // belt-and-braces path for a session that vanished mid-render.
    return (
      <p id="quick-call-no-session" className="p-6 text-sm">
        {t('telephony.quickCall.signInRequired', { defaultValue: 'Sign in to log this call.' })}
      </p>
    );
  }
  const tenant = user.tenant;

  const { knex } = await createTenantKnex(tenant);
  const [canCreateTicket, canLogTime] = await Promise.all([
    hasPermission(user as any, 'ticket', 'create', knex),
    hasPermission(user as any, 'time_entry', 'create', knex),
  ]);
  if (!canCreateTicket) {
    return (
      <p id="quick-call-forbidden" className="p-6 text-sm">
        {t('telephony.quickCall.noTicketPermission', {
          defaultValue: 'You do not have permission to create tickets.',
        })}
      </p>
    );
  }

  const scope = await resolveReadableScope(knex, {
    tenant,
    user: user as any,
    clientResources: ['contact', 'client', 'ticket', 'interaction'],
    boardResource: 'ticket',
  });
  const sets = Object.values(scope.clientIdsByResource).filter((ids): ids is string[] => ids !== null);
  const readableClientIds = sets.length === 0
    ? null
    : sets.reduce((narrowest, ids) => (ids.length < narrowest.length ? ids : narrowest), sets[0]);

  const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenant);
  const numberE164 = parsed.number ? normalizeToE164(parsed.number, { defaultCountryCode }) : null;
  const lookups = createIncomingCallLookups({
    knex,
    tenantId: tenant,
    defaultCountryCode,
    matchCallParty,
    readableClientIds,
    readableBoardIds: scope.boardIds,
  });

  const match = parsed.number
    ? await matchCallParty({ knex, tenantId: tenant, phoneNumber: numberE164 ?? parsed.number, defaultCountryCode })
    : { status: 'unmatched' as const, contactId: null, clientId: null, candidates: [] };

  const candidates: IncomingCallCandidate[] =
    match.status === 'ambiguous' ? await lookups.loadCandidates(match.candidates) : [];

  // The ids the card hands over are the technician's own answer to "who is
  // calling", so they beat the number match — see resolveQuickCallParty. Both
  // are loaded through the scoped lookups, so a crafted link names nothing
  // this technician could not open.
  const explicitContactId = first(params.contactId);
  const explicitClientId = first(params.clientId);
  const { contact, client, outcome } = await resolveQuickCallParty({
    lookups,
    match,
    explicitContactId,
    explicitClientId,
  });

  // Not resolved to one party: the technician picks before anything is written.
  if (!client) {
    return (
      <QuickCallPartyPicker
        number={parsed.number}
        numberReason={parsed.reason}
        callId={callId}
        provider={provider}
        direction={direction}
        ringAt={ringAt}
        candidates={candidates}
        ambiguous={match.status === 'ambiguous'}
        // Said by the resolver, not guessed at from the link: a caller out of
        // this technician's reach and a caller whose contact simply has no
        // client are different things to be told.
        restricted={
          outcome === 'restricted'
          // Every candidate filtered away: the number does belong to somebody,
          // and none of them are this technician's to see.
          || (match.status === 'ambiguous' && candidates.length === 0)
        }
        knownContact={
          outcome === 'clientless' && contact
            ? { id: contact.id, name: contact.name }
            : null
        }
      />
    );
  }

  const formData = await getTicketFormData(client.id);
  // The time entry needs a service wherever time is billable, and the quick
  // screen resolves it exactly as the ticket's own time dialog does: the
  // client's configured default, then the tenant's, validated against the
  // hourly catalog. A seat technician's time is operational and carries none.
  const time = canLogTime
    ? await resolveQuickCallTimeOptions({ knex, tenant, user, clientId: client.id })
    : { services: [], defaultServiceId: null, serviceRequired: false };

  return (
    <QuickCallTicketForm
      prefill={{
        provider,
        callId,
        number: parsed.number,
        numberE164,
        direction,
        ringAt,
        callerName: contact?.name ?? null,
        clientId: client.id,
        clientName: client.name,
        contactId: contact?.id ?? null,
        contactName: contact?.name ?? null,
        notes: '',
        // The link carries no talk time: nothing has happened yet.
        talkMinutes: null,
      }}
      formData={formData}
      tenant={tenant}
      currentUserId={user.id}
      canLogTime={canLogTime}
      timeServices={time.services}
      defaultTimeServiceId={time.defaultServiceId}
      timeServiceRequired={time.serviceRequired}
      claimOnOpen={quickCallClaimsOnOpen(first(params.claim))}
    />
  );
}

/**
 * The hourly services and the default one, plus whether a service is required
 * at all. Read-only, like everything else this route does.
 */
async function resolveQuickCallTimeOptions(input: {
  knex: any;
  tenant: string;
  user: { id: string };
  clientId: string;
}): Promise<{
  services: Array<{ id: string; name: string }>;
  defaultServiceId: string | null;
  serviceRequired: boolean;
}> {
  const empty = { services: [], defaultServiceId: null, serviceRequired: false };
  try {
    const mode = await resolveTimeEntryMode(
      input.knex,
      input.tenant,
      input.user.id,
      new RequestLocalAuthorizationCache(),
    );
    // A seat technician's entry is operational: a commercial field on it is
    // refused by the write core, so the picker is not offered either.
    if (!serviceRequiredForTimeEntry({ participates: mode === 'operational', mode })) {
      return empty;
    }
    const [services, resolved] = await Promise.all([
      fetchServicesForTimeEntry('ticket'),
      resolveDefaultTicketTimeEntryService({ clientId: input.clientId }),
    ]);
    const offered = Array.isArray(services)
      ? services.map((service) => ({ id: service.id, name: service.name }))
      : [];
    const defaultServiceId =
      resolved && typeof resolved === 'object' && 'serviceId' in resolved ? resolved.serviceId ?? null : null;
    return {
      services: offered,
      defaultServiceId: offered.some((service) => service.id === defaultServiceId) ? defaultServiceId : null,
      serviceRequired: true,
    };
  } catch {
    // The ticket matters more than the time entry: a failure here leaves the
    // form without the time section's service, never without the form.
    return empty;
  }
}

export const dynamic = 'force-dynamic';
