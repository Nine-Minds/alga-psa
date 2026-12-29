'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ITicketListItem, ITicketCategory } from '@alga-psa/types';
import { IBoard, IUser } from '@alga-psa/types';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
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
import { useRouter } from 'next/navigation';
import { buildCreateTicketHref } from '@alga-psa/tickets/lib/createTicketRoute';
import { createTicketColumns } from '@alga-psa/tickets/lib';
import { TICKET_DRAWER_WIDTH } from '@alga-psa/tickets/lib/ticketDrawer';
import { getTicketingDisplaySettings, type TicketingDisplaySettings } from '@alga-psa/tickets/actions/ticketDisplaySettings';
import { ITag } from '@alga-psa/types';
import { findTagsByEntityIds } from '@alga-psa/tags/actions/tagActions';
import { isTagActionError } from '@alga-psa/tags/actions/tagActionErrors';
import { useTagPermissions } from '@alga-psa/tags/hooks';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useTicketTabList } from './useTicketTabList';

interface ClientTicketsProps {
  clientId: string;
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

const MspClientTickets: React.FC<ClientTicketsProps> = ({
  clientId,
  clientName = '',
  initialBoards = [],
  initialStatuses = [],
  initialPriorities = [],
  initialCategories = [],
  initialCategoryAliases,
  initialTags = [],
  initialUsers = []
}) => {
  const { t } = useTranslation('msp/clients');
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
    id: 'client-tickets',
    searchPlaceholder: t('clientTabs.tickets.filters.searchPlaceholder', { defaultValue: 'Search tickets...' }),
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

      const result = await getTicketsForListWithCursor({ ...ticketFilters, clientId }, cursor);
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
  }, [clientId, currentUser, ticketFilters]);

  // Load tickets when filters change
  useEffect(() => {
    loadTickets(undefined, true);
  }, [loadTickets]);

  const handleTicketClick = useCallback(async (ticketId: string) => {
    if (!currentUser) {
      toast.error(t('clientTabs.tickets.toasts.userNotAuthenticated', { defaultValue: 'User not authenticated' }));
      return;
    }

    try {
      const ticketData = await getConsolidatedTicketData(ticketId);

      if (!ticketData) {
        toast.error(t('clientTabs.tickets.toasts.loadTicketFailed', { defaultValue: 'Failed to load ticket' }));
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
      handleError(error, t('clientTabs.tickets.toasts.openTicketFailed', { defaultValue: 'Failed to open ticket' }));
    }
  }, [currentUser, openDrawer]);

  const handleTagsChange = useCallback((ticketId: string, tags: ITag[]) => {
    ticketTagsRef.current[ticketId] = tags;
  }, []);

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


  // Dispatcher preset for the client context: the drawer is narrower than the
  // full tickets screen, and the auto-fit hides trailing columns — so this
  // list keeps the triage set (number/title/status/priority/SLA/assignee/due)
  // and drops board/category/created/created-by, which stay available on the
  // main tickets screen. Explicit widths keep the whole set admitted at
  // drawer width (computeColumnFit prioritizes width-bearing columns) and
  // stop Title's 320px natural width from crowding out assignee and due date.
  const clientDisplaySettings = useMemo(() => displaySettings ? ({
    ...displaySettings,
    list: {
      ...displaySettings.list,
      columnVisibility: {
        ...displaySettings.list?.columnVisibility,
        sla: true,
        board: false,
        category: false,
        created: false,
        created_by: false,
      },
    },
  }) : undefined, [displaySettings]);

  // SLA deliberately carries no width: width-bearing columns are admitted
  // first, so when space runs out SLA yields before assignee and due date —
  // the two facts a dispatcher can't triage without.
  const CLIENT_LIST_COLUMN_WIDTHS: Record<string, string> = {
    ticket_number: '100px',
    title: '220px',
    status_name: '110px',
    priority_name: '110px',
    assigned_to_name: '140px',
    due_date: '120px',
  };

  const columns = useMemo(() =>
    createTicketColumns({
      categories: initialCategories,
      categoryAliases: initialCategoryAliases,
      boards: initialBoards,
      displaySettings: clientDisplaySettings,
      onTicketClick: handleTicketClick,
      ticketTagsRef,
      onTagsChange: handleTagsChange,
      showClient: false, // Don't show client column since we're already on client page
      t: translateTicket,
      locale,
      dateFormat,
    }).map((column) => {
      const columnId = Array.isArray(column.dataIndex) ? column.dataIndex.join('_') : column.dataIndex;
      // Every shared ticket column declares a percent width, which makes them
      // all equal priority — so SLA's width is stripped (not just left alone)
      // to actually demote it below assignee/due date.
      if (columnId === 'sla_policy_id') {
        return { ...column, width: undefined };
      }
      const width = CLIENT_LIST_COLUMN_WIDTHS[columnId];
      return width ? { ...column, width } : column;
    }), [initialCategories, initialCategoryAliases, initialBoards, clientDisplaySettings, handleTicketClick, handleTagsChange, translateTicket, locale, dateFormat]);

  // Filter tickets by selected tags
  const filteredTickets = useMemo(() => {
    if (selectedTags.length === 0) return tickets;

    return tickets.filter(ticket => {
      if (!ticket.ticket_id) return false;
      const ticketTags = ticketTagsRef.current[ticket.ticket_id] || [];
      const ticketTagTexts = ticketTags.map(tag => tag.tag_text);

      // Check if ticket has any of the selected tags
      return selectedTags.some(selectedTag => ticketTagTexts.includes(selectedTag));
    });
  }, [tickets, selectedTags]);

  const ticketsWithIds = useMemo(() =>
    filteredTickets.map((ticket): any => ({
      ...ticket,
      id: ticket.ticket_id
    })), [filteredTickets]);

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

  const handleLoadMore = () => {
    if (nextCursor) {
      loadTickets(nextCursor, false);
    }
  };

  return (
    <div className="bg-white shadow rounded-lg">
      {/* Sticky Header and Filters */}
      <div className="sticky top-0 z-40 bg-white rounded-t-lg p-6 border-b border-gray-100">
        <div className="flex justify-between items-center mb-4">
          <h3 className="text-lg font-semibold text-gray-900">{t('clientTabs.tickets.title', { defaultValue: 'Tickets' })}</h3>
          <Button
            id="add-client-ticket-btn"
            onClick={() => router.push(buildCreateTicketHref({ client: { id: clientId, name: clientName } }))}
            className="bg-[rgb(var(--color-primary-500))] text-white hover:bg-[rgb(var(--color-primary-600))] transition-colors"
          >
            {t('clientTabs.tickets.addTicket', { defaultValue: 'Add ticket' })}
          </Button>
        </div>

        <ListFilterToolbar controller={list} />
      </div>

      {/* Tickets Table */}
      <div className="p-6">
        {isLoading && tickets.length === 0 ? (
          <div className="flex justify-center items-center h-32">
            <span>{t('clientTabs.tickets.loading', { defaultValue: 'Loading tickets...' })}</span>
          </div>
        ) : (
          <DataTable
            id="client-tickets-table"
            data={ticketsWithIds}
            columns={columns}
            pagination={true}
            {...list.paging}
            currentPage={Math.min(list.query.page, Math.max(1, Math.ceil(tickets.length / list.query.pageSize)))}
          />
        )}

        {/* Load More Button */}
        {nextCursor && (
          <div className="flex justify-center mt-4">
            <Button
              id="client-tickets-load-more-btn"
              onClick={handleLoadMore}
              disabled={isLoading}
              variant="outline"
            >
              {isLoading ? t('clientTabs.tickets.loadMore.loading', { defaultValue: 'Loading...' }) : t('clientTabs.tickets.loadMore.label', { defaultValue: 'Load more tickets' })}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};

export default MspClientTickets;
