'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ITicketListItem, ITicketCategory } from '@alga-psa/types';
import { IBoard, IUser } from '@alga-psa/types';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ListCard } from '@alga-psa/ui/components/ListToolbar';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { getCurrentUser } from '@alga-psa/user-composition/actions/userQueryActions';
import type { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { getTicketsForListWithCursor } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { useDrawer } from "@alga-psa/ui";
import TicketDetails from '@alga-psa/tickets/components/ticket/TicketDetails';
import { ticketDetailsInitialProps } from '../tickets/ticketDetailsInitialProps';
import { getConsolidatedTicketData } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { useRouter } from 'next/navigation';
import { buildCreateTicketHref } from '@alga-psa/tickets/lib/createTicketRoute';
import { createTicketColumns } from '@alga-psa/tickets/lib';
import { TICKET_DRAWER_WIDTH } from '@alga-psa/tickets/lib/ticketDrawer';
import { getTicketingDisplaySettings, type TicketingDisplaySettings } from '@alga-psa/tickets/actions/ticketDisplaySettings';
import { ITag } from '@alga-psa/types';
import { findTagsByEntityIds } from '@alga-psa/tags/actions/tagActions';
import { isTagActionError } from '@alga-psa/tags/actions/tagActionErrors';
import { useTagPermissions } from '@alga-psa/tags/hooks';
import ClientQuickView from '@alga-psa/clients/components/clients/ClientQuickView';
import { getClientById } from '@alga-psa/clients/actions/queryActions';
import { MspClientCrossFeatureProvider } from './MspClientCrossFeatureProvider';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useTicketTabList } from './useTicketTabList';

interface ContactTicketsProps {
  contactId: string;
  contactName?: string;
  clientId?: string;
  clientName?: string;
  initialBoards?: IBoard[];
  initialStatuses?: SelectOption[];
  initialPriorities?: SelectOption[];
  initialCategories?: ITicketCategory[];
  /**
   * R9: the category list shows a standard category once across ITIL boards, so a ticket can
   * carry another board's copy of a listed row; the aliases let the row's label resolve.
   */
  initialCategoryAliases?: Readonly<Record<string, string>>;
  initialTags?: ITag[];
  initialUsers?: IUser[];
}

