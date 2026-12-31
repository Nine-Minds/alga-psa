'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useCallback } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Download, Check, FileSpreadsheet } from 'lucide-react';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { exportProjectTasksToCSV } from '../actions/projectTaskExportActions';
import type { IProjectPhase } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';

interface ProjectTaskExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  phases: IProjectPhase[];
  /** When non-empty, the export is scoped to exactly these task IDs and the phase picker is hidden. */
  selectedTaskIds?: Set<string>;
}

type ExportStep = 'configure' | 'exporting' | 'complete';

const EXPORT_FIELDS = [
  { key: 'task_name', label: 'Task name' },
  { key: 'description', label: 'Description' },
  { key: 'phase', label: 'Phase' },
  { key: 'status', label: 'Status' },
  { key: 'is_closed', label: 'Is closed' },
  { key: 'task_type', label: 'Task type' },
  { key: 'priority', label: 'Priority' },
  { key: 'assigned_to', label: 'Assigned to' },
  { key: 'assigned_team', label: 'Assigned team' },
  { key: 'start_date', label: 'Start date' },
  { key: 'due_date', label: 'Due date' },
  { key: 'estimated_hours', label: 'Estimated hours' },
  { key: 'actual_hours', label: 'Actual hours' },
  { key: 'checklist_progress', label: 'Checklist progress' },
  { key: 'tags', label: 'Tags' },
  { key: 'created_at', label: 'Created at' },
  { key: 'updated_at', label: 'Updated at' },
];

const ALL_FIELD_KEYS = EXPORT_FIELDS.map(f => f.key);

