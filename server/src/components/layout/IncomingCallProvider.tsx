'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { isEnterprise } from '@alga-psa/core/features';
import { useInternalNotifications } from '@alga-psa/notifications/hooks/useInternalNotifications';
import { IncomingCallCard, incomingCallIdPrefix } from '@alga-psa/telephony/components';
import type { CallCardSearchHit } from '@alga-psa/telephony/components';
import { buildCreateContactHref } from '@alga-psa/clients/lib/createContactRoute';
import { buildQuickCallHref } from '@alga-psa/telephony/lib/quickCallRoute';
import type { IncomingCallCardEntry } from '@alga-psa/telephony/lib/incomingCallCard';
import type { IncomingCallPayload } from '@alga-psa/telephony/types';
import { answerThreecxCall } from '@alga-psa/integrations/actions/integrations/telephonyActions';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { searchAppTypeaheadAction } from '@/lib/actions/searchActions';
import {
  linkCallToTicket,
  resolveCallCardParty,
  saveCallerNumberToContact,
} from '@/lib/actions/callCardActions';
import { CallInteractionDialog } from './CallInteractionDialog';

/** Card search: the app's own permission-scoped typeahead, narrowed to what a call needs. */
const CARD_SEARCH_TYPES = ['contact', 'client', 'ticket'] as const;

