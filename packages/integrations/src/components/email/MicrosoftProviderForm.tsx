/**
 * Microsoft Provider Configuration Form
 * Form for setting up Microsoft 365/Exchange Online email integration
 */

'use client';

import React, { useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { PROVIDER_SETUP_ENTRY_PATH } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { DrawerFooter } from '@alga-psa/ui/components/Drawer';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CheckCircle } from 'lucide-react';
import type { PublicEmailProvider } from './types';
import {
  createEmailProvider,
  updateEmailProvider,
  upsertEmailProvider,
  initiateEmailOAuth,
  getMicrosoftEmailIssuerOptions,
} from '@alga-psa/integrations/actions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { getInboundTicketDefaults } from '@alga-psa/integrations/actions';
import {
  getErrorMessage,
  isActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';
import type { MicrosoftEmailSetupReadiness } from '../../actions/integrations/providerReadiness';
import type {
  MicrosoftEmailIssuerChoice,
  MicrosoftEmailIssuerOption,
  MicrosoftEmailIssuerOptions,
} from '../../lib/microsoftEmailIssuerSelection';

type MicrosoftProviderFormData = {
  providerName: string;
  senderDisplayName?: string;
  mailbox: string;
  isActive: boolean;
  autoProcessEmails: boolean;
  folderFilters?: string;
  maxEmailsPerSync: number;
  inboundTicketDefaultsId?: string;
};

export interface MicrosoftProviderFormProps {
  tenant: string;
  provider?: PublicEmailProvider;
  onSuccess: (provider: PublicEmailProvider) => void;
  onCancel: () => void;
  emailSetup?: MicrosoftEmailSetupReadiness | null;
}

/**
 * Open the Microsoft sign-in popup synchronously, inside the click's user
 * gesture. Browsers block `window.open` calls that happen after an `await`, so
 * opening here and navigating once the server returns the authorize URL keeps
 * the window from being silently suppressed.
 */
function openMicrosoftOAuthPopup(): Window | null {
  try {
    return window.open('', 'microsoft-oauth', 'width=600,height=700,scrollbars=yes,resizable=yes');
  } catch {
    return null;
  }
}

/**
 * Split the comma-separated folder input into Graph folder filters. `\` and `/`
 * pass through untouched: the Graph adapter resolves nested folders written in
 * either notation (`Inbox\Support` as Outlook rules write it, or
 * `Inbox/Support`).
 */
export function normalizeMicrosoftFolderFilters(value: string | undefined, fallback: string[]): string[] {
  const filters = (value || '')
    .split(',')
    .map((folder) => folder.trim())
    .filter((folder) => folder.length > 0);
  return filters.length > 0 ? filters : fallback;
}

function closePopupQuietly(popup: Window | null): void {
  try {
    popup?.close();
  } catch {
    /* ignore */
  }
}

export function MicrosoftProviderForm({ 
  tenant,
  provider, 
  onSuccess, 
  onCancel,
  emailSetup,
}: MicrosoftProviderFormProps) {
  const { t } = useTranslation('msp/email-providers');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [oauthStatus, setOauthStatus] = useState<'idle' | 'authorizing' | 'success' | 'error'>('idle');
  const oauthCompletedRef = useRef(false);
  const oauthCleanupRef = useRef<(() => void) | null>(null);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [defaultsOptions, setDefaultsOptions] = useState<{ value: string; label: string }[]>([]);
  const [issuerOptions, setIssuerOptions] = useState<MicrosoftEmailIssuerOptions | null>(null);
  const [issuerOptionsLoading, setIssuerOptionsLoading] = useState(false);
  const [issuerOptionsError, setIssuerOptionsError] = useState<string | null>(null);
  const [selectedIssuer, setSelectedIssuer] = useState<MicrosoftEmailIssuerChoice | null>(null);

  const isEditing = !!provider;
  // A tenant profile awaiting Microsoft 365 admin approval. Only surfaced as a
  // status note on the bring-your-own-app path — never as a global warning.
  const ownAppPendingConsent = emailSetup?.state === 'pending_admin_consent';

  // The app that issued this provider's refresh token, derived from the
  // persisted provider row (never from the current binding).
  const currentIssuer = React.useMemo<MicrosoftEmailIssuerChoice | null>(() => {
    const config = provider?.microsoftConfig;
    if (!config?.client_id) return null;
    return {
      kind: config.microsoft_profile_id ? 'profile' : 'managed',
      ...(config.microsoft_profile_id ? { profileId: config.microsoft_profile_id } : {}),
      clientId: config.client_id,
    };
  }, [provider]);

  const resolveIssuerLabel = React.useCallback(
    (choice: MicrosoftEmailIssuerChoice | null): string | null => {
      if (!issuerOptions || !choice) return null;
      const option = [...(issuerOptions.managed ? [issuerOptions.managed] : []), ...issuerOptions.profiles].find(
        (candidate) => candidate.clientId.toLowerCase() === choice.clientId.toLowerCase()
      );
      return option?.label ?? null;
    },
    [issuerOptions]
  );

  // Label for the app currently selected in the form (pending reauthorization).
  const selectedIssuerLabel = React.useMemo(
    () => resolveIssuerLabel(selectedIssuer),
    [resolveIssuerLabel, selectedIssuer]
  );

  // Label for the app that actually issued this provider's refresh token.
  // "Current" must always come from the persisted provider config (server
  // truth), never from the unsaved selection — selecting a different app is
  // pending reauthorization until the callback persists it.
  const currentIssuerLabel = React.useMemo(
    () => resolveIssuerLabel(currentIssuer),
    [resolveIssuerLabel, currentIssuer]
  );

  const isSwitchingIssuer = Boolean(
    isEditing &&
    currentIssuer &&
    selectedIssuer &&
    currentIssuer.clientId.toLowerCase() !== selectedIssuer.clientId.toLowerCase()
  );

  // Load the eligible Microsoft applications once and default the selection.
  // `t` is read through a ref: a language switch must not reload and reset the choice.
  const tRef = useRef(t);
  tRef.current = t;
  const loadIssuerOptions = React.useCallback(async () => {
    setIssuerOptionsLoading(true);
    setIssuerOptionsError(null);
    try {
      const result = await getMicrosoftEmailIssuerOptions();
      if (!result.success || !result.issuers) {
        setIssuerOptionsError(result.error || tRef.current('forms.microsoft.issuer.loadFailed', { defaultValue: 'Failed to load Microsoft app options' }));
        return;
      }
      const options = result.issuers;
      setIssuerOptions(options);

      const allOptions = [...(options.managed ? [options.managed] : []), ...options.profiles];
      const matchesClientId = (candidate: MicrosoftEmailIssuerOption) =>
        candidate.clientId.toLowerCase() === (provider?.microsoftConfig?.client_id || '').toLowerCase();

      let defaultChoice: MicrosoftEmailIssuerChoice | null = null;
      const current = provider?.microsoftConfig;
      if (current?.client_id) {
        const managedMatch = options.managed && matchesClientId(options.managed) ? options.managed : undefined;
        const profileMatch = options.profiles.find(matchesClientId);
        if (current.microsoft_profile_id && profileMatch) {
          defaultChoice = { kind: 'profile', profileId: profileMatch.profileId, clientId: profileMatch.clientId };
        } else if (managedMatch) {
          defaultChoice = { kind: 'managed', clientId: managedMatch.clientId };
        } else if (profileMatch) {
          defaultChoice = { kind: 'profile', profileId: profileMatch.profileId, clientId: profileMatch.clientId };
        }
      }
      if (!defaultChoice && options.recommended) defaultChoice = options.recommended;
      if (!defaultChoice && options.managed) defaultChoice = { kind: 'managed', clientId: options.managed.clientId };
      if (!defaultChoice && options.profiles[0]) {
        defaultChoice = { kind: 'profile', profileId: options.profiles[0].profileId, clientId: options.profiles[0].clientId };
      }
      if (!defaultChoice && allOptions[0]) {
        defaultChoice = { kind: allOptions[0].kind, ...(allOptions[0].profileId ? { profileId: allOptions[0].profileId } : {}), clientId: allOptions[0].clientId };
      }
      setSelectedIssuer(defaultChoice);
    } catch (e) {
      setIssuerOptionsError(tRef.current('forms.microsoft.issuer.loadFailed', { defaultValue: 'Failed to load Microsoft app options' }));
    } finally {
      setIssuerOptionsLoading(false);
    }
  }, [provider]);

  React.useEffect(() => {
    void loadIssuerOptions();
  }, [loadIssuerOptions]);

  const microsoftProviderSchema = z.object({
    providerName: z.string().min(1, t('forms.microsoft.validation.providerNameRequired', { defaultValue: 'Configuration name is required' })),
    senderDisplayName: z
      .string()
      .max(255)
      .refine((value) => !/[\x00-\x1F\x7F"<>]/.test(value), {
        message: t('forms.microsoft.validation.senderDisplayNameInvalid', {
          defaultValue: 'Display name cannot contain quotes, angle brackets, or line breaks',
        }),
      })
      .optional(),
    mailbox: z.string().email(t('forms.microsoft.validation.emailRequired', { defaultValue: 'Valid email address is required' })),
    isActive: z.boolean(),
    autoProcessEmails: z.boolean(),
    folderFilters: z.string().optional(),
    maxEmailsPerSync: z.number().min(1).max(1000),
    inboundTicketDefaultsId: z.string().guid().optional()
  });

  const form = useForm<MicrosoftProviderFormData>({
    resolver: zodResolver(microsoftProviderSchema) as any,
    defaultValues: provider && provider.microsoftConfig ? {
      providerName: provider.providerName,
      senderDisplayName: provider.senderDisplayName || '',
      mailbox: provider.mailbox,
      isActive: provider.isActive,
      autoProcessEmails: provider.microsoftConfig.auto_process_emails ?? true,
      folderFilters: provider.microsoftConfig.folder_filters?.join(', ') || '',
      maxEmailsPerSync: provider.microsoftConfig.max_emails_per_sync ?? 50,
      inboundTicketDefaultsId: provider.inboundTicketDefaultsId || undefined
    } : {
      senderDisplayName: '',
      isActive: true,
      autoProcessEmails: true,
      folderFilters: '',
      maxEmailsPerSync: 50,
      inboundTicketDefaultsId: undefined
    }
  });

  // Load inbound ticket defaults options
  React.useEffect(() => {
    const loadDefaults = async () => {
      try {
        const res = await getInboundTicketDefaults();
        const options = (res.defaults || []).map((d) => ({ value: d.id, label: d.display_name || d.short_name }));
        setDefaultsOptions(options);
      } catch (e) {
        console.error('Failed to load inbound defaults', e);
      }
    };
    loadDefaults();
    const onUpdate = () => loadDefaults();
    window.addEventListener('inbound-defaults-updated', onUpdate);
    return () => window.removeEventListener('inbound-defaults-updated', onUpdate);
  }, []);

  React.useEffect(() => () => oauthCleanupRef.current?.(), []);

  

  const onSubmit = async (data: MicrosoftProviderFormData) => {
    setHasAttemptedSubmit(true);
    
    // Check if form is valid
    const isValid = await form.trigger();
    if (!isValid) {
      return;
    }
    
    try {
      setLoading(true);
      setError(null);

      const payload = {
        tenant,
        providerType: 'microsoft',
        providerName: data.providerName,
        senderDisplayName: data.senderDisplayName?.trim() || null,
        mailbox: data.mailbox,
        isActive: data.isActive,
        inboundTicketDefaultsId: data.inboundTicketDefaultsId,
        microsoftIssuer: selectedIssuer || undefined,
        microsoftConfig: {
          client_id: '',
          client_secret: '',
          tenant_id: '',
          auto_process_emails: data.autoProcessEmails,
          folder_filters: normalizeMicrosoftFolderFilters(data.folderFilters, ['Inbox']),
          max_emails_per_sync: data.maxEmailsPerSync
        }

      }

      const result = isEditing 
        ? await updateEmailProvider(provider.id, payload)
        : await createEmailProvider(payload);

      if (isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      // A setup error (e.g. failed auth-pause recovery: the revalidated
      // credentials were rejected) means the reconnect did NOT succeed —
      // the provider stays paused. Surface the error in the form and do not
      // report success: closing the drawer would clear the paused-state
      // banner while ingestion is still stopped.
      if (result.setupError) {
        setError(t('forms.common.messages.setupIncomplete', {
          defaultValue: 'Provider saved but setup incomplete: {{error}}',
          error: result.setupError,
        }));
        return;
      }

      onSuccess(result.provider);

    } catch (err: any) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleOAuthAuthorization = async () => {
    setOauthStatus('authorizing');
    setError(null);

    // Open the popup before any await so the browser treats it as part of the
    // click gesture; a blocked popup is reported immediately instead of leaving
    // the button stuck on "Signing in…".
    const popup = openMicrosoftOAuthPopup();
    if (!popup) {
      setOauthStatus('error');
      setError(t('forms.microsoft.validation.popupBlocked', { defaultValue: 'Failed to open OAuth popup. Please allow popups for this site.' }));
      return;
    }

    try {
      const formData = form.getValues();

      // Validate required fields for OAuth
      const isValid = await form.trigger();
      if (!isValid) {
        closePopupQuietly(popup);
        setOauthStatus('error');
        setError(t('forms.microsoft.validation.authorizeRequiresValid', { defaultValue: 'Please fill in all required fields before authorizing' }));
        return;
      }

      // An explicit issuer choice is mandatory so the server never guesses the app.
      if (!selectedIssuer) {
        closePopupQuietly(popup);
        setOauthStatus('error');
        setError(t('forms.microsoft.validation.issuerRequired', { defaultValue: 'Choose a Microsoft app before signing in' }));
        return;
      }

      // Save provider first so the signed state has a provider to bind to.
      // Skip automation: the mailbox has no tokens yet, so webhook setup would
      // fail and leave the row in an error state before sign-in. The submit
      // path (`onSubmit`) runs automation once OAuth has stored tokens.
      let providerId = provider?.id;
      if (!providerId) {
        const payload = {
          tenant,
          providerType: 'microsoft',
          providerName: formData.providerName,
          senderDisplayName: formData.senderDisplayName?.trim() || null,
          mailbox: formData.mailbox,
          isActive: formData.isActive,
          inboundTicketDefaultsId: formData.inboundTicketDefaultsId || undefined,
          microsoftIssuer: selectedIssuer,
          microsoftConfig: {
            client_id: '',
            client_secret: '',
            tenant_id: '',
            auto_process_emails: formData.autoProcessEmails,
            folder_filters: normalizeMicrosoftFolderFilters(formData.folderFilters, ['INBOX']),
            max_emails_per_sync: formData.maxEmailsPerSync
          }
        };

        const result = await upsertEmailProvider(payload, true);
        if (isActionMessageError(result)) {
          throw new Error(getErrorMessage(result));
        }
        if (result.setupError) {
          throw new Error(result.setupError);
        }
        providerId = result.provider.id;
      }

      // Get OAuth URL via server action
      const oauthInit = await initiateEmailOAuth({
        provider: 'microsoft',
        providerId: providerId,
        purpose: isEditing ? 'reconnect' : 'create',
        issuer: selectedIssuer,
      });
      if (!oauthInit.success) {
        throw new Error((oauthInit as { success: false; error: string }).error || t('forms.microsoft.validation.oauthInitiateFailed', { defaultValue: 'Failed to initiate OAuth' }));
      }
      const { authUrl } = oauthInit;

      oauthCleanupRef.current?.();
      oauthCompletedRef.current = false;

      // The user may have closed the popup while the server was responding.
      if (popup.closed) {
        setOauthStatus('error');
        setError(t('forms.microsoft.validation.closedEarly', { defaultValue: 'Authorization window closed before completing. Please try again.' }));
        return;
      }

      // Navigate the already-open popup to the Microsoft authorize URL.
      popup.location.href = authUrl;

      // Monitor popup for completion
      const checkClosed = setInterval(() => {
        if (popup.closed) {
          oauthCleanupRef.current?.();
          if (!oauthCompletedRef.current) {
            setOauthStatus('error');
            setError(t('forms.microsoft.validation.closedEarly', { defaultValue: 'Authorization window closed before completing. Please try again.' }));
          }
        }
      }, 1000);

      // Listen for OAuth callback
      const messageHandler = (event: MessageEvent) => {
        // Validate message is from our callback
        if (
          event.origin === window.location.origin &&
          event.data.type === 'oauth-callback' &&
          event.data.provider === 'microsoft'
        ) {
          oauthCompletedRef.current = true;
          oauthCleanupRef.current?.();
          closePopupQuietly(popup);

          if (event.data.success) {
            setOauthStatus('success');
          } else {
            setOauthStatus('error');
            setError(event.data.errorDescription || event.data.error || t('forms.microsoft.validation.authorizationFailed', { defaultValue: 'Authorization failed' }));
          }
          
        }
      };

      window.addEventListener('message', messageHandler);
      oauthCleanupRef.current = () => {
        clearInterval(checkClosed);
        window.removeEventListener('message', messageHandler);
        oauthCleanupRef.current = null;
      };

    } catch (err) {
      closePopupQuietly(popup);
      setOauthStatus('error');
      console.error('Failed to start Microsoft authorization:', err);
      setError(getErrorMessage(err));
    }
  };

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
      {/* Error Display (moved to top for visibility) */}
      {hasAttemptedSubmit && Object.keys(form.formState.errors).length > 0 && (
        <Alert variant="destructive">
          <AlertDescription>
            <p className="font-medium mb-2">{t('forms.common.validation.requiredFieldsTitle', { defaultValue: 'Please fill in the required fields:' })}</p>
            <ul className="list-disc list-inside space-y-1">
              {form.formState.errors.providerName && <li>{t('forms.microsoft.requiredFields.providerName', { defaultValue: 'Configuration name' })}</li>}
              {form.formState.errors.mailbox && <li>{t('forms.microsoft.requiredFields.emailAddress', { defaultValue: 'Email address' })}</li>}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* Basic Configuration */}
      <Card>
        <CardHeader>
          <CardTitle>{t('forms.microsoft.basic.title', { defaultValue: 'Basic configuration' })}</CardTitle>
          <CardDescription>
            {t('forms.microsoft.basic.description', { defaultValue: 'Basic settings for your Microsoft 365 email provider' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="providerName">{t('forms.microsoft.basic.providerNameLabel', { defaultValue: 'Configuration name *' })}</Label>
              <Input
                id="providerName"
                {...form.register('providerName')}
                placeholder={t('forms.microsoft.basic.providerNamePlaceholder', { defaultValue: 'e.g., Support mailbox (internal)' })}
                className={hasAttemptedSubmit && form.formState.errors.providerName ? 'border-destructive' : ''}
              />
              <p className="text-xs text-muted-foreground">
                {t('forms.microsoft.basic.providerNameHelp', { defaultValue: 'Internal name used to identify this configuration. Not shown in outbound emails.' })}
              </p>
              {form.formState.errors.providerName && (
                <p className="text-sm text-destructive">{form.formState.errors.providerName.message}</p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="mailbox">{t('forms.microsoft.basic.emailLabel', { defaultValue: 'Email address *' })}</Label>
              <Input
                id="mailbox"
                type="email"
                {...form.register('mailbox')}
                placeholder={t('forms.microsoft.basic.emailPlaceholder', { defaultValue: 'support@client.com' })}
                className={hasAttemptedSubmit && form.formState.errors.mailbox ? 'border-destructive' : ''}
              />
              {form.formState.errors.mailbox && (
                <p className="text-sm text-destructive">{form.formState.errors.mailbox.message}</p>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="senderDisplayName">{t('forms.microsoft.basic.senderDisplayNameLabel', { defaultValue: 'Sender display name' })}</Label>
            <Input
              id="senderDisplayName"
              {...form.register('senderDisplayName')}
              placeholder={t('forms.microsoft.basic.senderDisplayNamePlaceholder', { defaultValue: 'e.g., Acme Support' })}
            />
            <p className="text-xs text-muted-foreground">
              {t('forms.microsoft.basic.senderDisplayNameHelp', { defaultValue: 'Display name shown in the From header on outbound ticket emails. It applies when this mailbox matches the configured outbound ticketing address. Leave blank to use the ticket board name.' })}
            </p>
          </div>

          <div className="flex items-center space-x-2">
            <Switch
              id="isActive"
              checked={form.watch('isActive')}
              onCheckedChange={(checked: boolean) => form.setValue('isActive', checked)}
            />
            <Label htmlFor="isActive">{t('forms.microsoft.basic.enableProvider', { defaultValue: 'Enable this provider' })}</Label>
          </div>
      </CardContent>
    </Card>

    {/* Ticket Defaults selection */}
    <Card>
      <CardHeader>
        <CardTitle>{t('forms.common.ticketDefaults.title', { defaultValue: 'Ticket defaults' })}</CardTitle>
        <CardDescription>
          {t('forms.common.ticketDefaults.description', { defaultValue: 'Select defaults to apply to email-created tickets' })}
          <Button
            id="manage-defaults-link"
            type="button"
            variant="link"
            className="ml-2 p-0 h-auto"
            onClick={() => window.dispatchEvent(new CustomEvent('open-defaults-tab'))}
          >
            {t('forms.common.actions.manageDefaults', { defaultValue: 'Manage defaults' })}
          </Button>
        </CardDescription>
      </CardHeader>
      <CardContent>
        <CustomSelect
          id="microsoft-inbound-defaults-select"
          label={t('forms.common.ticketDefaults.label', { defaultValue: 'Inbound ticket defaults' })}
          value={form.watch('inboundTicketDefaultsId') || ''}
          onValueChange={(v) => form.setValue('inboundTicketDefaultsId', v || undefined)}
          options={defaultsOptions}
          placeholder={t('forms.common.ticketDefaults.placeholder', { defaultValue: 'Select defaults (optional)' })}
          allowClear
        />
        <div className="text-right">
          <Button id="refresh-defaults-list" type="button" variant="outline" size="sm" onClick={() => window.dispatchEvent(new CustomEvent('inbound-defaults-updated'))}>
            {t('forms.common.actions.refreshList', { defaultValue: 'Refresh list' })}
          </Button>
        </div>
      </CardContent>
    </Card>

      {/* Microsoft OAuth Configuration */}
      <Card>
        <CardHeader>
          <CardTitle>{t('forms.microsoft.hostedOauth.sectionTitle', { defaultValue: 'Connect Microsoft 365' })}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Explicit issuer choice: which Microsoft app authorizes this mailbox.
              The picker is the single readiness surface — every option it lists
              is fully authorized to sign in, so no separate setup banner. */}
          <div className="space-y-3">
            <div>
              <div className="text-sm font-medium">
                {t('forms.microsoft.issuer.title', { defaultValue: 'Microsoft app that authorizes this mailbox' })}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('forms.microsoft.issuer.description', {
                  defaultValue: 'Choose which application signs in as this mailbox. This choice is stored with the mailbox and does not affect other services.',
                })}
              </p>
            </div>

            {issuerOptionsLoading ? (
              <div className="space-y-2">
                <div className="h-16 w-full animate-pulse rounded-lg border" />
              </div>
            ) : issuerOptionsError ? (
              <Alert variant="destructive">
                <AlertDescription>
                  <div className="space-y-2">
                    <div>{issuerOptionsError}</div>
                    <Button
                      id="retry-microsoft-issuer-options-button"
                      type="button"
                      variant="link"
                      className="h-auto p-0"
                      onClick={() => void loadIssuerOptions()}
                    >
                      {t('forms.microsoft.issuer.retry', { defaultValue: 'Try again' })}
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : issuerOptions && (issuerOptions.managed || issuerOptions.profiles.length > 0) ? (
              <div className="space-y-2">
                {issuerOptions.managed && (
                  <button
                    id="microsoft-issuer-option-managed"
                    type="button"
                    onClick={() => setSelectedIssuer({ kind: 'managed', clientId: issuerOptions.managed!.clientId })}
                    className={`flex w-full items-start gap-3 rounded-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 ${
                      selectedIssuer?.kind === 'managed'
                        ? 'border-blue-500 bg-blue-50 dark:border-blue-400 dark:bg-blue-500/20'
                        : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] hover:bg-muted/30'
                    }`}
                  >
                    <input
                      id="microsoft-issuer-managed-radio"
                      type="radio"
                      name="microsoft-issuer"
                      className="mt-1"
                      checked={selectedIssuer?.kind === 'managed'}
                      onChange={() => setSelectedIssuer({ kind: 'managed', clientId: issuerOptions.managed!.clientId })}
                    />
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        {t('forms.microsoft.issuer.managedLabel', { defaultValue: 'AlgaPSA app (managed by Nine Minds)' })}
                        <Badge variant="success">{t('forms.microsoft.issuer.recommended', { defaultValue: 'Recommended' })}</Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t('forms.microsoft.issuer.managedDescription', { defaultValue: 'No Microsoft app registration is required on your side.' })}
                      </p>
                    </div>
                  </button>
                )}

                {issuerOptions.profiles.map((option) => (
                  <button
                    key={option.profileId}
                    id={`microsoft-issuer-option-profile-${option.profileId}`}
                    type="button"
                    onClick={() =>
                      option.profileId &&
                      setSelectedIssuer({ kind: 'profile', profileId: option.profileId, clientId: option.clientId })
                    }
                    className={`flex w-full items-start gap-3 rounded-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 ${
                      selectedIssuer?.kind === 'profile' && selectedIssuer.profileId === option.profileId
                        ? 'border-blue-500 bg-blue-50 dark:border-blue-400 dark:bg-blue-500/20'
                        : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] hover:bg-muted/30'
                    }`}
                  >
                    <input
                      id={`microsoft-issuer-profile-radio-${option.profileId}`}
                      type="radio"
                      name="microsoft-issuer"
                      className="mt-1"
                      checked={selectedIssuer?.kind === 'profile' && selectedIssuer.profileId === option.profileId}
                      onChange={() =>
                        option.profileId &&
                        setSelectedIssuer({ kind: 'profile', profileId: option.profileId, clientId: option.clientId })
                      }
                    />
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm font-medium">{option.label}</div>
                      <p className="break-all font-mono text-xs text-muted-foreground">{option.clientId}</p>
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              <Alert variant="warning">
                <AlertDescription>
                  <div className="space-y-2">
                    <div>
                      {ownAppPendingConsent
                        ? t('forms.microsoft.issuer.pendingConsentEmpty', { defaultValue: 'Your Microsoft app is waiting for Microsoft 365 administrator approval. Once it is approved in Providers, come back to sign in.' })
                        : t('forms.microsoft.issuer.noneAvailable', { defaultValue: 'To connect Microsoft 365, first set up a Microsoft app in Providers, then come back.' })}
                    </div>
                    <Button
                      id="microsoft-issuer-none-open-providers-button"
                      type="button"
                      variant="link"
                      className="h-auto p-0"
                      onClick={() => window.location.assign(PROVIDER_SETUP_ENTRY_PATH)}
                    >
                      {t('forms.microsoft.readiness.openProviders', { defaultValue: 'Open Providers' })}
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {/* Progressive disclosure: bringing your own Microsoft app is an
                optional path, so it is a quiet prompt — not a warning — and only
                appears while no tenant app is usable yet. */}
            {!issuerOptionsLoading && !issuerOptionsError && issuerOptions?.managed && issuerOptions.profiles.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {ownAppPendingConsent
                  ? t('forms.microsoft.issuer.pendingConsentHint', { defaultValue: 'Your own Microsoft app is still waiting for Microsoft 365 administrator approval.' })
                  : t('forms.microsoft.issuer.ownAppPrompt', { defaultValue: 'Prefer to sign in with your own Microsoft app?' })}{' '}
                <Button
                  id="microsoft-issuer-own-app-providers-link"
                  type="button"
                  variant="link"
                  className="h-auto p-0 text-xs"
                  onClick={() => window.location.assign(PROVIDER_SETUP_ENTRY_PATH)}
                >
                  {ownAppPendingConsent
                    ? t('forms.microsoft.readiness.openProviders', { defaultValue: 'Open Providers' })
                    : t('forms.microsoft.issuer.ownAppSetupLink', { defaultValue: 'Set it up in Providers' })}
                </Button>
              </p>
            )}

            {isEditing && currentIssuer && (
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">
                  {t('forms.microsoft.issuer.currentApp', {
                    defaultValue: 'Current app: {{app}}',
                    app: currentIssuerLabel || currentIssuer.clientId,
                  })}
                </div>

                {isSwitchingIssuer && selectedIssuer && (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2">
                    <span className="text-xs font-medium">
                      {t('forms.microsoft.issuer.selectedApp', {
                        defaultValue: 'Selected app: {{app}}',
                        app: selectedIssuerLabel || selectedIssuer.clientId,
                      })}
                    </span>
                    <Badge variant="warning">
                      {t('forms.microsoft.issuer.pendingReauth', {
                        defaultValue: 'Pending reauthorization',
                      })}
                    </Badge>
                  </div>
                )}
              </div>
            )}

            {isSwitchingIssuer && (
              <Alert variant="warning">
                <AlertDescription>
                  {t('forms.microsoft.issuer.switchWarning', {
                    defaultValue: 'Changing the Microsoft app requires reconnecting this mailbox. Sign in with Microsoft again to finish the switch.',
                  })}
                </AlertDescription>
              </Alert>
            )}
          </div>

          <div className="flex justify-end">
            <Button
              id="oauth-authorize-btn"
              type="button"
              onClick={handleOAuthAuthorization}
              disabled={issuerOptionsLoading || !selectedIssuer || oauthStatus === 'authorizing'}
            >
              {oauthStatus === 'authorizing' && t('forms.microsoft.oauth.signingIn', { defaultValue: 'Signing in…' })}
              {oauthStatus === 'success' && <><CheckCircle className="mr-2 h-4 w-4" />{t('forms.common.oauth.authorized', { defaultValue: 'Authorized' })}</>}
              {(oauthStatus === 'idle' || oauthStatus === 'error') && t('forms.microsoft.oauth.signIn', { defaultValue: 'Sign in with Microsoft' })}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Advanced Settings */}
      <Card>
        <CardHeader>
          <CardTitle>{t('forms.microsoft.advanced.title', { defaultValue: 'Advanced settings' })}</CardTitle>
          <CardDescription>
            {t('forms.microsoft.advanced.description', { defaultValue: 'Configure advanced email processing options' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="folderFilters">{t('forms.microsoft.advanced.folderFiltersLabel', { defaultValue: 'Folder filters' })}</Label>
              <Input
                id="folderFilters"
                {...form.register('folderFilters')}
                placeholder={t('forms.microsoft.advanced.folderFiltersPlaceholder', { defaultValue: 'Inbox, Support, Custom Folder' })}
              />
              <p className="text-xs text-muted-foreground">
                {t('forms.microsoft.advanced.folderFiltersHelp', { defaultValue: 'Comma-separated list of folders to monitor (default: Inbox). Use the exact folder name as it appears in Outlook, and write nested folders as Inbox/Subfolder.' })}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="maxEmailsPerSync">{t('forms.microsoft.advanced.maxEmailsPerSync', { defaultValue: 'Max emails per sync' })}</Label>
              <Controller
                control={form.control}
                name="maxEmailsPerSync"
                render={({ field }) => (
                  <NumericInput
                    id="maxEmailsPerSync"
                    maxDecimals={0}
                    min={1}
                    max={1000}
                    {...field}
                    // Not undefined: the form library reads that as "back to the default".
                    onChange={(value) => field.onChange(value ?? null)}
                  />
                )}
              />
            </div>
          </div>

        </CardContent>
      </Card>

      {/* Form Actions */}
      <DrawerFooter className="items-center">
        <Button id="cancel-btn" type="button" variant="outline" onClick={onCancel}>
          {t('forms.common.actions.cancel', { defaultValue: 'Cancel' })}
        </Button>
        <Button 
          id="submit-btn" 
          type="submit" 
          disabled={loading}
          className={Object.keys(form.formState.errors).length > 0 && !loading ? 'opacity-50' : ''}
        >
          {loading
            ? t('common:actions.saving')
            : isEditing
            ? t('forms.common.actions.updateProvider', { defaultValue: 'Update provider' })
            : t('forms.common.actions.addProvider', { defaultValue: 'Add provider' })}
        </Button>
      </DrawerFooter>
    </form>
  );
}
