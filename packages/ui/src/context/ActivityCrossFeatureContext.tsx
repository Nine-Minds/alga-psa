'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { ITimeEntry } from '@alga-psa/types';

/** A time entry as a client may submit it: lifecycle state (`approval_status`) is server-owned and never sent. */
export type SaveableTimeEntry = Omit<ITimeEntry, 'tenant' | 'approval_status'>;

export interface ActivityTicketDetailsRenderProps {
  isInDrawer: boolean;
  consolidatedData: any;
  currentUser: any;
  onClose: () => void;
  /** Optional: fired after a ticket edit (field, comment, description) saved successfully. */
  onSaved?: () => void;
}

export interface ActivityTaskEditRenderProps {
  inDrawer: boolean;
  users: any[];
  phase: any;
  task: any;
  onClose: () => void;
  onTaskUpdated: () => Promise<void>;
}

export interface ActivityEntryPopupRenderProps {
  canAssignMultipleAgents: boolean;
  users: any[];
  currentUserId: string;
  event: any;
  onClose: () => void;
  onSave: () => Promise<void>;
  isInDrawer: boolean;
  canModifySchedule: boolean;
  focusedTechnicianId: string;
  canAssignOthers: boolean;
  /** Force a schedule detail popup to expose no mutation actions. */
  viewOnly?: boolean;
}

export interface ActivityTimeEntryDialogRenderProps {
  id: string;
  isOpen: boolean;
  onClose: () => void;
  onSave: (updatedTimeEntry: SaveableTimeEntry) => Promise<void>;
  workItem: any;
  date: Date;
  existingEntries: any[];
  timePeriod: any;
  isEditable: boolean;
  inDrawer: boolean;
  timeSheetId?: string;
}

export interface ActivityConvertAdHocRenderProps {
  /** Source ad-hoc item fields, used to prefill the new entity. */
  title: string;
  description?: string;
  assignedTo?: string | null;
  /** Called after the ticket/task is successfully created. */
  onConverted: () => void | Promise<void>;
  onClose: () => void;
}

export interface ActivityWorkflowTaskFormRenderProps {
  taskId: string;
  schema: Record<string, any>;
  uiSchema: Record<string, any>;
  initialFormData: Record<string, any>;
  onComplete: () => void;
  contextData?: Record<string, any>;
  executionId?: string;
  isInDrawer: boolean;
}

export interface ActivityGroupControlRenderProps {
  /** DOM id prefix (automation ids). */
  id: string;
  activityId: string;
  /** ActivityType.TICKET | ActivityType.PROJECT_TASK */
  activityType: 'ticket' | 'projectTask';
  /** Changes whenever the record's saved assignment changes; re-runs the eligibility check. */
  assignmentKey: string;
  /**
   * The server's answer to "is this record on my list?" for the saved state the screen loaded with
   * (e.g. the ticket page bootstrap). When given, the control renders it on first paint instead of
   * popping in after a client check, which would shift the form below it under the pointer.
   * null/undefined: unknown, so the control checks on mount.
   */
  initialOnMyList?: boolean | null;
}

export interface ActivityCrossFeatureCallbacks {
  // Render callbacks
  renderTicketDetails: (props: ActivityTicketDetailsRenderProps) => ReactNode;
  renderTaskEdit: (props: ActivityTaskEditRenderProps) => ReactNode;
  renderEntryPopup: (props: ActivityEntryPopupRenderProps) => ReactNode;
  renderTimeEntryDialog: (props: ActivityTimeEntryDialogRenderProps) => ReactNode;
  // Convert an ad-hoc item into a real ticket / project task (optional — host-provided).
  renderConvertAdHocToTicket?: (props: ActivityConvertAdHocRenderProps) => ReactNode;
  renderConvertAdHocToProjectTask?: (props: ActivityConvertAdHocRenderProps) => ReactNode;

  // Data-fetching callbacks
  getConsolidatedTicketData: (ticketId: string) => Promise<any>;
  getTaskWithDetails: (taskId: string) => Promise<any>;
  getScheduleEntries: (start: Date, end: Date) => Promise<any>;
  getScheduleEntryById: (entryId: string, occurrenceStart?: string) => Promise<any>;
  getTimeEntryById: (entryId: string) => Promise<any>;
  saveTimeEntry: (data: SaveableTimeEntry & { stopwatch_session_id?: string | null }) => Promise<any>;
  getBlockContent: (documentId: string) => Promise<any>;
  updateBlockContent: (documentId: string, data: any) => Promise<any>;
  getProjects: () => Promise<any>;
  getProjectsWithPhases: () => Promise<any>;
  getAllContacts: (status?: 'active' | 'inactive' | 'all', sortBy?: string, sortDirection?: 'asc' | 'desc') => Promise<any>;

  // Workflow tasks are an EE-only activity source. These members are absent in CE and
  // supplied by the MSP composition layer in EE (via a build-aliased workflow import).
  // Base user-activities components must treat them as optional and degrade to an
  // Enterprise placeholder / no-op when missing.
  getTaskDetails?: (taskId: string) => Promise<any>;
  claimTask?: (taskId: string) => Promise<any>;
  unclaimTask?: (taskId: string) => Promise<any>;
  completeTask?: (taskId: string, formData?: Record<string, any>) => Promise<any>;
  dismissTask?: (taskId: string) => Promise<any>;
  hideTask?: (taskId: string) => Promise<any>;
  unhideTask?: (taskId: string) => Promise<any>;
  renderWorkflowTaskForm?: (props: ActivityWorkflowTaskFormRenderProps) => ReactNode;

  // "My group" control for ticket / project-task detail screens. Optional: absent where no
  // MSP composition provider is mounted (e.g. AlgaDesk) or the host doesn't supply it.
  renderActivityGroupControl?: (props: ActivityGroupControlRenderProps) => ReactNode;
}

const ActivityCrossFeatureContext = createContext<ActivityCrossFeatureCallbacks | null>(null);

export function useActivityCrossFeature(): ActivityCrossFeatureCallbacks {
  const ctx = useContext(ActivityCrossFeatureContext);
  if (!ctx) {
    throw new Error(
      'useActivityCrossFeature must be used within an ActivityCrossFeatureProvider. ' +
      'Wrap your page in a provider from the composition layer.'
    );
  }
  return ctx;
}

/**
 * Like `useActivityCrossFeature`, but returns `null` instead of throwing when no provider is
 * mounted. Use it from feature screens (ticket / project detail) that render outside the
 * MSP composition layer too, e.g. AlgaDesk.
 */
export function useOptionalActivityCrossFeature(): ActivityCrossFeatureCallbacks | null {
  return useContext(ActivityCrossFeatureContext);
}

export function ActivityCrossFeatureProvider({
  value,
  children,
}: {
  value: ActivityCrossFeatureCallbacks;
  children: ReactNode;
}) {
  return (
    <ActivityCrossFeatureContext.Provider value={value}>
      {children}
    </ActivityCrossFeatureContext.Provider>
  );
}
