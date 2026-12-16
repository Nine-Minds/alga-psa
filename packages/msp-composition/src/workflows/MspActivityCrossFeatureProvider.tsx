'use client';

import { MspProjectDataSourceProvider } from '../projects/MspProjectDataSourceProvider';

import React, { useMemo, useCallback, useRef, type ReactNode } from 'react';
import {
  ActivityCrossFeatureProvider,
} from '@alga-psa/ui/context';
import type {
  ActivityCrossFeatureCallbacks,
  ActivityTicketDetailsRenderProps,
  ActivityTaskEditRenderProps,
  ActivityEntryPopupRenderProps,
  ActivityTimeEntryDialogRenderProps,
  ActivityConvertAdHocRenderProps,
  ActivityGroupControlRenderProps,
} from '@alga-psa/ui/context';

// Ticket imports
import TicketDetails from '@alga-psa/tickets/components/ticket/TicketDetails';
import { ticketDetailsInitialProps } from '../tickets/ticketDetailsInitialProps';
import { QuickAddTicket } from '@alga-psa/tickets/components/QuickAddTicket';
import { renderQuickAddAssetPicker } from '../tickets/renderQuickAddAssetPicker';
import { getConsolidatedTicketData } from '@alga-psa/tickets/actions/optimizedTicketActions';

// Client imports
import { getAllContacts } from '@alga-psa/clients/actions/queryActions';

// Project imports
import TaskEdit from '@alga-psa/projects/components/TaskEdit';
import ConvertAdHocToProjectTaskDialog from '@alga-psa/projects/components/ConvertAdHocToProjectTaskDialog';
import { getTaskWithDetails } from '@alga-psa/projects/actions/projectTaskActions';
import { getProjects, getProjectsWithPhases } from '@alga-psa/projects/actions/projectActions';

// Scheduling imports
import { getScheduleEntries, getScheduleEntryById } from '@alga-psa/scheduling/actions/scheduleActions';
import { getTimeEntryById, saveTimeEntry } from '@alga-psa/scheduling/actions/timeEntryActions';
import EntryPopup from '@alga-psa/scheduling/components/schedule/EntryPopup';
import TimeEntryDialog from '@alga-psa/scheduling/components/time-management/time-entry/time-sheet/TimeEntryDialog';

// Document imports
import { getBlockContent, updateBlockContent } from '@alga-psa/documents/actions/documentBlockContentActions';

// "My group" control (ticket / project-task detail screens) and the workspace-wide store that
// backs it and the activities board. Hosts reach the control only through the cross-feature
// context, so tickets/projects/scheduling never depend on user-activities.
import { ActivityGroupControl } from '@alga-psa/user-activities/components/ActivityGroupControl';
import { MyActivityGroupsProvider } from '@alga-psa/user-activities/components/MyActivityGroupsProvider';

// Workflow-task (EE-only) cross-feature members. Resolves to a CE stub that supplies
// nothing, and in the EE app build to the real TaskForm + task-inbox actions. Keeping
// this behind the alias is what lets msp-composition stay CE-safe (no @alga-psa/workflows).
import { getWorkflowTaskCrossFeatureMembers } from '@alga-psa/user-activities/client/workflow-tasks';

