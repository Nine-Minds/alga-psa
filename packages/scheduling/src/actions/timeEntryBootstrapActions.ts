'use server';

import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import type {
  ITimeEntryWithWorkItem,
  ITimePeriodWithStatusView,
  ITimeSheetView,
} from '@alga-psa/types';
import {
  actionError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { isSeatTimePrincipal } from '../lib/seatTimeAccess';
import { workDateInTimeZone } from '../lib/timeEntryPeriodSelection';
import {
  getClientIdForWorkItem,
  getEligibleContractLinesForUI,
} from '../lib/contractLineDisambiguation';
import { getSchedulingClientById } from './clientInteractionLookupActions';
import { fetchTimePeriods } from './timeSheetOperations';
import { getTimeEntryUserTimeZone } from './timePeriodsActions';
import { getTimeEntryById } from './timeEntryCrudActions';
import { fetchTimeSheet } from './timeSheetActions';
import { isServiceOptionalForWorkItem } from './timeEntryWorkItemActions';
import { fetchServicesForTimeEntry } from './timeEntryServices';
import { resolveDefaultTicketTimeEntryService } from './timeEntryServiceDefaults';
import {
  timeSheetActionErrorFrom,
  type TimeSheetActionError,
} from './timeSheetActionErrors';

export interface TimeEntryBootstrapEligibleContractLine {
  client_contract_line_id: string;
  contract_line_name: string;
  contract_line_type: string;
  contract_name?: string;
  start_date: string;
  end_date: string | null;
  has_bucket_overlay: boolean;
  bucket_overlay?: {
    config_id: string;
    total_minutes?: number | null;
    overage_rate?: number | null;
    allow_rollover?: boolean | null;
  };
}

export interface TimeEntryBootstrapCommercialData {
  serviceOptional: boolean;
  clientId: string | null;
  clientRegionCode: string | null;
  services: Array<{
    id: string;
    name: string;
    type: string;
    tax_rate_id: string | null;
    tax_percentage: number | null;
  }>;
  defaultTicketServiceId: string;
  eligibleContractLines: {
    clientId: string;
    serviceId: string;
    workDate: string;
    lines: TimeEntryBootstrapEligibleContractLine[];
  } | null;
}

export interface BootstrapWorkItemTimeEntryInput {
  workItemId: string;
  workItemType: string;
  workItemServiceId?: string | null;
  existingEntryId?: string;
  /** Optional ISO timestamp or YYYY-MM-DD used to pre-resolve default service & eligible contract lines. */
  effectiveDate?: string;
}

export type BootstrapWorkItemTimeEntryResult =
  | {
      kind: 'new';
      userId: string;
      operationalMode: boolean;
      periods: ITimePeriodWithStatusView[];
      userTimeZone: string;
      commercial: TimeEntryBootstrapCommercialData | null;
    }
  | {
      kind: 'existing';
      userId: string;
      operationalMode: boolean;
      existingEntry: ITimeEntryWithWorkItem | null;
      savedSheet: ITimeSheetView | null;
      commercial: TimeEntryBootstrapCommercialData | null;
    }
  | TimeSheetActionError;

function isReturnedActionError(value: unknown): value is TimeSheetActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function resolveSubjectWorkDate(
  effectiveDate: string | undefined,
  workTimeZone: string | null | undefined,
): string {
  const raw = effectiveDate?.trim();
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw;
  }
  const instant = raw || new Date().toISOString();
  try {
    return workDateInTimeZone(instant, workTimeZone);
  } catch {
    return workDateInTimeZone(new Date(), workTimeZone);
  }
}

