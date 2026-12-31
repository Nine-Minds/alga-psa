'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useState, useEffect, useImperativeHandle, forwardRef } from 'react';
import { getCurrentUser, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { 
  addTicketLinkAction,
  deleteTaskTicketLinkAction,
  getTaskTicketLinksAction,
  setTicketLinkBillingAction
} from '../actions/projectTaskActions';
import { ITicketListFilters } from '@alga-psa/types';
import { matchesStandardCategoryFilter, standardCategoryFilterOptions } from '@alga-psa/shared/lib/tickets/standardCategoryFilterOptions';
import { useDrawer } from "@alga-psa/ui";
import { ITicketListItem, ITicket, ITicketCategory, IStatus } from '@alga-psa/types';
import { IProjectTicketLinkWithDetails } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Link, Lock, ExternalLink, Trash2, Wallet, X } from 'lucide-react';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { BoardPicker } from '@alga-psa/ui/components/settings/general/BoardPicker';
import { IBoard } from '@alga-psa/types';
import { getTicketStatuses } from '@alga-psa/reference-data/actions';
import { getAllPriorities } from '@alga-psa/reference-data/actions';
import { IUser } from '@shared/interfaces/user.interfaces';
import { useTicketIntegration } from '../context/TicketIntegrationContext';
import TicketSelect from './TicketSelect';
import { getProject } from '../actions/projectActions';
import { mapTaskToTicketPrefill } from '../lib/taskTicketMapping';
import { useTranslation } from 'react-i18next';

interface TaskTicketLinksProps {
  taskId?: string;
  phaseId: string;
  projectId: string;
  initialLinks?: IProjectTicketLinkWithDetails[];
  users: IUser[];
  onLinksChange?: (links: IProjectTicketLinkWithDetails[]) => void;
  onInitialLinksLoaded?: (links: IProjectTicketLinkWithDetails[]) => void;
  onTicketCreated?: (ticket: { ticket_id: string; ticket_number: string; title: string }) => void;
  taskData?: {
    task_name: string;
    description: string;
    assigned_to: string | null;
    due_date: Date | null;
    additional_agents?: { user_id: string; name?: string }[];
  };
}

interface SelectOption {
  value: string;
  label: string;
  status_name?: string;
  status_id?: string;
  category_id?: string;
  assigned_to?: string;
  board_id?: string;
  priority_id?: string;
  client_id?: string;
}

