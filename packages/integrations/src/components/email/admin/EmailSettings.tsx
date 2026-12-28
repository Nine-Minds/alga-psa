/**
 * Email Settings Configuration Screen
 * Provides admin interface for managing email providers and domain settings
 */

'use client';

import React, { useState, useEffect, useRef } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  SettingsField,
  SettingsPart,
  SettingsSection,
  SettingsSections,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Badge } from '@alga-psa/ui/components/Badge';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { CheckCircle, XCircle, Clock, Eye, EyeOff, Send, Inbox } from 'lucide-react';
import { createDefaultProviderConfig } from '@alga-psa/email/providerConfig';
import {
  getEmailSettings,
  getMicrosoftOutboundMailboxes,
  updateEmailSettings,
  type EmailSettingsView,
  type MicrosoftOutboundMailboxOption,
} from '../../../actions/email-actions/emailSettingsActions';
import { getEmailProviders } from '../../../actions/email-actions/emailProviderActions';
import type { PublicEmailProvider } from '../types';
import { OutboundEmailDiagnosticsDialog } from './OutboundEmailDiagnosticsDialog';
import { EmailSenderAddressesCard, EmailSenderCardsProvider, EmailSenderRoutingCard } from './EmailSenderRoutingCards';
import {
  getEmailDomains,
  addEmailDomain,
  verifyEmailDomain
} from '../../../actions/email-actions/emailDomainActions';
import { EmailProviderConfiguration } from '../EmailProviderConfiguration';
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider';
import {
  getErrorMessage,
  isActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';

interface EmailSettingsProps {
  // Remove tenantId prop since we'll use the tenant context
}

interface DomainStatus {
  domain: string;
  status: 'pending' | 'verified' | 'failed';
  dnsRecords?: Array<{
    type: string;
    name: string;
    value: string;
  }>;
  verifiedAt?: string;
  createdAt?: string;
  providerId?: string;
  providerDomainId?: string;
}

export const EmailSettings: React.FC<EmailSettingsProps> = () => {
  const { t } = useTranslation('msp/admin');
  const tenantId = useTenant();
  const [settings, setSettings] = useState<EmailSettingsView | null>(null);
  const [inboundProviders, setInboundProviders] = useState<PublicEmailProvider[]>([]);
  const [domains, setDomains] = useState<DomainStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newDomain, setNewDomain] = useState('');
  const [selectedProvider, setSelectedProvider] = useState<'smtp' | 'resend' | 'microsoft'>('smtp');
  const [microsoftMailboxes, setMicrosoftMailboxes] = useState<MicrosoftOutboundMailboxOption[]>([]);
  const [microsoftMailboxError, setMicrosoftMailboxError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [activeTab, setActiveTab] = useState('inbound');
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const savedSettingsRef = useRef<string>('');

  useEffect(() => {
    loadEmailSettings();
    loadMicrosoftMailboxes();
    loadInboundProviders();
    loadDomains();
  }, []);

  useEffect(() => {
    // Update selected provider when settings load
    if (settings?.emailProvider) {
      setSelectedProvider(settings.emailProvider);
    }
  }, [settings]);

  const loadEmailSettings = async () => {
    try {
      const data = await getEmailSettings();
      if (isActionMessageError(data)) {
        setError(getErrorMessage(data));
        return;
      }
      setSettings(data);
      savedSettingsRef.current = data ? JSON.stringify(data) : '';
    } catch (err: any) {
      setError(t('email.errors.loadEmailSettings', { defaultValue: 'Failed to load email settings' }));
    } finally {
      setLoading(false);
    }
  };

  const loadInboundProviders = async () => {
    try {
      const result = await getEmailProviders();
      setInboundProviders(result.providers || []);
    } catch (err) {
      console.error('Failed to load inbound email providers:', err);
    }
  };

  const loadMicrosoftMailboxes = async () => {
    try {
      const result = await getMicrosoftOutboundMailboxes();
      if (isActionMessageError(result)) {
        setMicrosoftMailboxError(getErrorMessage(result));
        return;
      }
      setMicrosoftMailboxError(null);
      setMicrosoftMailboxes(result.mailboxes);
    } catch (err) {
      console.error('Failed to load Microsoft outbound mailboxes:', err);
      setMicrosoftMailboxError(t('email.microsoft.mailbox.loadFailed', { defaultValue: 'Failed to load Microsoft 365 mailboxes' }));
    }
  };

  const loadDomains = async () => {
    try {
      const data = await getEmailDomains();
      if (isActionMessageError(data)) {
        setError(getErrorMessage(data));
        return;
      }
      setDomains(data);
    } catch (err: any) {
      console.error('Failed to load domains:', err);
    }
  };

  const saveSettings = async () => {
    if (!settings) return;

    setSaving(true);
    try {
      const result = await updateEmailSettings(settings);
      if (isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      setSettings(result);
      savedSettingsRef.current = JSON.stringify(result);
      setError(null);
      // Show success message
    } catch (err: any) {
      console.error('Failed to save email settings:', err);
      setError(t('email.errors.saveSettings', { defaultValue: 'Failed to save settings' }));
    } finally {
      setSaving(false);
    }
  };

  const hasUnsavedChanges = Boolean(
    settings && savedSettingsRef.current && JSON.stringify(settings) !== savedSettingsRef.current
  );

  const addDomain = async () => {
    if (!newDomain.trim()) return;

    try {
      const result = await addEmailDomain(newDomain.trim());
      if (isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      setNewDomain('');
      await loadDomains();
    } catch (err: any) {
      console.error('Failed to add email domain:', err);
      setError(t('email.errors.addDomain', { defaultValue: 'Failed to add domain' }));
    }
  };

  const verifyDomain = async (domain: string) => {
    try {
      const result = await verifyEmailDomain(domain);
      if (isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      await loadDomains();
    } catch (err: any) {
      console.error('Failed to verify email domain:', err);
      setError(t('email.errors.verifyDomain', { defaultValue: 'Failed to verify domain' }));
    }
  };

  const handleProviderChange = (providerType: 'smtp' | 'resend' | 'microsoft') => {
    if (!settings) return;

    setSelectedProvider(providerType);

    // Update the settings to use the selected provider
    const updatedSettings = {
      ...settings,
      emailProvider: providerType,
      providerConfigs: settings.providerConfigs.map(config => ({
        ...config,
        isEnabled: config.providerType === providerType
      }))
    };

    // Ensure we have a config for the selected provider
    const hasProvider = updatedSettings.providerConfigs.some(config => config.providerType === providerType);
    if (!hasProvider) {
      const newConfig = createDefaultProviderConfig(providerType, { isEnabled: true });
      updatedSettings.providerConfigs.push(newConfig);
    }

    if (providerType === 'microsoft') {
      const microsoftConfig = updatedSettings.providerConfigs.find(config => config.providerType === 'microsoft');
      const selectedMailbox = microsoftMailboxes.find(mailbox =>
        mailbox.providerId === microsoftConfig?.config?.inboundProviderId
      ) || microsoftMailboxes.find(mailbox => mailbox.status === 'connected');

      if (microsoftConfig && selectedMailbox) {
        const existingFromName = microsoftConfig.config.fromName;
        microsoftConfig.providerId = selectedMailbox.providerId;
        microsoftConfig.config = {
          inboundProviderId: selectedMailbox.providerId,
          mailbox: selectedMailbox.mailbox,
          from: selectedMailbox.mailbox,
          fromName: existingFromName === undefined
            ? selectedMailbox.senderDisplayName || undefined
            : existingFromName,
        };
      }
    }

    setSettings(updatedSettings);
  };

  const selectMicrosoftMailbox = (providerId: string) => {
    if (!settings) return;
    const mailbox = microsoftMailboxes.find(option => option.providerId === providerId);
    if (!mailbox) return;

    const existingMicrosoftConfig = settings.providerConfigs.find(
      config => config.providerType === 'microsoft'
    );

    const providerConfigs = settings.providerConfigs.map(config =>
      config.providerType === 'microsoft'
        ? {
            ...config,
            providerId: mailbox.providerId,
            config: {
              inboundProviderId: mailbox.providerId,
              mailbox: mailbox.mailbox,
              from: mailbox.mailbox,
              fromName: existingMicrosoftConfig?.config.fromName === undefined
                ? mailbox.senderDisplayName || undefined
                : existingMicrosoftConfig.config.fromName,
            },
          }
        : config
    );
    setSettings({ ...settings, providerConfigs });
  };

  const updateProviderConfig = (providerId: string, configUpdates: any) => {
    if (!settings) return;

    const updatedConfigs = settings.providerConfigs.map(config =>
      config.providerId === providerId
        ? { ...config, config: { ...config.config, ...configUpdates } }
        : config
    );

    setSettings({ ...settings, providerConfigs: updatedConfigs });
  };

  const getCurrentProviderConfig = () => {
    return settings?.providerConfigs.find(config => config.providerType === selectedProvider);
  };

  const renderSMTPConfig = () => {
    const config = getCurrentProviderConfig();
    if (!config) return null;

    return (
      <>
        <div className="grid grid-cols-1 gap-field sm:grid-cols-2">
          <SettingsField
            label={t('email.smtp.host.label', { defaultValue: 'SMTP host' })}
            htmlFor="smtp-host"
          >
            <Input
              id="smtp-host"
              value={config.config.host || ''}
              placeholder={t('email.smtp.host.placeholder', { defaultValue: 'smtp.example.com' })}
              onChange={(e) => updateProviderConfig(config.providerId, { host: e.target.value })}
            />
          </SettingsField>
          <SettingsField
            label={t('email.smtp.port.label', { defaultValue: 'Port' })}
            htmlFor="smtp-port"
          >
            <Input
              id="smtp-port"
              type="number"
              value={config.config.port || 587}
              placeholder={t('email.smtp.port.placeholder', { defaultValue: '587' })}
              onChange={(e) => updateProviderConfig(config.providerId, { port: parseInt(e.target.value) })}
            />
          </SettingsField>
        </div>

        <div className="grid grid-cols-1 gap-field sm:grid-cols-2">
          <SettingsField
            label={t('email.smtp.username.label', { defaultValue: 'Username' })}
            htmlFor="smtp-username"
          >
            <Input
              id="smtp-username"
              value={config.config.username || ''}
              placeholder={t('email.smtp.username.placeholder', { defaultValue: 'your-email@example.com' })}
              onChange={(e) => updateProviderConfig(config.providerId, { username: e.target.value })}
            />
          </SettingsField>
          <SettingsField
            label={t('email.smtp.password.label', { defaultValue: 'Password' })}
            htmlFor="smtp-password"
          >
            <div className="relative">
              <Input
                id="smtp-password"
                type={showPassword ? "text" : "password"}
                value={config.config.password === '***' ? '' : config.config.password || ''}
                placeholder={t('email.smtp.password.placeholder', { defaultValue: 'Enter password' })}
                onChange={(e) => updateProviderConfig(config.providerId, { password: e.target.value })}
              />
              <button
                type="button"
                className="absolute inset-y-0 right-0 pr-3 flex items-center"
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </SettingsField>
        </div>

        <p className="text-sm text-muted-foreground">
          {t('email.smtp.authHint', {
            defaultValue: 'Leave username and password blank if your relay accepts mail without authentication.'
          })}
        </p>

        <SettingsPart title={t('email.smtp.security.title', { defaultValue: 'Connection security' })}>
          <SettingsSwitchField
            id="smtp-secure"
            checked={config.config.secure ?? (Number(config.config.port) === 465)}
            onCheckedChange={(checked: boolean) => updateProviderConfig(config.providerId, { secure: checked })}
            label={t('email.smtp.security.secure', { defaultValue: 'Use implicit TLS (SSL on connect, typically port 465)' })}
          />

          <SettingsSwitchField
            id="smtp-require-tls"
            checked={config.config.requireTLS ?? false}
            onCheckedChange={(checked: boolean) => updateProviderConfig(config.providerId, { requireTLS: checked })}
            label={t('email.smtp.security.requireTls', { defaultValue: 'Require STARTTLS upgrade (ports 587 / 25)' })}
          />

          <SettingsSwitchField
            id="smtp-reject-unauthorized"
            checked={config.config.rejectUnauthorized !== false}
            onCheckedChange={(checked: boolean) => updateProviderConfig(config.providerId, { rejectUnauthorized: checked })}
            label={t('email.smtp.security.verifyCert', { defaultValue: 'Verify server certificate' })}
            help={t('email.smtp.security.verifyCertHint', {
              defaultValue: 'Turn this off only for a trusted relay on your own network that uses a self-signed certificate.'
            })}
          />
        </SettingsPart>
      </>
    );
  };

  const renderResendConfig = () => {
    const config = getCurrentProviderConfig();
    if (!config) return null;

    return (
      <>
        <SettingsField
          label={t('email.resend.apiKey.label', { defaultValue: 'Resend API key' })}
          htmlFor="resend-api-key"
          help={(
            <>
              {t('email.resend.apiKey.helpPrefix', { defaultValue: 'Get your API key from' })}{' '}
              <a href="https://resend.com/api-keys" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">resend.com/api-keys</a>
            </>
          )}
        >
          <div className="relative">
            <Input
              id="resend-api-key"
              type={showApiKey ? "text" : "password"}
              value={config.config.apiKey === '***' ? '' : config.config.apiKey || ''}
              placeholder={t('email.resend.apiKey.placeholder', { defaultValue: 're_xxxxxxxxxxxxxxxxxx' })}
              onChange={(e) => updateProviderConfig(config.providerId, { apiKey: e.target.value })}
            />
            <button
              type="button"
              className="absolute inset-y-0 right-0 pr-3 flex items-center"
              onClick={() => setShowApiKey(!showApiKey)}
            >
              {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </SettingsField>
      </>
    );
  };

  const renderMicrosoftConfig = () => {
    const config = getCurrentProviderConfig();
    if (!config) return null;

    return (
      <>
        <SettingsField
          label={t('email.microsoft.mailbox.label', { defaultValue: 'Sending mailbox' })}
          htmlFor="microsoft-outbound-mailbox"
        >
          <CustomSelect
            id="microsoft-outbound-mailbox"
            value={config.config.inboundProviderId || ''}
            onValueChange={selectMicrosoftMailbox}
            options={microsoftMailboxes.map(mailbox => ({
              value: mailbox.providerId,
              label: `${mailbox.providerName} — ${mailbox.mailbox}${mailbox.status === 'connected' ? '' : ` (${mailbox.status})`}`,
            }))}
            placeholder={t('email.microsoft.mailbox.placeholder', { defaultValue: 'Select a connected Microsoft 365 mailbox' })}
          />
        </SettingsField>
        {microsoftMailboxError ? (
          <p className="text-sm text-red-600 dark:text-red-400">{microsoftMailboxError}</p>
        ) : microsoftMailboxes.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('email.microsoft.mailbox.none', {
              defaultValue: 'Add and authorize a Microsoft 365 provider on the Inbound email tab first.',
            })}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t('email.microsoft.mailbox.help', {
              defaultValue: 'Messages are sent as this mailbox through Microsoft Graph and saved to Sent Items. Reconnect existing mailboxes to grant Mail.Send.',
            })}
          </p>
        )}
      </>
    );
  };

  const renderDomainStatus = (domain: DomainStatus) => {
    const getStatusIcon = () => {
      switch (domain.status) {
        case 'verified': return <CheckCircle className="h-4 w-4 text-green-500" />;
        case 'failed': return <XCircle className="h-4 w-4 text-red-500" />;
        default: return <Clock className="h-4 w-4 text-yellow-500" />;
      }
    };

    const getStatusBadge = () => {
      switch (domain.status) {
        case 'verified':
          return <Badge variant="success">{t('email.domains.verified', { defaultValue: 'Verified' })}</Badge>;
        case 'failed':
          return <Badge variant="error">{t('email.domains.failed', { defaultValue: 'Failed' })}</Badge>;
        default:
          return <Badge variant="secondary">{t('email.domains.pending', { defaultValue: 'Pending' })}</Badge>;
      }
    };

    return (
      <div key={domain.domain} className="border rounded-lg p-4">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            {getStatusIcon()}
            <span className="font-medium">{domain.domain}</span>
          </div>
          <div className="flex items-center gap-2">
            {getStatusBadge()}
            {domain.status === 'pending' && (
              <Button
                id={`verify-domain-${domain.domain}`}
                size="sm"
                variant="outline"
                onClick={() => verifyDomain(domain.domain)}
              >
                {t('common.actions.verify', { defaultValue: 'Verify' })}
              </Button>
            )}
          </div>
        </div>

        {domain.dnsRecords && domain.status !== 'verified' && (
          <div className="mt-3">
            <p className="text-sm text-muted-foreground mb-2">
              {t('email.domains.requiredDnsRecords', { defaultValue: 'Required DNS records:' })}
            </p>
            <div className="space-y-2 text-sm">
              {domain.dnsRecords.map((record, idx) => (
                <div key={idx} className="bg-muted p-2 rounded font-mono text-xs">
                  <strong>{record.type}</strong> {record.name} → {record.value}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  };

  if (loading) {
    return <div>{t('email.loading', { defaultValue: 'Loading email settings...' })}</div>;
  }

  if (error) {
    return (
      <div className="text-red-600">
        {t('email.error', { defaultValue: 'Error: {{error}}', error })}
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="text-red-600 dark:text-red-400">
        {t('email.errors.loadEmailSettings', { defaultValue: 'Failed to load email settings' })}
      </div>
    );
  }

  const selectedMicrosoftMailbox = selectedProvider === 'microsoft'
    ? getCurrentProviderConfig()?.config.from?.trim() || ''
    : '';
  const ticketIdentityError = selectedMicrosoftMailbox
    && settings?.ticketingFromEmail
    && settings.ticketingFromEmail.toLowerCase() !== selectedMicrosoftMailbox.toLowerCase()
      ? t('email.senderIdentities.ticket.microsoftMismatch', { mailbox: selectedMicrosoftMailbox })
      : null;

  const outboundContent = (
    <SettingsSections>
      <SettingsSection
        title={t('email.providerConfig.title', { defaultValue: 'Email provider configuration' })}
        description={t('email.descriptions.outbound', {
          defaultValue: 'Configure SMTP or API settings for sending emails from your application'
        })}
      >
        <SettingsField
          label={t('email.providerConfig.providerLabel', { defaultValue: 'Email provider' })}
          htmlFor="provider-select"
          help={selectedProvider === 'smtp'
            ? t('email.providerConfig.descriptions.smtp', {
                defaultValue: 'Configure traditional SMTP email server settings'
              })
            : selectedProvider === 'resend'
            ? t('email.providerConfig.descriptions.resend', {
                defaultValue: 'Configure Resend API for modern email delivery'
              })
            : t('email.providerConfig.descriptions.microsoft', {
                defaultValue: 'Send through the OAuth-connected Microsoft 365 mailbox used for inbound email'
              })
          }
        >
          <CustomSelect
            id="provider-select"
            value={selectedProvider}
            onValueChange={(value: string) => handleProviderChange(value as 'smtp' | 'resend' | 'microsoft')}
            options={[
              {
                value: 'smtp',
                label: t('email.providerConfig.options.smtp', { defaultValue: 'SMTP (traditional email server)' })
              },
              {
                value: 'resend',
                label: t('email.providerConfig.options.resend', { defaultValue: 'Resend (modern API service)' })
              },
              {
                value: 'microsoft',
                label: t('email.providerConfig.options.microsoft', { defaultValue: 'Microsoft 365 (Microsoft Graph)' })
              }
            ]}
            placeholder={t('email.providerConfig.placeholder', { defaultValue: 'Select email provider' })}
          />
        </SettingsField>

        <div className="flex items-center gap-head">
          <Badge variant={getCurrentProviderConfig()?.isEnabled ? "default" : "secondary"}>
            {getCurrentProviderConfig()?.isEnabled
              ? t('common.states.active', { defaultValue: 'Active' })
              : t('common.states.inactive', { defaultValue: 'Inactive' })}
          </Badge>
          <span className="text-sm text-muted-foreground">
            {t('email.providerConfig.status.provider', {
              defaultValue: '{{provider}} provider',
              provider: selectedProvider.toUpperCase(),
            })}
          </span>
        </div>

        {selectedProvider === 'smtp' && renderSMTPConfig()}
        {selectedProvider === 'resend' && renderResendConfig()}
        {selectedProvider === 'microsoft' && renderMicrosoftConfig()}

        <SettingsPart title={t('email.general.title', { defaultValue: 'General settings' })}>
          <SettingsSwitchField
            id="tracking-enabled"
            checked={settings?.trackingEnabled || false}
            onCheckedChange={(checked: boolean) => {
              if (settings) {
                setSettings({ ...settings, trackingEnabled: checked });
              }
            }}
            label={t('email.general.trackingEnabled', { defaultValue: 'Enable email tracking' })}
          />

          <SettingsField
            label={t('email.general.dailyLimit', { defaultValue: 'Daily email limit' })}
            htmlFor="daily-limit"
          >
            <Input
              id="daily-limit"
              type="number"
              value={settings?.maxDailyEmails || 1000}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                if (settings) {
                  setSettings({
                    ...settings,
                    maxDailyEmails: parseInt(e.target.value) || undefined
                  });
                }
              }}
            />
          </SettingsField>
        </SettingsPart>

        <FormActions
          id="email-settings"
          saveId="save-email-settings"
          mode="edit"
          isSaving={saving}
          saveDisabled={!!ticketIdentityError}
          onSave={saveSettings}
          className="justify-start"
        />
      </SettingsSection>

      <EmailSenderCardsProvider>
        <EmailSenderAddressesCard transport={selectedProvider} verifiedDomains={domains.filter(domain => domain.status === 'verified').map(domain => domain.domain)} microsoftMailboxes={microsoftMailboxes.map(mailbox => ({ providerId: mailbox.providerId, mailbox: mailbox.mailbox, providerName: mailbox.providerName }))} />
        <EmailSenderRoutingCard transport={selectedProvider} />
      </EmailSenderCardsProvider>

      <SettingsSection
        title={t('email.test.title', { defaultValue: 'Test outbound email' })}
        description={t('email.test.description', {
          defaultValue: 'Saves the current settings, then verifies the provider connection. Enter an address to also send a test message.'
        })}
      >
        <Button
          id="outbound-diagnostics-open"
          variant="outline"
          onClick={() => setDiagnosticsOpen(true)}
          disabled={!settings}
        >
          <Send className="h-4 w-4 mr-2" />
          {t('email.test.run', { defaultValue: 'Test connection' })}
        </Button>
      </SettingsSection>

      <OutboundEmailDiagnosticsDialog
        isOpen={diagnosticsOpen}
        onClose={() => setDiagnosticsOpen(false)}
        hasUnsavedChanges={hasUnsavedChanges}
      />
    </SettingsSections>
  );

  return (
    <CustomTabs
      value={activeTab}
      onTabChange={setActiveTab}
      tabs={[
        {
          id: 'inbound',
          label: t('email.tabs.inbound', { defaultValue: 'Inbound email' }),
          icon: Inbox,
          content: (
            <div className="space-y-field">
              <p className="text-sm text-muted-foreground">
                {t('email.descriptions.inbound', {
                  defaultValue: 'Configure email providers to receive and process emails as tickets'
                })}
              </p>
              <EmailProviderConfiguration
                onProviderAdded={(provider) => {
                  // Optional: Handle provider added event
                  console.log('Provider added:', provider);
                }}
                onProviderUpdated={(provider) => {
                  // Optional: Handle provider updated event
                  console.log('Provider updated:', provider);
                }}
                onProviderDeleted={(providerId) => {
                  // Optional: Handle provider deleted event
                  console.log('Provider deleted:', providerId);
                }}
              />
            </div>
          ),
        },
        {
          id: 'outbound',
          label: t('email.tabs.outbound', { defaultValue: 'Outbound email' }),
          icon: Send,
          content: outboundContent,
        },
      ]}
    />
  );
};
