'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { MessageSquare, PhoneMissed, PhoneIncoming, PhoneOutgoing } from 'lucide-react';
import { formatDuration } from '@alga-psa/telephony/lib/callDuration';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  createTicketFromTelephonyCall,
  getTelephonyOverview,
  linkTelephonyCallToTicket,
  listTelephonyChats,
  listTelephonyLinkableTickets,
  resolveTelephonyCall,
  resolveTelephonyChat,
} from '../../actions/integrations/telephonyActions';
import type {
  TelephonyCallSummary,
  TelephonyChatSummary,
  TelephonyLinkableTicket,
  TelephonyOverview,
} from '../../actions/integrations/telephonyActions';

function DirectionIcon({ direction }: { direction: string }) {
  if (direction === 'missed') return <PhoneMissed className="h-4 w-4 text-[rgb(var(--color-accent-500))]" />;
  if (direction === 'outbound') return <PhoneOutgoing className="h-4 w-4 text-muted-foreground" />;
  return <PhoneIncoming className="h-4 w-4 text-muted-foreground" />;
}

// Legacy actions return messages. Translate known guidance without rendering
// arbitrary database or provider errors in the panel.
function panelError(message?: string) {
  if (message?.startsWith('That contact is not associated with a client')) return 'chooseClient';
  if (message?.startsWith('Resolve this call')) return 'assignToLink';
  if (message?.startsWith('That ticket does not belong')) return 'ticketClient';
  if (message?.startsWith('The interaction does not match')) return 'partyMismatch';
  if (message?.startsWith('This call is already linked')) return 'alreadyLinked';
  if (message?.startsWith('Permission denied') || message === 'Forbidden') return 'actionDenied';
  if (message?.endsWith('not found.') || message?.endsWith('no longer active.')) return 'changed';
  return 'failed';
}

export interface TelephonyCallsPanelProps {
  initialOverview?: TelephonyOverview | null;
  showHeading?: boolean;
}

