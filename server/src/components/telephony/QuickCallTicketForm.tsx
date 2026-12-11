'use client';

/**
 * One compact screen a technician can finish while the caller is still on the
 * line: the ticket, the notes, the time, and the close (#alga-2026-0003510).
 *
 * It owns no write of its own — `saveQuickCallTicket` sequences the existing
 * ticket, time-entry and close paths — and it is composed here, at server
 * level, so the telephony package keeps no static import of tickets or
 * scheduling.
 */

import React from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketFormData } from '@alga-psa/tickets/actions/ticketFormActions';
import {
  incomingCallElapsedMs,
  incomingCallStorageKey,
  parseStoredIncomingCalls,
} from '@alga-psa/telephony/lib/incomingCallCard';
import type { QuickCallStep } from '@/lib/actions/quickCallTicketActions';
import {
  cancelQuickCallClaim,
  openQuickCallClaim,
  saveQuickCallTicket,
} from '@/lib/actions/quickCallTicketActions';

export interface QuickCallPrefill {
  provider?: string | null;
  callId?: string | null;
  number?: string | null;
  numberE164?: string | null;
  direction?: 'inbound' | 'outbound' | 'missed';
  ringAt?: string | null;
  callerName?: string | null;
  clientId?: string | null;
  clientName?: string | null;
  contactId?: string | null;
  contactName?: string | null;
  notes?: string | null;
  /** Talk time, in whole minutes. A missed call brings none. */
  talkMinutes?: number | null;
}

export interface QuickCallTicketFormProps {
  prefill: QuickCallPrefill;
  formData: TicketFormData;
  tenant: string;
  currentUserId: string;
  /** Rendered only when the technician may log time. */
  canLogTime: boolean;
  closedStatusId?: string | null;
}

