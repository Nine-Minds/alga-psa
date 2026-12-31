'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IMarketingCampaign, IMarketingCaptureForm } from '@alga-psa/types';
import { createCaptureForm, updateCaptureForm } from '../actions/formActions';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/;

export function CaptureFormDialog({
  item,
  isOpen,
  onClose,
  campaigns,
  onCompleted,
}: {
  item: IMarketingCaptureForm | null;
  isOpen: boolean;
  onClose: () => void;
  campaigns: IMarketingCampaign[];
  onCompleted: () => void;
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [campaignId, setCampaignId] = useState('');
  const [createsSuggestion, setCreatesSuggestion] = useState(true);
  const [isActive, setIsActive] = useState(true);
  const submitting = React.useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setName(item?.name ?? '');
      setSlug(item?.slug ?? '');
      setDescription(item?.description ?? '');
      setCampaignId(item?.campaign_id ?? '');
      setCreatesSuggestion(item?.creates_suggestion ?? true);
      setIsActive(item?.is_active ?? true);
    }
  }, [isOpen, item]);

  const slugValid = item != null || SLUG_PATTERN.test(slug);
  const valid = name.trim().length > 0 && slugValid;

  const submit = async () => {
    if (submitting.current || !valid) return;
    submitting.current = true;
    setSaving(true);
    try {
      if (item) {
        await updateCaptureForm(item.form_id, {
          name: name.trim(),
          description: description.trim() || null,
          campaign_id: campaignId || null,
          creates_suggestion: createsSuggestion,
          is_active: isActive,
        });
        toast.success(t('marketing.forms.toast.updated', 'Form updated'));
      } else {
        await createCaptureForm({
          name: name.trim(),
          slug: slug.trim(),
          description: description.trim() || null,
          campaign_id: campaignId || undefined,
          creates_suggestion: createsSuggestion,
          is_active: isActive,
        });
        toast.success(t('marketing.forms.toast.created', 'Form created'));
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
      id="marketing-capture-form-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={
        item
          ? t('marketing.forms.dialog.editTitle', 'Edit form')
          : t('marketing.forms.dialog.createTitle', 'New capture form')
      }
      footer={
        <FormActions
          id="capture-form-dialog"
          form="capture-form-dialog-form"
          mode={item ? 'edit' : 'create'}
          cancelId="marketing-capture-form-cancel"
          saveId="marketing-capture-form-submit"
          onCancel={onClose}
          isSaving={saving}
        />
      }
    >
      <Form id="capture-form-dialog-form" onSubmit={() => void submit()}>
        <FormField label={t('marketing.forms.dialog.name', 'Name')} required error={String((name) ?? '').trim() ? null : t('common:form.missing.enterName')}>
          <Input
          id="marketing-capture-form-name"
          value={name}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
        />
        </FormField>
        {!item && (
          <FormField
            label={t('marketing.forms.dialog.slug', 'Slug')}
            required
            error={!slugValid ? t('marketing.forms.dialog.slugInvalid', 'Invalid slug') : undefined}
            help={t(
              'marketing.forms.dialog.slugHint',
              'Lowercase letters, digits, and dashes (e.g. demo-request). Used in the public capture URL.'
            )}
          >
            <Input
              id="marketing-capture-form-slug"
              value={slug}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSlug(e.target.value)}
            />
          </FormField>
        )}
        <FormField label={t('marketing.forms.dialog.description', 'Description (optional)')}>
          <TextArea
          id="marketing-capture-form-description"
          value={description}
          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setDescription(e.target.value)}
          rows={2}
        />
        </FormField>
        <FormField label={t('marketing.forms.dialog.campaign', 'Campaign (optional)')}>
          <CustomSelect
          id="marketing-capture-form-campaign"
          options={campaigns.map((campaign) => ({ value: campaign.campaign_id, label: campaign.name }))}
          value={campaignId}
          onValueChange={setCampaignId}
          placeholder={t('marketing.forms.dialog.noCampaign', 'No campaign')}
          allowClear
        />
        </FormField>
        <FormField layout="inline" label={t('marketing.forms.dialog.createsSuggestion', 'Create an opportunity suggestion per submission')}>
          <Checkbox
          id="marketing-capture-form-creates-suggestion"
          checked={createsSuggestion}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCreatesSuggestion(e.target.checked)}
        />
        </FormField>
        <FormField layout="inline" label={t('marketing.forms.dialog.isActive', 'Active (accepts submissions)')}>
          <Checkbox
          id="marketing-capture-form-is-active"
          checked={isActive}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setIsActive(e.target.checked)}
        />
        </FormField>
      </Form>
    </Dialog>
  );
}
