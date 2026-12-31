'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IMarketingChannel } from '@alga-psa/types';
import { createMarketingChannel, updateMarketingChannel } from '../actions/channelActions';

const COMMON_PLATFORMS = ['linkedin', 'x', 'facebook', 'instagram', 'youtube', 'tiktok', 'blog', 'email'];

export function ChannelDialog({
  item,
  isOpen,
  onClose,
  onCompleted,
}: {
  item: IMarketingChannel | null;
  isOpen: boolean;
  onClose: () => void;
  onCompleted: () => void;
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const [name, setName] = useState('');
  const [platform, setPlatform] = useState('');
  const [handleOrUrl, setHandleOrUrl] = useState('');
  const [isActive, setIsActive] = useState(true);
  const submitting = React.useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setName(item?.name ?? '');
      setPlatform(item?.platform ?? '');
      setHandleOrUrl(item?.handle_or_url ?? '');
      setIsActive(item?.is_active ?? true);
    }
  }, [isOpen, item]);

  const valid = name.trim().length > 0 && platform.trim().length > 0;
  const platformOptions = Array.from(new Set([...COMMON_PLATFORMS, ...(platform ? [platform] : [])]));

  const submit = async () => {
    if (submitting.current || !valid) return;
    submitting.current = true;
    setSaving(true);
    try {
      if (item) {
        await updateMarketingChannel(item.channel_id, {
          name: name.trim(),
          platform: platform.trim(),
          handle_or_url: handleOrUrl.trim() || null,
          is_active: isActive,
        });
        toast.success(t('marketing.channels.toast.updated', 'Channel updated'));
      } else {
        await createMarketingChannel({
          name: name.trim(),
          platform: platform.trim(),
          handle_or_url: handleOrUrl.trim() || undefined,
          is_active: isActive,
        });
        toast.success(t('marketing.channels.toast.created', 'Channel created'));
      }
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
      id="marketing-channel-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={
        item
          ? t('marketing.channels.dialog.editTitle', 'Edit channel')
          : t('marketing.channels.dialog.createTitle', 'New channel')
      }
      footer={
        <FormActions
          id="channel-dialog"
          form="channel-dialog-form"
          mode={item ? 'edit' : 'create'}
          cancelId="marketing-channel-cancel"
          saveId="marketing-channel-submit"
          onCancel={onClose}
          isSaving={saving}
        />
      }
    >
      <Form id="channel-dialog-form" onSubmit={() => void submit()}>
        <FormField label={t('marketing.channels.dialog.name', 'Name')} required error={String((name) ?? '').trim() ? null : t('common:form.missing.enterName')}>
          <Input
          id="marketing-channel-name"
          placeholder={t('marketing.channels.dialog.namePlaceholder', 'e.g. Robert’s LinkedIn')}
          value={name}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
        />
        </FormField>
        <FormField label={t('marketing.channels.dialog.platform', 'Platform')} required error={String((platform) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
          <CustomSelect
          id="marketing-channel-platform"
          options={platformOptions.map((value) => ({ value, label: value }))}
          value={platform}
          onValueChange={setPlatform}
          placeholder={t('marketing.channels.dialog.platformPlaceholder', 'Select a platform…')}
        />
        </FormField>
        <FormField label={t('marketing.channels.dialog.handle', 'Handle or URL (optional)')}>
          <Input
          id="marketing-channel-handle"
          placeholder="@handle or https://…"
          value={handleOrUrl}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setHandleOrUrl(e.target.value)}
        />
        </FormField>
        <FormField layout="inline" label={t('marketing.channels.dialog.isActive', 'Active')}>
          <Checkbox
          id="marketing-channel-is-active"
          checked={isActive}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setIsActive(e.target.checked)}
        />
        </FormField>
      </Form>
    </Dialog>
  );
}
