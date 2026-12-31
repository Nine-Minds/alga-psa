'use client';

import { useEffect, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { QuickAddTagPicker } from '@alga-psa/tags/components';
import type { PendingTag } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';

interface BulkAddTagsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  ticketCount: number;
  failed: Array<{ ticketId: string; message: string; label?: string }>;
  isSubmitting: boolean;
  onConfirm: (tagTexts: string[]) => Promise<void>;
  idPrefix?: string;
}

export default function BulkAddTagsDialog({
  isOpen,
  onClose,
  ticketCount,
  failed,
  isSubmitting,
  onConfirm,
  idPrefix = 'ticket-bulk-add-tags',
}: BulkAddTagsDialogProps) {
  const { t } = useTranslation(['features/tickets', 'common']);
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
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      id={`${idPrefix}-dialog`}
      title={t('bulk.tags.dialogTitle', 'Add tags to selected tickets')}
      width="small"
      footer={
        <FormActions
          id="bulk-add-tags"
          cancelId={`${idPrefix}-cancel`}
          saveId={`${idPrefix}-confirm`}
          mode="create"
          saveLabel={t('bulk.tags.confirm', {
            count: ticketCount,
            defaultValue: ticketCount === 1 ? 'Add tags to {{count}} ticket' : 'Add tags to {{count}} tickets',
          })}
          isSaving={isSubmitting}
          onCancel={onClose}
          form="bulk-add-tags-form"
        />
      }
    >
      <Form id="bulk-add-tags-form" onSubmit={() => void handleConfirm()}>
        {failed.length > 0 && (
          <Alert variant="destructive">
            <AlertDescription>
              <p className="font-medium">
                {t('bulk.tags.failedHeading', 'Tags could not be added to the following tickets:')}
              </p>
              <ul className="mt-head space-y-fact">
                {failed.map((error) => (
                  <li key={error.ticketId}>
                    <span className="font-medium">{error.label ?? error.ticketId}</span>: {error.message}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        <div className="text-sm text-gray-600">
          {t(
            'bulk.tags.message',
            'Add one or more tags to {{count}} selected ticket(s). Tags already on a ticket are skipped.',
            { count: ticketCount },
          )}
        </div>
        <FormField
            label={t('fields.tags', 'Tags')}
            required
            error={!hasTags ? t('common:form.missing.addTag', { defaultValue: 'Add at least one tag.' }) : null}
          >
            <QuickAddTagPicker
              id={`${idPrefix}-picker`}
              entityType="ticket"
              pendingTags={pendingTags}
              onPendingTagsChange={setPendingTags}
              placeholder={t('bulk.tags.placeholder', 'Type a tag and press Enter')}
              disabled={isSubmitting}
            />
          </FormField>
      </Form>
    </Dialog>
  );
}
