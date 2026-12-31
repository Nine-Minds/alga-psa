'use client';

import React from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useBillingFrequencyOptions } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { Coins, FileText, Repeat, StickyNote } from 'lucide-react';
import { TemplateWizardData } from '../TemplateWizard';

interface TemplateContractBasicsStepProps {
  data: TemplateWizardData;
  updateData: (data: Partial<TemplateWizardData>) => void;
  nameError?: string;
}

export function TemplateContractBasicsStep({
  data,
  updateData,
  nameError,
}: TemplateContractBasicsStepProps) {
  const { t } = useTranslation('msp/contracts');
  const billingFrequencyOptions = useBillingFrequencyOptions();

  return (
    <div className="space-y-field" data-automation-id="template-contract-basics-step">
      <div className="mb-block">
        <h3 className="text-lg font-semibold mb-title">
          {t('templateBasics.heading', { defaultValue: 'Template basics' })}
        </h3>
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('templateBasics.description', {
            defaultValue:
              'Name this contract template and capture high-level guidance. Pricing and client specifics will be finalized when the template is applied to a client.',
          })}
        </p>
      </div>

      <div className="space-y-label">
        <Label htmlFor="template-name" className="flex items-center gap-toolbar">
          <FileText className="h-4 w-4" />
          {t('templateBasics.fields.templateName', { defaultValue: 'Template name *' })}
        </Label>
        <Input
          id="template-name"
          type="text"
          value={data.contract_name}
          onChange={(event) => updateData({ contract_name: event.target.value })}
          placeholder={t('templateBasics.placeholders.templateName', {
            defaultValue: 'Managed services starter, Premium support bundle, etc.',
          })}
          className={nameError ? 'border-red-500' : ''}
        />
        {nameError && (
          <p className="text-xs text-red-600">
            {nameError}
          </p>
        )}
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('templateBasics.help.templateName', {
            defaultValue: 'Use a descriptive name so teams can quickly identify the right template.',
          })}
        </p>
      </div>

      <div className="space-y-label">
        <Label htmlFor="template-description" className="flex items-center gap-toolbar">
          <StickyNote className="h-4 w-4" />
          {t('templateBasics.fields.internalNotes', { defaultValue: 'Internal notes' })}
        </Label>
        <TextArea
          id="template-description"
          value={data.description ?? ''}
          onChange={(event) => updateData({ description: event.target.value })}
          placeholder={t('templateBasics.placeholders.internalNotes', {
            defaultValue:
              'Describe where this template applies, onboarding tips, or approval requirements.',
          })}
          className="min-h-[96px]"
        />
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('templateBasics.help.internalNotes', {
            defaultValue:
              'These notes stay with the template to provide context when teammates use it.',
          })}
        </p>
      </div>

      <div className="space-y-label">
        <Label htmlFor="template-billing-frequency" className="flex items-center gap-toolbar">
          <Repeat className="h-4 w-4" />
          {t('templateBasics.fields.recommendedBillingFrequency', {
            defaultValue: 'Recommended billing frequency *',
          })}
        </Label>
        <CustomSelect
          id="template-billing-frequency"
          options={billingFrequencyOptions}
          value={data.billing_frequency}
          onValueChange={(value) => updateData({ billing_frequency: value })}
          placeholder={t('templateBasics.placeholders.billingFrequency', {
            defaultValue: 'Select billing cadence',
          })}
        />
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('templateBasics.help.billingFrequency', {
            defaultValue:
              'Sets the default cadence when the template is applied. It can still be adjusted per client.',
          })}
        </p>
        {/* A template has no client, so no cycle can be named here. Under the
            default (client schedule) the engine bills one client period at a
            time and ignores this value, so say when it applies. */}
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {(data.cadence_owner ?? 'client') === 'client'
            ? t('templateBasics.help.billingFrequencyFollowsClient', {
                defaultValue:
                  "Lines that invoice on the client's billing schedule follow that client's billing cycle instead, or their billing profile's if it sets one; their rate is charged once per billing period.",
              })
            : t('templateBasics.help.billingFrequencyContractCadence', {
                defaultValue: "Applies when lines bill on the contract's own cadence.",
              })}
        </p>
      </div>

      <div className="space-y-label">
        <Label htmlFor="template-currency" className="flex items-center gap-toolbar">
          <Coins className="h-4 w-4" />
          {t('templateWizard.currency', { defaultValue: 'Base currency *' })}
        </Label>
        <CurrencyPicker
          id="template-currency"
          value={data.currency_code}
          onValueChange={(value) => updateData({ currency_code: value })}
        />
        <p className="text-xs text-[rgb(var(--color-text-400))]">
          {t('templateBasics.help.currency', {
            defaultValue:
              'Rates entered in this wizard are in this currency. Prices for other currencies can be added on the template afterwards. Amounts are never converted.',
          })}
        </p>
      </div>
    </div>
  );
}