async function loadCommercialBootstrap(params: {
  workItemId: string;
  workItemType: string;
  workItemServiceId?: string | null;
  existingServiceId?: string | null;
  isExistingEntry: boolean;
  effectiveDate?: string;
  workTimeZone: Promise<string | null | undefined>;
}): Promise<TimeEntryBootstrapCommercialData | TimeSheetActionError> {
  const needsClientId =
    params.workItemType === 'ticket' || params.workItemType === 'project_task';

  const [serviceOptional, servicesResult, clientId] = await Promise.all([
    params.workItemId
      ? isServiceOptionalForWorkItem(params.workItemType, params.workItemId).catch(() => false)
      : Promise.resolve(false),
    fetchServicesForTimeEntry(params.workItemType),
    needsClientId && params.workItemId
      ? getClientIdForWorkItem(params.workItemId, params.workItemType).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (isReturnedActionError(servicesResult)) {
    return servicesResult;
  }

  const services = servicesResult;
  const serviceIds = new Set(services.map((service) => service.id));
  const resolvedTimeZone = await params.workTimeZone;
  const workDate = resolveSubjectWorkDate(params.effectiveDate, resolvedTimeZone);

  const shouldResolveTicketDefault =
    params.workItemType === 'ticket' &&
    !params.isExistingEntry &&
    Boolean(clientId) &&
    !(params.workItemServiceId && serviceIds.has(params.workItemServiceId));

  const [client, defaultServiceResolved] = await Promise.all([
    clientId ? getSchedulingClientById(clientId).catch(() => null) : Promise.resolve(null),
    shouldResolveTicketDefault && clientId
      ? resolveDefaultTicketTimeEntryService({
          clientId,
          effectiveDate: workDate,
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  let defaultTicketServiceId = '';
  if (params.workItemType === 'ticket' && !params.isExistingEntry && clientId) {
    if (params.workItemServiceId && serviceIds.has(params.workItemServiceId)) {
      defaultTicketServiceId = params.workItemServiceId;
    } else if (
      defaultServiceResolved &&
      'serviceId' in defaultServiceResolved &&
      defaultServiceResolved.serviceId &&
      serviceIds.has(defaultServiceResolved.serviceId)
    ) {
      defaultTicketServiceId = defaultServiceResolved.serviceId;
    }
  }

  const effectiveServiceId = params.isExistingEntry
    ? (params.existingServiceId ?? '')
    : params.workItemType === 'project_task' && params.workItemServiceId && serviceIds.has(params.workItemServiceId)
      ? params.workItemServiceId
      : params.workItemType === 'ticket'
        ? defaultTicketServiceId
        : '';

  let eligibleContractLines: TimeEntryBootstrapCommercialData['eligibleContractLines'] = null;
  if (clientId && effectiveServiceId) {
    try {
      const lines = await getEligibleContractLinesForUI(clientId, effectiveServiceId, workDate);
      eligibleContractLines = {
        clientId,
        serviceId: effectiveServiceId,
        workDate,
        lines,
      };
    } catch (error) {
      console.warn('[bootstrapWorkItemTimeEntry] Failed to preload eligible contract lines:', error);
    }
  }

  return {
    serviceOptional: serviceOptional === true,
    clientId,
    clientRegionCode: client?.region_code ?? null,
    services,
    defaultTicketServiceId,
    eligibleContractLines,
  };
}

/**
 * Single-round-trip bootstrap for launching the work-item time entry drawer.
 * Consolidates user identity, period catalog / saved sheet, timezone, service
 * catalog, default ticket service, and initial eligible contract lines so
 * opening "Add time" executes 1 Next.js Server Action instead of 10-11 serial
 * client->server POSTs.
 *
 * Preserves seat-technician operational mode: when the caller is an operational
 * principal, zero commercial lookups are executed.
 */
export const bootstrapWorkItemTimeEntry = withAuth(async (
  user,
  { tenant },
  input: BootstrapWorkItemTimeEntryInput,
): Promise<BootstrapWorkItemTimeEntryResult> => {
  try {
    if (!user?.user_id) {
      return actionError('Unable to load current user for time entry.');
    }

    const { knex: db } = await createTenantKnex();
    const operationalMode = await isSeatTimePrincipal(db, tenant, user.user_id);

    if (input.existingEntryId) {
      const existingEntry = await getTimeEntryById(input.existingEntryId);
      if (isReturnedActionError(existingEntry)) {
        return existingEntry;
      }
      if (!existingEntry) {
        return {
          kind: 'existing',
          userId: user.user_id,
          operationalMode,
          existingEntry: null,
          savedSheet: null,
          commercial: null,
        };
      }
      if (!existingEntry.time_sheet_id) {
        return {
          kind: 'existing',
          userId: user.user_id,
          operationalMode,
          existingEntry,
          savedSheet: null,
          commercial: null,
        };
      }

      const [savedSheet, commercial] = await Promise.all([
        fetchTimeSheet(existingEntry.time_sheet_id),
        operationalMode
          ? Promise.resolve(null)
          : loadCommercialBootstrap({
              workItemId: input.workItemId,
              workItemType: input.workItemType,
              workItemServiceId: input.workItemServiceId,
              existingServiceId: existingEntry.service_id ?? null,
              isExistingEntry: true,
              effectiveDate:
                typeof existingEntry.start_time === 'string'
                  ? existingEntry.start_time
                  : undefined,
              workTimeZone: Promise.resolve(existingEntry.work_timezone ?? null),
            }),
      ]);

      if (isReturnedActionError(savedSheet)) {
        return savedSheet;
      }
      if (commercial && isReturnedActionError(commercial)) {
        return commercial;
      }

      return {
        kind: 'existing',
        userId: user.user_id,
        operationalMode,
        existingEntry,
        savedSheet,
        commercial,
      };
    }

    const userTimeZonePromise = getTimeEntryUserTimeZone();
    const resolvedTimeZonePromise = userTimeZonePromise
      .then((tz) => (typeof tz === 'string' ? tz : null))
      .catch(() => null);

    const [periods, userTimeZone, commercial] = await Promise.all([
      fetchTimePeriods(user.user_id),
      userTimeZonePromise,
      operationalMode
        ? Promise.resolve(null)
        : loadCommercialBootstrap({
            workItemId: input.workItemId,
            workItemType: input.workItemType,
            workItemServiceId: input.workItemServiceId,
            isExistingEntry: false,
            effectiveDate: input.effectiveDate,
            workTimeZone: resolvedTimeZonePromise,
          }),
    ]);

    if (isReturnedActionError(periods)) {
      return periods;
    }
    if (isReturnedActionError(userTimeZone)) {
      return userTimeZone;
    }
    if (commercial && isReturnedActionError(commercial)) {
      return commercial;
    }

    return {
      kind: 'new',
      userId: user.user_id,
      operationalMode,
      periods,
      userTimeZone: typeof userTimeZone === 'string' ? userTimeZone : 'UTC',
      commercial,
    };
  } catch (error) {
    const expected = timeSheetActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
