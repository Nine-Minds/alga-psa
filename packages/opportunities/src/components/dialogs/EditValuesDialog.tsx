'use client';

import React, { useState } from 'react';
import { Form } from '@alga-psa/ui/components/Form';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  OpportunityValueFields,
  amountsToCents,
  centsToAmounts,
  type OpportunityValueAmounts,
  type OpportunityValueCents,
} from './OpportunityValueFields';

/** Manual value entry, available only until an accepted quote takes ownership of the numbers. */
export function EditValuesDialog({
  isOpen,
  onClose,
  currencyCode,
  initial,
  onSubmit,
}: {
  isOpen: boolean;
  onClose: () => void;
  currencyCode: string;
  initial: OpportunityValueCents;
  onSubmit: (values: OpportunityValueCents & { currency_code: string }) => Promise<void> | void;
}) {
  const { t } = useTranslation('msp/opportunities');
  const [currency, setCurrency] = useState(currencyCode);
  const [amounts, setAmounts] = useState<OpportunityValueAmounts>(() => centsToAmounts(initial, currencyCode));
  const pending = React.useRef(false);
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    try {
      await onSubmit({ ...amountsToCents(amounts, currency), currency_code: currency });
      onClose();
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog
      id="opportunity-edit-values-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('opportunities.valuesDialog.title', 'Estimated value')}
      footer={
        <FormActions
          id="opportunity-values"
          mode="edit"
          isSaving={saving}
          onCancel={onClose}
          form="opportunity-values-form"
        />
      }
    >
      <Form id="opportunity-values-form" onSubmit={submit}>
        <p className="text-[13px] text-[rgb(var(--color-text-500))]">
          {t(
            'opportunities.valuesDialog.note',
            'These are your estimates. An accepted quote replaces them with the real numbers.'
          )}
        </p>
        <OpportunityValueFields
          idPrefix="opportunity-values"
          currencyCode={currency}
          onCurrencyChange={setCurrency}
          amounts={amounts}
          onAmountsChange={setAmounts}
        />
      </Form>
    </Dialog>
  );
}
