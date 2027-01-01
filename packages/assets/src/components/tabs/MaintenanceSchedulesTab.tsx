import React, { useState } from 'react';
import { describeMaintenanceCadence } from '../../lib/maintenanceCadence';
import useSWR from 'swr';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { Button } from '@alga-psa/ui/components/Button';
import { CalendarPlus, CheckCircle2, Pause, Pencil, Trash2 } from 'lucide-react';
import { completeOccurrence, getAssetMaintenanceReport, getAssetMaintenanceSchedules, deleteMaintenanceSchedule, listMaintenanceOccurrences, setSchedulePaused } from '../../actions/assetActions';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { formatCalendarDate } from '@alga-psa/core';
import { cn } from '@alga-psa/ui';
import { CreateMaintenanceScheduleDialog } from './CreateMaintenanceScheduleDialog';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import type { AssetMaintenanceOccurrence, AssetMaintenanceSchedule } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { MaintenanceCompletionDialog, type MaintenanceCompletionValues } from '../MaintenanceCompletionDialog';

interface MaintenanceSchedulesTabProps {
  assetId: string;
}

export const MaintenanceSchedulesTab: React.FC<MaintenanceSchedulesTabProps> = ({ assetId }) => {
  const { t } = useTranslation('msp/assets');
  const [showDialog, setShowDialog] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<AssetMaintenanceSchedule | null>(null);
  const [deletingSchedule, setDeletingSchedule] = useState<AssetMaintenanceSchedule | null>(null);
  const [completionTarget, setCompletionTarget] = useState<{ schedule: AssetMaintenanceSchedule; occurrence: AssetMaintenanceOccurrence } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const { data: report, isLoading, mutate } = useSWR(
    assetId ? ['asset', assetId, 'maintenance'] : null,
    ([, id]) => getAssetMaintenanceReport(id).then(unwrapAssetActionResult)
  );
  const { data: schedules, mutate: mutateSchedules } = useSWR(
    assetId ? ['asset', assetId, 'maintenance-schedules'] : null,
    ([, id]) => getAssetMaintenanceSchedules(id).then(unwrapAssetActionResult)
  );

  const handleDelete = async () => {
    if (!deletingSchedule) return;
    
    setIsDeleting(true);
    try {
      unwrapAssetActionResult(await deleteMaintenanceSchedule(deletingSchedule.schedule_id));
      mutate();
      mutateSchedules();
      setDeletingSchedule(null);
    } catch (error) {
      console.error('Error deleting schedule:', error);
      alert(t('maintenanceSchedulesTab.errors.deleteFailed', {
        defaultValue: 'Failed to delete maintenance schedule'
      }));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleComplete = async (schedule: AssetMaintenanceSchedule) => {
    try {
      const result = unwrapAssetActionResult(await listMaintenanceOccurrences({ asset_id: assetId, status: ['open'], limit: 100 }));
      const occurrence = result.occurrences.find((item) => item.schedule_id === schedule.schedule_id);
      if (!occurrence) throw new Error(t('maintenanceSchedulesTab.errors.noOpenOccurrence', { defaultValue: 'No open maintenance occurrence found for this schedule' }));
      setCompletionTarget({ schedule, occurrence });
    } catch (error) {
      alert(error instanceof Error ? error.message : t('maintenanceSchedulesTab.errors.completeFailed', { defaultValue: 'Failed to complete maintenance' }));
    }
  };

  const completeOccurrenceFromDialog = async ({ performedDate, notes, maintenanceData }: MaintenanceCompletionValues) => {
    if (!completionTarget) return;
    await unwrapAssetActionResult(await completeOccurrence({ occurrence_id: completionTarget.occurrence.occurrence_id, asset_id: assetId, performed_at: performedDate, notes, maintenance_data: maintenanceData }));
    setCompletionTarget(null);
    mutate();
    mutateSchedules();
  };

  if (isLoading) {
    return <Card className="h-64 animate-pulse skeleton-fill" />;
  }
  
  return (
    <>
      <div className="flex flex-col gap-block">
         <div className="flex flex-col sm:flex-row gap-block">
            <Card className="p-card flex-1">
              <div className="flex flex-col gap-fact">
                <span className="text-xs text-[rgb(var(--color-text-400))] uppercase font-bold tracking-wider">
                  {t('maintenanceSchedulesTab.summary.complianceRate', { defaultValue: 'Compliance rate' })}
                </span>
                <span className={cn(
                  "text-2xl font-bold",
                  report?.compliance_rate && report.compliance_rate >= 90 ? 'text-[rgb(var(--badge-success-text))]' : 'text-[rgb(var(--badge-warning-text))]'
                )}>
                  {report?.compliance_rate?.toFixed(1) || 100}%
                </span>
              </div>
            </Card>
            <Card className="p-card flex-1">
              <div className="flex flex-col gap-fact">
                <span className="text-xs text-[rgb(var(--color-text-400))] uppercase font-bold tracking-wider">
                  {t('maintenanceSchedulesTab.summary.nextMaintenance', { defaultValue: 'Next maintenance' })}
                </span>
                <span className="text-xl font-medium text-[rgb(var(--color-text-900))]">
                  {report?.next_maintenance 
                    ? formatCalendarDate(report.next_maintenance)
                    : t('maintenanceSchedulesTab.summary.noneScheduled', { defaultValue: 'None scheduled' })}
                </span>
              </div>
            </Card>
         </div>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-base font-semibold">
              {t('maintenanceSchedulesTab.title', { defaultValue: 'Maintenance schedules' })}
            </CardTitle>
            <Button 
              id="schedule-maintenance-btn" 
              size="xs" 
              className="flex items-center gap-toolbar"
              onClick={() => setShowDialog(true)}
            >
              <CalendarPlus size={16} />
              {t('maintenanceSchedulesTab.actions.scheduleMaintenance', {
                defaultValue: 'Schedule maintenance'
              })}
            </Button>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('maintenanceSchedulesTab.table.scheduleName', { defaultValue: 'Schedule name' })}</TableHead>
                    <TableHead>{t('maintenanceSchedulesTab.table.type', { defaultValue: 'Type' })}</TableHead>
                    <TableHead>{t('maintenanceSchedulesTab.table.frequency', { defaultValue: 'Frequency' })}</TableHead>
                    <TableHead>{t('maintenanceSchedulesTab.table.nextMaintenance', { defaultValue: 'Next maintenance' })}</TableHead>
                    <TableHead>{t('maintenanceSchedulesTab.table.lastMaintenance', { defaultValue: 'Last maintenance' })}</TableHead>
                    <TableHead>{t('maintenanceSchedulesTab.table.status', { defaultValue: 'Status' })}</TableHead>
                    <TableHead>{t('maintenanceSchedulesTab.table.actions', { defaultValue: 'Actions' })}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {schedules && schedules.length > 0 ? (
                    schedules.map((schedule) => (
                      <TableRow key={schedule.schedule_id}>
                        <TableCell className="font-medium text-[rgb(var(--color-text-900))]">
                          {schedule.schedule_name}
                        </TableCell>
                        <TableCell className="text-[rgb(var(--color-text-500))]">
                          {t(`maintenanceSchedulesTab.types.${schedule.maintenance_type}`, {
                            defaultValue: schedule.maintenance_type.replace(/^./, (letter) => letter.toUpperCase())
                          })}
                        </TableCell>
                        <TableCell className="text-[rgb(var(--color-text-500))]">
                          {describeMaintenanceCadence(t, schedule.frequency, schedule.frequency_interval, schedule.schedule_config)}
                        </TableCell>
                        <TableCell className="text-[rgb(var(--color-text-900))]">
                          {schedule.next_maintenance 
                            ? formatCalendarDate(schedule.next_maintenance)
                            : '-'}
                        </TableCell>
                        <TableCell className="text-[rgb(var(--color-text-500))]">
                          {schedule.last_maintenance 
                            ? formatCalendarDate(schedule.last_maintenance)
                            : '-'}
                        </TableCell>
                        <TableCell>
                          <Badge variant={schedule.is_active ? 'success' : 'secondary'}>
                            {schedule.is_active
                              ? t('maintenanceSchedulesTab.status.active', { defaultValue: 'Active' })
                              : t('maintenanceSchedulesTab.status.inactive', { defaultValue: 'Inactive' })}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-toolbar">
                            {schedule.is_active && <Button id={`complete-maintenance-schedule-${schedule.schedule_id}`} variant="ghost" size="xs" onClick={() => handleComplete(schedule)} className="h-control w-control p-0" title={t('maintenanceCommandCenter.actions.complete', { defaultValue: 'Complete maintenance' })}><CheckCircle2 size={16} /></Button>}
                            <Button id={`pause-maintenance-schedule-${schedule.schedule_id}`} variant="ghost" size="xs" onClick={async () => { await unwrapAssetActionResult(await setSchedulePaused(schedule.schedule_id, schedule.is_active)); mutate(); mutateSchedules(); }} className="h-control w-control p-0" title={schedule.is_active ? t('maintenanceSchedulesTab.actions.pause', { defaultValue: 'Pause maintenance plan' }) : t('maintenanceSchedulesTab.actions.reactivate', { defaultValue: 'Reactivate maintenance plan' })}><Pause size={16} /></Button>
                            <Button
                              id={`edit-maintenance-schedule-${schedule.schedule_id}`}
                              variant="ghost"
                              size="xs"
                              onClick={() => setEditingSchedule(schedule)}
                              className="h-control w-control p-0"
                            >
                              <Pencil size={16} />
                            </Button>
                            <Button
                              id={`delete-maintenance-schedule-${schedule.schedule_id}`}
                              variant="ghost"
                              size="xs"
                              onClick={() => setDeletingSchedule(schedule)}
                              className="h-control w-control p-0 text-destructive hover:text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 size={16} />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  ) : (
                    <TableRow>
                      <TableCell colSpan={7} className="h-24 text-center text-[rgb(var(--color-text-400))]">
                        {t('maintenanceSchedulesTab.empty.schedules', {
                          defaultValue: 'No maintenance schedules found. Click "Schedule maintenance" to create one.'
                        })}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-base font-semibold">
              {t('maintenanceSchedulesTab.history.title', { defaultValue: 'Maintenance history' })}
            </CardTitle>
          </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('maintenanceSchedulesTab.history.performedAt', { defaultValue: 'Performed at' })}</TableHead>
                  <TableHead>{t('maintenanceSchedulesTab.history.performedBy', { defaultValue: 'Performed by' })}</TableHead>
                  <TableHead>{t('maintenanceSchedulesTab.history.notes', { defaultValue: 'Notes' })}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {report?.maintenance_history && report.maintenance_history.length > 0 ? (
                  report.maintenance_history.map((record) => (
                    <TableRow key={record.history_id}>
                      <TableCell className="text-[rgb(var(--color-text-900))]">
                        {formatCalendarDate(record.performed_at)}
                      </TableCell>
                      <TableCell className="text-[rgb(var(--color-text-900))]">{record.performed_by_name || record.performed_by}</TableCell>
                      <TableCell className="text-[rgb(var(--color-text-500))]">{record.notes || '-'}</TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={3} className="h-24 text-center text-[rgb(var(--color-text-400))]">
                      {t('maintenanceSchedulesTab.history.empty', {
                        defaultValue: 'No maintenance history recorded.'
                      })}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>

      <CreateMaintenanceScheduleDialog
        isOpen={showDialog}
        onClose={() => setShowDialog(false)}
        assetId={assetId}
        schedule={undefined}
        onSuccess={() => {
          mutate(); // Refresh the maintenance report
          mutateSchedules(); // Refresh the schedules list
        }}
        />
        <MaintenanceCompletionDialog
          occurrence={completionTarget ? { ...completionTarget.occurrence, schedule_config: completionTarget.schedule.schedule_config } : null}
          isOpen={Boolean(completionTarget)}
          onClose={() => setCompletionTarget(null)}
          onComplete={completeOccurrenceFromDialog}
          idPrefix="asset-maintenance"
        />

    <CreateMaintenanceScheduleDialog
      isOpen={!!editingSchedule}
      onClose={() => setEditingSchedule(null)}
      assetId={assetId}
      schedule={editingSchedule || undefined}
      onSuccess={() => {
        mutate(); // Refresh the maintenance report
        mutateSchedules(); // Refresh the schedules list
        setEditingSchedule(null);
      }}
    />

    <ConfirmationDialog
      isOpen={!!deletingSchedule}
      onClose={() => setDeletingSchedule(null)}
      onConfirm={handleDelete}
      title={t('maintenanceSchedulesTab.dialog.delete.title', {
        defaultValue: 'Delete maintenance schedule'
      })}
      message={t('maintenanceSchedulesTab.dialog.delete.message', {
        defaultValue: 'Are you sure you want to delete "{{name}}"? This action cannot be undone.',
        name: deletingSchedule?.schedule_name ?? ''
      })}
      confirmLabel={t('common.actions.delete', { defaultValue: 'Delete' })}
      cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
      isConfirming={isDeleting}
      id="delete-maintenance-schedule-dialog"
    />
    </>
  );
};
