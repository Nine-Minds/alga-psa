import type { IExtendedWorkItem, TimeSheetStatus, WorkItemType } from '@alga-psa/types';

/**
 * Placeholder for a time sheet entry the reader can't read. It keeps the row's hours so the sheet and
 * its totals match what gets submitted and approved, and carries nothing that identifies the work: no
 * work item, notes, service, contract, project, contact or change-request text. The entry id is
 * synthetic too, so a placeholder can't be used to look the entry up.
 *
 * Display only: screens must not offer to open, edit, add to or delete one.
 *
 * Client safe: no server imports.
 */
export const RESTRICTED_WORK_ITEM_ID = '__restricted_work__';
export const RESTRICTED_WORK_ITEM_TYPE = 'restricted' as string as WorkItemType;
const RESTRICTED_ENTRY_ID_PREFIX = 'restricted:';

export const isRestrictedWorkItemType = (type: string | null | undefined): boolean =>
  type === RESTRICTED_WORK_ITEM_TYPE;

export interface RestrictedTimeEntrySource {
  tenant: string;
  user_id: string;
  time_sheet_id: string;
  start_time: string;
  end_time: string;
  work_date?: string;
  work_timezone?: string;
  billable_duration: number;
  approval_status: TimeSheetStatus;
  created_at: string;
  updated_at: string;
}

export function buildRestrictedTimeEntry(source: RestrictedTimeEntrySource, index: number) {
  // Listed field by field: a column added to the source row must not reach the reader by default.
  return {
    entry_id: `${RESTRICTED_ENTRY_ID_PREFIX}${index}`,
    work_item_id: RESTRICTED_WORK_ITEM_ID,
    work_item_type: RESTRICTED_WORK_ITEM_TYPE,
    notes: '',
    tenant: source.tenant,
    user_id: source.user_id,
    time_sheet_id: source.time_sheet_id,
    start_time: source.start_time,
    end_time: source.end_time,
    work_date: source.work_date,
    work_timezone: source.work_timezone,
    billable_duration: source.billable_duration,
    approval_status: source.approval_status,
    created_at: source.created_at,
    updated_at: source.updated_at,
  };
}

export function buildRestrictedWorkItem(): IExtendedWorkItem {
  return {
    work_item_id: RESTRICTED_WORK_ITEM_ID,
    type: RESTRICTED_WORK_ITEM_TYPE,
    // Screens show a translated label; this is the fallback for any other reader.
    name: 'Restricted work',
    description: '',
    is_billable: false,
  } as IExtendedWorkItem;
}
