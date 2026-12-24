'use client';

import React, { useMemo, useCallback, type ReactNode } from 'react';
import { ClientCrossFeatureProvider } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import type { ClientCrossFeatureCallbacks, QuickAddTicketRenderProps, SurveySummaryRenderProps, ClientAssetsRenderProps, ClientAuditsRenderProps, LocationEquipmentRenderProps, HourBlocksSectionRenderProps, ClientOpportunitiesRenderProps, ClientTicketsRenderProps, ClientRecurringTicketsRenderProps, ContactTicketsRenderProps, ContractWizardRenderProps, ContractQuickAddRenderProps, ClientBillingProfileSpendRenderProps, ClientUnresolvedChargeReviewRenderProps, ScheduleTeamsMeetingFromClientInput, RenderClientCoManagedIntegration } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import { ClientOpportunitiesTab } from '@alga-psa/opportunities/components';
import type { ClientLifecycleStatus } from '@alga-psa/types';
import { QuickAddTicket } from '@alga-psa/tickets/components/QuickAddTicket';
import { renderQuickAddAssetPicker } from '../tickets/renderQuickAddAssetPicker';
import { getTicketFormOptions } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { MspRecurringTicketsClientSection } from '../tickets/MspRecurringTickets';
import { useTicketDetailsDrawer } from './useTicketDetailsDrawer';
import { useOpportunityDetailsDrawer } from './useOpportunityDetailsDrawer';
import ClientSurveySummaryCard from '@alga-psa/surveys/components/ClientSurveySummaryCard';
import { getSlaPolicies } from '@alga-psa/sla/actions/slaActions';
import HourBlocksSection from '@alga-psa/billing/components/hour-blocks/HourBlocksSection';
import { ContractWizard } from '@alga-psa/billing/components/billing-dashboard/contracts/ContractWizard';
import { ContractDialog } from '@alga-psa/billing/components/billing-dashboard/contracts/ContractDialog';
import { ForceModalContext } from '@alga-psa/ui/components/ModalityContext';
import { SpendByBillingProfileReport } from '@alga-psa/billing/components/billing-dashboard/reports/SpendByBillingProfileReport';
import { UnresolvedChargeReview } from '@alga-psa/billing/components/billing-dashboard/UnresolvedChargeReview';
import { getTeamsMeetingCapability } from '@alga-psa/scheduling/actions/appointmentRequestManagementActions';
import { scheduleTeamsMeeting as scheduleTeamsMeetingAction } from '@alga-psa/scheduling/actions/onlineMeetingSchedulingActions';
import { refreshMeetingRecordings } from '@alga-psa/scheduling/actions/onlineMeetingArtifactActions';
import { getClientSoftwareSummary } from '@alga-psa/assets/actions/softwareActions';
import { hasAssetAuditReadAccess } from '@alga-psa/assets/actions/assetAuditActions';
import { HolderEquipmentSection } from '@alga-psa/assets/components/equipment/HolderEquipmentSection';
import { MspAssetAudits } from '../assets/MspAssetAudits';
import ClientAssets from './MspClientAssets';
import MspClientTickets from './MspClientTickets';
import MspContactTickets from './MspContactTickets';
import QuickViewLocationEquipment from './MspQuickViewLocationEquipment';
import {
  getProjectClientQuickView,
  getProjectClientLocationsQuickView,
  updateProjectClientQuickView,
  updateProjectClientLocationQuickView,
  mutateProjectClientLocationQuickView,
} from '@alga-psa/projects/actions/projectActions';
import { loadQuickViewContacts, loadQuickViewLocationContacts } from './quickViewContacts';

