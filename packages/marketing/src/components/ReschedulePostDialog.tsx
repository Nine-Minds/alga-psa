'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ISocialPostQueueItem } from '@alga-psa/types';
import { rescheduleSocialPost } from '../actions/postActions';

/** Moves a post to a new scheduled time. */
export function ReschedulePostDialog({
  item,
  isOpen,
  onClose,
  onCompleted,
}: {
  item: ISocialPostQueueItem | null;
  isOpen: boolean;
  onClose: () => void;
  onCompleted: () => void;
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const [scheduledAt, setScheduledAt] = useState<Date | undefined>(undefined);
  const submitting = React.useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen && item?.scheduled_at) {
      const current = new Date(item.scheduled_at);
      setScheduledAt(Number.isNaN(current.getTime()) ? undefined : current);
    } else if (isOpen) {
      setScheduledAt(undefined);
    }
  }, [isOpen, item]);

  const submit = async () => {
    if (submitting.current || !item || !scheduledAt) return;
    submitting.current = true;
    setSaving(true);
    try {
      await rescheduleSocialPost(item.post_id, { scheduled_at: scheduledAt.toISOString() });
      toast.success(t('marketing.posts.toast.rescheduled', 'Post rescheduled'));
      onClose();
      onCompleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog
      id="marketing-reschedule-post-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('marketing.posts.rescheduleDialog.title', 'Reschedule post')}
      footer={
        <FormActions
          id="reschedule-post-dialog"
          form="reschedule-post-dialog-form"
          mode="create"
          saveLabel={t('marketing.posts.rescheduleDialog.submit', 'Reschedule')}
          cancelId="marketing-reschedule-post-cancel"
          saveId="marketing-reschedule-post-submit"
          onCancel={onClose}
          isSaving={saving}
        />
      }
    >
      <Form id="reschedule-post-dialog-form" onSubmit={() => void submit()}>
        <p className="text-sm text-[rgb(var(--color-text-600))]">{item?.content_title}</p>
        <FormField label={t('marketing.posts.rescheduleDialog.scheduledAt', 'New time')} required error={String((scheduledAt) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
          <DateTimePicker
          id="marketing-reschedule-post-scheduled-at"
          value={scheduledAt}
          onChange={(date: Date) => setScheduledAt(date)}
        />
        </FormField>
      </Form>
    </Dialog>
  );
}
