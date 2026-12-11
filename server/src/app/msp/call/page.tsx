import React from 'react';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getSession } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { resolveReadableScope } from '@alga-psa/authorization';
import { getTicketFormData } from '@alga-psa/tickets/actions/ticketFormActions';
import { matchCallParty, resolveTenantPhoneCountryCode } from '@alga-psa/telephony';
import { normalizeToE164 } from '@alga-psa/telephony/lib/phoneNumbers';
import {
  parseQuickCallDirection,
  parseQuickCallNumber,
} from '@alga-psa/telephony/lib/quickCallRoute';
import { createIncomingCallLookups } from '@alga-psa/telephony/services/incomingCallPayload';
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
  return { title: t('telephony.quickCall.heading', { defaultValue: 'Log a call' }) };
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

  let contact = match.status === 'matched' && match.contactId ? await lookups.loadContact(match.contactId) : null;
  let clientId = contact?.clientId ?? (match.status === 'matched' ? match.clientId : null);
  let client = clientId ? await lookups.loadClient(clientId) : null;
  if (clientId && !client) {
    // The caller matches a client this technician may not see: do not name it.
    contact = null;
    clientId = null;
    client = null;
  }
  const candidates: IncomingCallCandidate[] =
    match.status === 'ambiguous' ? await lookups.loadCandidates(match.candidates) : [];

  const explicitContactId = first(params.contactId);
  const explicitClientId = first(params.clientId);
  if (!contact && explicitContactId) {
    const loaded = await lookups.loadContact(explicitContactId);
    if (loaded) {
      contact = loaded;
      clientId = loaded.clientId;
      client = clientId ? await lookups.loadClient(clientId) : null;
    }
  }
  if (!client && !contact && explicitClientId) {
    client = await lookups.loadClient(explicitClientId);
    clientId = client?.id ?? null;
  }

  // Not resolved to one party: the technician picks before anything is written.
  if (!client) {
    return (
      <QuickCallPartyPicker
        number={parsed.number}
        numberReason={parsed.reason}
        callId={callId}
        provider={provider}
        direction={direction}
        candidates={candidates}
        ambiguous={match.status === 'ambiguous'}
        restricted={match.status === 'matched' || (match.status === 'ambiguous' && candidates.length === 0)}
      />
    );
  }

  const [formData, closedStatus] = await Promise.all([
    getTicketFormData(client.id),
    tenantDb(knex, tenant)
      .table('statuses')
      .where({ status_type: 'ticket', is_closed: true })
      .orderBy('order_number', 'asc')
      .first('status_id'),
  ]);

  return (
    <QuickCallTicketForm
      prefill={{
        provider,
        callId,
        number: parsed.number,
        numberE164,
        direction,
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
      closedStatusId={closedStatus?.status_id ?? null}
    />
  );
}

export const dynamic = 'force-dynamic';
