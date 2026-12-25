'use client';

import React, { createContext, useContext } from 'react';
import { Alert, AlertDescription } from '../components/Alert';
import { toast } from 'react-hot-toast';
import { translate, useTranslation } from '../lib/i18n/client';
import type {
  StopwatchSessionView,
  TicketCommentTimeEntryInput,
  TimeEntryWorkItemContext,
  TicketTimeEntriesSummary,
} from '@alga-psa/types';
import type {
  ActionMessageError,
  ActionPermissionError,
} from '../lib/errorHandling';

export type OpenDrawerFn = (
  content: React.ReactNode,
  onMount?: () => Promise<void>,
  onClose?: () => void,
  width?: string
) => void;

/**
 * A work item (e.g. a ticket) that schedule entries are created or edited
 * for. Shared by every scheduling surface a ticket page can open: the
 * "schedule time" drawer, the agent calendar drawer, and existing-entry edits.
 */
export interface WorkItemScheduleContext {
  workItemId: string;
  workItemType: 'ticket';
  /** Pre-fills the entry title and the selected work item label. */
  title: string;
  clientName?: string | null;
  /**
   * Who a new entry is for when the surface has no better answer (e.g. the
   * ticket's assignee). Falls back to the current user.
   */
  defaultAssigneeId?: string | null;
  /** Called after an entry is created, updated or deleted so the host can refresh. */
  onScheduled?: () => void;
}

/** What the comment composer's time fields report on every change. */
export interface CommentTimeLogDraft {
  value: TicketCommentTimeEntryInput;
  /** False while the entry could not be saved as it stands (no duration, no service, ...). */
  isValid: boolean;
  /** The duration is still the suggested one, not something the author entered. */
  isSuggested?: boolean;
  /** Zone used to display the retained fields while the scheduling settings load. */
  timeZone?: string;
}

/** Authored field state, including which values still follow the clock or service defaults. */
export interface CommentTimeLogFieldDraft {
  edits: { start: number | null; end: number | null; minutes: number | null };
  pickedServiceId: string | null;
  isBillable: boolean;
  stopwatchSessionId: string | null;
  hadStopwatchSession: boolean;
}

export interface CommentTimeLogFieldsProps {
  idPrefix: string;
  ticketId: string;
  onChange: (draft: CommentTimeLogDraft) => void;
  fields: CommentTimeLogFieldDraft | undefined;
  onFieldsChange: (fields: CommentTimeLogFieldDraft) => void;
  draft: CommentTimeLogDraft | undefined;
  disabled?: boolean;
  /** The viewer's open stopwatch on this ticket: prefills the duration and is closed by the submit. */
  stopwatchSession?: StopwatchSessionView | null;
  /** Minutes to prefill when there is no such session. Read again while the fields are open. */
  getSuggestedMinutes?: () => number;
}

export interface SchedulingCallbacks {
  renderAgentSchedule: (
    agentId: string,
    workItemContext?: WorkItemScheduleContext
  ) => React.ReactNode;
  launchTimeEntry: (params: {
    openDrawer: OpenDrawerFn;
    closeDrawer: () => void;
    context: TimeEntryWorkItemContext;
    onComplete?: () => void;
    existingEntryId?: string;
  }) => Promise<void>;
  /**
   * Opens the schedule-entry editor in the global drawer, pre-scoped to the
   * given work item: a new entry by default, or `existingEntryId` to edit one.
   */
  launchScheduleEntry: (params: {
    openDrawer: OpenDrawerFn;
    closeDrawer: () => void;
    context: WorkItemScheduleContext;
    onComplete?: () => void;
    existingEntryId?: string;
  }) => Promise<void>;
  /**
   * The duration, service and billable fields for time logged together with a ticket comment.
   * Null when this viewer cannot log time that way; the composer then does not offer it.
   */
  renderCommentTimeLog: ((props: CommentTimeLogFieldsProps) => React.ReactNode) | null;
  fetchTimeEntriesForTicket: (ticketId: string) => Promise<TicketTimeEntriesSummary>;
  deleteTimeEntry: (entryId: string) => Promise<void | ActionMessageError | ActionPermissionError>;
}

function AgentScheduleFallback({ agentId }: { agentId: string }) {
  const { t } = useTranslation('msp/schedule');
  return (
    <div className="p-4">
      <Alert>
        <AlertDescription>
          {t('fallback.agentSchedule', { agentId, defaultValue: `Agent schedule view is now owned by Scheduling. (agentId: ${agentId})` })}
        </AlertDescription>
      </Alert>
    </div>
  );
}

const defaultSchedulingCallbacks: SchedulingCallbacks = {
  renderAgentSchedule: (agentId: string) => <AgentScheduleFallback agentId={agentId} />,
  launchTimeEntry: async () => {
    toast(translate('msp/schedule', 'fallback.timeEntry', { defaultValue: 'Time entry is managed in Scheduling.' }));
  },
  launchScheduleEntry: async () => {
    toast(translate('msp/schedule', 'fallback.scheduling', { defaultValue: 'Scheduling is managed in Scheduling.' }));
  },
  renderCommentTimeLog: null,
  fetchTimeEntriesForTicket: async () => ({
    entries: [],
    ownTotalMinutes: 0,
    ownEntryCount: 0,
    othersTotalMinutes: 0,
    othersEntryCount: 0,
    othersVisibleMinutes: 0,
    othersVisibleCount: 0,
    othersHiddenMinutes: 0,
    othersHiddenCount: 0,
    totalMinutes: 0,
  }),
  deleteTimeEntry: async () => {
    toast(translate('msp/schedule', 'fallback.timeEntry', { defaultValue: 'Time entry is managed in Scheduling.' }));
  },
};

const SchedulingContext = createContext<SchedulingCallbacks>(defaultSchedulingCallbacks);

export const SchedulingCallbackProvider = SchedulingContext.Provider;

export function useSchedulingCallbacks(): SchedulingCallbacks {
  return useContext(SchedulingContext);
}

export { SchedulingContext };
