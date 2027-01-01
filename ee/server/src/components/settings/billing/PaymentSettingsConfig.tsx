'use client';

/**
 * Payment Settings Configuration Component
 *
 * Manages payment-related settings for the Billing settings page.
 * Includes settings for payment links, confirmations, and expiration.
 * Requires Stripe to be connected (configured in Integrations).
 */

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { StripeConnectionSettings } from '../integrations/StripeConnectionSettings';
import toast from 'react-hot-toast';
import Link from 'next/link';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { SettingsField, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  CreditCard,
} from 'lucide-react';
import {
  getPaymentConfigAction,
  updatePaymentSettingsAction,
} from '@ee/lib/actions/payment-actions';
import type { PaymentSettings as PaymentSettingsType } from 'server/src/interfaces/payment.interfaces';
import {
  PAYMENT_LINK_EXPIRATION_OPTIONS_HOURS,
  PAYMENT_LINK_EXPIRATION_MIN_HOURS,
  PAYMENT_LINK_EXPIRATION_MAX_HOURS,
} from '@alga-psa/types';

// Payment Link Expiration Selector Component
// LEVERAGE: pattern payment-link-expiration-selector — this selector is duplicated verbatim between PaymentSettings.tsx and PaymentSettingsConfig.tsx; only the options constant is shared so far.
interface PaymentLinkExpirationSelectorProps {
  value: number; // hours
  onChange: (hours: number) => void;
  disabled?: boolean;
}

const PaymentLinkExpirationSelector: React.FC<PaymentLinkExpirationSelectorProps> = ({
  value,
  onChange,
  disabled = false,
}) => {
  const { t } = useTranslation('msp/billing-settings');

  // Predefined expiration options in hours
  const expirationOptions = useMemo(() => PAYMENT_LINK_EXPIRATION_OPTIONS_HOURS.map((hours) => {
    const days = hours / 24;
    return {
      hours,
      label: days === 1
        ? t('payment.expiration.daysSingular', { count: days })
        : t('payment.expiration.daysPlural', { count: days }),
    };
  }), [t]);

  // Check if current value matches a predefined option
  const currentOption = expirationOptions.find(opt => opt.hours === value);
  const isCustom = !currentOption;

  // Format hours to a readable string
  const formatHours = (hours: number): string => {
    if (hours < 24) {
      return hours === 1
        ? t('payment.expiration.hoursSingular', { count: hours })
        : t('payment.expiration.hoursPlural', { count: hours });
    }
    const days = hours / 24;
    if (days === Math.floor(days)) {
      return days === 1
        ? t('payment.expiration.daysSingular', { count: days })
        : t('payment.expiration.daysPlural', { count: days });
    }
    return t('payment.expiration.daysDecimal', { count: Number(days.toFixed(1)) });
  };

  // Create select options
  const selectOptions = useMemo(() => [
    ...expirationOptions.map(opt => ({
      value: opt.hours.toString(),
      label: opt.label,
    })),
    { value: 'custom', label: t('payment.expiration.custom') },
  ], [expirationOptions, t]);

  const [showCustomInput, setShowCustomInput] = useState(isCustom);
  const [customHours, setCustomHours] = useState(isCustom ? value : 168);

  const handleSelectChange = (selectedValue: string) => {
    if (selectedValue === 'custom') {
      setShowCustomInput(true);
      setCustomHours(value);
    } else {
      setShowCustomInput(false);
      const hours = parseInt(selectedValue, 10);
      onChange(hours);
    }
  };

  const handleCustomHoursChange = (hours: number) => {
    setCustomHours(hours);
    onChange(hours);
  };

  return (
    <div>
      <CustomSelect
        options={selectOptions}
        value={isCustom ? 'custom' : value.toString()}
        onValueChange={handleSelectChange}
        placeholder={t('payment.expiration.selectPlaceholder')}
        disabled={disabled}
      />

      {showCustomInput && (
        <div className="mt-label flex items-center gap-toolbar">
          <NumericInput
            disabled={disabled}
            maxDecimals={0}
            min={PAYMENT_LINK_EXPIRATION_MIN_HOURS}
            max={PAYMENT_LINK_EXPIRATION_MAX_HOURS}
            value={customHours}
            onChange={(hours) => handleCustomHoursChange(
                hours === undefined
                  ? 168
                  : Math.min(PAYMENT_LINK_EXPIRATION_MAX_HOURS, Math.max(PAYMENT_LINK_EXPIRATION_MIN_HOURS, hours))
              )}
          />
          <span className="text-sm text-muted-foreground">
            {t('payment.expiration.hoursUnit', { formatted: formatHours(customHours) })}
          </span>
        </div>
      )}

      {!showCustomInput && currentOption && (
        <p className="mt-help text-sm text-muted-foreground">
          {t('payment.expiration.willExpireAfter', { duration: formatHours(value) })}
        </p>
      )}
    </div>
  );
};

