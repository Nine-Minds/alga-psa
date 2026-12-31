import React, { useState, useEffect } from 'react';
import {
  ITimeEntry, 
  ITimeSheetApprovalView,
  ITimeEntryWithWorkItem, 
  TimeSheetStatus 
} from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { addCommentToTimeSheet, fetchTimeSheetComments } from '../../../actions/timeSheetActions';
import { Check, Clock, Undo, ChevronDown, ChevronUp, Send } from 'lucide-react';
import { IWorkItem } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Card, CardHeader, CardTitle, CardContent } from '@alga-psa/ui/components/Card';
import { DrawerFooter, DrawerHeader } from '@alga-psa/ui/components/Drawer';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { IUser } from '@alga-psa/types';
import { fetchWorkItemsForTimeSheet, updateTimeEntryApprovalStatus } from '../../../actions/timeEntryActions';
import { parseISO } from 'date-fns';
import { getTimeEntryWorkDate } from '../time-entry/time-sheet/utils';
import {
  TimeEntryChangeRequestIndicator,
  TimeEntryChangeRequestPanel,
} from '../time-entry/time-sheet/TimeEntryChangeRequestFeedback';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const showReturnedActionError = (result: unknown): boolean => {
  if (isActionMessageError(result) || isActionPermissionError(result)) {
    toast.error(getErrorMessage(result));
    return true;
  }
  return false;
};
import { isRestrictedWorkItemType } from '../../../lib/restrictedTimeEntry';

interface TimeSheetApprovalProps {
  timeSheet: ITimeSheetApprovalView;
  timeEntries: ITimeEntry[];
  currentUser: IUser;
  onApprove: () => void;
  onRequestChanges: () => void;
  onReverseApproval?: () => void;
}


interface TimeEntryDetailPanelProps {
  entry: ITimeEntryWithWorkItem;
  onUpdateApprovalStatus: (
    entryId: string,
    status: TimeSheetStatus,
    changeRequestComment?: string,
  ) => Promise<void>;
}


interface StatusIconProps {
  status: TimeSheetStatus;
  t: ReturnType<typeof useTranslation>['t'];
}

// Badge variants align with TimePeriodList, TimeSheetHeader, and ManagerApprovalDashboard
const getStatusConfig = (
  status: string,
  t: ReturnType<typeof useTranslation>['t']
) =>
  ({
    SUBMITTED: {
      icon: Send,
      iconColor: 'text-secondary-600',
      label: t('common.states.submitted', { defaultValue: 'Submitted' }),
      badgeVariant: 'secondary' as const
    },
    APPROVED: {
      icon: Check,
      iconColor: 'text-green-800',
      label: t('common.states.approved', { defaultValue: 'Approved' }),
      badgeVariant: 'success' as const
    },
    CHANGES_REQUESTED: {
      icon: Undo,
      iconColor: 'text-orange-800',
      label: t('common.states.changesRequested', { defaultValue: 'Changes requested' }),
      badgeVariant: 'warning' as const
    },
  }[status] ?? {
    icon: Clock,
    iconColor: 'text-gray-500',
    label: t('common.states.unknown', { defaultValue: 'Unknown' }),
    badgeVariant: 'outline' as const
  });

const StatusIcon: React.FC<StatusIconProps> = ({ status, t }) => {
  const config = getStatusConfig(status, t);
  const Icon = config.icon;
  return <Icon className={`w-5 h-5 ${config.iconColor}`} />;
};

const StatusBadge: React.FC<StatusIconProps> = ({ status, t }) => {
  const config = getStatusConfig(status, t);
  return <Badge variant={config.badgeVariant} className="py-1">{config.label}</Badge>;
};

