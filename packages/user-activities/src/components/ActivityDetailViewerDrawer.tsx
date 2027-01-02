'use client'


import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ISO8601String } from '@alga-psa/types';
import { ActivityType } from "@alga-psa/types";
import { processTemplateVariables } from "@alga-psa/core";
import { useDrawer } from "@alga-psa/ui";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useActivitiesCache } from "../hooks/useActivitiesCache";
import { useActivitiesInvalidationSignal } from "../hooks/ActivitiesCacheProvider";
import { useTenant } from "@alga-psa/ui/components/providers/TenantProvider";
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import Spinner from '@alga-psa/ui/components/Spinner';
import { getCurrentUser, getAllUsersBasic } from "@alga-psa/user-composition/actions/userQueryActions";
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { formatISO } from 'date-fns';
import { IWorkItem } from "@alga-psa/types";
import { TimeSheetStatus, ITimePeriodWithStatusView } from "@alga-psa/types";
import { NotificationDetailView } from "@alga-psa/notifications/components/NotificationDetailView";
import { NotificationActivity } from "@alga-psa/types";
import { getNotificationByIdAction } from "@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions";
import { RichTextViewer, TextEditor } from "@alga-psa/ui/editor";
import { PartialBlock } from '@blocknote/core';
import { useActivityCrossFeature } from "@alga-psa/ui/context";
import { AdHocDetailPanel } from "./AdHocDetailPanel";
import { OpportunityActivityPanel } from "./OpportunityActivityPanel";
import {
  WorkflowTaskDetailPanel,
  dispatchAccountingExceptionsChanged,
} from "./AccountingExceptionDetailsPanel";
import { DrawerBack, DrawerFooter, DrawerHeader } from '@alga-psa/ui/components/Drawer';
import { Pencil } from 'lucide-react';