interface PaymentConfigDisplay {
  provider_type: string;
  is_enabled: boolean;
  is_default: boolean;
  settings: PaymentSettingsType;
  created_at: string;
  updated_at: string;
}

const PaymentPreferences: React.FC = () => {
  const { t } = useTranslation('msp/billing-settings');
  const [config, setConfig] = useState<PaymentConfigDisplay | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);

  // Local state for payment settings (to track changes)
  const [localSettings, setLocalSettings] = useState<PaymentSettingsType | null>(null);
  const [hasChanges, setHasChanges] = useState(false);

  // Load current configuration
  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const result = await getPaymentConfigAction();
      if (result.success) {
        setConfig(result.data || null);
        // Initialize local settings with loaded config
        if (result.data?.settings) {
          setLocalSettings(result.data.settings);
          setHasChanges(false);
        }
      } else {
        toast.error(result.error || t('payment.messages.loadConfigFailed'));
      }
    } catch (error) {
      toast.error(t('payment.messages.loadConfigFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // Billing → Payments composes this preferences editor with the Stripe
  // connection panel. Refresh after an in-place key update or disconnect so
  // the existing preferences stay editable without a page reload.
  useEffect(() => {
    const refresh = () => { void loadConfig(); };
    window.addEventListener('stripePaymentConfigUpdated', refresh);
    return () => window.removeEventListener('stripePaymentConfigUpdated', refresh);
  }, [loadConfig]);

  // Update local settings (for tracking changes)
  const handleLocalSettingsChange = (updates: Partial<PaymentSettingsType>) => {
    if (!localSettings) return;
    const newSettings = { ...localSettings, ...updates };
    setLocalSettings(newSettings);

    // Check if settings have changed from original config
    if (config?.settings) {
      const hasChanged = JSON.stringify(newSettings) !== JSON.stringify(config.settings);
      setHasChanges(hasChanged);
    }
  };

  // Save settings
  const handleSaveSettings = async () => {
    if (!localSettings || !hasChanges) return;

    setSavingSettings(true);
    try {
      const result = await updatePaymentSettingsAction(localSettings);
      if (result.success && result.data) {
        setConfig((prev) => prev ? { ...prev, settings: result.data! } : null);
        setLocalSettings(result.data);
        setHasChanges(false);
        toast.success(t('payment.messages.settingsSaved'));
      } else {
        toast.error(result.error || t('payment.messages.saveSettingsFailed'));
      }
    } catch (error) {
      toast.error(t('payment.messages.saveSettingsFailed'));
    } finally {
      setSavingSettings(false);
    }
  };

  if (loading) {
    return <LoadingIndicator spinnerProps={{ size: 'sm' }} text={t('payments.loading')} />;
  }

  // If Stripe is not connected, show a message
  if (!config?.is_enabled) {
    return (
      <EmptyState
        icon={<CreditCard className="h-6 w-6" />}
        title={t('payment.notConnected.title')}
        description={t('payment.notConnected.description')}
        action={(
          <Link href="/msp/settings?tab=Integrations&category=payments">
            <Button id="go-to-integrations">
              <CreditCard className="h-4 w-4 mr-2" />
              {t('payment.notConnected.connectButton')}
            </Button>
          </Link>
        )}
      />
    );
  }

  return (
    <div className="space-y-field">
      <SettingsSwitchField
        id="payment-links-in-emails"
        checked={localSettings?.paymentLinksInEmails ?? false}
        onCheckedChange={(checked) => handleLocalSettingsChange({ paymentLinksInEmails: checked })}
        disabled={savingSettings}
        label={t('payment.settings.paymentLinksInEmails.label')}
        help={t('payment.settings.paymentLinksInEmails.description')}
      />

      <SettingsSwitchField
        id="payment-confirmation-emails"
        checked={localSettings?.sendPaymentConfirmations ?? false}
        onCheckedChange={(checked) => handleLocalSettingsChange({ sendPaymentConfirmations: checked })}
        disabled={savingSettings}
        label={t('payment.settings.paymentConfirmations.label')}
        help={t('payment.settings.paymentConfirmations.description')}
      />

      <SettingsSwitchField
        id="autopay-enabled"
        checked={localSettings?.autopayEnabled ?? false}
        onCheckedChange={(checked) => handleLocalSettingsChange({ autopayEnabled: checked })}
        disabled={savingSettings}
        label={t('payment.settings.autopay.label', { defaultValue: 'Allow auto-pay' })}
        help={t('payment.settings.autopay.description', { defaultValue: 'Allow billing profiles to authorize automatic card payments.' })}
      />
      <SettingsField label={t('payment.settings.autopay.chargeTiming', { defaultValue: 'Charge timing' })} htmlFor="autopay-charge-timing">
        <CustomSelect id="autopay-charge-timing" value={localSettings?.autopayChargeTiming ?? 'on_finalize'} onValueChange={(value) => handleLocalSettingsChange({ autopayChargeTiming: value as 'on_finalize' | 'on_due_date' })} options={[{ value: 'on_finalize', label: t('payment.settings.autopay.onFinalize', { defaultValue: 'When invoice is finalized' }) }, { value: 'on_due_date', label: t('payment.settings.autopay.onDueDate', { defaultValue: 'On due date' }) }]} />
      </SettingsField>
      <SettingsField label={t('payment.settings.autopay.retryDays', { defaultValue: 'Retry intervals (days)' })} htmlFor="autopay-retry-days">
        <Input id="autopay-retry-days" value={(localSettings?.autopayRetryDays ?? [3, 5, 7]).join(', ')} onChange={(event) => handleLocalSettingsChange({ autopayRetryDays: event.target.value.split(',').map((day) => Number(day.trim())).filter((day) => Number.isInteger(day) && day > 0) })} disabled={savingSettings} />
      </SettingsField>
      <SettingsField label={t('payment.settings.autopay.consentText', { defaultValue: 'Auto-pay consent text' })} htmlFor="autopay-consent-text">
        <Input id="autopay-consent-text" value={localSettings?.autopayConsentText ?? ''} onChange={(event) => handleLocalSettingsChange({ autopayConsentText: event.target.value })} disabled={savingSettings} />
      </SettingsField>

      <SettingsField
        label={t('payment.settings.paymentLinkExpiration.label')}
        help={t('payment.settings.paymentLinkExpiration.description')}
      >
        <PaymentLinkExpirationSelector
          value={localSettings?.paymentLinkExpirationHours ?? 168}
          onChange={(hours) => handleLocalSettingsChange({ paymentLinkExpirationHours: hours })}
          disabled={savingSettings}
        />
      </SettingsField>

      <FormActions
        id="payment-settings"
        saveId="save-payment-settings"
        mode="edit"
        isSaving={savingSettings}
        saveDisabled={!hasChanges}
        onSave={handleSaveSettings}
      />
    </div>
  );
};

export function PaymentSettingsConfig() {
  return (
    <>
      <StripeConnectionSettings />
      <PaymentPreferences />
    </>
  );
}

export default PaymentSettingsConfig;
