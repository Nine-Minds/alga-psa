'use client';

import React, { useCallback, useState } from 'react';
import { Clock, X } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { useSchedulingCallbacks, useStopwatch, type CommentTimeLogDraft } from '@alga-psa/ui/context';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketCommentTimeEntryInput } from '@alga-psa/types';
import { resolveTicketTimeWorkItem } from '../../lib/ticketDataSource';
import { useTicketDataSource } from './TicketDataSourceContext';

export interface CommentTimeLogState {
  /** The author asked to log time with this comment. */
  isActive: boolean;
  /** What to submit; undefined while closed or not yet valid. */
  input: TicketCommentTimeEntryInput | undefined;
  /** Open but incomplete: posting now would silently drop the time the author asked for. */
  blocksSubmit: boolean;
  /** The duration shown is the suggested one. */
  isSuggested: boolean;
  open: () => void;
  reset: () => void;
  onDraftChange: (draft: CommentTimeLogDraft) => void;
}

/** A composer's "log time" state, shared by the conversation and timeline composers. */
export function useCommentTimeLog(available: boolean): CommentTimeLogState {
  const [isOpen, setIsOpen] = useState(false);
  const [draft, setDraft] = useState<CommentTimeLogDraft | null>(null);
  const open = useCallback(() => setIsOpen(true), []);
  const reset = useCallback(() => {
    setIsOpen(false);
    setDraft(null);
  }, []);
  const isActive = available && isOpen;
  const isValid = Boolean(draft?.isValid);
  return {
    isActive,
    input: isActive && isValid ? draft?.value : undefined,
    blocksSubmit: isActive && !isValid,
    isSuggested: isActive && Boolean(draft?.isSuggested),
    open,
    reset,
    onDraftChange: setDraft,
  };
}

interface CommentTimeLogControlProps {
  idPrefix: string;
  ticketId: string;
  state: CommentTimeLogState;
  disabled?: boolean;
  /** The comment is being scheduled: its time would be logged before it is posted. */
  isScheduled?: boolean;
  /** Minutes this ticket has been on screen, to prefill the duration. */
  getSuggestedMinutes?: () => number;
}

/**
 * The composer's optional "log time": one button until asked for, then scheduling's own time entry
 * fields. Untouched, it never affects the comment or a running stopwatch.
 */
export function CommentTimeLogControl({ idPrefix, ticketId, state, disabled, isScheduled, getSuggestedMinutes }: CommentTimeLogControlProps) {
  const { t } = useTranslation('features/tickets');
  const { renderCommentTimeLog } = useSchedulingCallbacks();
  const { session } = useStopwatch();
  const workItem = resolveTicketTimeWorkItem(useTicketDataSource(), { ticket_id: ticketId });
  const stopwatchSession =
    session && session.work_item_type === workItem.workItemType && session.work_item_id === workItem.workItemId
      ? session
      : null;

  if (!state.isActive) {
    return (
      <Button
        id={`${idPrefix}-log-time-toggle`}
        type="button"
        variant="soft"
        size="sm"
        className="shrink-0 whitespace-nowrap"
        onClick={state.open}
        disabled={disabled || isScheduled}
        aria-expanded={false}
        title={isScheduled
          ? t('conversation.timeLog.unavailableScheduled', 'Time cannot be logged with a scheduled comment')
          : undefined}
      >
        <Clock className="mr-1 h-4 w-4" aria-hidden="true" />
        {t('conversation.timeLog.logTime', 'Log time')}
      </Button>
    );
  }

  return (
    <div
      id={`${idPrefix}-log-time-panel`}
      role="group"
      aria-label={t('conversation.timeLog.logTime', 'Log time')}
      className="flex w-full items-start gap-toolbar"
    >
      <div className="min-w-0 space-y-1">
        {renderCommentTimeLog?.({
          idPrefix: `${idPrefix}-log-time`,
          ticketId,
          onChange: state.onDraftChange,
          disabled,
          stopwatchSession,
          getSuggestedMinutes,
        })}
        {stopwatchSession && (
          <p id={`${idPrefix}-log-time-stopwatch-hint`} className="text-xs text-[rgb(var(--color-text-500))]">
            {t('conversation.timeLog.fromStopwatch', 'From the stopwatch. Posting stops it.')}
          </p>
        )}
        {!stopwatchSession && state.isSuggested && (
          <p id={`${idPrefix}-log-time-suggested-hint`} className="text-xs text-[rgb(var(--color-text-500))]">
            {t('conversation.timeLog.fromTicketView', 'Time on this ticket. Adjust if needed.')}
          </p>
        )}
      </div>
      <Button
        id={`${idPrefix}-log-time-remove`}
        type="button"
        variant="ghost"
        size="sm"
        className="shrink-0"
        onClick={state.reset}
        disabled={disabled}
        aria-label={t('conversation.timeLog.remove', 'Do not log time')}
        title={t('conversation.timeLog.remove', 'Do not log time')}
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </Button>
    </div>
  );
}
