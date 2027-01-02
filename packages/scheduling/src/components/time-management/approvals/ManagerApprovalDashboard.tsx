'use client'

import { useMemo, useState, useEffect, type MouseEvent } from 'react';
import { ITimeSheet, ITimeSheetApproval, ITimeSheetApprovalView, ITimeSheetWithUserInfo } from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { BulkActionBar } from '@alga-psa/ui/components/BulkActionBar';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import Link from 'next/link';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { CheckCircle, Users } from 'lucide-react';
import {
  fetchTimeSheetsForApproval,
  fetchIsSoleApproverForOwnTime,
  bulkApproveTimeSheets,
  approveTimeSheet,
  requestChangesForTimeSheet,
  fetchTimeSheetComments,
  reverseTimeSheetApproval
} from '../../../actions/timeSheetActions';
import { fetchTimeEntriesForTimeSheet } from '../../../actions/timeEntryActions';
import { useTeamAuth } from '@alga-psa/teams/hooks';
import { IUser } from '@alga-psa/types';
import { TimeSheetApproval } from './TimeSheetApproval';
import { useDrawer } from "@alga-psa/ui";
import { parseISO } from 'date-fns';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { toast } from 'react-hot-toast';
import { toastReturnedActionError } from '@alga-psa/ui/lib/errorHandling';

interface ManagerApprovalDashboardProps {
  currentUser: IUser;
}

