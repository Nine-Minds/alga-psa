/**
 * Enterprise Edition IMAP Provider Configuration Form
 */

'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Button, Input, Label, Switch, Alert, AlertDescription, Card, CardContent, CardDescription, CardHeader, CardTitle, CustomSelect } from '@alga-psa/ui/components';
import { Eye, EyeOff } from 'lucide-react';
import toast from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TFunction } from 'i18next';
import type { PublicEmailProvider } from '@alga-psa/integrations/components/email/types';
import { createEmailProvider, updateEmailProvider } from '@alga-psa/integrations/actions/email-actions/emailProviderActions';
import {
  joinTrustedAuthservIds,
  partitionTrustedAuthservIds,
  splitTrustedAuthservIdsInput,
} from '@alga-psa/shared/lib/email/trustedAuthservIds';
import { getInboundTicketDefaults } from '@alga-psa/integrations/actions/email-actions/inboundTicketDefaultsActions';
import {
  getErrorMessage,
  isActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';

const TRUSTED_AUTHSERV_IDS_HELP_DEFAULT =
  'Comma-separated authserv-ids, for example mx.example.net. Leave empty and Authentication-Results headers on this mailbox are not trusted: only DKIM-verified contact replies are credited, and internal-user attribution stays off. Only list your own receiving MTA\'s authserv-id, and only if that MTA strips or overrides inbound Authentication-Results headers that claim the same id.';

const buildImapProviderSchema = (t: TFunction) => z.object({
  providerName: z.string().min(1, t('forms.imap.validation.providerNameRequired', {
    defaultValue: 'Configuration name is required',
  })),
  senderDisplayName: z
    .string()
    .max(255)
    .refine((value) => !/[\x00-\x1F\x7F"<>]/.test(value), t('forms.imap.validation.senderDisplayNameInvalid', {
      defaultValue: 'Display name cannot contain quotes, angle brackets, or line breaks',
    }))
    .optional(),
  mailbox: z
    .string()
    .trim()
    .min(1, t('forms.imap.validation.mailboxRequired', { defaultValue: 'Mailbox is required' }))
    .refine((value) => {
      const lower = value.toLowerCase();
      const isLocalPartOnly = /^[^\s@]+$/.test(lower);
      const isEmailLike = /^[^\s@]+@[^\s@]+$/.test(lower);
      return isLocalPartOnly || isEmailLike;
    }, t('forms.imap.validation.mailboxInvalid', {
      defaultValue: 'Valid mailbox is required (e.g. user@domain.com, user@localhost, user@test-server, or user)',
    })),
  host: z.string().min(1, t('forms.imap.validation.hostRequired', { defaultValue: 'IMAP host is required' })),
  port: z.number().min(1).max(65535),
  secure: z.boolean(),
  allowStarttls: z.boolean(),
  authType: z.enum(['password', 'oauth2']),
  username: z.string().min(1, t('forms.imap.validation.usernameRequired', {
    defaultValue: 'IMAP username is required',
  })),
  password: z.string().optional(),
  oauthAuthorizeUrl: z.string().optional(),
  oauthTokenUrl: z.string().optional(),
  oauthClientId: z.string().optional(),
  oauthClientSecret: z.string().optional(),
  oauthScopes: z.string().optional(),
  isActive: z.boolean(),
  folderFilters: z.string().optional(),
  trustedAuthservIds: z
    .string()
    .optional()
    .superRefine((value, ctx) => {
      const { invalid, overflow } = partitionTrustedAuthservIds(splitTrustedAuthservIdsInput(value));
      if (invalid.length > 0) ctx.addIssue({ code: 'custom', message: t('forms.imap.validation.trustedAuthservIdsInvalid', {
        defaultValue: 'Each authserv-id must be a single token with no spaces, ";" or "="',
      }) });
      else if (overflow) ctx.addIssue({ code: 'custom', message: t('forms.imap.validation.trustedAuthservIdsTooMany', {
        defaultValue: 'Too many authserv-ids',
      }) });
    }),
  inboundTicketDefaultsId: z.string().guid().optional()
});

