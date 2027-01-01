/**
 * Google Calendar Provider Configuration Form
 * Form for setting up Google Calendar integration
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
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormRow, FormSection } from '@alga-psa/ui/components/FormSection';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { CheckCircle, Clock, ExternalLink, XCircle } from 'lucide-react';
import { initiateCalendarOAuth, createCalendarProvider, updateCalendarProvider } from '../../actions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { CalendarProviderConfig } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { getGoogleCalendarSetupStatus } from '../../lib/actions/integrations/calendarSetupActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const googleCalendarProviderSchema = z.object({
  providerName: z.string().min(1, 'Provider name is required'),
  calendarId: z.string().min(1, 'Calendar ID is required'),
  syncDirection: z.enum(['bidirectional', 'to_external', 'from_external']),
  isActive: z.boolean(),
});

type GoogleCalendarProviderFormData = z.infer<typeof googleCalendarProviderSchema>;

interface GoogleCalendarProviderFormProps {
  tenant: string | null | undefined;
  provider?: CalendarProviderConfig;
  onSuccess?: () => void;
  onCancel?: () => void;
}

export function GoogleCalendarProviderForm({ 
  tenant, 
  provider,
  onSuccess,
  onCancel 
}: GoogleCalendarProviderFormProps) {
  const [oauthStatus, setOAuthStatus] = useState<'idle' | 'authorizing' | 'success' | 'error'>('idle');
  const [oauthError, setOAuthError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [calendarProviderId, setCalendarProviderId] = useState<string | undefined>(provider?.id);
  const [googleConfigReady, setGoogleConfigReady] = useState<boolean>(false);
  const { t } = useTranslation('msp/calendar');

  const form = useForm<GoogleCalendarProviderFormData>({
    resolver: zodResolver(googleCalendarProviderSchema),
    defaultValues: {
      providerName: provider?.name || t('calendar.providers.google.defaults.providerName', { defaultValue: 'Google Calendar' }),
      calendarId: provider?.calendar_id || t('calendar.providers.google.defaults.calendarId', { defaultValue: 'primary' }),
      syncDirection: provider?.sync_direction || 'bidirectional',
      isActive: provider?.active ?? true,
    },
  });

  const isEditing = !!provider;
  const validation = googleCalendarProviderSchema.safeParse(form.watch());
  const errors = validation.success ? {} : validation.error.flatten().fieldErrors;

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

  // The popup this form opened; only messages from it are trusted.
  const popupRef = useRef<Window | null>(null);

  // Listen for OAuth callback messages
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (
        isTrustedOpenerMessage(event, {
          origin: window.location.origin,
          popup: popupRef.current,
          provider: 'google',
          resource: 'calendar',
        })
      ) {
        if (event.data.success) {
          setOAuthStatus('success');
          setOAuthError(null);
          if (event.data.providerId) {
            setCalendarProviderId(event.data.providerId);
          }
          if (onSuccess) {
            onSuccess();
          }
        } else {
          setOAuthStatus('error');
          setOAuthError(event.data.errorDescription || t('calendar.providers.common.oauth.callbackFailed', { defaultValue: 'OAuth authorization failed' }));
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onSuccess]);

  useEffect(() => {
    const loadGoogleStatus = async () => {
      try {
        const res = await getGoogleCalendarSetupStatus();
        if (!res.success) {
          setGoogleConfigReady(false);
          return;
        }
        const hasClient = Boolean(res.config?.calendarClientId);
        const hasSecret = Boolean(res.config?.calendarClientSecretMasked);
        setGoogleConfigReady(hasClient && hasSecret);
      } catch {
        setGoogleConfigReady(false);
      }
    };
    loadGoogleStatus();
  }, []);

  const handleAuthorize = async () => {
    try {
      setOAuthStatus('authorizing');
      setOAuthError(null);

      if (!googleConfigReady) {
        throw new Error(t('calendar.providers.google.errors.notConfigured', { defaultValue: 'Google integration is not configured for this tenant. Configure Google first, then retry.' }));
      }

      // Create or get provider ID
      let providerId = calendarProviderId;
      
      if (!providerId) {
        // Create provider first
        const formData = form.getValues();
        const result = await createCalendarProvider({
          providerType: 'google',
          providerName: formData.providerName,
          calendarId: formData.calendarId,
          syncDirection: formData.syncDirection,
          vendorConfig: {}
        });

        if (!result.success || !result.provider) {
          throw new Error(result.error || t('calendar.providers.common.errors.createFailed', { defaultValue: 'Failed to create calendar provider' }));
        }

        providerId = result.provider.id;
        setCalendarProviderId(providerId);
      }

      // Initiate OAuth flow
      const oauthResult = await initiateCalendarOAuth({
        provider: 'google',
        calendarProviderId: providerId,
      });

      if (!oauthResult.success) {
        throw new Error((oauthResult as { success: false; error: string }).error || t('calendar.providers.common.oauth.initiateFailed', { defaultValue: 'Failed to initiate OAuth' }));
      }

      // Open OAuth popup
      const popup = window.open(
        oauthResult.authUrl,
        'google-calendar-oauth',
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
      // Surface the server's reason instead of a generic message the user can't act on.
      setOAuthError(error?.message || t('calendar.providers.common.oauth.initiateFailed', { defaultValue: 'Failed to initiate OAuth' }));
    }
  };

  const onSubmit = async (data: GoogleCalendarProviderFormData) => {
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
          providerType: 'google',
          providerName: data.providerName,
          calendarId: data.calendarId,
          syncDirection: data.syncDirection,
          vendorConfig: {}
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
    <Form
      id="google-calendar-provider-form"
      onSubmit={(event) => {
        if (isSubmitting || oauthStatus === 'authorizing') return;
        void form.handleSubmit(onSubmit)(event);
      }}
      error={form.formState.errors.root?.message}
    >
      <FormSection
        title={t('calendar.providers.google.config.title', { defaultValue: 'Google Calendar configuration' })}
        description={t('calendar.providers.google.config.description', { defaultValue: 'Connect your Google Calendar to sync schedule entries' })}
      >
        <FormRow>
          <FormField
            label={t('calendar.providers.google.fields.providerName', { defaultValue: 'Provider name' })}
            required
            error={errors.providerName ? t('calendar.providers.common.errors.providerNameRequired') : null}
          >
            <Input
              id="google-provider-name-input"
              {...form.register('providerName')}
              placeholder={t('calendar.providers.google.fields.providerNamePlaceholder', { defaultValue: 'e.g., My Google Calendar' })}
            />
          </FormField>
          <FormField
            label={t('calendar.providers.google.fields.calendarId', { defaultValue: 'Calendar ID' })}
            required
            help={t('calendar.providers.google.fields.calendarIdHint', { defaultValue: 'Usually "primary" for your main calendar' })}
            error={errors.calendarId ? t('calendar.providers.common.errors.calendarIdRequired') : null}
          >
            <Input
              id="google-calendar-id-input"
              {...form.register('calendarId')}
              placeholder={t('calendar.providers.google.fields.calendarIdPlaceholder', { defaultValue: 'primary' })}
            />
          </FormField>
        </FormRow>
        <FormField
          label={t('calendar.providers.google.fields.syncDirection', { defaultValue: 'Sync direction' })}
          required
          error={errors.syncDirection?.[0]}
        >
          <CustomSelect
            id="google-sync-direction-select"
            value={form.watch('syncDirection')}
            onValueChange={(value) => form.setValue('syncDirection', value as any)}
            options={[
              { value: 'bidirectional', label: t('calendar.providers.common.syncDirections.bidirectional', { defaultValue: 'Bidirectional (recommended)' }) },
              { value: 'to_external', label: t('calendar.providers.google.syncDirections.toExternal', { defaultValue: 'Alga → Google Calendar only' }) },
              { value: 'from_external', label: t('calendar.providers.google.syncDirections.fromExternal', { defaultValue: 'Google Calendar → Alga only' }) },
            ]}
          />
        </FormField>
        <FormField layout="inline" label={t('calendar.providers.google.fields.enableProvider', { defaultValue: 'Enable this provider' })}>
          <Switch
            id="google-provider-active-switch"
            checked={form.watch('isActive')}
            onCheckedChange={(checked: boolean) => form.setValue('isActive', checked)}
          />
        </FormField>
      </FormSection>
      <FormSection
        title={t('calendar.providers.google.oauth.title', { defaultValue: 'Google OAuth authorization' })}
        description={t('calendar.providers.google.oauth.description', { defaultValue: 'Authorize access to your Google Calendar' })}
      >
        <div className="space-y-block">
          {!googleConfigReady && (
            <Alert variant="destructive">
              <AlertDescription>
                <div className="space-y-2">
                  <div className="font-medium">{t('calendar.providers.google.configAlert.title', { defaultValue: 'Google is not configured for this tenant.' })}</div>
                  <div
                    className="text-sm"
                    dangerouslySetInnerHTML={{
                      __html: t('calendar.providers.google.configAlert.body', {
                        defaultValue: 'Configure tenant-owned Google OAuth first in <strong>Settings → Integrations → Providers</strong>.',
                      }),
                    }}
                  />
                  <div>
                    <Button
                      id="google-calendar-open-google-settings"
                      type="button"
                      variant="outline"
                      onClick={() => {
                        window.location.href = '/msp/settings?tab=integrations&category=providers';
                      }}
                    >
                      {t('calendar.providers.google.configAlert.openSettings', { defaultValue: 'Open Google settings' })}
                    </Button>
                  </div>
                </div>
              </AlertDescription>
            </Alert>
          )}
          <div className={`p-tile rounded-lg transition-colors ${
            oauthStatus === 'success' ? 'bg-success/10 border-2 border-success/30' : 'bg-muted/50'
          }`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-toolbar">
                <div className="flex items-center gap-toolbar">
                  <p className="font-medium">{t('calendar.providers.common.oauth.status', { defaultValue: 'Connection status' })}</p>
                  <Badge
                    id="google-oauth-status-badge"
                    variant={getOAuthBadgeVariant()}
                    className="flex items-center gap-1"
                  >
                    {oauthStatus === 'success' && <CheckCircle className="h-3 w-3" />}
                    {oauthStatus === 'authorizing' && <Clock className="h-3 w-3" />}
                    {oauthStatus === 'error' && <XCircle className="h-3 w-3" />}
                    {getOAuthBadgeLabel()}
                  </Badge>
                </div>
              </div>
              <Button
                id="google-authorize-button"
                type="button"
                variant="outline"
                onClick={handleAuthorize}
                disabled={oauthStatus === 'authorizing' || !googleConfigReady}
              >
                {oauthStatus === 'authorizing' && (
                  <>
                    <Clock className="h-4 w-4 mr-toolbar animate-spin" />
                    {t('calendar.providers.common.oauth.connecting', { defaultValue: 'Connecting...' })}
                  </>
                )}
                {oauthStatus === 'success' && (
                  <>
                    <CheckCircle className="h-4 w-4 mr-toolbar" />
                    {t('calendar.providers.common.oauth.connected', { defaultValue: 'Connected' })}
                  </>
                )}
                {(oauthStatus === 'idle' || oauthStatus === 'error') && (
                  <>
                    <ExternalLink className="h-4 w-4 mr-toolbar" />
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
      </FormSection>
      <DialogFooter>
        <FormActions
          id="google-provider-actions"
          form="google-calendar-provider-form"
          mode={isEditing ? 'edit' : 'create'}
          cancelId="google-provider-cancel-button"
          saveId="google-provider-submit-button"
          onCancel={onCancel}
          isSaving={isSubmitting}
          saveDisabled={oauthStatus === 'authorizing'}
        />
      </DialogFooter>
    </Form>
  );
}
