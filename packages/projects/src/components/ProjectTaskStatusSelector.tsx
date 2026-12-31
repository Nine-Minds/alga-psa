'use client';

import { useState, useEffect } from 'react';
import type { IStatus } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { ChevronUp, ChevronDown, X, ChevronRight, Circle } from 'lucide-react';
import { QuickAddStatus } from '@alga-psa/ui/components/QuickAddStatus';
import { Badge } from '@alga-psa/ui/components/Badge';
import { createTenantProjectStatus } from '../actions/projectTaskStatusActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from 'react-i18next';

interface ProjectTaskStatusSelectorProps {
  availableStatuses: IStatus[];
  selectedStatuses: Array<{ status_id: string; display_order: number; phase_id?: string }>;
  onChange: (statuses: Array<{ status_id: string; display_order: number; phase_id?: string }>) => void;
  phaseId?: string | null;
  onStatusCreated?: (status: IStatus) => void;
  error?: string;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export function ProjectTaskStatusSelector({
  availableStatuses,
  selectedStatuses,
  onChange,
  phaseId,
  onStatusCreated,
  error
}: ProjectTaskStatusSelectorProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [showAvailableList, setShowAvailableList] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [showQuickAddStatus, setShowQuickAddStatus] = useState(false);

  // Get status details by ID
  const getStatusDetails = (statusId: string) => {
    return availableStatuses.find(s => s.status_id === statusId);
  };

  // Add a status to the selection
  const addStatus = (statusId: string) => {
    if (selectedStatuses.find(
      (status) => status.status_id === statusId && (status.phase_id ?? null) === (phaseId ?? null)
    )) {
      return; // Already added
    }

    const maxOrder = selectedStatuses.length > 0
      ? Math.max(...selectedStatuses.map(s => s.display_order))
      : 0;

    onChange([
      ...selectedStatuses,
      { status_id: statusId, display_order: maxOrder + 1, phase_id: phaseId ?? undefined }
    ]);
  };

  // Remove a status from the selection
  const removeStatus = (statusId: string) => {
    const filtered = selectedStatuses.filter(
      (status) => !(status.status_id === statusId && (status.phase_id ?? null) === (phaseId ?? null))
    );
    // Reorder remaining statuses
    const reordered = filtered.map((s, index) => ({
      ...s,
      display_order: index + 1
    }));
    onChange(reordered);
  };

  // Move status up in order
  const moveUp = (index: number) => {
    if (index === 0) return;

    const newStatuses = [...selectedStatuses];
    [newStatuses[index - 1], newStatuses[index]] = [newStatuses[index], newStatuses[index - 1]];

    // Update display_order to match new positions
    const reordered = newStatuses.map((s, idx) => ({
      ...s,
      display_order: idx + 1
    }));

    onChange(reordered);
  };

  // Move status down in order
  const moveDown = (index: number) => {
    if (index === selectedStatuses.length - 1) return;

    const newStatuses = [...selectedStatuses];
    [newStatuses[index], newStatuses[index + 1]] = [newStatuses[index + 1], newStatuses[index]];

    // Update display_order to match new positions
    const reordered = newStatuses.map((s, idx) => ({
      ...s,
      display_order: idx + 1
    }));

    onChange(reordered);
  };

  // Initialize with standard 3 statuses on first mount
  useEffect(() => {
    if (selectedStatuses.length === 0 && availableStatuses.length > 0) {
      // Try to find standard statuses: To Do, In Progress, Done
      const toDoStatus = availableStatuses.find(s => s.name.toLowerCase().includes('to do') || s.name.toLowerCase() === 'todo');
      const inProgressStatus = availableStatuses.find(s => s.name.toLowerCase().includes('in progress') || s.name.toLowerCase().includes('doing'));
      const doneStatus = availableStatuses.find(s => s.is_closed && (s.name.toLowerCase().includes('done') || s.name.toLowerCase().includes('complete')));

      const standardStatuses = [toDoStatus, inProgressStatus, doneStatus]
        .filter((s): s is IStatus => s !== undefined)
        .map((s, index) => ({
          status_id: s.status_id,
          display_order: index + 1,
          phase_id: phaseId ?? undefined,
        }));

      if (standardStatuses.length === 3) {
        onChange(standardStatuses);
      } else if (availableStatuses.length >= 3) {
        // Fallback: use first 3 statuses if we can't find the standard ones
        onChange(availableStatuses.slice(0, 3).map((s, index) => ({
          status_id: s.status_id,
          display_order: index + 1,
          phase_id: phaseId ?? undefined,
        })));
      }
    }
  }, [availableStatuses, phaseId]);

  // Get unselected statuses
  const unselectedStatuses = availableStatuses.filter(
    status => !selectedStatuses.find(
      (selected) =>
        selected.status_id === status.status_id && (selected.phase_id ?? null) === (phaseId ?? null)
    )
  );

  // Toggle between standard and custom mode
  const handleExpandCustomize = () => {
    setIsExpanded(!isExpanded);
  };

  // Handle new status creation
  const handleStatusCreated = (newStatus: IStatus) => {
    // Notify parent to refresh statuses list
    onStatusCreated?.(newStatus);
    // Auto-add the new status to selection
    addStatus(newStatus.status_id);
  };

  return (
    <div className="space-y-field">
      <div className="flex justify-between items-center">
        <label className="block text-sm font-medium text-gray-700">
          {t('settings.statuses.task_statuses_label', 'Task statuses')} *
        </label>
        {!isExpanded && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleExpandCustomize}
            id="customize-statuses-button"
          >
            <ChevronRight className="w-4 h-4" />
            {t('settings.statuses.customize', 'Customize')}
          </Button>
        )}
      </div>

