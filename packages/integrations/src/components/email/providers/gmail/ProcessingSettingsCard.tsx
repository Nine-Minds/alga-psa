"use client";

import React from 'react';
import { Input } from '@alga-psa/ui/components/Input';
import { SettingsField, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface Props {
  form: any; // react-hook-form UseFormReturn
  title: string;
  description: string;
}

export function ProcessingSettingsCard({ form, title, description }: Props) {
  const { t } = useTranslation('msp/email-providers');

  return (
    <SettingsSection title={title} description={description}>
      <SettingsField
        label={t('forms.gmail.processing.labelFiltersLabel', {
          defaultValue: 'Gmail labels to monitor',
        })}
        htmlFor="labelFilters"
        help={t('forms.gmail.processing.labelFiltersHelp', {
          defaultValue: 'Comma-separated list of Gmail labels to monitor (default: INBOX)',
        })}
      >
        <Input
          id="labelFilters"
          {...form.register('labelFilters')}
          placeholder={t('forms.gmail.processing.labelFiltersPlaceholder', {
            defaultValue: 'INBOX, Support, Custom Label',
          })}
        />
      </SettingsField>
    </SettingsSection>
  );
}
