'use client';

import React, { useMemo, useCallback, type ReactNode } from 'react';
import {
  LazyClientOpportunitiesTab as ClientOpportunitiesTab,
  LazyQuickAddTicket as QuickAddTicket,
  LazyMspRecurringTicketsClientSection as MspRecurringTicketsClientSection,
  LazyClientSurveySummaryCard as ClientSurveySummaryCard,
  LazyHourBlocksSection as HourBlocksSection,
  LazyContractWizard as ContractWizard,
  LazyContractDialog as ContractDialog,
  LazySpendByBillingProfileReport as SpendByBillingProfileReport,
  LazyUnresolvedChargeReview as UnresolvedChargeReview,
  LazyMspAssetAudits as MspAssetAudits,
  LazyClientServiceSummaryTab as ClientServiceSummaryTab,
  LazyHolderEquipmentSection as HolderEquipmentSection,
  LazyMspClientAssets as ClientAssets,
  LazyMspClientTickets as MspClientTickets,
  LazyMspContactTickets as MspContactTickets,
} from '../lazyClients';
import { ClientCrossFeatureProvider } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import type { ClientCrossFeatureCallbacks, QuickAddTicketRenderProps, SurveySummaryRenderProps, ClientAssetsRenderProps, ClientAuditsRenderProps, ClientServiceSummaryRenderProps, LocationEquipmentRenderProps, HourBlocksSectionRenderProps, ClientOpportunitiesRenderProps, ClientTicketsRenderProps, ClientRecurringTicketsRenderProps, ContactTicketsRenderProps, ContractWizardRenderProps, ContractQuickAddRenderProps, ClientBillingProfileSpendRenderProps, ClientUnresolvedChargeReviewRenderProps, ScheduleTeamsMeetingFromClientInput, RenderClientCoManagedIntegration } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import type { ClientLifecycleStatus } from '@alga-psa/types';
import { renderQuickAddAssetPicker } from '../tickets/renderQuickAddAssetPicker';
import { getTicketFormOptions } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { useTicketDetailsDrawer } from './useTicketDetailsDrawer';
import { useOpportunityDetailsDrawer } from './useOpportunityDetailsDrawer';
import { loadClientSlaPolicies } from './loadClientSlaPolicies';
import { previewClientCadenceChange } from '@alga-psa/billing/actions/billingScheduleActions';
import { ForceModalContext } from '@alga-psa/ui/components/ModalityContext';
import { getTeamsMeetingCapability } from '@alga-psa/scheduling/actions/appointmentRequestManagementActions';
import { scheduleTeamsMeeting as scheduleTeamsMeetingAction } from '@alga-psa/scheduling/actions/onlineMeetingSchedulingActions';
import { refreshMeetingRecordings } from '@alga-psa/scheduling/actions/onlineMeetingArtifactActions';
import { getClientSoftwareSummary } from '@alga-psa/assets/actions/softwareActions';
import { hasAssetAuditReadAccess } from '@alga-psa/assets/actions/assetAuditActions';
import QuickViewLocationEquipment from './MspQuickViewLocationEquipment';
import {
  getProjectClientQuickView,
  getProjectClientQuickViewTags,
  getProjectClientLocationsQuickView,
  updateProjectClientQuickView,
  updateProjectClientLocationQuickView,
  mutateProjectClientLocationQuickView,
} from '@alga-psa/projects/actions/projectActions';
import { loadQuickViewContacts, loadQuickViewLocationContacts } from './quickViewContacts';
import { hasClientServiceSummaryAccess as hasClientServiceSummaryAccessAction } from '@alga-psa/reporting/actions/clientServiceSummaryActions';

export function MspClientCrossFeatureProvider({
  children,
  clientCoManagedIntegration,
  clientMarketplaceAllocations,
}: {
  children: ReactNode;
  /** App-owned co-managed integration injected from the server workspace, never imported here. */
  clientCoManagedIntegration?: RenderClientCoManagedIntegration;
  /** App-owned EE marketplace allocations panel injected from WorkspaceProviders. */
  clientMarketplaceAllocations?: (props: { clientId: string }) => ReactNode;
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

  // The client-facing service summary. The probe is per-client because the
  // report names one client, so a portfolio-restricted user never gets a tab
  // for a client outside their scope.
  const renderClientServiceSummary = useCallback(
    (props: ClientServiceSummaryRenderProps) => (
      <ClientServiceSummaryTab clientId={props.clientId} clientName={props.clientName} />
    ),
    []
  );

  const hasClientServiceSummaryAccess = useCallback(
    (clientId: string) => hasClientServiceSummaryAccessAction(clientId),
    []
  );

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
      loadClientQuickViewTags: getProjectClientQuickViewTags,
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
      renderClientServiceSummary,
      hasClientServiceSummaryAccess,
      getClientSoftwareSummary,
      renderHourBlocksSection,
      renderClientOpportunities,
      renderClientBillingProfileSpend,
      previewClientCadenceChange,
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
      getSlaPolicies: loadClientSlaPolicies,
      renderClientCoManagedIntegration: clientCoManagedIntegration,
      renderClientMarketplaceAllocations: clientMarketplaceAllocations,
    }),
    [
      renderQuickAddTicket,
      getTicketFormOptions,
      renderSurveySummaryCard,
      renderClientAssets,
      renderClientAudits,
      renderLocationEquipment,
      hasClientAuditsAccess,
      renderClientServiceSummary,
      hasClientServiceSummaryAccess,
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
      clientCoManagedIntegration,
      clientMarketplaceAllocations,
    ]
  );

  return (
    <ClientCrossFeatureProvider value={value}>
      {children}
    </ClientCrossFeatureProvider>
  );
}
