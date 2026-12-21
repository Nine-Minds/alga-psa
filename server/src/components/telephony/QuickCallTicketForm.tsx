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
import toast from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketFormData } from '@alga-psa/tickets/actions/ticketFormActions';
import { filterPrioritiesForBoard, getBoardDefaultPriorityId } from '@alga-psa/tickets/lib/boardDefaultPriority';
import { getTicketStatuses } from '@alga-psa/reference-data/actions/status-actions/statusActions';
import {
  incomingCallStorageKey,
  incomingCallTimePrefillMinutes,
  parseStoredIncomingCalls,
  quickCallMinutesToLog,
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

/** An hourly service the time entry may be booked to. */
export interface QuickCallTimeService {
  id: string;
  name: string;
}

export interface QuickCallTicketFormProps {
  prefill: QuickCallPrefill;
  formData: TicketFormData;
  tenant: string;
  currentUserId: string;
  /** Rendered only when the technician may log time. */
  canLogTime: boolean;
  /** Hourly services the time entry may use; empty hides the picker. */
  timeServices?: QuickCallTimeService[];
  /** The client's (or tenant's) configured default, as the time dialog resolves it. */
  defaultTimeServiceId?: string | null;
  /** Commercial time needs a service; a seat technician's operational time must not carry one. */
  timeServiceRequired?: boolean;
  /**
   * True when the technician got here by asking for this screen (the card's
   * "New ticket"), which is what claims the call. Merely opening the softphone
   * link writes nothing until they touch the form.
   */
  claimOnOpen?: boolean;
}

interface BoardStatus {
  status_id: string;
  name: string;
  is_closed?: boolean;
  is_default?: boolean;
}

export function QuickCallTicketForm({
  prefill,
  formData,
  tenant,
  currentUserId,
  canLogTime,
  timeServices = [],
  defaultTimeServiceId,
  timeServiceRequired = false,
  claimOnOpen = false,
}: QuickCallTicketFormProps) {
  const { t } = useTranslation('msp/core');
  const router = useRouter();

  const boards = formData.boards ?? [];
  const priorities = formData.priorities ?? [];
  const defaultBoard = boards.find((board) => (board as any).is_default) ?? boards[0];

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
  // Statuses belong to a board, not to the tenant: both the status picker and
  // the status "Save and close" uses come from the selected board's own set.
  const [statuses, setStatuses] = React.useState<BoardStatus[]>([]);
  const [statusId, setStatusId] = React.useState<string>('');
  // Priorities belong to a board's family as much as statuses belong to a
  // board: offering the tenant's whole list would let an ITIL board be saved
  // with a custom priority, which the ticket path then refuses — on a screen
  // whose whole point is finishing the call in one go.
  const selectedBoard = boards.find((board: any) => board.board_id === boardId);
  const boardPriorities = filterPrioritiesForBoard(priorities, (selectedBoard as any)?.priority_type);
  const [priorityId, setPriorityId] = React.useState<string>(
    getBoardDefaultPriorityId(defaultBoard, priorities),
  );
  const [assignedTo, setAssignedTo] = React.useState<string>(currentUserId);
  // A missed call has no talk time, so it never offers hours to log — and a
  // technician who may not log time is never holding minutes they cannot see.
  const [timeMinutes, setTimeMinutes] = React.useState<string>(
    !canLogTime || prefill.direction === 'missed' ? '0' : String(Math.max(0, prefill.talkMinutes ?? 0)),
  );
  const [timeServiceId, setTimeServiceId] = React.useState<string>(
    defaultTimeServiceId && timeServices.some((service) => service.id === defaultTimeServiceId)
      ? defaultTimeServiceId
      : '',
  );
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [ticket, setTicket] = React.useState<{ id: string; number?: string } | null>(null);
  const [completed, setCompleted] = React.useState<QuickCallStep[]>([]);
  const claimId = React.useRef<string | null>(null);
  const claiming = React.useRef<Promise<void> | null>(null);
  const claimTried = React.useRef(false);
  // The ring time the card recorded, for a link that arrived without one: the
  // claim is matched to the journaled call by it, so guessing "now" would stop
  // suppressing the automatic ticket a few minutes into the call.
  const cardRingAt = React.useRef<string | null>(null);

  const closedStatusId = statuses.find((status) => status.is_closed)?.status_id ?? null;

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
    cardRingAt.current = card.receivedAt;
    if (card.notes.trim()) {
      setDescription((current) => (current.trim() ? current : card.notes));
    }
    // Nothing from a card whose `ended` never arrived: its timer sits at the 4 h
    // ceiling, which is not talk time, and this prefills a billable entry (plan D).
    const minutes = canLogTime ? incomingCallTimePrefillMinutes(card) : 0;
    if (minutes > 0) {
      setTimeMinutes((current) => (Number(current) > 0 ? current : String(minutes)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill.callId, tenant, currentUserId]);

  // A priority that belongs to the selected board, picked the way every other
  // board-aware picker picks one (the board's own default, else its family's).
  React.useEffect(() => {
    setPriorityId((current) =>
      boardPriorities.some((priority: any) => priority.priority_id === current)
        ? current
        : getBoardDefaultPriorityId(selectedBoard as any, priorities),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId]);

  // The selected board's statuses, and a status that belongs to it.
  React.useEffect(() => {
    let active = true;
    if (!boardId) {
      setStatuses([]);
      setStatusId('');
      return () => {
        active = false;
      };
    }
    void (async () => {
      try {
        const loaded = (await getTicketStatuses(boardId)) as BoardStatus[];
        if (!active) return;
        setStatuses(loaded ?? []);
        const open = (loaded ?? []).filter((status) => !status.is_closed);
        const next = open.find((status) => status.is_default) ?? open[0] ?? (loaded ?? [])[0] ?? null;
        setStatusId((current) =>
          (loaded ?? []).some((status) => status.status_id === current) ? current : next?.status_id ?? '',
        );
      } catch {
        if (active) setStatuses([]);
      }
    })();
    return () => {
      active = false;
    };
  }, [boardId]);

  /**
   * Claims the call for the ticket the technician is about to write, so the
   * automatic ticket the hangup would make stands down while they type. Called
   * once, at the first sign the technician is actually writing this one —
   * opening the link alone must create nothing at all.
   */
  const ensureClaim = React.useCallback(async (force = false) => {
    if (claimId.current) return;
    if (claiming.current) {
      await claiming.current;
      return;
    }
    // One attempt per form while typing (a read-only workspace refuses the
    // write, and a claim per keystroke would be absurd); saving tries again.
    if (claimTried.current && !force) return;
    claimTried.current = true;
    claiming.current = (async () => {
      const result = await openQuickCallClaim({
        provider: prefill.provider ?? null,
        callId: prefill.callId ?? null,
        numberE164: prefill.numberE164 ?? prefill.number ?? null,
        direction: prefill.direction ?? 'inbound',
        clientId: prefill.clientId ?? null,
        contactId: prefill.contactId ?? null,
        ringAt: prefill.ringAt ?? cardRingAt.current,
        source: prefill.callId ? 'card' : 'link',
      });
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
    try {
      await claiming.current;
    } finally {
      claiming.current = null;
    }
    // The claim belongs to the call, not to the render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill.callId, prefill.numberE164, prefill.provider]);

  // Arriving from the card's "New ticket" *is* the technician saying they are
  // writing this one, so that claims at once — the hangup may land while they
  // are still reading the screen. A bare link waits for their first keystroke.
  React.useEffect(() => {
    if (!claimOnOpen) return;
    void ensureClaim();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claimOnOpen, prefill.callId]);

  /** Any edit means the technician is writing this ticket: claim the call. */
  const touch = () => {
    void ensureClaim();
  };

  const save = async (closing: boolean) => {
    const minutes = quickCallMinutesToLog({
      canLogTime,
      alreadyLogged: completed.includes('time'),
      minutes: timeMinutes,
    });
    // Only when there is something to choose: a tenant with no hourly service
    // gets the time path's own refusal instead of an impossible instruction.
    if (minutes > 0 && timeServiceRequired && timeServices.length > 0 && !timeServiceId) {
      // Said before anything is written, rather than creating the ticket and
      // losing the minutes to a validation the time entry would refuse.
      setError(
        t('telephony.quickCall.serviceRequired', {
          defaultValue: 'Choose a service for the time you are logging, or set the minutes to 0.',
        }),
      );
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await ensureClaim(true);
      const result = await saveQuickCallTicket({
        claimId: claimId.current,
        provider: prefill.provider ?? null,
        callId: prefill.callId ?? null,
        numberE164: prefill.numberE164 ?? prefill.number ?? null,
        direction: prefill.direction ?? 'inbound',
        ringAt: prefill.ringAt ?? cardRingAt.current,
        clientId: prefill.clientId ?? '',
        contactId: prefill.contactId ?? null,
        title,
        description,
        boardId,
        statusId,
        priorityId,
        assignedTo,
        // A step already done is not redone on a retry: the minutes are
        // dropped once logged, and the notes are not filed a second time.
        completed,
        timeMinutes: minutes,
        timeServiceId: timeServiceId || null,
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
      if (result.callNotLinked) {
        toast(t('telephony.quickCall.callNotLinked', {
          defaultValue: 'The ticket was saved. The call is not linked to it because the call belongs to another client.',
        }), { duration: 10_000 });
      }
      router.push(`/msp/tickets/${result.ticketId}`);
    } catch (saveError) {
      // An unexpected throw is still the technician's page: they get the
      // translated sentence, the stack goes to the console.
      console.error('[Telephony] The quick call screen could not save', saveError);
      setError(t('telephony.quickCall.saveFailed', { defaultValue: 'The call could not be saved.' }));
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
          <Input
            id="quick-call-title"
            value={title}
            required
            onChange={(event) => {
              touch();
              setTitle(event.target.value);
            }}
          />
        </div>

        <div>
          <label htmlFor="quick-call-description" className="mb-1 block text-sm font-medium">
            {t('telephony.quickCall.description', { defaultValue: 'What happened on the call' })}
          </label>
          <TextArea
            id="quick-call-description"
            rows={5}
            value={description}
            onChange={(event) => {
              touch();
              setDescription(event.target.value);
            }}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <CustomSelect
            id="quick-call-board"
            label={t('telephony.quickCall.board', { defaultValue: 'Board' })}
            value={boardId}
            onValueChange={(value) => {
              touch();
              setBoardId(value);
            }}
            options={boards.map((board: any) => ({ value: board.board_id, label: board.board_name }))}
          />
          <CustomSelect
            id="quick-call-status"
            label={t('telephony.quickCall.status', { defaultValue: 'Status' })}
            value={statusId}
            onValueChange={(value) => {
              touch();
              setStatusId(value);
            }}
            options={statuses.map((status) => ({ value: status.status_id, label: status.name }))}
          />
          <CustomSelect
            id="quick-call-priority"
            label={t('telephony.quickCall.priority', { defaultValue: 'Priority' })}
            value={priorityId}
            onValueChange={(value) => {
              touch();
              setPriorityId(value);
            }}
            options={boardPriorities.map((priority: any) => ({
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
            onValueChange={(value) => {
              touch();
              setAssignedTo(value);
            }}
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
                onChange={(event) => {
                  touch();
                  setTimeMinutes(event.target.value);
                }}
              />
              <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
                {t('telephony.quickCall.timeFromCall', {
                  defaultValue: 'Prefilled from the call. Set 0 to log nothing.',
                })}
              </p>
            </div>
          )}
          {canLogTime && timeServices.length > 0 && (
            <CustomSelect
              id="quick-call-time-service"
              label={t('telephony.quickCall.timeService', { defaultValue: 'Service for the time entry' })}
              value={timeServiceId}
              onValueChange={(value) => {
                touch();
                setTimeServiceId(value);
              }}
              options={timeServices.map((service) => ({ value: service.id, label: service.name }))}
            />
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
