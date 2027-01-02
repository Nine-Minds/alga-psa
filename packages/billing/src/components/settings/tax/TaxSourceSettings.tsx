'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import toast from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { SettingsField, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { Calculator, Cloud } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

import { TaxSource } from '@alga-psa/types';
import {
  getTenantTaxSettings,
  updateTenantTaxSettings,
} from '../../../actions/taxSettingsActions';

interface LocalTaxSettings {
  default_tax_source: TaxSource;
  allow_external_tax_override: boolean;
}

interface TaxSourceSettingsProps {
  isReadOnly?: boolean;
  /**
   * Revision bumped by the shared parent when tenant tax settings change
   * elsewhere (e.g. the delegation banner enabling external tax). When it
   * changes, this component refetches so its saved-state baseline stays fresh.
   */
  settingsRevision?: number;
  /** Notifies the shared parent that this component changed tenant tax settings. */
  onSettingsChanged?: () => void;
}

type ReturnedActionError = ActionMessageError | ActionPermissionError;

const isReturnedActionError = (value: unknown): value is ReturnedActionError =>
  isActionMessageError(value) || isActionPermissionError(value);

export function TaxSourceSettings({
  isReadOnly = false,
  settingsRevision = 0,
  onSettingsChanged,
}: TaxSourceSettingsProps) {
  const { t } = useTranslation('msp/billing-settings');
  const [settings, setSettings] = useState<LocalTaxSettings>({
    default_tax_source: 'internal',
    allow_external_tax_override: true, // Always enabled
  });
  const [originalSettings, setOriginalSettings] = useState<LocalTaxSettings | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const lastSettingsRevisionRef = useRef(settingsRevision);

  const fetchSettings = useCallback(async (showLoading = true) => {
    if (showLoading) {
      setIsLoading(true);
    }
    try {
      const fetchedSettings = await getTenantTaxSettings();
      if (isReturnedActionError(fetchedSettings)) {
        handleError(fetchedSettings, t('tax.source.errors.load', { defaultValue: 'Failed to load tax source settings.' }));
        return;
      }
      if (fetchedSettings) {
        const mappedSettings: LocalTaxSettings = {
          default_tax_source: fetchedSettings.default_tax_source,
          allow_external_tax_override: true, // Always enabled
        };
        setSettings(mappedSettings);
        setOriginalSettings(mappedSettings);
      }
    } catch (error) {
      handleError(error, t('tax.source.errors.load', { defaultValue: 'Failed to load tax source settings.' }));
    } finally {
      if (showLoading) {
        setIsLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  // Refetch when a sibling mutates the shared tenant tax settings. This keeps
  // both the displayed value and the saved-state baseline in sync, so the form
  // does not show a phantom dirty/disabled state against stale data.
  useEffect(() => {
    if (lastSettingsRevisionRef.current === settingsRevision) {
      return;
    }
    lastSettingsRevisionRef.current = settingsRevision;
    void fetchSettings(false);
  }, [settingsRevision, fetchSettings]);

  const handleSave = async () => {
    setIsSaving(true);
    try {
      // Always set allow_external_tax_override to true
      const result = await updateTenantTaxSettings({
        ...settings,
        allow_external_tax_override: true,
      });
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }
      setOriginalSettings({ ...settings, allow_external_tax_override: true });
      toast.success(t('tax.source.toast.saved', { defaultValue: 'Tax source settings saved successfully.' }));
      onSettingsChanged?.();
    } catch (error: any) {
      handleError(error, t('tax.source.errors.save', { defaultValue: 'Failed to save settings.' }));
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    if (originalSettings) {
      setSettings(originalSettings);
    }
  };

  const hasChanges = JSON.stringify(settings) !== JSON.stringify(originalSettings);

  const group = {
    id: 'tax-source-settings-card',
    title: t('tax.source.title', { defaultValue: 'Tax calculation source' }),
    description: t('tax.source.description', {
      defaultValue:
        'Choose whether taxes on invoices are calculated by AlgaPSA or by your external accounting system.',
    }),
  };

  if (isLoading) {
    return (
      <SettingsSection {...group}>
        <LoadingIndicator
          spinnerProps={{ size: 'sm' }}
          text={t('tax.source.loading', { defaultValue: 'Loading settings...' })}
        />
      </SettingsSection>
    );
  }

  return (
    <SettingsSection {...group}>
      <SettingsField
        label={t('tax.source.fields.defaultMethod.label', {
          defaultValue: 'Default tax calculation method'
        })}
      >
        <RadioGroup
          id="tax-source"
          name="tax-source"
          value={settings.default_tax_source}
          onChange={(value) => setSettings({ ...settings, default_tax_source: value as TaxSource })}
          disabled={isReadOnly}
          options={[
            {
              value: 'internal',
              label: t('tax.source.options.internal.label', { defaultValue: 'Internal (AlgaPSA)' }),
              description: t('tax.source.options.internal.description', {
                defaultValue: 'Taxes are calculated automatically based on tax rates configured in AlgaPSA.'
              }),
              icon: <Calculator className="h-4 w-4" />,
            },
            {
              value: 'external',
              label: t('tax.source.options.external.label', {
                defaultValue: 'External (accounting package)'
              }),
              description: t('tax.source.options.external.description', {
                defaultValue: 'Invoices are exported without tax. Tax is calculated by your accounting system and imported back.'
              }),
              icon: <Cloud className="h-4 w-4" />,
            },
          ]}
        />
      </SettingsField>

      {settings.default_tax_source === 'external' && (
        <Alert variant="info" showIcon>
          <AlertDescription>
            <p className="font-medium">
              {t('tax.source.workflow.title', { defaultValue: 'External tax calculation workflow' })}
            </p>
            <ol className="list-decimal list-inside mt-head space-y-fact text-sm">
              <li>{t('tax.source.workflow.step1', { defaultValue: 'Invoice is created without tax amounts' })}</li>
              <li>{t('tax.source.workflow.step2', {
                defaultValue: 'Invoice is exported to your connected accounting system (QuickBooks, Xero, etc.)'
              })}</li>
              <li>{t('tax.source.workflow.step3', {
                defaultValue: 'Tax is calculated by the accounting system based on its tax rules'
              })}</li>
              <li>{t('tax.source.workflow.step4', { defaultValue: 'Tax amounts are imported back to AlgaPSA' })}</li>
              <li>{t('tax.source.workflow.step5', {
                defaultValue: 'Invoice totals are updated with the imported tax'
              })}</li>
            </ol>
            <p className="mt-block text-sm text-muted-foreground">
              {t('tax.source.workflow.note', {
                defaultValue: 'The accounting system used is determined automatically based on which system you export the invoice to.'
              })}
            </p>
            <p className="mt-block text-sm font-medium text-[rgb(var(--color-accent-800))]">
              {t('tax.source.workflow.warning', {
                defaultValue: 'Important: invoices for clients using external tax cannot be finalized until their tax has been imported back from your accounting system. This requires a connected accounting integration (QuickBooks or Xero) and exporting the invoice there first. Without it, these invoices will stay stuck in Draft — switch an individual invoice back to internal tax to finalize it in Alga.'
              })}
            </p>
          </AlertDescription>
        </Alert>
      )}

      {!isReadOnly && (
        <FormActions
          id="tax-source-settings"
          cancelId="cancel-tax-source-settings-button"
          saveId="save-tax-source-settings-button"
          mode="edit"
          isSaving={isSaving}
          saveDisabled={!hasChanges}
          onCancel={hasChanges ? handleCancel : undefined}
          onSave={handleSave}
        />
      )}
    </SettingsSection>
  );
}

export default TaxSourceSettings;
