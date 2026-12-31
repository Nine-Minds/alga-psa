'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronUp, Phone, PhoneOff, X } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Card } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IncomingCallCandidate, IncomingCallPayload } from '../types/incomingCall';
import {
  incomingCallElapsedMs,
  incomingCallTimedOut,
  type IncomingCallCardEntry,
} from '../lib/incomingCallCard';

export const INCOMING_CALL_AUTO_CLOSE_MS = 60_000;

/** One hit from the card's search box: a contact, a client or a ticket. */
export interface CallCardSearchHit {
  type: 'contact' | 'client' | 'ticket';
  id: string;
  title: string;
  subtitle?: string;
  /** The ticket's client, so picking one can reload the card for that client. */
  parentId?: string;
}

export type CallCardSearch = (query: string) => Promise<CallCardSearchHit[]>;

export interface IncomingCallCardProps {
  entry: IncomingCallCardEntry;
  onDismiss: (key: string) => void;
  onNotesChange: (key: string, notes: string) => void;
  onToggleCollapsed: (key: string, collapsed: boolean) => void;
  onNewTicket: (entry: IncomingCallCardEntry) => void;
  onCreateContact: (call: IncomingCallPayload) => void;
  /** Present only when the PBX can answer on this extension. */
  onAnswer?: (call: IncomingCallPayload) => void;
  /** Picking a party re-loads the card (and is what the journaled call links to). */
  onPickParty?: (entry: IncomingCallCardEntry, party: { contactId?: string | null; clientId?: string | null }) => void;
  /** Contacts, clients and tickets, through the agent's own permission-scoped search. */
  onSearch?: CallCardSearch;
  onLinkTicket?: (entry: IncomingCallCardEntry, ticketId: string) => void;
  onSaveNumberToContact?: (entry: IncomingCallCardEntry) => void;
  /** Opens one of the recent interactions. */
  onOpenInteraction?: (interactionId: string) => void;
  /** Set while a card action is in flight, so buttons cannot be double-fired. */
  busy?: boolean;
  /**
   * Distinguishes the ids of a second, stacked card. The first card keeps the
   * bare `incoming-call-*` ids every other surface already targets.
   */
  idPrefix?: string;
  autoCloseMs?: number;
}

function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Ids stay kebab-case whatever the PBX put in the call id. */
export function incomingCallIdPrefix(callId: string): string {
  const slug = callId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug ? `incoming-call-${slug}` : 'incoming-call';
}

/**
 * Floating, non-modal call surface. It appears while an extension rings and —
 * unlike the ring-only card it replaces — stays through the conversation with a
 * running timer and a notes field, then through wrap-up until the agent closes
 * it. Rendered above the toaster (z 999999) so no overlay hides it.
 */
