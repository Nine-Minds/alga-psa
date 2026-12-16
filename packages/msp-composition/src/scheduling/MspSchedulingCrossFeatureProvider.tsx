'use client';

import { MspProjectDataSourceProvider } from '../projects/MspProjectDataSourceProvider';

import React, { useMemo, useCallback, useRef, type ReactNode } from 'react';
import {
  SchedulingCrossFeatureProvider,
} from '@alga-psa/scheduling/context/SchedulingCrossFeatureContext';
import type {
  SchedulingCrossFeatureCallbacks,
  SchedulingTicketDetailsRenderProps,
  SchedulingInteractionDetailsRenderProps,
  SchedulingTaskEditRenderProps,
} from '@alga-psa/scheduling/context/SchedulingCrossFeatureContext';

// Ticket imports
import TicketDetails from '@alga-psa/tickets/components/ticket/TicketDetails';
import { ticketDetailsInitialProps } from '../tickets/ticketDetailsInitialProps';
import { getConsolidatedTicketData } from '@alga-psa/tickets/actions/optimizedTicketActions';

// Client imports
import InteractionDetails from '@alga-psa/clients/components/interactions/InteractionDetails';
import { getInteractionById } from '@alga-psa/clients/actions/queryActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

// Project imports
import TaskEdit from '@alga-psa/projects/components/TaskEdit';
// Billing imports
import { getProjectTaskPaymentWarning } from '@alga-psa/billing/actions/projectBillingWarningActions';
import { getTaskById } from '@alga-psa/projects/actions/projectTaskActions';
import { getProjectMetadata, getProjectPhase, getProjectTreeData } from '@alga-psa/projects/actions/projectActions';

export function MspSchedulingCrossFeatureProvider({ children }: { children: ReactNode }) {
  // Use refs for render callbacks to prevent context value instability
  const renderTicketDetailsRef = useRef<(props: SchedulingTicketDetailsRenderProps) => ReactNode>(null);
  const renderInteractionDetailsRef = useRef<(props: SchedulingInteractionDetailsRenderProps) => ReactNode>(null);
  const renderTaskEditRef = useRef<(props: SchedulingTaskEditRenderProps) => ReactNode>(null);

  renderTicketDetailsRef.current = (props: SchedulingTicketDetailsRenderProps) => {
    const ticketData = props.consolidatedData;
    return (
      <TicketDetails
        isInDrawer={props.isInDrawer}
        initialTicket={ticketData.ticket}
        initialBundle={ticketData.bundle}
        aggregatedChildClientComments={ticketData.aggregatedChildClientComments}
        initialComments={ticketData.comments}
        initialDocuments={ticketData.documents}
        initialBoard={ticketData.board}
        initialClient={ticketData.client}
        initialContacts={ticketData.contacts}
        initialContactInfo={ticketData.contactInfo}
        initialDisplayTags={ticketData.displayTags}
        {...ticketDetailsInitialProps(ticketData)}
        initialAdditionalAgents={ticketData.additionalAgents}
        initialAvailableAgents={ticketData.availableAgents}
        initialUserMap={ticketData.userMap}
        initialContactMap={ticketData.contactMap}
        statusOptions={ticketData.options.status}
        agentOptions={ticketData.options.agent}
        boardOptions={ticketData.options.board}
        priorityOptions={ticketData.options.priority}
        initialCategories={ticketData.categories}
        initialLocations={ticketData.locations}
        initialAgentSchedules={ticketData.agentSchedules}
        currentUser={props.currentUser}
      />
    );
  };

  renderInteractionDetailsRef.current = (props: SchedulingInteractionDetailsRenderProps) => (
    <InteractionDetails
      interaction={props.interaction}
      isInDrawer={props.isInDrawer}
    />
  );

  renderTaskEditRef.current = (props: SchedulingTaskEditRenderProps) => (
    <MspProjectDataSourceProvider>
      <TaskEdit
        task={props.task}
        phase={props.phase}
        phases={props.phases}
        users={props.users}
        inDrawer={props.inDrawer}
        onClose={props.onClose}
        onTaskUpdated={props.onTaskUpdated}
        projectTreeData={props.projectTreeData}
      />
    </MspProjectDataSourceProvider>
  );

  const renderTicketDetails = useCallback(
    (props: SchedulingTicketDetailsRenderProps) => renderTicketDetailsRef.current!(props),
    []
  );

  const renderInteractionDetails = useCallback(
    (props: SchedulingInteractionDetailsRenderProps) => renderInteractionDetailsRef.current!(props),
    []
  );

  const renderTaskEdit = useCallback(
    (props: SchedulingTaskEditRenderProps) => renderTaskEditRef.current!(props),
    []
  );
  const getSchedulingInteractionById = useCallback(async (interactionId: string) => {
    const result = await getInteractionById(interactionId);
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      throw new Error(getErrorMessage(result));
    }
    return result;
  }, []);

  const value = useMemo<SchedulingCrossFeatureCallbacks>(
    () => ({
      renderTicketDetails,
      renderInteractionDetails,
      renderTaskEdit,
      getConsolidatedTicketData,
      getInteractionById: getSchedulingInteractionById,
      getTaskById,
      getProjectPhase,
      getProjectMetadata,
      getProjectTreeData,
      getProjectTaskPaymentWarning,
    }),
    [renderTicketDetails, renderInteractionDetails, renderTaskEdit, getSchedulingInteractionById]
  );

  return (
    <SchedulingCrossFeatureProvider value={value}>
      {children}
    </SchedulingCrossFeatureProvider>
  );
}
