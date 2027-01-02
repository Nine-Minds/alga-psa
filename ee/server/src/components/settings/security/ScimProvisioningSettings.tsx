'use client';

import React from 'react';
import { Clipboard, KeyRound, RefreshCw } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import {
  SettingsFact,
  SettingsFacts,
  SettingsField,
  SettingsPart,
  SettingsRow,
  SettingsSection,
  SettingsSections,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';
import { useTierFeature } from 'server/src/context/TierContext';
import { TIER_FEATURES } from '@alga-psa/types';

import {
  createScimConnection,
  getScimProvisioningOverview,
  revokeScimToken,
  rotateScimToken,
  setScimConnectionEnabled,
  unlinkScimUser,
  type ScimProvisioningOverview,
} from '@ee/lib/scim/adminActions';

export default function ScimProvisioningSettings(): React.JSX.Element {
  const { t } = useTranslation('msp/profile');
  const { formatDate } = useFormatters();
  const hasTierAccess = useTierFeature(TIER_FEATURES.SCIM_PROVISIONING);
  const [overview, setOverview] = React.useState<ScimProvisioningOverview | null>(null);
  const [oneTimeToken, setOneTimeToken] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadOverview = React.useCallback(async () => {
    if (!hasTierAccess) {
      setLoading(false);
      return;
    }
    try {
      setError(null);
      setOverview(await getScimProvisioningOverview());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('security.scim.errors.load', {
        defaultValue: 'Unable to load SCIM provisioning.',
      }));
    } finally {
      setLoading(false);
    }
  }, [hasTierAccess, t]);

  React.useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const mutate = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await loadOverview();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('security.scim.errors.update', {
        defaultValue: 'Unable to update SCIM provisioning.',
      }));
    } finally {
      setBusy(false);
    }
  };

  if (!hasTierAccess) {
    return (
      <SettingsSection
        id="scim-upgrade-card"
        title={t('security.scim.upgrade.title', { defaultValue: 'Directory lifecycle provisioning' })}
        description={t('security.scim.description', {
          defaultValue: 'Let Microsoft Entra deactivate and reactivate existing internal users. Alga remains authoritative for profiles, roles, teams, and licenses.',
        })}
      >
        <p className="text-sm text-muted-foreground">
          {t('security.scim.upgrade.description', {
            defaultValue: 'SCIM user provisioning is available on Pro and higher plans.',
          })}
        </p>
      </SettingsSection>
    );
  }

  if (loading) {
    return (
      <div className="py-empty" role="status">
        <LoadingIndicator
          layout="stacked"
          text={t('security.scim.loading', { defaultValue: 'Loading user provisioning' })}
        />
      </div>
    );
  }

  const connection = overview?.connection ?? null;
  const endpoint = connection && typeof window !== 'undefined'
    ? `${window.location.origin}${connection.endpointPath}`
    : connection?.endpointPath ?? '';

  return (
    <SettingsSections>
      {error && (
        <div
          className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] p-tile text-sm text-[rgb(var(--badge-error-text))]"
          role="alert"
        >
          {error}
        </div>
      )}

      <SettingsSection
        id={connection ? undefined : 'scim-setup-card'}
        title={t('security.scim.title', { defaultValue: 'User provisioning' })}
        description={t('security.scim.description', {
          defaultValue: 'Let Microsoft Entra deactivate and reactivate existing internal users. Alga remains authoritative for profiles, roles, teams, and licenses.',
        })}
      >
        {!connection ? (
          <SettingsPart
            title={t('security.scim.setup.title', { defaultValue: 'Connect Microsoft Entra' })}
            help={t('security.scim.setup.description', {
              defaultValue: 'Generate a tenant-specific endpoint and one-time bearer token. No Alga users are created by SCIM.',
            })}
          >
            <SettingsRow>
              <Button
                id="create-scim-connection-button"
                disabled={busy}
                onClick={() => void mutate(async () => {
                  const result = await createScimConnection();
                  setOneTimeToken(result.token);
                })}
              >
                <KeyRound className="h-4 w-4" />
                {t('security.scim.setup.create', { defaultValue: 'Generate connection' })}
              </Button>
            </SettingsRow>
          </SettingsPart>
        ) : (
          <>
            <Badge variant={connection.enabled ? 'success' : 'warning'}>
              {connection.enabled
                ? t('security.scim.status.enabled', { defaultValue: 'Accepting requests' })
                : t('security.scim.status.disabled', { defaultValue: 'Provisioning paused' })}
            </Badge>
            <SettingsSwitchField
              id="scim-connection-enabled-switch"
              label={t('security.scim.connection.enabled', { defaultValue: 'Accept provisioning requests' })}
              help={t('security.scim.connection.disableWarning', {
                defaultValue: 'Pausing preserves every link and current user state.',
              })}
              checked={connection.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => void mutate(async () => {
                await setScimConnectionEnabled(enabled);
              })}
            />
          </>
        )}
      </SettingsSection>

      {connection && (
        <>
          <SettingsSection
            id="scim-connection-card"
            title={t('security.scim.connection.title', { defaultValue: 'Entra connection' })}
            description={t('security.scim.connection.description', {
              defaultValue: 'Use these values in the Provisioning section of your Entra enterprise application.',
            })}
          >
            <SettingsField label={t('security.scim.connection.url', { defaultValue: 'Tenant URL' })}>
              <SettingsRow>
                <Code boxed className="flex min-h-control min-w-0 flex-[1_1_12rem] items-center break-all border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-control-x text-sm">
                  {endpoint}
                </Code>
                <Button
                  id="copy-scim-endpoint-button"
                  variant="outline" size="icon"
                  aria-label={t('security.scim.connection.copyUrl', { defaultValue: 'Copy tenant URL' })}
                  onClick={() => void navigator.clipboard.writeText(endpoint)}
                >
                  <Clipboard className="h-4 w-4" />
                </Button>
              </SettingsRow>
            </SettingsField>

            {oneTimeToken && (
              <div className="rounded-md border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] p-tile">
                <div className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--badge-warning-text))]">
                  <KeyRound className="h-4 w-4" />
                  {t('security.scim.connection.oneTimeToken', { defaultValue: 'Copy this token now' })}
                </div>
                <p className="my-head text-xs text-[rgb(var(--badge-warning-text))]">
                  {t('security.scim.connection.oneTimeWarning', {
                    defaultValue: 'For security, Alga cannot show this value again.',
                  })}
                </p>
                <SettingsRow>
                  <Code boxed className="flex min-h-control min-w-0 flex-[1_1_12rem] items-center break-all bg-[rgb(var(--color-card))] px-control-x text-xs text-[rgb(var(--color-text-800))]">
                    {oneTimeToken}
                  </Code>
                  <Button
                    id="copy-scim-token-button"
                    variant="outline" size="icon"
                    onClick={() => void navigator.clipboard.writeText(oneTimeToken)}
                  >
                    <Clipboard className="h-4 w-4" />
                  </Button>
                </SettingsRow>
              </div>
            )}

            <SettingsRow>
              <Button
                id="rotate-scim-token-button"
                variant="outline"
                disabled={busy}
                onClick={() => void mutate(async () => {
                  const result = await rotateScimToken();
                  setOneTimeToken(result.token);
                })}
              >
                <RefreshCw className="h-4 w-4" />
                {t('security.scim.connection.rotate', { defaultValue: 'Rotate token' })}
              </Button>
              {connection.hasPreviousToken && (
                <Button
                  id="revoke-previous-scim-token-button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void mutate(async () => {
                    await revokeScimToken('previous');
                  })}
                >
                  {t('security.scim.connection.revokePrevious', { defaultValue: 'End token overlap' })}
                </Button>
              )}
            </SettingsRow>
          </SettingsSection>

          <SettingsSection
            id="scim-health-card"
            title={t('security.scim.health.title', { defaultValue: 'Connection health' })}
            description={t('security.scim.health.description')}
          >
            <SettingsFacts>
              <SettingsFact label={t('security.scim.health.lastRequest', { defaultValue: 'Last authenticated request' })}>
                {connection.lastAuthenticatedAt ? formatDate(connection.lastAuthenticatedAt, { dateStyle: 'medium', timeStyle: 'short' }) : '—'}
              </SettingsFact>
              <SettingsFact label={t('security.scim.health.lastSuccess', { defaultValue: 'Last success' })}>
                {connection.lastSuccessAt ? formatDate(connection.lastSuccessAt, { dateStyle: 'medium', timeStyle: 'short' }) : '—'}
              </SettingsFact>
              <SettingsFact label={t('security.scim.health.tokenAge', { defaultValue: 'Current token created' })}>
                {connection.tokenCreatedAt ? formatDate(connection.tokenCreatedAt, { dateStyle: 'medium', timeStyle: 'short' }) : '—'}
              </SettingsFact>
              {connection.lastErrorCode && (
                <SettingsFact label={t('security.scim.health.lastError', { defaultValue: 'Last error' })}>
                  <span className="font-identifier text-xs text-[rgb(var(--badge-error-text))]">{connection.lastErrorCode}</span>
                </SettingsFact>
              )}
            </SettingsFacts>
          </SettingsSection>

          <SettingsSection
            id="scim-entra-mapping-card"
            title={t('security.scim.mapping.title', { defaultValue: 'Entra attribute mapping' })}
            description={t('security.scim.mapping.description', {
              defaultValue: 'Keep Entra defaults for userName, externalId, active, names, title, and emails. Only active controls Alga access.',
            })}
          >
            <SettingsFacts>
              <SettingsFact label={t('security.scim.mapping.match', { defaultValue: 'Initial match' })}>
                {t('security.scim.mapping.matchValue', { defaultValue: 'Exact primary email only' })}
              </SettingsFact>
              <SettingsFact label={t('security.scim.mapping.scope', { defaultValue: 'Provisioning scope' })}>
                {t('security.scim.mapping.scopeValue', { defaultValue: 'Assigned users and groups' })}
              </SettingsFact>
              <SettingsFact label={t('security.scim.mapping.unsupported', { defaultValue: 'Not supported' })}>
                {t('security.scim.mapping.unsupportedValue', { defaultValue: 'Groups, passwords, roles, teams' })}
              </SettingsFact>
            </SettingsFacts>
          </SettingsSection>

          <SettingsSection
            id="scim-linked-users-card"
            title={`${t('security.scim.links.title', { defaultValue: 'Managed users' })} (${overview?.links.length ?? 0})`}
            description={t('security.scim.links.description')}
          >
            {overview?.links.length ? (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('security.scim.links.user', { defaultValue: 'Alga user' })}</TableHead>
                      <TableHead>{t('security.scim.links.directory', { defaultValue: 'Directory identity' })}</TableHead>
                      <TableHead>{t('security.scim.links.state', { defaultValue: 'State' })}</TableHead>
                      <TableHead>{t('security.scim.links.action', { defaultValue: 'Action' })}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {overview.links.map((link) => (
                      <TableRow key={link.linkId}>
                        <TableCell>
                          <div className="font-medium text-[rgb(var(--color-text-800))]">{link.algaName}</div>
                          <div className="text-xs text-[rgb(var(--color-text-500))]">{link.algaEmail}</div>
                        </TableCell>
                        <TableCell>
                          <div>{link.directoryEmail ?? link.directoryUserName}</div>
                          {link.hasEmailDrift && (
                            <div className="text-xs text-[rgb(var(--badge-warning-text))]">
                              {t('security.scim.links.drift', { defaultValue: 'Email drift' })}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          <div>{link.upstreamActive ? t('security.scim.links.active', { defaultValue: 'Upstream active' }) : t('security.scim.links.inactive', { defaultValue: 'Upstream inactive' })}</div>
                          <div className="text-xs text-[rgb(var(--color-text-500))]">
                            {link.effectiveActive ? t('security.scim.links.accessOn', { defaultValue: 'Access enabled' }) : t('security.scim.links.accessOff', { defaultValue: 'Access disabled' })}
                          </div>
                        </TableCell>
                        <TableCell>
                          <Button
                            id={`unlink-scim-user-${link.linkId}`}
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => void mutate(async () => {
                              await unlinkScimUser(link.linkId);
                            })}
                          >
                            {t('security.scim.links.unlink', { defaultValue: 'Unlink' })}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t('security.scim.links.empty', { defaultValue: 'No directory identities have linked yet.' })}
              </p>
            )}
          </SettingsSection>

          {Boolean(overview?.unresolved.length) && (
            <SettingsSection
              id="scim-unresolved-identities-card"
              title={t('security.scim.unresolved.title', { defaultValue: 'Needs review' })}
              description={t('security.scim.unresolved.description', {
                defaultValue: 'These identities were rejected without changing an Alga user.',
              })}
            >
              {overview?.unresolved.map((identity) => (
                <div key={identity.unresolvedId} className="flex flex-col justify-between gap-head rounded-md border border-[rgb(var(--color-border-200))] p-tile md:flex-row md:items-center">
                  <div>
                    <div className="font-medium text-[rgb(var(--color-text-800))]">{identity.displayName ?? identity.userName}</div>
                    <div className="text-xs text-[rgb(var(--color-text-500))]">
                      {identity.primaryEmail ?? identity.userName}
                      {' · '}
                      {identity.upstreamActive
                        ? t('security.scim.state.active', { defaultValue: 'Active upstream' })
                        : t('security.scim.state.inactive', { defaultValue: 'Inactive upstream' })}
                    </div>
                  </div>
                  <div className="font-identifier text-xs text-[rgb(var(--badge-warning-text))]">{identity.failureReason}</div>
                </div>
              ))}
            </SettingsSection>
          )}
        </>
      )}
    </SettingsSections>
  );
}
