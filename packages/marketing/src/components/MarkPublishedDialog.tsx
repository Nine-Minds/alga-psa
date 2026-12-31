'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ISocialPostQueueItem } from '@alga-psa/types';
import { markTargetPublished } from '../actions/postActions';

/** Confirms a manual publish; optionally records the platform permalink. */
export function MarkPublishedDialog({
  target,
  isOpen,
  onClose,
  onCompleted,
}: {
  target: ISocialPostQueueItem | null;
  isOpen: boolean;
  onClose: () => void;
  onCompleted: () => void;
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const [permalink, setPermalink] = useState('');
  const submitting = React.useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) setPermalink('');
  }, [isOpen]);

  const submit = async () => {
    if (submitting.current || !target) return;
    submitting.current = true;
    setSaving(true);
    try {
      await markTargetPublished(target.target_id, {
        permalink: permalink.trim() ? permalink.trim() : undefined,
      });
      toast.success(t('marketing.posts.toast.markedPublished', 'Marked as published'));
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
      id="marketing-mark-published-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('marketing.posts.markPublished.title', 'Mark published')}
      footer={
        <FormActions
          id="mark-published-dialog"
          form="mark-published-dialog-form"
          mode="create"
          cancelId="marketing-mark-published-cancel"
          saveId="marketing-mark-published-confirm"
          saveLabel={t('marketing.posts.markPublished.confirm', 'Mark published')}
          onCancel={onClose}
          isSaving={saving}
        />
      }
    >
      <Form id="mark-published-dialog-form" onSubmit={() => void submit()}>
        <p className="text-sm text-[rgb(var(--color-text-600))]">
          {target?.content_title}
          {target?.channel_name ? ` · ${target.channel_name}` : ''}
        </p>
        <FormField label={t('marketing.posts.markPublished.permalink', 'Permalink (optional)')}>
          <Input
          id="marketing-mark-published-permalink"
          placeholder="https://…"
          value={permalink}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPermalink(e.target.value)}
        />
        </FormField>
      </Form>
    </Dialog>
  );
}