export function MspActivityCrossFeatureProvider({ children }: { children: ReactNode }) {
  const renderTicketDetailsRef = useRef<(props: ActivityTicketDetailsRenderProps) => ReactNode>(null);
  const renderTaskEditRef = useRef<(props: ActivityTaskEditRenderProps) => ReactNode>(null);
  const renderEntryPopupRef = useRef<(props: ActivityEntryPopupRenderProps) => ReactNode>(null);
  const renderTimeEntryDialogRef = useRef<(props: ActivityTimeEntryDialogRenderProps) => ReactNode>(null);
  const renderConvertAdHocToTicketRef = useRef<(props: ActivityConvertAdHocRenderProps) => ReactNode>(null);
  const renderConvertAdHocToProjectTaskRef = useRef<(props: ActivityConvertAdHocRenderProps) => ReactNode>(null);

  renderTicketDetailsRef.current = (props: ActivityTicketDetailsRenderProps) => {
    const d = props.consolidatedData;
    return (
      <TicketDetails
        isInDrawer={props.isInDrawer}
        initialTicket={d.ticket}
        initialComments={d.comments}
        initialBoard={d.board}
        initialClient={d.client}
        initialContacts={d.contacts}
        initialContactInfo={d.contactInfo}
        initialDisplayTags={d.displayTags}
        {...ticketDetailsInitialProps(d)}
        initialAdditionalAgents={d.additionalAgents}
        statusOptions={d.options.status}
        agentOptions={d.options.agent}
        boardOptions={d.options.board}
        priorityOptions={d.options.priority}
        initialCategories={d.categories}
        initialLocations={d.locations}
        initialAgentSchedules={d.agentSchedules}
        currentUser={props.currentUser}
        initialUserMap={d.userMap}
        initialAvailableAgents={d.availableAgents}
        onClose={props.onClose}
        onSaved={props.onSaved}
      />
    );
  };

  renderTaskEditRef.current = (props: ActivityTaskEditRenderProps) => (
    <MspProjectDataSourceProvider>
      <TaskEdit
        inDrawer={props.inDrawer}
        users={props.users}
        phase={props.phase}
        task={props.task}
        onClose={props.onClose}
        onTaskUpdated={props.onTaskUpdated}
      />
    </MspProjectDataSourceProvider>
  );

  renderEntryPopupRef.current = (props: ActivityEntryPopupRenderProps) => (
    <EntryPopup
      canAssignMultipleAgents={props.canAssignMultipleAgents}
      users={props.users}
      currentUserId={props.currentUserId}
      event={props.event}
      onClose={props.onClose}
      onSave={props.onSave}
      isInDrawer={props.isInDrawer}
      canModifySchedule={props.canModifySchedule}
      focusedTechnicianId={props.focusedTechnicianId}
      canAssignOthers={props.canAssignOthers}
      viewOnly={props.viewOnly}
    />
  );

  renderTimeEntryDialogRef.current = (props: ActivityTimeEntryDialogRenderProps) => (
    <TimeEntryDialog
      id={props.id}
      isOpen={props.isOpen}
      onClose={props.onClose}
      onSave={props.onSave}
      workItem={props.workItem}
      date={props.date}
      existingEntries={props.existingEntries}
      timePeriod={props.timePeriod}
      isEditable={props.isEditable}
      inDrawer={props.inDrawer}
      timeSheetId={props.timeSheetId}
    />
  );

  renderConvertAdHocToTicketRef.current = (props: ActivityConvertAdHocRenderProps) => (
    <QuickAddTicket
      open
      onOpenChange={(isOpen) => {
        if (!isOpen) props.onClose();
      }}
      onTicketAdded={() => {
        void props.onConverted();
        props.onClose();
      }}
      prefilledTitle={props.title}
      prefilledDescription={props.description}
      prefilledAssignedTo={props.assignedTo ?? undefined}
      renderAssetPicker={renderQuickAddAssetPicker}
    />
  );

  renderConvertAdHocToProjectTaskRef.current = (props: ActivityConvertAdHocRenderProps) => (
    <MspProjectDataSourceProvider>
      <ConvertAdHocToProjectTaskDialog
        isOpen
        onClose={props.onClose}
        title={props.title}
        description={props.description}
        assignedTo={props.assignedTo}
        onConverted={props.onConverted}
      />
    </MspProjectDataSourceProvider>
  );

  const renderTicketDetails = useCallback(
    (props: ActivityTicketDetailsRenderProps) => renderTicketDetailsRef.current!(props),
    []
  );
  const renderConvertAdHocToTicket = useCallback(
    (props: ActivityConvertAdHocRenderProps) => renderConvertAdHocToTicketRef.current!(props),
    []
  );
  const renderConvertAdHocToProjectTask = useCallback(
    (props: ActivityConvertAdHocRenderProps) => renderConvertAdHocToProjectTaskRef.current!(props),
    []
  );
  const renderTaskEdit = useCallback(
    (props: ActivityTaskEditRenderProps) => renderTaskEditRef.current!(props),
    []
  );
  const renderEntryPopup = useCallback(
    (props: ActivityEntryPopupRenderProps) => renderEntryPopupRef.current!(props),
    []
  );
  const renderActivityGroupControl = useCallback(
    (props: ActivityGroupControlRenderProps) => <ActivityGroupControl {...props} />,
    []
  );
  const renderTimeEntryDialog = useCallback(
    (props: ActivityTimeEntryDialogRenderProps) => renderTimeEntryDialogRef.current!(props),
    []
  );

  // EE-only workflow-task members (getTaskDetails/dismiss/hide/unhide/renderWorkflowTaskForm).
  // Empty object in CE; real implementations in EE via the build-aliased import.
  const workflowTaskMembers = useMemo(() => getWorkflowTaskCrossFeatureMembers(), []);

  const value = useMemo<ActivityCrossFeatureCallbacks>(
    () => ({
      renderTicketDetails,
      renderTaskEdit,
      renderEntryPopup,
      renderTimeEntryDialog,
      renderConvertAdHocToTicket,
      renderConvertAdHocToProjectTask,
      renderActivityGroupControl,
      getConsolidatedTicketData,
      getTaskWithDetails,
      getScheduleEntries,
      getScheduleEntryById,
      getTimeEntryById,
      saveTimeEntry,
      getBlockContent,
      updateBlockContent,
      getProjects,
      getProjectsWithPhases,
      getAllContacts,
      ...workflowTaskMembers,
    }),
    [renderTicketDetails, renderTaskEdit, renderEntryPopup, renderTimeEntryDialog, renderConvertAdHocToTicket, renderConvertAdHocToProjectTask, renderActivityGroupControl, workflowTaskMembers]
  );

  return (
    <ActivityCrossFeatureProvider value={value}>
      <MyActivityGroupsProvider>
        {children}
      </MyActivityGroupsProvider>
    </ActivityCrossFeatureProvider>
  );
}
