'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import TreeSelect, { TreeSelectOption, TreeSelectPath } from '@alga-psa/ui/components/TreeSelect';
import { toast } from 'react-hot-toast';
import { moveTaskToPhase } from '../actions/projectTaskActions';
import { IProjectTask } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';

interface MoveTaskDialogProps {
  isOpen: boolean;
  onClose: () => void;
  task: IProjectTask;
  currentProjectId: string;
  projectTreeData: Array<TreeSelectOption<'project' | 'phase' | 'status'>>;
  onConfirm: (targetPhaseId: string, targetStatusId: string | undefined) => Promise<void>;
}

export default function MoveTaskDialog({
  isOpen,
  onClose,
  task,
  currentProjectId,
  projectTreeData,
  onConfirm: onConfirmProp,
}: MoveTaskDialogProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [selectedTargetPath, setSelectedTargetPath] = useState<TreeSelectPath | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isCrossProjectMove, setIsCrossProjectMove] = useState<boolean>(false);

  // Reset state when dialog opens
  useEffect(() => {
    if (isOpen) {
      setSelectedTargetPath(null); // Start fresh, don't pre-fill from current task location
      setIsSubmitting(false);
      setIsCrossProjectMove(false);
    }
  }, [isOpen, task.task_id]);

  const handleTreeSelect = (value: string, type: string, excluded: boolean, path?: TreeSelectPath) => {
    if (path && path['phase']) {
        setSelectedTargetPath(path);
        const newProjectId = path['project'];
        setIsCrossProjectMove(Boolean(newProjectId && currentProjectId !== newProjectId));
    } else {
        setSelectedTargetPath(null);
        setIsCrossProjectMove(false);
    }
  };

  const handleConfirm = async () => {
    if (isSubmitting) return;
    if (!selectedTargetPath || !selectedTargetPath['phase']) {
        toast.error(t('dialogs.moveTask.selectTargetError', 'Please select a target phase.'));
        return;
    }

    const targetPhaseId = selectedTargetPath['phase'];
    const targetStatusId = selectedTargetPath['status'] || undefined;

    // Check if moving to the same phase AND same status (or no status specified)
    if (targetPhaseId === task.phase_id && (!targetStatusId || targetStatusId === task.project_status_mapping_id)) {
        toast.error(t('dialogs.moveTask.selectDifferentTargetError', 'Please select a different phase or status to move the task.'));
        return;
    }

    setIsSubmitting(true);
    try {
      await onConfirmProp(targetPhaseId, targetStatusId);
      // Parent component (ProjectDetail) will handle closing the dialog in finally block
    } catch (error) {
      // Error is already handled by parent, but we need to reset submitting state
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog width="small"
      isOpen={isOpen} 
      onClose={onClose}
      title={t('dialogs.moveTask.title', 'Move task')}
      className="max-h-[90vh] overflow-y-auto"
      footer={
        <FormActions
          id="move-task-dialog"
          form="move-task-dialog-form"
          mode="create"
          cancelId='cancel-move-button'
          saveId='confirm-move-button'
          saveLabel={isSubmitting
              ? t('dialogs.moveTask.moving', 'Moving...')
              : t('dialogs.moveTask.confirm', 'Confirm move')}
          onCancel={onClose}
          isSaving={isSubmitting}
        />
      }
    >
      <DialogContent>
        <Form id="move-task-dialog-form" onSubmit={() => void (handleConfirm)()}>
        <div className="mb-head text-sm text-gray-600">
          {t('dialogs.moveTask.message', 'Move task "{{taskName}}" to a new phase/status:', {
            taskName: task.task_name,
          })}
        </div>

          <div className="mb-block"> {/* Increased bottom margin */}
            <FormField label={t('taskForm.moveToLabel')} required error={!selectedTargetPath?.['phase'] || (selectedTargetPath?.['phase'] === task.phase_id &&
                (!selectedTargetPath?.['status'] || selectedTargetPath?.['status'] === task.project_status_mapping_id)) ? t('common:form.missing.selectOption') : null}>
              <TreeSelect<'project' | 'phase' | 'status'>
                // Use status if selected, otherwise phase, to show full path including status
                value={selectedTargetPath?.['status'] || selectedTargetPath?.['phase'] || ''}
                selectedPath={selectedTargetPath ?? undefined}
                onValueChange={handleTreeSelect}
                options={projectTreeData}
                placeholder={t('dialogs.moveTask.placeholder', 'Select target project/phase/status...')}
                className="w-full"
                multiSelect={false}
                showExclude={false}
                showReset={false}
                allowEmpty={false}
            />
            </FormField>
          </div>

        {/* No switches needed for move */}

        </Form>
      </DialogContent>
    </Dialog>
  );
}
