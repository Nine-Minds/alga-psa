'use client';

/**
 * Stripe Connection Settings Component
 *
 * Manages Stripe integration connection for the Integrations settings page.
 * Includes connection management, webhook configuration, and status display.
 */

import React, { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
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
  SettingsField,
  SettingsPart,
  SettingsRow,
  SettingsSection,
  SettingsSections,
} from '@alga-psa/ui/components/SettingsSection';
import {
  getPaymentConfigAction,
  connectStripeAction,
  disconnectStripeAction,
  testStripeConnectionAction,
  retryStripeWebhookConfigurationAction,
} from '@ee/lib/actions/payment-actions';
import StripeCustomerImport from '../billing/StripeCustomerImport';

interface PaymentConfigDisplay {
  provider_type: string;
  is_enabled: boolean;
  is_default: boolean;
  created_at: string;
  updated_at: string;
  publishable_key?: string;
  has_webhook_secret: boolean;
  webhook_url?: string;
  webhook_events?: string[];
  webhook_events_out_of_date?: boolean;
  webhook_status?: 'enabled' | 'disabled' | 'not_configured';
}

export const StripeConnectionSettings: React.FC = () => {
  const { t } = useTranslation('msp/integrations');
  const autoPayMessage = (status?: string) => {
    if (status === 'unchecked') return t('integrations.stripe.form.autoPayUnverified', { defaultValue: 'Off-session auto-pay is unverified (payment_intent_write).' });
    if (status === 'denied') return t('integrations.stripe.form.autoPayUnavailable', { defaultValue: 'Off-session auto-pay is unavailable until payment_intent_write is verified.' });
    return '';
  };
  const [config, setConfig] = useState<PaymentConfigDisplay | null>(null);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [testing, setTesting] = useState(false);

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
      } else {
        console.error('Stripe load config failed:', result.error);
        toast.error(t('integrations.stripe.errors.loadConfig', { defaultValue: 'Failed to load Stripe configuration' }));
      }
    } catch (error) {
      console.error('Stripe load config error:', error);
      toast.error(t('integrations.stripe.errors.loadConfig', { defaultValue: 'Failed to load Stripe configuration' }));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // Connect Stripe
  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (confirmation.submitBlocked) return;

    if (!secretKey || !publishableKey) {
      toast.error(t('integrations.stripe.errors.bothKeysRequired', { defaultValue: 'Please enter both secret key and publishable key' }));
      return;
    }

    if (!isValidStripeSecretKey(secretKey)) {
      toast.error(t('integrations.stripe.errors.secretKeyFormat', { defaultValue: 'Secret key should be a valid sk_live_, sk_test_, rk_live_, or rk_test_ key.' }));
      return;
    }

    if (!publishableKey.startsWith('pk_')) {
      toast.error(t('integrations.stripe.errors.publishableKeyFormat', { defaultValue: 'Publishable key should start with pk_' }));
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
          const warnings = result.data.unavailableCapabilities.map((item) => `${item.capability}: ${item.permissionId}${item.status === 'unchecked' ? ` (${t('integrations.stripe.form.checkedOnFirstUse', { defaultValue: 'checked on first use' })})` : ''}`).join(', ');
          const autoPay = autoPayMessage(result.data.unavailableCapabilities.find((item) => item.permissionId === 'payment_intent_write')?.status);
          toast.error(`${t('integrations.stripe.toasts.optionalPermissionsMissing', { defaultValue: 'Connected. Stripe permission status: {{warnings}}', warnings })} ${autoPay}`);
        } else if (result.data.webhookConfigured) {
          toast.success(t('integrations.stripe.toasts.connectedWithWebhook', { defaultValue: 'Stripe connected and webhooks configured automatically!' }));
        } else {
          toast.success(t('integrations.stripe.toasts.connectedWebhookFailed', { defaultValue: 'Stripe connected! Note: Webhook auto-configuration failed - you may need to configure webhooks manually in Stripe Dashboard.' }));
        }
        setShowConnectForm(false);
        setSecretKey('');
        setPublishableKey('');
        confirmation.reset();
        await loadConfig();
        window.dispatchEvent(new Event('stripePaymentConfigUpdated'));
      } else if (!confirmation.acceptResult(result)) {
        console.error('Stripe connect failed:', result.error);
        // A coded refusal carries an explanation written for the user.
        toast.error((result.code && result.error) ||
          t('integrations.stripe.errors.connect', { defaultValue: 'Failed to connect Stripe' }));
      }
    } catch (error) {
      console.error('Stripe connect error:', error);
      toast.error(t('integrations.stripe.errors.connect', { defaultValue: 'Failed to connect Stripe' }));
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
        toast.success(t('integrations.stripe.toasts.disconnected', { defaultValue: 'Stripe disconnected' }));
        setShowDisconnectDialog(false);
        await loadConfig();
        window.dispatchEvent(new Event('stripePaymentConfigUpdated'));
      } else {
        console.error('Stripe disconnect failed:', result.error);
        // A coded refusal carries an explanation written for the user.
        toast.error((result.code && result.error) ||
          t('integrations.stripe.errors.disconnect', { defaultValue: 'Failed to disconnect Stripe' }));
      }
    } catch (error) {
      console.error('Stripe disconnect error:', error);
      toast.error(t('integrations.stripe.errors.disconnect', { defaultValue: 'Failed to disconnect Stripe' }));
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
        toast.success([result.data?.status || t('integrations.stripe.toasts.connectionSuccess', { defaultValue: 'Connection successful!' }), capabilities, autoPay].filter(Boolean).join(' — '));
      } else {
        console.error('Stripe test failed:', result.error);
        const capabilities = result.data?.capabilities?.map(({ capability, status, missingPermissions, uncheckedPermissions }) =>
          `${capability}: ${status}${missingPermissions.length ? ` (${missingPermissions.join(', ')})` : ''}${uncheckedPermissions.length ? ` (checked on first use: ${uncheckedPermissions.join(', ')})` : ''}`,
        ).join('; ');
        const autoPay = autoPayMessage(result.data?.permissions?.payment_intent_write);
        // A coded refusal carries an explanation written for the user.
        toast.error([(result.code && result.error) || t('integrations.stripe.errors.testConnection', { defaultValue: 'Connection test failed' }), capabilities, autoPay].filter(Boolean).join(' — '));
      }
    } catch (error) {
      console.error('Stripe test error:', error);
      toast.error(t('integrations.stripe.errors.testConnection', { defaultValue: 'Connection test failed' }));
    } finally {
      setTesting(false);
    }
  };

  // Retry webhook configuration
  const handleRetryWebhook = async () => {
    setRetryingWebhook(true);
    try {
      const result = await retryStripeWebhookConfigurationAction();
      if (result.success) {
        toast.success(t('integrations.stripe.toasts.webhookConfigured', { defaultValue: 'Webhook configured successfully!' }));
        await loadConfig();
      } else {
        console.error('Stripe webhook retry failed:', result.error);
        // A coded refusal carries an explanation written for the user.
        toast.error((result.code && result.error) ||
          t('integrations.stripe.errors.configureWebhook', { defaultValue: 'Failed to configure webhook' }));
      }
    } catch (error) {
      console.error('Stripe webhook retry error:', error);
      toast.error(t('integrations.stripe.errors.configureWebhook', { defaultValue: 'Failed to configure webhook' }));
    } finally {
      setRetryingWebhook(false);
    }
  };

  if (loading) {
    return (
      <SettingsSection
        title={t('integrations.stripe.title', { defaultValue: 'Stripe payments' })}
        description={t('integrations.stripe.description', { defaultValue: 'Accept credit card payments for your invoices' })}
      >
        <RefreshCw className="h-6 w-6 animate-spin text-muted-foreground" />
      </SettingsSection>
    );
  }

  return (
    <SettingsSections>
      <SettingsSection
        title={t('integrations.stripe.title', { defaultValue: 'Stripe payments' })}
        description={t('integrations.stripe.description', { defaultValue: 'Accept credit card payments for your invoices' })}
      >
        {config?.is_enabled && !showConnectForm ? (
          <div className="space-y-field">
            {/* Connected Status */}
            <Alert variant="success">
              <AlertDescription>
                <p className="font-medium">{t('integrations.stripe.connected.title', { defaultValue: 'Stripe connected' })}</p>
                <p className="text-sm">
                  {t('integrations.stripe.connected.publishableKey', { defaultValue: 'Publishable key: {{key}}...', key: config.publishable_key?.slice(0, 12) })}
                </p>
              </AlertDescription>
            </Alert>
            <SettingsRow>
              <Button variant="secondary" size="sm" id="update-stripe-api-keys" onClick={() => setShowConnectForm(true)}>
                {t('integrations.stripe.actions.updateApiKeys', { defaultValue: 'Update API keys' })}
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
                  t('integrations.stripe.actions.testConnection', { defaultValue: 'Test connection' })
                )}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setShowDisconnectDialog(true)}
                id="disconnect-stripe"
              >
                <Unplug className="h-4 w-4 mr-1" />
                {t('integrations.stripe.actions.disconnect', { defaultValue: 'Disconnect' })}
              </Button>
            </SettingsRow>

            {/* Webhook Status */}
            {config.webhook_status === 'enabled' ? (
              <SettingsPart
                title={t('integrations.stripe.webhook.heading', { defaultValue: 'Webhook configuration' })}
              >
                <Alert variant="success" showIcon={false}>
                  <AlertDescription>
                    {config.webhook_events_out_of_date && (
                      <p className="text-sm text-warning mb-2" role="status">
                        {t('integrations.stripe.webhook.eventsOutOfDate', { defaultValue: 'Webhook events are out of date. Retry webhook configuration to update them.' })}
                      </p>
                    )}
                    <div className="flex items-center gap-2 mb-2">
                      <CheckCircle className="h-4 w-4 text-success" />
                      <span className="font-medium">{t('integrations.stripe.webhook.configuredAutomatically', { defaultValue: 'Webhooks configured automatically' })}</span>
                    </div>
                    <p className="text-sm mb-2">
                      {t('integrations.stripe.webhook.receiveNotifications', { defaultValue: 'AlgaPSA will receive payment notifications for:' })}
                    </p>
                    <ul className="text-sm list-disc list-inside space-y-1">
                      {config.webhook_events?.map((event) => (
                        <li key={event}>{event}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              </SettingsPart>
            ) : (
              <Alert variant="warning" showIcon={false}>
                <AlertDescription>
                  <p className="font-medium mb-2">{t('integrations.stripe.webhook.failedTitle', { defaultValue: 'Webhook configuration failed' })}</p>
                  <p className="text-sm mb-3">
                    {t('integrations.stripe.webhook.failedBody', { defaultValue: 'Automatic webhook configuration failed. Click retry to attempt configuration again.' })}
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
                        {t('integrations.stripe.webhook.configuring', { defaultValue: 'Configuring...' })}
                      </>
                    ) : (
                      <>
                        <RefreshCw className="h-4 w-4 mr-2" />
                        {t('integrations.stripe.webhook.retry', { defaultValue: 'Retry configuration' })}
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
              label={t('integrations.stripe.form.secretKeyLabel', { defaultValue: 'Secret key' })}
              htmlFor="secretKey"
              help={(
                <>
                  {t('integrations.stripe.form.findKeyPrefix', { defaultValue: 'Find this in your' })}{' '}
                  <a
                    href="https://dashboard.stripe.com/apikeys"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary-600 hover:underline"
                  >
                    {t('integrations.stripe.form.dashboardLink', { defaultValue: 'Stripe Dashboard → API Keys' })}
                  </a>
                </>
              )}
            >
              <Input
                id="secretKey"
                type="password"
                placeholder={t('integrations.stripe.form.secretKeyPlaceholder', { defaultValue: 'sk_live_... / rk_live_... (or test keys)' })}
                value={secretKey}
                onChange={(e) => { setSecretKey(e.target.value); confirmation.reset(); }}
                required
              />
              <StripePermissionHelp id="integrations-stripe-permission-help" title={t('integrations.stripe.form.permissionHelp', { defaultValue: 'Using a restricted key? Required permissions' })} deferredLabel={t('integrations.stripe.form.checkedOnFirstUse', { defaultValue: 'checked on first use' })} states={t('integrations.stripe.form.permissionStates', { defaultValue: 'Verified: Stripe confirmed the permission. Not verified: a write permission that cannot be checked without changing Stripe data; you confirm it before the key is activated, and it is checked when a payment first uses it. Refused: Stripe denied the permission, which blocks activation. Required read missing: a required read permission that is missing or could not be checked also blocks activation.' })} />
            </SettingsField>

            <SettingsField
              label={t('integrations.stripe.form.publishableKeyLabel', { defaultValue: 'Publishable key' })}
              htmlFor="publishableKey"
            >
              <Input
                id="publishableKey"
                type="text"
                placeholder={t('integrations.stripe.form.publishableKeyPlaceholder', { defaultValue: 'pk_live_... or pk_test_...' })}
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
                    {t('integrations.stripe.actions.connecting', { defaultValue: 'Connecting...' })}
                  </>
                ) : (
                  t('integrations.stripe.actions.connect', { defaultValue: 'Connect Stripe' })
                )}
              </Button>
              <Button
                id="connect-stripe-cancel"
                type="button"
                variant="outline"
                onClick={() => { setShowConnectForm(false); confirmation.reset(); }}
              >
                {t('integrations.stripe.actions.cancel', { defaultValue: 'Cancel' })}
              </Button>
            </SettingsRow>
          </form>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {t('integrations.stripe.empty.description', { defaultValue: 'Connect your Stripe account to accept online payments for invoices' })}
            </p>
            <SettingsRow>
              <Button id="connect-stripe-button" onClick={() => setShowConnectForm(true)}>
                <CreditCard className="h-4 w-4 mr-2" />
                {t('integrations.stripe.actions.connect', { defaultValue: 'Connect Stripe' })}
              </Button>
            </SettingsRow>
          </>
        )}
      </SettingsSection>

      {/* Tenant-wide migration of existing Stripe customers and saved cards (only while connected) */}
      {config?.is_enabled && <StripeCustomerImport />}

      {/* Disconnect Stripe Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={showDisconnectDialog}
        onClose={() => setShowDisconnectDialog(false)}
        onConfirm={handleDisconnect}
        title={t('integrations.stripe.disconnectDialog.title', { defaultValue: 'Disconnect Stripe' })}
        message={t('integrations.stripe.disconnectDialog.message', { defaultValue: 'Are you sure you want to disconnect Stripe? Payment links will no longer work.' })}
        confirmLabel={t('integrations.stripe.disconnectDialog.confirm', { defaultValue: 'Disconnect' })}
        cancelLabel={t('integrations.stripe.disconnectDialog.cancel', { defaultValue: 'Cancel' })}
        isConfirming={disconnecting}
        id="disconnect-stripe-dialog"
      />
    </SettingsSections>
  );
};

export default StripeConnectionSettings;
