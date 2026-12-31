'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { SettingsField, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { ITaxRate } from '@alga-psa/types';
import { getTaxRates } from '../../../actions/taxRateActions';
import {
  getTenantTaxSettings,
  updateDefaultTaxRateSetting,
} from '../../../actions/taxSettingsActions';

const UNSET_VALUE = '__no_default__';

type ReturnedActionError = ActionMessageError | ActionPermissionError;
const isReturnedActionError = (value: unknown): value is ReturnedActionError =>
  isActionMessageError(value) || isActionPermissionError(value);

interface DefaultTaxRateSettingsProps {
  isReadOnly?: boolean;
  settingsRevision?: number;
  onSettingsChanged?: () => void;
}

export function DefaultTaxRateSettings({
  isReadOnly = false,
  settingsRevision = 0,
  onSettingsChanged,
}: DefaultTaxRateSettingsProps) {
  const { t } = useTranslation('msp/billing-settings');
  const [taxRates, setTaxRates] = useState<ITaxRate[]>([]);
  const [selectedId, setSelectedId] = useState<string>(UNSET_VALUE);
  const [savedId, setSavedId] = useState<string>(UNSET_VALUE);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isInvalid, setIsInvalid] = useState(false);

  const fetchState = useCallback(async () => {
    setIsLoading(true);
    try {
      const [rates, settings] = await Promise.all([getTaxRates(), getTenantTaxSettings()]);
      if (isReturnedActionError(rates)) {
        handleError(rates, t('tax.defaultRate.errors.load', { defaultValue: 'Failed to load the default tax rate.' }));
        return;
      }
      if (isReturnedActionError(settings)) {
        handleError(settings, t('tax.defaultRate.errors.load', { defaultValue: 'Failed to load the default tax rate.' }));
        return;
      }
      setTaxRates(rates.filter((rate) => rate.is_active !== false));
      const stored = settings?.default_tax_rate_id ?? null;
      setIsInvalid(Boolean(settings?.default_tax_rate_invalid));
      setSelectedId(stored ?? UNSET_VALUE);
      setSavedId(stored ?? UNSET_VALUE);
    } catch (err) {
      handleError(err, t('tax.defaultRate.errors.load', { defaultValue: 'Failed to load the default tax rate.' }));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  useEffect(() => {
    if (settingsRevision > 0) {
      void fetchState();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsRevision]);

  const options = useMemo(() => {
    const rateOptions = taxRates.map((rate) => {
      const description = rate.description || rate.region_code;
      const percentage = Number(rate.tax_percentage);
      const label = `${description} — ${Number.isFinite(percentage) ? percentage.toFixed(2) : '0.00'}% (${rate.region_code})`;
      return { value: rate.tax_rate_id, label };
    });
    return [
      {
        value: UNSET_VALUE,
        label: t('tax.defaultRate.options.none', {
          defaultValue: 'No tenant default',
        }),
      },
      ...rateOptions,
    ];
  }, [taxRates, t]);

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const result = await updateDefaultTaxRateSetting(selectedId === UNSET_VALUE ? null : selectedId);
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }
      setSavedId(selectedId);
      setIsInvalid(false);
      toast.success(t('tax.defaultRate.toast.saved', { defaultValue: 'Default tax rate saved.' }));
      onSettingsChanged?.();
    } catch (err) {
      handleError(err, t('tax.defaultRate.errors.save', { defaultValue: 'Failed to save the default tax rate.' }));
    } finally {
      setIsSaving(false);
    }
  };

  const hasChanges = selectedId !== savedId;

  const group = {
    id: 'default-tax-rate-settings-card',
    title: t('tax.defaultRate.title', { defaultValue: 'Default tax rate' }),
    description: t('tax.defaultRate.description', {
      defaultValue:
        'Choose the tax rate that new clients, products, and services inherit. Existing records are unchanged.',
    }),
  };

  if (isLoading) {
    return (
      <SettingsSection {...group}>
        <LoadingIndicator
          spinnerProps={{ size: 'sm' }}
          text={t('tax.defaultRate.loading', { defaultValue: 'Loading default tax rate...' })}
        />
      </SettingsSection>
    );
  }

  return (
    <SettingsSection {...group}>
      {isInvalid && (
        <Alert variant="destructive" showIcon>
          <AlertDescription>
            {t('tax.defaultRate.invalid', {
              defaultValue:
                'The configured default is no longer active or valid. Choose another rate.',
            })}
          </AlertDescription>
        </Alert>
      )}

      {taxRates.length === 0 && (
        <Alert variant="info" showIcon>
          <AlertDescription>
            {t('tax.defaultRate.empty', {
              defaultValue:
                'Create an active tax rate before choosing a default.',
            })}
          </AlertDescription>
        </Alert>
      )}

      <SettingsField
        label={t('tax.defaultRate.field.label', { defaultValue: 'Default tax rate' })}
        htmlFor="default-tax-rate-select"
        help={t('tax.defaultRate.help', {
          defaultValue:
            'When unset, new catalog items remain non-taxable and new clients use the oldest active rate when one exists.',
        })}
      >
        <CustomSelect
          id="default-tax-rate-select"
          value={selectedId}
          onValueChange={(value) => setSelectedId(value || UNSET_VALUE)}
          options={options}
          disabled={isReadOnly}
        />
      </SettingsField>

      {!isReadOnly && (
        <FormActions
          id="default-tax-rate"
          saveId="save-default-tax-rate-button"
          mode="edit"
          isSaving={isSaving}
          saveDisabled={!hasChanges}
          onSave={handleSave}
        />
      )}
    </SettingsSection>
  );
}

export default DefaultTaxRateSettings;
