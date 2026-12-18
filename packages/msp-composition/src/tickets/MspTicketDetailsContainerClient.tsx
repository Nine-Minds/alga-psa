'use client';

import { MspProjectDataSourceProvider } from '../projects/MspProjectDataSourceProvider';

import React, { useCallback } from 'react';
import TicketDetailsContainer from '@alga-psa/tickets/components/ticket/TicketDetailsContainer';
import { useTicketDataSource } from '@alga-psa/tickets/components/ticket/TicketDataSourceContext';
import ContactDetailsView from '@alga-psa/clients/components/contacts/ContactDetailsView';
import { useContactGroupDrawers } from '@alga-psa/clients/components/contacts/groups/useContactGroupDrawers';
import ClientQuickView from '@alga-psa/clients/components/clients/ClientQuickView';
import type { IClient, IContact, ITicketLinkedTask, SurveyTicketSatisfactionSummary } from '@alga-psa/types';
import CreateTaskFromTicketDialog from '@alga-psa/projects/components/CreateTaskFromTicketDialog';
import LinkTicketToTaskDialog from '@alga-psa/projects/components/LinkTicketToTaskDialog';
import TicketLinkedTasksBadge from '@alga-psa/projects/components/TicketLinkedTasksBadge';
import QuickInvoiceTicketDialog from '@alga-psa/billing/components/ticket/QuickInvoiceTicketDialog';
import { ReceiveEquipmentDialog } from './ReceiveEquipmentDialog';
import { TicketIntegrationProvider } from '@alga-psa/projects/context/TicketIntegrationContext';
import { useTicketIntegrationValue } from '../projects/useTicketIntegrationValue';
import {
  CreateWorkflowFromTicketDialog,
  createWorkflowFromTicketEnabled,
} from '@alga-psa/workflows/ticket-actions';
import TicketSurveySummaryCard from '@alga-psa/surveys/components/TicketSurveySummaryCard';
import { MspClientCrossFeatureProvider } from '../clients/MspClientCrossFeatureProvider';
import {
  deleteDraftClipboardImages,
  uploadTicketAttachmentDocument
} from './composedClipboardActions';
import { resolveTicketAttachmentViewUrl } from './ticketAttachmentViewUrl';

type MspTicketDetailsContainerClientProps = Omit<
  React.ComponentProps<typeof TicketDetailsContainer>,
  'renderContactDetails' | 'renderClientDetails' | 'surveySummaryCard' | 'renderQuickInvoice' | 'renderReceiveEquipment' | 'renderCreateWorkflowFromTicket'
> & {
  surveySummary?: SurveyTicketSatisfactionSummary | null;
  isAlgaDeskMode?: boolean;
  /** Server-started linked-tasks promise for the TicketLinkedTasksBadge. */
  linkedTasksStream?: Promise<ITicketLinkedTask[] | { actionError: string } | { permissionError: string }>;
};

export default function MspTicketDetailsContainerClient({
  surveySummary,
  isAlgaDeskMode = false,
  linkedTasksStream,
  ...props
}: MspTicketDetailsContainerClientProps) {
  const ticketIntegrationValue = useTicketIntegrationValue();
  // The contact drawer's interaction feed is the same MSP record the ticket's Calls and emails tile shows.
  const showContactInteractions = useTicketDataSource().capabilities.interactions;
  const { openQuickView: openContactGroupQuickView } = useContactGroupDrawers();
  const onContactGroupClick = useCallback((groupId: string) => {
    void openContactGroupQuickView(groupId);
  }, [openContactGroupQuickView]);

  const renderContactDetails = useCallback(
    ({ id, contact, clients, userId }: { id: string; contact: IContact; clients: IClient[]; userId?: string }) => {
      return (
        <ContactDetailsView
          id={id}
          initialContact={contact}
          clients={clients}
          isInDrawer={true}
          userId={userId}
          quickView={true}
          showDocuments={false}
          showInteractions={showContactInteractions}
          clientReadOnly={true}
        />
      );
    },
    [showContactInteractions]
  );

  const renderCreateProjectTask = useCallback(
    ({ ticket, additionalAgents }: { ticket: any; additionalAgents?: { user_id: string; name: string }[] }) => (
      <>
        <MspProjectDataSourceProvider>
          {ticket.ticket_id && (
            <TicketLinkedTasksBadge ticketId={ticket.ticket_id} initialTasks={linkedTasksStream} />
          )}
          <CreateTaskFromTicketDialog ticket={{ ...ticket, additional_agents: additionalAgents }} />
        </MspProjectDataSourceProvider>
        <LinkTicketToTaskDialog ticket={ticket} />
      </>
    ),
    [linkedTasksStream]
  );

  const renderQuickInvoice = useCallback(
    ({ ticket }: { ticket: { ticket_id?: string; ticket_number?: string | null; title?: string | null } }) => (
      <QuickInvoiceTicketDialog ticket={ticket} />
    ),
    []
  );

  const renderReceiveEquipment = useCallback(
    ({ ticket }: { ticket: { ticket_id?: string; ticket_number?: string | null; title?: string | null; client_id?: string | null } }) => (
      <ReceiveEquipmentDialog ticket={ticket} />
    ),
    []
  );

  const renderCreateWorkflowFromTicket = useCallback(
    (args: React.ComponentProps<typeof CreateWorkflowFromTicketDialog>) => (
      <CreateWorkflowFromTicketDialog {...args} />
    ),
    []
  );

  const renderClientDetails = useCallback(
    ({ id, client }: { id: string; client: IClient }) => {
      return (
        <MspClientCrossFeatureProvider>
          <ClientQuickView id={id} client={client} isInDrawer={true} quickView={true} />
        </MspClientCrossFeatureProvider>
      );
    },
    []
  );

  return (
    <TicketIntegrationProvider value={ticketIntegrationValue}>
      <TicketDetailsContainer
        {...props}
        surveySummaryCard={
          !isAlgaDeskMode && surveySummary !== undefined
            ? <TicketSurveySummaryCard summary={surveySummary} />
            : undefined
        }
        renderContactDetails={renderContactDetails}
        onContactGroupClick={onContactGroupClick}
        renderCreateProjectTask={isAlgaDeskMode ? undefined : renderCreateProjectTask}
        renderQuickInvoice={isAlgaDeskMode ? undefined : renderQuickInvoice}
        renderReceiveEquipment={isAlgaDeskMode ? undefined : renderReceiveEquipment}
        renderCreateWorkflowFromTicket={
          createWorkflowFromTicketEnabled && !isAlgaDeskMode ? renderCreateWorkflowFromTicket : undefined
        }
        renderClientDetails={renderClientDetails}
        isAlgaDeskMode={isAlgaDeskMode}
        hideSlaStatus={isAlgaDeskMode}
        hideBilling={isAlgaDeskMode}
        hideScheduling={isAlgaDeskMode}
        hideTimeEntry={isAlgaDeskMode}
        hideMaterials={isAlgaDeskMode}
        uploadTicketAttachmentAction={uploadTicketAttachmentDocument}
        deleteDraftTicketAttachmentImagesAction={deleteDraftClipboardImages}
        resolveTicketAttachmentViewUrl={resolveTicketAttachmentViewUrl}
        disableAttachmentFolderSelection={isAlgaDeskMode}
        disableAttachmentSharing={isAlgaDeskMode}
        disableAttachmentLinking={isAlgaDeskMode}
        disableAgentSchedule={isAlgaDeskMode}
      />
    </TicketIntegrationProvider>
  );
}