function isReturnedActionError(value: unknown): value is ActionMessageError | ActionPermissionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const ProjectTaskExportDialog: React.FC<ProjectTaskExportDialogProps> = ({
  isOpen,
  onClose,
  projectId,
  phases,
  selectedTaskIds,
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const exportT = useCallback((key: string, fallback: string, options?: Record<string, unknown>) =>
    t(`export.${key}`, { defaultValue: fallback, ...(options ?? {}) }), [t]);
  const isSelectionMode = (selectedTaskIds?.size ?? 0) > 0;
  const [step, setStep] = useState<ExportStep>('configure');
  const [selectedFields, setSelectedFields] = useState<Set<string>>(new Set(ALL_FIELD_KEYS));
  const [selectedPhaseIds, setSelectedPhaseIds] = useState<Set<string>>(
    new Set(phases.map(p => p.phase_id))
  );
  const [exportedCount, setExportedCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const allFieldsSelected = selectedFields.size === EXPORT_FIELDS.length;
  const noFieldsSelected = selectedFields.size === 0;
  const allPhasesSelected = selectedPhaseIds.size === phases.length;
  const noPhasesSelected = selectedPhaseIds.size === 0;

  const handleClose = useCallback(() => {
    if (step === 'exporting') return;
    setStep('configure');
    setSelectedFields(new Set(ALL_FIELD_KEYS));
    setSelectedPhaseIds(new Set(phases.map(p => p.phase_id)));
    setExportedCount(0);
    setError(null);
    onClose();
  }, [step, onClose, phases]);

  const toggleField = useCallback((key: string) => {
    setSelectedFields(prev => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const toggleAllFields = useCallback(() => {
    setSelectedFields(prev =>
      prev.size === EXPORT_FIELDS.length ? new Set() : new Set(ALL_FIELD_KEYS)
    );
  }, []);

  const togglePhase = useCallback((phaseId: string) => {
    setSelectedPhaseIds(prev => {
      const next = new Set(prev);
      if (next.has(phaseId)) {
        next.delete(phaseId);
      } else {
        next.add(phaseId);
      }
      return next;
    });
  }, []);

  const toggleAllPhases = useCallback(() => {
    setSelectedPhaseIds(prev =>
      prev.size === phases.length
        ? new Set()
        : new Set(phases.map(p => p.phase_id))
    );
  }, [phases]);

  const handleExport = useCallback(async () => {
    setStep('exporting');
    setError(null);

    try {
      const orderedFields = ALL_FIELD_KEYS.filter(k => selectedFields.has(k));
      const result = await exportProjectTasksToCSV(
        projectId,
        isSelectionMode ? [] : Array.from(selectedPhaseIds),
        orderedFields,
        isSelectionMode ? Array.from(selectedTaskIds!) : undefined,
      );
      if (isReturnedActionError(result)) {
        const message = getErrorMessage(result);
        setError(message);
        setStep('configure');
        handleError(result, message);
        return;
      }

      const { csv, count } = result;

      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.setAttribute('href', url);
      link.setAttribute('download', `project-tasks-export-${new Date().toISOString().split('T')[0]}.csv`);
      link.style.visibility = 'hidden';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      setExportedCount(count);
      setStep('complete');
    } catch (err) {
      setError(exportT('failed', 'Failed to export tasks'));
      setStep('configure');
      handleError(err, exportT('failed', 'Failed to export tasks'));
    }
  }, [projectId, selectedFields, selectedPhaseIds, isSelectionMode, selectedTaskIds, exportT]);

  const footer =
    step === 'configure' ? (
      <div className="flex justify-end gap-toolbar">
        <Button
          id="export-tasks-cancel-btn"
          variant="outline"
          onClick={handleClose}
        >
          {t('common:actions.cancel', 'Cancel')}
        </Button>
        <Button
          id="export-tasks-btn"
          onClick={() => void handleExport()}
          disabled={(!isSelectionMode && noPhasesSelected) || noFieldsSelected}
          className="flex items-center gap-toolbar"
        >
          <Download className="h-4 w-4" />
          {exportT('exportTasks', 'Export tasks')}
        </Button>
      </div>
    ) : step === 'complete' ? (
      <div className="flex justify-end">
        <Button
          id="export-tasks-done-btn"
          onClick={handleClose}
        >
          {exportT('done', 'Done')}
        </Button>
      </div>
    ) : undefined;

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={exportT('title', 'Export project tasks')}
      footer={footer}
    >
      <DialogContent>
        {error && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* Step 1: Configure */}
        {step === 'configure' && (
          <div>
            {/* Selection-mode notice */}
            {isSelectionMode && (
              <div className="mb-block rounded-lg border border-primary-200 bg-primary-50 dark:border-[rgb(var(--color-primary-700))] dark:bg-[rgb(var(--color-primary-900))] p-tile">
                <p className="text-sm text-primary-700 dark:text-[rgb(var(--color-primary-200))]">
                  {exportT('selectedTasksNotice', 'Exporting {{count}} selected tasks.', {
                    count: selectedTaskIds!.size,
                  })}
                </p>
              </div>
            )}

            {/* Phase selection */}
            {!isSelectionMode && (
            <div className="mb-field">
              <div className="flex items-center justify-between mb-head">
                <h3 className="text-sm font-medium text-gray-700 dark:text-[rgb(var(--color-text-200))]">
                  {exportT('phasesToExport', 'Phases to export')}
                </h3>
                <button
                  type="button"
                  onClick={toggleAllPhases}
                  className="text-xs text-primary-600 hover:text-primary-700 dark:text-[rgb(var(--color-primary-400))] dark:hover:text-[rgb(var(--color-primary-300))]"
                >
                  {allPhasesSelected
                    ? exportT('deselectAll', 'Deselect all')
                    : exportT('selectAll', 'Select all')}
                </button>
              </div>
              <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                <div className="grid grid-cols-2 gap-x-field gap-y-0.5 p-tile">
                  {phases.map((phase) => (
                    <FormField key={phase.phase_id} layout="inline" label={phase.phase_name}>
                      <Checkbox
                      id={`export-phase-${phase.phase_id}`}
                      checked={selectedPhaseIds.has(phase.phase_id)}
                      onChange={() => togglePhase(phase.phase_id)}
                      size="sm"
                      skipRegistration
                    />
                    </FormField>
                  ))}
                </div>
              </div>
              <p className="mt-help text-xs text-gray-500 dark:text-[rgb(var(--color-text-500))]">
                {exportT('phasesSelected', '{{selected}} of {{total}} phases selected', {
                  count: phases.length,
                  selected: selectedPhaseIds.size,
                  total: phases.length,
                })}
              </p>
            </div>
            )}

            {/* Field selection */}
            <div>
              <div className="flex items-center justify-between mb-head">
                <h3 className="text-sm font-medium text-gray-700 dark:text-[rgb(var(--color-text-200))]">
                  {exportT('fieldsToExport', 'Fields to export')}
                </h3>
                <button
                  type="button"
                  onClick={toggleAllFields}
                  className="text-xs text-primary-600 hover:text-primary-700 dark:text-[rgb(var(--color-primary-400))] dark:hover:text-[rgb(var(--color-primary-300))]"
                >
                  {allFieldsSelected
                    ? exportT('deselectAll', 'Deselect all')
                    : exportT('selectAll', 'Select all')}
                </button>
              </div>
              <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                <div className="grid grid-cols-2 gap-x-field gap-y-0.5 p-tile">
                  {EXPORT_FIELDS.map((field) => (
                    <FormField key={field.key} layout="inline" label={exportT(`fields.${field.key === 'task_name' ? 'taskName'
                        : field.key === 'is_closed' ? 'isClosed'
                        : field.key === 'task_type' ? 'taskType'
                        : field.key === 'assigned_to' ? 'assignedTo'
                        : field.key === 'assigned_team' ? 'assignedTeam'
                        : field.key === 'start_date' ? 'startDate'
                        : field.key === 'due_date' ? 'dueDate'
                        : field.key === 'estimated_hours' ? 'estimatedHours'
                        : field.key === 'actual_hours' ? 'actualHours'
                        : field.key === 'checklist_progress' ? 'checklistProgress'
                        : field.key === 'created_at' ? 'createdAt'
                        : field.key === 'updated_at' ? 'updatedAt'
                        : field.key}`, field.label)}>
                      <Checkbox
                      id={`export-field-${field.key}`}
                      checked={selectedFields.has(field.key)}
                      onChange={() => toggleField(field.key)}
                      size="sm"
                      skipRegistration
                    />
                    </FormField>
                  ))}
                </div>
              </div>
              <p className="mt-help text-xs text-gray-500 dark:text-[rgb(var(--color-text-500))]">
                {exportT('fieldsSelected', '{{selected}} of {{total}} fields selected', {
                  selected: selectedFields.size,
                  total: EXPORT_FIELDS.length,
                })}
              </p>
            </div>

          </div>
        )}

        {/* Step 2: Exporting */}
        {step === 'exporting' && (
          <div className="text-center py-empty">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500 mx-auto mb-block" />
            <p className="text-gray-600 dark:text-[rgb(var(--color-text-400))]">{exportT('exporting', 'Exporting tasks...')}</p>
          </div>
        )}

        {/* Step 3: Complete */}
        {step === 'complete' && (
          <div className="text-center py-empty">
            <div className="mx-auto flex items-center justify-center h-12 w-12 rounded-full bg-green-100 mb-head">
              <Check className="h-6 w-6 text-green-600" />
            </div>
            <h3 className="text-lg font-medium mb-title">{exportT('completeTitle', 'Export complete')}</h3>
            <p className="text-gray-600 dark:text-[rgb(var(--color-text-400))]">
              {exportT('success', 'Successfully exported {{count}} tasks to CSV.', {
                count: exportedCount,
              })}
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default ProjectTaskExportDialog;
