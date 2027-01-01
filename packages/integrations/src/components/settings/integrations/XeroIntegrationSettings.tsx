'use client';

import React from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Input } from '@alga-psa/ui/components/Input';
import { SettingsField, SettingsPart, SettingsRow, SettingsSection, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import { ExternalLink, KeyRound } from 'lucide-react';
import { disconnectXero, forceFinalizeXeroDisconnect, getXeroConnectionStatus, getXeroInvoiceNumberingMode, saveXeroCredentials, setXeroInvoiceNumberingMode } from '../../../actions/integrations/xeroActions';
import { XeroLiveMappingManager } from '../../xero/XeroLiveMappingManager';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { copyTextToClipboard } from '@alga-psa/ui/lib/clipboard';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useAccountingCapabilities } from './useAccountingCapabilities';

const XERO_DEVELOPER_PORTAL_URL = 'https://developer.xero.com/app/manage';

type XeroStatus = Awaited<ReturnType<typeof getXeroConnectionStatus>>;
type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

function describeCallbackError(code: string | null, t: TranslateFn): string | null {
  switch (code) {
    case 'config_missing':
      return t('integrations.xero.settings.callback.configMissing', {
        defaultValue: 'Xero OAuth could not start because the tenant client ID and client secret were not fully configured.'
      });
    case 'no_connections':
      return t('integrations.xero.settings.callback.noConnections', {
        defaultValue: 'Xero did not return any organisations for this login. Check your Xero app and organisation access, then try again.'
      });
    case 'connections_unmapped':
      return t('integrations.xero.settings.callback.connectionsUnmapped', {
        defaultValue: 'Xero returned organisations, but none included the identifiers required to save a connection.'
      });
    case 'oauth_failed':
      return t('integrations.xero.settings.callback.oauthFailed', {
        defaultValue: 'The Xero OAuth callback failed. Try connecting again. If the problem persists, review your redirect URI and scopes.'
      });
    case 'invalid_state':
      return t('integrations.xero.settings.callback.invalidState', {
        defaultValue: 'The Xero OAuth state was invalid or expired. Start the connect flow again.'
      });
    case 'state_replayed':
      return t('integrations.xero.settings.callback.stateReplayed', {
        defaultValue: 'This Xero connection request was already used. Start the connect flow again.'
      });
    case 'session_expired':
      return t('integrations.xero.settings.callback.sessionExpired', {
        defaultValue: 'Your session is no longer valid. Sign in and start the Xero connection again.'
      });
    case 'user_mismatch':
      return t('integrations.xero.settings.callback.userMismatch', {
        defaultValue: 'This Xero connection request belongs to another user. Sign in as the user who started it and try again.'
      });
    case 'tenant_mismatch':
      return t('integrations.xero.settings.callback.tenantMismatch', {
        defaultValue: 'This Xero connection request belongs to another workspace. Sign in to the correct workspace and start again.'
      });
    case 'forbidden':
      return t('integrations.xero.settings.callback.forbidden', {
        defaultValue: 'You no longer have permission to manage accounting connections. Ask an administrator for access.'
      });
    case 'missing_params':
      return t('integrations.xero.settings.callback.missingParams', {
        defaultValue: 'The Xero callback was missing required parameters. Start the connect flow again.'
      });
    case 'access_denied':
      return t('integrations.xero.settings.callback.accessDenied', {
        defaultValue: 'Xero access was denied before the connection completed.'
      });
    case 'config_missing':
      return t('integrations.xero.settings.callback.configMissing', {
        defaultValue: 'Xero OAuth could not start because the tenant client ID and client secret were not fully configured.'
      });
    case 'disconnect_in_progress':
      return t('integrations.xero.settings.callback.disconnectInProgress', {
        defaultValue: 'Xero is being disconnected. Finish or finalize the disconnect before connecting again.'
      });
    default:
      return code
        ? t('integrations.xero.settings.callback.generic', {
            defaultValue: 'Xero returned an OAuth error: {{code}}',
            code
          })
        : null;
  }
}

interface XeroIntegrationSettingsProps {
  syncHealthSlot?: React.ReactNode;
  /** Reports the status after each load, for the state shown with the provider's name. Null when it failed. */
  onStatusChange?: (status: XeroStatus | null) => void;
}

