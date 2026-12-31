'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { BoardPicker } from '@alga-psa/ui/components/settings/general/BoardPicker';
import { ITicketListFilters, ITicketListItem, ITicketCategory, IBoard, IStatus } from '@alga-psa/types';
import { matchesStandardCategoryFilter, standardCategoryFilterOptions } from '@alga-psa/shared/lib/tickets/standardCategoryFilterOptions';
import { IUser } from '@shared/interfaces/user.interfaces';
import { getTicketStatuses } from '@alga-psa/reference-data/actions';
import { getAllPriorities } from '@alga-psa/reference-data/actions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { X } from 'lucide-react';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { useTicketIntegration } from '../context/TicketIntegrationContext';
import TicketSelect, { TicketOption } from './TicketSelect';
import { mapTicketToTaskFields, TaskPrefillFields } from '../lib/taskTicketMapping';
import { useTranslation } from 'react-i18next';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface SelectOption {
  value: string;
  label: string;
}

interface PrefillFromTicketDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPrefill: (payload: {
    prefillData: TaskPrefillFields;
    ticket: {
      ticket_id: string;
      ticket_number: string;
      title: string;
      status_name?: string;
      is_closed?: boolean;
      closed_at?: string | null;
    };
    shouldLink: boolean;
  }) => void;
  users: IUser[];
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function PrefillFromTicketDialog({
  open,
  onOpenChange,
  onPrefill,
  users
}: PrefillFromTicketDialogProps): React.JSX.Element {
  const { t } = useTranslation(['features/projects', 'common']);
  const {
    getTicketsForList,
    getConsolidatedTicketData,
    getTicketCategories,
    getAllBoards,
    renderCategoryPicker
  } = useTicketIntegration();

  const [tickets, setTickets] = useState<ITicketListItem[]>([]);
  const [ticketsLoaded, setTicketsLoaded] = useState(false);
  const [selectedTicketId, setSelectedTicketId] = useState('');
  const [searchValue, setSearchValue] = useState('');
  const [shouldLink, setShouldLink] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Filter state
  const [categories, setCategories] = useState<ITicketCategory[]>([]);
  // R9: every id de-duplicated out of the list above, mapped to the representative that stands for
  // the same standard category, so a ticket on another ITIL board still matches the filter.
  const [categoryAliases, setCategoryAliases] = useState<Record<string, string>>({});
  const [retainedCategoryAliases, setRetainedCategoryAliases] = useState<Record<string, string>>({});
  const [boards, setBoards] = useState<IBoard[]>([]);
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedUser, setSelectedUser] = useState('');
  const [selectedBoard, setSelectedBoard] = useState('');
  const [boardFilterState, setBoardFilterState] = useState<'active' | 'inactive' | 'all'>('all');
  const [selectedTicketStatus, setSelectedTicketStatus] = useState('all');
  const [selectedPriority, setSelectedPriority] = useState('');
  const [statusOptions, setStatusOptions] = useState<SelectOption[]>([
    { value: 'all', label: t('dialogs.prefillFromTicket.allStatuses', 'All statuses') }
  ]);
  const [priorityOptions, setPriorityOptions] = useState<SelectOption[]>([
    { value: 'all', label: t('dialogs.prefillFromTicket.allPriorities', 'All priorities') }
  ]);
  const [filterOptionsLoaded, setFilterOptionsLoaded] = useState(false);

  useEffect(() => {
    if (!open) return;

    if (!ticketsLoaded) {
      const fetchTickets = async () => {
        try {
          const filters: ITicketListFilters = { boardFilterState: 'all' };
          const results = await getTicketsForList(filters);
          if (isReturnedActionError(results)) {
            handleError(getErrorMessage(results));
            setTickets([]);
            return;
          }
          setTickets(results || []);
          setTicketsLoaded(true);
        } catch (error) {
          console.error('Error fetching tickets for prefill:', error);
          setTickets([]);
        }
      };
      fetchTickets();
    }

    if (!filterOptionsLoaded) {
      const fetchFilterOptions = async () => {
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

          setStatusOptions([
            { value: 'all', label: t('dialogs.prefillFromTicket.allStatuses', 'All statuses') },
            ...fetchedStatuses.map((status: IStatus): SelectOption => ({
              value: status.status_id!,
              label: status.name ?? ''
            }))
          ]);

          setPriorityOptions([
            { value: 'all', label: t('dialogs.prefillFromTicket.allPriorities', 'All priorities') },
            ...(priorities || []).map((priority): SelectOption => ({
              value: priority.priority_id,
              label: priority.priority_name
            }))
          ]);

          setFilterOptionsLoaded(true);
        } catch (error) {
          console.error('Error fetching filter options:', error);
        }
      };
      fetchFilterOptions();
    }
  }, [open, ticketsLoaded, filterOptionsLoaded, t]);

  const clearAllFilters = () => {
    setSearchValue('');
    setSelectedCategories([]);
    setSelectedUser('');
    setSelectedBoard('');
    setSelectedPriority('');
    setSelectedTicketStatus('all');
    setBoardFilterState('all');
  };

  const removeFilter = (filterType: string) => {
    switch (filterType) {
      case 'search': setSearchValue(''); break;
      case 'category': setSelectedCategories([]); break;
      case 'user': setSelectedUser(''); break;
      case 'board': setSelectedBoard(''); setBoardFilterState('all'); break;
      case 'priority': setSelectedPriority(''); break;
      case 'status': setSelectedTicketStatus('all'); break;
    }
  };

  const hasActiveFilters = searchValue || selectedCategories.length > 0 || selectedUser ||
    selectedBoard || selectedTicketStatus !== 'all' ||
    (selectedPriority && selectedPriority !== 'all');

  const filteredOptions = useMemo<TicketOption[]>(() => {
    const searchTerms = searchValue.toLowerCase().split(' ').filter(Boolean);
    return tickets
      .filter(ticket => {
        const searchableText = `
          ${ticket.ticket_number}
          ${ticket.title}
          ${ticket.status_name || ''}
          ${users.find(u => u.user_id === ticket.assigned_to)?.first_name || ''}
        `.toLowerCase();
        const matchesSearch = searchTerms.length === 0 || searchTerms.every(term => searchableText.includes(term));
        const matchesCategory = selectedCategories.length === 0 ||
          [ticket.category_id, ticket.subcategory_id].some(categoryId =>
            matchesStandardCategoryFilter(categoryId, selectedCategories, categoryAliases, retainedCategoryAliases));
        const matchesUser = !selectedUser || ticket.assigned_to === selectedUser;
        const matchesBoard = !selectedBoard || selectedBoard === 'all' || ticket.board_id === selectedBoard;
        const matchesPriority = !selectedPriority || selectedPriority === 'all' || ticket.priority_id === selectedPriority;
        const matchesStatus = selectedTicketStatus === 'all' || ticket.status_id === selectedTicketStatus;

        return matchesSearch && matchesCategory && matchesUser && matchesBoard && matchesPriority && matchesStatus;
      })
      .map(ticket => ({
        value: ticket.ticket_id ?? '',
        label: `${ticket.ticket_number} - ${ticket.title}`,
        status: ticket.status_name || undefined
      }))
      .filter(option => option.value);
  }, [tickets, searchValue, selectedCategories, categoryAliases, retainedCategoryAliases, selectedUser, selectedBoard, selectedPriority, selectedTicketStatus, users]);

  const handleConfirm = async () => {
    if (isSubmitting) return;
    if (!selectedTicketId) return;
    setIsSubmitting(true);
    try {
      const consolidated = await getConsolidatedTicketData(selectedTicketId);
      const ticket = consolidated.ticket;
      const additionalAgents = consolidated.additionalAgents;
      const availableAgents = consolidated.availableAgents;
      const ticketWithAgents = {
        ...ticket,
        additional_agents: additionalAgents?.map((a: any) => {
          const userId = a.additional_user_id || a.assigned_to;
          const agentUser = availableAgents?.find((u: any) => u.user_id === userId);
          return {
            user_id: userId,
            name: agentUser ? `${agentUser.first_name} ${agentUser.last_name || ''}`.trim() : undefined
          };
        })
      };
      const prefillData = mapTicketToTaskFields(ticketWithAgents);
      onPrefill({
        prefillData,
        ticket: {
          ticket_id: ticket.ticket_id,
          ticket_number: ticket.ticket_number,
          title: ticket.title,
          status_name: ticket.status_name,
          is_closed: ticket.is_closed,
          closed_at: ticket.closed_at
        },
        shouldLink
      });
      onOpenChange(false);
    } catch (error) {
      console.error('Error fetching ticket data for prefill:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={open}
      onClose={() => onOpenChange(false)}
      title={t('dialogs.prefillFromTicket.title', 'Prefill from ticket')}
      footer={
        <FormActions
          id="prefill-from-ticket-dialog"
          form="prefill-from-ticket-dialog-form"
          mode="create"
          cancelId="prefill-cancel-button"
          saveId="prefill-confirm-button"
          saveLabel={t('dialogs.prefillFromTicket.confirm', 'Prefill')}
          onCancel={() => onOpenChange(false)}
          isSaving={isSubmitting}
        />
      }
    >
      <DialogContent>
        <Form id="prefill-from-ticket-dialog-form" onSubmit={() => void (handleConfirm)()}>
        <div className="space-y-field">
          {/* Search and Category on same line */}
          <div className="flex gap-toolbar">
            <div className="flex-1">
              <SearchInput
                placeholder={t('dialogs.prefillFromTicket.searchTicketsPlaceholder', 'Search tickets...')}
                value={searchValue}
                onChange={(e) => setSearchValue(e.target.value)}
                onClear={() => setSearchValue('')}
                className="w-full text-sm"
              />
            </div>
            <div className="flex-1">
              {renderCategoryPicker({
                id: 'prefill-category-picker',
                categories,
                selectedCategories,
                onSelect: setSelectedCategories,
                placeholder: t('taskTicketLinks.categoryPlaceholder', 'Category'),
                multiSelect: false,
              })}
            </div>
          </div>

          {/* Filters grid */}
          <div className="grid grid-cols-2 gap-x-field gap-y-field">
            <div className="space-y-field">
              <FormField label={t('taskTicketLinks.assignedToLabel', 'Assigned to')}>
                <UserPicker
                  value={selectedUser}
                  onValueChange={setSelectedUser}
                  users={users}
                  getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                  size="sm"
                />
              </FormField>
              <FormField label={t('taskTicketLinks.boardLabel', 'Board')}>
                <BoardPicker
                  id="prefill-board-picker"
                  boards={boards}
                  onSelect={(boardId) => {
                    setSelectedBoard(boardId);
                    setBoardFilterState('all');
                  }}
                  selectedBoardId={selectedBoard}
                  filterState={boardFilterState}
                  onFilterStateChange={setBoardFilterState}
                />
              </FormField>
            </div>

            <div className="space-y-field">
              <FormField label={t('taskTicketLinks.statusLabel', 'Status')}>
                <CustomSelect
                  value={selectedTicketStatus}
                  onValueChange={setSelectedTicketStatus}
                  options={statusOptions}
                  placeholder={t('dialogs.prefillFromTicket.allStatuses', 'All statuses')}
                />
              </FormField>
              <FormField label={t('taskTicketLinks.priorityLabel', 'Priority')}>
                <CustomSelect
                  value={selectedPriority}
                  onValueChange={setSelectedPriority}
                  options={priorityOptions}
                  placeholder={t('dialogs.prefillFromTicket.allPriorities', 'All priorities')}
                />
              </FormField>
            </div>
          </div>

          {/* Active Filters */}
          {hasActiveFilters && (
            <div className="flex flex-wrap gap-toolbar">
              {searchValue && (
                <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                  {t('taskTicketLinks.searchFilterLabel', 'Search: {{value}}', { value: searchValue })}
                  <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('search')} className="text-gray-500 hover:text-gray-700">
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
              {selectedCategories.length > 0 && (
                <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                  {t('taskTicketLinks.categoriesFilterLabel', 'Categories: {{count}}', { count: selectedCategories.length })}
                  <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('category')} className="text-gray-500 hover:text-gray-700">
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
              {selectedUser && (
                <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                  {t('taskTicketLinks.assignedFilterLabel', 'Assigned: {{name}}', {
                    name: users.find(u => u.user_id === selectedUser)?.first_name ?? '',
                  })}
                  <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('user')} className="text-gray-500 hover:text-gray-700">
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
              {selectedBoard && (
                <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                  {t('taskTicketLinks.boardFilterLabel', 'Board: {{name}}', {
                    name: boards.find(b => b.board_id === selectedBoard)?.board_name ?? '',
                  })}
                  <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('board')} className="text-gray-500 hover:text-gray-700">
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
              {selectedPriority && selectedPriority !== 'all' && (
                <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                  {t('taskTicketLinks.priorityFilterLabel', 'Priority: {{label}}', {
                    label: priorityOptions.find(p => p.value === selectedPriority)?.label ?? '',
                  })}
                  <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('priority')} className="text-gray-500 hover:text-gray-700">
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
              {selectedTicketStatus !== 'all' && (
                <span className="inline-flex items-center gap-1 text-sm bg-gray-100 px-2 py-1 rounded">
                  {t('taskTicketLinks.statusFilterLabel', 'Status: {{label}}', {
                    label: statusOptions.find(s => s.value === selectedTicketStatus)?.label ?? '',
                  })}
                  <button type="button" aria-label={t('common:actions.remove', 'Remove')} onClick={() => removeFilter('status')} className="text-gray-500 hover:text-gray-700">
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
              <Button
                id="prefill-clear-filters-button"
                variant="ghost"
                size="sm"
                onClick={clearAllFilters}
                className="text-gray-500"
              >
                {t('resetFilters', 'Reset')}
              </Button>
            </div>
          )}

          {/* Ticket Select */}
          <FormField label={t('dialogs.prefillFromTicket.selectTicket', 'Select ticket')} required error={!selectedTicketId ? t('common:form.missing.selectOption') : null}>
            <TicketSelect
            options={filteredOptions}
            value={selectedTicketId}
            onValueChange={setSelectedTicketId}
            searchValue={searchValue}
            onSearchChange={setSearchValue}
          />
          </FormField>

          <FormField layout="inline" label={t('dialogs.prefillFromTicket.linkTicketLabel', 'Link this ticket to the task')}>
            <Checkbox
            id="prefill-link-checkbox"
            checked={shouldLink}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => setShouldLink(event.target.checked)}
          />
          </FormField>
        </div>

        </Form>
      </DialogContent>
    </Dialog>
  );
}
