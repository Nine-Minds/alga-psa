'use client';

import { useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { IProjectPhase } from '@alga-psa/types';
import { AlertTriangle, Pencil, Trash2, GripVertical, CheckCircle2, RotateCcw } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { SearchableSelect } from '@alga-psa/ui/components/SearchableSelect';
import { Badge } from '@alga-psa/ui/components/Badge';
import {
  ProjectTaskStatusSettings,
  type ProjectTaskStatusSettingsHandle,
} from './settings/projects/ProjectTaskStatusSettings';
import { PhaseStatusScopeChip } from './status-columns';
import { phaseBadgeClasses, timeEntryServiceChoices, type PhaseBillingBadge, type TimeEntryServiceChoice } from '@alga-psa/core';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import styles from './ProjectDetail.module.css';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';

interface PhaseListItemProps {
  viewMode: 'kanban' | 'list' | 'billing';
  phase: IProjectPhase;
  projectId: string;
  isSelected: boolean;
  isEditing: boolean;
  isAnimating: boolean;
  editingName: string;
  editingDescription: string | null;
  editingStartDate?: Date;
  editingEndDate?: Date;
  editingServiceId?: string | null;
  /** Service catalog for the phase-level default picker; loaded once by the list. */
  services?: TimeEntryServiceChoice[];
  taskCount?: number;
  onSelect: (phase: IProjectPhase) => void;
  onEdit: (phase: IProjectPhase) => void;
  onSave: (phase: IProjectPhase) => void;
  onCancel: () => void;
  onDelete: (phase: IProjectPhase) => void;
  onNameChange: (name: string) => void;
  onDescriptionChange: (description: string | null) => void;
  onStartDateChange?: (date: Date | undefined) => void;
  onEndDateChange?: (date: Date | undefined) => void;
  onServiceChange?: (serviceId: string | null) => void;
  taskDraggingOverPhaseId?: string | null;
  onDragOver: (e: React.DragEvent, phaseId: string, dropPosition: 'before' | 'after' | '', isOverPhaseItemBody?: boolean) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent, phase: IProjectPhase, beforePhaseId: string | null, afterPhaseId: string | null) => void;
  onDragStart: (e: React.DragEvent, phaseId: string) => void;
  onDragEnd: (e: React.DragEvent) => void;
  onStatusesChanged?: () => void;
  phases: IProjectPhase[];
  /** Billing badge for a phase linked to schedule entries (F136). */
  billingBadge?: PhaseBillingBadge;
  /** Whether the current user can mark phases complete / reopen them (F137). */
  canCompletePhase?: boolean;
  /** True when every task in the phase is in a closed status (F138 nudge). */
  allTasksClosed?: boolean;
  onMarkComplete?: (phase: IProjectPhase) => void;
  onReopen?: (phase: IProjectPhase) => void;
  /**
   * Phase-scoped status column count (0 = inherits project defaults). Resolved
   * once for the whole project so the inheritance chip can show in display
   * mode without a per-phase round trip.
   */
  customStatusCount?: number | null;
}

