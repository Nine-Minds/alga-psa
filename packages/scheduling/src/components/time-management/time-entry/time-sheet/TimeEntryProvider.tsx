'use client';

import { createContext, useContext, useReducer, useEffect, useCallback, useMemo } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ITimeEntry, ITimeEntryWithWorkItem, ITimePeriod, ITimePeriodView } from '@alga-psa/types';
import { IExtendedWorkItem } from '@alga-psa/types';
import { TaxRegion } from '@alga-psa/types';
import {
  fetchClientTaxRateForWorkItem,
  fetchScheduleEntryForWorkItem,
  fetchServicesForTimeEntry,
  fetchTaxRegions,
  fetchTimeEntryServiceScopeFlags,
  resolveDefaultTicketTimeEntryService,
  type TimeEntryBootstrapCommercialData,
} from '../../../../actions/timeEntryActions';
import { getClientIdForWorkItem } from '../../../../lib/contractLineDisambiguation';
import { formatISO, parseISO } from 'date-fns';
import { generateUUID } from '@alga-psa/core';
import { getSchedulingClientById } from '../../../../actions/clientInteractionLookupActions';
import { Service, ITimeEntryWithNew } from './types';
import { useTimeEntryMode } from '../../../../context/TimeEntryModeContext';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

interface TimeEntryState {
  entries: ITimeEntryWithNew[];
  services: Service[];
  taxRegions: TaxRegion[];
  timeInputs: { [key: string]: string };
  editingIndex: number | null;
  totalDurations: number[];
  isLoading: boolean;
  error: string | null;
}

type TimeEntryAction =
  | { type: 'SET_INITIAL_DATA'; payload: { services: Service[]; taxRegions: TaxRegion[] } }
  | { type: 'SET_ENTRIES'; payload: ITimeEntryWithNew[] }
  | { type: 'SET_EDITING_INDEX'; payload: number | null }
  | { type: 'UPDATE_TIME_INPUTS'; payload: { [key: string]: string } }
  | { type: 'UPDATE_ENTRY'; payload: { index: number; entry: ITimeEntryWithNew } }
  | { type: 'REMOVE_ENTRY'; payload: number }
  | { type: 'SET_LOADING'; payload: boolean }
  | { type: 'SET_ERROR'; payload: string | null }
  | { type: 'UPDATE_DURATIONS'; payload: number[] };

const initialState: TimeEntryState = {
  entries: [],
  services: [],
  taxRegions: [],
  timeInputs: {},
  editingIndex: null,
  totalDurations: [],
  isLoading: true,
  error: null,
};

function timeEntryReducer(state: TimeEntryState, action: TimeEntryAction): TimeEntryState {
  switch (action.type) {
    case 'SET_INITIAL_DATA':
      return {
        ...state,
        services: action.payload.services,
        taxRegions: action.payload.taxRegions,
        isLoading: false,
      };
    case 'SET_ENTRIES':
      return {
        ...state,
        entries: action.payload,
      };
    case 'SET_EDITING_INDEX':
      return {
        ...state,
        editingIndex: action.payload,
      };
    case 'UPDATE_TIME_INPUTS':
      return {
        ...state,
        timeInputs: {
          ...state.timeInputs,
          ...action.payload,
        },
      };
    case 'UPDATE_ENTRY': {
      const newEntries = [...state.entries];
      newEntries[action.payload.index] = action.payload.entry;
      // Keep the per-entry durations in step with the edited span; the multi-day footer total sums them.
      const newDurations = [...state.totalDurations];
      newDurations[action.payload.index] = calculateDuration(
        parseISO(action.payload.entry.start_time),
        parseISO(action.payload.entry.end_time),
      );
      return {
        ...state,
        entries: newEntries,
        totalDurations: newDurations,
      };
    }
    case 'REMOVE_ENTRY': {
      const remaining = state.entries.filter((_, index) => index !== action.payload);
      return {
        ...state,
        entries: remaining,
        // Time inputs are keyed by entry index; after a removal they would belong to the wrong entry.
        // An absent key makes the form read the entry's own times.
        timeInputs: {},
        totalDurations: remaining.map(entry =>
          calculateDuration(parseISO(entry.start_time), parseISO(entry.end_time))
        ),
        editingIndex: remaining.length === 1 ? 0 : state.editingIndex,
      };
    }
    case 'SET_LOADING':
      return {
        ...state,
        isLoading: action.payload,
      };
    case 'SET_ERROR':
      return {
        ...state,
        error: action.payload,
      };
    case 'UPDATE_DURATIONS':
      return {
        ...state,
        totalDurations: action.payload,
      };
    default:
      return state;
  }
}