interface TicketDetails {
  ticket_id: string;
  ticket_number: string;
  title: string;
  status_name?: string;
  closed_at?: Date | null;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export interface TaskTicketLinksRef {
  addExternalLink: (link: IProjectTicketLinkWithDetails) => void;
}

const TaskTicketLinks = forwardRef<TaskTicketLinksRef, TaskTicketLinksProps>(function TaskTicketLinks({
  taskId,
  phaseId,
  projectId,
  initialLinks = undefined,
  users,
  onLinksChange,
  onInitialLinksLoaded,
  onTicketCreated,
  taskData
}, ref) {
  const { t } = useTranslation(['features/projects', 'common']);
  const linkT = (key: string, fallback: string, options?: Record<string, unknown>) =>
    t(`taskTicketLinks.${key}`, { defaultValue: fallback, ...(options ?? {}) });

  const [taskTicketLinks, setTaskTicketLinks] = useState<IProjectTicketLinkWithDetails[] | undefined>(initialLinks);
  const [availableTickets, setAvailableTickets] = useState<ITicketListItem[]>([]);
  const [defaultStatus, setDefaultStatus] = useState<{ status_id: string, name: string } | null>(null);
  const [ticketsLoaded, setTicketsLoaded] = useState(false);
  const [filterOptionsLoaded, setFilterOptionsLoaded] = useState(false);
  const { openDrawer } = useDrawer();
  const {
    getTicketsForList,
    getTicketCategories,
    getAllBoards,
    openTicketInDrawer,
    renderQuickAddTicket,
    renderCategoryPicker,
  } = useTicketIntegration();
  const [linkingTicket, setLinkingTicket] = useState(false);
  const [showLinkTicketDialog, setShowLinkTicketDialog] = useState(false);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [shouldLinkNewTicket, setShouldLinkNewTicket] = useState(true);
  // Linking a ticket to a task almost always means the ticket is project work,
  // so the choice starts ticked and only the exceptions carry a click.
  const [billUnderProject, setBillUnderProject] = useState(true);
  
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedUser, setSelectedUser] = useState('');
  const [selectedBoard, setSelectedBoard] = useState('');
  const [selectedPriority, setSelectedPriority] = useState('');
  const [selectedClient, setSelectedClient] = useState('');
  const [categories, setCategories] = useState<ITicketCategory[]>([]);
  // R9: every id de-duplicated out of the list above, mapped to the representative that stands for
  // the same standard category, so a ticket on another ITIL board still matches the filter.
  const [categoryAliases, setCategoryAliases] = useState<Record<string, string>>({});
  const [retainedCategoryAliases, setRetainedCategoryAliases] = useState<Record<string, string>>({});
  const [boards, setBoards] = useState<IBoard[]>([]);
  const [ticketStatuses, setTicketStatuses] = useState<IStatus[]>([]);
  const [priorityOptions, setPriorityOptions] = useState<SelectOption[]>([
    { value: 'all', label: linkT('allPriorities', 'All priorities') }
  ]);
  const [boardFilterState, setBoardFilterState] = useState<'active' | 'inactive' | 'all'>('all');
  const [clientOptions, setClientOptions] = useState<SelectOption[]>([]);
  const [selectedTicketStatus, setSelectedTicketStatus] = useState('all');
  const scopedStatuses = ticketStatuses.filter(status =>
    !selectedBoard || selectedBoard === 'all' || status.board_id === selectedBoard
  );
  // Status IDs belong to individual boards; the filter represents a name
  // so identically named statuses match tickets across all selected boards.
  const statusOptions: SelectOption[] = [
    { value: 'all', label: linkT('allStatuses', 'All statuses') },
    ...Array.from(new Set(scopedStatuses.map(status => status.name))).map(name => ({
      value: `status:${name}`,
      label: name,
    })),
  ];
  const matchingStatusIds = new Set(scopedStatuses
    .filter(status => `status:${status.name}` === selectedTicketStatus)
    .map(status => status.status_id));

  useEffect(() => {
    if (selectedTicketStatus !== 'all' && !ticketStatuses.some(status =>
      (!selectedBoard || selectedBoard === 'all' || status.board_id === selectedBoard) &&
      `status:${status.name}` === selectedTicketStatus
    )) {
      setSelectedTicketStatus('all');
    }
  }, [ticketStatuses, selectedBoard, selectedTicketStatus]);
  const [selectedTicketId, setSelectedTicketId] = useState('');
  const [prefilledClient, setPrefilledClient] = useState<{ id: string; name: string } | undefined>(undefined);
  const ticketPrefill = taskData
    ? mapTaskToTicketPrefill(taskData, {
        client_id: prefilledClient?.id ?? null,
        client_name: prefilledClient?.name ?? null
      })
    : null;

  useImperativeHandle(ref, () => ({
    addExternalLink: (link: IProjectTicketLinkWithDetails) => {
      const isAlreadyLinked = (taskTicketLinks || []).some(l => l.ticket_id === link.ticket_id);
      if (isAlreadyLinked) return;
      const newLinks = [...(taskTicketLinks || []), link];
      setTaskTicketLinks(newLinks);
      onLinksChange?.(newLinks);
    }
  }), [taskTicketLinks, onLinksChange]);

  const clearAllFilters = () => {
    setSearchTerm('');
    setSelectedCategories([]);
    setSelectedUser('');
    setSelectedBoard('');
    setSelectedPriority('');
    setSelectedTicketStatus('all');
    setBoardFilterState('all');
  };

  const removeFilter = (filterType: string) => {
    switch (filterType) {
      case 'search':
        setSearchTerm('');
        break;
      case 'category':
        setSelectedCategories([]);
        break;
      case 'user':
        setSelectedUser('');
        break;
      case 'board':
        setSelectedBoard('');
        setBoardFilterState('all');
        break;
      case 'priority':
        setSelectedPriority('');
        break;
      case 'status':
        setSelectedTicketStatus('all');
        break;
    }
  };

  // Lazy load tickets only when the dialog is opened
  const fetchTickets = async () => {
    if (ticketsLoaded) return; // Skip if already loaded
    
    try {
      const user = await getCurrentUser();
      if (!user) return;

      const filters: ITicketListFilters = {
        boardFilterState: 'all',
        assignedToMe: true
      };
      const tickets = await getTicketsForList(filters);
      if (isReturnedActionError(tickets)) {
        handleError(getErrorMessage(tickets));
        setAvailableTickets([]);
        return;
      }
      setAvailableTickets(tickets || []);
      setTicketsLoaded(true);
    } catch (error) {
      console.error('Error fetching tickets:', error);
      setAvailableTickets([]);
    }
  };

  // Find the default status from the list of statuses
  const findDefaultStatus = (statuses: IStatus[]) => {
    const defaultStatus = statuses.find((status: IStatus) => status.is_default === true);
    if (defaultStatus) {
      setDefaultStatus({
        status_id: defaultStatus.status_id,
        name: defaultStatus.name
      });
    }
  };

  // Lazy load filter options only when needed
  const fetchFilterOptions = async () => {
    if (filterOptionsLoaded) return; // Skip if already loaded
    
    try {
      const [
        fetchedCategories,
        fetchedBoards,
        statuses,
        priorities
      ] = await Promise.all([
        getTicketCategories().catch(() => []),
        getAllBoards().catch(() => []),
        getTicketStatuses().catch(() => [] as IStatus[]),
        getAllPriorities('ticket').catch(() => [])
      ]);

      if (isReturnedActionError(fetchedCategories)) {
        handleError(getErrorMessage(fetchedCategories));
        setCategories([]);
        setCategoryAliases({});
        setRetainedCategoryAliases({});
      } else {
        // R9/D10: this filter spans boards, and every ITIL board owns its own copy of each
        // standard category (D9), so "Hardware" is listed once and the aliases keep a ticket
        // holding another board's copy matching it.
        const deduped = standardCategoryFilterOptions(fetchedCategories || []);
        setCategories(deduped.categories);
        setCategoryAliases(deduped.aliases);
        setRetainedCategoryAliases(deduped.retainedAliases);
      }
      setBoards(fetchedBoards || []);
      const fetchedStatuses: IStatus[] = statuses || [];
      
      // Find the default status
      if (fetchedStatuses.length > 0) {
        findDefaultStatus(fetchedStatuses);
      }
      
      setTicketStatuses(fetchedStatuses);

      const defaultPriority = { value: 'all', label: linkT('allPriorities', 'All priorities') };
      setPriorityOptions([
        defaultPriority,
        ...(priorities || []).map((priority): SelectOption => ({
          value: priority.priority_id,
          label: priority.priority_name
        }))
      ]);
      
      setFilterOptionsLoaded(true);
    } catch (error) {
      console.error('Error fetching filter options:', error);
      setCategories([]);
      setBoards([]);
      setTicketStatuses([]);
      setPriorityOptions([{ value: 'all', label: linkT('allPriorities', 'All priorities') }]);
    }
  };

  // Load the saved links for any existing task. A cached copy (e.g. from the
  // kanban board) may be stale or filtered differently than the user's current
  // permissions, so the server answer always wins and is reported through
  // onInitialLinksLoaded, giving the dirty-check a post-fetch baseline rather
  // than the stale prop. This used to wait for a cached copy to exist, so a
  // task opened by a caller that does not preload `ticket_links` showed an
  // empty Associated Tickets section — and with it no way to reach the
  // per-link billing toggle — while the ticket itself listed the link.
  useEffect(() => {
    let mounted = true;

    const fetchLinks = async () => {
      if (taskId) {
        try {
          const links = await getTaskTicketLinksAction(taskId);
          if (isReturnedActionError(links)) {
            handleError(links);
            return;
          }
          if (mounted) {
            setTaskTicketLinks(links || []);
            onLinksChange?.(links || []);
            onInitialLinksLoaded?.(links || []);
          }
        } catch (error) {
          console.error('Error fetching ticket links:', error);
          if (mounted) {
            setTaskTicketLinks([]);
            onLinksChange?.([]);
            onInitialLinksLoaded?.([]);
          }
        }
      }
    };

    fetchLinks();
    return () => {
      mounted = false;
    };
  }, [taskId, onLinksChange, onInitialLinksLoaded, initialLinks]);

  const filteredTicketOptions = availableTickets
    .filter(ticket => {
      const searchTerms = searchTerm.toLowerCase().split(' ');
      const searchableText = `
        ${ticket.ticket_number} 
        ${ticket.title} 
        ${ticket.status_name || ''} 
        ${users.find(u => u.user_id === ticket.assigned_to)?.first_name || ''}
      `.toLowerCase();

      const matchesSearch = searchTerms.every(term => searchableText.includes(term));
      
      const matchesCategory = selectedCategories.length === 0 ||
        [ticket.category_id, ticket.subcategory_id].some(categoryId =>
          matchesStandardCategoryFilter(categoryId, selectedCategories, categoryAliases, retainedCategoryAliases));
      
      const matchesUser = !selectedUser || 
        ticket.assigned_to === selectedUser;
      
      const matchesBoard = !selectedBoard || selectedBoard === 'all' || 
        ticket.board_id === selectedBoard;
      
      const matchesPriority = !selectedPriority || selectedPriority === 'all' || 
        ticket.priority_id === selectedPriority;

      const matchesStatus = selectedTicketStatus === 'all' || 
        (ticket.status_id !== null && matchingStatusIds.has(ticket.status_id));

      return matchesSearch && matchesCategory && matchesUser && 
             matchesBoard && matchesPriority && matchesStatus;
    })
    .map((ticket): SelectOption => ({
      value: ticket.ticket_id!,
      label: `${ticket.ticket_number} - ${ticket.title}`,
      status_name: ticket.status_name || undefined,
      status_id: ticket.status_id || undefined,
      category_id: ticket.category_id || undefined,
      assigned_to: ticket.assigned_to || undefined,
      board_id: ticket.board_id || undefined,
      priority_id: ticket.priority_id || undefined
    }));

  const addTempTicketLink = (ticketDetails: TicketDetails | ITicketListItem | ITicket) => {
    // Check if ticket is already linked
    if (!('ticket_id' in ticketDetails) || !ticketDetails.ticket_id) {
      return null;
    }

    const isAlreadyLinked = (taskTicketLinks || []).some(link => link.ticket_id === ticketDetails.ticket_id);
    if (isAlreadyLinked) {
      toast.error(linkT('duplicateError', 'This ticket is already linked to this task'));
      return null;
    }

    const tempLink: IProjectTicketLinkWithDetails = {
      link_id: `temp-${Date.now()}`,
      task_id: 'temp',
      ticket_id: ticketDetails.ticket_id,
      ticket_number: 'ticket_number' in ticketDetails ? ticketDetails.ticket_number : `#${Date.now()}`,
      title: ticketDetails.title,
      created_at: new Date(),
      project_id: projectId,
      phase_id: phaseId,
      bill_under_project: billUnderProject,
      status_name: 'status_name' in ticketDetails
        ? ticketDetails.status_name || linkT('defaultNewStatus', 'New')
        : linkT('defaultNewStatus', 'New'),
      is_closed: 'closed_at' in ticketDetails ? ticketDetails.closed_at !== null : false
    };
    const newLinks = [...taskTicketLinks || [], tempLink];
    setTaskTicketLinks(newLinks);
    onLinksChange?.(newLinks);
    return tempLink;
  };

  const onLinkTicket = async () => {
    if (!selectedTicketId) return;
    
    try {
      if (taskId) {
        const result = await addTicketLinkAction(projectId, taskId, selectedTicketId, phaseId, billUnderProject);
        if (isReturnedActionError(result)) {
          handleError(result);
          return;
        }
        
        // Find the selected ticket in available tickets
        const selectedTicketDetails = availableTickets.find(t => t.ticket_id === selectedTicketId);
        
        if (selectedTicketDetails) {
          // Create a new link object instead of fetching all links again
          const newLink: IProjectTicketLinkWithDetails = {
            // Keep the persisted id so the billing toggle on this row reaches
            // the server instead of only moving local state.
            link_id: result.link_id,
            task_id: taskId,
            ticket_id: selectedTicketDetails.ticket_id!,
            ticket_number: selectedTicketDetails.ticket_number,
            title: selectedTicketDetails.title,
            created_at: new Date(),
            project_id: projectId,
            phase_id: phaseId,
            bill_under_project: result.bill_under_project ?? billUnderProject,
            status_name: selectedTicketDetails.status_name || linkT('defaultNewStatus', 'New'),
            is_closed: false
          };
          
          const updatedLinks = [...taskTicketLinks || [], newLink];
          setTaskTicketLinks(updatedLinks);
          onLinksChange?.(updatedLinks);
          toast.success(linkT('linkedSuccess', 'Ticket linked successfully'));
        }
      } else {
        // For new tasks, store the link temporarily
        const selectedTicketDetails = availableTickets.find(t => t.ticket_id === selectedTicketId);
        if (selectedTicketDetails) {
          const link = addTempTicketLink(selectedTicketDetails);
          if (link) {
            toast.success(linkT('linkedSuccess', 'Ticket linked successfully'));
          }
        }
      }
      setShowLinkTicketDialog(false);
      setSelectedTicketId('');
      setBillUnderProject(true);
    } catch (error) {
      handleError(error, linkT('linkFailed', 'Failed to link ticket'));
    }
  };

  const handleCreateTicket = async () => {
    setShouldLinkNewTicket(true);
    let permissionDenied = false;
    try {
      const project = await getProject(projectId);
      if (isActionPermissionError(project)) {
        handleError(project.permissionError);
        permissionDenied = true;
        return;
      }
      if (project?.client_id) {
        setPrefilledClient({
          id: project.client_id,
          name: project.client_name || linkT('clientFallback', 'Client')
        });
      } else {
        setPrefilledClient(undefined);
      }
    } catch (error) {
      console.error('Error fetching project for ticket prefill:', error);
      setPrefilledClient(undefined);
    } finally {
      if (!permissionDenied) {
        setShowCreateDialog(true);
      }
    }
  };

  const onViewTicket = async (ticketId: string) => {
    await openTicketInDrawer(ticketId);
  };

  const onDeleteLink = async (linkId: string) => {
    try {
      if (taskId) {
        const result = await deleteTaskTicketLinkAction(linkId);
        if (isReturnedActionError(result)) {
          handleError(result);
          return;
        }
        
        // Update state directly instead of fetching all links again
        const newLinks = (taskTicketLinks || []).filter(link => link.link_id !== linkId);
        setTaskTicketLinks(newLinks);
        onLinksChange?.(newLinks);
      } else {
        // For new tasks, just remove from state
        const newLinks = (taskTicketLinks || []).filter(link => link.link_id !== linkId);
        setTaskTicketLinks(newLinks);
        onLinksChange?.(newLinks);
      }
      toast.success(linkT('removedSuccess', 'Ticket link removed'));
    } catch (error) {
      handleError(error, linkT('removeFailed', 'Failed to remove ticket link'));
    }
  };

  // Links on an unsaved task have no persisted link_id yet, so their flag only
  // moves in local state until the task is saved.
  const isPersistedLink = (linkId: string) => !linkId.startsWith('temp-');

  const onToggleLinkBilling = async (link: IProjectTicketLinkWithDetails) => {
    const nextValue = link.bill_under_project === false;
    try {
      if (taskId && isPersistedLink(link.link_id)) {
        const result = await setTicketLinkBillingAction(link.link_id, nextValue);
        if (isReturnedActionError(result)) {
          handleError(result);
          return;
        }
      }
      const newLinks = (taskTicketLinks || []).map((candidate) => (
        candidate.link_id === link.link_id
          ? { ...candidate, bill_under_project: nextValue }
          : candidate
      ));
      setTaskTicketLinks(newLinks);
      onLinksChange?.(newLinks);
      toast.success(nextValue
        ? linkT('billingOnSuccess', "This ticket's time will bill as project time")
        : linkT('billingOffSuccess', "This ticket's time will bill at the client level"));
    } catch (error) {
      handleError(error, linkT('billingUpdateFailed', 'Failed to update ticket billing'));
    }
  };

  const handleBoardSelect = (boardId: string) => {
    setSelectedBoard(boardId);
    setBoardFilterState('all');
  };

  const onNewTicketCreated = async (ticket: ITicket) => {
    if (!ticket.ticket_id) {
      toast.error(linkT('invalidTicketId', 'Invalid ticket ID'));
      return;
    }
    try {
      if (shouldLinkNewTicket && taskId) {
        const result = await addTicketLinkAction(projectId, taskId, ticket.ticket_id, phaseId);
        if (isReturnedActionError(result)) {
          handleError(result);
          return;
        }

        // Create a new link object instead of fetching all links again
        const newLink: IProjectTicketLinkWithDetails = {
          // Persisted id, so the row's billing toggle hits the server.
          link_id: result.link_id,
          task_id: taskId,
          ticket_id: ticket.ticket_id,
          ticket_number: ticket.ticket_number || `#${Date.now()}`,
          title: ticket.title,
          created_at: new Date(),
          project_id: projectId,
          phase_id: phaseId,
          bill_under_project: result.bill_under_project ?? true,
          status_name: defaultStatus?.name || linkT('defaultNewStatus', 'New'),
          is_closed: false
        };

        const updatedLinks = [...(taskTicketLinks || []), newLink];
        setTaskTicketLinks(updatedLinks);
        onLinksChange?.(updatedLinks);
      } else if (shouldLinkNewTicket) {
        // For new tasks, add to temporary list
        const link = addTempTicketLink(ticket);
        if (link) {
          toast.success(linkT('createdAndLinkedSuccess', 'Ticket created and linked successfully'));
        }
      } else {
        toast.success(linkT('createdSuccess', 'Ticket created successfully'));
      }
      
      // Notify parent that a new ticket was created (for cleanup tracking)
      onTicketCreated?.({
        ticket_id: ticket.ticket_id,
        ticket_number: ticket.ticket_number || `#${Date.now()}`,
        title: ticket.title,
      });

      // Add the new ticket to available tickets instead of fetching all again
      if (ticketsLoaded) {
        setAvailableTickets(prev => [
          ...prev,
          {
            ticket_id: ticket.ticket_id,
            ticket_number: ticket.ticket_number || `#${Date.now()}`,
            title: ticket.title,
            status_name: defaultStatus?.name || linkT('defaultNewStatus', 'New'),
            // Use type assertion to handle potential property differences
            status_id: defaultStatus?.status_id,
            category_id: ticket.category_id,
            assigned_to: ticket.assigned_to,
            board_id: ticket.board_id,
            priority_id: ticket.priority_id
          } as ITicketListItem
        ]);
      }
      
      setShowCreateDialog(false);
    } catch (error) {
      handleError(error, linkT('linkNewFailed', 'Failed to link new ticket'));
    }
  };

  return (
    <div className="mt-field">
      <div className="flex items-center justify-between mb-head">
        <h3 className="font-semibold">{linkT('title', 'Associated tickets')}</h3>
        <div className="flex space-x-toolbar">
          <Button
            id="show-link-dialog-button"
            type="button"
            variant="soft"
            onClick={() => {
              // Load data when dialog is opened
              fetchTickets();
              fetchFilterOptions();
              setShowLinkTicketDialog(true);
            }}
            className="flex items-center"
          >
            <Link className="h-4 w-4 mr-1" />
            {linkT('linkTicket', 'Link ticket')}
          </Button>
          <CreateButton
            id="show-create-dialog-button"
            type="button"
            variant="soft"
            onClick={handleCreateTicket}
            label={linkT('createTicket', 'Add ticket')}
          />
        </div>
      </div>


      <div className="space-y-board-card">
        {(taskTicketLinks || []).map((link): React.JSX.Element => (
          <div key={link.link_id} className="flex items-center justify-between p-2 bg-gray-50 rounded">
            <div className="flex flex-col">
              <span className="flex items-center gap-1">
                {link.restricted && (
                  <span
                    title={linkT('restrictedTooltip', 'Limited details — you are not assigned to this ticket')}
                    aria-label={linkT('restrictedTooltip', 'Limited details — you are not assigned to this ticket')}
                    className="inline-flex"
                  >
                    <Lock className="h-3.5 w-3.5 text-gray-500" />
                  </span>
                )}
                <span>{link.ticket_number} - {link.title}</span>
              </span>
              {!link.restricted && link.status_name && (
                <span className="text-xs text-gray-500 mt-0.5">
                  {link.status_name}
                </span>
              )}
            </div>
            <div className="flex items-center space-x-toolbar">
              {link.bill_under_project === false && (
                <span className="text-xs px-2 py-0.5 rounded bg-gray-200 text-gray-700">
                  {linkT('billingOffBadge', 'Billed at client level')}
                </span>
              )}
              <Button
                id={`toggle-link-billing-${link.link_id}-button`}
                type="button"
                variant="ghost"
                onClick={() => onToggleLinkBilling(link)}
                // The badge above carries the state for sighted users; an
                // icon-only button has to say the same thing out loud.
                aria-label={link.bill_under_project === false
                  ? linkT('billingOffTooltip', "Bill this ticket's time as project time")
                  : linkT('billingOnTooltip', "Stop billing this ticket's time as project time")}
                title={link.bill_under_project === false
                  ? linkT('billingOffTooltip', "Bill this ticket's time as project time")
                  : linkT('billingOnTooltip', "Stop billing this ticket's time as project time")}
                className="flex items-center text-sm"
              >
                <Wallet className={`h-4 w-4 ${link.bill_under_project === false ? 'text-gray-400' : ''}`} />
              </Button>
              {!link.restricted && (
                <Button
                  id={`view-ticket-${link.ticket_id}-button`}
                  type="button"
                  variant="ghost"
                  onClick={() => onViewTicket(link.ticket_id)}
                  className="flex items-center text-sm"
                >
                  <ExternalLink className="h-4 w-4 mr-1" />
                </Button>
              )}
              <Button
                id={`delete-link-${link.link_id}-button`}
                type="button"
                variant="ghost"
                onClick={() => onDeleteLink(link.link_id)}
                className="flex items-center text-sm text-destructive hover:text-destructive"
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          </div>
        ))}
      </div>

      {showLinkTicketDialog && (
        <Dialog
          isOpen={showLinkTicketDialog}
          onClose={() => setShowLinkTicketDialog(false)}
          title={linkT('linkExistingTitle', 'Link existing ticket')}
          footer={
            <FormActions
              id="task-ticket-links"
              isSaving={linkingTicket}
              form="task-ticket-links-form"
              mode="create"
              cancelId="cancel-link-dialog-button"
              saveId="confirm-link-button"
              saveLabel={linkT('linkTicket', 'Link ticket')}
              onCancel={() => setShowLinkTicketDialog(false)}
            />
          }
        >
          <DialogContent>
            <Form id="task-ticket-links-form" onSubmit={async () => {
              if (linkingTicket) return;
              setLinkingTicket(true);
              try {
                await onLinkTicket();
              } finally {
                setLinkingTicket(false);
              }
            }}>
            <div className="relative">
              <div className="[&_select]:z-[200] [&_[role=listbox]]:z-[200] [&_[role=presentation]]:z-[200] [&_.radix-select-content]:z-[200] [&_.radix-select-portal]:z-[200] [&_.radix-select-viewport]:z-[200]">
                  <div className="space-y-field">
                    {/* Top Section - Search and Category on same line */}
                    <div className="flex gap-toolbar">
                      <div className="flex-1">
                        <SearchInput
                          placeholder={linkT('searchTicketsPlaceholder', 'Search tickets...')}
                          value={searchTerm}
                          onChange={(e) => setSearchTerm(e.target.value)}
                          onClear={() => setSearchTerm('')}
                          className="w-full text-sm"
                        />
                      </div>
                      <div className="flex-1">
                        {renderCategoryPicker({
                          id: 'category-picker',
                          categories,
                          selectedCategories,
                          onSelect: setSelectedCategories,
                          placeholder: linkT('categoryPlaceholder', 'Category'),
                          multiSelect: false,
                        })}
                      </div>
                    </div>

                    {/* Rest of the filters */}
                    <div className="grid grid-cols-2 gap-x-field gap-y-field">
                      <div className="space-y-field">
                        <FormField label={linkT('assignedToLabel', 'Assigned to')}>
                          <UserPicker
                            value={selectedUser}
                            onValueChange={setSelectedUser}
                            users={users}
                            getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                            size="sm"
                          />
                        </FormField>
                        <FormField label={linkT('boardLabel', 'Board')}>
                          <BoardPicker
                            id='board-picker'
                            boards={boards}
                            onSelect={handleBoardSelect}
                            selectedBoardId={selectedBoard}
                            filterState={boardFilterState}
                            onFilterStateChange={setBoardFilterState}
                          />
                        </FormField>
                      </div>

                      <div className="space-y-field">
                        <FormField label={linkT('statusLabel', 'Status')}>
                          <CustomSelect
                            value={selectedTicketStatus}
                            onValueChange={setSelectedTicketStatus}
                            options={statusOptions}
                            placeholder={linkT('allStatuses', 'All statuses')}
                          />
                        </FormField>
                        <FormField label={linkT('priorityLabel', 'Priority')}>
                          <CustomSelect
                            value={selectedPriority}
                            onValueChange={setSelectedPriority}
                            options={priorityOptions}
                            placeholder={linkT('allPriorities', 'All priorities')}
                          />
                        </FormField>
                      </div>
                    </div>

                    {/* Active Filters */}
                    <div className="mt-block mb-2">
                      {(searchTerm || selectedCategories.length > 0 || selectedUser || 
                        selectedBoard || selectedTicketStatus !== 'all' || 
                        (selectedPriority && selectedPriority !== 'all')) && (
                        <div className="flex flex-wrap gap-toolbar mb-head">
                          {searchTerm && (
                            <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                              {linkT('searchFilterLabel', 'Search: {{value}}', { value: searchTerm })}
                              <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('search')} className="text-gray-500 hover:text-gray-700">
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          {selectedCategories.length > 0 && (
                            <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                              {linkT('categoriesFilterLabel', 'Categories: {{count}}', { count: selectedCategories.length })}
                              <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('category')} className="text-gray-500 hover:text-gray-700">
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          {selectedUser && (
                            <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                              {linkT('assignedFilterLabel', 'Assigned: {{name}}', {
                                name: users.find(u => u.user_id === selectedUser)?.first_name || '',
                              })}
                              <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('user')} className="text-gray-500 hover:text-gray-700">
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          {selectedBoard && (
                            <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                              {linkT('boardFilterLabel', 'Board: {{name}}', {
                                name: boards.find(c => c.board_id === selectedBoard)?.board_name || '',
                              })}
                              <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('board')} className="text-gray-500 hover:text-gray-700">
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          {selectedPriority && selectedPriority !== 'all' && (
                            <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                              {linkT('priorityFilterLabel', 'Priority: {{label}}', {
                                label: priorityOptions.find(p => p.value === selectedPriority)?.label || '',
                              })}
                              <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('priority')} className="text-gray-500 hover:text-gray-700">
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          {selectedTicketStatus !== 'all' && (
                            <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                              {linkT('statusFilterLabel', 'Status: {{label}}', {
                                label: statusOptions.find(s => s.value === selectedTicketStatus)?.label || '',
                              })}
                              <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('status')} className="text-gray-500 hover:text-gray-700">
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          <Button
                            id="clear-filters-button"
                            variant="ghost"
                            size="sm"
                            onClick={clearAllFilters}
                            className="text-gray-500"
                          >
                            {t('resetFilters', 'Reset')}
                          </Button>
                        </div>
                      )}
                    </div>
                    
                    {/* Billing choice — pre-ticked: the ticket's time bills as project time */}
                    <FormField layout="inline" label={linkT('billUnderProjectLabel', "Bill this ticket's time as project time")}>
                      <Checkbox
                      id="bill-under-project-checkbox"
                      checked={billUnderProject}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => setBillUnderProject(e.target.checked)}
                      containerClassName="mt-field"
                    />
                    </FormField>

                    {/* Tickets Dropdown */}
                    <FormField label={linkT('selectTicket', 'Select ticket')} required error={!selectedTicketId ? t('common:form.missing.selectOption') : null}>
            <TicketSelect
                      value={selectedTicketId}
                      onValueChange={setSelectedTicketId}
                      options={filteredTicketOptions}
                      placeholder={linkT('selectTicketPlaceholder', 'Select a ticket')}
                      className="w-full"
                      searchValue={searchTerm}
                      onSearchChange={setSearchTerm}
                    />
          </FormField>

                </div>
              </div>
            </div>
            </Form>
          </DialogContent>
        </Dialog>
      )}

      {showCreateDialog && renderQuickAddTicket({
        open: showCreateDialog,
        onOpenChange: (open) => {
          if (!open) {
            setShowCreateDialog(false);
          }
        },
        onTicketAdded: onNewTicketCreated,
        prefilledClient: prefilledClient,
        prefilledTitle: ticketPrefill?.title,
        prefilledDescription: ticketPrefill?.description,
        prefilledAssignedTo: ticketPrefill?.assigned_to ?? undefined,
        prefilledDueDate: ticketPrefill?.due_date ?? undefined,
        prefilledAdditionalAgents: ticketPrefill?.additional_agents,
        isEmbedded: true,
        renderBeforeFooter: () => (
          <Checkbox
            id="link-new-ticket-checkbox"
            checked={shouldLinkNewTicket}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setShouldLinkNewTicket(e.target.checked)}
            label={linkT('linkToTaskLabel', 'Link this ticket to the task')}
            containerClassName="mt-2"
          />
        ),
      })}
    </div>
  );
});

export default TaskTicketLinks;
