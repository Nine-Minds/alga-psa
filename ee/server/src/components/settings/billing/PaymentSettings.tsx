'use client';

/**
 * Payment Settings Component
 *
 * Allows tenants to configure payment providers (Stripe) for invoice payments.
 * Includes connection management, settings configuration, and webhook URL display.
 */

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsSections,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import {
  CheckCircle,
  CreditCard,
  RefreshCw,
  Unplug,
} from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { isValidStripeSecretKey } from '../../../lib/payments/stripePermissionManifest';
import { StripePermissionHelp } from '../StripePermissionHelp';
import { StripeActivationConfirmation, useStripeActivationConfirmation } from '../StripeActivationConfirmation';
import {
  getPaymentConfigAction,
  connectStripeAction,
  disconnectStripeAction,
  updatePaymentSettingsAction,
  testStripeConnectionAction,
  retryStripeWebhookConfigurationAction,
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
  publishable_key?: string;
  has_webhook_secret: boolean;
  webhook_url?: string;
  webhook_events?: string[];
  webhook_status?: 'enabled' | 'disabled' | 'not_configured';
}

export const PaymentSettings: React.FC = () => {
  const { t } = useTranslation('msp/billing-settings');
  const autoPayMessage = (status?: string) => {
    if (status === 'unchecked') return t('payment.stripe.connectForm.autoPayUnverified', { defaultValue: 'Off-session auto-pay is unverified (payment_intent_write).' });
    if (status === 'denied') return t('payment.stripe.connectForm.autoPayUnavailable', { defaultValue: 'Off-session auto-pay is unavailable until payment_intent_write is verified.' });
    return '';
  };
  const [config, setConfig] = useState<PaymentConfigDisplay | null>(null);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  // Local state for payment settings (to track changes)
  const [localSettings, setLocalSettings] = useState<PaymentSettingsType | null>(null);
  const [hasChanges, setHasChanges] = useState(false);

  // Form state for connecting Stripe
  const [showConnectForm, setShowConnectForm] = useState(false);
  const confirmation = useStripeActivationConfirmation();
  const [secretKey, setSecretKey] = useState('');
  const [publishableKey, setPublishableKey] = useState('');

  // Retry webhook configuration state
  const [retryingWebhook, setRetryingWebhook] = useState(false);

  // Disconnect confirmation dialog state
  const [showDisconnectDialog, setShowDisconnectDialog] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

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
  }, []);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // Connect Stripe
  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (confirmation.submitBlocked) return;

    if (!secretKey || !publishableKey) {
      toast.error(t('payment.messages.keysRequired'));
      return;
    }

    if (!isValidStripeSecretKey(secretKey)) {
      toast.error(t('payment.messages.invalidSecretKey'));
      return;
    }

    if (!publishableKey.startsWith('pk_')) {
      toast.error(t('payment.messages.invalidPublishableKey'));
      return;
    }

    setConnecting(true);
    try {
      const result = await connectStripeAction({
        secretKey,
        publishableKey,
        ...(confirmation.confirmed ? { confirmUnverifiedWrites: true } : {}),
      });

      if (result.success && result.data) {
        if (result.data.unavailableCapabilities?.length) {
          const warnings = result.data.unavailableCapabilities.map((item) => `${item.capability}: ${item.permissionId}${item.status === 'unchecked' ? ` (${t('payment.stripe.connectForm.checkedOnFirstUse', { defaultValue: 'checked on first use' })})` : ''}`).join(', ');
          const autoPay = autoPayMessage(result.data.unavailableCapabilities.find((item) => item.permissionId === 'payment_intent_write')?.status);
          toast.error(`${t('payment.stripe.connectForm.optionalPermissionsMissing', { defaultValue: 'Connected. Stripe permission status: {{warnings}}', warnings })} ${autoPay}`);
        } else if (result.data.webhookConfigured) {
          toast.success(t('payment.messages.connectSuccess'));
        } else {
          toast.success(t('payment.messages.connectPartialSuccess'));
        }
        setShowConnectForm(false);
        setSecretKey('');
        setPublishableKey('');
        confirmation.reset();
        await loadConfig();
      } else if (!confirmation.acceptResult(result)) {
        toast.error(result.error || t('payment.messages.connectFailed'));
      }
    } catch (error) {
      toast.error(t('payment.messages.connectFailed'));
    } finally {
      setConnecting(false);
    }
  };

  // Disconnect Stripe
  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      const result = await disconnectStripeAction();
      if (result.success) {
        toast.success(t('payment.messages.disconnected'));
        setShowDisconnectDialog(false);
        await loadConfig();
      } else {
        toast.error(result.error || t('payment.messages.disconnectFailed'));
      }
    } catch (error) {
      toast.error(t('payment.messages.disconnectFailed'));
    } finally {
      setDisconnecting(false);
    }
  };

  // Test connection
  const handleTestConnection = async () => {
    setTesting(true);
    try {
      const result = await testStripeConnectionAction();
      if (result.success) {
        const capabilities = result.data?.capabilities?.map(({ capability, status, missingPermissions, uncheckedPermissions }) =>
          `${capability}: ${status}${missingPermissions.length ? ` (${missingPermissions.join(', ')})` : ''}${uncheckedPermissions.length ? ` (checked on first use: ${uncheckedPermissions.join(', ')})` : ''}`,
        ).join('; ');
        const autoPay = autoPayMessage(result.data?.permissions?.payment_intent_write);
        toast.success([result.data?.status || t('payment.messages.connectionSuccess'), capabilities, autoPay].filter(Boolean).join(' — '));
      } else {
        const capabilities = result.data?.capabilities?.map(({ capability, status, missingPermissions, uncheckedPermissions }) =>
          `${capability}: ${status}${missingPermissions.length ? ` (${missingPermissions.join(', ')})` : ''}${uncheckedPermissions.length ? ` (checked on first use: ${uncheckedPermissions.join(', ')})` : ''}`
        ).join('; ');
        const autoPay = autoPayMessage(result.data?.permissions?.payment_intent_write);
        toast.error([result.error || t('payment.messages.connectionTestFailed'), capabilities, autoPay].filter(Boolean).join(' — '));
      }
    } catch (error) {
      toast.error(t('payment.messages.connectionTestFailed'));
    } finally {
      setTesting(false);
    }
  };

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

  // Retry webhook configuration
  const handleRetryWebhook = async () => {
    setRetryingWebhook(true);
    try {
      const result = await retryStripeWebhookConfigurationAction();
      if (result.success) {
        toast.success(t('payment.messages.webhookConfigured'));
        await loadConfig();
      } else {
        toast.error(result.error || t('payment.messages.webhookConfigureFailed'));
      }
    } catch (error) {
      toast.error(t('payment.messages.webhookConfigureFailed'));
    } finally {
      setRetryingWebhook(false);
    }
  };

  const connection = {
    title: t('payment.stripe.cardTitle'),
    description: t('payment.stripe.cardDescription'),
  };

  if (loading) {
    return (
      <SettingsSection {...connection}>
        <LoadingIndicator spinnerProps={{ size: 'sm' }} text={t('payments.loading')} />
      </SettingsSection>
    );
  }

  return (
    <SettingsSections>
      {/* Stripe connection */}
      <SettingsSection {...connection}>
        {config?.is_enabled && !showConnectForm ? (
          <div className="space-y-field">
            {/* Connected Status */}
            <Alert variant="success" showIcon={false}>
              <AlertDescription>
                <div className="flex flex-wrap items-center justify-between gap-toolbar">
                  <div className="flex items-center gap-toolbar">
                    <CheckCircle className="h-5 w-5 text-success" />
                    <div>
                      <p className="font-medium">{t('payment.stripe.connectedTitle')}</p>
                      <p className="text-sm">
                        {t('payment.stripe.publishableKey', { key: config.publishable_key?.slice(0, 12) })}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-toolbar">
                    <Button variant="secondary" size="sm" id="update-stripe-api-keys" onClick={() => setShowConnectForm(true)}>
                      {t('payment.stripe.updateApiKeys', { defaultValue: 'Update API keys' })}
                    </Button>
                    <Button
                      variant="default"
                      size="sm"
                      onClick={handleTestConnection}
                      disabled={testing}
                      id="test-stripe-connection"
                    >
                      {testing ? (
                        <RefreshCw className="h-4 w-4 animate-spin" />
                      ) : (
                        t('payment.stripe.testConnection')
                      )}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setShowDisconnectDialog(true)}
                      id="disconnect-stripe"
                    >
                      <Unplug className="h-4 w-4 mr-1" />
                      {t('payment.stripe.disconnect')}
                    </Button>
                  </div>
                </div>
              </AlertDescription>
            </Alert>

            {/* Webhook Status */}
            {config.webhook_status === 'enabled' ? (
              <SettingsField label={t('payment.stripe.webhook.label')}>
                <Alert variant="success" showIcon={false}>
                  <AlertDescription>
                    <div className="flex items-center gap-2 mb-2">
                      <CheckCircle className="h-4 w-4 text-success" />
                      <span className="font-medium">{t('payment.stripe.webhook.configuredTitle')}</span>
                    </div>
                    <p className="text-sm mb-2">
                      {t('payment.stripe.webhook.configuredDescription')}
                    </p>
                    <ul className="text-sm list-disc list-inside space-y-1">
                      {config.webhook_events?.map((event) => (
                        <li key={event}>{event}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              </SettingsField>
            ) : (
              <Alert variant="warning" showIcon={false}>
                <AlertDescription>
                  <p className="font-medium mb-2">{t('payment.stripe.webhook.failedTitle')}</p>
                  <p className="text-sm mb-3">
                    {t('payment.stripe.webhook.failedDescription')}
                  </p>
                  <Button
                    id="retry-webhook-config"
                    variant="default"
                    size="sm"
                    onClick={handleRetryWebhook}
                    disabled={retryingWebhook}
                  >
                    {retryingWebhook ? (
                      <>
                        <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                        {t('payment.stripe.webhook.configuring')}
                      </>
                    ) : (
                      <>
                        <RefreshCw className="h-4 w-4 mr-2" />
                        {t('payment.stripe.webhook.retry')}
                      </>
                    )}
                  </Button>
                </AlertDescription>
              </Alert>
            )}
          </div>
        ) : showConnectForm ? (
          <form onSubmit={handleConnect} className="space-y-field">
            <SettingsField
              label={t('payment.stripe.connectForm.secretKeyLabel')}
              htmlFor="secretKey"
              help={(
                <>
                  {t('payment.stripe.connectForm.secretKeyHelpPrefix')}{' '}
                  <a
                    href="https://dashboard.stripe.com/apikeys"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    {t('payment.stripe.connectForm.secretKeyHelpLink')}
                  </a>
                </>
              )}
            >
              <Input
                id="secretKey"
                type="password"
                placeholder={t('payment.stripe.connectForm.secretKeyPlaceholder')}
                value={secretKey}
                onChange={(e) => { setSecretKey(e.target.value); confirmation.reset(); }}
                required
              />
              <StripePermissionHelp id="payment-stripe-permission-help" title={t('payment.stripe.connectForm.permissionHelp', { defaultValue: 'Using a restricted key? Required permissions' })} deferredLabel={t('payment.stripe.connectForm.checkedOnFirstUse', { defaultValue: 'checked on first use' })} states={t('payment.stripe.connectForm.permissionStates', { defaultValue: 'Verified: Stripe confirmed the permission. Not verified: a write permission that cannot be checked without changing Stripe data; you confirm it before the key is activated, and it is checked when a payment first uses it. Refused: Stripe denied the permission, which blocks activation. Required read missing: a required read permission that is missing or could not be checked also blocks activation.' })} />
            </SettingsField>

            <SettingsField label={t('payment.stripe.connectForm.publishableKeyLabel')} htmlFor="publishableKey">
              <Input
                id="publishableKey"
                type="text"
                placeholder={t('payment.stripe.connectForm.publishableKeyPlaceholder')}
                value={publishableKey}
                onChange={(e) => { setPublishableKey(e.target.value); confirmation.reset(); }}
                required
              />
            </SettingsField>

            {confirmation.activation ? (
              <StripeActivationConfirmation id="stripe-activation-confirmation" activation={confirmation.activation} confirmed={confirmation.confirmed} onConfirmedChange={confirmation.setConfirmed} />
            ) : null}

            <SettingsRow>
              <Button id="connect-stripe-submit" type="submit" disabled={connecting || confirmation.submitBlocked}>
                {connecting ? (
                  <>
                    <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                    {t('payment.stripe.connectForm.connecting')}
                  </>
                ) : (
                  t('payment.stripe.connectForm.connect')
                )}
              </Button>
              <Button
                id="connect-stripe-cancel"
                type="button"
                variant="outline"
                onClick={() => { setShowConnectForm(false); confirmation.reset(); }}
              >
                {t('payment.stripe.connectForm.cancel')}
              </Button>
            </SettingsRow>
          </form>
        ) : (
          <EmptyState
            icon={<CreditCard className="h-6 w-6" />}
            title={t('payment.notConnected.title')}
            description={t('payment.stripe.empty.description')}
            action={(
              <Button id="connect-stripe-button" onClick={() => setShowConnectForm(true)}>
                <CreditCard className="h-4 w-4 mr-2" />
                {t('payment.stripe.empty.connectButton')}
              </Button>
            )}
          />
        )}
      </SettingsSection>

      {config?.is_enabled && (
        <SettingsSection
          title={t('payment.stripe.settingsCard.title')}
          description={t('payment.stripe.settingsCard.description')}
        >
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
        </SettingsSection>
      )}

      {/* Disconnect Stripe Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={showDisconnectDialog}
        onClose={() => setShowDisconnectDialog(false)}
        onConfirm={handleDisconnect}
        title={t('payment.stripe.disconnectDialog.title')}
        message={t('payment.stripe.disconnectDialog.message')}
        confirmLabel={t('payment.stripe.disconnectDialog.confirm')}
        cancelLabel={t('payment.stripe.disconnectDialog.cancel')}
        isConfirming={disconnecting}
        id="disconnect-stripe-dialog"
      />
    </SettingsSections>
  );
};

export default PaymentSettings;