function IncomingCallSurface({ tenant, userId }: { tenant: string; userId: string }) {
  const router = useRouter();
  const { toast } = useToast();
  const { t } = useTranslation('msp/core');
  // Shares the bell's socket and token (notificationSignalTransport); enableInbox: false keeps this
  // instance from also doubling the inbox reads. This surface is the one that renders the cards, so
  // it is also the only instance in the tab that stores them (ownsCallCards) — the bell hears the
  // same ring but holds no notes, and must never write its copy over this one.
  const {
    incomingCalls,
    dismissIncomingCall,
    setIncomingCallNotes,
    setIncomingCallCollapsed,
    touchIncomingCall,
    patchIncomingCallEntry,
  } = useInternalNotifications({
    tenant,
    userId,
    limit: 1,
    enablePolling: false,
    enableInbox: false,
    ownsCallCards: true,
  });
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [openInteractionId, setOpenInteractionId] = React.useState<string | null>(null);

  /**
   * The quick call screen owns the ticket, the time entry and the claim that
   * keeps the automatic ticket from duplicating it. The card stays up while
   * the technician fills it in: navigating away from a live call is exactly
   * what the old card could not survive.
   */
  const openNewTicket = React.useCallback(
    (entry: IncomingCallCardEntry) => {
      // Writing the ticket is working the call: the wrap-up window starts again
      // from this click, so a form that takes a while to fill does not have the
      // card swept out from under it ten minutes after the hangup.
      touchIncomingCall(entry.key);
      router.push(
        buildQuickCallHref({
          number: entry.call.numberE164 ?? entry.call.number ?? null,
          callId: entry.call.callId,
          provider: entry.call.provider ?? null,
          direction: 'inbound',
          // The call's own ring time, not the moment this screen opened: the
          // claim is matched to the journaled call by number *and* ring time
          // for every provider whose ledger id differs from the card's, and a
          // technician may click this ten minutes into the conversation.
          ringAt: entry.receivedAt,
          contactId: entry.call.contact?.id ?? null,
          clientId: entry.call.client?.id ?? null,
          // This click is the technician saying they are writing this ticket,
          // so the screen claims the call the moment it opens.
          claim: true,
        }),
      );
    },
    [router, touchIncomingCall],
  );

  const openCreateContact = React.useCallback(
    (call: IncomingCallPayload) => {
      router.push(
        buildCreateContactHref({
          clientId: call.client?.id,
          phone: call.numberE164 ?? call.number ?? undefined,
        }),
      );
    },
    [router],
  );

  const answer = React.useCallback(
    async (call: IncomingCallPayload) => {
      // The PBX's Connected event switches the card to its in-call state; on
      // failure it stays as it was.
      const result = await answerThreecxCall({ dn: call.dn, participantId: call.participantId }).catch(
        (error: unknown) => ({ success: false, message: error instanceof Error ? error.message : String(error) }),
      );
      if (!result.success) {
        toast({
          variant: 'destructive',
          title: t('telephony.incomingCall.answerFailed', { defaultValue: 'The PBX could not answer the call' }),
          description: result.message,
        });
      }
    },
    [t, toast],
  );

  const search = React.useCallback(async (query: string): Promise<CallCardSearchHit[]> => {
    try {
      const result = await searchAppTypeaheadAction({ query, types: [...CARD_SEARCH_TYPES] });
      return result.results
        .filter((row): row is typeof row & { type: (typeof CARD_SEARCH_TYPES)[number] } =>
          (CARD_SEARCH_TYPES as readonly string[]).includes(row.type))
        .map((row) => ({
          type: row.type,
          id: row.id,
          title: row.title,
          subtitle: row.subtitle,
          parentId: row.parentId,
        }));
    } catch {
      // A failed search must not take the card down mid-call.
      return [];
    }
  }, []);

  /**
   * Picking a party re-loads the card for them on the server, so the ids the
   * browser sent are re-checked against this agent's access before anything is
   * shown — and the choice is what a ticket made from this card will carry.
   */
  const pickParty = React.useCallback(
    async (entry: IncomingCallCardEntry, party: { contactId?: string | null; clientId?: string | null }) => {
      setBusyKey(entry.key);
      try {
        const result = await resolveCallCardParty({
          contactId: party.contactId ?? null,
          clientId: party.clientId ?? null,
          numberE164: entry.call.numberE164 ?? null,
          // A claim already open for this call carries the pick into the
          // journal, so the call is filed on the party the agent chose.
          claimId: entry.claimId ?? null,
        });
        if (!result.success) {
          toast({
            variant: 'destructive',
            title: t('telephony.incomingCall.pickPartyFailed', { defaultValue: 'That record could not be opened' }),
            description: result.error,
          });
          return;
        }
        patchIncomingCallEntry(entry.key, {
          call: {
            ...entry.call,
            matchStatus: result.matchStatus,
            contact: result.contact ?? null,
            client: result.client ?? null,
            tickets: result.tickets ?? [],
            interactions: result.interactions ?? [],
            candidates: [],
            partyPickedBy: 'agent',
          },
        });
      } finally {
        setBusyKey(null);
      }
    },
    [patchIncomingCallEntry, t, toast],
  );

  const linkTicket = React.useCallback(
    async (entry: IncomingCallCardEntry, ticketId: string) => {
      setBusyKey(entry.key);
      // Logging the call on a ticket is working the call too, and the refusal
      // path has to keep the card up long enough to read the reason.
      touchIncomingCall(entry.key);
      try {
        const result = await linkCallToTicket({
          ticketId,
          provider: entry.call.provider ?? '',
          callId: entry.call.callId,
          numberE164: entry.call.numberE164 ?? null,
          ringAt: entry.receivedAt,
          notes: entry.notes,
        });
        if (!result.success) {
          toast({
            variant: 'destructive',
            title: t('telephony.incomingCall.linkFailed', { defaultValue: 'The call could not be logged there' }),
            description: result.error,
          });
          return;
        }
        // The notes are on the ticket now, so they are safe to clear and the
        // claim is remembered: the automatic ticket will not add a second one.
        patchIncomingCallEntry(entry.key, { claimId: result.claimId ?? null, notes: '' });
        toast({
          title: t('telephony.incomingCall.linked', { defaultValue: 'Call logged on the ticket' }),
        });
      } finally {
        setBusyKey(null);
      }
    },
    [patchIncomingCallEntry, t, toast, touchIncomingCall],
  );

  const saveNumber = React.useCallback(
    async (entry: IncomingCallCardEntry) => {
      const contactId = entry.call.contact?.id;
      const phoneNumber = entry.call.numberE164 ?? entry.call.number;
      if (!contactId || !phoneNumber) return;
      setBusyKey(entry.key);
      try {
        const result = await saveCallerNumberToContact({ contactId, phoneNumber });
        if (!result.success) {
          toast({
            variant: 'destructive',
            title: t('telephony.incomingCall.saveNumberFailed', { defaultValue: 'That number could not be saved' }),
            description: result.error,
          });
          return;
        }
        patchIncomingCallEntry(entry.key, {
          call: { ...entry.call, contact: { ...entry.call.contact!, phone: phoneNumber } },
        });
        toast({ title: t('telephony.incomingCall.numberSaved', { defaultValue: 'Number saved to the contact' }) });
      } finally {
        setBusyKey(null);
      }
    },
    [patchIncomingCallEntry, t, toast],
  );

  if (incomingCalls.length === 0) {
    return <CallInteractionDialog interactionId={openInteractionId} onClose={() => setOpenInteractionId(null)} />;
  }

  return (
    <>
      <div className="pointer-events-none fixed bottom-4 right-4 z-[1000000] flex flex-col items-end gap-board-card">
        {incomingCalls.map((entry, index) => (
          <IncomingCallCard
            key={entry.key}
            entry={entry}
            idPrefix={index === 0 ? 'incoming-call' : incomingCallIdPrefix(entry.call.callId)}
            busy={busyKey === entry.key}
            onDismiss={dismissIncomingCall}
            onNotesChange={setIncomingCallNotes}
            onToggleCollapsed={setIncomingCallCollapsed}
            onNewTicket={openNewTicket}
            onCreateContact={openCreateContact}
            onAnswer={answer}
            onSearch={search}
            onPickParty={pickParty}
            onLinkTicket={linkTicket}
            onSaveNumberToContact={saveNumber}
            onOpenInteraction={setOpenInteractionId}
          />
        ))}
      </div>
      <CallInteractionDialog interactionId={openInteractionId} onClose={() => setOpenInteractionId(null)} />
    </>
  );
}

/**
 * Mounts the incoming-call card for the signed-in agent. Enterprise-only: CE
 * never opens the notification socket for it. The /msp/call softphone link is
 * deliberately *not* behind this gate — it needs no phone provider at all.
 */
export function IncomingCallProvider({
  tenant,
  userId,
  children,
}: {
  tenant: string | null | undefined;
  userId: string | null | undefined;
  children: React.ReactNode;
}) {

  return (
    <>
      {children}
      {isEnterprise && tenant && userId && <IncomingCallSurface tenant={tenant} userId={userId} />}
    </>
  );
}

export default IncomingCallProvider;
