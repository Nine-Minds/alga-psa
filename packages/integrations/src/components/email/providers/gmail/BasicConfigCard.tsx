"use client";

import React from 'react';
import { Input } from '@alga-psa/ui/components/Input';
import { SettingsField, SettingsSection, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface Props {
  form: any; // react-hook-form UseFormReturn of either CE or EE types
  hasAttemptedSubmit: boolean;
  title: string;
  description: string;
}

export function BasicConfigCard({ form, hasAttemptedSubmit, title, description }: Props) {
  const { t } = useTranslation('msp/email-providers');

  return (
    <SettingsSection title={title} description={description}>
      <div className="grid grid-cols-1 gap-field md:grid-cols-2">
        <SettingsField
          label={t('forms.gmail.basic.providerNameLabel', {
            defaultValue: 'Configuration name *',
          })}
          htmlFor="providerName"
          help={t('forms.gmail.basic.providerNameHelp', {
            defaultValue: 'Internal name used to identify this configuration. Not shown in outbound emails.',
          })}
        >
          <Input
            id="providerName"
            {...form.register('providerName')}
            placeholder={t('forms.gmail.basic.providerNamePlaceholder', {
              defaultValue: 'e.g., Support Gmail (internal)',
            })}
            className={hasAttemptedSubmit && form.formState.errors.providerName ? 'border-destructive' : ''}
          />
          {form.formState.errors.providerName && (
            <p className="mt-help text-sm text-destructive">{form.formState.errors.providerName.message as string}</p>
          )}
        </SettingsField>

        <SettingsField
          label={t('forms.gmail.basic.mailboxLabel', {
            defaultValue: 'Gmail address *',
          })}
          htmlFor="mailbox"
        >
          <Input
            id="mailbox"
            type="email"
            {...form.register('mailbox')}
            placeholder={t('forms.gmail.basic.mailboxPlaceholder', {
              defaultValue: 'support@client.com',
            })}
            className={hasAttemptedSubmit && form.formState.errors.mailbox ? 'border-destructive' : ''}
          />
          {form.formState.errors.mailbox && (
            <p className="mt-help text-sm text-destructive">{form.formState.errors.mailbox.message as string}</p>
          )}
        </SettingsField>
      </div>

      <SettingsField
        label={t('forms.gmail.basic.senderDisplayNameLabel', {
          defaultValue: 'Sender display name',
        })}
        htmlFor="senderDisplayName"
        help={t('forms.gmail.basic.senderDisplayNameHelp', {
          defaultValue: 'Display name shown in the From header on outbound ticket emails (replies, closures). Applied only when this mailbox matches the tenant\'s outbound ticketing-from address. Leave blank to fall back to the ticket\'s board name.',
        })}
      >
        <Input
          id="senderDisplayName"
          {...form.register('senderDisplayName')}
          placeholder={t('forms.gmail.basic.senderDisplayNamePlaceholder', {
            defaultValue: 'e.g., Acme Support',
          })}
        />
      </SettingsField>

      <SettingsSwitchField
        id="isActive"
        checked={form.watch('isActive')}
        onCheckedChange={(checked) => form.setValue('isActive', checked)}
        label={t('forms.gmail.basic.enableProvider', {
          defaultValue: 'Enable this provider',
        })}
      />
    </SettingsSection>
  );
}
