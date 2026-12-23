import {
  IExtendedWorkItem,
  ITimeEntry,
  ITimeEntryWithWorkItemString,
  ITimePeriodView,
  ProjectServiceSource,
  TaxRegion,
} from '@alga-psa/types';
import type { CatalogPeriod } from '../../../../lib/timeEntryPeriodSelection';
import type { TimeEntryBootstrapCommercialData } from '../../../../actions/timeEntryActions';

export interface Service {
  id: string;
  name: string;
  type: string;
  tax_rate_id: string | null;
  tax_percentage: number | null;
  /**
   * Client scope (set by the provider for tickets): the service is covered by
   * neither a drawable hour block nor a billable hourly contract line, so the
   * picker lists it under the lower "Out of Scope" heading.
   */
  outOfScope?: boolean;
}

export interface ITimeEntryWithNew extends Omit<ITimeEntry, 'tenant'> {
  isNew?: boolean;
  isDirty?: boolean;
  tempId?: string;
  client_id?: string; // Added for contract line selection
  tax_rate_id?: string | null; // ID of the applied tax rate
  tax_percentage?: number | null; // Percentage of the applied tax rate
  // Service prefill tracking (only for new entries)
  _isServicePrefilled?: boolean; // True if service was auto-filled from work item
  _originalServiceId?: string | null; // Original prefilled service ID
  _serviceOverridden?: boolean; // True if user changed the prefilled service
  _serviceSource?: ProjectServiceSource; // Which level the prefill came from (task/phase/project)
}

export interface TimeInputs {
  [key: string]: string;
}

export interface TimeEntryFormProps {
  id: string;
  entry: ITimeEntryWithNew;
  index: number;
  isEditable: boolean;
  services: Service[];
  taxRegions: TaxRegion[];
  timeInputs: TimeInputs;
  totalDuration: number;
  onSave?: (index: number) => Promise<void>;
  onDelete: (index: number) => Promise<void>;
  onUpdateEntry: (index: number, entry: ITimeEntryWithNew) => void;
  onUpdateTimeInputs: (inputs: TimeInputs) => void;
  lastNoteInputRef?: React.RefObject<HTMLTextAreaElement | null>;
  timePeriod?: ITimePeriodView;
  /**
   * The subject user's periods with sheet statuses. When set (instead of
   * `timePeriod`), the date field spans every editable period, disables days on
   * locked or uncovered sheets, and names the sheet the chosen day lands on.
   */
  periodCatalog?: readonly CatalogPeriod[];
  date?: Date;
  /**
   * IANA timezone the entry's work_date is derived in (the subject user's).
   * When set, the date field, period bounds, and time pickers operate on that
   * calendar day so the edited entry matches the saved subject work_date; when
   * omitted they keep the historical browser-local behavior.
   */
  workTimeZone?: string;
  isNewEntry?: boolean;
  isSaving?: boolean;
  disableSave?: boolean;
  /**
   * The registered time source's answer for this work item: time may be saved without a service (it is then
   * recorded as operational, non-billable time). Absent/false is the native rule: a service is required.
   */
  serviceOptional?: boolean;
  /** Field errors computed by a parent that validates outside the form (see TimeEntryDialog's Save). */
  errors?: { startTime?: string; endTime?: string; duration?: string; date?: string; service?: string };
  /** Show `errors` (and the form's own) without waiting for the form's own Save. */
  showErrors?: boolean;
  /** Preloaded eligible contract lines from launch bootstrap (skips initial mount fetch when matching). */
  initialEligibleContractLines?: TimeEntryBootstrapCommercialData['eligibleContractLines'];
}

export interface TimeEntryReadOnlyProps {
  id: string;
  entry: ITimeEntryWithNew;
  index: number;
  isEditable: boolean;
  services: Service[];
  onEdit: (index: number) => void;
  onDelete: (index: number) => Promise<void>;
}

export interface TimeSheetDateNavigatorState {
  dateRangeDisplay: string;
  canGoBack: boolean;
  canGoForward: boolean;
  hasMultiplePages: boolean;
  currentPage: number;
  totalPages: number;
  isAnimating: boolean;
  goToPreviousPage: () => void;
  goToNextPage: () => void;
}

export interface TimeEntrySelectionRequest {
  workItem: IExtendedWorkItem;
  date: string;
  entries: ITimeEntryWithWorkItemString[];
  defaultStartTime?: string;
  defaultEndTime?: string;
  /** Explanation shown above the form, e.g. that the times are estimated from activity. */
  notice?: string;
}

export interface TimeSheetListFocusFilter {
  workItemId: string;
  workItemLabel: string;
  date: string;
  dateLabel: string;
  entryIds: string[];
  entryCount: number;
}

export interface TimeSheetQuickAddState {
  workItem: IExtendedWorkItem;
  date: string;
  value: string;
}

export type TimeSheetInteractionState =
  | { type: 'idle' }
  | { type: 'quick-add'; quickAdd: TimeSheetQuickAddState }
  | { type: 'dialog'; selection: TimeEntrySelectionRequest }
  | { type: 'list-focus'; filter: TimeSheetListFocusFilter };