export const PhaseListItem: React.FC<PhaseListItemProps> = ({
  viewMode,
  phase,
  projectId,
  isSelected,
  isEditing,
  isAnimating,
  editingName,
  editingDescription,
  editingStartDate,
  editingEndDate,
  editingServiceId,
  services = [],
  taskCount,
  onSelect,
  onEdit,
  onSave,
  onCancel,
  onDelete,
  onNameChange,
  onDescriptionChange,
  onStartDateChange,
  onEndDateChange,
  onServiceChange,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragStart,
  onDragEnd,
  onStatusesChanged,
  phases,
  taskDraggingOverPhaseId,
  billingBadge,
  canCompletePhase,
  allTasksClosed,
  onMarkComplete,
  onReopen,
  customStatusCount,
}) => {
  const { t } = useTranslation('features/projects');
  const projectSource = useProjectDataSource();
  // A non-native source admits no phase edits, deletes, completion or moves.
  const phaseStructureLocked = projectSource.kind !== 'native' || projectSource.screen.readOnly;
  const phaseMovesLocked = phaseStructureLocked || projectSource.screen.hidePhaseMoves;
  // toLocaleDateString() with no locale follows the browser, not the app.
  const { formatDate } = useFormatters();
  const { money, symbol } = useCurrencyFormat();
  const isBillingView = viewMode === 'billing';
  const effectiveIsEditing = isEditing && !isBillingView;
  const isCompleted = Boolean(phase.completed_at);
  const showCompletionNudge = !isBillingView && !isCompleted && Boolean(allTasksClosed) && (taskCount ?? 0) > 0;
  const showStatusScopeChip = !isBillingView && customStatusCount !== undefined && customStatusCount !== null;
  const phaseServiceName = phase.service_id
    ? services.find((service) => service.service_id === phase.service_id)?.service_name ?? null
    : null;
  const [isDragging, setIsDragging] = useState(false);
  const [showStatusDialog, setShowStatusDialog] = useState(false);
  // The status editor stages scope/order edits; this dialog's Save writes them.
  const statusSettingsRef = useRef<ProjectTaskStatusSettingsHandle>(null);
  const [statusChangesPending, setStatusChangesPending] = useState(false);
  const [isSavingStatuses, setIsSavingStatuses] = useState(false);
  const itemRef = useRef<HTMLLIElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLTextAreaElement>(null);

  const closeStatusDialog = () => {
    setShowStatusDialog(false);
    setStatusChangesPending(false);
    onStatusesChanged?.();
  };

  const saveStatusDialog = async () => {
    setIsSavingStatuses(true);
    try {
      const committed = await statusSettingsRef.current?.commitPendingChanges();
      if (committed === false) return;
      closeStatusDialog();
    } finally {
      setIsSavingStatuses(false);
    }
  };

  // Auto-scroll the editing form into view when editing starts
  useEffect(() => {
    if (effectiveIsEditing && itemRef.current) {
      const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      requestAnimationFrame(() => {
        const target = actionsRef.current ?? itemRef.current;
        target?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion ? 'auto' : 'smooth' });

        try { nameInputRef.current?.focus({ preventScroll: true }); }
        catch { nameInputRef.current?.focus(); }
      });
    }
  }, [effectiveIsEditing]);

  const handleDragStart = (e: React.DragEvent) => {
    setIsDragging(true);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', phase.phase_id);
    e.dataTransfer.setData('application/json', JSON.stringify({ type: 'phase', phaseId: phase.phase_id }));
    onDragStart(e, phase.phase_id);
  };

  const handleDragEnd = (e: React.DragEvent) => {
    setIsDragging(false);
    onDragEnd(e);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    
    if (!itemRef.current) return;
    
    const rect = itemRef.current.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const height = rect.height;
    const dropZoneThreshold = height * 0.25; // 25% top/bottom for before/after

    const isPhaseBeingDragged = e.dataTransfer.types.includes('application/json');

    if (isPhaseBeingDragged) {
      if (y < dropZoneThreshold) {
        onDragOver(e, phase.phase_id, 'before', false);
      } else if (y > height - dropZoneThreshold) {
        onDragOver(e, phase.phase_id, 'after', false);
      } else {
        // Dragging a phase over the middle of another phase item
        onDragOver(e, phase.phase_id, '', true); // Indicate it's over the body
      }
    } else {
      // Task is being dragged over this phase item
      onDragOver(e, phase.phase_id, '', true); // Indicate it's over the body
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    // Only clear if we're leaving the entire element
    if (e.currentTarget === e.target) {
      onDragLeave();
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const draggedPhaseId = e.dataTransfer.getData('text/plain');

    if (draggedPhaseId === phase.phase_id) {
      return; // Can't drop on itself
    }
    
    // Get the drop position from the event
    if (!itemRef.current) return;
    
    const rect = itemRef.current.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const height = rect.height;
    const isDropBefore = y < height / 2;
    
    // Sort phases to find positions
    const sortedPhases = [...phases].sort((a, b) => {
      // Handle cases where one or both might be missing order_key
      const aKey = a.order_key || 'zzz'; // Put phases without order_key at the end
      const bKey = b.order_key || 'zzz';
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    });
    
    const targetIndex = sortedPhases.findIndex(p => p.phase_id === phase.phase_id);
    let beforePhaseId: string | null = null;
    let afterPhaseId: string | null = null;
    
    if (targetIndex !== -1) {
      if (isDropBefore) {
        // Dropping before the target phase
        // Find the phase that will be before our dropped phase
        let searchIndex = targetIndex - 1;
        while (searchIndex >= 0) {
          if (sortedPhases[searchIndex].phase_id !== draggedPhaseId) {
            beforePhaseId = sortedPhases[searchIndex].phase_id;
            break;
          }
          searchIndex--;
        }
        
        // The target phase will be after our dropped phase
        if (phase.phase_id !== draggedPhaseId) {
          afterPhaseId = phase.phase_id;
        } else {
          // If dropping on itself, find the next phase
          let nextIndex = targetIndex + 1;
          while (nextIndex < sortedPhases.length) {
            if (sortedPhases[nextIndex].phase_id !== draggedPhaseId) {
              afterPhaseId = sortedPhases[nextIndex].phase_id;
              break;
            }
            nextIndex++;
          }
        }
      } else {
        // Dropping after the target phase
        // The target phase will be before our dropped phase
        if (phase.phase_id !== draggedPhaseId) {
          beforePhaseId = phase.phase_id;
        } else {
          // If dropping on itself, find the previous phase
          let prevIndex = targetIndex - 1;
          while (prevIndex >= 0) {
            if (sortedPhases[prevIndex].phase_id !== draggedPhaseId) {
              beforePhaseId = sortedPhases[prevIndex].phase_id;
              break;
            }
            prevIndex--;
          }
        }
        
        // Find the phase that will be after our dropped phase
        let searchIndex = targetIndex + 1;
        while (searchIndex < sortedPhases.length) {
          if (sortedPhases[searchIndex].phase_id !== draggedPhaseId) {
            afterPhaseId = sortedPhases[searchIndex].phase_id;
            break;
          }
          searchIndex++;
        }
      }
    }
    
    onDrop(e, phase, beforePhaseId, afterPhaseId);
  };

  return (
    <li
      ref={itemRef}
      draggable={!isBillingView && !effectiveIsEditing && !phaseMovesLocked}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      className={`relative flex items-center justify-between px-inset-x py-list-row rounded-md cursor-pointer group
        ${isSelected ? 'bg-[rgb(var(--color-primary-50))] dark:bg-[rgb(var(--color-primary-500)/0.1)]' : 'hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]'}
        ${isDragging ? styles.dragging + ' opacity-50 scale-95' : ''}
        ${isAnimating ? styles.entering : ''}
        ${taskDraggingOverPhaseId === phase.phase_id ? styles.taskDragOver : ''}
        ${styles.phaseItem}
      `}
      onClick={() => {
        if (!effectiveIsEditing) {
          onSelect(phase);
        }
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {effectiveIsEditing ? (
        <div className="flex flex-col w-full gap-field">
          <div className="flex-1 min-w-0 space-y-field">
            {/* Phase Name Input */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-label">{t('phases.phaseName')}</label>
              <TextArea
                ref={nameInputRef}
                value={editingName}
                onChange={(e) => onNameChange(e.target.value)}
                className="w-full border border-gray-200 rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent resize-none"
                onClick={(e) => e.stopPropagation()}
              />
            </div>
            {/* Description Input */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-label">{t('phases.phaseDescription')}</label>
              <TextArea
                value={editingDescription ?? ''}
                onChange={(e) => onDescriptionChange(e.target.value || null)}
                className="w-full border border-gray-200 rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent resize-none"
                placeholder={t('phases.descriptionPlaceholder')}
                onClick={(e) => e.stopPropagation()}
                rows={2}
              />
            </div>
            {/* Start Date Input */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-label">{t('phases.startDate')}</label>
              <DatePicker
                value={editingStartDate}
                onChange={(date: Date | undefined) => onStartDateChange?.(date)}
                label={t('phases.startDate')}
                className="w-full"
                clearable={true}
              />
            </div>
            {/* End Date Input */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-label">{t('phases.endDate')}</label>
              <DatePicker
                value={editingEndDate}
                onChange={(date: Date | undefined) => onEndDateChange?.(date)}
                label={t('phases.endDate')}
                className="w-full"
                clearable={true}
              />
            </div>
            {/* Default service for time entries logged against this phase's tasks */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-label">{t('phases.serviceLabel')}</label>
              <SearchableSelect
                id={`phase-service-select-${phase.phase_id}`}
                value={editingServiceId || ''}
                onChange={(value) => onServiceChange?.(value || null)}
                options={[
                  { value: '', label: t('phases.noService') },
                  ...timeEntryServiceChoices(services, editingServiceId).map((service) => ({
                    value: service.service_id,
                    label: service.service_name,
                  })),
                ]}
                placeholder={t('phases.servicePlaceholder')}
                className="w-full"
                dropdownMode="overlay"
              />
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-help">{t('phases.serviceHelp')}</p>
            </div>
            {/* Status columns indicator */}
            <div className="flex items-center justify-between mt-head pt-line border-t border-gray-100 dark:border-gray-700">
              <PhaseStatusScopeChip
                customStatusCount={customStatusCount}
                id={`phase-status-scope-edit-${phase.phase_id}`}
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowStatusDialog(true);
                }}
                className="text-xs text-primary hover:underline shrink-0"
                id={`configure-phase-statuses-${phase.phase_id}`}
              >
                {t('phases.configureStatuses')}
              </button>
            </div>
            <div ref={actionsRef} className={styles.phaseEditActions}>
              <div className="flex flex-wrap items-center gap-toolbar">
                <Button
                  id={`cancel-edit-phase-${phase.phase_id}`}
                  variant="outline"
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCancel();
                  }}
                  title={t('phases.cancelEditing')}
                >
                  {t('phases.cancel')}
                </Button>
                <Button
                  id={`save-edit-phase-${phase.phase_id}`}
                  variant="default"
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSave(phase);
                  }}
                  title={t('common:actions.saveChanges')}
                >
                  {t('common:actions.save')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* Drag Handle — absolutely positioned so it doesn't consume layout space */}
          {!isBillingView && (
            <div className="absolute -left-3 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 transition-opacity cursor-grab">
              <GripVertical className="w-4 h-4 text-gray-400 dark:text-gray-500" />
            </div>
          )}
          {/* Display View */}
          <div className="flex flex-col w-full min-w-0">
            <div className="flex items-start justify-between gap-toolbar">
              <span
                className="text-lg font-bold text-gray-900 dark:text-gray-100 min-w-0 break-words line-clamp-3"
                title={phase.phase_name}
              >
                {phase.phase_name}
              </span>
              <div className="flex shrink-0 items-center gap-toolbar">
                {isBillingView && billingBadge && (
                  <Tooltip content={billingBadge.overdue ? (
                    <div className="space-y-fact">
                      <div>{money(billingBadge.amountCents, billingBadge.currency ?? undefined)}</div>
                      <div>{t(
                        'billing.schedule.phaseOverdue',
                        'Phase end date has passed — mark the phase complete to make this entry ready',
                      )}</div>
                    </div>
                  ) : money(billingBadge.amountCents, billingBadge.currency ?? undefined)}>
                    <Badge size="sm"
                      className={`border-transparent ${phaseBadgeClasses(billingBadge.status)} ${billingBadge.overdue ? 'ring-2 ring-amber-500/70 dark:ring-amber-400/70' : ''}`}
                      aria-label={t('billing.phaseBadge.label', 'Billing milestone')}
                    >
                      {symbol(billingBadge.currency ?? undefined)}
                      {billingBadge.overdue && <AlertTriangle className="h-3 w-3" />}
                    </Badge>
                  </Tooltip>
                )}
                {isCompleted && (
                  <Tooltip content={t('phases.completedOn', 'Completed {{date}}', { date: formatDate(new Date(phase.completed_at as string), { dateStyle: 'medium' }) })}>
                    <CheckCircle2 className="h-4 w-4 text-green-500" />
                  </Tooltip>
                )}
                <Badge className="chip-primary border-transparent">
                  {t('phases.taskCount', { count: taskCount ?? 0 })}
                </Badge>
              </div>
            </div>
            {/* Own row: the 250px phase panel has no width to spare beside the name */}
            {showStatusScopeChip && (
              <div className="mt-fact flex min-w-0 flex-wrap items-center gap-toolbar">
                <PhaseStatusScopeChip
                  customStatusCount={customStatusCount}
                  id={`phase-status-scope-${phase.phase_id}`}
                />
              </div>
            )}
            {showCompletionNudge && (
              <button
                type="button"
                id={`phase-complete-nudge-${phase.phase_id}`}
                onClick={(e) => { e.stopPropagation(); onMarkComplete?.(phase); }}
                disabled={!canCompletePhase || phaseStructureLocked}
                className="mt-fact inline-flex w-fit items-center gap-toolbar rounded-full bg-amber-50 px-inset-x py-title text-[11px] font-semibold text-amber-700 hover:bg-amber-100 disabled:cursor-default disabled:hover:bg-amber-50 dark:bg-amber-500/10 dark:text-amber-300"
              >
                <CheckCircle2 className="h-3 w-3" />
                {t('phases.allTasksClosedNudge', 'All tasks done — mark complete?')}
              </button>
            )}
            {phase.description && (
              <span className="text-sm text-gray-600 dark:text-gray-400 mt-help">{phase.description}</span>
            )}
            <div className="mt-fact text-xs text-gray-500 dark:text-gray-400 space-y-fact">
              <div>
                {t('phases.startLabel')}: {phase.start_date
                  ? formatDate(new Date(phase.start_date), { dateStyle: 'medium' })
                  : t('phases.notSet')}
              </div>
              <div>
                {t('phases.dueLabel')}: {phase.end_date
                  ? formatDate(new Date(phase.end_date), { dateStyle: 'medium' })
                  : t('phases.notSet')}
              </div>
              {phase.service_id && (
                <div>
                  {t('phases.serviceDisplayLabel')}: {phaseServiceName ?? t('phases.notSet')}
                </div>
              )}
            </div>
          </div>
          {/* Hover Action Buttons — absolutely positioned so they don't consume layout space */}
          {!isBillingView && !phaseStructureLocked && (
            <div className="absolute right-2 bottom-2 flex gap-toolbar opacity-0 group-hover:opacity-100 bg-inherit rounded">
              {canCompletePhase && (isCompleted ? (
                <Button
                  id={`reopen-phase-${phase.phase_id}`}
                  onClick={(e) => { e.stopPropagation(); onReopen?.(phase); }}
                  variant="ghost"
                  size="icon-xs"
                  title={t('phases.reopenPhase', 'Reopen phase')}
                >
                  <RotateCcw className="w-3 h-3" />
                </Button>
              ) : (
                <Button
                  id={`complete-phase-${phase.phase_id}`}
                  onClick={(e) => { e.stopPropagation(); onMarkComplete?.(phase); }}
                  variant="ghost"
                  size="icon-xs"
                  className="text-green-600"
                  title={t('phases.markComplete', 'Mark complete')}
                >
                  <CheckCircle2 className="w-3 h-3" />
                </Button>
              ))}
              <Button
                id={`edit-phase-${phase.phase_id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onEdit(phase);
                }}
                variant="ghost"
                size="icon-xs"
                title={t('phases.editPhase')}
              >
                <Pencil className="w-3 h-3" />
              </Button>
              <Button
                id={`delete-phase-${phase.phase_id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(phase);
                }}
                variant="ghost"
                size="icon-xs"
                className="text-destructive"
                title={t('phases.deletePhase')}
              >
                <Trash2 className="w-3 h-3" />
              </Button>
            </div>
          )}
        </>
      )}

      {!isBillingView && showStatusDialog && (
        <Dialog
          isOpen
          onClose={closeStatusDialog}
          title={`${t('settings.statuses.project.title')} — ${phase.phase_name}`}
        >
          <ProjectTaskStatusSettings
            ref={statusSettingsRef}
            projectId={projectId}
            initialPhaseId={phase.phase_id}
            onPendingChangesChange={setStatusChangesPending}
          />
          <DialogFooter>
            {statusChangesPending && (
              <Button
                id={`cancel-phase-statuses-dialog-${phase.phase_id}`}
                variant="outline"
                disabled={isSavingStatuses}
                onClick={(e) => {
                  e.stopPropagation();
                  closeStatusDialog();
                }}
              >
                {t('common:actions.cancel', { defaultValue: 'Cancel' })}
              </Button>
            )}
            <Button
              id={`close-phase-statuses-dialog-${phase.phase_id}`}
              disabled={isSavingStatuses}
              onClick={(e) => {
                e.stopPropagation();
                void saveStatusDialog();
              }}
            >
              {statusChangesPending
                ? t('common:actions.saveChanges')
                : t('common:actions.done', { defaultValue: 'Done' })}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </li>
  );
};

export default PhaseListItem;