export function QuickCallTicketForm({
  prefill,
  formData,
  tenant,
  currentUserId,
  canLogTime,
  closedStatusId,
}: QuickCallTicketFormProps) {
  const { t } = useTranslation('msp/core');
  const router = useRouter();

  const boards = formData.boards ?? [];
  const statuses = formData.statuses ?? [];
  const priorities = formData.priorities ?? [];
  const defaultBoard = boards.find((board) => (board as any).is_default) ?? boards[0];
  const defaultStatus = statuses.find((status) => !(status as any).is_closed) ?? statuses[0];
  const defaultPriority = priorities[0];

  const [title, setTitle] = React.useState(
    prefill.callerName
      ? t('telephony.quickCall.defaultTitle', {
          defaultValue: 'Call with {{name}}',
          name: prefill.callerName,
        })
      : t('telephony.quickCall.defaultTitleNoName', { defaultValue: 'Phone call' }),
  );
  const [description, setDescription] = React.useState(prefill.notes ?? '');
  const [boardId, setBoardId] = React.useState<string>((defaultBoard as any)?.board_id ?? '');
  const [statusId, setStatusId] = React.useState<string>((defaultStatus as any)?.status_id ?? '');
  const [priorityId, setPriorityId] = React.useState<string>((defaultPriority as any)?.priority_id ?? '');
  const [assignedTo, setAssignedTo] = React.useState<string>(currentUserId);
  // A missed call has no talk time, so it never offers hours to log.
  const [timeMinutes, setTimeMinutes] = React.useState<string>(
    prefill.direction === 'missed' ? '0' : String(Math.max(0, prefill.talkMinutes ?? 0)),
  );
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [ticket, setTicket] = React.useState<{ id: string; number?: string } | null>(null);
  const [completed, setCompleted] = React.useState<QuickCallStep[]>([]);
  const claimId = React.useRef<string | null>(null);

  /**
   * Notes and talk time come from the card this form was opened from, through
   * the same stored state that lets the card survive a reload — not through
   * the URL, which would put a customer's words in a browser history.
   */
  React.useEffect(() => {
    if (!prefill.callId || typeof window === 'undefined') return;
    const stored = parseStoredIncomingCalls(
      window.localStorage.getItem(incomingCallStorageKey(tenant, currentUserId)),
    );
    const card = stored.find((entry) => entry.call.callId === prefill.callId);
    if (!card) return;
    if (card.notes.trim()) {
      setDescription((current) => (current.trim() ? current : card.notes));
    }
    const minutes = Math.round(incomingCallElapsedMs(card) / 60_000);
    if (minutes > 0) {
      setTimeMinutes((current) => (Number(current) > 0 ? current : String(minutes)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill.callId, tenant, currentUserId]);

  // Opening the form claims the call, so the automatic ticket the hangup would
  // make stands down while the technician writes this one. Opening the *link*
  // never writes anything else: no ticket, no interaction.
  React.useEffect(() => {
    let active = true;
    void (async () => {
      const result = await openQuickCallClaim({
        provider: prefill.provider ?? null,
        callId: prefill.callId ?? null,
        numberE164: prefill.numberE164 ?? prefill.number ?? null,
        direction: prefill.direction ?? 'inbound',
        clientId: prefill.clientId ?? null,
        contactId: prefill.contactId ?? null,
        ringAt: prefill.ringAt ?? null,
        source: prefill.callId ? 'card' : 'link',
      });
      if (!active) return;
      claimId.current = result.claimId ?? null;
      if (result.existingTicketId) {
        setTicket({ id: result.existingTicketId });
        setError(
          t('telephony.quickCall.alreadyTicketed', {
            defaultValue: 'This call already has a ticket. Your notes and time will be added to it.',
          }),
        );
      }
    })();
    return () => {
      active = false;
    };
    // The claim belongs to the call, not to the render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill.callId, prefill.numberE164]);

  const save = async (closing: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const result = await saveQuickCallTicket({
        claimId: claimId.current,
        provider: prefill.provider ?? null,
        callId: prefill.callId ?? null,
        numberE164: prefill.numberE164 ?? prefill.number ?? null,
        direction: prefill.direction ?? 'inbound',
        ringAt: prefill.ringAt ?? null,
        clientId: prefill.clientId ?? '',
        contactId: prefill.contactId ?? null,
        title,
        description,
        boardId,
        statusId,
        priorityId,
        assignedTo,
        // A step already done is not redone on a retry.
        timeMinutes: completed.includes('time') ? 0 : Number(timeMinutes) || 0,
        closeStatusId: closing ? closedStatusId ?? null : null,
      });

      if (result.ticketId) {
        setTicket({ id: result.ticketId, number: result.ticketNumber });
        setCompleted(result.completed ?? []);
      }
      if (!result.success) {
        setError(result.error ?? t('telephony.quickCall.saveFailed', { defaultValue: 'The call could not be saved.' }));
        return;
      }
      router.push(`/msp/tickets/${result.ticketId}`);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const cancel = async () => {
    if (claimId.current && !ticket) {
      // Releasing the claim is what lets the automatic ticket happen after all.
      await cancelQuickCallClaim({ claimId: claimId.current });
    }
    router.back();
  };

  const number = prefill.number ?? prefill.numberE164 ?? null;

  return (
    <Card id="quick-call-ticket" className="mx-auto mt-6 w-full max-w-2xl p-6">
      <h1 id="quick-call-heading" className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
        {t('telephony.quickCall.heading', { defaultValue: 'Log this call' })}
      </h1>
      <p id="quick-call-caller" className="mt-1 text-sm text-[rgb(var(--color-text-700))]">
        {[prefill.callerName, prefill.clientName, number].filter(Boolean).join(' · ')
          || t('telephony.quickCall.unknownCaller', { defaultValue: 'Unknown caller' })}
      </p>

      {error && (
        <p id="quick-call-error" role="alert" className="mt-3 text-sm text-[rgb(var(--color-accent-600))]">
          {error}
          {ticket ? ` (${t('telephony.quickCall.ticketExists', {
            defaultValue: 'Ticket {{number}} is saved — press Save to finish the rest.',
            number: ticket.number ?? ticket.id,
          })})` : ''}
        </p>
      )}

      <div className="mt-4 space-y-4">
        <div>
          <label htmlFor="quick-call-title" className="mb-1 block text-sm font-medium">
            {t('telephony.quickCall.title', { defaultValue: 'Title' })}
          </label>
          <Input id="quick-call-title" value={title} required onChange={(event) => setTitle(event.target.value)} />
        </div>

        <div>
          <label htmlFor="quick-call-description" className="mb-1 block text-sm font-medium">
            {t('telephony.quickCall.description', { defaultValue: 'What happened on the call' })}
          </label>
          <TextArea
            id="quick-call-description"
            rows={5}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <CustomSelect
            id="quick-call-board"
            label={t('telephony.quickCall.board', { defaultValue: 'Board' })}
            value={boardId}
            onValueChange={setBoardId}
            options={boards.map((board: any) => ({ value: board.board_id, label: board.board_name }))}
          />
          <CustomSelect
            id="quick-call-status"
            label={t('telephony.quickCall.status', { defaultValue: 'Status' })}
            value={statusId}
            onValueChange={setStatusId}
            options={statuses.map((status: any) => ({ value: status.status_id, label: status.name }))}
          />
          <CustomSelect
            id="quick-call-priority"
            label={t('telephony.quickCall.priority', { defaultValue: 'Priority' })}
            value={priorityId}
            onValueChange={setPriorityId}
            options={priorities.map((priority: any) => ({
              value: priority.priority_id,
              label: priority.priority_name,
            }))}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <CustomSelect
            id="quick-call-assigned-to"
            label={t('telephony.quickCall.assignedTo', { defaultValue: 'Assigned to' })}
            value={assignedTo}
            onValueChange={setAssignedTo}
            options={(formData.users ?? []).map((user: any) => ({
              value: user.user_id,
              label: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username,
            }))}
          />
          {canLogTime && (
            <div>
              <label htmlFor="quick-call-time-minutes" className="mb-1 block text-sm font-medium">
                {t('telephony.quickCall.timeMinutes', { defaultValue: 'Time to log (minutes)' })}
              </label>
              <Input
                id="quick-call-time-minutes"
                type="number"
                min={0}
                value={timeMinutes}
                onChange={(event) => setTimeMinutes(event.target.value)}
              />
              <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
                {t('telephony.quickCall.timeFromCall', {
                  defaultValue: 'Prefilled from the call. Set 0 to log nothing.',
                })}
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="mt-6 flex flex-wrap gap-2">
        <Button id="quick-call-save" disabled={saving || !title.trim()} onClick={() => void save(false)}>
          {t('telephony.quickCall.save', { defaultValue: 'Save' })}
        </Button>
        <Button
          id="quick-call-save-and-close"
          variant="outline"
          disabled={saving || !title.trim() || !closedStatusId}
          onClick={() => void save(true)}
        >
          {t('telephony.quickCall.saveAndClose', { defaultValue: 'Save and close' })}
        </Button>
        <Button id="quick-call-cancel" variant="ghost" disabled={saving} onClick={() => void cancel()}>
          {t('common:actions.cancel', { defaultValue: 'Cancel' })}
        </Button>
      </div>
    </Card>
  );
}

export default QuickCallTicketForm;
