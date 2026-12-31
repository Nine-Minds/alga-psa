'use client'

import React, { useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { Switch } from '@alga-psa/ui/components/Switch';
import { currencyFractionDigits } from '@alga-psa/core';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { BillingTimingField } from './BillingTimingField';
import {
  isAdvanceTimingAllowedForLineType,
  resolveEffectiveBillingTiming,
} from '@shared/billingClients/contractLineTimingRule';

interface ContractLineEditDialogProps {
  line: {
    contract_line_id: string;
    contract_line_name?: string;
    /** Stored in cents. */
    rate?: number | null;
    /** Stored in cents. */
    custom_rate?: number | null;
    billing_timing?: 'arrears' | 'advance';
    /** Contract line type; Hourly and Usage lines always bill in arrears. */
    contract_line_type?: string | null;
    /** Verbatim invoice line text; falls back to the line name when null. */
    invoice_line_description?: string | null;
    /** Muted second line under the bundle title (Fixed lines only). */
    invoice_line_subtitle?: string | null;
    /** Whether partial-period proration is enabled (Fixed lines only). */
    enable_proration?: boolean;
  };
  /** Currency of the contract or template being edited; shown as the input symbol. */
  currencyCode?: string | null;
  /**
   * True for a contract template: its rate is stored in the currency's own minor
   * units (0 digits for JPY), unlike contracts which keep the historical cents scale.
   */
  exactMinorUnits?: boolean;
  onClose: () => void;
  onSave: (
    contractLineId: string,
    rateCents: number,
    billingTiming: 'arrears' | 'advance',
    invoiceLineDescription: string | null,
    /** Fixed lines only; undefined leaves the stored subtitle untouched. */
    invoiceLineSubtitle?: string | null,
    /** Fixed lines only; undefined leaves proration untouched. */
    enableProration?: boolean,
  ) => Promise<void>;
}

export function ContractLineEditDialog({ line, currencyCode, exactMinorUnits, onClose, onSave }: ContractLineEditDialogProps) {
  const { t } = useTranslation('msp/contracts');
  const initialRateCents =
    line.rate !== undefined && line.rate !== null
      ? Math.round(Number(line.rate))
      : line.custom_rate !== undefined && line.custom_rate !== null
        ? Math.round(Number(line.custom_rate))
        : 0;

  const scale = 10 ** (exactMinorUnits && currencyCode ? currencyFractionDigits(currencyCode) : 2);

  const [rate, setRate] = useState(initialRateCents / scale);
  const [billingTiming, setBillingTiming] = useState<'arrears' | 'advance'>(
    resolveEffectiveBillingTiming(line.contract_line_type, line.billing_timing)
  );
  const [invoiceLineDescription, setInvoiceLineDescription] = useState<string>(
    line.invoice_line_description ?? ''
  );
  const isFixed = line.contract_line_type === 'Fixed';
  const [invoiceSubtitle, setInvoiceSubtitle] = useState(line.invoice_line_subtitle ?? '');
  const [enableProration, setEnableProration] = useState<boolean>(Boolean(line.enable_proration));
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (isSaving) return;
    const rateCents = Math.round(rate * scale);

    setIsSaving(true);
    try {
      await onSave(
        line.contract_line_id,
        rateCents,
        resolveEffectiveBillingTiming(line.contract_line_type, billingTiming),
        invoiceLineDescription.trim() || null,
        isFixed ? invoiceSubtitle.trim() || null : undefined,
        isFixed ? enableProration : undefined,
      );
    } catch (err) {
      console.error('Failed to save contract line:', err);
      setError(err instanceof Error
        ? err.message
        : t('contractLineEdit.errors.failedToSaveChanges', {
          defaultValue: 'Failed to save changes',
        }));
      setIsSaving(false);
    }
  };

  return (
    <Dialog
      isOpen={true}
      onClose={onClose}
      title={t('contractLineEdit.title', {
        defaultValue: 'Edit contract line: {{name}}',
        name: line.contract_line_name ?? t('contractLineEdit.values.unnamedLine', { defaultValue: 'Unnamed line' }),
      })}
      footer={
        <FormActions
          id="edit-line"
          cancelId="cancel-edit-line-btn"
          saveId="save-edit-line-btn"
          mode="edit"
          isSaving={isSaving}
          onCancel={onClose}
          form="contract-line-edit-form"
        />
      }
    >
      <Form id="contract-line-edit-form" onSubmit={handleSubmit} error={error}>

        <FormField label={t('contractLineEdit.fields.rate', { defaultValue: 'Rate' })}>
          <CurrencyInput
            id="contract-line-rate"
            currencyCode={currencyCode ?? undefined}
            min={0}
            value={rate}
            onChange={(value) => setRate(value ?? 0)}
          />
        </FormField>

        <FormField
          label={t('contractLineEdit.fields.invoiceText', { defaultValue: 'Invoice line text' })}
          help={t('contractLineEdit.fields.invoiceTextHelp', {
            defaultValue: 'This text prints verbatim on the recurring invoice line.',
          })}
        >
          <Input
            id="contract-line-invoice-text"
            type="text"
            value={invoiceLineDescription}
            onChange={(e) => setInvoiceLineDescription(e.target.value)}
            placeholder={t('contractLineEdit.fields.invoiceTextPlaceholder', {
              defaultValue: 'Printed on the invoice; defaults to the line name',
            })}
          />
        </FormField>

        {isFixed && (
          <FormField
            label={t('contractLineEdit.fields.invoiceSubtitle', { defaultValue: 'Invoice subtitle' })}
            help={t('contractLineEdit.fields.invoiceSubtitleHelp', {
              defaultValue: 'A muted second line under the invoice line text.',
            })}
          >
            <Input
              id="contract-line-invoice-subtitle"
              type="text"
              value={invoiceSubtitle}
              onChange={(e) => setInvoiceSubtitle(e.target.value)}
            />
          </FormField>
        )}

        <FormField
          label={t('contractLineEdit.fields.billingTimingQuestion', {
            defaultValue: 'When should this line be billed?',
          })}
          help={!isAdvanceTimingAllowedForLineType(line.contract_line_type)
            ? t('billingTimingField.nonFixedHelp', {
              defaultValue: 'Hourly and usage lines always bill in arrears, after the work happens.',
            })
            : billingTiming === 'arrears'
              ? t('contractLineEdit.timingDescriptions.arrears', {
                defaultValue: 'Charges will be billed after the service is provided',
              })
              : t('contractLineEdit.timingDescriptions.advance', {
                defaultValue: 'Charges will be billed before the service is provided',
              })}
        >
          <BillingTimingField
            id="billing-timing"
            lineType={line.contract_line_type}
            value={billingTiming}
            onChange={setBillingTiming}
            hideHelp
          />
        </FormField>

        {isFixed && (
          <FormField
            layout="inline"
            label={t('wizardFixed.proration.label', { defaultValue: 'Adjust for partial periods' })}
            help={t('wizardFixed.proration.tooltip', {
              defaultValue: 'Adjust the recurring fee when contract dates cover only part of a service period.',
            })}
          >
            <Switch id="contract-line-enable-proration" checked={enableProration} onCheckedChange={setEnableProration} />
          </FormField>
        )}

      </Form>
    </Dialog>
  );
}