export function MspClientCrossFeatureProvider({ children, clientCoManagedIntegration }: {
  children: ReactNode;
  /** App-owned co-managed integration injected from the server workspace, never imported here. */
  clientCoManagedIntegration?: RenderClientCoManagedIntegration;
}) {
  const openTicketDetails = useTicketDetailsDrawer();
  const openOpportunityDetails = useOpportunityDetailsDrawer();

  const renderQuickAddTicket = useCallback(
    (props: QuickAddTicketRenderProps) => (
      <QuickAddTicket
        id={props.id}
        open={props.open}
        onOpenChange={props.onOpenChange}
        onTicketAdded={props.onTicketAdded}
        prefilledClient={props.prefilledClient}
        prefilledContact={props.prefilledContact}
        prefilledDescription={props.prefilledDescription}
        renderAssetPicker={renderQuickAddAssetPicker}
      />
    ),
    []
  );

  const renderSurveySummaryCard = useCallback(
    (props: SurveySummaryRenderProps) => (
      <ClientSurveySummaryCard summary={props.summary} />
    ),
    []
  );

  const renderClientAssets = useCallback(
    (props: ClientAssetsRenderProps) => (
      <ClientAssets clientId={props.clientId} />
    ),
    []
  );

  // Site audits are client-keyed, so the tenant list serves the client tab
  // pre-filtered. The asset:read probe comes along the same seam: the clients
  // package cannot import @alga-psa/assets to ask for itself.
  const renderClientAudits = useCallback(
    (props: ClientAuditsRenderProps) => <MspAssetAudits clientId={props.clientId} />,
    []
  );

  const renderLocationEquipment = useCallback(
    (props: LocationEquipmentRenderProps) => (
      <HolderEquipmentSection
        holderKind="location"
        holderId={props.locationId}
        id={`client-location-equipment-${props.locationId}`}
        variant="embedded"
      />
    ),
    []
  );

  const hasClientAuditsAccess = useCallback(() => hasAssetAuditReadAccess(), []);

  const renderHourBlocksSection = useCallback(
    (props: HourBlocksSectionRenderProps) => (
      <HourBlocksSection clientId={props.clientId} currencyCode={props.currencyCode} />
    ),
    []
  );

  const renderClientOpportunities = useCallback(
    (props: ClientOpportunitiesRenderProps) => (
      <ClientOpportunitiesTab
        clientId={props.clientId}
        clientName={props.clientName}
        clientLifecycleStatus={props.clientLifecycleStatus as ClientLifecycleStatus | null | undefined}
        onOpen={openOpportunityDetails}
      />
    ),
    [openOpportunityDetails]
  );

  const renderClientBillingProfileSpend = useCallback(
    (props: ClientBillingProfileSpendRenderProps) => (
      <SpendByBillingProfileReport clientId={props.clientId} />
    ),
    []
  );

  const renderClientUnresolvedChargeReview = useCallback(
    (props: ClientUnresolvedChargeReviewRenderProps) => (
      <UnresolvedChargeReview
        clientId={props.clientId}
        windowStart={props.windowStart}
        windowEnd={props.windowEnd}
      />
    ),
    []
  );

  const renderClientRecurringTickets = useCallback(
    (props: ClientRecurringTicketsRenderProps) => <MspRecurringTicketsClientSection clientId={props.clientId} />,
    []
  );

  const renderClientTickets = useCallback(
    (props: ClientTicketsRenderProps) => (
      <MspClientTickets
        clientId={props.clientId}
        clientName={props.clientName}
        initialBoards={props.initialBoards}
        initialStatuses={props.initialStatuses}
        initialPriorities={props.initialPriorities}
        initialCategories={props.initialCategories}
        initialCategoryAliases={props.initialCategoryAliases}
        initialTags={props.initialTags}
        initialUsers={props.initialUsers}
      />
    ),
    []
  );

  const renderContactTickets = useCallback(
    (props: ContactTicketsRenderProps) => (
      <MspContactTickets
        contactId={props.contactId}
        contactName={props.contactName}
        clientId={props.clientId}
        clientName={props.clientName}
        initialBoards={props.initialBoards}
        initialStatuses={props.initialStatuses}
        initialPriorities={props.initialPriorities}
        initialCategories={props.initialCategories}
        initialCategoryAliases={props.initialCategoryAliases}
        initialTags={props.initialTags}
        initialUsers={props.initialUsers}
      />
    ),
    []
  );

  const renderContractWizard = useCallback(
    (props: ContractWizardRenderProps) => (
      // The client Billing tab hosts this in a focus-view Drawer. Pop the wizard
      // as a real modal so the form gets the full viewport instead of being
      // squeezed into the drawer panel.
      <ForceModalContext.Provider value={true}>
        <ContractWizard
          open={props.open}
          onOpenChange={props.onOpenChange}
          onComplete={props.onComplete}
          initialClientId={props.clientId}
        />
      </ForceModalContext.Provider>
    ),
    []
  );

  const renderContractQuickAdd = useCallback(
    (props: ContractQuickAddRenderProps) => (
      <ForceModalContext.Provider value={true}>
        <ContractDialog
          isOpen={props.open}
          onOpenChange={props.onOpenChange}
          onContractSaved={props.onSaved}
          initialClientId={props.clientId}
        />
      </ForceModalContext.Provider>
    ),
    []
  );

  const scheduleTeamsMeeting = useCallback(
    (input: ScheduleTeamsMeetingFromClientInput) => scheduleTeamsMeetingAction({
      ...input,
      attendees: input.attendees?.map((attendee) => ({
        emailAddress: {
          address: attendee.emailAddress,
          name: attendee.name,
        },
        type: 'required' as const,
      })),
      interactionUserId: input.interactionUserId,
      // The AlgaPSA-calendar assignees ride on the schedule entry, not on the Teams invite.
      scheduleEntry: input.scheduleAssignedUserIds?.length
        ? { assignedUserIds: input.scheduleAssignedUserIds }
        : undefined,
    }),
    []
  );

  const value = useMemo<ClientCrossFeatureCallbacks>(
    () => ({
      loadClientQuickView: getProjectClientQuickView,
      loadClientQuickViewContacts: loadQuickViewContacts,
      loadClientQuickViewLocationContacts: loadQuickViewLocationContacts,
      updateClientQuickView: updateProjectClientQuickView,
      loadClientQuickViewLocations: getProjectClientLocationsQuickView,
      renderQuickViewLocationEquipment: (props) => <QuickViewLocationEquipment {...props} />,
      updateClientQuickViewLocation: updateProjectClientLocationQuickView,
      mutateClientQuickViewLocation: mutateProjectClientLocationQuickView,
      renderQuickAddTicket,
      getTicketFormOptions,
      renderSurveySummaryCard,
      renderClientAssets,
      renderClientAudits,
      renderLocationEquipment,
      hasClientAuditsAccess,
      getClientSoftwareSummary,
      renderHourBlocksSection,
      renderClientOpportunities,
      renderClientBillingProfileSpend,
      renderClientUnresolvedChargeReview,
      renderClientTickets,
      renderClientRecurringTickets,
      renderContactTickets,
      renderContractWizard,
      renderContractQuickAdd,
      openTicketDetails,
      getTeamsMeetingCapability,
      scheduleTeamsMeeting,
      refreshMeetingRecordings,
      getSlaPolicies,
      renderClientCoManagedIntegration: clientCoManagedIntegration,
    }),
    [
      renderQuickAddTicket,
      getTicketFormOptions,
      renderSurveySummaryCard,
      renderClientAssets,
      renderClientAudits,
      renderLocationEquipment,
      hasClientAuditsAccess,
      getClientSoftwareSummary,
      renderHourBlocksSection,
      renderClientOpportunities,
      renderClientBillingProfileSpend,
      renderClientUnresolvedChargeReview,
      renderClientTickets,
      renderClientRecurringTickets,
      renderContactTickets,
      renderContractWizard,
      renderContractQuickAdd,
      openTicketDetails,
      getTeamsMeetingCapability,
      scheduleTeamsMeeting,
      refreshMeetingRecordings,
      getSlaPolicies,
      clientCoManagedIntegration,
    ]
  );

  return (
    <ClientCrossFeatureProvider value={value}>
      {children}
    </ClientCrossFeatureProvider>
  );
}
