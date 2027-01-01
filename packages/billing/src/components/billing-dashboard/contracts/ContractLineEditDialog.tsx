'use client'

import React, { useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Label } from '@alga-psa/ui/components/Label';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Input } from '@alga-psa/ui/components/Input';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertCircle } from 'lucide-react';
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
      className="max-w-md"
      footer={(
        <FormActions
          id="edit-line"
          cancelId="cancel-edit-line-btn"
          saveId="save-edit-line-btn"
          mode="edit"
          isSaving={isSaving}
          onCancel={onClose}
          onSave={() => (document.getElementById('contract-line-edit-form') as HTMLFormElement | null)?.requestSubmit()}
        />
      )}
    >
      <DialogContent>
        <form id="contract-line-edit-form" onSubmit={handleSubmit} className="space-y-field">
          {error && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {/* Custom Rate Section */}
          <div className="space-y-field">
            <h4 className="font-medium text-sm">{t('contractLineEdit.sections.pricing', { defaultValue: 'Pricing' })}</h4>

            <div>
              <Label htmlFor="contract-line-rate">{t('contractLineEdit.fields.rate', { defaultValue: 'Rate' })}</Label>
              <CurrencyInput
                id="contract-line-rate"
                currencyCode={currencyCode ?? undefined}
                min={0}
                value={rate}
                onChange={(value) => setRate(value ?? 0)}
              />
            </div>

            <div>
              <Label htmlFor="contract-line-invoice-text">
                {t('contractLineEdit.fields.invoiceText', { defaultValue: 'Invoice line text' })}
              </Label>
              <Input
                id="contract-line-invoice-text"
                type="text"
                value={invoiceLineDescription}
                onChange={(e) => setInvoiceLineDescription(e.target.value)}
                placeholder={t('contractLineEdit.fields.invoiceTextPlaceholder', {
                  defaultValue: 'Printed on the invoice; defaults to the line name',
                })}
              />
              <p className="text-xs text-muted-foreground mt-help">
                {t('contractLineEdit.fields.invoiceTextHelp', {
                  defaultValue: 'This text prints verbatim on the recurring invoice line.',
                })}
              </p>
            </div>

            {isFixed && (
              <div>
                <Label htmlFor="contract-line-invoice-subtitle">
                  {t('contractLineEdit.fields.invoiceSubtitle', { defaultValue: 'Invoice subtitle' })}
                </Label>
                <Input
                  id="contract-line-invoice-subtitle"
                  type="text"
                  value={invoiceSubtitle}
                  onChange={(e) => setInvoiceSubtitle(e.target.value)}
                />
                <p className="text-xs text-muted-foreground mt-help">
                  {t('contractLineEdit.fields.invoiceSubtitleHelp', {
                    defaultValue: 'A muted second line under the invoice line text.',
                  })}
                </p>
              </div>
            )}
          </div>

          {/* Billing Timing Section */}
          <div className="space-y-head border-t pt-field">
            <h4 className="font-medium text-sm">
              {t('contractLineEdit.sections.billingTiming', { defaultValue: 'Billing timing' })}
            </h4>

            <div>
              <Label htmlFor="billing-timing">
                {t('contractLineEdit.fields.billingTimingQuestion', {
                  defaultValue: 'When should this line be billed?',
                })}
              </Label>
              <BillingTimingField
                id="billing-timing"
                lineType={line.contract_line_type}
                value={billingTiming}
                onChange={setBillingTiming}
                hideHelp
              />
              <p className="text-xs text-muted-foreground mt-help">
                {!isAdvanceTimingAllowedForLineType(line.contract_line_type)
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
              </p>
            </div>
          </div>

          {isFixed && (
            <div className="space-y-fact border-t pt-field">
              <SwitchWithLabel
                id="contract-line-enable-proration"
                label={t('wizardFixed.proration.label', {
                  defaultValue: 'Adjust for partial periods',
                })}
                checked={enableProration}
                onCheckedChange={setEnableProration}
              />
              <p className="text-xs text-muted-foreground">
                {t('wizardFixed.proration.tooltip', {
                  defaultValue: 'Adjust the recurring fee when contract dates cover only part of a service period.',
                })}
              </p>
            </div>
          )}

        </form>
      </DialogContent>
    </Dialog>
  );
}
