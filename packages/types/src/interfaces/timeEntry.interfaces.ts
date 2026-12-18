import { IUser } from './auth.interfaces';
import { WorkItemType, IWorkItem } from './workItem.interfaces';
import { TenantEntity } from '.';
import type { DateValue, ISO8601String } from '../lib/temporal';
import type { ContractLineSelectionReason, ContractLineSource } from './billing.interfaces';

export type TimeSheetStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'CHANGES_REQUESTED';
export type TimeEntryChangeRequestState = 'unresolved' | 'handled';

export interface ITimePeriodSettings extends TenantEntity {
  time_period_settings_id: string;
  frequency: number;
  frequency_unit: 'day' | 'week' | 'month' | 'year';
  is_active: boolean;
  effective_from: ISO8601String;
  effective_to?: ISO8601String;
  created_at: ISO8601String;
  updated_at: ISO8601String;
  tenant: string;
  // Fields applicable based on frequency_unit
  // For 'month' and 'week':
  start_day?: number; // For 'week': 1-7 (Mon-Sun), for 'month': 1-31
  end_day?: number;
  // For 'year':
  start_month?: number; // 1-12
  start_day_of_month?: number; // 1-31
  end_month?: number; // 1-12
  end_day_of_month?: number; // 1-31
  // 'day' frequency does not need start_day and end_day
}

export interface ITimeEntry extends TenantEntity  {
  entry_id?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  work_item_id: string;
  work_item_type: WorkItemType;
  start_time: ISO8601String;
  end_time: ISO8601String;
  /**
   * Calendar date the entry is attributed to (computed server-side from start_time in work_timezone).
   * Stored as YYYY-MM-DD.
   */
  work_date?: ISO8601String;
  /**
   * IANA timezone used to compute work_date (e.g. America/Los_Angeles).
   */
  work_timezone?: string;
  created_at: ISO8601String;
  updated_at: ISO8601String;
  billable_duration: number;
  notes: string;
  user_id: string;
  time_sheet_id?: string;
  approval_status: TimeSheetStatus;
  service_id?: string;
  service_name?: string | null;
  tax_region?: string;
  contract_line_id?: string | null;
  /**
   * How the contract line was chosen. Recorded so an entry can explain itself
   * — including when no line could be chosen at all.
   */
  contract_line_source?: ContractLineSource | null;
  /**
   * Why no contract line could be chosen, when none was. `no_match` means no
   * contract covers the service; anything else means one does.
   */
  contract_line_unresolved_reason?: ContractLineSelectionReason | null;
  tax_rate_id?: string | null; // ID of the applied tax rate
  tax_percentage?: number | null; // Percentage of the applied tax rate
  change_requests?: ITimeEntryChangeRequest[];
  latest_change_request?: ITimeEntryChangeRequest;
  change_request_state?: TimeEntryChangeRequestState | null;
}

export interface ITimeEntryChangeRequest extends TenantEntity {
  change_request_id: string;
  time_entry_id: string;
  time_sheet_id: string;
  comment: string;
  created_at: ISO8601String;
  created_by: string;
  created_by_name?: string;
  handled_at?: ISO8601String;
  handled_by?: string;
}

export interface ITimeSheetComment extends TenantEntity  {
  comment_id: string;
  time_sheet_id: string;
  user_id: string;
  comment: string;
  created_at: ISO8601String;
  is_approver: boolean;
  user_name?: string; // We'll include this for display purposes
}

export interface ITimePeriod extends TenantEntity  {
  period_id: string;
  start_date: DateValue;
  end_date: DateValue;
  is_closed?: boolean;
}

export interface ITimePeriodWithStatus extends ITimePeriod {
  timeSheetStatus: TimeSheetStatus;
}

export interface ITimeEntryWithWorkItem extends ITimeEntry {
  workItem: IWorkItem;
}

export interface ITimeSheet extends TenantEntity  {
  id: string;
  period_id: string;
  user_id: string;
  approval_status: TimeSheetStatus;
  submitted_at?: ISO8601String;
  approved_at?: ISO8601String;
  approved_by?: string;
  time_period?: ITimePeriod;
}

export interface ITimeSheetApproval extends ITimeSheet {
  employee_name: string;
  employee_email: string;
  comments: ITimeSheetComment[];
}

export interface ITimeSheetWithUserInfo extends ITimeSheet {
  first_name: string;
  last_name: string;
}

export interface ITimeEntryWithWorkItemString extends Omit<ITimeEntryWithWorkItem, 'start_time' | 'end_time'> {
  start_time: string;
  end_time: string;
}

export interface ITimePeriodView extends Omit<ITimePeriod, 'start_date' | 'end_date'> {
  start_date: string;
  end_date: string;
  timeSheetId?: string; // Added to support time entry creation from intervals
}

export interface ITimePeriodWithStatusView extends Omit<ITimePeriodWithStatus, 'start_date' | 'end_date'> {
  start_date: string;
  end_date: string;
  hoursEntered: number;
  daysLogged: number;
  lastEntryDate?: string;
  /** Id of the backing time_sheets row, or null when none exists yet (created lazily on view). */
  timeSheetId?: string | null;
  /** Total number of time_entries on the backing timesheet. Used to gate safe removal. */
  entryCount?: number;
  /** Number of timesheets on this period across all users. Lets a row tell "only my draft" (1) from "shared" (>1) or "unused" (0). */
  periodTimesheetCount?: number;
}

export interface ITimeSheetView extends Omit<ITimeSheet, 'time_period'> {
  time_period?: ITimePeriodView;
}

export interface ITimeSheetApprovalView extends Omit<ITimeSheetApproval, 'time_period'> {
  time_period?: ITimePeriodView;
}

export interface TicketTimeEntrySummaryEntry {
  can_correct?: boolean;
  entry_id: string;
  user_id: string;
  user_name: string | null;
  start_time: string;
  end_time: string;
  work_date: string | null;
  billable_duration: number;
  notes: string | null;
  approval_status: TimeSheetStatus;
  service_id: string | null;
  service_name: string | null;
  is_own: boolean;
  /** Display name of the principal this entry was created through (EE); absent otherwise. */
  via_principal_name?: string | null;
  /** The ticket comment this entry was logged with, when it came from the comment composer. */
  source_comment_id?: string | null;
}

/** Time the comment composer logs together with the comment, in one submit. */
export interface TicketCommentTimeEntryInput {
  durationMinutes: number;
  /** When the work started (ISO instant). Omitted means the entry ends now. */
  startTime?: string | null;
  serviceId?: string | null;
  /** Omitted means billable, as in the time entry form. */
  isBillable?: boolean;
  /** Log (and close) this open stopwatch session of the author instead of a plain entry. */
  stopwatchSessionId?: string | null;
  /**
   * The work description typed on the ticket's time panel. It becomes the entry's notes when the
   * comment is not client-visible, because that comment's text is never copied.
   */
  workDescription?: string | null;
}

export interface TicketTimeEntriesSummary {
  entries: TicketTimeEntrySummaryEntry[];
  ownTotalMinutes: number;
  ownEntryCount: number;
  othersTotalMinutes: number;
  othersEntryCount: number;
  othersVisibleMinutes: number;
  othersVisibleCount: number;
  othersHiddenMinutes: number;
  othersHiddenCount: number;
  totalMinutes: number;
}