export default function XeroIntegrationSettings({ syncHealthSlot, onStatusChange }: XeroIntegrationSettingsProps = {}) {
  const { t } = useTranslation('msp/integrations');
  const { toast } = useToast();
  const caps = useAccountingCapabilities();
  const searchParams = useSearchParams();
  const [status, setStatus] = React.useState<XeroStatus | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [successMessage, setSuccessMessage] = React.useState<string | null>(null);
  // The failure reported by the connect/callback redirect. Kept apart from
  // `error` because load() clears `error`, and the status reload that follows
  // the URL cleanup would otherwise erase this message as soon as it appeared.
  const [connectFailure, setConnectFailure] = React.useState<string | null>(null);
  const connectFailureRef = React.useRef<HTMLDivElement | null>(null);
  const [clientId, setClientId] = React.useState('');
  const [clientSecret, setClientSecret] = React.useState('');
  const [editingCredentials, setEditingCredentials] = React.useState(false);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = React.useState(false);
  const [syncIssue, setSyncIssue] = React.useState<{ reconnectRequired: boolean; error: string | null } | null>(null);
  const [xeroAssignedNumbering, setXeroAssignedNumbering] = React.useState(false);
  const [savingXeroAssignedNumbering, setSavingXeroAssignedNumbering] = React.useState(false);

  const oauthStatus = searchParams?.get('xero_status');
  const oauthError = React.useMemo(() => describeCallbackError(searchParams?.get('xero_error') ?? null, t), [searchParams, t]);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await getXeroConnectionStatus();
      setStatus(result);
      const realmId = result?.defaultConnection?.xeroTenantId;
      if (realmId) {
        // A failed numbering read must not hide the connection panel; show the
        // safe default (off) instead.
        try {
          const numbering = await getXeroInvoiceNumberingMode({ realmId });
          setXeroAssignedNumbering('enabled' in numbering ? numbering.enabled : false);
        } catch {
          setXeroAssignedNumbering(false);
        }
      } else {
        setXeroAssignedNumbering(false);
      }
      return result;
    } catch (err) {
      setError(
        t('integrations.xero.settings.errors.load', {
          defaultValue: 'Failed to load Xero settings.'
        })
      );
      return null;
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    if (!loading) onStatusChange?.(status);
  }, [loading, onStatusChange, status]);

  React.useEffect(() => {
    if (oauthStatus) return;
    void load();
  }, [load, oauthStatus]);

  React.useEffect(() => {
    const handleHealthChange = (event: Event) => {
      const detail = (event as CustomEvent<{ adapterType?: string | null; reconnectRequired?: boolean; error?: string | null }>).detail;
      if (detail?.adapterType !== 'xero') return;
      setSyncIssue({
        reconnectRequired: Boolean(detail.reconnectRequired),
        error: detail.error ?? null
      });
    };
    window.addEventListener('accounting-sync-health-changed', handleHealthChange);
    return () => window.removeEventListener('accounting-sync-health-changed', handleHealthChange);
  }, []);

  // The sync-health panel writes the same persisted default the settings panel
  // reads, so a default change must refresh this panel's status, catalog and
  // mapping context without a full page reload.
  React.useEffect(() => {
    const reload = () => {
      void load();
    };
    window.addEventListener('accounting-default-realm-changed', reload);
    return () => window.removeEventListener('accounting-default-realm-changed', reload);
  }, [load]);

  React.useEffect(() => {
    if (!oauthStatus) return;

    let cancelled = false;
    const consumeOauthResult = async () => {
      if (oauthStatus === 'success') {
        const result = await load();
        if (!cancelled && result) {
          if (result.connected && result.defaultConnection) {
            setSuccessMessage(
              t('integrations.xero.settings.connectSuccess', {
                count: result.connections.length,
                organisation: result.defaultConnection.tenantName ?? result.defaultConnection.xeroTenantId,
                defaultValue: 'Xero connected. {{count}} organisations linked; {{organisation}} is the default for sync.'
              })
            );
          } else {
            setError(
              t('integrations.xero.settings.connectNeedsAttention', {
                defaultValue: 'Xero authorization completed, but the connection still needs attention. Sync remains paused.'
              })
            );
          }
        }
      } else if (oauthStatus === 'failure') {
        // Load the panel too: the initial-load effect skips while an OAuth
        // status is in the URL, which left the card empty after a failure.
        void load();
        setConnectFailure(
          oauthError ??
            t('integrations.xero.settings.callback.oauthFailed', {
              defaultValue: 'The Xero OAuth callback failed. Try connecting again. If the problem persists, review your redirect URI and scopes.'
            })
        );
      }

      if (!cancelled) {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete('xero_status');
        nextUrl.searchParams.delete('xero_error');
        window.history.replaceState({}, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
      }
    };

    void consumeOauthResult();
    return () => {
      cancelled = true;
    };
  }, [load, oauthError, oauthStatus, t]);

  React.useEffect(() => {
    if (connectFailure) {
      connectFailureRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
  }, [connectFailure]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSuccessMessage(null);

    try {
      const result = await saveXeroCredentials({
        clientId,
        clientSecret
      });

      if (!result.success) {
        setError(
          result.error ??
            t('integrations.xero.settings.errors.saveCredentials', {
              defaultValue: 'Failed to save Xero credentials.'
            })
        );
        return;
      }

      setClientId('');
      setClientSecret('');
      setEditingCredentials(false);
      // Reload connection status before announcing readiness so the Connect Xero
      // action is already enabled when the saved confirmation becomes visible.
      const reloaded = await load();
      if (reloaded) {
        setSuccessMessage(
          t('integrations.xero.settings.credentialsSaved', {
            defaultValue: 'Xero credentials saved. You can now start the live Xero OAuth flow.'
          })
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    setError(null);
    setSuccessMessage(null);

    try {
      const result = await disconnectXero();
      if (result.status === 'disconnected') {
        setSuccessMessage(
          t('integrations.xero.settings.disconnectSuccess', {
            defaultValue: 'The stored Xero connection was removed. Tenant-owned Xero app credentials were preserved.'
          })
        );
        await load();
        return;
      }

      if (result.status === 'pending' || result.status === 'partial') {
        setSuccessMessage(
          t('integrations.xero.settings.disconnectPending', {
            defaultValue: 'Xero is being disconnected. Sync and exports are paused until provider cleanup completes; the disconnect keeps retrying automatically.'
          })
        );
        await load();
        return;
      }

      if (result.status === 'failed_permanent') {
        setError(
          result.error ??
            t('integrations.xero.settings.errors.disconnect', {
              defaultValue: 'Failed to disconnect Xero.'
            })
        );
        await load();
        return;
      }

      setError(
        result.error ??
          t('integrations.xero.settings.errors.disconnect', {
            defaultValue: 'Failed to disconnect Xero.'
          })
      );
    } finally {
      setDisconnecting(false);
    }
  };

  const handleRetryDisconnect = async () => {
    await handleDisconnect();
  };

  const handleForceFinalize = async () => {
    const reason = window.prompt(
      t('integrations.xero.settings.disconnect.forceFinalizePrompt', {
        defaultValue: 'Reason for force-finalizing the Xero disconnect (recorded in the audit log):'
      })
    );
    if (!reason?.trim()) return;

    setDisconnecting(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const result = await forceFinalizeXeroDisconnect({
        reason: reason.trim()
      });
      if (!result.success) {
        setError(
          result.error ??
            t('integrations.xero.settings.errors.disconnect', {
              defaultValue: 'Failed to disconnect Xero.'
            })
        );
        return;
      }
      setSuccessMessage(
        t('integrations.xero.settings.disconnectForceFinalized', {
          defaultValue: 'The Xero disconnect was force-finalized. Provider cleanup could not be confirmed, so the credentials were removed locally with an audit record.'
        })
      );
      await load();
    } finally {
      setDisconnecting(false);
    }
  };

  const handleXeroAssignedNumberingChange = async (enabled: boolean) => {
    const realmId = status?.defaultConnection?.xeroTenantId;
    if (!realmId) return;

    setSavingXeroAssignedNumbering(true);
    setError(null);
    setSuccessMessage(null);
    // Optimistic, then reconciled by load().
    setXeroAssignedNumbering(enabled);

    try {
      const result = await setXeroInvoiceNumberingMode({ realmId, enabled });
      if (!result.success) {
        setXeroAssignedNumbering(!enabled);
        setError(result.error ?? t('integrations.xero.settings.invoiceNumbering.error', { defaultValue: 'Failed to update invoice numbering mode.' }));
        return;
      }
      setSuccessMessage(
        enabled
          ? t('integrations.xero.settings.invoiceNumbering.enabledMessage', { defaultValue: 'Invoices finalized from now on will take their number from Xero.' })
          : t('integrations.xero.settings.invoiceNumbering.disabledMessage', { defaultValue: 'Invoices finalized from now on will keep the number Alga assigns.' })
      );
      await load();
    } catch {
      // Which system numbers invoices is too consequential to show an
      // unconfirmed state.
      setXeroAssignedNumbering(!enabled);
      setError(t('integrations.xero.settings.invoiceNumbering.error', { defaultValue: 'Failed to update invoice numbering mode.' }));
    } finally {
      setSavingXeroAssignedNumbering(false);
    }
  };

  const readyToSave = clientId.trim().length > 0 && clientSecret.trim().length > 0;
  const defaultConnection = status?.defaultConnection;
  const canManageConnections = caps.connectionsManage;
  const canManageMappings = caps.mappingsManage;
  const disconnectPending = Boolean(status?.disconnect && status.disconnect.status !== 'finalized');
  const disconnectFailedPermanent = status?.disconnect?.status === 'failed_permanent';
  const reconnectRequired = defaultConnection?.status === 'expired' || Boolean(syncIssue?.reconnectRequired);
  // `credentials.ready` is also true when only the deployment's shared Xero app
  // is available. Xero caps connections per app, so the workspace's own app is
  // the default path and the shared one is an explicit secondary choice.
  const ownAppReady = Boolean(status?.credentials.clientIdConfigured && status.credentials.clientSecretConfigured);
  const sharedAppAvailable = Boolean(status?.credentials.ready) && !ownAppReady;
  // Refreshing and revoking a grant need the app that issued it, so an existing
  // shared-app connection must be disconnected before own credentials are saved.
  const usingSharedApp =
    sharedAppAvailable && (Boolean(defaultConnection) || Boolean(status?.connections.length) || disconnectPending);
  const needsOwnApp = status !== null && !ownAppReady && !usingSharedApp;

  React.useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('xero-connection-status-changed', {
        detail: { reconnectRequired }
      })
    );
  }, [reconnectRequired]);

  const startConnect = () => window.location.assign('/api/integrations/xero/connect');

  const handleCopyRedirectUri = async () => {
    const copied = await copyTextToClipboard(status?.redirectUri ?? '');
    toast(copied
      ? { title: t('integrations.xero.settings.ownApp.redirectUriCopied', { defaultValue: 'Redirect URI copied' }) }
      : {
          title: t('integrations.xero.settings.ownApp.redirectUriCopyFailed', { defaultValue: 'The redirect URI could not be copied.' }),
          variant: 'destructive'
        });
  };

  // Wait for the capability check to resolve before hiding the panel, so a
  // capable user never sees a brief "no permission" card while it loads.
  if (caps.loaded && !caps.hasAny) {
    return (
      <div id="xero-integration-settings">
        <SettingsSection
          id="xero-integration-no-permission-card"
          title={t('integrations.xero.settings.connection.title', { defaultValue: 'Xero connection' })}
          description={t('integrations.xero.settings.connection.description', { defaultValue: 'One Xero authorization links these organisations to Alga PSA.' })}
        >
          <p className="text-sm text-muted-foreground">
            {t('integrations.xero.settings.noPermissionDescription', {
              defaultValue: 'You do not have permission to view or configure accounting integrations.'
            })}
          </p>
        </SettingsSection>
      </div>
    );
  }

  const credentialsSection = (
    <SettingsSection
      id="xero-integration-credentials-card"
      title={t('integrations.xero.settings.tenantOauthTitle', { defaultValue: 'Xero app credentials' })}
      description={needsOwnApp
        ? t('integrations.xero.settings.ownApp.description', {
            defaultValue: 'AlgaPSA connects through a Xero app that belongs to your business. Set it up once, then click “Connect Xero”.'
          })
        : t('integrations.xero.settings.tenantOauthDescription', {
            defaultValue: 'Enter the Client ID and Client Secret from your Xero app. Alga PSA stores them securely.'
          })}
    >
      {loading ? (
        <div className="text-sm text-muted-foreground">
          {t('integrations.xero.settings.loading', {
            defaultValue: 'Loading Xero settings…'
          })}
        </div>
      ) : (
        <>
          {usingSharedApp ? (
            <Alert variant="info" id="xero-shared-app-alert">
              <AlertTitle>
                {t('integrations.xero.settings.sharedApp.connectedTitle', { defaultValue: 'Using the shared AlgaPSA app' })}
              </AlertTitle>
              <AlertDescription>
                {t('integrations.xero.settings.sharedApp.connectedDescription', {
                  defaultValue: 'To switch to your own Xero app, disconnect Xero first, then enter your credentials here. The new connection does not keep your current mappings.'
                })}
              </AlertDescription>
            </Alert>
          ) : ownAppReady && !editingCredentials ? (
            <>
              <div className="text-sm">
                <p className="font-medium">{t('integrations.xero.settings.badges.credentialsReady', { defaultValue: 'Credentials saved' })}</p>
                <p className="text-muted-foreground">
                  {t('integrations.xero.settings.credentialsStoredDescription', {
                    defaultValue: 'The Client ID and Client secret are stored securely.'
                  })}
                </p>
              </div>
              {canManageConnections ? (
                <SettingsRow>
                  <Button id="xero-replace-credentials" type="button" variant="outline" onClick={() => setEditingCredentials(true)}>
                    <KeyRound className="mr-2 h-4 w-4" />
                    {t('integrations.xero.settings.actions.replaceCredentials', { defaultValue: 'Replace credentials' })}
                  </Button>
                </SettingsRow>
              ) : null}
            </>
          ) : (
            <>
              {needsOwnApp ? (
                <Alert variant="info" id="xero-own-app-alert">
                  <AlertTitle>
                    {t('integrations.xero.settings.ownApp.stepsTitle', { defaultValue: 'Set up your Xero app' })}
                  </AlertTitle>
                  <AlertDescription>
                    <ol className="mt-2 list-decimal space-y-1.5 pl-5" id="xero-own-app-steps">
                      <li>
                        {t('integrations.xero.settings.ownApp.stepCreate', {
                          defaultValue: 'Sign in to the Xero developer portal, click “New app”, and choose “Web app”.'
                        })}{' '}
                        <a
                          id="xero-developer-portal-link"
                          href={XERO_DEVELOPER_PORTAL_URL}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium underline underline-offset-4"
                        >
                          {t('integrations.xero.settings.ownApp.openPortal', { defaultValue: 'Open the Xero developer portal' })}
                        </a>
                      </li>
                      <li>
                        {t('integrations.xero.settings.ownApp.stepRedirect', {
                          defaultValue: 'Enter your company website and the redirect URI shown below, then create the app.'
                        })}
                      </li>
                      <li>
                        {t('integrations.xero.settings.ownApp.stepCredentials', {
                          defaultValue: 'Open the app’s “Configuration” page, copy the client ID, and generate a client secret. Xero shows the secret only once.'
                        })}
                      </li>
                      <li>
                        {t('integrations.xero.settings.ownApp.stepSave', {
                          defaultValue: 'Paste both values into the fields below and save them.'
                        })}
                      </li>
                    </ol>
                  </AlertDescription>
                </Alert>
              ) : null}

              {needsOwnApp && status?.redirectUri ? (
                <SettingsField
                  label={t('integrations.xero.settings.redirectUri', { defaultValue: 'Redirect URI' })}
                  htmlFor="xero-redirect-uri"
                >
                  <SettingsRow>
                    <Input id="xero-redirect-uri" containerClassName="min-w-0 flex-1" value={status.redirectUri} readOnly />
                    <Button id="xero-copy-redirect-uri" type="button" variant="outline" onClick={() => void handleCopyRedirectUri()}>
                      {t('common:actions.copy', { defaultValue: 'Copy' })}
                    </Button>
                  </SettingsRow>
                </SettingsField>
              ) : null}

              <SettingsField
                label={t('integrations.xero.settings.clientIdLabel', { defaultValue: 'Client ID' })}
                htmlFor="xero-client-id"
              >
                <Input
                  id="xero-client-id"
                  value={clientId}
                  disabled={!canManageConnections}
                  onChange={(event) => setClientId(event.target.value)}
                  placeholder={t('integrations.xero.settings.clientIdPlaceholder', { defaultValue: 'Paste the Client ID from Xero' })}
                />
              </SettingsField>
              <SettingsField
                label={t('integrations.xero.settings.clientSecretLabel', { defaultValue: 'Client secret' })}
                htmlFor="xero-client-secret"
              >
                <Input
                  id="xero-client-secret"
                  type="password"
                  value={clientSecret}
                  disabled={!canManageConnections}
                  onChange={(event) => setClientSecret(event.target.value)}
                  placeholder={t('integrations.xero.settings.clientSecretPlaceholder', { defaultValue: 'Paste the Client Secret from Xero' })}
                />
              </SettingsField>

              <SettingsRow>
                {ownAppReady ? (
                  <Button
                    id="xero-cancel-credentials"
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setClientId('');
                      setClientSecret('');
                      setEditingCredentials(false);
                    }}
                  >
                    {t('integrations.accounting.dialog.cancel', { defaultValue: 'Cancel' })}
                  </Button>
                ) : null}
                <Button id="xero-settings-save" type="button" onClick={() => void handleSave()} disabled={!readyToSave || saving || !canManageConnections}>
                  {saving
                    ? t('common:actions.saving')
                    : t('integrations.xero.settings.actions.saveCredentials', { defaultValue: 'Save Xero credentials' })}
                </Button>
              </SettingsRow>
            </>
          )}

          <details className="rounded-lg border px-4 py-3" id="xero-app-setup-details">
            <summary className="cursor-pointer text-sm font-medium text-foreground">
              {t('integrations.xero.settings.howItWorksTitle', {
                defaultValue: 'Xero app setup details'
              })}
            </summary>
            <div className="mt-4 space-y-4 border-t pt-4">
              {needsOwnApp ? null : (
                <div>
                  <p className="text-sm font-medium text-foreground">
                    {t('integrations.xero.settings.redirectUri', {
                      defaultValue: 'Redirect URI'
                    })}
                  </p>
                  <p className="mt-1 break-all rounded-md bg-muted/40 px-3 py-2 font-identifier text-xs">{status?.redirectUri}</p>
                </div>
              )}
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t('integrations.xero.settings.requiredScopes', {
                    defaultValue: 'Permissions requested from Xero'
                  })}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {status?.scopes?.map((scope) => (
                    <Badge key={scope} variant="secondary">
                      {scope}
                    </Badge>
                  ))}
                  {status?.scopeSource === 'override' ? (
                    <Badge id="xero-scope-override-badge" variant="outline">
                      {t('integrations.xero.settings.scopeOverride', {
                        defaultValue: 'Deployment override (XERO_OAUTH_SCOPES)'
                      })}
                    </Badge>
                  ) : null}
                </div>
                {status?.scopeOverrideInvalid?.length ? (
                  <p id="xero-scope-override-invalid" className="mt-2 text-xs text-destructive">
                    {t('integrations.xero.settings.scopeOverrideInvalid', {
                      defaultValue: 'The XERO_OAUTH_SCOPES override was ignored because it contains invalid entries ({{scopes}}). The default scopes are used instead.',
                      scopes: status.scopeOverrideInvalid.join(', ')
                    })}
                  </p>
                ) : null}
                <p className="mt-2 text-xs text-muted-foreground">
                  {t('integrations.xero.settings.scopeReconnectNote', {
                    defaultValue: 'Reconnect Xero after changing permissions. Token refreshes keep the permissions granted during the last authorization.'
                  })}
                </p>
              </div>
            </div>
          </details>

          <p className="text-sm text-muted-foreground">
            {t('integrations.xero.settings.csvAvailablePrefix', {
              defaultValue: 'If you prefer a manual workflow, keep using'
            })}{' '}
            <Link href="/msp/settings/integrations?category=accounting&accounting_integration=xero_csv" className="font-medium text-foreground underline underline-offset-4">
              {t('integrations.xero.settings.xeroCsv', {
                defaultValue: 'Use Xero CSV'
              })}
            </Link>
            .
          </p>

          {needsOwnApp && sharedAppAvailable ? (
            <SettingsPart
              title={t('integrations.xero.settings.sharedApp.title', { defaultValue: 'Shared AlgaPSA app' })}
              help={t('integrations.xero.settings.sharedApp.optionDescription', {
                defaultValue: 'You can also connect without your own app. Xero limits how many organisations the shared app can link, so Xero may refuse the connection.'
              })}
            >
              <SettingsRow>
                <Button id="xero-connect-shared-app" type="button" variant="outline" disabled={!canManageConnections} onClick={startConnect}>
                  {t('integrations.xero.settings.sharedApp.connect', { defaultValue: 'Connect with the shared app' })}
                </Button>
              </SettingsRow>
            </SettingsPart>
          ) : null}
        </>
      )}
    </SettingsSection>
  );

  return (
    <div className="space-y-block" id="xero-integration-settings">
      {successMessage ? (
        <Alert variant="success">
          <AlertDescription>{successMessage}</AlertDescription>
        </Alert>
      ) : null}

      {connectFailure ? (
        <div ref={connectFailureRef}>
          <Alert variant="destructive" id="xero-connect-failure-alert" role="alert">
            <AlertDescription>{connectFailure}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {caps.loaded && !canManageConnections ? (
        <Alert variant="info" id="xero-connection-manage-permission-notice">
          <AlertDescription>
            {t('integrations.xero.settings.connectionsPermissionNotice', {
              defaultValue: 'You can view Xero settings, but saving credentials, connecting, and disconnecting require the manage-connections capability. Ask an administrator to grant it.'
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {needsOwnApp ? credentialsSection : null}

      <SettingsSection
        id="xero-integration-connection-card"
        title={t('integrations.xero.settings.connection.title', { defaultValue: 'Xero connection' })}
        description={t('integrations.xero.settings.connection.description', { defaultValue: 'One Xero authorization links these organisations to Alga PSA.' })}
      >
        {loading ? (
          <div className="text-sm text-muted-foreground">
            {t('integrations.xero.settings.loading', {
              defaultValue: 'Loading Xero settings…'
            })}
          </div>
        ) : null}

        {status?.disconnect && status.disconnect.status !== 'finalized' ? (
          <Alert variant="warning" id="xero-disconnect-progress">
            <AlertTitle>
              {t('integrations.xero.settings.disconnect.inProgressTitle', {
                defaultValue: 'Xero disconnect in progress'
              })}
            </AlertTitle>
            <AlertDescription className="space-y-3">
              <p>
                {t('integrations.xero.settings.disconnect.inProgressDescription', {
                  defaultValue: 'Provider connections are being revoked. Sync and exports stay paused until every connection is confirmed removed.'
                })}
              </p>
              <ul className="space-y-1.5 text-xs">
                {status.disconnect.targets.map((target) => (
                  <li key={target.targetId} className="flex items-center justify-between gap-2">
                    <span className={`truncate ${target.targetId === '__xero_oauth_grant__' ? '' : 'font-identifier'}`}>
                      {target.targetId === '__xero_oauth_grant__' ? t('integrations.xero.settings.disconnect.grantTarget', { defaultValue: 'OAuth grant revocation' }) : target.targetId}
                    </span>
                    <Badge variant={target.status === 'revoked' ? 'success' : target.status === 'failed_permanent' ? 'error' : 'secondary'}>
                      {target.status === 'revoked'
                        ? t('integrations.xero.settings.disconnect.targetRevoked', { defaultValue: 'revoked' })
                        : target.status === 'failed_permanent'
                          ? t('integrations.xero.settings.disconnect.targetFailed', { defaultValue: 'needs attention' })
                          : t('integrations.xero.settings.disconnect.targetPending', { defaultValue: 'pending' })}
                    </Badge>
                  </li>
                ))}
              </ul>
              {status.disconnect.status === 'failed_permanent' ? (
                <p className="text-destructive">
                  {t('integrations.xero.settings.disconnect.failedPermanentDescription', {
                    defaultValue: 'Provider cleanup hit a permanent error. You can retry, or force-finalize to remove the stored credentials with an audit record.'
                  })}
                </p>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {defaultConnection ? (
          <SettingsField
            label={t('integrations.xero.settings.connection.linkedOrganisations', {
              count: status?.connections.length ?? 0,
              defaultValue: 'Linked organisations ({{count}})'
            })}
            help={t('integrations.xero.settings.connection.organisationScope', {
              defaultValue: 'Reconnect and disconnect apply to every organisation in this list.'
            })}
          >
            <ul className="divide-y rounded-md border text-sm">
              {status?.connections.map((connection) => (
                <li key={connection.connectionId} className="flex items-center justify-between gap-3 px-3 py-2.5">
                  <span className="font-medium text-foreground">{connection.tenantName || connection.xeroTenantId}</span>
                  {connection.connectionId === status.defaultConnectionId ? (
                    <Badge variant="secondary">
                      {t('integrations.xero.settings.connection.defaultBadge', { defaultValue: 'Default for sync' })}
                    </Badge>
                  ) : null}
                </li>
              ))}
            </ul>
          </SettingsField>
        ) : status?.errorCode === 'SELECTION_AMBIGUOUS' ? null : (
          <Alert variant="info">
            <AlertDescription>
              {t('integrations.xero.settings.connection.notConnected', {
                defaultValue: 'No live Xero organisation is connected yet. Save credentials, then click Connect Xero.'
              })}
            </AlertDescription>
          </Alert>
        )}

        {defaultConnection ? (
          <div id="xero-invoice-numbering-section">
            <SettingsSwitchField
              id="xero-assigned-invoice-numbers-toggle"
              checked={xeroAssignedNumbering}
              disabled={savingXeroAssignedNumbering || loading || !canManageConnections || disconnectPending}
              onCheckedChange={(checked) => void handleXeroAssignedNumberingChange(checked)}
              label={t('integrations.xero.settings.invoiceNumbering.label', { defaultValue: 'Let Xero assign invoice numbers' })}
              help={(
                <>
                  {t('integrations.xero.settings.invoiceNumbering.hint', { defaultValue: "New invoices take the next number from this Xero organisation. Until an invoice has been exported it shows a provisional number and can't be sent to the client. Invoices already in Xero keep their numbers." })}
                  {xeroAssignedNumbering ? (
                    <span className="mt-help block" id="xero-invoice-numbering-prefix-hint">
                      {t('integrations.xero.settings.invoiceNumbering.prefixHint', { defaultValue: "Provisional numbers come from billing settings → Numbering. Use a prefix that Xero never uses, so a provisional number can't clash with a number Xero assigns." })}
                    </span>
                  ) : null}
                </>
              )}
            />
          </div>
        ) : null}

        {reconnectRequired ? (
          <Alert variant="destructive" id="xero-reconnect-required-alert">
            <AlertTitle>{t('integrations.xero.settings.connection.reconnectRequiredTitle', { defaultValue: 'Connection expired' })}</AlertTitle>
            <AlertDescription className="space-y-3">
              <p>
                {t('integrations.xero.settings.connection.reconnectRequiredDescription', {
                  count: status?.connections.length ?? 0,
                  defaultValue: 'Sync and exports are paused. Reconnect once to resume them for all {{count}} linked organisations.'
                })}
              </p>
              <Button
                id="xero-reconnect-required-button"
                type="button"
                disabled={!status?.credentials.ready || !canManageConnections || disconnectPending}
                onClick={startConnect}
              >
                {t('integrations.xero.settings.actions.reconnect', { defaultValue: 'Reconnect Xero' })}
              </Button>
            </AlertDescription>
          </Alert>
        ) : status?.error && (defaultConnection || status?.errorCode === 'SELECTION_AMBIGUOUS') ? (
          <Alert variant={status.connected ? 'info' : 'destructive'}>
            <AlertDescription>{status.error}</AlertDescription>
          </Alert>
        ) : null}

        {!defaultConnection || (caps.exportsExecute && !reconnectRequired) ? (
          <SettingsRow>
            {!defaultConnection ? (
              <Button
                id="xero-connect-button"
                type="button"
                disabled={!ownAppReady || !canManageConnections || disconnectPending}
                onClick={startConnect}
              >
                {t('integrations.xero.settings.actions.connect', { defaultValue: 'Connect Xero' })}
              </Button>
            ) : null}
            {caps.exportsExecute && !reconnectRequired ? (
              <Button id="xero-open-accounting-exports" asChild>
                <Link href="/msp/billing?tab=accounting-exports" className="inline-flex items-center gap-2">
                  {t('integrations.csv.settings.exports.openButton', {
                    defaultValue: 'Open Accounting exports'
                  })}
                  <ExternalLink className="h-4 w-4 opacity-80" />
                </Link>
              </Button>
            ) : null}
          </SettingsRow>
        ) : null}

        {defaultConnection || disconnectPending ? (
          <SettingsPart
            title={t('integrations.xero.settings.disconnect.dangerTitle', { defaultValue: 'Disconnect Xero' })}
            help={defaultConnection
              ? t('integrations.xero.settings.disconnect.dangerDescription', {
                  count: status?.connections.length ?? 0,
                  defaultValue: 'Stops sync and exports and removes all {{count}} linked organisations. App credentials remain saved.'
                })
              : undefined}
          >
            <SettingsRow>
              {disconnectPending ? (
                <Button id="xero-retry-disconnect-button" type="button" variant="outline" disabled={disconnecting || !canManageConnections} onClick={() => void handleRetryDisconnect()}>
                  {t('integrations.xero.settings.actions.retryDisconnect', {
                    defaultValue: 'Retry disconnect'
                  })}
                </Button>
              ) : null}
              {disconnectFailedPermanent ? (
                <Button id="xero-force-finalize-disconnect-button" type="button" variant="destructive" disabled={disconnecting || !canManageConnections} onClick={() => void handleForceFinalize()}>
                  {t('integrations.xero.settings.actions.forceFinalizeDisconnect', { defaultValue: 'Force finalize' })}
                </Button>
              ) : null}
              <Button
                id="xero-disconnect-button"
                type="button"
                variant="outline"
                className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={disconnecting || !canManageConnections}
                onClick={() => setDisconnectConfirmOpen(true)}
              >
                {disconnecting
                  ? t('integrations.xero.settings.actions.disconnecting', {
                      defaultValue: 'Disconnecting…'
                    })
                  : status?.connections.length && status.connections.length > 1
                    ? t('integrations.xero.settings.actions.disconnectAll', {
                        defaultValue: 'Disconnect all Xero organisations'
                      })
                    : t('integrations.xero.settings.actions.disconnect', {
                        defaultValue: 'Disconnect Xero'
                      })}
              </Button>
            </SettingsRow>
          </SettingsPart>
        ) : null}
      </SettingsSection>

      <ConfirmationDialog
        id="xero-disconnect-confirmation"
        isOpen={disconnectConfirmOpen}
        onClose={() => setDisconnectConfirmOpen(false)}
        onConfirm={async () => {
          await handleDisconnect();
          setDisconnectConfirmOpen(false);
        }}
        isConfirming={disconnecting}
        title={t('integrations.xero.settings.disconnect.confirmTitle', {
          defaultValue: 'Disconnect Xero from Alga PSA?'
        })}
        message={
          <div className="space-y-head">
            <p>{t('integrations.xero.settings.disconnect.confirmDescription', {
              defaultValue: 'This disconnects the following organisations and pauses sync and exports. Your Xero app credentials will remain saved.'
            })}</p>
            {Boolean(status?.connections.length) && (
              <ul className="max-h-48 overflow-y-auto list-disc list-inside">
                {status?.connections.map(connection => (
                  <li key={connection.connectionId}>{connection.tenantName || connection.xeroTenantId}</li>
                ))}
              </ul>
            )}
          </div>
        }
        confirmLabel={
          status?.connections.length && status.connections.length > 1
            ? t('integrations.xero.settings.actions.disconnectAll', { defaultValue: 'Disconnect all Xero organisations' })
            : t('integrations.xero.settings.actions.disconnect', { defaultValue: 'Disconnect Xero' })
        }
        cancelLabel={t('integrations.accounting.dialog.cancel', { defaultValue: 'Cancel' })}
      />

      {defaultConnection ? syncHealthSlot : null}

      {needsOwnApp ? null : credentialsSection}

      {defaultConnection ? (
        <SettingsSection
          id="xero-integration-mapping-card"
          wide
          title={t('integrations.xero.settings.mapping.title', { defaultValue: 'Live Xero mapping & configuration' })}
          description={
            <>
              {t('integrations.xero.settings.mapping.descriptionPrefix', {
                defaultValue: 'Configure live Xero mappings for the default connected organisation. These mappings are scoped to'
              })}{' '}
              <strong>{defaultConnection.tenantName || defaultConnection.xeroTenantId}</strong>.
            </>
          }
        >
          <Alert variant="info">
            <AlertDescription>
              {t('integrations.xero.settings.mapping.alert', {
                defaultValue:
                  'Xero items, revenue accounts, tax rates, and tracking categories are loaded from the selected default organisation, and mappings are saved against that connection so live exports and reconciliation use the same organisation.'
              })}
            </AlertDescription>
          </Alert>
          {canManageMappings ? (
            <XeroLiveMappingManager defaultConnection={defaultConnection} />
          ) : (
            <Alert variant="info" id="xero-mapping-permission-notice">
              <AlertDescription>
                {t('integrations.xero.settings.mapping.permissionNotice', {
                  defaultValue: 'You can view the default connected organisation, but editing mappings requires the manage-mappings capability. Ask an administrator to grant it.'
                })}
              </AlertDescription>
            </Alert>
          )}
        </SettingsSection>
      ) : (
        <SettingsSection
          id="xero-integration-mapping-placeholder-card"
          title={t('integrations.xero.settings.mapping.title', { defaultValue: 'Live Xero mapping & configuration' })}
          description={t('integrations.xero.settings.mapping.placeholderDescription', {
            defaultValue: 'Connect a live Xero organisation before configuring live Xero item and tax mappings.'
          })}
        >
          <Alert variant="info">
            <AlertDescription>
              {t('integrations.xero.settings.mapping.placeholderAlert', {
                defaultValue: 'The mapping manager becomes available after the first Xero organisation is connected and set as the default live Xero context.'
              })}
            </AlertDescription>
          </Alert>
        </SettingsSection>
      )}
    </div>
  );
}