      {/* Collapsed view - show summary only */}
      {!isExpanded && selectedStatuses.length > 0 && (
        <div className="text-sm text-gray-600 p-tile bg-gray-50 rounded-lg border">
          <div className="flex items-center gap-toolbar flex-wrap">
            {selectedStatuses.map((selected, index) => {
              const status = getStatusDetails(selected.status_id);
              if (!status) return null;
              return (
                <span key={selected.status_id} className="flex items-center">
                  {status.color && (
                    <Circle
                      className="w-3 h-3 mr-toolbar"
                      fill={status.color}
                      stroke={status.color}
                    />
                  )}
                  {status.name}
                  {index < selectedStatuses.length - 1 && (
                    <ChevronRight className="w-3 h-3 mx-fact text-gray-400" />
                  )}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* Expanded view - full customization */}
      {isExpanded && (
        <>
          <div className="flex justify-between items-center mb-field">
            <span className="text-xs text-gray-600">
              {phaseId
                ? t('settings.statuses.customize_phase', 'Customize task statuses for this phase')
                : t('settings.statuses.customize_project', 'Customize task statuses for this project')}
            </span>
            <div className="flex gap-toolbar">
              {unselectedStatuses.length > 0 && (
                <CreateButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowAvailableList(!showAvailableList)}
                  id="toggle-available-statuses"
                  label={t('settings.statuses.add_existing', 'Add existing')}
                />
              )}
              <CreateButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowQuickAddStatus(true)}
                id="create-new-status-button"
                label={t('settings.statuses.create_new', 'New status')}
              />
            </div>
          </div>

          {/* Available statuses dropdown */}
          {showAvailableList && unselectedStatuses.length > 0 && (
            <div className="border rounded-lg p-tile bg-gray-50 space-y-head">
              <div className="text-xs font-medium text-gray-600 mb-head">
                {t('settings.statuses.available_statuses_click_add', 'Available statuses (click to add):')}
              </div>
              {unselectedStatuses.map((status) => (
                <button
                  key={status.status_id}
                  type="button"
                  onClick={() => {
                    addStatus(status.status_id);
                    if (unselectedStatuses.length === 1) {
                      setShowAvailableList(false);
                    }
                  }}
                  className="w-full text-left px-inset-x py-list-row text-sm bg-[rgb(var(--color-card))] border rounded hover:bg-primary/10 hover:border-primary/30 transition-colors flex items-center"
                  id={`add-status-${status.status_id}`}
                >
                  {status.color && (
                    <Circle
                      className="w-4 h-4 mr-toolbar"
                      fill={status.color}
                      stroke={status.color}
                    />
                  )}
                  {status.name}
                  {status.is_closed && (
                    <Badge className="ml-toolbar bg-gray-200 border-transparent">
                      {t('settings.statuses.closed', 'Closed')}
                    </Badge>
                  )}
                </button>
              ))}
            </div>
          )}

          {/* Selected statuses list */}
          {selectedStatuses.length > 0 ? (
            <div className="border rounded-lg divide-y">
              {selectedStatuses.map((selected, index) => {
                const status = getStatusDetails(selected.status_id);
                if (!status) return null;

                return (
                  <div
                    key={selected.status_id}
                    className="flex items-center gap-toolbar px-tile-x py-list-row bg-white hover:bg-gray-50"
                  >
                    {/* Reorder buttons */}
                    <div className="flex flex-col gap-title">
                      <button
                        type="button"
                        onClick={() => moveUp(index)}
                        disabled={index === 0}
                        className="p-title hover:bg-gray-200 rounded disabled:opacity-30 disabled:cursor-not-allowed"
                        title={t('settings.statuses.move_up', 'Move up')}
                        id={`move-up-${status.status_id}`}
                      >
                        <ChevronUp className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveDown(index)}
                        disabled={index === selectedStatuses.length - 1}
                        className="p-title hover:bg-gray-200 rounded disabled:opacity-30 disabled:cursor-not-allowed"
                        title={t('settings.statuses.move_down', 'Move down')}
                        id={`move-down-${status.status_id}`}
                      >
                        <ChevronDown className="w-3 h-3" />
                      </button>
                    </div>

                    {/* Status color indicator */}
                    {status.color && (
                      <Circle
                        className="w-4 h-4"
                        fill={status.color}
                        stroke={status.color}
                      />
                    )}

                    {/* Status info */}
                    <div className="flex-1 text-sm">
                      <span className="font-medium">{status.name}</span>
                      {status.is_closed && (
                        <Badge className="ml-toolbar bg-gray-200 border-transparent">
                          {t('settings.statuses.closed', 'Closed')}
                        </Badge>
                      )}
                    </div>

                    {/* Order number */}
                    <div className="text-xs text-gray-500 w-8 text-center">
                      #{index + 1}
                    </div>

                    {/* Remove button */}
                    <button
                      type="button"
                      onClick={() => removeStatus(selected.status_id)}
                      className="p-fact hover:bg-destructive/15 rounded text-destructive"
                      title={t('settings.statuses.remove', 'Remove status')}
                      id={`remove-status-${status.status_id}`}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-sm text-gray-500 p-tile bg-gray-50 rounded-lg border-2 border-dashed">
              <p className="font-medium mb-fact">
                {t('settings.statuses.none_selected', 'No statuses selected')}
              </p>
              <p className="text-xs">
                {t('settings.statuses.selector_none_selected_hint', 'Click "Add existing" to select from available statuses, or "New status" to add a new status.')}
              </p>
            </div>
          )}

          <p className="text-xs text-gray-500 mt-head">
            {t('settings.statuses.arrange_hint', 'Arrange statuses in the order tasks will flow through them.')}
          </p>
        </>
      )}

      {/* Error message */}
      {error && (
        <p className="text-xs text-destructive mt-fact">{error}</p>
      )}

      {/* Quick Add Status Dialog */}
      <QuickAddStatus
        open={showQuickAddStatus}
        onOpenChange={setShowQuickAddStatus}
        onStatusCreated={handleStatusCreated}
        statusType="project_task"
        createStatus={async ({ name, isClosed, color }) => {
          const result = await createTenantProjectStatus({ name, is_closed: isClosed, color });
          if (isReturnedActionError(result)) {
            throw new Error(getErrorMessage(result));
          }
          return result;
        }}
        existingStatuses={availableStatuses}
      />
    </div>
  );
}