type EEImapProviderFormData = z.infer<ReturnType<typeof buildImapProviderSchema>>;

interface EEImapProviderFormProps {
  tenant: string;
  provider?: PublicEmailProvider;
  onSuccess: (provider: PublicEmailProvider) => void;
  onCancel: () => void;
}

export function ImapProviderForm({
  tenant,
  provider,
  onSuccess,
  onCancel
}: EEImapProviderFormProps) {
  const { t } = useTranslation('msp/email-providers');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [showClientSecret, setShowClientSecret] = useState(false);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [defaultsOptions, setDefaultsOptions] = useState<{ value: string; label: string }[]>([]);
  const [oauthStatus, setOauthStatus] = useState<'idle' | 'authorizing' | 'error'>('idle');

  const isEditing = !!provider;

  const imapProviderSchema = useMemo(() => buildImapProviderSchema(t), [t]);

  const form = useForm<EEImapProviderFormData>({
    resolver: zodResolver(imapProviderSchema) as any,
    defaultValues: provider && provider.imapConfig ? {
      providerName: provider.providerName,
      senderDisplayName: provider.senderDisplayName || '',
      mailbox: provider.mailbox,
      host: provider.imapConfig.host,
      port: provider.imapConfig.port,
      secure: provider.imapConfig.secure,
      allowStarttls: provider.imapConfig.allow_starttls,
      authType: provider.imapConfig.auth_type,
      username: provider.imapConfig.username,
      password: '',
      oauthAuthorizeUrl: provider.imapConfig.oauth_authorize_url || '',
      oauthTokenUrl: provider.imapConfig.oauth_token_url || '',
      oauthClientId: provider.imapConfig.oauth_client_id || '',
      oauthClientSecret: '', // stored secret is never sent to the browser; blank keeps it
      oauthScopes: provider.imapConfig.oauth_scopes || '',
      isActive: provider.isActive,
      folderFilters: provider.imapConfig.folder_filters?.join(', ') || '',
      trustedAuthservIds: joinTrustedAuthservIds(provider.imapConfig.trusted_authserv_ids),
      inboundTicketDefaultsId: (provider as any).inboundTicketDefaultsId || undefined
    } : {
      senderDisplayName: '',
      port: 993,
      secure: true,
      allowStarttls: false,
      authType: 'password',
      isActive: true,
      folderFilters: '',
      trustedAuthservIds: '',
      inboundTicketDefaultsId: undefined
    }
  });

  useEffect(() => {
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
    window.addEventListener('inbound-defaults-updated', onUpdate as any);
    return () => window.removeEventListener('inbound-defaults-updated', onUpdate as any);
  }, []);

  const onSubmit = async (data: EEImapProviderFormData) => {
    setHasAttemptedSubmit(true);
    const isValid = await form.trigger();
    if (!isValid) return;

    try {
      setLoading(true);
      setError(null);

      const payload = {
        tenant,
        providerType: 'imap',
        providerName: data.providerName,
        senderDisplayName: data.senderDisplayName?.trim() || null,
        mailbox: data.mailbox,
        isActive: data.isActive,
        inboundTicketDefaultsId: (form.getValues() as any).inboundTicketDefaultsId || undefined,
        imapConfig: {
          host: data.host,
          port: data.port,
          secure: data.secure,
          allow_starttls: data.allowStarttls,
          auth_type: data.authType,
          username: data.username,
          password: data.password || undefined,
          oauth_authorize_url: data.oauthAuthorizeUrl || undefined,
          oauth_token_url: data.oauthTokenUrl || undefined,
          oauth_client_id: data.oauthClientId || undefined,
          oauth_client_secret: data.oauthClientSecret || undefined,
          oauth_scopes: data.oauthScopes || undefined,
          auto_process_emails: true,
          folder_filters: data.folderFilters ? data.folderFilters.split(',').map(f => f.trim()).filter(Boolean) : [],
          // Always sent: the saved list round-trips unchanged, and an emptied field clears it.
          trusted_authserv_ids: splitTrustedAuthservIdsInput(data.trustedAuthservIds),
          // Not exposed in UI (configured via env / defaults)
          max_emails_per_sync: 5,
          connection_timeout_ms: 10_000,
          socket_keepalive: true,
        }
      };

      const result = isEditing
        ? await updateEmailProvider(provider.id, payload, true)
        : await createEmailProvider(payload, true);

      if (isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      // A setup error (e.g. failed auth-pause recovery: the submitted
      // credentials were rejected by the source) means the reconnect did NOT
      // succeed — the provider stays paused. Surface the error in the form
      // and do not report success: closing the drawer would clear the
      // paused-state banner while ingestion is still stopped.
      if (result.setupError) {
        setError(t('forms.common.messages.setupIncomplete', {
          defaultValue: 'Provider saved but setup incomplete: {{error}}',
          error: result.setupError,
        }));
        return;
      }

      if (result.reconnectRequired) {
        // Destination and authentication changes both invalidate stored credentials.
        toast(t('imapForm.messages.reconnectRequired', {
          defaultValue: 'Connection or authentication settings changed. Enter replacement credentials or reconnect OAuth before testing the connection.',
        }), { icon: '⚠️', duration: 8000 });
      }

      onSuccess(result.provider);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const authType = form.watch('authType');
  const oauthAuthorizationStatus = provider?.imapConfig?.oauth_authorization_status ?? 'not_connected';

  const handleOauthConnect = async () => {
    if (!provider?.id) return;
    try {
      setOauthStatus('authorizing');
      const response = await fetch('/api/email/oauth/imap/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: provider.id }),
      });
      const result = await response.json();
      if (!response.ok || !result.authUrl) {
        throw new Error(result.error || 'Failed to initiate IMAP OAuth');
      }
      window.open(result.authUrl, '_blank', 'width=600,height=700');
      setOauthStatus('idle');
    } catch (err) {
      console.error(err);
      setOauthStatus('error');
    }
  };

  return (
    <form onSubmit={form.handleSubmit(onSubmit, (errors) => { console.error('Form validation errors:', errors); setHasAttemptedSubmit(true); })} className="space-y-6">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t('imapForm.sections.basic.title')}</CardTitle>
          <CardDescription>{t('imapForm.sections.basic.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <Label htmlFor="providerName">{t('imapForm.fields.providerName', { defaultValue: 'Configuration name' })}</Label>
            <Input
              id="providerName"
              {...form.register('providerName')}
              placeholder={t('imapForm.fields.providerNamePlaceholder', { defaultValue: 'e.g., Support IMAP (internal)' })}
              error={form.formState.errors.providerName?.message}
            />
            <p className="text-xs text-muted-foreground mt-1">
              {t('imapForm.fields.providerNameHelp', { defaultValue: 'Internal name used to identify this configuration. Not shown in outbound emails.' })}
            </p>
          </div>
          <div>
            <Label htmlFor="senderDisplayName">{t('imapForm.fields.senderDisplayName', { defaultValue: 'Sender display name' })}</Label>
            <Input
              id="senderDisplayName"
              {...form.register('senderDisplayName')}
              placeholder={t('imapForm.fields.senderDisplayNamePlaceholder', { defaultValue: 'e.g., Acme Support' })}
            />
            <p className="text-xs text-muted-foreground mt-1">
              {t('imapForm.fields.senderDisplayNameHelp', { defaultValue: 'Display name shown in the From header on outbound ticket emails (replies, closures). Applied only when this mailbox matches the tenant\'s outbound ticketing-from address. Leave blank to fall back to the ticket\'s board name.' })}
            </p>
          </div>
          <div>
            <Label htmlFor="mailbox">{t('imapForm.fields.mailboxAddress')}</Label>
            <Input id="mailbox" type="email" {...form.register('mailbox')} error={form.formState.errors.mailbox?.message} />
          </div>
          <div>
            <Label htmlFor="host">{t('imapForm.fields.imapHost')}</Label>
            <Input id="host" {...form.register('host')} error={form.formState.errors.host?.message} />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="port">{t('imapForm.fields.port')}</Label>
              <Controller
                control={form.control}
                name="port"
                render={({ field }) => (
                  <NumericInput
                    id="port"
                    maxDecimals={0}
                    min={1}
                    max={65535}
                    {...field}
                    // Not undefined: the form library reads that as "back to the default".
                    onChange={(value) => field.onChange(value ?? null)}
                  />
                )}
              />
            </div>
            <div className="flex items-center justify-between pt-6">
              <Label htmlFor="secure">{t('imapForm.fields.useTls')}</Label>
              <Switch id="secure" checked={form.watch('secure')} onCheckedChange={(v) => form.setValue('secure', v)} />
            </div>
          </div>
          <div className="flex items-center justify-between">
            <Label htmlFor="allowStarttls">{t('imapForm.fields.allowStarttls')}</Label>
            <Switch id="allowStarttls" checked={form.watch('allowStarttls')} onCheckedChange={(v) => form.setValue('allowStarttls', v)} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('imapForm.sections.auth.title')}</CardTitle>
          <CardDescription>{t('imapForm.sections.auth.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <Label>{t('imapForm.fields.authenticationType')}</Label>
            <CustomSelect
              id="imap-auth-type"
              value={authType}
              onValueChange={(v) => form.setValue('authType', v as 'password' | 'oauth2')}
              options={[
                { value: 'password', label: t('imapForm.authOptions.password') },
                { value: 'oauth2', label: t('imapForm.authOptions.oauth2') }
              ]}
            />
          </div>
          <div>
            <Label htmlFor="username">{t('imapForm.fields.username')}</Label>
            <Input id="username" {...form.register('username')} error={form.formState.errors.username?.message} />
          </div>

          {authType === 'password' && (
            <div>
              <Label htmlFor="password">{t('imapForm.fields.passwordLabel')}</Label>
              {isEditing && (
                <p className="text-xs text-muted-foreground mt-1">
                  {t('imapForm.password.editHelp')}
                </p>
              )}
              <div className="relative">
                <Input id="password" type={showPassword ? 'text' : 'password'} {...form.register('password')} error={form.formState.errors.password?.message} />
                <button
                  type="button"
                  className="absolute inset-y-0 right-2 flex items-center text-gray-500"
                  onClick={() => setShowPassword(!showPassword)}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>
          )}

          {authType === 'oauth2' && (
            <div className="space-y-4">
              {provider && (
                <div className="flex items-center justify-between rounded border border-gray-200 p-3 text-sm">
                  <div>
                    <p className="font-medium">{t('imapForm.oauth.statusLabel')}</p>
                    <p className="text-muted-foreground">{
                      oauthAuthorizationStatus === 'connected'
                        ? t('imapForm.oauth.connected')
                        : oauthAuthorizationStatus === 'reauthorization_required'
                          ? t('imapForm.oauth.reauthorizationRequired', { defaultValue: 'Reauthorization required' })
                          : t('imapForm.oauth.notConnected')
                    }</p>
                  </div>
                  <Button
                    id="imap-reconnect-oauth-btn"
                    type="button"
                    variant="outline"
                    onClick={handleOauthConnect}
                    disabled={oauthStatus === 'authorizing'}
                  >
                    {oauthStatus === 'authorizing' ? t('imapForm.oauth.authorizing') : t('imapForm.oauth.reconnect')}
                  </Button>
                </div>
              )}
              <div>
                <Label htmlFor="oauthAuthorizeUrl">{t('imapForm.fields.authorizeUrl')}</Label>
                <Input id="oauthAuthorizeUrl" {...form.register('oauthAuthorizeUrl')} error={form.formState.errors.oauthAuthorizeUrl?.message} />
              </div>
              <div>
                <Label htmlFor="oauthTokenUrl">{t('imapForm.fields.tokenUrl')}</Label>
                <Input id="oauthTokenUrl" {...form.register('oauthTokenUrl')} error={form.formState.errors.oauthTokenUrl?.message} />
              </div>
              <div>
                <Label htmlFor="oauthClientId">{t('imapForm.fields.oauthClientId')}</Label>
                <Input id="oauthClientId" {...form.register('oauthClientId')} error={form.formState.errors.oauthClientId?.message} />
              </div>
              <div>
                <Label htmlFor="oauthClientSecret">{t('imapForm.fields.oauthClientSecret')}</Label>
                <p className="text-sm text-muted-foreground mb-1">
                  {t('imapForm.fields.oauthClientSecretHelp', { defaultValue: 'The client secret is stored securely and will not be displayed. Leave blank to keep the existing secret.' })}
                </p>
                <div className="relative">
                  <Input id="oauthClientSecret" type={showClientSecret ? 'text' : 'password'} {...form.register('oauthClientSecret')} error={form.formState.errors.oauthClientSecret?.message} />
                  <button
                    type="button"
                    className="absolute inset-y-0 right-2 flex items-center text-gray-500"
                    onClick={() => setShowClientSecret(!showClientSecret)}
                  >
                    {showClientSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              <div>
                <Label htmlFor="oauthScopes">{t('imapForm.fields.oauthScopes')}</Label>
                <Input id="oauthScopes" {...form.register('oauthScopes')} error={form.formState.errors.oauthScopes?.message} placeholder={t('imapForm.fields.oauthScopesPlaceholder')} />
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('imapForm.sections.processing.title')}</CardTitle>
          <CardDescription>{t('imapForm.sections.processing.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <Label htmlFor="folderFilters">{t('imapForm.fields.folderFilters')}</Label>
            <Input id="folderFilters" {...form.register('folderFilters')} error={form.formState.errors.folderFilters?.message} placeholder={t('imapForm.fields.folderFiltersPlaceholder')} />
          </div>
          <div>
            <Label htmlFor="trustedAuthservIds">{t('imapForm.fields.trustedAuthservIds', { defaultValue: 'Trusted Authentication-Results servers' })}</Label>
            <Input
              id="trustedAuthservIds"
              {...form.register('trustedAuthservIds')}
              error={form.formState.errors.trustedAuthservIds?.message}
              placeholder={t('imapForm.fields.trustedAuthservIdsPlaceholder', { defaultValue: 'mx.example.net' })}
            />
            <p className="text-xs text-muted-foreground mt-1">
              {t('imapForm.fields.trustedAuthservIdsHelp', { defaultValue: TRUSTED_AUTHSERV_IDS_HELP_DEFAULT })}
            </p>
          </div>
          <div className="flex items-center justify-between">
            <Label htmlFor="isActive">{t('imapForm.fields.active')}</Label>
            <Switch id="isActive" checked={form.watch('isActive')} onCheckedChange={(v) => form.setValue('isActive', v)} />
          </div>
          <CustomSelect
            id="imap-defaults-select"
            label={t('imapForm.fields.ticketDefaultsLabel')}
            value={form.watch('inboundTicketDefaultsId') || ''}
            onValueChange={(v) => form.setValue('inboundTicketDefaultsId', v || undefined)}
            options={defaultsOptions}
            placeholder={defaultsOptions.length ? t('imapForm.fields.ticketDefaultsPlaceholder') : t('imapForm.fields.ticketDefaultsEmpty')}
            allowClear
          />
        </CardContent>
      </Card>

      {hasAttemptedSubmit && Object.keys(form.formState.errors).length > 0 && (
        <Alert variant="destructive">
          <AlertDescription>{t('imapForm.validation.fixHighlightedFields')}</AlertDescription>
        </Alert>
      )}

      <div className="flex justify-end space-x-3">
        <Button id="imap-cancel-btn" type="button" variant="outline" onClick={onCancel} disabled={loading}>
          {t('imapForm.actions.cancel')}
        </Button>
        <Button id="imap-submit-btn" type="submit" disabled={loading}>
          {loading ? t('common:actions.saving') : isEditing ? t('imapForm.actions.updateProvider') : t('imapForm.actions.createProvider')}
        </Button>
      </div>
    </form>
  );
}
