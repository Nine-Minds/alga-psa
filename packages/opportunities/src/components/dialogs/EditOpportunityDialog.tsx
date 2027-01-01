'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { OpportunityType } from '@alga-psa/types';

const TYPES: OpportunityType[] = ['new_logo', 'expansion', 'renewal', 'project'];
const TYPE_DEFAULTS: Record<OpportunityType, string> = {
  new_logo: 'New client',
  expansion: 'Expansion',
  renewal: 'Renewal',
  project: 'Project',
};

export interface EditOpportunityInput {
  title: string;
  opportunity_type: OpportunityType;
  next_action: string;
  next_action_due: string;
  expected_close_date: string | null;
}

export function EditOpportunityDialog({
  isOpen,
  onClose,
  initial,
  onSubmit,
}: {
  isOpen: boolean;
  onClose: () => void;
  initial: EditOpportunityInput;
  onSubmit: (input: EditOpportunityInput) => Promise<void> | void;
}) {
  const { t } = useTranslation('msp/opportunities');
  const [title, setTitle] = useState(initial.title);
  const [type, setType] = useState(initial.opportunity_type);
  const [nextAction, setNextAction] = useState(initial.next_action);
  const [due, setDue] = useState<Date | undefined>(() => new Date(initial.next_action_due));
  const [expectedClose, setExpectedClose] = useState<Date | undefined>(() =>
    initial.expected_close_date ? new Date(`${initial.expected_close_date}T12:00:00`) : undefined
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setTitle(initial.title);
    setType(initial.opportunity_type);
    setNextAction(initial.next_action);
    setDue(new Date(initial.next_action_due));
    setExpectedClose(initial.expected_close_date ? new Date(`${initial.expected_close_date.slice(0, 10)}T12:00:00`) : undefined);
  }, [initial, isOpen]);

  const valid = title.trim().length > 0 && nextAction.trim().length > 0 && due != null;

  const submit = async () => {
    if (saving) return;
    if (!valid || !due) return;
    setSaving(true);
    try {
      await onSubmit({
        title: title.trim(),
        opportunity_type: type,
        next_action: nextAction.trim(),
        next_action_due: due.toISOString(),
        expected_close_date: expectedClose ? expectedClose.toISOString().slice(0, 10) : null,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      id="opportunity-edit-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('opportunities.editDialog.title', 'Edit opportunity')}
      footer={
          <FormActions
            id="opportunity-edit"
            saveId="opportunity-edit-submit"
            mode="edit"
            isSaving={saving}
            onCancel={onClose}
            form="edit-opportunity-form"
            size="sm"
          />
      }
    >
      <Form id="edit-opportunity-form" onSubmit={submit}>
        <FormField label={t('opportunities.createDialog.dealTitle', 'Title')} required error={String((title) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
          <Input
          id="opportunity-edit-title"
          value={title}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => setTitle(event.target.value)}
        />
        </FormField>
        <FormField label={t('common:form.label.type', 'Type')}>
          <CustomSelect
            id="opportunity-edit-type"
            options={TYPES.map((value) => ({
              value,
              label: t(`opportunities.type.${value}`, TYPE_DEFAULTS[value]),
            }))}
            value={type}
            onValueChange={(value: string) => setType(value as OpportunityType)}
          />
        </FormField>
        <FormField label={t('opportunities.detail.nextAction', 'Next action')} required error={String((nextAction) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
          <Input
          id="opportunity-edit-next-action"
          value={nextAction}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => setNextAction(event.target.value)}
        />
        </FormField>
        <FormRow>
          <FormField label={t('opportunities.createDialog.due', 'Due')} required error={String((due) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
            <DatePicker
            id="opportunity-edit-next-due"
            value={due}
            onChange={setDue}
          />
          </FormField>
          <FormField label={t('opportunities.createDialog.expectedClose', 'Expected close')}>
            <DatePicker
            id="opportunity-edit-expected-close"
            value={expectedClose}
            onChange={setExpectedClose}
            clearable
          />
          </FormField>
        </FormRow>

      </Form>
    </Dialog>
  );
}