const formatDuration = (decimalHours: number, t: ReturnType<typeof useTranslation>['t']) => {
  const h = Math.floor(decimalHours);
  const m = Math.round((decimalHours - h) * 60);
  if (h === 0) return `${m}${t('common.units.minutesShort', { defaultValue: 'm' })}`;
  if (m === 0) return `${h}${t('common.units.hoursShort', { defaultValue: 'h' })}`;
  return `${h}${t('common.units.hoursShort', { defaultValue: 'h' })} ${m}${t('common.units.minutesShort', { defaultValue: 'm' })}`;
};

const TimeEntryDetailPanel: React.FC<TimeEntryDetailPanelProps> = ({ entry, onUpdateApprovalStatus }) => {
  const { t } = useTranslation('msp/time-entry');
  const [changeRequestComment, setChangeRequestComment] = useState('');

  const handleStatusChange = async (newStatus: TimeSheetStatus) => {
    await onUpdateApprovalStatus(
      entry.entry_id as string,
      newStatus,
      newStatus === 'CHANGES_REQUESTED' ? changeRequestComment.trim() || undefined : undefined,
    );

    if (newStatus === 'CHANGES_REQUESTED') {
      setChangeRequestComment('');
    }
  };

  const statusButtons: Array<{
    status: TimeSheetStatus;
    icon: typeof Check;
    label: string;
    variant: 'default' | 'destructive' | 'outline';
  }> = [
    {
      status: 'APPROVED',
      icon: Check,
      label: t('common.actions.approve', { defaultValue: 'Approve' }),
      variant: 'default'
    },
    {
      status: 'CHANGES_REQUESTED',
      icon: Undo,
      label: t('common.actions.requestChanges', { defaultValue: 'Request changes' }),
      variant: 'destructive'
    },
  ];

  const formatType = (type: string) =>
    type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  return (
    <div className="p-tile bg-[rgb(var(--color-border-100))] border-t border-b border-[rgb(var(--color-border-200))]">
      <div className="flex items-center justify-between mb-head">
        <h4 className="font-semibold text-[rgb(var(--color-text-900))]">
          {t('approval.sections.timeEntryDetails', { defaultValue: 'Time entry details' })}
        </h4>
        <StatusBadge status={entry.approval_status} t={t} />
      </div>
      <div className="grid grid-cols-2 gap-y-2 text-sm mb-block">
        <span className="font-medium text-[rgb(var(--color-text-900))]">
          {t('approval.labels.workItem', { defaultValue: 'Work item' })}
        </span>
        <span className="text-[rgb(var(--color-text-700))]">
          {entry.workItem
            ? `${entry.workItem.name} (${formatType(entry.workItem.type)})`
            : t('common.fallbacks.na', { defaultValue: 'N/A' })}
        </span>
        <span className="font-medium text-[rgb(var(--color-text-900))]">
          {t('approval.labels.service', { defaultValue: 'Service' })}
        </span>
        <span className="text-[rgb(var(--color-text-700))]">
          {entry.service_name || t('common.fallbacks.noServiceSelected', { defaultValue: 'No service selected' })}
        </span>
        <span className="font-medium text-[rgb(var(--color-text-900))]">
          {t('approval.labels.duration', { defaultValue: 'Duration' })}
        </span>
        <span className="text-[rgb(var(--color-text-700))]">
          {formatDuration((new Date(entry.end_time).getTime() - new Date(entry.start_time).getTime()) / (1000 * 60 * 60), t)}
        </span>
        <span className="font-medium text-[rgb(var(--color-text-900))]">
          {t('approval.labels.billable', { defaultValue: 'Billable' })}
        </span>
        <span className="text-[rgb(var(--color-text-700))]">{formatDuration(entry.billable_duration / 60, t)}</span>
      </div>
      {entry.notes && (
        <div className="mb-block">
          <span className="text-sm font-medium text-[rgb(var(--color-text-900))]">
            {t('approval.labels.notes', { defaultValue: 'Notes' })}
          </span>
          <p className="text-sm whitespace-pre-wrap text-[rgb(var(--color-text-600))] mt-fact">{entry.notes}</p>
        </div>
      )}
      <TimeEntryChangeRequestPanel changeRequests={entry.change_requests} />
      <div className="mb-block">
        <span className="text-sm font-medium text-[rgb(var(--color-text-900))]">
          {t('approval.labels.entryChangeSuggestion', { defaultValue: 'Entry change suggestion' })}
        </span>
        <TextArea
          value={changeRequestComment}
          onChange={(event) => setChangeRequestComment(event.target.value)}
          placeholder={t('approval.changeSuggestionPlaceholder', {
            defaultValue: 'Tell the employee exactly what to fix on this entry'
          })}
        />
      </div>
      <div className="flex flex-wrap gap-toolbar">
        {statusButtons.map(({ status, icon: Icon, label, variant }): React.JSX.Element => (
          <Button
            id={`update-status-${status}-btn`}
            key={status}
            onClick={() => void handleStatusChange(status)}
            variant={variant}
            disabled={entry.approval_status === status}
          >
            <Icon className="mr-toolbar h-4 w-4" />
            {label}
          </Button>
        ))}
      </div>
    </div>
  );
};

