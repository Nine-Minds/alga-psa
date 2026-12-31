'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IMarketingCampaign, IMarketingChannel, IMarketingContent } from '@alga-psa/types';
import { createSocialPost } from '../actions/postActions';

/** Compose a social post: pick content, one or more channels, optional schedule. */
export function CreatePostDialog({
  isOpen,
  onClose,
  content,
  channels,
  campaigns,
  onCompleted,
}: {
  isOpen: boolean;
  onClose: () => void;
  content: IMarketingContent[];
  channels: IMarketingChannel[];
  campaigns: IMarketingCampaign[];
  onCompleted: () => void;
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const [contentId, setContentId] = useState('');
  const [campaignId, setCampaignId] = useState('');
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const [scheduledAt, setScheduledAt] = useState<Date | undefined>(undefined);
  const submitting = React.useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setContentId('');
      setCampaignId('');
      setChannelIds([]);
      setScheduledAt(undefined);
    }
  }, [isOpen]);

  const valid = contentId.length > 0 && channelIds.length > 0;

  const toggleChannel = (channelId: string, checked: boolean) => {
    setChannelIds((current) =>
      checked ? [...current, channelId] : current.filter((id) => id !== channelId)
    );
  };

  const submit = async () => {
    if (submitting.current || !valid) return;
    submitting.current = true;
    setSaving(true);
    try {
      await createSocialPost({
        content_id: contentId,
        channel_ids: channelIds,
        campaign_id: campaignId || undefined,
        scheduled_at: scheduledAt ? scheduledAt.toISOString() : undefined,
      });
      toast.success(t('marketing.posts.toast.created', 'Post created'));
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
      id="marketing-create-post-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('marketing.posts.createDialog.title', 'New post')}
      footer={
        <FormActions
          id="create-post-dialog"
          form="create-post-dialog-form"
          mode="create"
          cancelId="marketing-create-post-cancel"
          saveId="marketing-create-post-submit"
          onCancel={onClose}
          isSaving={saving}
        />
      }
    >
      <Form id="create-post-dialog-form" onSubmit={() => void submit()}>
        <FormField label={t('marketing.posts.createDialog.content', 'Content')} required error={String((contentId) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
          <CustomSelect
          id="marketing-create-post-content"
          options={content.map((item) => ({ value: item.content_id, label: item.title }))}
          value={contentId}
          onValueChange={setContentId}
          placeholder={t('marketing.posts.createDialog.contentPlaceholder', 'Select content…')}
        />
        </FormField>
        <FormField label={t('marketing.posts.createDialog.channels', 'Channels')} required error={channelIds.length ? null : t('common:form.missing.selectItem')}>
          {channels.length === 0 ? (
            <p className="text-xs text-[rgb(var(--color-text-400))]">
              {t('marketing.posts.createDialog.noChannels', 'No active channels — add one on the Channels page first.')}
            </p>
          ) : (
            <div className="space-y-fact rounded-md border border-[rgb(var(--color-border-200))] p-2">
              {channels.map((channel) => (
                <FormField key={channel.channel_id} layout="inline" label={`${channel.name} (${channel.platform})`}>
                  <Checkbox
                  id={`marketing-create-post-channel-${channel.channel_id}`}
                  checked={channelIds.includes(channel.channel_id)}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    toggleChannel(channel.channel_id, e.target.checked)
                  }
                />
                </FormField>
              ))}
            </div>
          )}
        </FormField>
        <FormField label={t('marketing.posts.createDialog.campaign', 'Campaign (optional)')}>
          <CustomSelect
          id="marketing-create-post-campaign"
          options={campaigns.map((campaign) => ({ value: campaign.campaign_id, label: campaign.name }))}
          value={campaignId}
          onValueChange={setCampaignId}
          placeholder={t('marketing.posts.createDialog.noCampaign', 'No campaign')}
          allowClear
        />
        </FormField>
        <FormField label={t('marketing.posts.createDialog.scheduledAt', 'Schedule for (optional)')}>
          <DateTimePicker
          id="marketing-create-post-scheduled-at"
          value={scheduledAt}
          onChange={(date: Date | undefined) => setScheduledAt(date)}
          clearable
        />
        </FormField>
      </Form>
    </Dialog>
  );
}