interface InitializeEntriesParams {
  existingEntries?: ITimeEntryWithWorkItem[];
  defaultStartTime?: Date;
  defaultEndTime?: Date;
  /**
   * One new entry per item (a stopwatch session split into work days). Takes precedence over
   * defaultStartTime/defaultEndTime, which describe the single-entry case.
   */
  defaults?: Array<{ start: Date; end: Date }>;
  defaultTaxRegion?: string;
  workItem: Omit<IExtendedWorkItem, 'tenant'>;
  date: Date;
  initialBootstrap?: TimeEntryBootstrapCommercialData | null;
}

interface TimeEntryContextType extends TimeEntryState {
  initializeEntries: (params: InitializeEntriesParams) => Promise<void>;
  updateEntry: (index: number, entry: ITimeEntryWithNew) => void;
  removeEntry: (index: number) => void;
  setEditingIndex: (index: number | null) => void;
  updateTimeInputs: (inputs: { [key: string]: string }) => void;
}

const TimeEntryContext = createContext<TimeEntryContextType | undefined>(undefined);

export function TimeEntryProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const { t } = useTranslation('msp/time-entry');
  const [state, dispatch] = useReducer(timeEntryReducer, initialState);
  const operational = useTimeEntryMode() === 'operational';

  const initializeEntries = useCallback(async ({
    existingEntries,
    defaultStartTime,
    defaultEndTime,
    defaults,
    defaultTaxRegion,
    workItem,
    date,
    initialBootstrap,
  }: InitializeEntriesParams): Promise<void> => {
    try {
      dispatch({ type: 'SET_LOADING', payload: true });

      // Operational mode (seat technician): no service catalog, tax, client-billing or contract reads at all.
      // The server actions are not invoked, so there is nothing to hide. Every other value below is derived
      // from local state exactly as the commercial path derives it.
      let clientId: string | null = null;
      let services: Service[] = [];
      let taxRegions: TaxRegion[] = [];
      let clientRegionCode: string | null = null;
      let ticketDefaultServiceId = '';

      if (!operational) {
        if (initialBootstrap) {
          clientId = initialBootstrap.clientId;
          services = initialBootstrap.services;
          taxRegions = [];
          clientRegionCode = initialBootstrap.clientRegionCode;
        } else {
          clientId = (workItem.type === 'ticket' || workItem.type === 'project_task')
            ? await getClientIdForWorkItem(workItem.work_item_id, workItem.type)
            : null;

          const [fetchedServices, fetchedTaxRegions, client] = await Promise.all([
            fetchServicesForTimeEntry(workItem.type),
            fetchTaxRegions(),
            clientId ? getSchedulingClientById(clientId) : Promise.resolve(null),
          ]);

          if (isActionMessageError(fetchedServices) || isActionPermissionError(fetchedServices)) {
            throw new Error(getErrorMessage(fetchedServices));
          }
          if (isActionMessageError(fetchedTaxRegions) || isActionPermissionError(fetchedTaxRegions)) {
            throw new Error(getErrorMessage(fetchedTaxRegions));
          }

          services = fetchedServices;
          taxRegions = fetchedTaxRegions;
          clientRegionCode = client?.region_code ?? null;
        }
      }

      // Tickets: split the picker into client-scoped services and (when the
      // scope covers only part of the catalog) an "Out of Scope" section at the
      // bottom. Failures leave the picker ungrouped rather than blocking entry.
      let scopedServices = services;
      if (!operational && workItem.type === 'ticket' && clientId) {
        try {
          const scope = await fetchTimeEntryServiceScopeFlags(clientId);
          if (!isActionMessageError(scope) && !isActionPermissionError(scope)
            && !scope.coversAllLabor && scope.inScopeServiceIds.length > 0) {
            const inScope = new Set(scope.inScopeServiceIds);
            const outOfScopeCount = services.filter((service) => !inScope.has(service.id)).length;
            // Only group when the split is real: some services in scope, some not.
            if (outOfScopeCount > 0 && outOfScopeCount < services.length) {
              scopedServices = services.map((service) => ({
                ...service,
                outOfScope: !inScope.has(service.id),
              }));
            }
          }
        } catch (error) {
          console.warn('Unable to resolve time entry service scope:', error);
        }
      }

      dispatch({
        type: 'SET_INITIAL_DATA',
        payload: { services: scopedServices, taxRegions },
      });

      // New ticket entries default to what the client actually holds (drawable
      // hour-block services first, then hourly contract-line services), with
      // the configured client/tenant defaults as fallback. Existing entries
      // and an explicitly supplied service are never overwritten.
      const serviceIds = new Set(services.map((service) => service.id));
      if (!operational && workItem.type === 'ticket' && !existingEntries?.length && clientId) {
        if (workItem.service_id && serviceIds.has(workItem.service_id)) {
          ticketDefaultServiceId = workItem.service_id;
        } else if (initialBootstrap) {
          if (initialBootstrap.defaultTicketServiceId && serviceIds.has(initialBootstrap.defaultTicketServiceId)) {
            ticketDefaultServiceId = initialBootstrap.defaultTicketServiceId;
          }
        } else {
          try {
            const resolved = await resolveDefaultTicketTimeEntryService({
              clientId,
              effectiveDate: defaults?.[0]?.start ?? defaultStartTime ?? date,
            });
            if (
              resolved &&
              'serviceId' in resolved &&
              resolved.serviceId &&
              serviceIds.has(resolved.serviceId)
            ) {
              ticketDefaultServiceId = resolved.serviceId;
            }
          } catch (error) {
            console.warn('Unable to resolve default ticket time entry service:', error);
          }
        }
      }

      let newEntries: ITimeEntryWithNew[] = [];

      // The task → phase → project default, but only when this form can hold it:
      // the service picker is hourly-only, so a default of any other billing
      // method would render blank and then fail save validation. Tickets fall
      // back to the client/tenant configured service resolved above. Shared by
      // all new-entry branches so a work item keeps its default however it was opened.
      const defaultServiceId = workItem.type === 'project_task' && workItem.service_id
        ? workItem.service_id
        : (workItem.type === 'ticket' ? ticketDefaultServiceId : '');
      const prefilledServiceId = defaultServiceId && services.some(service => service.id === defaultServiceId)
        ? defaultServiceId
        : '';

      if (existingEntries?.length) {
        newEntries = existingEntries.map(({ ...rest }): ITimeEntryWithNew => ({
          ...rest,
          start_time: formatISO(parseISO(rest.start_time)),
          end_time: formatISO(parseISO(rest.end_time)),
          created_at: formatISO(parseISO(rest.created_at)),
          updated_at: formatISO(parseISO(rest.updated_at)),
          tax_region: rest.tax_region || defaultTaxRegion || clientRegionCode || '',
          isNew: false,
          isDirty: false,
          client_id: clientId || undefined,
        }));
      } else if (defaults?.length || (defaultStartTime && defaultEndTime)) {
        const spans = defaults?.length
          ? defaults
          : [{ start: defaultStartTime as Date, end: defaultEndTime as Date }];
        const isBillable = workItem.is_billable === false ? false : true;

        newEntries = spans.map(({ start, end }): ITimeEntryWithNew => {
          const duration = calculateDuration(start, end);
          console.log('Creating new time entry with defaults:', {
            isBillable,
            duration,
            billableDuration: isBillable ? duration : 0,
            prefilledServiceId: prefilledServiceId || null
          });

          return {
            work_item_id: workItem.work_item_id,
            start_time: formatISO(start),
            end_time: formatISO(end),
            billable_duration: isBillable ? duration : 0,
            work_item_type: workItem.type,
            notes: workItem.description ?? '',
            entry_id: '',
            user_id: '',
            created_at: formatISO(new Date()),
            updated_at: formatISO(new Date()),
            approval_status: 'DRAFT',
            service_id: prefilledServiceId,
            tax_region: defaultTaxRegion || clientRegionCode || '',
            isNew: true,
            tempId: generateUUID(),
            client_id: clientId || undefined,
            _isServicePrefilled: !!prefilledServiceId,
            _originalServiceId: prefilledServiceId || null,
            _serviceOverridden: false,
            _serviceSource: prefilledServiceId ? workItem.service_source : undefined,
          };
        });
      } else {
        let startTime: Date, endTime: Date;
        let scheduleEntry: { scheduled_start: string; scheduled_end: string } | null = null;

        if (workItem.type === 'ad_hoc') {
          scheduleEntry = await fetchScheduleEntryForWorkItem(workItem.work_item_id);
          if (isActionMessageError(scheduleEntry) || isActionPermissionError(scheduleEntry)) {
            throw new Error(getErrorMessage(scheduleEntry));
          }
        }

        if (scheduleEntry && workItem.type === 'ad_hoc') {
          startTime = parseISO(scheduleEntry.scheduled_start);
          endTime = parseISO(scheduleEntry.scheduled_end);
        } else {
          startTime = new Date(date);
          startTime.setHours(8, 0, 0, 0);
          endTime = new Date(startTime);
          endTime.setHours(9, 0, 0, 0);
        }

        const duration = calculateDuration(startTime, endTime);
        const isBillable = workItem.is_billable === false ? false : true;

        console.log('Creating new ad-hoc time entry:', {
          isBillable,
          duration,
          billableDuration: isBillable ? duration : 0
        });

        newEntries = [{
          work_item_id: workItem.work_item_id,
          start_time: formatISO(startTime),
          end_time: formatISO(endTime),
          billable_duration: isBillable ? duration : 0,
          work_item_type: workItem.type,
          notes: workItem.description ?? '',
          entry_id: '',
          user_id: '',
          created_at: formatISO(new Date()),
          updated_at: formatISO(new Date()),
          approval_status: 'DRAFT',
          service_id: prefilledServiceId,
          tax_region: defaultTaxRegion || '',
          isNew: true,
          tempId: generateUUID(),
          client_id: clientId || undefined,
          _isServicePrefilled: !!prefilledServiceId,
          _originalServiceId: prefilledServiceId || null,
          _serviceOverridden: false,
          _serviceSource: prefilledServiceId ? workItem.service_source : undefined,
        }];
      }

      const sortedEntries = [...newEntries].sort((a, b) =>
        parseISO(a.start_time).getTime() - parseISO(b.start_time).getTime()
      );

      dispatch({ type: 'SET_ENTRIES', payload: sortedEntries });

      if (sortedEntries.length === 1 && !existingEntries?.length) {
        dispatch({ type: 'SET_EDITING_INDEX', payload: 0 });
      }

      const durations = sortedEntries.map(entry =>
        calculateDuration(parseISO(entry.start_time), parseISO(entry.end_time))
      );
      dispatch({ type: 'UPDATE_DURATIONS', payload: durations });
    } catch (error) {
      console.error('Error initializing entries:', error);
      dispatch({
        type: 'SET_ERROR',
        payload: t('timeEntryProvider.errors.initialize', { defaultValue: 'Failed to initialize time entries' })
      });
    } finally {
      dispatch({ type: 'SET_LOADING', payload: false });
    }
  }, [t, operational]);

  const updateEntry = useCallback((index: number, entry: ITimeEntryWithNew) => {
    dispatch({ type: 'UPDATE_ENTRY', payload: { index, entry } });
  }, []);

  const removeEntry = useCallback((index: number) => {
    dispatch({ type: 'REMOVE_ENTRY', payload: index });
  }, []);

  const setEditingIndex = useCallback((index: number | null) => {
    dispatch({ type: 'SET_EDITING_INDEX', payload: index });
  }, []);

  const updateTimeInputs = useCallback((inputs: { [key: string]: string }) => {
    dispatch({ type: 'UPDATE_TIME_INPUTS', payload: inputs });
  }, []);

  const contextValue = useMemo(() => ({
    ...state,
    initializeEntries,
    updateEntry,
    removeEntry,
    setEditingIndex,
    updateTimeInputs,
  }), [state, initializeEntries, updateEntry, removeEntry, setEditingIndex, updateTimeInputs]);

  return (
    <TimeEntryContext.Provider
      value={contextValue}
    >
      {children}
    </TimeEntryContext.Provider>
  );
}

export function useTimeEntry() {
  const context = useContext(TimeEntryContext);
  if (context === undefined) {
    throw new Error('useTimeEntry must be used within a TimeEntryProvider');
  }
  return context;
}

// Helper function
function calculateDuration(startTime: Date, endTime: Date): number {
  return Math.max(0, Math.round((endTime.getTime() - startTime.getTime()) / 60000));
}