export function IncomingCallCard({
  entry,
  onDismiss,
  onNotesChange,
  onToggleCollapsed,
  onNewTicket,
  onCreateContact,
  onAnswer,
  onPickParty,
  onSearch,
  onLinkTicket,
  onSaveNumberToContact,
  onOpenInteraction,
  busy = false,
  idPrefix = 'incoming-call',
  autoCloseMs = INCOMING_CALL_AUTO_CLOSE_MS,
}: IncomingCallCardProps) {
  const call = entry.call;
  const canAnswer = entry.state === 'ringing' && call.directControl === true && Boolean(onAnswer);
  const { t } = useTranslation('msp/core');
  const { formatDate } = useFormatters();
  const [now, setNow] = useState(() => Date.now());
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<CallCardSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  // Only a pure ring times itself out. A call in progress or in wrap-up is the
  // agent's to close: a timer must never take their notes away.
  useEffect(() => {
    if (entry.state !== 'ringing') return undefined;
    const timer = setTimeout(() => onDismiss(entry.key), autoCloseMs);
    return () => clearTimeout(timer);
    // A new call (keyed by key) restarts the countdown; a re-rendered handler must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.key, entry.state, autoCloseMs]);

  useEffect(() => {
    if (entry.state !== 'connected') return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [entry.state]);

  const elapsedMs = useMemo(() => incomingCallElapsedMs(entry, now), [entry, now]);
  const timedOut = incomingCallTimedOut(entry, now);

  const contact = call.contact ?? null;
  const client = call.client ?? null;
  const tickets = call.tickets ?? [];
  const interactions = call.interactions ?? [];
  const callerName = call.callerName || contact?.name || null;
  const restricted = call.matchStatus === 'restricted';
  const live = entry.state !== 'ringing';
  const hasNotes = entry.notes.trim().length > 0;
  // A call whose `ended` never arrived sits at the timer's ceiling. Nobody is on
  // that line four hours later, so the card reads as finished rather than
  // claiming the agent is still talking (plan D).
  const finished = entry.state === 'wrapUp' || timedOut;

  const stateLabel =
    entry.state === 'ringing'
      ? t('telephony.incomingCall.title', { defaultValue: 'Incoming call' })
      : finished
        ? t('telephony.incomingCall.callEnded', { defaultValue: 'Call ended' })
        : t('telephony.incomingCall.onCall', { defaultValue: 'On call' });

  const digitsOf = (value: string | null | undefined) => (value ?? '').replace(/\D+/g, '');
  const callDigits = digitsOf(call.numberE164 ?? call.number);
  const contactHasThisNumber = Boolean(contact?.phone) && digitsOf(contact?.phone) === callDigits;
  const candidates = call.candidates ?? [];
  const ambiguous = call.matchStatus === 'ambiguous' && candidates.length > 0;
  // Up front when nobody (or nobody certain) is on the other end; tucked behind
  // a link when the caller is already recognised.
  const searchUpFront = !contact && !client;
  const showSearch = Boolean(onSearch) && (searchUpFront || restricted || ambiguous || searchOpen);

  const runSearch = async (next: string) => {
    setQuery(next);
    if (!onSearch || next.trim().length < 2) {
      setHits([]);
      return;
    }
    setSearching(true);
    try {
      setHits(await onSearch(next.trim()));
    } catch {
      setHits([]);
    } finally {
      setSearching(false);
    }
  };

  const pickHit = (hit: CallCardSearchHit) => {
    if (hit.type === 'ticket') {
      onLinkTicket?.(entry, hit.id);
      return;
    }
    onPickParty?.(entry, hit.type === 'contact' ? { contactId: hit.id } : { clientId: hit.id });
  };

  const candidateLabel = (candidate: IncomingCallCandidate): string =>
    [candidate.contactName, candidate.clientName].filter(Boolean).join(' · ')
      || t('telephony.incomingCall.unnamedCandidate', { defaultValue: 'Unnamed record' });

  const requestClose = () => {
    if (hasNotes && !confirmingClose) {
      setConfirmingClose(true);
      // The warning lives in the card's body. A collapsed card must open to
      // show it, or the second click on the header's X would discard typed
      // notes with nothing shown and nothing announced.
      if (entry.collapsed) onToggleCollapsed(entry.key, false);
      return;
    }
    onDismiss(entry.key);
  };

  const bodyId = `${idPrefix}-body`;

  return (
    <Card
      id={`${idPrefix}-card`}
      role="region"
      aria-label={`${stateLabel}: ${callerName ?? call.number ?? ''}`}
      className="pointer-events-auto w-[calc(100vw-2rem)] max-w-sm p-card shadow-xl"
    >
      {/* The announcement is its own small live region: a live region around
          the whole card would re-read every field each second the timer ticks. */}
      <p id={`${idPrefix}-announcement`} role="status" className="sr-only">
        {`${stateLabel}: ${callerName ?? call.number ?? ''}`}
      </p>
      <div className="flex items-start gap-toolbar">
        <span
          className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white ${
            finished
              ? 'bg-[rgb(var(--color-text-400))]'
              : 'bg-[rgb(var(--color-primary-500))]'
          }`}
        >
          {finished ? (
            <PhoneOff className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Phone className="h-4 w-4" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-toolbar text-xs uppercase tracking-wide text-[rgb(var(--color-text-500))]">
            <span>{stateLabel}</span>
            {live && (
              <span id={`${idPrefix}-timer`} className="font-mono normal-case tabular-nums">
                {formatElapsed(elapsedMs)}
                {timedOut ? '+' : ''}
              </span>
            )}
          </p>
          <p id={`${idPrefix}-caller-name`} className="truncate text-base font-semibold text-[rgb(var(--color-text-900))]">
            {restricted
              ? t('telephony.incomingCall.restrictedCaller', { defaultValue: 'Caller cannot be shown' })
              : (callerName ?? t('telephony.incomingCall.unknownCaller', { defaultValue: 'Unknown caller' }))}
          </p>
          <p id={`${idPrefix}-number`} className="text-sm text-[rgb(var(--color-text-700))]">
            {call.number || call.numberE164 || t('telephony.incomingCall.noNumber', { defaultValue: 'No caller ID' })}
          </p>
          {client && !restricted && (
            <p id={`${idPrefix}-client-name`} className="truncate text-sm text-[rgb(var(--color-text-700))]">
              {client.name}
            </p>
          )}
          <p id={`${idPrefix}-extension`} className="text-xs text-[rgb(var(--color-text-500))]">
            {t('telephony.incomingCall.extension', { defaultValue: 'Ringing extension {{dn}}', dn: call.dn })}
          </p>
        </div>
        <Button
          id={`${idPrefix}-collapse`}
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0"
          aria-expanded={!entry.collapsed}
          aria-controls={bodyId}
          aria-label={
            entry.collapsed
              ? t('telephony.incomingCall.expand', { defaultValue: 'Expand call card' })
              : t('telephony.incomingCall.collapse', { defaultValue: 'Collapse call card' })
          }
          onClick={() => onToggleCollapsed(entry.key, !entry.collapsed)}
        >
          {entry.collapsed ? (
            <ChevronUp className="h-4 w-4" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
        <Button
          id={`${idPrefix}-dismiss`}
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0"
          aria-label={t('telephony.incomingCall.dismiss', { defaultValue: 'Dismiss' })}
          onClick={requestClose}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>

      <div id={bodyId} hidden={entry.collapsed}>
        {restricted && (
          <p id={`${idPrefix}-restricted-note`} className="mt-block text-sm text-[rgb(var(--color-text-600))]">
            {t('telephony.incomingCall.restrictedCallerHint', {
              defaultValue: 'This number belongs to a client you do not have access to. Search for the right record or ask a colleague to take it.',
            })}
          </p>
        )}

        {(contact || client) && !restricted && (
          <div className="mt-block space-y-block border-t border-[rgb(var(--color-border-200))] pt-block text-sm">
            {contact?.email && (
              <p id={`${idPrefix}-contact-email`} className="truncate text-[rgb(var(--color-text-700))]">
                {contact.email}
              </p>
            )}
            {tickets.length > 0 && (
              <div>
                <p className="mb-label text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('telephony.incomingCall.openTickets', { defaultValue: 'Open tickets' })}
                </p>
                <ul id={`${idPrefix}-tickets`} className="space-y-1">
                  {tickets.map((ticket) => (
                    <li key={ticket.id} className="truncate">
                      <Link
                        id={`${idPrefix}-ticket-${ticket.id}`}
                        href={`/msp/tickets/${ticket.id}`}
                        className="text-[rgb(var(--color-primary-600))] hover:underline"
                      >
                        #{ticket.number} {ticket.title}
                      </Link>
                      {ticket.status && (
                        <span className="ml-1 text-xs text-[rgb(var(--color-text-500))]">({ticket.status})</span>
                      )}
                      {onLinkTicket && (
                        <Button
                          id={`${idPrefix}-link-ticket-${ticket.id}`}
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => onLinkTicket(entry, ticket.id)}
                        >
                          {t('telephony.incomingCall.linkToTicket', { defaultValue: 'Log this call here' })}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {interactions.length > 0 && (
              <div>
                <p className="mb-label text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('telephony.incomingCall.recentInteractions', { defaultValue: 'Recent interactions' })}
                </p>
                <ul id={`${idPrefix}-interactions`} className="space-y-1">
                  {interactions.map((interaction) => (
                    <li key={interaction.id} className="truncate text-[rgb(var(--color-text-700))]">
                      <button
                        type="button"
                        id={`${idPrefix}-interaction-${interaction.id}`}
                        className="max-w-full truncate text-left hover:underline disabled:no-underline"
                        disabled={!onOpenInteraction}
                        onClick={() => onOpenInteraction?.(interaction.id)}
                      >
                        {interaction.type ? `${interaction.isSystemType ? t(`telephony.incomingCall.types.${interaction.type.replace(/[: ]/g, '')}`, { defaultValue: interaction.type }) : interaction.type}: ` : ''}
                        {interaction.title}
                        <span className="ml-1 text-xs text-[rgb(var(--color-text-500))]">
                          {formatDate(interaction.date, { dateStyle: 'medium' })}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {ambiguous && (
          <div className="mt-block border-t border-[rgb(var(--color-border-200))] pt-block">
            <p id={`${idPrefix}-ambiguous-hint`} className="mb-label text-xs font-medium text-[rgb(var(--color-text-500))]">
              {t('telephony.incomingCall.ambiguousHint', {
                defaultValue: 'This number belongs to more than one record. Who is calling?',
              })}
            </p>
            <ul id={`${idPrefix}-candidates`} className="space-y-1">
              {candidates.map((candidate, index) => (
                <li key={`${candidate.contactId ?? candidate.clientId ?? index}`}>
                  <Button
                    id={`${idPrefix}-candidate-${index}`}
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    className="w-full justify-start"
                    onClick={() =>
                      onPickParty?.(entry, { contactId: candidate.contactId, clientId: candidate.clientId })
                    }
                  >
                    {candidateLabel(candidate)}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {!searchUpFront && !restricted && !ambiguous && onSearch && (
          <div className="mt-block">
            <Button
              id={`${idPrefix}-not-this-person`}
              variant="ghost"
              size="sm"
              aria-expanded={searchOpen}
              aria-controls={`${idPrefix}-search`}
              onClick={() => setSearchOpen((open) => !open)}
            >
              {t('telephony.incomingCall.notThisPerson', { defaultValue: 'Not this person?' })}
            </Button>
          </div>
        )}

        {showSearch && (
          <div id={`${idPrefix}-search`} className="mt-2 border-t border-[rgb(var(--color-border-200))] pt-block">
            <label
              htmlFor={`${idPrefix}-search-input`}
              className="mb-label block text-xs font-medium text-[rgb(var(--color-text-500))]"
            >
              {t('telephony.incomingCall.searchLabel', { defaultValue: 'Find a contact, client or ticket' })}
            </label>
            <Input
              id={`${idPrefix}-search-input`}
              value={query}
              autoComplete="off"
              placeholder={t('telephony.incomingCall.searchPlaceholder', { defaultValue: 'Name, client or ticket' })}
              onChange={(event) => void runSearch(event.target.value)}
            />
            <p id={`${idPrefix}-search-status`} role="status" className="sr-only">
              {searching
                ? t('telephony.incomingCall.searching', { defaultValue: 'Searching' })
                : t('telephony.incomingCall.searchResultCount', {
                    defaultValue: '{{count}} results',
                    count: hits.length,
                  })}
            </p>
            {hits.length > 0 && (
              <ul id={`${idPrefix}-search-results`} className="mt-fact space-y-1">
                {hits.map((hit) => (
                  <li key={`${hit.type}-${hit.id}`}>
                    <Button
                      id={`${idPrefix}-search-hit-${hit.type}-${hit.id}`}
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      className="w-full justify-start"
                      onClick={() => pickHit(hit)}
                    >
                      <span className="truncate">
                        {hit.title}
                        {hit.subtitle ? ` · ${hit.subtitle}` : ''}
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {live && (
          <div className="mt-field border-t border-[rgb(var(--color-border-200))] pt-block">
            <label
              htmlFor={`${idPrefix}-notes`}
              className="mb-label block text-xs font-medium text-[rgb(var(--color-text-500))]"
            >
              {t('telephony.incomingCall.notesLabel', { defaultValue: 'Call notes' })}
            </label>
            <TextArea
              id={`${idPrefix}-notes`}
              value={entry.notes}
              rows={3}
              placeholder={t('telephony.incomingCall.notesPlaceholder', {
                defaultValue: 'What is the caller asking for?',
              })}
              onChange={(event) => onNotesChange(entry.key, event.target.value)}
            />
          </div>
        )}

        <div className="mt-field flex flex-wrap gap-toolbar">
          {contact && !restricted ? (
            <>
              <Button id={`${idPrefix}-open-contact`} variant="outline" size="sm" asChild>
                <Link href={`/msp/contacts/${contact.id}`}>
                  {t('telephony.incomingCall.openContact', { defaultValue: 'Open contact' })}
                </Link>
              </Button>
              {client && (
                <Button id={`${idPrefix}-open-client`} variant="outline" size="sm" asChild>
                  <Link href={`/msp/clients/${client.id}`}>
                    {t('telephony.incomingCall.openClient', { defaultValue: 'Open client' })}
                  </Link>
                </Button>
              )}
              <CreateButton
                id={`${idPrefix}-new-ticket`}
                size="sm"
                disabled={busy}
                onClick={() => onNewTicket(entry)}
                label={t('telephony.incomingCall.newTicket', { defaultValue: 'New ticket' })}
              />
              {onSaveNumberToContact && !contactHasThisNumber && (
                <Button
                  id={`${idPrefix}-save-number`}
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => onSaveNumberToContact(entry)}
                >
                  {t('telephony.incomingCall.saveNumberToContact', { defaultValue: 'Save this number to the contact' })}
                </Button>
              )}
            </>
          ) : (
            <>
              {client && !restricted && (
                <>
                  <Button id={`${idPrefix}-open-client`} variant="outline" size="sm" asChild>
                    <Link href={`/msp/clients/${client.id}`}>
                      {t('telephony.incomingCall.openClient', { defaultValue: 'Open client' })}
                    </Link>
                  </Button>
                  {/* A known client with no contact is still a call worth a
                      ticket: the quick screen takes a client-only prefill. */}
                  <CreateButton
                    id={`${idPrefix}-new-ticket`}
                    size="sm"
                    disabled={busy}
                    onClick={() => onNewTicket(entry)}
                    label={t('telephony.incomingCall.newTicket', { defaultValue: 'New ticket' })}
                  />
                </>
              )}
              {/* A restricted match, or an ambiguous number, is a contact that
                  already exists: offering "Create contact" there would mint a
                  duplicate of the very record the agent should be picking. */}
              {!restricted && !ambiguous && (
                <CreateButton
                  id={`${idPrefix}-create-contact`}
                  size="sm"
                  onClick={() => onCreateContact(call)}
                  label={t('telephony.incomingCall.createContact', { defaultValue: 'New contact' })}
                />
              )}
            </>
          )}
          {canAnswer && (
            <Button id={`${idPrefix}-answer`} size="sm" onClick={() => onAnswer?.(call)}>
              {t('telephony.incomingCall.answer', { defaultValue: 'Answer' })}
            </Button>
          )}
          <Button id={`${idPrefix}-dismiss-action`} variant="ghost" size="sm" onClick={requestClose}>
            {confirmingClose
              ? t('telephony.incomingCall.discardNotes', { defaultValue: 'Discard notes and close' })
              : t('telephony.incomingCall.dismiss', { defaultValue: 'Dismiss' })}
          </Button>
        </div>

        {confirmingClose && (
          <p id={`${idPrefix}-discard-warning`} role="alert" className="mt-help text-xs text-[rgb(var(--color-text-600))]">
            {t('telephony.incomingCall.discardNotesWarning', {
              defaultValue: 'Closing this card will discard the notes you typed. Press Dismiss again to confirm.',
            })}
          </p>
        )}
      </div>
    </Card>
  );
}

export default IncomingCallCard;