interface ActivityDetailViewerDrawerProps {
  activityType: ActivityType;
  activityId: string;
  /** Stored UUID for virtual recurring occurrences; activityId remains the occurrence identity. */
  scheduleEntryId?: string;
  occurrenceStart?: string;
  /** Schedule entries carry a work_item_type; 'ad_hoc' items use a dedicated panel. */
  workItemType?: string;
  /**
   * For 'opportunity_step' activities the activityId is the step_id, so the
   * deal it belongs to travels separately (from the activity's relatedEntities).
   */
  relatedOpportunityId?: string;
  onClose: () => void;
  onActionComplete?: () => void;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

// Helper component for document viewing/editing
function DocumentViewerEditor({
  documentId,
  initialContent,
  documentName,
  currentUser,
  onClose,
  showBackButton,
  onBack,
  invalidateCache,
  onActionComplete
}: {
  documentId: string;
  initialContent: PartialBlock[];
  documentName?: string;
  currentUser: any;
  onClose: () => void;
  showBackButton?: boolean;
  onBack?: () => void;
  invalidateCache: any;
  onActionComplete?: () => void;
}) {
  const { t } = useTranslation('msp/user-activities');
  const { updateBlockContent } = useActivityCrossFeature();
  const [isEditMode, setIsEditMode] = useState(false);
  const [currentContent, setCurrentContent] = useState<PartialBlock[]>(initialContent);
  const [isSaving, setIsSaving] = useState(false);
  const [hasContentChanged, setHasContentChanged] = useState(false);
  const editorRef = useRef<any>(null);

  const handleContentChange = (blocks: PartialBlock[]) => {
    setCurrentContent(blocks);
    setHasContentChanged(true);
  };

  const handleSave = async () => {
    try {
      setIsSaving(true);
      const updateResult = await updateBlockContent(documentId, {
        block_data: JSON.stringify(currentContent),
        user_id: currentUser.user_id
      });
      if (isReturnedActionError(updateResult)) {
        handleError(updateResult, getErrorMessage(updateResult));
        return;
      }
      setHasContentChanged(false);
      setIsEditMode(false);
      toast.success(t('drawer.saveDocumentSuccess', { defaultValue: 'Document saved successfully' }));
      invalidateCache(ActivityType.DOCUMENT);
      onActionComplete?.();
    } catch (error) {
      handleError(error, t('drawer.saveDocumentError', { defaultValue: 'Failed to save document' }));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="min-h-full bg-white">
      <DrawerHeader
        back={showBackButton && onBack && (
          <BackNav id="back-to-notification" onBack={onBack} backTo="notification" />
        )}
        title={documentName || (isEditMode
          ? t('drawer.documentTitleEdit', { defaultValue: 'Edit document' })
          : t('drawer.documentTitleViewer', { defaultValue: 'Document viewer' }))}
        actions={!isEditMode ? (
          <Button id={`edit-document-${documentId}`} variant="outline" onClick={() => setIsEditMode(true)}>
            <Pencil className="mr-toolbar h-4 w-4" />
            {t('drawer.actions.edit', { defaultValue: 'Edit' })}
          </Button>
        ) : null}
      />
      {isEditMode ? (
        <TextEditor
          id={`document-editor-${documentId}`}
          initialContent={currentContent}
          onContentChange={handleContentChange}
          editorRef={editorRef}
        />
      ) : (
        <RichTextViewer
          id={`document-viewer-${documentId}`}
          content={currentContent}
        />
      )}
      {isEditMode && (
        <DrawerFooter>
          <FormActions
            id="activity-document"
            mode="edit"
            isSaving={isSaving}
            saveDisabled={!hasContentChanged}
            onCancel={() => {
              setIsEditMode(false);
              setCurrentContent(initialContent);
              setHasContentChanged(false);
            }}
            onSave={handleSave}
          />
        </DrawerFooter>
      )}
    </div>
  );
}

export function ActivityDetailViewerDrawer({
  activityType,
  activityId,
  scheduleEntryId,
  occurrenceStart,
  workItemType,
  relatedOpportunityId,
  onClose,
  onActionComplete
}: ActivityDetailViewerDrawerProps) {
  const { t } = useTranslation('msp/user-activities');
  const [content, setContent] = useState<React.JSX.Element | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const tenant = useTenant();
  const drawer = useDrawer();
  const { invalidateCache } = useActivitiesCache();
  const { notifyInvalidated } = useActivitiesInvalidationSignal();
  const ctx = useActivityCrossFeature();
  // Ticket edits don't close the drawer, so refresh the list without going through
  // onActionComplete (which closes it).
  const handleTicketSaved = useCallback(() => {
    invalidateCache(ActivityType.TICKET);
    notifyInvalidated();
  }, [invalidateCache, notifyInvalidated]);

  // Memoize the loadContent function to prevent unnecessary re-renders
  const loadContent = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);

      // Get current user for actions that require user context
      const currentUser = await getCurrentUser();
      if (!currentUser) {
        throw new Error(t('drawer.userNotAuthenticated', { defaultValue: 'User not authenticated' }));
      }

      switch(activityType) {
        case ActivityType.TICKET: {
          // Use the consolidated function to get all ticket data in a single call
          const ticketData = await ctx.getConsolidatedTicketData(activityId);

          setContent(
            <div className="h-full">
              {ctx.renderTicketDetails({
                isInDrawer: true,
                consolidatedData: ticketData,
                currentUser,
                onClose,
                onSaved: handleTicketSaved,
              })}
            </div>
          );
          break;
        }

        case ActivityType.PROJECT_TASK: {
          const taskData = await ctx.getTaskWithDetails(activityId);
          if (isReturnedActionError(taskData)) {
            setError(getErrorMessage(taskData));
            break;
          }
          // Get users for the TaskEdit component
          const users = await getAllUsersBasic();

          setContent(
            <div className="h-full">
              {ctx.renderTaskEdit({
                inDrawer: true,
                users: users || [],
                phase: {
                  phase_id: taskData.phase_id,
                  project_id: taskData.project_id || '',
                  phase_name: taskData.phase_name || '',
                  description: null,
                  start_date: null,
                  end_date: null,
                  status: taskData.status_id || '',
                  order_number: 0,
                  created_at: new Date(),
                  updated_at: new Date(),
                  wbs_code: taskData.wbs_code,
                  tenant: tenant || ''
                },
                task: {
                  ...taskData,
                  tenant: tenant || ''
                },
                onClose,
                onTaskUpdated: async () => {
                  // Invalidate cache for this activity type
                  invalidateCache(ActivityType.PROJECT_TASK);
                  onActionComplete?.();
                },
              })}
            </div>
          );
          break;
        }

        case ActivityType.SCHEDULE: {
          // Validate occurrence identity before dispatching by work item type.
          // Recurring ad-hoc schedule occurrences still have a schedulable
          // occurrence detail; only standalone ad-hoc items use the dateless panel.
          const hasOccurrenceIdentity = scheduleEntryId !== undefined || occurrenceStart !== undefined;
          const occurrenceTimestamp = occurrenceStart === undefined ? NaN : Date.parse(occurrenceStart);
          const isOccurrence = scheduleEntryId !== undefined && occurrenceStart !== undefined;
          if ((hasOccurrenceIdentity && !isOccurrence) || (activityId.includes('_') && !isOccurrence) ||
            (isOccurrence && (!Number.isFinite(occurrenceTimestamp) || new Date(occurrenceTimestamp).toISOString() !== occurrenceStart ||
              activityId !== `${scheduleEntryId}_${occurrenceTimestamp}`))) {
            throw new Error(t('drawer.scheduleEntryNotFound', { defaultValue: 'Schedule entry not found' }));
          }

          // Ad-hoc items are dateless personal to-dos. They can't be located through
          // the date-ranged schedule fetch below (and have no schedulable time), so
          // they use a dedicated lightweight panel instead of the schedule EntryPopup.
          if (workItemType === 'ad_hoc' && !isOccurrence) {
            setContent(
              <AdHocDetailPanel
                activityId={activityId}
                onClose={onClose}
                onActionComplete={onActionComplete}
              />
            );
            break;
          }

          // Opportunity step activities reuse the SCHEDULE type (there is no
          // dedicated OPPORTUNITY type) but are NOT schedule entries — their
          // activityId is the step_id. Looking them up as a schedule entry
          // always fails ("Schedule entry not found"), so render the deal
          // summary for the step's opportunity, which travels alongside the
          // step id (relatedOpportunityId, from the activity's relatedEntities).
          if (workItemType === 'opportunity_step') {
            if (!relatedOpportunityId) {
              throw new Error(t('drawer.opportunityNotFound', { defaultValue: 'Opportunity not found.' }));
            }
            setContent(
              <OpportunityActivityPanel opportunityId={relatedOpportunityId} onClose={onClose} />
            );
            break;
          }

          // Compatibility: older opportunity next-action activities carried the
          // opportunity_id directly as the activityId. Nothing in this app emits
          // this shape anymore, but cached feeds / other emitters may.
          if (workItemType === 'opportunity') {
            setContent(
              <OpportunityActivityPanel opportunityId={activityId} onClose={onClose} />
            );
            break;
          }

          let resolvedScheduleEntry: any;
          // The stored UUID is the identity for ordinary entries. Calendar pages
          // are bounded and cannot be used as an identity lookup.
          resolvedScheduleEntry = await ctx.getScheduleEntryById(
            isOccurrence ? scheduleEntryId : activityId,
            isOccurrence ? occurrenceStart : undefined
          );
          if (isReturnedActionError(resolvedScheduleEntry)) {
            throw new Error(getErrorMessage(resolvedScheduleEntry));
          }

          if (!resolvedScheduleEntry) {
            throw new Error(t('drawer.scheduleEntryNotFound', { defaultValue: 'Schedule entry not found' }));
          }

          // Get users for the EntryPopup
          const users = await getAllUsersBasic();

          setContent(
            <div className="h-full">
              {ctx.renderEntryPopup({
                canAssignMultipleAgents: true,
                users: users || [],
                currentUserId: currentUser?.user_id || '',
                event: {
                  entry_id: resolvedScheduleEntry.entry_id,
                  original_entry_id: resolvedScheduleEntry.original_entry_id,
                  work_item_id: resolvedScheduleEntry.work_item_id || '',
                  work_item_type: resolvedScheduleEntry.work_item_type || '',
                  title: resolvedScheduleEntry.title,
                  notes: resolvedScheduleEntry.notes || '',
                  scheduled_start: resolvedScheduleEntry.scheduled_start,
                  scheduled_end: resolvedScheduleEntry.scheduled_end,
                  status: resolvedScheduleEntry.status,
                  assigned_user_ids: resolvedScheduleEntry.assigned_user_ids || [],
                  created_at: resolvedScheduleEntry.created_at,
                  updated_at: resolvedScheduleEntry.updated_at
                },
                onClose,
                onSave: async () => {
                  // Invalidate cache for this activity type
                  invalidateCache(ActivityType.SCHEDULE);
                  onActionComplete?.();
                },
                isInDrawer: true,
                canModifySchedule: !isOccurrence,
                viewOnly: isOccurrence,
                focusedTechnicianId: currentUser?.user_id || '',
                canAssignOthers: true,
              })}
            </div>
          );
          break;
        }

        case ActivityType.TIME_ENTRY: {
          try {
            // Fetch the time entry details
            const timeEntryData = await ctx.getTimeEntryById(activityId);
            if (isReturnedActionError(timeEntryData)) {
              setError(getErrorMessage(timeEntryData));
              break;
            }

            if (!timeEntryData) {
              throw new Error(t('drawer.timeEntryNotFound', { defaultValue: 'Time entry not found' }));
            }

            // Get the current time period for the time entry
            const now = new Date();
            // Create a time period object with all required properties
            const timePeriod = {
              period_id: timeEntryData.time_sheet_id || '',
              start_date: formatISO(new Date(now.getFullYear(), now.getMonth(), 1)),
              end_date: formatISO(new Date(now.getFullYear(), now.getMonth() + 1, 0)),
              timeSheetId: timeEntryData.time_sheet_id || '',
              timeSheetStatus: (timeEntryData.approval_status as TimeSheetStatus) || 'DRAFT'
            };

            // Ensure the time entry data has all required properties
            const formattedTimeEntry = {
              ...timeEntryData,
              // Ensure these properties exist and are in the correct format
              start_time: typeof timeEntryData.start_time === 'string' ? timeEntryData.start_time : formatISO(new Date(timeEntryData.start_time)),
              end_time: typeof timeEntryData.end_time === 'string' ? timeEntryData.end_time : formatISO(new Date(timeEntryData.end_time)),
              created_at: typeof timeEntryData.created_at === 'string' ? timeEntryData.created_at : formatISO(new Date(timeEntryData.created_at)),
              updated_at: typeof timeEntryData.updated_at === 'string' ? timeEntryData.updated_at : formatISO(new Date(timeEntryData.updated_at)),
              notes: timeEntryData.notes || '',
              billable_duration: timeEntryData.billable_duration || 0,
              approval_status: timeEntryData.approval_status || 'DRAFT',
              // Add any other required properties
              date: new Date(timeEntryData.start_time)
            };

            // Create a work item object from the time entry's work item
            const workItem: Omit<IWorkItem, 'tenant'> = {
              work_item_id: timeEntryData.work_item_id,
              name: timeEntryData.workItem?.name || t('drawer.unknownWorkItem', { defaultValue: 'Unknown work item' }),
              description: timeEntryData.workItem?.description || '',
              type: timeEntryData.work_item_type,
              is_billable: Boolean(timeEntryData.workItem?.is_billable)
            };

            setContent(
              <div className="h-full">
                {ctx.renderTimeEntryDialog({
                  id: `time-entry-dialog-${activityId}`,
                  isOpen: true,
                  onClose,
                  onSave: async (updatedTimeEntry) => {
                    try {
                      // Save the updated time entry
                      const savedEntry = await ctx.saveTimeEntry({
                        ...updatedTimeEntry,
                        entry_id: timeEntryData.entry_id
                      });
                      if (isReturnedActionError(savedEntry)) {
                        handleError(savedEntry, t('drawer.timeEntryUpdatedError', { defaultValue: 'Failed to update time entry' }));
                        return;
                      }
                      // Invalidate cache for this activity type
                      invalidateCache(ActivityType.TIME_ENTRY);
                      toast.success(t('drawer.timeEntryUpdatedSuccess', { defaultValue: 'Time entry updated successfully' }));
                      onActionComplete?.();
                    } catch (error) {
                      handleError(error, t('drawer.timeEntryUpdatedError', { defaultValue: 'Failed to update time entry' }));
                    }
                  },
                  workItem,
                  date: new Date(timeEntryData.start_time),
                  existingEntries: [formattedTimeEntry],
                  timePeriod,
                  isEditable: true,
                  inDrawer: true,
                  timeSheetId: timeEntryData.time_sheet_id,
                })}
              </div>
            );
          } catch (error) {
            console.error('Error in TIME_ENTRY case:', error);
            setContent(
              <div className="h-full">
                <DrawerHeader title={t('drawer.timeEntryDetailsTitle', { defaultValue: 'Time entry details' })} />
                <Alert variant="destructive">
                  <AlertDescription>
                    <p className="font-medium">{t('drawer.errorLoadingTimeEntry', { defaultValue: 'Error loading time entry' })}</p>
                    <p className="mt-fact">
                      {t('drawer.retryLater', { defaultValue: 'Please try again later.' })}
                    </p>
                  </AlertDescription>
                </Alert>
              </div>
            );
          }
          break;
        }

        case ActivityType.WORKFLOW_TASK: {
          // Workflow tasks are an EE-only source. The task-detail fetch and form renderer
          // are supplied through the cross-feature seam (absent in CE). If they're missing,
          // there are no workflow tasks to show, so render an Enterprise placeholder.
          if (!ctx.getTaskDetails || !ctx.renderWorkflowTaskForm) {
            setContent(
              <div className="h-full">
                <DrawerHeader title={t('drawer.workflowTaskTitle', { defaultValue: 'Workflow task' })} />
                <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile">
                  {t('drawer.enterpriseOnly', { defaultValue: 'Workflow tasks are a Pro feature.' })}
                </div>
              </div>
            );
            break;
          }

          const taskDetails = await ctx.getTaskDetails(activityId);
          const hasForm = Boolean(taskDetails.formId && taskDetails.formSchema && taskDetails.formSchema.jsonSchema);
          let initialDataForForm = taskDetails.responseData || {};
          if (hasForm && (!taskDetails.responseData || Object.keys(taskDetails.responseData).length === 0)) {
            if (taskDetails.formSchema.defaultValues) {
              initialDataForForm = processTemplateVariables(
                taskDetails.formSchema.defaultValues,
                taskDetails.contextData
              );
            }
          }

          const refreshWorkflowTask = async () => {
            invalidateCache(ActivityType.WORKFLOW_TASK);
            notifyInvalidated();
            await loadContent();
          };

          const closeAndRefreshWorkflowTask = () => {
            invalidateCache(ActivityType.WORKFLOW_TASK);
            notifyInvalidated();
            onActionComplete?.();
          };

          const claimTask = ctx.claimTask;
          const unclaimTask = ctx.unclaimTask;
          const completeTask = ctx.completeTask;
          const dismissTask = ctx.dismissTask;
          const renderWorkflowTaskForm = ctx.renderWorkflowTaskForm;

          setContent(
            <WorkflowTaskDetailPanel
              taskDetails={taskDetails}
              currentUserId={currentUser.user_id}
              onClaim={claimTask ? async () => { await claimTask(activityId); } : undefined}
              onUnclaim={unclaimTask ? async () => { await unclaimTask(activityId); } : undefined}
              onComplete={
                completeTask
                  ? async (formData) => { await completeTask(activityId, formData); }
                  : undefined
              }
              onDismiss={dismissTask ? async () => { await dismissTask(activityId); } : undefined}
              onRefresh={refreshWorkflowTask}
              onCloseAndRefresh={closeAndRefreshWorkflowTask}
              renderForm={
                hasForm && renderWorkflowTaskForm
                  ? () =>
                      renderWorkflowTaskForm({
                        taskId: activityId,
                        schema: taskDetails.formSchema.jsonSchema || {},
                        uiSchema: taskDetails.formSchema.uiSchema || {},
                        initialFormData: initialDataForForm,
                        onComplete: () => {
                          dispatchAccountingExceptionsChanged();
                          closeAndRefreshWorkflowTask();
                        },
                        contextData: taskDetails.contextData,
                        executionId: taskDetails.executionId,
                        isInDrawer: true,
                      })
                  : undefined
              }
            />
          );
          break;
        }

        case ActivityType.DOCUMENT: {
          // Extract documentId - it's the same as activityId for documents
          const documentId = activityId;

          try {
            // Load the document content
            const content = await ctx.getBlockContent(documentId);
            if (isReturnedActionError(content)) {
              setError(getErrorMessage(content));
              return;
            }
            let parsedContent: PartialBlock[] = [{
              type: "paragraph",
              props: {
                textAlignment: "left",
                backgroundColor: "default",
                textColor: "default"
              },
              content: [{
                type: "text",
                text: "",
                styles: {}
              }]
            }];

            if (content?.block_data) {
              try {
                parsedContent = typeof content.block_data === 'string'
                  ? JSON.parse(content.block_data)
                  : content.block_data;
              } catch (parseError) {
                console.error('Error parsing document content:', parseError);
              }
            }

            // Render document viewer/editor with edit capability
            setContent(
              <DocumentViewerEditor
                documentId={documentId}
                initialContent={parsedContent}
                currentUser={currentUser}
                onClose={onClose}
                invalidateCache={invalidateCache}
                onActionComplete={onActionComplete}
              />
            );
          } catch (error) {
            console.error('Error loading document:', error);
            throw new Error(t('drawer.failedToLoadDocument', { defaultValue: 'Failed to load document content' }));
          }
          break;
        }

        case ActivityType.NOTIFICATION: {
          // Fetch the full notification details
          const notificationData = await getNotificationByIdAction(activityId, tenant || '', currentUser.user_id);

          if (!notificationData) {
            throw new Error(t('drawer.notificationNotFound', { defaultValue: 'Notification not found' }));
          }

          // Convert to NotificationActivity for the detail view
          // Map priority based on notification type
          let priority: any;
          switch (notificationData.type) {
            case 'error':
              priority = 'high';
              break;
            case 'warning':
              priority = 'medium';
              break;
            default:
              priority = 'low';
          }

          const notificationActivity: NotificationActivity = {
            id: activityId,
            notificationId: notificationData.internal_notification_id,
            title: notificationData.title,
            message: notificationData.message,
            description: notificationData.message,
            type: ActivityType.NOTIFICATION,
            sourceType: ActivityType.NOTIFICATION,
            sourceId: activityId,
            status: notificationData.type || 'info',
            priority: priority,
            isRead: notificationData.is_read,
            readAt: notificationData.read_at || undefined,
            link: notificationData.link || undefined,
            category: notificationData.category || undefined,
            templateName: notificationData.template_name || '',
            metadata: notificationData.metadata as Record<string, any>,
            assignedTo: notificationData.user_id ? [notificationData.user_id] : [],
            actions: [],
            tenant: tenant || '',
            createdAt: notificationData.created_at,
            updatedAt: notificationData.updated_at || notificationData.created_at
          };

          setContent(
            <div className="h-full">
              <NotificationDetailView
                notification={notificationActivity}
                onClose={onClose}
                onNavigateToTicket={async (ticketId) => {
                  // Store the current notification content to allow going back
                  const currentNotificationContent = content;

                  // Load ticket data and render
                  try {
                    setIsLoading(true);
                    const ticketData = await ctx.getConsolidatedTicketData(ticketId);

                    setContent(
                      <div className="h-full">
                        <DrawerBack>
                          <BackNav
                            id="back-to-notification-from-ticket"
                            onBack={() => setContent(currentNotificationContent)}
                            backTo="notification"
                          />
                        </DrawerBack>
                        {ctx.renderTicketDetails({
                          isInDrawer: true,
                          consolidatedData: ticketData,
                          currentUser,
                          onClose,
                          onSaved: handleTicketSaved,
                        })}
                      </div>
                    );
                  } catch (error) {
                    console.error('Error loading ticket:', error);
                    setError(t('drawer.failedToLoadTicket', { defaultValue: 'Failed to load ticket details' }));
                  } finally {
                    setIsLoading(false);
                  }
                }}
                onNavigateToProjectTask={async (taskId, projectId) => {
                  // Store the current notification content to allow going back
                  const currentNotificationContent = content;

                  // Load task data and render
                  try {
                    setIsLoading(true);
                    const taskData = await ctx.getTaskWithDetails(taskId);
                    if (isReturnedActionError(taskData)) {
                      setError(getErrorMessage(taskData));
                      return;
                    }
                    const users = await getAllUsersBasic();

                    setContent(
                      <div className="h-full">
                        <DrawerBack>
                          <BackNav
                            id="back-to-notification-from-task"
                            onBack={() => setContent(currentNotificationContent)}
                            backTo="notification"
                          />
                        </DrawerBack>
                        {ctx.renderTaskEdit({
                          inDrawer: true,
                          users: users || [],
                          phase: {
                            phase_id: taskData.phase_id,
                            project_id: taskData.project_id || '',
                            phase_name: taskData.phase_name || '',
                            description: null,
                            start_date: null,
                            end_date: null,
                            status: taskData.status_id || '',
                            order_number: 0,
                            created_at: new Date(),
                            updated_at: new Date(),
                            wbs_code: taskData.wbs_code,
                            tenant: tenant || ''
                          },
                          task: {
                            ...taskData,
                            tenant: tenant || ''
                          },
                          onClose,
                          onTaskUpdated: async () => {
                            invalidateCache(ActivityType.PROJECT_TASK);
                            onActionComplete?.();
                          },
                        })}
                      </div>
                    );
                  } catch (error) {
                    console.error('Error loading task:', error);
                    setError(t('drawer.failedToLoadTask', { defaultValue: 'Failed to load task details' }));
                  } finally {
                    setIsLoading(false);
                  }
                }}
                onNavigateToDocument={(documentId, documentName) => {
                  // Directly load the document case without reloading notification
                  (async () => {
                    try {
                      setIsLoading(true);
                      const documentContent = await ctx.getBlockContent(documentId);
                      if (isReturnedActionError(documentContent)) {
                        setError(getErrorMessage(documentContent));
                        return;
                      }
                      let parsedContent: PartialBlock[] = [{
                        type: "paragraph",
                        props: {
                          textAlignment: "left",
                          backgroundColor: "default",
                          textColor: "default"
                        },
                        content: [{
                          type: "text",
                          text: "",
                          styles: {}
                        }]
                      }];

                      if (documentContent?.block_data) {
                        try {
                          parsedContent = typeof documentContent.block_data === 'string'
                            ? JSON.parse(documentContent.block_data)
                            : documentContent.block_data;
                        } catch (parseError) {
                          console.error('Error parsing document content:', parseError);
                        }
                      }

                      // Render document viewer/editor with back button and edit capability
                      setContent(
                        <DocumentViewerEditor
                          documentId={documentId}
                          initialContent={parsedContent}
                          documentName={documentName}
                          currentUser={currentUser}
                          onClose={onClose}
                          showBackButton={true}
                          onBack={() => {
                            // Reload the notification content by re-fetching
                            loadContent();
                          }}
                          invalidateCache={invalidateCache}
                          onActionComplete={onActionComplete}
                        />
                      );
                    } catch (error) {
                      console.error('Error loading document:', error);
                      setError(t('drawer.failedToLoadDocument', { defaultValue: 'Failed to load document content' }));
                    } finally {
                      setIsLoading(false);
                    }
                  })();
                }}
              />
            </div>
          );
          break;
        }

        default:
          setContent(
            <div className="h-full">
              <DrawerHeader title={t('drawer.unsupportedTitle', { defaultValue: 'Unsupported activity type' })} />
              <p className="text-gray-600">
                {t('drawer.unsupportedDescription', { defaultValue: 'This activity type ({{activityType}}) is not supported in the detail viewer.', activityType })}
              </p>
            </div>
          );
      }
    } catch (error) {
      console.error('Error loading activity details:', error);
      setError(t('drawer.errorLoadingMessage', { defaultValue: 'Failed to load activity details. Please try again later.' }));
    } finally {
      setIsLoading(false);
    }
  }, [activityType, activityId, scheduleEntryId, occurrenceStart, workItemType, relatedOpportunityId, onActionComplete, onClose, tenant, ctx, invalidateCache, handleTicketSaved, t]);

  // Use effect to call loadContent when component mounts or dependencies change
  useEffect(() => {
    loadContent();
  }, [loadContent]);

  // Memoize the rendered content to prevent unnecessary re-renders
  const renderedContent = useMemo(() => {
    if (isLoading) {
      return (
        <div className="flex items-center justify-center h-full">
          <Spinner size="sm" />
        </div>
      );
    }
    if (error) {
      return (
        <div className="h-full space-y-field">
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
          <Button id="activity-detail-retry" variant="outline" onClick={() => void loadContent()}>
            {t('drawer.tryAgain', { defaultValue: 'Try again' })}
          </Button>
        </div>
      );
    }
    return content;
  }, [isLoading, error, content, loadContent, t]);

  return (
    <div className="min-w-auto h-full bg-white">
      {renderedContent}
    </div>
  );
}
