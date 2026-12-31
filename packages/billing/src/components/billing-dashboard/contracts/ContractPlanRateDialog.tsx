'use client'

import React, { useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ContractLineRateDialogProps {
  contractLine: {
    contract_line_id: string;
    contract_line_name: string;
    rate?: number | null;
    custom_rate?: number | null;
  };
  onClose: () => void;
  onSave: (contractLineId: string, rate: number) => void;
}

export function ContractLineRateDialog({ contractLine, onClose, onSave }: ContractLineRateDialogProps) {
  const { t } = useTranslation('msp/contracts');
  const [rate, setRate] = useState<number>(
    contractLine.rate !== undefined && contractLine.rate !== null ? contractLine.rate : 0
  );
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    onSave(contractLine.contract_line_id, rate);
  };

  return (
    <Dialog
      isOpen={true}
      onClose={onClose}
      title={t('contractLineRate.title', {
        defaultValue: 'Set custom rate for {{name}}',
        name: contractLine.contract_line_name,
      })}
      width="small"
      footer={
        <FormActions
          id="contract-line-rate"
          cancelId="cancel-rate-btn"
          saveId="save-rate-btn"
          mode="edit"
          onCancel={onClose}
          form="contract-plan-rate-form"
        />
      }
    >

      <Form id="contract-plan-rate-form" onSubmit={handleSubmit} error={error}>

        <FormField
          label={t('contractLineRate.fields.rate', { defaultValue: 'Rate' })}
          required
          error={(isNaN(rate) || rate < 0)
            ? t('contractLineRate.validation.validRateRequired', {
              defaultValue: 'Please enter a valid rate (must be a non-negative number)',
            })
            : null}
        >
          <CurrencyInput
            id="custom-rate"
            min={0}
            value={rate}
            onChange={(value) => setRate(value ?? 0)}
          />
        </FormField>

      </Form>
    </Dialog>
  );
}
