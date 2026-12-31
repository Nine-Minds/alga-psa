'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useEffect, useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { QuickAddTagPicker } from '@alga-psa/tags/components';
import type { PendingTag } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';

interface BulkAddTagsToTasksDialogProps {
  isOpen: boolean;
  onClose: () => void;
  taskCount: number;
  failed: Array<{ taskId: string; message: string; label?: string }>;
  isSubmitting: boolean;
  onConfirm: (tagTexts: string[]) => Promise<void>;
  idPrefix?: string;
}

export default function BulkAddTagsToTasksDialog({
  isOpen,
  onClose,
  taskCount,
  failed,
  isSubmitting,
  onConfirm,
  idPrefix = 'task-bulk-add-tags',
}: BulkAddTagsToTasksDialogProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [pendingTags, setPendingTags] = useState<PendingTag[]>([]);

  useEffect(() => {
    if (isOpen) setPendingTags([]);
  }, [isOpen]);

  const trimmedTexts = Array.from(
    new Set(pendingTags.map((tag) => tag.tag_text.trim()).filter((text) => text.length > 0)),
  );
  const hasTags = trimmedTexts.length > 0;

  const handleConfirm = async () => {
    if (isSubmitting) return;
    if (!hasTags) return;
    await onConfirm(trimmedTexts);
  };

  return (
    <Dialog width="small"
      isOpen={isOpen}
      onClose={onClose}
      id={`${idPrefix}-dialog`}
      title={t('bulk.tags.dialogTitle', 'Add tags to selected tasks')}
      footer={
        <FormActions
          id="bulk-add-tags-to-tasks-dialog"
          form="bulk-add-tags-to-tasks-dialog-form"
          mode="create"
          cancelId={`${idPrefix}-cancel`}
          saveId={`${idPrefix}-confirm`}
          saveLabel={isSubmitting
              ? t('bulk.tags.submitting', 'Adding tags...')
              : t('bulk.tags.confirm', {
                  count: taskCount,
                  defaultValue: taskCount === 1 ? 'Add tags to {{count}} task' : 'Add tags to {{count}} tasks',
                })}
          onCancel={onClose}
          isSaving={isSubmitting}
        />
      }
    >
      <DialogContent>
        <Form id="bulk-add-tags-to-tasks-dialog-form" onSubmit={() => void (handleConfirm)()}>
        {failed.length > 0 && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>
              <p className="font-medium">
                {t('bulk.tags.failedHeading', 'Tags could not be added to the following tasks:')}
              </p>
              <ul className="mt-head space-y-fact">
                {failed.map((error) => (
                  <li key={error.taskId}>
                    <span className="font-medium">{error.label ?? error.taskId}</span>: {error.message}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        <div className="mb-block text-sm text-gray-600">
          {t(
            'bulk.tags.message',
            'Add one or more tags to {{count}} selected task(s). Tags already on a task are skipped.',
            { count: taskCount },
          )}
        </div>
        <div className="mb-block">
          <FormField label={t('taskForm.tagsTitle')} required error={!hasTags ? t('common:form.missing.addTag') : null}>
              <QuickAddTagPicker
            id={`${idPrefix}-picker`}
            entityType="project_task"
            pendingTags={pendingTags}
            onPendingTagsChange={setPendingTags}
            placeholder={t('bulk.tags.placeholder', 'Type a tag and press Enter')}
            disabled={isSubmitting}
          />
            </FormField>
        </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