export function TelephonyCallsPanel({
  initialOverview = null,
  showHeading = true,
}: TelephonyCallsPanelProps) {
  const { t } = useTranslation('msp/integrations');
  const { locale } = useFormatters();
  const [overview, setOverview] = useState<TelephonyOverview | null>(initialOverview);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Call currently showing the ticket picker, and the options loaded for it.
  const [linkingCallId, setLinkingCallId] = useState<string | null>(null);
  const [linkableTickets, setLinkableTickets] = useState<TelephonyLinkableTicket[]>([]);
  // Chats the matcher could not place; they share the assign picker with calls.
  const [chats, setChats] = useState<TelephonyChatSummary[]>([]);

  const loadChats = useCallback(async () => {
    const result = await listTelephonyChats().catch(() => ({ success: false, chats: [] as TelephonyChatSummary[] }));
    setChats(result?.success ? result.chats : []);
  }, []);

  const load = useCallback(async () => {
    try {
      const [next] = await Promise.all([getTelephonyOverview(), loadChats()]);
      setOverview(next);
    } catch {
      setError('failed');
    }
  }, [loadChats]);

  useEffect(() => {
    // The server hands over the call overview; chats are never part of it.
    if (initialOverview) {
      void loadChats();
      return;
    }
    void load();
  }, [initialOverview, load, loadChats]);

  const canResolve = Boolean(overview?.canResolve);
  const canResolveChats = overview?.canResolveChats ?? canResolve;

  const createTicket = async (call: TelephonyCallSummary) => {
    setBusy(true);
    setError(null);
    try {
      const result = await createTicketFromTelephonyCall({ callRecordId: call.callRecordId });
      if (!result.success) {
        setError(result.error ?? 'failed');
      }
      await load();
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  };

  const openTicketPicker = async (call: TelephonyCallSummary) => {
    setBusy(true);
    setError(null);
    try {
      const result = await listTelephonyLinkableTickets({ callRecordId: call.callRecordId });
      if (!result.success) {
        setError(panelError(result.error));
        return;
      }
      setLinkableTickets(result.tickets);
      setLinkingCallId(call.callRecordId);
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  };

  const linkToTicket = async (call: TelephonyCallSummary, ticketId: string) => {
    setBusy(true);
    setError(null);
    try {
      const result = await linkTelephonyCallToTicket({ callRecordId: call.callRecordId, ticketId });
      if (!result.success) {
        setError(panelError(result.error));
        return;
      }
      setLinkingCallId(null);
      setLinkableTickets([]);
      await load();
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  };

  const resolveCall = async (call: TelephonyCallSummary, contactId: string | null, clientId: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const result = await resolveTelephonyCall({ callRecordId: call.callRecordId, contactId, clientId });
      if (!result.success) {
        setError(panelError(result.error));
      }
      await load();
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  };

  const resolveChat = async (chat: TelephonyChatSummary, contactId: string | null, clientId: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const result = await resolveTelephonyChat({ chatRecordId: chat.chatRecordId, contactId, clientId });
      if (!result.success) {
        setError(panelError(result.error));
      }
      await load();
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  };

  // This is an operational surface for Interactions → Calls. No telephony, no
  // permission, or still loading all render nothing rather than an empty shell.
  if (!overview || !overview.success || !overview.available) {
    return null;
  }

  return (
    <div className="space-y-block" id="telephony-calls-panel">
      {showHeading && (
        <h2 className="text-xl font-bold">
          {t('integrations.telephony.callsPanel.title', { defaultValue: 'Calls' })}
        </h2>
      )}

      {error && (
        <p className="text-sm text-[rgb(var(--color-accent-600))]" id="telephony-calls-error-message">
          {t(`integrations.telephony.callsPanel.errors.${error}`)}
        </p>
      )}

      <Card id="telephony-recent-calls">
        <CardHeader>
          <CardTitle className="text-base">
            {t('integrations.telephony.recentCalls.title', { defaultValue: 'Recent calls' })}
          </CardTitle>
          <CardDescription>
            {t('integrations.telephony.recentCalls.description', {
              defaultValue: 'Calls appear here after they end.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {overview && overview.recentCalls.length === 0 ? (
            <p className="text-sm text-muted-foreground" id="telephony-recent-calls-empty">
              {t('integrations.telephony.recentCalls.empty', { defaultValue: 'No calls captured yet.' })}
            </p>
          ) : (
            <ul className="divide-y">
              {overview?.recentCalls.map((call) => (
                <li key={call.callRecordId} className="flex items-center gap-toolbar py-list-row text-sm" id={`telephony-call-row-${call.callRecordId}`}>
                  <DirectionIcon direction={call.direction} />
                  <span className="font-medium">{call.counterpartyNumber ?? t('integrations.telephony.unknownNumber', { defaultValue: 'Unknown number' })}</span>
                  <span className="text-muted-foreground">{call.durationSeconds == null ? '—' : formatDuration(call.durationSeconds, locale)}</span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {call.matchedContactName ?? call.matchedClientName ?? t(`integrations.telephony.matchStatus.${call.matchStatus}`, { defaultValue: call.matchStatus })}
                  </span>
                  {call.ticketId ? (
                    <a
                      id={`telephony-call-ticket-link-${call.callRecordId}`}
                      href={`/msp/tickets/${call.ticketId}`}
                      className="text-xs text-[rgb(var(--color-primary-600))] hover:underline"
                    >
                      {t('integrations.telephony.recentCalls.openTicket', { defaultValue: 'Open ticket' })}
                    </a>
                  ) : call.matchedClientId && !call.hasTicket ? (
                    <>
                      {overview.canCreateCallTicket && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void createTicket(call)}
                          id={`telephony-call-create-ticket-${call.callRecordId}`}
                        >
                          {t('integrations.telephony.recentCalls.createTicket', { defaultValue: 'Create ticket' })}
                        </Button>
                      )}
                      {overview.canLinkCallTicket && call.interactionId && (linkingCallId === call.callRecordId ? (
                        <CustomSelect
                          id={`telephony-call-ticket-picker-${call.callRecordId}`}
                          value={null}
                          disabled={busy}
                          options={linkableTickets.map((ticket) => ({
                            value: ticket.ticketId,
                            label: `#${ticket.ticketNumber ?? ''} ${ticket.title}`.trim(),
                          }))}
                          placeholder={
                            linkableTickets.length === 0
                              ? t('integrations.telephony.recentCalls.noLinkableTickets', { defaultValue: 'No open tickets' })
                              : t('integrations.telephony.recentCalls.selectTicket', { defaultValue: 'Select a ticket…' })
                          }
                          onValueChange={(ticketId) => void linkToTicket(call, ticketId)}
                        />
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void openTicketPicker(call)}
                          id={`telephony-call-link-ticket-${call.callRecordId}`}
                        >
                          {t('integrations.telephony.recentCalls.linkTicket', { defaultValue: 'Link to ticket' })}
                        </Button>
                      ))}
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card id="telephony-unmatched-queue">
        <CardHeader>
          <CardTitle className="text-base">
            {t('integrations.telephony.unmatched.title', { defaultValue: 'Calls needing attribution' })}
          </CardTitle>
          <CardDescription>
            {overview.canReadQueue
              ? t('integrations.telephony.unmatched.description', {
                  defaultValue: 'Numbers we could not match, and numbers shared by more than one contact. Resolving a call files it on the right timeline.',
                })
              : t('integrations.telephony.unmatched.restricted', {
                  defaultValue: 'You do not have permission to view calls needing attribution.',
                })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {overview.unresolvedCalls.length === 0 && chats.length === 0 ? overview.canReadQueue && (
            <p className="text-sm text-muted-foreground" id="telephony-unmatched-empty">
              {t('integrations.telephony.unmatched.empty', { defaultValue: 'Every captured call is attributed.' })}
            </p>
          ) : (
            <ul className="divide-y">
              {overview?.unresolvedCalls.map((call) => (
                <li key={call.callRecordId} className="space-y-head py-list-row text-sm" id={`telephony-unmatched-row-${call.callRecordId}`}>
                  <div className="flex items-center gap-toolbar">
                    <DirectionIcon direction={call.direction} />
                    <span className="font-medium">{call.counterpartyNumber ?? t('integrations.telephony.unknownNumber', { defaultValue: 'Unknown number' })}</span>
                    <Badge variant="secondary">
                      {t(`integrations.telephony.matchStatus.${call.matchStatus}`, { defaultValue: call.matchStatus })}
                    </Badge>
                    <span className="ml-auto text-xs text-muted-foreground">
                      {call.startedAt ? new Date(call.startedAt).toLocaleString(locale) : '—'}
                    </span>
                  </div>
                  {call.candidates.length > 0 && (
                    <div className="flex flex-wrap gap-toolbar">
                      {call.candidates.map((candidate, index) => (
                        <Button
                          key={`${call.callRecordId}-${candidate.contactId ?? candidate.clientId ?? index}`}
                          size="sm"
                          variant="outline"
                          disabled={!canResolve || busy}
                          onClick={() => void resolveCall(call, candidate.contactId ?? null, candidate.clientId ?? null)}
                          id={`telephony-resolve-candidate-${call.callRecordId}-${index}`}
                        >
                          {t('integrations.telephony.unmatched.assignTo', { defaultValue: 'Assign to' })}{' '}
                          {candidate.contactName ?? candidate.contactId ?? candidate.clientId}
                        </Button>
                      ))}
                    </div>
                  )}
                  <div className="max-w-sm">
                    <ClientPicker
                      id={`telephony-resolve-client-${call.callRecordId}`}
                      selectedClientId={null}
                      onSelect={(clientId) => {
                        if (clientId) void resolveCall(call, null, clientId);
                      }}
                      placeholder={t('integrations.telephony.unmatched.chooseTarget', {
                        defaultValue: 'Assign to client…',
                      })}
                      disabled={!canResolve || busy}
                    />
                  </div>
                </li>
              ))}
              {chats.map((chat) => (
                <li key={chat.chatRecordId} className="space-y-head py-list-row text-sm" id={`telephony-unmatched-chat-row-${chat.chatRecordId}`}>
                  <div className="flex items-center gap-toolbar">
                    <MessageSquare className="h-4 w-4 text-muted-foreground" />
                    <span className="font-medium">
                      {chat.partyName ?? chat.partyEmail ?? chat.partyNumber ?? t('integrations.telephony.unknownNumber', { defaultValue: 'Unknown number' })}
                    </span>
                    <Badge variant="secondary">{t('integrations.telephony.unmatched.chatBadge', { defaultValue: 'Chat' })}</Badge>
                    <Badge variant="secondary">
                      {t(`integrations.telephony.matchStatus.${chat.matchStatus}`, { defaultValue: chat.matchStatus })}
                    </Badge>
                    <span className="ml-auto text-xs text-muted-foreground">
                      {chat.startedAt ? new Date(chat.startedAt).toLocaleString(locale) : '—'}
                    </span>
                  </div>
                  <p className="truncate text-xs text-muted-foreground" id={`telephony-unmatched-chat-preview-${chat.chatRecordId}`}>{chat.preview}</p>
                  {chat.candidates.length > 0 && (
                    <div className="flex flex-wrap gap-toolbar">
                      {chat.candidates.map((candidate, index) => (
                        <Button
                          key={`${chat.chatRecordId}-${candidate.contactId ?? candidate.clientId ?? index}`}
                          size="sm"
                          variant="outline"
                          disabled={!canResolveChats || busy}
                          onClick={() => void resolveChat(chat, candidate.contactId ?? null, candidate.clientId ?? null)}
                          id={`telephony-resolve-chat-candidate-${chat.chatRecordId}-${index}`}
                        >
                          {t('integrations.telephony.unmatched.assignTo', { defaultValue: 'Assign to' })}{' '}
                          {candidate.contactName ?? candidate.contactId ?? candidate.clientId}
                        </Button>
                      ))}
                    </div>
                  )}
                  <div className="max-w-sm">
                    <ClientPicker
                      id={`telephony-resolve-chat-client-${chat.chatRecordId}`}
                      selectedClientId={null}
                      onSelect={(clientId) => {
                        if (clientId) void resolveChat(chat, null, clientId);
                      }}
                      placeholder={t('integrations.telephony.unmatched.chooseTarget', {
                        defaultValue: 'Assign to client…',
                      })}
                      disabled={!canResolveChats || busy}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default TelephonyCallsPanel;