export function TimeSheetApproval({
  timeSheet: initialTimeSheet,
  timeEntries,
  currentUser,
  onApprove,
  onRequestChanges,
  onReverseApproval
}: TimeSheetApprovalProps) {
  const { t } = useTranslation('msp/time-entry');
  const { formatDate } = useFormatters();
  const [timeSheet, setTimeSheet] = useState<ITimeSheetApprovalView>(initialTimeSheet);
  const [newComment, setNewComment] = useState('');
  const [entriesWithWorkItems, setEntriesWithWorkItems] = useState<ITimeEntryWithWorkItem[]>([]);
  const [expandedEntryId, setExpandedEntryId] = useState<string | null>(null);
  const [isAddingComment, setIsAddingComment] = useState(false);


  const toggleEntryDetails = (entryId: string) => {
    setExpandedEntryId(expandedEntryId === entryId ? null : entryId);
  };

  const handleUpdateApprovalStatus = async (
    entryId: string,
    status: TimeSheetStatus,
    changeRequestComment?: string,
  ) => {
    try {
      const entryToUpdate = entriesWithWorkItems.find(entry => entry.entry_id === entryId);

      if (!entryToUpdate) {
        throw new Error('Time entry not found');
      }

      const result = await updateTimeEntryApprovalStatus({
        entryId,
        approvalStatus: status,
        changeRequestComment,
      });
      if (showReturnedActionError(result)) {
        return;
      }

      if (status === 'CHANGES_REQUESTED' && timeSheet.approval_status !== 'CHANGES_REQUESTED') {
        setTimeSheet(prevTimeSheet => ({
          ...prevTimeSheet,
          approval_status: 'CHANGES_REQUESTED',
        }));
      }

      setEntriesWithWorkItems(prevEntries =>
        prevEntries.map((entry):ITimeEntryWithWorkItem =>
          entry.entry_id === entryId ? {
            ...entry,
            approval_status: status,
            change_requests: status === 'CHANGES_REQUESTED' && changeRequestComment
              ? [
                {
                  change_request_id: `local-${Date.now()}`,
                  time_entry_id: entryId,
                  time_sheet_id: entry.time_sheet_id as string,
                  comment: changeRequestComment,
                  created_at: new Date().toISOString(),
                  created_by: currentUser.user_id,
                  created_by_name: `${currentUser.first_name} ${currentUser.last_name}`.trim(),
                  tenant: entry.tenant,
                },
                ...(entry.change_requests ?? []),
              ]
              : entry.change_requests,
            change_request_state: status === 'CHANGES_REQUESTED'
              ? 'unresolved'
              : entry.change_request_state,
          } : entry
        )
      );

      // Show a success notification
      // toast.success(`Time entry status updated to ${status}`);

      // Check if all entries are now approved
      const allApproved = entriesWithWorkItems.every(entry =>
        entry.entry_id === entryId ? status === 'APPROVED' : entry.approval_status === 'APPROVED'
      );

      if (allApproved) {
        // If all entries are approved, call the onApprove function to update the overall timesheet status
        await onApprove();
        // toast.success('All time entries approved. Timesheet status updated.');
      }

    } catch (error) {
      console.error('Failed to update time entry status:', error);
      // toast.error('Failed to update time entry status. Please try again.');
    }
  };

  useEffect(() => {
    async function fetchWorkItems() {
      const fetchedWorkItems = await fetchWorkItemsForTimeSheet(timeSheet.id);
      if (showReturnedActionError(fetchedWorkItems)) {
        return;
      }

      // Combine time entries with work items
      const combinedEntries = timeEntries.map((entry):ITimeEntryWithWorkItem => {
        const workItem = fetchedWorkItems.find(item => item.work_item_id === entry.work_item_id);
        return { ...entry, workItem } as ITimeEntryWithWorkItem;
      });
      setEntriesWithWorkItems(combinedEntries);
    }
    fetchWorkItems();
  }, [timeSheet, timeEntries]);

  // Calculate summary statistics
  const totalHours = timeEntries.reduce((sum, entry) => {
    const totalDuration = (new Date(entry.end_time).getTime() - new Date(entry.start_time).getTime()) / (1000 * 60 * 60);
    return sum + totalDuration;
  }, 0);
  const totalBillableHours = timeEntries.reduce((sum, entry) => sum + entry.billable_duration / 60, 0);
  const totalNonBillableHours = totalHours - totalBillableHours;

  // Group entries by work item type
  const entriesByType = timeEntries.reduce((acc, entry) => {
    const totalDuration = (new Date(entry.end_time).getTime() - new Date(entry.start_time).getTime()) / (1000 * 60 * 60);
    acc[entry.work_item_type] = (acc[entry.work_item_type] || 0) + totalDuration;
    return acc;
  }, {} as Record<string, number>);

  // Group entries by date
  const entriesByDate = timeEntries.reduce((acc, entry) => {
    const date = getTimeEntryWorkDate(entry);
    const totalDuration = (new Date(entry.end_time).getTime() - new Date(entry.start_time).getTime()) / (1000 * 60 * 60);
    acc[date] = (acc[date] || 0) + totalDuration;
    return acc;
  }, {} as Record<string, number>);
  const sortedEntriesByDate = Object.entries(entriesByDate).sort(([a], [b]) => a.localeCompare(b));

  const handleAddComment = async () => {
    if (newComment.trim() && !isAddingComment) {
      setIsAddingComment(true);
      try {
        const addedComment = await addCommentToTimeSheet(timeSheet.id, newComment);
        if (showReturnedActionError(addedComment)) {
          return;
        }

        // Fetch updated comments
        const updatedComments = await fetchTimeSheetComments(timeSheet.id);
        if (showReturnedActionError(updatedComments)) {
          return;
        }
        
        setTimeSheet(prevTimeSheet => ({
          ...prevTimeSheet,
          comments: updatedComments
        }));

        setNewComment('');
      } catch (error) {
        console.error('Failed to add comment:', error);
        // Show error message to user
      } finally {
        setIsAddingComment(false);
      }
    }
  };

  const restrictedWorkLabel = t('common.fallbacks.restrictedWork', { defaultValue: 'Restricted work' });

  const formatWorkItem = (workItem?: IWorkItem) => {
    if (!workItem) return t('common.fallbacks.na', { defaultValue: 'N/A' });
    if (isRestrictedWorkItemType(workItem.type)) return restrictedWorkLabel;
    return `${workItem.name} (${workItem.type})`;
  };

  const formatWorkItemType = (type: string) =>
    type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  const formatSubmittedDate = (date?: Date | string | null) => {
    if (!date) return t('common.fallbacks.na', { defaultValue: 'N/A' });
    const d = typeof date === 'string' ? new Date(date) : date;
    return formatDate(d, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
  };

  return (
    <div className="space-y-block">
      <DrawerHeader
        title={t('approval.titleFor', {
          defaultValue: 'Time sheet approval for {{name}}',
          name: timeSheet.employee_name
        })}
        badges={<StatusBadge status={timeSheet.approval_status} t={t} />}
      />
      <Card>
        <CardContent className="pt-card-y">
          <div className="grid grid-cols-2 gap-y-2 text-sm text-[rgb(var(--color-text-700))]">
            <span className="font-medium text-[rgb(var(--color-text-900))]">
              {t('approval.labels.period', { defaultValue: 'Period' })}
            </span>
            <span>
              {timeSheet.time_period?.start_date
                ? formatDate(parseISO(timeSheet.time_period.start_date), { dateStyle: 'medium' })
                : t('common.fallbacks.na', { defaultValue: 'N/A' })} – {timeSheet.time_period?.end_date
                ? formatDate(parseISO(timeSheet.time_period.end_date), { dateStyle: 'medium' })
                : t('common.fallbacks.na', { defaultValue: 'N/A' })}
            </span>
            <span className="font-medium text-[rgb(var(--color-text-900))]">
              {t('approval.labels.submitted', { defaultValue: 'Submitted' })}
            </span>
            <span>{formatSubmittedDate(timeSheet.submitted_at)}</span>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('approval.sections.summary', { defaultValue: 'Summary' })}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-3 gap-block">
            <div className="text-center p-tile rounded-lg bg-[rgb(var(--color-border-100))]">
              <p className="text-2xl font-bold text-[rgb(var(--color-text-900))]">{formatDuration(totalHours, t)}</p>
              <p className="text-xs text-[rgb(var(--color-text-600))]">{t('approval.labels.total', { defaultValue: 'Total' })}</p>
            </div>
            <div className="text-center p-tile rounded-lg bg-[rgb(var(--color-border-100))]">
              <p className="text-2xl font-bold text-[rgb(var(--color-primary-500))]">{formatDuration(totalBillableHours, t)}</p>
              <p className="text-xs text-[rgb(var(--color-text-600))]">{t('approval.labels.billable', { defaultValue: 'Billable' })}</p>
            </div>
            <div className="text-center p-tile rounded-lg bg-[rgb(var(--color-border-100))]">
              <p className="text-2xl font-bold text-[rgb(var(--color-text-600))]">{formatDuration(totalNonBillableHours, t)}</p>
              <p className="text-xs text-[rgb(var(--color-text-600))]">{t('approval.labels.nonBillable', { defaultValue: 'Non-billable' })}</p>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            {t('approval.sections.breakdownByWorkItemType', { defaultValue: 'Breakdown by work item type' })}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-fact">
            {Object.entries(entriesByType).map(([type, hours]): React.JSX.Element => (
              <div key={type} className="flex items-center justify-between py-1.5 border-b border-[rgb(var(--color-border-200))] last:border-0">
                <span className="text-sm text-[rgb(var(--color-text-700))]">
                  {isRestrictedWorkItemType(type) ? restrictedWorkLabel : formatWorkItemType(type)}
                </span>
                <span className="text-sm font-medium text-[rgb(var(--color-text-900))]">{formatDuration(hours, t)}</span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('approval.sections.dailyBreakdown', { defaultValue: 'Daily breakdown' })}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-fact">
            {sortedEntriesByDate.map(([date, hours]): React.JSX.Element => (
              <div key={date} className="flex items-center justify-between py-1.5 border-b border-[rgb(var(--color-border-200))] last:border-0">
                <span className="text-sm text-[rgb(var(--color-text-700))]">
                  {formatDate(parseISO(date), { weekday: 'short', month: 'short', day: 'numeric' })}
                </span>
                <span className="text-sm font-medium text-[rgb(var(--color-text-900))]">{formatDuration(hours, t)}</span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>


      <Card>
        <CardHeader>
          <CardTitle>{t('approval.sections.detailedEntries', { defaultValue: 'Detailed time entries' })}</CardTitle>
        </CardHeader>
        <CardContent>
          <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))]">
            <thead>
              <tr className="text-left text-xs font-medium text-[rgb(var(--color-text-600))] uppercase tracking-wider">
                <th className="py-list-row pr-3">{t('approval.table.date', { defaultValue: 'Date' })}</th>
                <th className="py-list-row pr-3">{t('approval.table.workItem', { defaultValue: 'Work item' })}</th>
                <th className="py-list-row pr-3">{t('approval.table.start', { defaultValue: 'Start' })}</th>
                <th className="py-list-row pr-3">{t('approval.table.end', { defaultValue: 'End' })}</th>
                <th className="py-list-row pr-3">{t('approval.table.billable', { defaultValue: 'Billable' })}</th>
                <th className="py-list-row pr-3 text-center">{t('approval.table.status', { defaultValue: 'Status' })}</th>
                <th className="py-list-row"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgb(var(--color-border-100))]">
              {entriesWithWorkItems.map((entry): React.JSX.Element => {
                // A placeholder has no details to open and no per-entry actions; the sheet-level ones still apply.
                const isRestricted = isRestrictedWorkItemType(entry.work_item_type);
                return (
                <React.Fragment key={entry.entry_id}>
                  <tr
                    className={`text-sm text-[rgb(var(--color-text-700))] ${isRestricted ? '' : 'cursor-pointer hover:bg-[rgb(var(--color-border-100))]'}`}
                    onClick={isRestricted ? undefined : () => toggleEntryDetails(entry.entry_id as string)}
                  >
                    <td className="py-list-row pr-3">
                      {formatDate(parseISO(getTimeEntryWorkDate(entry)), { month: 'short', day: 'numeric' })}
                    </td>
                    <td className="py-list-row pr-3">{formatWorkItem(entry.workItem)}</td>
                    <td className="py-list-row pr-3">
                      {formatDate(new Date(entry.start_time), { hour: 'numeric', minute: '2-digit' })}
                    </td>
                    <td className="py-list-row pr-3">
                      {formatDate(new Date(entry.end_time), { hour: 'numeric', minute: '2-digit' })}
                    </td>
                    <td className="py-list-row pr-3 font-medium">{formatDuration(entry.billable_duration / 60, t)}</td>
                    <td className="py-list-row pr-3 text-center">
                      <div className="flex flex-col items-center gap-fact">
                        <StatusIcon status={entry.approval_status} t={t} />
                        <TimeEntryChangeRequestIndicator changeRequests={entry.change_requests} />
                      </div>
                    </td>
                    <td>
                      {!isRestricted && <Button
                        id={`toggle-details-${entry.entry_id}`}
                        variant="ghost"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleEntryDetails(entry.entry_id as string);
                        }}
                        title={expandedEntryId === entry.entry_id
                          ? t('common.actions.hideDetails', { defaultValue: 'Hide details' })
                          : t('common.actions.showDetails', { defaultValue: 'Show details' })}
                      >
                        {expandedEntryId === entry.entry_id ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </Button>}
                    </td>
                  </tr>
                  {expandedEntryId === entry.entry_id && (
                    <tr>
                      <td colSpan={7}>
                        <TimeEntryDetailPanel
                          entry={entry}
                          onUpdateApprovalStatus={handleUpdateApprovalStatus}
                        />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card className={timeSheet.approval_status === 'CHANGES_REQUESTED' ? 'bg-orange-50' : ''}>
        <CardHeader>
          <CardTitle>
            {t('approval.sections.comments', { defaultValue: 'Comments' })} {timeSheet.approval_status === 'CHANGES_REQUESTED' && 
              <span className="text-sm font-normal text-orange-600">
                {t('approval.comments.changesRequestedHint', {
                  defaultValue: '(Changes have been requested - please review comments)'
                })}
              </span>
            }
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-block">
            {timeSheet.comments?.map((comment): React.JSX.Element => (
              <div 
                key={comment.comment_id} 
                className={`${comment.is_approver ? 'p-tile rounded shadow bg-orange-50 border border-orange-200' : 'p-tile rounded shadow bg-white'} mb-block`}
              >
                <div className="flex justify-between items-start">
                  <div className="flex items-center gap-toolbar">
                    <p className="font-semibold">
                      {comment.is_approver ? 
                        <span className="text-orange-600">
                          {comment.user_name || `${currentUser.first_name} ${currentUser.last_name}`}
                        </span> : 
                        <span>{timeSheet.employee_name}</span>
                      }
                    </p>
                    {comment.is_approver ? (
                      <span className="text-xs bg-orange-100 text-orange-800 px-2 py-1 rounded">
                        {t('approval.labels.approver', { defaultValue: 'Approver' })}
                      </span>
                    ) : (
                      <span className="text-xs bg-gray-100 dark:bg-gray-800/30 text-gray-800 dark:text-gray-300 px-2 py-1 rounded">
                        {t('approval.labels.employee', { defaultValue: 'Employee' })}
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-gray-500">
                    {formatDate(new Date(comment.created_at), { dateStyle: 'medium', timeStyle: 'short' })}
                  </p>
                </div>
                <p className="mt-1 whitespace-pre-wrap">{comment.comment}</p>
              </div>
            ))}
          </div>
          <div className="mt-field">
            <TextArea
              value={newComment}
              onChange={(e) => setNewComment(e.target.value)}
              placeholder={timeSheet.approval_status === 'CHANGES_REQUESTED' ? 
                t('approval.comments.responsePlaceholder', { defaultValue: 'Add your response to the requested changes...' }) : 
                t('approval.comments.placeholder', { defaultValue: 'Add a comment...' })}
              className={timeSheet.approval_status === 'CHANGES_REQUESTED' ? 
                "border-orange-200 focus:border-orange-500" : ""}
            />
            {timeSheet.approval_status === 'CHANGES_REQUESTED' ? (
              <Button
                id="add-comment-button"
                onClick={handleAddComment}
                className="mt-head bg-orange-500 hover:bg-orange-600"
                disabled={isAddingComment}
              >
                {isAddingComment
                  ? t('common.actions.adding', { defaultValue: 'Adding...' })
                  : t('approval.comments.respondToChanges', { defaultValue: 'Respond to changes' })}
              </Button>
            ) : (
              <CreateButton
                id="add-comment-button"
                onClick={handleAddComment}
                busy={isAddingComment}
                className="mt-2"
                label={t('common.actions.addComment', { defaultValue: 'Add comment' })}
              />
            )}
          </div>
        </CardContent>
      </Card>

      <DrawerFooter>
        {timeSheet.approval_status === 'APPROVED' && onReverseApproval ? (
          <Button
            id="timesheet-reverse-approval-btn"
            onClick={onReverseApproval}
            variant="destructive"
          >
            {t('common.actions.reverseApproval', { defaultValue: 'Reverse approval' })}
          </Button>
        ) : (
          <>
            <Button
              id="timesheet-approve-btn"
              onClick={onApprove}
              variant="default"
              disabled={timeSheet.approval_status === 'APPROVED'}
            >
              {t('common.actions.approve', { defaultValue: 'Approve' })}
            </Button>
            <Button
              id="timesheet-request-changes-btn"
              onClick={onRequestChanges}
              variant="outline"
              disabled={timeSheet.approval_status === 'APPROVED'}
            >
              {t('common.actions.requestChanges', { defaultValue: 'Request changes' })}
            </Button>
          </>
        )}
      </DrawerFooter>
    </div>
  );
}
