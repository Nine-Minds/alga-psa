'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import TreeSelect, { TreeSelectOption, TreeSelectPath } from '@alga-psa/ui/components/TreeSelect';
import { toast } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

interface BulkMoveTaskDialogProps {
  isOpen: boolean;
  onClose: () => void;
  taskCount: number;
  projectTreeData: Array<TreeSelectOption<'project' | 'phase' | 'status'>>;
  onConfirm: (targetPhaseId: string, targetStatusId: string | undefined) => Promise<void>;
}

export default function BulkMoveTaskDialog({
  isOpen,
  onClose,
  taskCount,
  projectTreeData,
  onConfirm,
}: BulkMoveTaskDialogProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [selectedTargetPath, setSelectedTargetPath] = useState<TreeSelectPath | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setSelectedTargetPath(null);
      setIsSubmitting(false);
    }
  }, [isOpen]);

  const handleTreeSelect = (_value: string, _type: string, _excluded: boolean, path?: TreeSelectPath) => {
    if (path && path['phase']) {
      setSelectedTargetPath(path);
    } else {
      setSelectedTargetPath(null);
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

    setIsSubmitting(true);
    try {
      await onConfirm(targetPhaseId, targetStatusId);
    } catch (error) {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog width="small"
      isOpen={isOpen}
      onClose={onClose}
      title={t('dialogs.bulkMoveTask.title', 'Move tasks')}
      className="max-h-[90vh] overflow-y-auto"
      footer={
        <FormActions
          id="bulk-move-task-dialog"
          form="bulk-move-task-dialog-form"
          mode="create"
          cancelId="cancel-bulk-move-button"
          saveId="confirm-bulk-move-button"
          saveLabel={isSubmitting
              ? t('dialogs.moveTask.moving', 'Moving...')
              : t('dialogs.bulkMoveTask.confirm', 'Move tasks')}
          onCancel={onClose}
          isSaving={isSubmitting}
        />
      }
    >
      <DialogContent>
        <Form id="bulk-move-task-dialog-form" onSubmit={() => void (handleConfirm)()}>
        <div className="mb-head text-sm text-gray-600">
          {t('dialogs.bulkMoveTask.message', 'Move {{count}} selected task(s) to a new phase/status:', {
            count: taskCount,
          })}
        </div>

        <div className="mb-block">
          <FormField label={t('taskForm.moveToLabel')} required error={!selectedTargetPath?.['phase'] ? t('common:form.missing.selectOption') : null}>
              <TreeSelect<'project' | 'phase' | 'status'>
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

        </Form>
      </DialogContent>
    </Dialog>
  );
}
