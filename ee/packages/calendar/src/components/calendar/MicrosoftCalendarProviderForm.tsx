/**
 * Microsoft Calendar Provider Configuration Form
 * Form for setting up Microsoft Outlook Calendar integration
 */

'use client';

import React, { useState, useEffect, useRef } from 'react';
import { isTrustedOpenerMessage } from '@alga-psa/shared/lib/oauth/openerMessaging';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { Button } from '@alga-psa/ui/components/Button';
import { DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { CheckCircle, Clock, ExternalLink, XCircle } from 'lucide-react';
import {
  initiateCalendarOAuth,
  createCalendarProvider,
  updateCalendarProvider,
} from '../../actions';
import { getMicrosoftCalendarSetupStatus } from '../../lib/actions/integrations/calendarSetupActions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { CalendarProviderConfig } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { MICROSOFT_CALENDAR_OAUTH_SCOPES } from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { copyTextToClipboard } from '@alga-psa/ui/lib/clipboard';
import { PROVIDER_SETUP_ENTRY_PATH } from '@alga-psa/types';
// Deep link to the Microsoft app registration section of the Providers page.
const MICROSOFT_PROVIDERS_SETTINGS_URL = '/msp/settings?tab=integrations&category=providers&provider=microsoft';

const microsoftCalendarProviderSchema = z.object({
  providerName: z.string().min(1, 'Provider name is required'),
  calendarId: z.string().min(1, 'Calendar ID is required'),
  syncDirection: z.enum(['bidirectional', 'to_external', 'from_external']),
  isActive: z.boolean(),
});

type MicrosoftCalendarProviderFormData = z.infer<typeof microsoftCalendarProviderSchema>;

/**
 * Supplied by the host (integrations owns consent-URL state signing and the
 * consent-profile lookup). When absent the "Approve calendar access" link is hidden.
 */
export type GetMicrosoftAdminConsentUrl = (input: {
  profileId: string;
  tenantHint?: string;
}) => Promise<{ success: boolean; error?: string; url?: string }>;

interface MicrosoftCalendarProviderFormProps {
  tenant: string | null | undefined;
  provider?: CalendarProviderConfig;
  onSuccess?: () => void;
  onCancel?: () => void;
  getAdminConsentUrl?: GetMicrosoftAdminConsentUrl;
}

export function MicrosoftCalendarProviderForm({ 
  tenant, 
  provider,
  onSuccess,
  onCancel,
  getAdminConsentUrl,
}: MicrosoftCalendarProviderFormProps) {
  const [oauthStatus, setOAuthStatus] = useState<'idle' | 'authorizing' | 'success' | 'error'>('idle');
  const [oauthError, setOAuthError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [calendarProviderId, setCalendarProviderId] = useState<string | undefined>(provider?.id);
  const [providerSetupReady, setProviderSetupReady] = useState(false);
  const [providerSetupLoading, setProviderSetupLoading] = useState(true);
  // Set when the OAuth callback reports that Microsoft needs administrator
  // consent (error=consent_required, AADSTS65001, AADSTS90094).
  const [pendingAdminConsent, setPendingAdminConsent] = useState(false);
  const [redirectUri, setRedirectUri] = useState<string | null>(null);
  // Whose Microsoft app Calendar is bound to once ready: the AlgaPSA-supplied
  // app ('platform') or a tenant-owned one ('tenant_app').
  const [providerSetupSource, setProviderSetupSource] = useState<'platform' | 'tenant_app' | null>(null);
  const [platformOffered, setPlatformOffered] = useState(false);
  const [setupProfileId, setSetupProfileId] = useState<string | null>(null);
  const [canManageProviderSettings, setCanManageProviderSettings] = useState(false);
  const [consentLinkError, setConsentLinkError] = useState<string | null>(null);
  const { toast } = useToast();
  const [providerSetupReasonCode, setProviderSetupReasonCode] = useState<
    | 'unsupported_consumer'
    | 'binding_not_configured'
    | 'profile_missing'
    | 'profile_capability_missing'
    | 'profile_credentials_missing'
    | null
  >(null);
  const { t } = useTranslation('msp/calendar');

  const form = useForm<MicrosoftCalendarProviderFormData>({
    resolver: zodResolver(microsoftCalendarProviderSchema),
    defaultValues: {
      providerName: provider?.name || t('calendar.providers.microsoft.defaults.providerName', { defaultValue: 'Outlook Calendar' }),
      calendarId: provider?.calendar_id || t('calendar.providers.microsoft.defaults.calendarId', { defaultValue: 'calendar' }),
      syncDirection: provider?.sync_direction || 'bidirectional',
      isActive: provider?.active ?? true,
    },
  });

  const isEditing = !!provider;
  const hasAttemptedSubmit = form.formState.isSubmitted;

  // Set OAuth status based on provider status
  useEffect(() => {
    if (provider) {
      if (provider.connection_status === 'connected') {
        setOAuthStatus('success');
      } else if (provider.connection_status === 'error') {
        setOAuthStatus('error');
      }
    }
  }, [provider]);

  useEffect(() => {
    const loadProviderSetupStatus = async () => {
      try {
        const res = await getMicrosoftCalendarSetupStatus();
        setProviderSetupReady(Boolean(res.success && res.ready));
        setProviderSetupReasonCode(res.success ? res.reasonCode || null : null);
        setRedirectUri(res.success ? res.redirectUri || null : null);
        setProviderSetupSource(res.success && res.ready ? res.source || null : null);
        setPlatformOffered(Boolean(res.success && res.platformOffered));
        setSetupProfileId(res.success ? res.profileId || null : null);
        setCanManageProviderSettings(Boolean(res.success && res.canManageProviderSettings));
      } catch {
        setProviderSetupReady(false);
        setProviderSetupReasonCode(null);
        setProviderSetupSource(null);
      } finally {
        setProviderSetupLoading(false);
      }
    };

    loadProviderSetupStatus();
  }, []);

  // The popup this form opened; only messages from it are trusted.
  const popupRef = useRef<Window | null>(null);

  // Listen for OAuth callback messages
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (
        isTrustedOpenerMessage(event, {
          origin: window.location.origin,
          popup: popupRef.current,
          provider: 'microsoft',
          resource: 'calendar',
        })
      ) {
        if (event.data.success) {
          setOAuthStatus('success');
          setOAuthError(null);
          setPendingAdminConsent(false);
          if (event.data.providerId) {
            setCalendarProviderId(event.data.providerId);
          }
          if (onSuccess) {
            onSuccess();
          }
        } else if (event.data.error === 'pending_admin_consent') {
          setOAuthStatus('error');
          setOAuthError(null);
          setPendingAdminConsent(true);
        } else {
          setOAuthStatus('error');
          setPendingAdminConsent(false);
          setOAuthError(event.data.errorDescription || t('calendar.providers.common.oauth.callbackFailed', { defaultValue: 'OAuth authorization failed' }));
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onSuccess]);

  const copyRedirectUri = async () => {
    if (!redirectUri) return;
    const copied = await copyTextToClipboard(redirectUri);
    if (copied) {
      toast({
        title: t('calendar.providers.microsoft.setup.copied', { defaultValue: 'Copied' }),
        description: t('calendar.providers.microsoft.setup.redirectUri', { defaultValue: 'Redirect URI' }),
      });
    } else {
      toast({
        title: t('calendar.providers.microsoft.setup.copyFailed', { defaultValue: 'Could not copy' }),
        variant: 'destructive',
      });
    }
  };

  const openPlatformAdminConsent = async () => {
    setConsentLinkError(null);
    if (!setupProfileId || !getAdminConsentUrl) return;
    const result = await getAdminConsentUrl({ profileId: setupProfileId });
    if (!result.success || !result.url) {
      setConsentLinkError(result.error || t('calendar.providers.microsoft.adminConsentPending.linkFailed', { defaultValue: 'Could not create the Microsoft approval link.' }));
      return;
    }
    const popup = window.open(result.url, 'microsoft-calendar-admin-consent', 'popup,width=520,height=680');
    if (!popup) {
      window.location.assign(result.url);
      return;
    }
    popup.focus?.();
  };

  const handleAuthorize = async () => {
    try {
      setOAuthStatus('authorizing');
      setOAuthError(null);
      setPendingAdminConsent(false);

      // Create or get provider ID
      let providerId = calendarProviderId;
      
      if (!providerId) {
        // Create provider first
        const formData = form.getValues();
        const result = await createCalendarProvider({
          providerType: 'microsoft',
          providerName: formData.providerName,
          calendarId: formData.calendarId,
          syncDirection: formData.syncDirection,
          vendorConfig: {
            client_id: '',
            client_secret: '',
            tenant_id: '',
            redirect_uri: ''
          }
        });

        if (!result.success || !result.provider) {
          throw new Error(result.error || t('calendar.providers.common.errors.createFailed', { defaultValue: 'Failed to create calendar provider' }));
        }

        providerId = result.provider.id;
        setCalendarProviderId(providerId);
      }

      // Initiate OAuth flow
      const oauthResult = await initiateCalendarOAuth({
        provider: 'microsoft',
        calendarProviderId: providerId,
        isPopup: true,
      });

      if (!oauthResult.success) {
        throw new Error((oauthResult as { success: false; error: string }).error || t('calendar.providers.common.oauth.initiateFailed', { defaultValue: 'Failed to initiate OAuth' }));
      }

      // Open OAuth popup
      const popup = window.open(
        oauthResult.authUrl,
        'microsoft-calendar-oauth',
        'width=600,height=700,scrollbars=yes,resizable=yes'
      );

      popupRef.current = popup;
      if (!popup) {
        throw new Error(t('calendar.providers.common.oauth.popupBlocked', { defaultValue: 'Popup blocked. Please allow popups for this site.' }));
      }

      // Check if popup was closed (user cancelled)
      const checkPopup = setInterval(() => {
        if (popup.closed) {
          clearInterval(checkPopup);
          if (oauthStatus === 'authorizing') {
            setOAuthStatus('idle');
          }
        }
      }, 1000);

    } catch (error: any) {
      setOAuthStatus('error');
      // Surface the server's reason (e.g. "Microsoft profile binding is not
      // configured") instead of a generic message the user can't act on.
      setOAuthError(error?.message || t('calendar.providers.common.oauth.initiateFailed', { defaultValue: 'Failed to initiate OAuth' }));
    }
  };

  const onSubmit = async (data: MicrosoftCalendarProviderFormData) => {
    setIsSubmitting(true);
    try {
      if (isEditing && calendarProviderId) {
        await updateCalendarProvider(calendarProviderId, {
          providerName: data.providerName,
          calendarId: data.calendarId,
          syncDirection: data.syncDirection,
          isActive: data.isActive,
        });
      } else {
        const result = await createCalendarProvider({
          providerType: 'microsoft',
          providerName: data.providerName,
          calendarId: data.calendarId,
          syncDirection: data.syncDirection,
          vendorConfig: {
            client_id: '',
            client_secret: '',
            tenant_id: '',
            redirect_uri: ''
          }
        });

        if (!result.success) {
          throw new Error(result.error || t('calendar.providers.common.errors.createFailed', { defaultValue: 'Failed to create calendar provider' }));
        }

        setCalendarProviderId(result.provider?.id);
      }

      if (onSuccess) {
        onSuccess();
      }
    } catch (error: any) {
      form.setError('root', { message: t('calendar.providers.common.errors.saveFailed', { defaultValue: 'Failed to save provider' }) });
    } finally {
      setIsSubmitting(false);
    }
  };

  const getOAuthBadgeVariant = () => {
    if (oauthStatus === 'success') return 'success';
    if (oauthStatus === 'error') return 'error';
    if (oauthStatus === 'authorizing') return 'secondary';
    return 'secondary';
  };

  const getOAuthBadgeLabel = () => {
    if (oauthStatus === 'success') return t('calendar.providers.common.oauth.badge.authorized', { defaultValue: 'Authorized' });
    if (oauthStatus === 'authorizing') return t('calendar.providers.common.oauth.badge.authorizing', { defaultValue: 'Authorizing' });
    if (oauthStatus === 'error') return t('calendar.providers.common.oauth.badge.error', { defaultValue: 'Authorization error' });
    return t('calendar.providers.common.oauth.badge.notAuthorized', { defaultValue: 'Not authorized' });
  };

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-block">
      {/* Basic Configuration */}
      <Card>
        <CardHeader>
          <CardTitle>{t('calendar.providers.microsoft.config.title', { defaultValue: 'Microsoft Outlook Calendar configuration' })}</CardTitle>
          <CardDescription>
            {t('calendar.providers.microsoft.config.description', { defaultValue: 'Connect your Microsoft Outlook Calendar to sync schedule entries' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-field">
          <div className="grid grid-cols-2 gap-field">
            <div className="space-y-label">
              <Label htmlFor="microsoft-provider-name-input">{t('calendar.providers.microsoft.fields.providerName', { defaultValue: 'Provider name *' })}</Label>
              <Input
                id="microsoft-provider-name-input"
                {...form.register('providerName')}
                placeholder={t('calendar.providers.microsoft.fields.providerNamePlaceholder', { defaultValue: 'e.g., My Outlook Calendar' })}
                className={hasAttemptedSubmit && form.formState.errors.providerName ? 'border-red-500' : ''}
              />
              {form.formState.errors.providerName && (
                <p className="text-sm text-red-500">{form.formState.errors.providerName.message}</p>
              )}
            </div>

            <div className="space-y-label">
              <Label htmlFor="microsoft-calendar-id-input">{t('calendar.providers.microsoft.fields.calendarId', { defaultValue: 'Calendar ID *' })}</Label>
              <Input
                id="microsoft-calendar-id-input"
                {...form.register('calendarId')}
                placeholder={t('calendar.providers.microsoft.fields.calendarIdPlaceholder', { defaultValue: 'calendar' })}
                className={hasAttemptedSubmit && form.formState.errors.calendarId ? 'border-red-500' : ''}
              />
              {form.formState.errors.calendarId && (
                <p className="text-sm text-red-500">{form.formState.errors.calendarId.message}</p>
              )}
              <p className="text-xs text-muted-foreground">{t('calendar.providers.microsoft.fields.calendarIdHint', { defaultValue: 'Usually "calendar" for your main calendar' })}</p>
            </div>
          </div>

          <div className="space-y-label">
            <Label htmlFor="microsoft-sync-direction-select">{t('calendar.providers.microsoft.fields.syncDirection', { defaultValue: 'Sync direction *' })}</Label>
            <CustomSelect
              id="microsoft-sync-direction-select"
              value={form.watch('syncDirection')}
              onValueChange={(value) => form.setValue('syncDirection', value as any)}
              options={[
                { value: 'bidirectional', label: t('calendar.providers.common.syncDirections.bidirectional', { defaultValue: 'Bidirectional (recommended)' }) },
                { value: 'to_external', label: t('calendar.providers.microsoft.syncDirections.toExternal', { defaultValue: 'Alga → Outlook Calendar only' }) },
                { value: 'from_external', label: t('calendar.providers.microsoft.syncDirections.fromExternal', { defaultValue: 'Outlook Calendar → Alga only' }) },
              ]}
            />
            {form.formState.errors.syncDirection && (
              <p className="text-sm text-red-500">{form.formState.errors.syncDirection.message}</p>
            )}
          </div>

          <div className="flex items-center space-x-toolbar">
            <Switch
              id="microsoft-provider-active-switch"
              checked={form.watch('isActive')}
              onCheckedChange={(checked: boolean) => form.setValue('isActive', checked)}
            />
            <Label htmlFor="microsoft-provider-active-switch">{t('calendar.providers.microsoft.fields.enableProvider', { defaultValue: 'Enable this provider' })}</Label>
          </div>
        </CardContent>
      </Card>

      {/* OAuth Section */}
      <Card>
        <CardHeader>
          <CardTitle>{t('calendar.providers.microsoft.oauth.title', { defaultValue: 'Microsoft OAuth authorization' })}</CardTitle>
          <CardDescription>
            {t('calendar.providers.microsoft.oauth.description', { defaultValue: 'Authorize access to your Microsoft Outlook Calendar' })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-field">
            {pendingAdminConsent && (
              <Alert id="microsoft-calendar-admin-consent-pending">
                <AlertDescription>
                  <div className="space-y-head">
                    <div className="font-medium">{t('calendar.providers.microsoft.adminConsentPending.title', { defaultValue: 'Administrator approval is pending.' })}</div>
                    <div className="text-sm text-muted-foreground">
                      {providerSetupSource === 'platform'
                        ? t('calendar.providers.microsoft.adminConsentPending.bodySupplied', {
                            defaultValue: 'A Microsoft administrator for your organization must approve calendar access for the Microsoft application AlgaPSA supplies. Once they have approved it, return here to connect Outlook Calendar.',
                          })
                        : t('calendar.providers.microsoft.adminConsentPending.body', {
                            defaultValue: 'A Microsoft 365 administrator still has to approve the app registration bound to Calendar. Ask them to grant admin consent for the permissions listed below, then return here to connect Outlook Calendar.',
                          })}
                    </div>
                    <div className="flex flex-wrap items-center gap-toolbar">
                      {canManageProviderSettings && providerSetupSource === 'platform' && setupProfileId && getAdminConsentUrl && (
                        <Button
                          id="microsoft-calendar-admin-consent-approve"
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void openPlatformAdminConsent()}
                        >
                          <ExternalLink className="h-4 w-4" />
                          {t('calendar.providers.microsoft.adminConsentPending.approve', { defaultValue: 'Approve calendar access' })}
                        </Button>
                      )}
                      {canManageProviderSettings && providerSetupSource !== 'platform' && (
                        <Button
                          id="microsoft-calendar-admin-consent-providers-link"
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => window.location.assign(MICROSOFT_PROVIDERS_SETTINGS_URL)}
                        >
                          {t('calendar.providers.microsoft.adminConsentPending.openSettings', { defaultValue: 'Open Microsoft provider settings' })}
                        </Button>
                      )}
                    </div>
                    {consentLinkError && (
                      <Alert variant="destructive" id="microsoft-calendar-admin-consent-link-error">
                        <AlertDescription>{consentLinkError}</AlertDescription>
                      </Alert>
                    )}
                  </div>
                </AlertDescription>
              </Alert>
            )}
            {!providerSetupLoading && !providerSetupReady && (
              <Alert>
                <AlertDescription>
                  <div className="space-y-head">
                    <div className="font-medium">{t('calendar.providers.microsoft.configAlert.title', { defaultValue: 'Microsoft provider settings are not configured.' })}</div>
                    <div className="text-sm text-muted-foreground">
                      {providerSetupReasonCode
                        ? t(`calendar.providers.microsoft.setupReason.${providerSetupReasonCode}`, {
                            defaultValue: t('calendar.providers.microsoft.configAlert.body', {
                              defaultValue: 'Configure Providers first in Settings → Integrations → Providers, then return here to connect Outlook Calendar.',
                            }),
                          })
                        : t('calendar.providers.microsoft.configAlert.body', { defaultValue: 'Configure Providers first in Settings → Integrations → Providers, then return here to connect Outlook Calendar.' })}
                    </div>
                    {platformOffered && (
                      <div id="microsoft-calendar-supplied-app-offer" className="text-sm text-muted-foreground">
                        {t('calendar.providers.microsoft.configAlert.suppliedApp', { defaultValue: 'In providers you can set up Microsoft with the application AlgaPSA supplies. No Entra app registration is required.' })}
                      </div>
                    )}
                    <Button
                      id="configure-microsoft-calendar-providers-link"
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => window.location.assign(PROVIDER_SETUP_ENTRY_PATH)}
                    >
                      {t('calendar.providers.microsoft.configAlert.openSettings', { defaultValue: 'Open Providers settings' })}
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}
            {!providerSetupLoading && providerSetupSource === 'platform' ? (
              <div id="microsoft-calendar-setup-guidance" className="space-y-field rounded-lg border p-tile">
                <div className="font-medium">{t('calendar.providers.microsoft.setup.title', { defaultValue: 'Before you connect' })}</div>
                <p className="text-sm text-muted-foreground">
                  {t('calendar.providers.microsoft.setup.suppliedIntro', { defaultValue: 'Outlook Calendar connects with the Microsoft application supplied by AlgaPSA. You will be asked to sign in with your Microsoft account.' })}
                </p>
              </div>
            ) : !providerSetupLoading && (providerSetupReady || !platformOffered) && (
            // Not ready while the supplied app is offered: the not-configured alert's
            // provider-setup link is the next step, so no Entra instructions here.
            <div id="microsoft-calendar-setup-guidance" className="space-y-field rounded-lg border p-tile">
              <div className="font-medium">{t('calendar.providers.microsoft.setup.title', { defaultValue: 'Before you connect' })}</div>
              <p className="text-sm text-muted-foreground">
                {t('calendar.providers.microsoft.setup.intro', { defaultValue: 'In your Microsoft Entra app registration, add this redirect URI and grant these delegated permissions.' })}
              </p>
              <div className="space-y-fact">
                <div className="flex items-center justify-between gap-toolbar">
                  <Label>{t('calendar.providers.microsoft.setup.redirectUri', { defaultValue: 'Redirect URI' })}</Label>
                  <Button
                    id="microsoft-calendar-redirect-uri-copy"
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={copyRedirectUri}
                    disabled={!redirectUri}
                  >
                    {t('calendar.providers.microsoft.setup.copy', { defaultValue: 'Copy' })}
                  </Button>
                </div>
                <div id="microsoft-calendar-redirect-uri" className={`break-all rounded-md bg-muted/40 p-inset text-xs ${redirectUri ? 'font-identifier' : ''}`}>
                  {redirectUri || t('calendar.providers.microsoft.setup.unavailable', { defaultValue: 'Unavailable' })}
                </div>
              </div>
              <div className="space-y-label">
                <Label>{t('calendar.providers.microsoft.setup.permissions', { defaultValue: 'Delegated permissions (Microsoft Graph)' })}</Label>
                <ul id="microsoft-calendar-scopes" className="space-y-fact rounded-md bg-muted/40 p-inset font-identifier text-xs">
                  {MICROSOFT_CALENDAR_OAUTH_SCOPES.map((scope) => (
                    <li key={scope}>{scope.replace('https://graph.microsoft.com/', '')}</li>
                  ))}
                </ul>
              </div>
              <p className="text-sm text-muted-foreground">
                {t('calendar.providers.microsoft.setup.tenancy', { defaultValue: 'The app can be single-tenant or multitenant. Sign-in follows the directory (tenant) ID on the Microsoft profile bound to Calendar.' })}
              </p>
              <Button
                id="microsoft-calendar-setup-providers-link"
                type="button"
                variant="link"
                size="inline"
                onClick={() => window.location.assign(MICROSOFT_PROVIDERS_SETTINGS_URL)}
              >
                {t('calendar.providers.microsoft.setup.openProviders', { defaultValue: 'Open Microsoft provider settings' })}
              </Button>
            </div>
            )}
            <div className={`p-tile rounded-lg transition-colors ${
              oauthStatus === 'success' ? 'bg-success/10 border-2 border-success/30' : 'bg-muted/50'
            }`}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-toolbar">
                  <div className="flex items-center gap-toolbar">
                    <h4 className="font-medium">{t('calendar.providers.common.oauth.status', { defaultValue: 'Connection status' })}</h4>
                    <Badge
                      id="microsoft-oauth-status-badge"
                      variant={getOAuthBadgeVariant()}
                      className="flex items-center"
                    >
                      {oauthStatus === 'success' && <CheckCircle className="h-3 w-3" />}
                      {oauthStatus === 'authorizing' && <Clock className="h-3 w-3" />}
                      {oauthStatus === 'error' && <XCircle className="h-3 w-3" />}
                      {getOAuthBadgeLabel()}
                    </Badge>
                  </div>
                </div>
                <Button
                  id="microsoft-authorize-button"
                  type="button"
                  variant="outline"
                  onClick={handleAuthorize}
                  disabled={!providerSetupReady || oauthStatus === 'authorizing'}
                >
                  {oauthStatus === 'authorizing' && (
                    <>
                      <Clock className="h-4 w-4 animate-spin" />
                      {t('calendar.providers.common.oauth.connecting', { defaultValue: 'Connecting...' })}
                    </>
                  )}
                  {oauthStatus === 'success' && (
                    <>
                      <CheckCircle className="h-4 w-4" />
                      {t('calendar.providers.common.oauth.connected', { defaultValue: 'Connected' })}
                    </>
                  )}
                  {(oauthStatus === 'idle' || oauthStatus === 'error') && (
                    <>
                      <ExternalLink className="h-4 w-4" />
                      {t('calendar.providers.common.oauth.connect', { defaultValue: 'Connect' })}
                    </>
                  )}
                </Button>
              </div>
            </div>

            {oauthError && (
              <Alert variant="destructive">
                <AlertDescription>{oauthError}</AlertDescription>
              </Alert>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Error Display */}
      {form.formState.errors.root && (
        <Alert variant="destructive">
          <AlertDescription>{form.formState.errors.root.message}</AlertDescription>
        </Alert>
      )}

      {/* Form Actions */}
      <DialogFooter>
        {onCancel && (
          <Button id="microsoft-provider-cancel-button" type="button" variant="outline" onClick={onCancel}>
            {t('calendar.providers.common.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
        )}
        <Button
          id="microsoft-provider-submit-button"
          type="submit"
          disabled={isSubmitting || oauthStatus === 'authorizing'}
        >
          {isSubmitting
            ? t('common:actions.saving')
            : isEditing
              ? t('calendar.providers.common.actions.updateProvider', { defaultValue: 'Update provider' })
              : t('calendar.providers.common.actions.createProvider', { defaultValue: 'Create provider' })}
        </Button>
      </DialogFooter>
    </form>
  );
}
