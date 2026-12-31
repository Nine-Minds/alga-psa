'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IMarketingCampaign, MarketingCampaignStatus } from '@alga-psa/types';
import { createMarketingCampaign, updateMarketingCampaign } from '../actions/campaignActions';

const STATUSES: MarketingCampaignStatus[] = ['draft', 'active', 'completed', 'archived'];

// Campaign dates are date-only values: parse and serialize them in local
// calendar terms. `new Date('YYYY-MM-DD')` (UTC midnight) and
// `toISOString()` (UTC calendar) each shift the date by a day for users on
// the wrong side of UTC.
function toDateValue(value?: string | null): Date | undefined {
  if (!value) return undefined;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  if (!year || !month || !day) return undefined;
  return new Date(year, month - 1, day);
}

function toDateString(date?: Date): string | undefined {
  if (!date) return undefined;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function CampaignDialog({
  item,
  isOpen,
  onClose,
  onCompleted,
}: {
  item: IMarketingCampaign | null;
  isOpen: boolean;
  onClose: () => void;
  onCompleted: () => void;
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [sourceChannel, setSourceChannel] = useState('');
  const [status, setStatus] = useState<MarketingCampaignStatus>('draft');
  const [startDate, setStartDate] = useState<Date | undefined>(undefined);
  const [endDate, setEndDate] = useState<Date | undefined>(undefined);
  const submitting = React.useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setName(item?.name ?? '');
      setGoal(item?.goal ?? '');
      setSourceChannel(item?.source_channel ?? '');
      setStatus(item?.status ?? 'draft');
      setStartDate(toDateValue(item?.start_date));
      setEndDate(toDateValue(item?.end_date));
    }
  }, [isOpen, item]);

  const valid = name.trim().length > 0;

  const submit = async () => {
    if (submitting.current || !valid) return;
    submitting.current = true;
    setSaving(true);
    const payload = {
      name: name.trim(),
      goal: goal.trim() || null,
      source_channel: sourceChannel.trim() || null,
      status,
      start_date: toDateString(startDate) ?? null,
      end_date: toDateString(endDate) ?? null,
    };
    try {
      if (item) {
        await updateMarketingCampaign(item.campaign_id, payload);
        toast.success(t('marketing.campaigns.toast.updated', 'Campaign updated'));
      } else {
        await createMarketingCampaign(payload);
        toast.success(t('marketing.campaigns.toast.created', 'Campaign created'));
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
      id="marketing-campaign-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={
        item
          ? t('marketing.campaigns.dialog.editTitle', 'Edit campaign')
          : t('marketing.campaigns.dialog.createTitle', 'New campaign')
      }
      footer={
        <FormActions
          id="campaign-dialog"
          form="campaign-dialog-form"
          mode={item ? 'edit' : 'create'}
          cancelId="marketing-campaign-cancel"
          saveId="marketing-campaign-submit"
          onCancel={onClose}
          isSaving={saving}
        />
      }
    >
      <Form id="campaign-dialog-form" onSubmit={() => void submit()}>
        <FormField label={t('marketing.campaigns.dialog.name', 'Name')} required error={String((name) ?? '').trim() ? null : t('common:form.missing.enterName')}>
          <Input
          id="marketing-campaign-name"
          value={name}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
        />
        </FormField>
        <FormField label={t('marketing.campaigns.dialog.goal', 'Goal (optional)')}>
          <TextArea
          id="marketing-campaign-goal"
          value={goal}
          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setGoal(e.target.value)}
          rows={3}
        />
        </FormField>
        <FormField label={t('marketing.campaigns.dialog.sourceChannel', 'Source channel (optional)')}>
          <Input
          id="marketing-campaign-source-channel"
          value={sourceChannel}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSourceChannel(e.target.value)}
        />
        </FormField>
        <FormField label={t('marketing.campaigns.dialog.status', 'Status')}>
          <CustomSelect
          id="marketing-campaign-status"
          options={STATUSES.map((value) => ({
            value,
            label: t(`marketing.campaigns.status.${value}`, value),
          }))}
          value={status}
          onValueChange={(value: string) => setStatus(value as MarketingCampaignStatus)}
        />
        </FormField>
        <FormRow>
          <FormField label={t('marketing.campaigns.dialog.startDate', 'Start date')}>
            <DatePicker
            id="marketing-campaign-start-date"
            value={startDate}
            onChange={(date?: Date) => setStartDate(date)}
          />
          </FormField>
          <FormField label={t('marketing.campaigns.dialog.endDate', 'End date')}>
            <DatePicker
            id="marketing-campaign-end-date"
            value={endDate}
            onChange={(date?: Date) => setEndDate(date)}
          />
          </FormField>
        </FormRow>
      </Form>
    </Dialog>
  );
}
