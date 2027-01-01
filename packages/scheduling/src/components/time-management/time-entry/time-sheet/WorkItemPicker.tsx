'use client'
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { WorkItemList } from './WorkItemList';
import { Filter, XCircle } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import Spinner from '@alga-psa/ui/components/Spinner';
import { IWorkItem, IExtendedWorkItem, WorkItemWithStatus, WorkItemType } from '@alga-psa/types';
import { ITimePeriodView } from '@alga-psa/types';
import { searchPickerWorkItems, createWorkItem, getWorkItemPickerOptions } from '@alga-psa/scheduling/actions';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { IUser } from '@shared/interfaces/user.interfaces';
import { getAllUsersBasic, getCurrentUser, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface WorkItemPickerProps {
  onSelect: (workItem: IWorkItem | null) => void;
  availableWorkItems: IWorkItem[];
  initialWorkItemId?: string | null;
  initialWorkItemType?: WorkItemType;
  timePeriod?: ITimePeriodView;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export function WorkItemPicker({ onSelect, availableWorkItems, initialWorkItemId, timePeriod }: WorkItemPickerProps) {
  const { t } = useTranslation('msp/time-entry');
  const { formatDate } = useFormatters();
  const [searchTerm, setSearchTerm] = useState('');
  const [workItems, setWorkItems] = useState<WorkItemWithStatus[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [assignedTo, setAssignedTo] = useState<string>('');
  const [assignedToMe, setAssignedToMe] = useState(false);
  const [clientId, setClientId] = useState<string>('');
  const [startDate, setStartDate] = useState<Date | undefined>();
  const [endDate, setEndDate] = useState<Date | undefined>();
  const [users, setUsers] = useState<IUser[]>([]);
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [isFiltersExpanded, setIsFiltersExpanded] = useState(false);
  const [showAdHocForm, setShowAdHocForm] = useState(false);
  const [adHocTitle, setAdHocTitle] = useState('');
  const [startTime, setStartTime] = useState<Date>(new Date());
  const [endTime, setEndTime] = useState<Date>(() => {
    const date = new Date();
    date.setHours(date.getHours() + 1); // Default to 1 hour duration
    return date;
  });
  const [dateErrors, setDateErrors] = useState<{
    start?: string;
    end?: string;
  }>({});
  const [searchType, setSearchType] = useState<WorkItemType | 'all'>('all');
  // What this viewer may be offered, decided by the server (a seat technician: tickets and project tasks only).
  // Narrowest until it resolves, so a control is never shown to a viewer who may not use it.
  const [offered, setOffered] = useState<{ types: WorkItemType[]; canCreateAdHoc: boolean }>({
    types: ['ticket', 'project_task'],
    canCreateAdHoc: false,
  });
  useEffect(() => {
    let cancelled = false;
    getWorkItemPickerOptions()
      .then((result) => { if (!cancelled && !isReturnedActionError(result)) setOffered(result); })
      .catch(() => { /* stay narrow; the server remains the boundary */ });
    return () => { cancelled = true; };
  }, []);
  const [selectedWorkItemId, setSelectedWorkItemId] = useState<string | null>(initialWorkItemId ?? null);

  const initialWorkItem = useMemo(() => {
    if (!initialWorkItemId) {
      return null;
    }

    const match = availableWorkItems.find((item) => item.work_item_id === initialWorkItemId);
    if (!match) {
      return null;
    }

    return {
      ...match,
      status: 'Active',
    } as WorkItemWithStatus;
  }, [availableWorkItems, initialWorkItemId]);

  const validateDates = useCallback((start: Date, end: Date) => {
    const errors: { start?: string; end?: string } = {};

    // First check if end is after start
    if (end <= start) {
      errors.end = t('timeEntryForm.validation.endAfterStartPicker', {
        defaultValue: 'End time must be after start time'
      });
    }

    // Then check time period constraints if provided
    if (timePeriod) {
      // Parse period dates (they are in YYYY-MM-DD format)
      const [periodStartYear, periodStartMonth, periodStartDay] = timePeriod.start_date.split('-').map(Number);
      const [periodEndYear, periodEndMonth, periodEndDay] = timePeriod.end_date.split('-').map(Number);

      // Create period boundaries in local time
      const periodStart = new Date(periodStartYear, periodStartMonth - 1, periodStartDay);
      const periodEnd = new Date(periodEndYear, periodEndMonth - 1, periodEndDay);

      // Get dates for comparison (strip time component)
      const startDate = new Date(start.getFullYear(), start.getMonth(), start.getDate());
      const endDate = new Date(end.getFullYear(), end.getMonth(), end.getDate());

      // Ensure we're comparing just the dates
      periodStart.setHours(0, 0, 0, 0);
      periodEnd.setHours(23, 59, 59, 999);
      startDate.setHours(0, 0, 0, 0);
      endDate.setHours(23, 59, 59, 999);

      // Format dates for display
      const periodRange = `${formatDate(periodStart, {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      })} - ${formatDate(periodEnd, {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      })}`;
      
      if (startDate < periodStart || startDate > periodEnd) {
        errors.start = t('timeEntryForm.validation.timePeriodRange', {
          defaultValue: 'Date must be within the current period ({{periodRange}})',
          periodRange
        });
      }

      if (endDate < periodStart || endDate > periodEnd) {
        errors.end = t('timeEntryForm.validation.timePeriodRange', {
          defaultValue: 'Date must be within the current period ({{periodRange}})',
          periodRange
        });
      }
    }

    setDateErrors(errors);
    return Object.keys(errors).length === 0;
  }, [formatDate, t, timePeriod]);

  // Validate dates whenever they change
  useEffect(() => {
    validateDates(startTime, endTime);
  }, [startTime, endTime, validateDates]);

  useEffect(() => {
    const loadData = async () => {
      try {
        const fetchedUsers = await getAllUsersBasic();
        setUsers(fetchedUsers);
      } catch (error) {
        console.error('Error loading data:', error);
      }
    };
    loadData();
  }, []);

  // Handle "Assigned to me" toggle
  const handleAssignedToMeChange = async (checked: boolean) => {
    setAssignedToMe(checked);
    if (checked) {
      try {
        const currentUser = await getCurrentUser();
        if (currentUser) {
          setAssignedTo(currentUser.user_id);
        }
      } catch (error) {
        console.error('Error getting current user:', error);
      }
    } else {
      setAssignedTo('');
    }
    setCurrentPage(1);
    loadWorkItems(searchTerm, 1);
  };
  const pageSize = 10;

  const loadWorkItems = useCallback(async (term: string, page: number) => {
    setIsSearching(true);
    try {
      const result = await searchPickerWorkItems({
        searchTerm: term,
        page,
        pageSize,
        sortBy: 'name',
        sortOrder: 'asc',
        includeInactive,
        assignedTo: assignedTo || undefined,
        assignedToMe,
        clientId: clientId || undefined,
        type: searchType,
        dateRange: startDate || endDate ? {
          start: startDate,
          end: endDate
        } : undefined,
        availableWorkItemIds: availableWorkItems.map(item => item.work_item_id),
      });

      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        setWorkItems([]);
        setTotal(0);
        setHasMore(false);
        return;
      }
      
      const itemsWithStatus = result.items.map((item: Omit<IExtendedWorkItem, "tenant">): WorkItemWithStatus => ({
        ...item,
        status: 'Active',
        scheduled_start: item.type === 'ad_hoc' ? item.scheduled_start : undefined,
        scheduled_end: item.type === 'ad_hoc' ? item.scheduled_end : undefined
      }));

      setWorkItems(itemsWithStatus);
      setTotal(result.total);
      setHasMore(page * pageSize < result.total);
    } catch (error) {
      console.error('Error loading work items:', error);
      // Show error state in the list
      setWorkItems([]);
      setTotal(0);
      setHasMore(false);
    } finally {
      setIsSearching(false);
    }
  }, [availableWorkItems, includeInactive, assignedTo, assignedToMe, clientId, startDate, endDate, searchType]);

  // Set initial date range based on time period, but only for timesheet context
  useEffect(() => {
    // Check if we're in a timesheet context by checking if timePeriod has a period_id
    if (timePeriod?.period_id) {
      const [startYear, startMonth, startDay] = timePeriod.start_date.split('-').map(Number);
      const [endYear, endMonth, endDay] = timePeriod.end_date.split('-').map(Number);
      
      // Create Date objects for start and end of the time period
      const periodStart = new Date(startYear, startMonth - 1, startDay);
      const periodEnd = new Date(endYear, endMonth - 1, endDay);
      periodEnd.setHours(23, 59, 59, 999); // Set to end of day
      
      setStartDate(periodStart);
      setEndDate(periodEnd);
    }
  }, [timePeriod]);

  // Load initial items when component mounts or when timePeriod changes
  useEffect(() => {
    loadWorkItems('', 1);
  }, [loadWorkItems]);

  const debouncedSearch = useCallback(
    debounce((term: string) => {
      setCurrentPage(1);
      loadWorkItems(term, 1);
    }, 200),
    [loadWorkItems]
  );

  useEffect(() => {
    debouncedSearch(searchTerm);
  }, [searchTerm, debouncedSearch]);

  useEffect(() => {
    setSelectedWorkItemId(initialWorkItemId ?? null);
  }, [initialWorkItemId]);

  const handlePageChange = (newPage: number) => {
    if (!isSearching && newPage >= 1 && newPage <= Math.ceil(total / pageSize)) {
      setCurrentPage(newPage);
      loadWorkItems(searchTerm, newPage);
    }
  };

  const totalPages = Math.ceil(total / pageSize);

  const handleSelectWorkItem = useCallback((workItem: IWorkItem | null) => {
    if (!workItem) {
      return;
    }

    setSelectedWorkItemId(workItem.work_item_id);
    onSelect(workItem);
  }, [onSelect]);

  return (
    <div className="flex flex-col h-auto max-h-[70vh] min-h-[200px] transition-all duration-300 ease-in-out">
      <div className="flex-none bg-white pb-block overflow-visible">
        <div className="flex justify-between items-center mb-field">
          {!offered.canCreateAdHoc ? null : !showAdHocForm ? (
            <CreateButton
              onClick={() => setShowAdHocForm(true)}
              variant="outline"
              className="text-sm"
              id="create-adhoc-entry-btn"
              label={t('workItemPicker.actions.createAdHocEntry', { defaultValue: 'Add ad-hoc entry' })}
            />
          ) : (
            <div className="flex items-center gap-toolbar">
              <div className="flex flex-col gap-2 w-full">
                <Input
                  value={adHocTitle}
                  onChange={(e) => setAdHocTitle(e.target.value)}
                  placeholder={t('workItemPicker.placeholders.adHocTitle', {
                    defaultValue: 'Enter title for ad-hoc entry'
                  })}
                  className="flex-1"
                  autoFocus
                />
                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-fact">
                    <DateTimePicker
                      value={startTime}
                      onChange={setStartTime}
                      placeholder={t('workItemPicker.placeholders.startTime', { defaultValue: 'Start time' })}
                      id="adhoc-start-time"
                      className={dateErrors.start ? 'border-red-500' : ''}
                    />
                    {dateErrors.start && (
                      <div className="text-red-500 text-sm">
                        {dateErrors.start}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-col gap-fact">
                    <DateTimePicker
                      value={endTime}
                      onChange={setEndTime}
                      placeholder={t('workItemPicker.placeholders.endTime', { defaultValue: 'End time' })}
                      id="adhoc-end-time"
                      minDate={startTime}
                      className={dateErrors.end ? 'border-red-500' : ''}
                    />
                    {dateErrors.end && (
                      <div className="text-red-500 text-sm">
                        {dateErrors.end}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <Button
                onClick={() => {
                  setShowAdHocForm(false);
                  setAdHocTitle('');
                }}
                variant="ghost"
                className="text-sm"
                id="cancel-adhoc-entry-btn"
              >
                {t('common.actions.cancel', { defaultValue: 'Cancel' })}
              </Button>
              <Button
                onClick={async () => {
                  if (!adHocTitle.trim()) return;
                  
                  // Revalidate dates before saving
                  if (!validateDates(startTime, endTime)) {
                    if (dateErrors.start) toast.error(dateErrors.start);
                    if (dateErrors.end) toast.error(dateErrors.end);
                    return;
                  }

                  try {
                    const newItem = await createWorkItem({
                      type: 'ad_hoc',
                      name: adHocTitle,
                      title: adHocTitle,
                      // is_billable: true,
                      description: '',
                      startTime,
                      endTime,
                      scheduled_start: startTime.toISOString(),
                      scheduled_end: endTime.toISOString()
                    });

                    if (isReturnedActionError(newItem)) {
                      toast.error(getErrorMessage(newItem));
                      return;
                    }
                    
                    // Add to available work items to prevent duplicate showing
                    availableWorkItems.push(newItem);
                    onSelect(newItem);
                    
                    // Reset form
                    setShowAdHocForm(false);
                    setAdHocTitle('');
                  } catch (error) {
                    console.error('Error creating ad-hoc entry:', error);
                    toast.error(getErrorMessage(error));
                  }
                }}
                variant="outline"
                className="text-sm whitespace-nowrap"
                disabled={!adHocTitle.trim() || Object.keys(dateErrors).length > 0}
                id="save-adhoc-entry-btn"
              >
                {t('common:actions.save')}
              </Button>
            </div>
          )}
        </div>
        <div className="flex items-center gap-toolbar mb-field">
          <div className="relative flex-1">
            <SearchInput
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onClear={() => setSearchTerm('')}
              placeholder={t('workItemPicker.placeholders.search', { defaultValue: 'Search work items...' })}
              className="bg-white border-[rgb(var(--color-border-200))] w-full text-sm"
            />
            <svg
              className="absolute left-2.5 top-1/2 transform -translate-y-1/2 h-4 w-4 text-[rgb(var(--color-text-400))]"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
            {isSearching && (
              <div className="absolute right-3 top-1/2 transform -translate-y-1/2">
                <Spinner size="sm" className="scale-75" />
              </div>
            )}
          </div>
          <SwitchWithLabel
            label={t('workItemPicker.filters.includeInactive', { defaultValue: 'Include inactive' })}
            checked={includeInactive}
            onCheckedChange={(checked) => {
              setIncludeInactive(checked);
              setCurrentPage(1);
              loadWorkItems(searchTerm, 1);
            }}
            className="text-sm text-[rgb(var(--color-text-600))]"
          />
          <Button
            id="toggle-filters-btn"
            variant="ghost"
            onClick={() => setIsFiltersExpanded(!isFiltersExpanded)}
            className="flex items-center gap-toolbar bg-[rgb(var(--color-primary-100))] hover:bg-[rgb(var(--color-primary-100))]"
          >
            <Filter className="h-4 w-4" />
            {t('workItemPicker.filters.filters', { defaultValue: 'Filters' })}
            <svg
              className={`h-4 w-4 transition-transform ${isFiltersExpanded ? 'rotate-180' : ''}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </Button>
        </div>
        <div className="relative">
          <div className={`space-y-field transition-all duration-300 ease-in-out ${isFiltersExpanded ? 'max-h-[500px] opacity-100 pointer-events-auto' : 'max-h-0 opacity-0 pointer-events-none'}`} style={{ overflow: 'visible', zIndex: 600 }}>

            <div className="grid grid-cols-2 gap-field">
              <div className="flex items-center gap-field">
                <UserPicker
                  label={t('workItemPicker.filters.assignedTo', { defaultValue: 'Assigned to' })}
                  value={assignedTo}
                  onValueChange={(value) => {
                    setAssignedTo(value);
                    setCurrentPage(1);
                    loadWorkItems(searchTerm, 1);
                  }}
                  disabled={assignedToMe}
                  users={users}
                  getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                />
                <SwitchWithLabel
                  label={t('workItemPicker.filters.assignedToMe', { defaultValue: 'Assigned to me' })}
                  checked={assignedToMe}
                  onCheckedChange={handleAssignedToMeChange}
                  className="text-sm text-[rgb(var(--color-text-600))]"
                />
              </div>

            <div className="flex justify-end">
                <Button
                  variant="outline"
                  onClick={() => {
                    setAssignedTo('');
                    setAssignedToMe(false);
                    setClientId('');
                    setStartDate(undefined);
                    setEndDate(undefined);
                    setFilterState('active');
                    setClientTypeFilter('all');
                    setSearchType('all');
                    setSearchTerm('');
                    setCurrentPage(1);
                    loadWorkItems('', 1);
                  }}
                  className="whitespace-nowrap flex items-center gap-toolbar"
                  id="reset-filters"
                >
                  <XCircle className="h-4 w-4" />
                  {t('common.actions.reset', { defaultValue: 'Reset' })}
                </Button>
              </div>
              </div>
            <div className="flex items-center gap-field">
              <div className="flex items-center shrink-0 max-w-full">
                <ClientPicker
                  id="client-picker"
                  selectedClientId={clientId}
                  onSelect={(value: string | null) => {
                    setClientId(value || '');
                    setCurrentPage(1);
                    loadWorkItems(searchTerm, 1);
                  }}
                  filterState={filterState}
                  onFilterStateChange={setFilterState}
                  clientTypeFilter={clientTypeFilter}
                  onClientTypeFilterChange={setClientTypeFilter}
                  fitContent
                />
              </div>
              <div className="flex items-center shrink-0">
                <CustomSelect
                  value={searchType}
                  onValueChange={(value) => {
                    setSearchType(value as WorkItemType | 'all');
                    setCurrentPage(1);
                    loadWorkItems(searchTerm, 1);
                  }}
                  options={[
                    { value: 'all', label: t('common.types.all', { defaultValue: 'All types' }) },
                    { value: 'ticket', label: t('common.types.tickets', { defaultValue: 'Tickets' }) },
                    { value: 'project_task', label: t('common.types.projectTasks', { defaultValue: 'Project tasks' }) },
                    { value: 'interaction', label: t('common.types.interactions', { defaultValue: 'Interactions' }) },
                    { value: 'ad_hoc', label: t('common.types.adHocEntries', { defaultValue: 'Ad-hoc entries' }) }
                  ].filter((option) => option.value === 'all' || offered.types.includes(option.value as WorkItemType))}
                />
              </div>
              <div className="flex items-center flex-1 min-w-10 max-w-44">
                <DatePicker
                  label={t('workItemPicker.filters.startDate', { defaultValue: 'Start date' })}
                  value={startDate}
                  onChange={(date) => {
                    setStartDate(date);
                    setCurrentPage(1);
                    loadWorkItems(searchTerm, 1);
                  }}
                  placeholder={t('workItemPicker.filters.startDate', { defaultValue: 'Start date' })}
                  className="w-full"
                  collapsible
                  clearable
                />
              </div>
              <div className="flex items-center flex-1 min-w-10 max-w-44">
                <DatePicker
                  label={t('workItemPicker.filters.endDate', { defaultValue: 'End date' })}
                  value={endDate}
                  onChange={(date) => {
                    setEndDate(date);
                    setCurrentPage(1);
                    loadWorkItems(searchTerm, 1);
                  }}
                  placeholder={t('workItemPicker.filters.endDate', { defaultValue: 'End date' })}
                  className="w-full"
                  collapsible
                  clearable
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      <WorkItemList
        items={workItems}
        pinnedItem={initialWorkItem}
        selectedWorkItemId={selectedWorkItemId}
        isSearching={isSearching}
        currentPage={currentPage}
        totalPages={totalPages}
        total={total}
        hasMore={hasMore}
        onPageChange={handlePageChange}
        onSelect={handleSelectWorkItem}
      />
    </div>
  );
}

// Debounce function
function debounce<F extends (...args: any[]) => any>(func: F, wait: number): F {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  return function(this: any, ...args: Parameters<F>) {
    if (timeout !== null) {
      clearTimeout(timeout);
    }
    timeout = setTimeout(() => func.apply(this, args), wait);
  } as F;
}