export default function ManagerApprovalDashboard({ currentUser }: ManagerApprovalDashboardProps) {
  const { t } = useTranslation('msp/time-entry');
  const { formatDate } = useFormatters();
  const [timeSheets, setTimeSheets] = useState<ITimeSheetApprovalView[]>([]);
  const [selectedTimeSheets, setSelectedTimeSheets] = useState<string[]>([]);
  const [showApproved, setShowApproved] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [reverseConfirmOpen, setReverseConfirmOpen] = useState(false);
  const [timeSheetToReverse, setTimeSheetToReverse] = useState<ITimeSheetApprovalView | null>(null);
  // Advisory only: the engine re-decides under locks and may still skip the sheet.
  const [isSoleApprover, setIsSoleApprover] = useState(false);
  const { isManager } = useTeamAuth(currentUser);
  const { openDrawer, closeDrawer } = useDrawer();
  const selectedTimeSheetSet = useMemo(() => new Set(selectedTimeSheets), [selectedTimeSheets]);
  const selectableTimeSheets = useMemo(
    () => timeSheets.filter((sheet) => (
      sheet.approval_status !== 'CHANGES_REQUESTED'
      && sheet.approval_status !== 'APPROVED'
      // Offered only when nobody else could approve it (sole approver); otherwise another approver must.
      && (sheet.user_id !== currentUser.user_id || isSoleApprover)
    )),
    [timeSheets, currentUser.user_id, isSoleApprover],
  );
  const rangeSelect = useRangeSelection<ITimeSheetApprovalView>({
    items: selectableTimeSheets,
    getId: (sheet) => sheet.id,
    selectedIds: selectedTimeSheetSet,
    onSelectedIdsChange: (next) => setSelectedTimeSheets(Array.from(next)),
  });

  // LEVERAGE: pattern returned-action-error-toast — this helper and the one in TimeSheetApproval.tsx were
  // byte-identical copies; both now alias the shared toastReturnedActionError. The remaining repeated shape is
  // "await action → toast returned error → catch thrown → toast generic" (see runApprovalAction below).
  const showReturnedActionError = toastReturnedActionError;

  // A returned refusal is toasted by showReturnedActionError; a *thrown* one reaches the browser with its
  // message stripped, so without this guard an uncaught rejection inside a click handler is a silent no-op.
  const runApprovalAction = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      console.error('Time sheet approval action failed:', error);
      toast.error(t('managerDashboard.errors.actionFailed', {
        defaultValue: 'This action could not be completed. Please try again.',
      }));
    }
  };

  useEffect(() => {
    if (!isManager) return;
    let cancelled = false;
    fetchIsSoleApproverForOwnTime()
      .then((value) => { if (!cancelled) setIsSoleApprover(value === true); })
      .catch(() => { if (!cancelled) setIsSoleApprover(false); });
    return () => { cancelled = true; };
  }, [isManager]);

  useEffect(() => {
    if (isManager) {
      loadTimeSheets();
    }
  }, [isManager, showApproved]);

  const loadTimeSheets = async () => {
    const sheets = await fetchTimeSheetsForApproval(showApproved);
    if (showReturnedActionError(sheets)) {
      return;
    }
    const sortedSheets = [...sheets].sort((a, b) => {
      const aStart = a.time_period?.start_date ? parseISO(a.time_period.start_date).getTime() : 0;
      const bStart = b.time_period?.start_date ? parseISO(b.time_period.start_date).getTime() : 0;
      return bStart - aStart;
    });
    setTimeSheets(sortedSheets);
  };

  const handleReverseApproval = (timeSheet: ITimeSheetApprovalView) => {
    setTimeSheetToReverse(timeSheet);
    setReverseConfirmOpen(true);
  };

  const confirmReverseApproval = async () => {
    if (!timeSheetToReverse) return;

    try {
      const result = await reverseTimeSheetApproval(
        timeSheetToReverse.id,
        currentUser.user_id,
        'Approval reversed by manager'
      );
      if (showReturnedActionError(result)) {
        return;
      }
      await loadTimeSheets();
      setReverseConfirmOpen(false);
      setTimeSheetToReverse(null);
      closeDrawer();
    } catch (error) {
      console.error('Failed to reverse approval:', error);
      alert(t('managerDashboard.reverseApproval.error', {
        defaultValue: 'Failed to reverse approval: {{error}}',
        error: error instanceof Error
          ? error.message
          : t('managerDashboard.reverseApproval.unknownError', { defaultValue: 'Unknown error' }),
      }));
    }
  };

  const handleBulkApprove = () => runApprovalAction(async () => {
    const result = await bulkApproveTimeSheets(selectedTimeSheets, currentUser.user_id);
    if (showReturnedActionError(result)) {
      return;
    }
    // Shown only when the engine actually skipped a sheet (a sole approver's own sheet is approved, not skipped).
    if (result.skipped?.length) {
      toast(t('managerDashboard.errors.ownSheetSkipped', {
        defaultValue: 'Your own time sheet was skipped; another approver must approve it.',
      }));
    }
    await loadTimeSheets();
    setSelectedTimeSheets([]);
  });

  const handleViewTimeSheet = async (timeSheet: ITimeSheetApprovalView) => {
    try {
      const [timeEntries, comments] = await Promise.all([
        fetchTimeEntriesForTimeSheet(timeSheet.id),
        fetchTimeSheetComments(timeSheet.id)
      ]);
      if (showReturnedActionError(timeEntries) || showReturnedActionError(comments)) {
        return;
      }

      const timeSheetWithComments = {
        ...timeSheet,
        comments
      };

      openDrawer(
        <TimeSheetApproval
          currentUser={currentUser}
          timeSheet={timeSheetWithComments}
          timeEntries={timeEntries}
          onApprove={() => runApprovalAction(async () => {
           const result = await approveTimeSheet(timeSheet.id, currentUser.user_id);
           if (showReturnedActionError(result)) {
             return;
           }
           await loadTimeSheets();
           closeDrawer();
          })}
          onRequestChanges={() => runApprovalAction(async () => {
           const result = await requestChangesForTimeSheet(timeSheet.id, currentUser.user_id);
           if (showReturnedActionError(result)) {
             return;
           }
           await loadTimeSheets();
           closeDrawer();
          })}
          onReverseApproval={() => handleReverseApproval(timeSheet)}
        />
      );
    } catch (error) {
      console.error('Error fetching time sheet details:', error);
    }
  };


  if (!isManager) {
    return (
      <ListPage className="items-center justify-center">
        <Card className="max-w-xl w-full p-card">
          <CardHeader className="flex flex-row items-center gap-block p-0 mb-block">
            <Users className="h-6 w-6 text-[rgb(var(--color-primary-500))]" />
            <CardTitle className="text-xl">
              {t('managerDashboard.access.title', { defaultValue: 'Team lead access required' })}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-[rgb(var(--color-text-700))] mb-block">
              {t('managerDashboard.access.description', {
                defaultValue: 'To approve time sheets for your team members, you need to be a team lead.'
              })}
            </p>
            <Button id="go-to-team-settings" asChild>
              <Link href="/msp/settings?tab=teams">
                {t('managerDashboard.access.goToTeamSettings', { defaultValue: 'Go to team settings' })}
              </Link>
            </Button>
          </CardContent>
        </Card>
      </ListPage>
    );
  }

  return (
    <ListPage>
      <ListPageHeading
        title={t('managerDashboard.title', { defaultValue: 'Time sheet approvals' })}
        actions={
          <Button
            id="toggle-approved-btn"
            onClick={() => setShowApproved(!showApproved)}
            variant="outline"
          >
            {showApproved
              ? t('managerDashboard.actions.hideApproved', { defaultValue: 'Hide approved' })
              : t('managerDashboard.actions.showApproved', { defaultValue: 'Show approved' })}
          </Button>
        }
      />
      <BulkActionBar
        idPrefix="timesheet-approval-bulk-action-bar"
        count={selectedTimeSheets.length}
        selectedLabel={t('managerDashboard.bulk.actionBar.selectedCount', {
          defaultValue: '{{count}} selected',
          count: selectedTimeSheets.length,
        })}
        actions={[
          {
            id: 'approve',
            label: t('managerDashboard.actions.bulkApproveSelected', { defaultValue: 'Bulk approve selected' }),
            icon: <CheckCircle className="h-4 w-4" />,
            onClick: () => { void handleBulkApprove(); },
          },
        ]}
        onClear={() => setSelectedTimeSheets([])}
        clearLabel={t('managerDashboard.bulk.actionBar.clear', { defaultValue: 'Clear' })}
      />
      <DataTable
        id="manager-approval-timesheets"
        data={timeSheets}
        columns={[
          {
            title: t('managerDashboard.columns.select', { defaultValue: 'Select' }),
            dataIndex: 'select',
            kind: 'selection',
            sortable: false, // Non-data column, sorting disabled
            render: (_, record) => {
              const isDisabled = record.approval_status === 'CHANGES_REQUESTED'
                || record.approval_status === 'APPROVED'
                || (record.user_id === currentUser.user_id && !isSoleApprover);
              const isChecked = rangeSelect.isSelected(record.id);
              return (
                <div onClick={(e) => e.stopPropagation()}>
                  {/* Unique ID for UI reflection system */}
                  <Checkbox
                    id={`timesheet-select-${record.id}`}
                    checked={isChecked}
                    onClick={(event: MouseEvent<HTMLInputElement>) => {
                      event.stopPropagation();
                      rangeSelect.handleSelect(record.id, {
                        shiftKey: event.shiftKey,
                        selected: !isChecked,
                      });
                    }}
                    onChange={() => { /* controlled via onClick for shift-range support */ }}
                    disabled={isDisabled}
                  />
                </div>
              );
            }
          },
          {
            title: t('managerDashboard.columns.employee', { defaultValue: 'Employee' }),
            dataIndex: 'employee_name',
            kind: 'name',
          },
          {
            title: t('managerDashboard.columns.period', { defaultValue: 'Period' }),
            // Use dot notation to access nested start_date for proper date sorting.
            // DataTable's getNestedValue() handles dot notation, and caseInsensitiveSort()
            // parses ISO-8601 date strings for accurate chronological sorting.
            // The render function displays both start and end dates from the full record.
            dataIndex: 'time_period.start_date',
            kind: 'text',
            keep: 1,
            render: (_, record) => (
              <>
                {record.time_period?.start_date ? formatDate(parseISO(record.time_period.start_date), { dateStyle: 'medium' }) : t('common.fallbacks.na', { defaultValue: 'N/A' })} -{' '}
                {record.time_period?.end_date ? formatDate(parseISO(record.time_period.end_date), { dateStyle: 'medium' }) : t('common.fallbacks.na', { defaultValue: 'N/A' })}
              </>
            )
          },
          {
            title: t('managerDashboard.columns.status', { defaultValue: 'Status' }),
            dataIndex: 'approval_status',
            keep: 2,
            kind: 'status',
            // Badge variants align with TimeSheetApproval.tsx statusConfig
            render: (status) => {
              const badgeMap: Record<string, { variant: 'secondary' | 'success' | 'warning' | 'outline'; label: string }> = {
                SUBMITTED: { variant: 'secondary', label: t('common.states.submitted', { defaultValue: 'Submitted' }) },
                APPROVED: { variant: 'success', label: t('common.states.approved', { defaultValue: 'Approved' }) },
                CHANGES_REQUESTED: { variant: 'warning', label: t('common.states.changesRequested', { defaultValue: 'Changes requested' }) },
              };
              const config = badgeMap[status] ?? { variant: 'outline' as const, label: t('common.states.unknown', { defaultValue: 'Unknown' }) };
              return <Badge variant={config.variant} className="py-1">{config.label}</Badge>;
            }
          },
          {
            title: t('managerDashboard.columns.actions', { defaultValue: 'Actions' }),
            dataIndex: 'actions',
            kind: 'actions',
            // Row buttons cannot end in "…": wide enough for them in every language.
            minWidth: '250px',
            sortable: false, // Non-data column, sorting disabled
            render: (_, record) => (
              <div className="flex gap-toolbar">
                {/* Unique IDs for UI reflection system */}
                <Button
                  id={`view-timesheet-${record.id}-btn`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleViewTimeSheet(record);
                  }}
                  variant="soft"
                >
                  {t('common.actions.view', { defaultValue: 'View' })}
                </Button>
                {record.approval_status === 'APPROVED' && (
                  <Button
                    id={`reverse-approval-${record.id}-btn`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleReverseApproval(record);
                    }}
                    variant="destructive"
                  >
                    {t('managerDashboard.actions.reverse', { defaultValue: 'Reverse' })}
                  </Button>
                )}
              </div>
            )
          }
        ]}
        onRowClick={(row: ITimeSheetApprovalView) => handleViewTimeSheet(row)}
        rowClassName={(row: ITimeSheetApprovalView) =>
          row.approval_status === 'APPROVED'
            ? 'bg-table-status-approved'
            : row.approval_status === 'CHANGES_REQUESTED'
              ? 'bg-table-status-warning'
              : ''
        }
        pagination={true}
        currentPage={currentPage}
        onPageChange={setCurrentPage}
        pageSize={pageSize}
        onItemsPerPageChange={(newSize) => { setPageSize(newSize); setCurrentPage(1); }}
      />

      <ConfirmationDialog
        id="reverse-approval-confirmation"
        isOpen={reverseConfirmOpen}
        onClose={() => {
          setReverseConfirmOpen(false);
          setTimeSheetToReverse(null);
        }}
        onConfirm={confirmReverseApproval}
        title={t('common.actions.reverseApproval', { defaultValue: 'Reverse approval' })}
        message={timeSheetToReverse?.employee_name
          ? t('managerDashboard.reverseApproval.confirmNamed', {
              defaultValue: 'Are you sure you want to reverse the approval of this time sheet for {{name}}?',
              name: timeSheetToReverse.employee_name,
            })
          : t('managerDashboard.reverseApproval.confirm', { defaultValue: 'Are you sure you want to reverse the approval of this time sheet?' })}
        confirmLabel={t('common.actions.reverseApproval', { defaultValue: 'Reverse approval' })}
        cancelLabel={t('common:actions.cancel', { defaultValue: 'Cancel' })}
      />
    </ListPage>
  );
}
