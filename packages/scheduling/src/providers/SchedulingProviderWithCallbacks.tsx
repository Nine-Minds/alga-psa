'use client';

import React, { useMemo } from 'react';
import dynamic from 'next/dynamic';
import { SchedulingCallbackProvider } from '@alga-psa/ui/context';
import type { SchedulingCallbacks } from '@alga-psa/ui/context';
import { fetchTimeEntriesForTicket } from '../actions/timeEntryTicketActions';
import { deleteTimeEntry } from '../actions/timeEntryActions';
import { useTimeEntryMode } from '../context/TimeEntryModeContext';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

const LazyAgentScheduleView = dynamic(
  () => import('../components/schedule/AgentScheduleView'),
  { ssr: false }
);

const LazyCommentTimeLogFields = dynamic(
  () => import('../components/time-management/time-entry/time-sheet/CommentTimeLogFields')
    .then((mod) => mod.CommentTimeLogFields),
  { ssr: false }
);

interface SchedulingProviderWithCallbacksProps {
  children: React.ReactNode;
}

export const SchedulingProviderWithCallbacks: React.FC<SchedulingProviderWithCallbacksProps> = ({ children }) => {
  // Seat technicians record effort without a service or billing, which these fields require. Decided here
  // because this provider wraps every ticket drawer, and drawers do not receive the viewer's capabilities.
  const operationalMode = useTimeEntryMode() === 'operational';
  const callbacks = useMemo<SchedulingCallbacks>(() => ({
    renderAgentSchedule: (agentId, workItemContext) => (
      <LazyAgentScheduleView agentId={agentId} workItemContext={workItemContext} />
    ),
    launchTimeEntry: async (params) => {
      const { launchTimeEntryForWorkItem } = await import('../lib/timeEntryLauncher');
      return launchTimeEntryForWorkItem(params);
    },
    launchScheduleEntry: async (params) => {
      const { launchScheduleEntryForWorkItem } = await import('../lib/scheduleEntryLauncher');
      return launchScheduleEntryForWorkItem(params);
    },
    renderCommentTimeLog: operationalMode ? null : (props) => <LazyCommentTimeLogFields {...props} />,
    fetchTimeEntriesForTicket: async (ticketId) => {
      const result = await fetchTimeEntriesForTicket(ticketId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      return result;
    },
    deleteTimeEntry: (entryId) => deleteTimeEntry(entryId),
  }), [operationalMode]);

  return (
    <SchedulingCallbackProvider value={callbacks}>
      {children}
    </SchedulingCallbackProvider>
  );
};