const NO_TAGS: string[] = [];

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const MspContactTickets: React.FC<ContactTicketsProps> = ({
  contactId,
  contactName = '',
  clientId = '',
  clientName = '',
  initialBoards = [],
  initialStatuses = [],
  initialPriorities = [],
  initialCategories = [],
  initialCategoryAliases,
  initialTags = [],
  initialUsers = []
}) => {
  const { t } = useTranslation('msp/contacts');
  const { t: translateTicket } = useTranslation('features/tickets');
  const { locale, dateFormat } = useFormatters();
  const router = useRouter();
  const [tickets, setTickets] = useState<ITicketListItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<IUser | null>(null);
  const [displaySettings, setDisplaySettings] = useState<TicketingDisplaySettings | null>(null);
  const ticketTagsRef = useRef<Record<string, ITag[]>>({});
  const { openDrawer } = useDrawer();

  const { list, ticketFilters } = useTicketTabList({
    id: 'contact-tickets',
    searchPlaceholder: t('contactTabs.tickets.filters.searchPlaceholder', { defaultValue: 'Search tickets...' }),
    boards: initialBoards,
    statuses: initialStatuses,
    priorities: initialPriorities,
    categories: initialCategories,
    tags: initialTags,
    users: initialUsers,
  });
  const selectedTags = list.query.values.tags ?? NO_TAGS;

  // Pre-fetch tag permissions
  useTagPermissions(['ticket']);

  // Initialize user and settings
  useEffect(() => {
    const fetchUserAndSettings = async () => {
      try {
        const [user, settings] = await Promise.all([
          getCurrentUser(),
          getTicketingDisplaySettings()
        ]);
        setCurrentUser(user);
        setDisplaySettings(settings);
      } catch (error) {
        console.error('Error fetching user or settings:', error);
      }
    };
    fetchUserAndSettings();
  }, []);

  // Load tickets when filters change
  const loadTickets = useCallback(async (cursor?: string, resetTickets = false) => {
    if (!currentUser) return;

    try {
      setIsLoading(true);

      const result = await getTicketsForListWithCursor({ ...ticketFilters, contactId }, cursor);
      if (isReturnedActionError(result)) {
        handleError(getErrorMessage(result));
        if (resetTickets) {
          setTickets([]);
        }
        setNextCursor(null);
        return;
      }

      if (resetTickets) {
        setTickets(result.tickets);
      } else {
        setTickets(prev => [...prev, ...result.tickets]);
      }

      setNextCursor(result.nextCursor);
    } catch (error) {
      console.error('Error loading tickets:', error);
    } finally {
      setIsLoading(false);
    }
  }, [contactId, currentUser, ticketFilters]);

  // Load tickets when filters change
  useEffect(() => {
    loadTickets(undefined, true);
  }, [loadTickets]);

  const handleTicketClick = useCallback(async (ticketId: string) => {
    if (!currentUser) {
      toast.error(t('contactTabs.tickets.toasts.userNotAuthenticated', { defaultValue: 'User not authenticated' }));
      return;
    }

    try {
      const ticketData = await getConsolidatedTicketData(ticketId);

      if (!ticketData) {
        toast.error(t('contactTabs.tickets.toasts.loadTicketFailed', { defaultValue: 'Failed to load ticket' }));
        return;
      }

      openDrawer(
        <TicketDetails
          isInDrawer={true}
          initialTicket={ticketData.ticket}
          initialComments={ticketData.comments}
          initialBoard={ticketData.board}
          initialClient={ticketData.client}
          initialContacts={ticketData.contacts}
          initialContactInfo={ticketData.contactInfo}
          initialDisplayTags={ticketData.displayTags}
          {...ticketDetailsInitialProps(ticketData)}
          initialAdditionalAgents={ticketData.additionalAgents}
          initialAvailableAgents={ticketData.availableAgents}
          initialUserMap={ticketData.userMap}
          statusOptions={ticketData.options.status}
          agentOptions={ticketData.options.agent}
          boardOptions={ticketData.options.board}
          priorityOptions={ticketData.options.priority}
          initialCategories={ticketData.categories}
          initialLocations={ticketData.locations}
          currentUser={currentUser}
        />,
        undefined,
        undefined,
        TICKET_DRAWER_WIDTH
      );
    } catch (error) {
      handleError(error, t('contactTabs.tickets.toasts.openTicketFailed', { defaultValue: 'Failed to open ticket' }));
    }
  }, [currentUser, openDrawer]);

  const handleTagsChange = useCallback((ticketId: string, tags: ITag[]) => {
    ticketTagsRef.current[ticketId] = tags;
  }, []);

  const handleClientClick = useCallback(async (clickedClientId: string) => {
    try {
      const client = await getClientById(clickedClientId);
      if (client) {
        openDrawer(
          <MspClientCrossFeatureProvider>
            <ClientQuickView
              client={client}
              isInDrawer={true}
              quickView={true}
            />
          </MspClientCrossFeatureProvider>
        );
      } else {
        toast.error(t('contactTabs.tickets.toasts.clientNotFound', { defaultValue: 'Client not found' }));
      }
    } catch (error) {
      handleError(error, t('contactTabs.tickets.toasts.loadClientFailed', { defaultValue: 'Failed to load client details' }));
    }
  }, [openDrawer]);

  // Fetch tags for tickets
  useEffect(() => {
    const fetchTags = async () => {
      if (tickets.length === 0) return;

      try {
        const ticketIds = tickets.map(t => t.ticket_id).filter(Boolean) as string[];
        const tags = await findTagsByEntityIds(ticketIds, 'ticket');
        if (isTagActionError(tags)) {
          console.error('Error fetching tags:', tags);
          return;
        }

        const newTicketTags: Record<string, ITag[]> = {};
        tags.forEach(tag => {
          if (!newTicketTags[tag.tagged_id]) {
            newTicketTags[tag.tagged_id] = [];
          }
          newTicketTags[tag.tagged_id].push(tag);
        });

        ticketTagsRef.current = newTicketTags;
      } catch (error) {
        console.error('Error fetching tags:', error);
      }
    };
    fetchTags();
  }, [tickets]);

  const columns = useMemo(() =>
    createTicketColumns({
      categories: initialCategories,
      categoryAliases: initialCategoryAliases,
      boards: initialBoards,
      displaySettings: displaySettings || undefined,
      onTicketClick: handleTicketClick,
      ticketTagsRef,
      onTagsChange: handleTagsChange,
      showClient: true, // Show client column in contact view
      onClientClick: handleClientClick,
      t: translateTicket,
      locale,
      dateFormat,
    }), [initialCategories, initialCategoryAliases, initialBoards, displaySettings, handleTicketClick, handleTagsChange, handleClientClick, translateTicket, locale, dateFormat]);

  // Tickets are created via the create-ticket modal route now. This list fetches
  // client-side, so it won't react to router.refresh(); reload it on the cross-feature
  // "created" event (mirrored in CreateTicketRouteClient).
  useEffect(() => {
    const onCreated = (event: Event) => {
      const detail = (event as CustomEvent<{ entity?: string }>).detail;
      if (detail?.entity === 'ticket') {
        loadTickets(undefined, true);
      }
    };
    window.addEventListener('alga:quick-create:created', onCreated);
    return () => window.removeEventListener('alga:quick-create:created', onCreated);
  }, [loadTickets]);

  if (!currentUser) {
    return (
      <div className="flex items-center justify-center h-32">
        <span>{t('contactTabs.tickets.loading', { defaultValue: 'Loading...' })}</span>
      </div>
    );
  }

  return (
    <ReflectionContainer id="contact-tickets" label="Contact tickets">
      <ListCard>
        {/* Sticky Header and Filters */}
        <div className="sticky top-0 z-40 bg-white rounded-t-lg p-tile border-b border-gray-100" data-list-toolbar>
          <div className="flex justify-between items-center mb-head">
            <h3 className="text-lg font-semibold text-gray-900">{t('contactTabs.tickets.title', { defaultValue: 'Contact tickets' })}</h3>
            <CreateButton
              id="add-contact-ticket-btn"
              onClick={() => router.push(buildCreateTicketHref({ client: { id: clientId, name: clientName }, contact: { id: contactId, name: contactName } }))}
              className="bg-[rgb(var(--color-primary-500))] text-white hover:bg-[rgb(var(--color-primary-600))] transition-colors"
              label={t('contactTabs.tickets.addTicket', { defaultValue: 'Add ticket' })}
            />
          </div>

          <ListFilterToolbar controller={list} />
        </div>

        {/* Tickets Table */}
        <div className="p-card">
          {isLoading && tickets.length === 0 ? (
            <div className="space-y-block">
              {[...Array(5)].map((_, i) => (
                <div key={i} className="h-16 skeleton-fill rounded w-full animate-pulse"></div>
              ))}
            </div>
          ) : tickets.length === 0 ? (
            <div className="text-center py-empty bg-gray-50 rounded-lg">
              <p className="text-gray-600 mb-block">{t('contactTabs.tickets.empty', { defaultValue: 'No tickets found for this contact' })}</p>
            </div>
          ) : (
            <>
              <DataTable
                id="contact-tickets-table"
                data={(() => {
                  // Filter tickets by selected tags
                  const filteredTickets = selectedTags.length === 0
                    ? tickets
                    : tickets.filter(ticket => {
                        if (!ticket.ticket_id) return false;
                        const ticketTags = ticketTagsRef.current[ticket.ticket_id] || [];
                        const ticketTagTexts = ticketTags.map(tag => tag.tag_text);
                        return selectedTags.some(selectedTag => ticketTagTexts.includes(selectedTag));
                      });

                  return filteredTickets.map(ticket => ({ ...ticket, id: ticket.ticket_id }));
                })()}
                columns={columns}
                pagination={true}
                {...list.paging}
                currentPage={Math.min(list.query.page, Math.max(1, Math.ceil(tickets.length / list.query.pageSize)))}
              />

              {/* Load More Button */}
              {nextCursor && (
                <div className="flex justify-center mt-block">
                  <Button
                    id="contact-tickets-load-more-btn"
                    onClick={() => loadTickets(nextCursor)}
                    disabled={isLoading}
                    variant="outline"
                  >
                    {isLoading ? t('contactTabs.tickets.loadMore.loading', { defaultValue: 'Loading...' }) : t('contactTabs.tickets.loadMore.label', { defaultValue: 'Load more tickets' })}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>

      </ListCard>
    </ReflectionContainer>
  );
};

export default MspContactTickets;
