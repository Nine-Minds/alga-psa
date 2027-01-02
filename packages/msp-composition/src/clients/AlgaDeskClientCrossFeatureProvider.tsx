'use client';

import React, { useMemo, useCallback, type ReactNode } from 'react';
import { ClientCrossFeatureProvider } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import type {
  ClientCrossFeatureCallbacks,
  QuickAddTicketRenderProps,
  ClientTicketsRenderProps,
  ClientRecurringTicketsRenderProps,
  ContactTicketsRenderProps,
  HourBlocksRenderProps,
} from '@alga-psa/clients/context/ClientCrossFeatureContext';
import { getTicketFormOptions } from '@alga-psa/tickets/actions/optimizedTicketActions';
import {
  LazyQuickAddTicket as QuickAddTicket,
  LazyHourBlocksSection as HourBlocksSection,
  LazyMspClientTickets as MspClientTickets,
  LazyMspContactTickets as MspContactTickets,
  LazyMspRecurringTicketsClientSection as MspRecurringTicketsClientSection,
} from '../lazyClients';
import { useTicketDetailsDrawer } from './useTicketDetailsDrawer';
import {
  getProjectClientQuickView,
  getProjectClientQuickViewTags,
  getProjectClientLocationsQuickView,
  updateProjectClientQuickView,
  updateProjectClientLocationQuickView,
  mutateProjectClientLocationQuickView,
} from '@alga-psa/projects/actions/projectActions';
import { loadQuickViewContacts, loadQuickViewLocationContacts } from './quickViewContacts';

const renderNothing = () => null;

export function AlgaDeskClientCrossFeatureProvider({ children }: { children: ReactNode }) {
  const openTicketDetails = useTicketDetailsDrawer();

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
        isAlgaDeskMode
      />
    ),
    []
  );

  const renderClientRecurringTickets = useCallback(
    (props: ClientRecurringTicketsRenderProps) => <MspRecurringTicketsClientSection clientId={props.clientId} isAlgaDeskMode />,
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

  const renderHourBlocks = useCallback(
    (props: HourBlocksRenderProps) => (
      <HourBlocksSection clientId={props.clientId} currencyCode={props.currencyCode} />
    ),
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
      updateClientQuickViewLocation: updateProjectClientLocationQuickView,
      mutateClientQuickViewLocation: mutateProjectClientLocationQuickView,
      renderQuickAddTicket,
      getTicketFormOptions,
      renderSurveySummaryCard: () => null,
      renderClientAssets: () => null,
      renderClientTickets,
      renderClientRecurringTickets,
      renderContactTickets,
      renderContractWizard: () => renderNothing(),
      renderContractQuickAdd: () => renderNothing(),
      renderHourBlocks,
      openTicketDetails,
      getSlaPolicies: async () => [],
    }),
    [renderQuickAddTicket, renderClientTickets, renderClientRecurringTickets, renderContactTickets, renderHourBlocks, openTicketDetails]
  );

  return (
    <ClientCrossFeatureProvider value={value}>
      {children}
    </ClientCrossFeatureProvider>
  );
}
