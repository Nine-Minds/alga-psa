'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';
import {
  clearYeastarPbxCredentials,
  getYeastarCardState,
  saveYeastarPbxCredentials,
  saveYeastarWebhookSecret,
  setTelephonyAutoCreateTickets,
  setTelephonyAutoTicketDirections,
  setTelephonyProviderEnabled,
  setYeastarExtensionUser,
  syncYeastarExtensions,
  testYeastarPbxConnection,
} from '../../../../actions/integrations/telephonyActions';
import type { YeastarCardState } from '../../../../actions/integrations/telephonyActions';
import { AutoTicketCallKinds } from './AutoTicketCallKinds';

type TFn = ReturnType<typeof useTranslation>['t'];
type RunBusy = (fn: () => Promise<void>) => Promise<void>;

/** Each section owns one slot, so a failed action shows where the user clicked. */
type ActionKey = 'overview' | 'pbx' | 'webhook' | 'extensions';
type ActionErrors = Partial<Record<ActionKey, string>>;

function formatWhen(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function resultError(result: { success: boolean; error?: string }, setError: (e: string | null) => void): boolean {
  if (!result.success) {
    setError(result.error ?? null);
    return true;
  }
  return false;
}

interface SectionProps {
  state: YeastarCardState;
  t: TFn;
  busy: boolean;
  canManage: boolean;
  runBusy: RunBusy;
  /** This section's action error. Survives reload(); only a new action in the section clears it. */
  error: string | null;
  setError: (error: string | null) => void;
  reload: () => Promise<void>;
}

function SectionError({ id, error }: { id: string; error: string | null }) {
  if (!error) return null;
  return (
    <Alert id={id} variant="destructive" data-automation-id={id}>
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );
}

function NotConnectedHint({ t }: { t: TFn }) {
  return (
    <p className="text-sm text-muted-foreground" id="yeastar-pbx-not-connected-hint">
      {t('integrations.telephony.providers.yeastar.pbx.notConnectedHint', {
        defaultValue: 'Connect the PBX API above to use this feature.',
      })}
    </p>
  );
}

function copyToClipboard(value: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    void navigator.clipboard.writeText(value);
  }
}

function PbxSection({ state, t, busy, canManage, runBusy, error, setError, reload }: SectionProps) {
  const [baseUrl, setBaseUrl] = useState(state.pbx.baseUrl ?? '');
  const [clientId, setClientId] = useState(state.pbx.clientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [replacingSecret, setReplacingSecret] = useState(!state.pbx.hasClientSecret);

  useEffect(() => {
    setBaseUrl(state.pbx.baseUrl ?? '');
    setClientId(state.pbx.clientId ?? '');
    setReplacingSecret(!state.pbx.hasClientSecret);
    setClientSecret('');
  }, [state.pbx.baseUrl, state.pbx.clientId, state.pbx.hasClientSecret]);

  const pbxStatusBadge = () => {
    if (state.pbx.status === 'connected') {
      return (
        <Badge id="yeastar-pbx-status" variant="success">
          {t('integrations.telephony.providers.yeastar.pbx.connected', { defaultValue: 'Connected' })}
        </Badge>
      );
    }
    if (state.pbx.status === 'error') {
      return (
        <Badge id="yeastar-pbx-status" variant="error">
          {t('integrations.telephony.status.error', { defaultValue: 'Error' })}
        </Badge>
      );
    }
    return (
      <Badge id="yeastar-pbx-status" variant="secondary">
        {t('integrations.telephony.status.notConfigured', { defaultValue: 'Not configured' })}
      </Badge>
    );
  };

  const save = () =>
    runBusy(async () => {
      const result = await saveYeastarPbxCredentials({
        baseUrl,
        clientId,
        clientSecret: replacingSecret ? clientSecret : null,
      });
      if (!resultError(result, setError)) {
        setClientSecret('');
      }
      await reload();
    });

  const test = () =>
    runBusy(async () => {
      resultError(await testYeastarPbxConnection(), setError);
      await reload();
    });

  const clear = () =>
    runBusy(async () => {
      resultError(await clearYeastarPbxCredentials(), setError);
      await reload();
    });

  return (
    <SettingsSection
      id="yeastar-pbx-section"
      title={t('integrations.telephony.providers.yeastar.pbx.title', { defaultValue: 'PBX API' })}
      badges={pbxStatusBadge()}
      description={t('integrations.telephony.providers.yeastar.pbx.description', {
        defaultValue:
          'Connects AlgaPSA to your Yeastar PBX. Recordings, the extension list and click-to-call need this connection.',
      })}
    >
      <SectionError id="yeastar-pbx-error" error={error} />
      <p className="text-sm text-muted-foreground">
        {t('integrations.telephony.providers.yeastar.pbx.help', {
          defaultValue:
            'Create an API application in the PBX under Integrations → API, then paste its Client ID and Client Secret here. Recordings, the extension map and click-to-call need AlgaPSA to reach the PBX address.',
        })}
      </p>
      <SettingsField
        label={t('integrations.telephony.providers.yeastar.pbx.baseUrl', { defaultValue: 'PBX address' })}
        htmlFor="yeastar-pbx-base-url"
      >
        <Input
          id="yeastar-pbx-base-url"
          placeholder="https://pbx.example.ras.yeastar.com"
          value={baseUrl}
          disabled={!canManage || busy}
          onChange={(event) => setBaseUrl(event.target.value)}
        />
      </SettingsField>
      <SettingsField
        label={t('integrations.telephony.providers.yeastar.pbx.clientId', { defaultValue: 'Client ID' })}
        htmlFor="yeastar-pbx-client-id"
      >
        <Input
          id="yeastar-pbx-client-id"
          value={clientId}
          disabled={!canManage || busy}
          onChange={(event) => setClientId(event.target.value)}
        />
      </SettingsField>
      {replacingSecret ? (
        <SettingsField
          label={t('integrations.telephony.providers.yeastar.pbx.clientSecret', { defaultValue: 'Client secret' })}
          htmlFor="yeastar-pbx-client-secret"
        >
          <Input
            id="yeastar-pbx-client-secret"
            type="password"
            autoComplete="new-password"
            value={clientSecret}
            disabled={!canManage || busy}
            onChange={(event) => setClientSecret(event.target.value)}
          />
        </SettingsField>
      ) : (
        <SettingsField
          label={t('integrations.telephony.providers.yeastar.pbx.clientSecret', { defaultValue: 'Client secret' })}
        >
          <div className="flex items-center gap-toolbar">
            <Code boxed id="yeastar-pbx-client-secret-masked" className="text-sm">••••••••</Code>
            <Button
              id="yeastar-pbx-replace-secret"
              variant="outline"
              size="sm"
              disabled={!canManage || busy}
              onClick={() => setReplacingSecret(true)}
            >
              {t('integrations.telephony.providers.yeastar.pbx.replaceSecret', { defaultValue: 'Replace' })}
            </Button>
          </div>
        </SettingsField>
      )}
      <SettingsRow>
        <Button id="yeastar-pbx-save" size="sm" disabled={!canManage || busy || !baseUrl || !clientId} onClick={() => void save()}>
          {t('integrations.telephony.providers.yeastar.pbx.save', { defaultValue: 'Save credentials' })}
        </Button>
        <Button
          id="yeastar-pbx-test"
          variant="outline"
          size="sm"
          disabled={!canManage || busy || !state.pbx.hasClientSecret}
          onClick={() => void test()}
        >
          {t('integrations.telephony.providers.yeastar.pbx.test', { defaultValue: 'Test connection' })}
        </Button>
        <Button
          id="yeastar-pbx-clear"
          variant="ghost"
          size="sm"
          disabled={!canManage || busy || !state.pbx.baseUrl}
          onClick={() => void clear()}
        >
          {t('integrations.telephony.providers.yeastar.pbx.clear', { defaultValue: 'Remove' })}
        </Button>
      </SettingsRow>
      <p id="yeastar-pbx-last-checked" className="text-sm text-muted-foreground">
        {t('integrations.telephony.providers.yeastar.pbx.lastChecked', { defaultValue: 'Last checked' })}:{' '}
        {formatWhen(state.pbx.lastCheckedAt)}
      </p>
      {state.pbx.status === 'error' && state.pbx.lastError && (
        <Alert id="yeastar-pbx-last-error" variant="warning">
          <AlertDescription>
            {state.pbx.reachable === false
              ? t('integrations.telephony.providers.yeastar.pbx.unreachable', {
                  defaultValue:
                    'AlgaPSA could not reach the PBX address. Calls still journal from the webhook, but recordings, the extension map and click-to-call need the PBX reachable from our servers.',
                })
              : t('integrations.telephony.providers.yeastar.pbx.refused', {
                  defaultValue: 'The PBX refused these credentials. Check the Client ID and Client Secret of the API application.',
                })}
            <span className="mt-fact block">{state.pbx.lastError}</span>
          </AlertDescription>
        </Alert>
      )}
    </SettingsSection>
  );
}

function WebhookSection({ state, t, busy, canManage, runBusy, error, setError, reload }: SectionProps) {
  const [secret, setSecret] = useState('');

  const save = () =>
    runBusy(async () => {
      const result = await saveYeastarWebhookSecret({ webhookSecret: secret });
      if (!resultError(result, setError)) {
        setSecret('');
      }
      await reload();
    });

  return (
    <SettingsSection
      id="yeastar-webhook-section"
      title={t('integrations.telephony.providers.yeastar.webhook.title', { defaultValue: 'Webhook Event Push' })}
      badges={state.webhookVerifiedAt ? (
        <Badge id="yeastar-webhook-status" variant="success">
          {t('integrations.telephony.providers.yeastar.webhook.verified', { defaultValue: 'Verified' })}
        </Badge>
      ) : (
        <Badge id="yeastar-webhook-status" variant="secondary">
          {t('integrations.telephony.providers.yeastar.webhook.notVerified', { defaultValue: 'Not verified yet' })}
        </Badge>
      )}
      description={t('integrations.telephony.providers.yeastar.webhook.description', {
        defaultValue:
          'Lets the PBX tell AlgaPSA when a call rings and when it ends, so that calls are recorded and the caller is shown to the technician.',
      })}
    >
      <SectionError id="yeastar-webhook-error" error={error} />
      <p className="text-sm text-muted-foreground">
        {t('integrations.telephony.providers.yeastar.webhook.help', {
          defaultValue:
            'In the PBX, add a Webhook Event Push under Integrations → API with this URL and the POST method, select the Call Status Changed and Call End Details events, then paste the signing secret the PBX generated below and press Test in the PBX.',
        })}
      </p>
      <SettingsField
        label={t('integrations.telephony.providers.yeastar.webhook.url', { defaultValue: 'Webhook URL' })}
      >
        <div className="flex items-center gap-toolbar">
          <Code boxed id="yeastar-webhook-url" className="truncate text-sm">{state.webhookUrl}</Code>
          <Button
            id="yeastar-copy-webhook-url"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => copyToClipboard(state.webhookUrl)}
          >
            {t('integrations.telephony.providers.yeastar.copy', { defaultValue: 'Copy' })}
          </Button>
        </div>
      </SettingsField>
      <SettingsField
        label={t('integrations.telephony.providers.yeastar.webhook.secret', { defaultValue: 'Signing secret from the PBX' })}
        htmlFor="yeastar-webhook-secret"
      >
        <Input
          id="yeastar-webhook-secret"
          type="password"
          autoComplete="new-password"
          value={secret}
          disabled={!canManage || busy}
          onChange={(event) => setSecret(event.target.value)}
        />
      </SettingsField>
      <SettingsRow>
        <Button id="yeastar-webhook-save" size="sm" disabled={!canManage || busy || !secret} onClick={() => void save()}>
          {t('integrations.telephony.providers.yeastar.webhook.save', { defaultValue: 'Save signing secret' })}
        </Button>
      </SettingsRow>
      {state.hasWebhookSecret && !state.webhookVerifiedAt && (
        <p id="yeastar-webhook-awaiting" className="text-sm text-muted-foreground">
          {t('integrations.telephony.providers.yeastar.webhook.awaiting', {
            defaultValue: 'Waiting for the first signed event from the PBX.',
          })}
        </p>
      )}
      {state.webhookVerifiedAt && (
        <p id="yeastar-webhook-verified-at" className="text-sm text-muted-foreground">
          {t('integrations.telephony.providers.yeastar.webhook.verifiedAt', { defaultValue: 'Verified' })}:{' '}
          {formatWhen(state.webhookVerifiedAt)}
        </p>
      )}
      <Alert id="yeastar-webhook-monitor-note" variant="info">
        <AlertDescription>
          {t('integrations.telephony.providers.yeastar.webhook.callStatusMonitor', {
            defaultValue:
              'Ring-time cards need "Call Status Monitor" enabled on the PBX trunks. Without it, calls still journal when they end, but nobody sees the incoming-call card.',
          })}
        </AlertDescription>
      </Alert>
    </SettingsSection>
  );
}

function ExtensionsSection({
  state,
  t,
  busy,
  canManage,
  pbxConnected,
  runBusy,
  error,
  setError,
  reload,
}: SectionProps & { pbxConnected: boolean }) {
  const userOptions = useMemo(
    () => [
      {
        value: '',
        label: t('integrations.telephony.providers.yeastar.extensions.unmapped', { defaultValue: 'Not mapped' }),
      },
      ...state.users.map((user) => ({ value: user.userId, label: `${user.name} (${user.email})` })),
    ],
    [state.users, t],
  );

  const sync = () =>
    runBusy(async () => {
      resultError(await syncYeastarExtensions(), setError);
      await reload();
    });

  const setUser = (extension: string, userId: string) =>
    runBusy(async () => {
      resultError(await setYeastarExtensionUser({ extension, userId: userId || null }), setError);
      await reload();
    });

  return (
    <SettingsSection
      id="yeastar-extensions-section"
      title={t('integrations.telephony.providers.yeastar.extensions.title', { defaultValue: 'Extensions' })}
      description={t('integrations.telephony.providers.yeastar.extensions.description', {
        defaultValue:
          'Match each Yeastar extension to an AlgaPSA user, so that a call on that extension is shown to and recorded for that user.',
      })}
    >
      <SectionError id="yeastar-extensions-error" error={error} />
      {!pbxConnected ? (
        <NotConnectedHint t={t} />
      ) : (
        <>
          <SettingsRow>
            <Button
              id="yeastar-extensions-sync"
              variant="outline"
              size="sm"
              disabled={!canManage || busy}
              onClick={() => void sync()}
            >
              {t('integrations.telephony.providers.yeastar.extensions.sync', { defaultValue: 'Sync from PBX' })}
            </Button>
          </SettingsRow>
          <p id="yeastar-extensions-synced-at" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.yeastar.extensions.lastSync', { defaultValue: 'Last sync' })}:{' '}
            {formatWhen(state.extensionsSyncedAt)}
          </p>
          {state.extensions.length === 0 ? (
            state.extensionsSyncedAt ? (
              <p id="yeastar-extensions-empty-synced" className="text-sm text-muted-foreground">
                {t('integrations.telephony.providers.yeastar.extensions.emptyAfterSync', {
                  defaultValue: "The PBX returned no extensions; check the API application's permissions.",
                })}
              </p>
            ) : (
              <p id="yeastar-extensions-empty" className="text-sm text-muted-foreground">
                {t('integrations.telephony.providers.yeastar.extensions.empty', { defaultValue: 'No extensions synced yet.' })}
              </p>
            )
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm" id="yeastar-extensions-table">
                <thead>
                  <tr className="text-foreground/80">
                    <th className="py-list-row pr-cell-x">
                      {t('integrations.telephony.providers.yeastar.extensions.extension', { defaultValue: 'Extension' })}
                    </th>
                    <th className="py-list-row pr-cell-x">
                      {t('integrations.telephony.providers.yeastar.extensions.pbxUser', { defaultValue: 'PBX user' })}
                    </th>
                    <th className="py-list-row">
                      {t('integrations.telephony.providers.yeastar.extensions.algaUser', { defaultValue: 'AlgaPSA user' })}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {state.extensions.map((row) => (
                    <tr
                      key={row.extension}
                      id={`yeastar-extension-row-${row.extension}`}
                      className={row.userId ? '' : 'bg-[rgb(var(--badge-warning-bg))]'}
                    >
                      <td className="py-list-row pr-cell-x font-medium text-foreground/80">{row.extension}</td>
                      <td className="py-list-row pr-cell-x">
                        {row.pbxDisplayName || '—'}
                        {row.pbxEmail ? <span className="block">{row.pbxEmail}</span> : null}
                      </td>
                      <td className="py-list-row">
                        <CustomSelect
                          id={`yeastar-extension-user-${row.extension}`}
                          options={userOptions}
                          value={row.userId ?? ''}
                          disabled={!canManage || busy}
                          onValueChange={(value) => void setUser(row.extension, value)}
                        />
                        {row.mappedBy === 'auto' && (
                          <span className="block">
                            {t('integrations.telephony.providers.yeastar.extensions.auto', { defaultValue: 'matched by email' })}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </SettingsSection>
  );
}

export function YeastarIntegrationSettings({ onChange }: { onChange?: () => Promise<void> }) {
  const { t } = useTranslation('msp/integrations');
  const [state, setState] = useState<YeastarCardState | null>(null);
  const [busy, setBusy] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<ActionErrors>({});

  const setActionError = useCallback((key: ActionKey, message: string | null) => {
    setActionErrors((current) => {
      const next = { ...current };
      if (message) next[key] = message;
      else delete next[key];
      return next;
    });
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await getYeastarCardState();
      setState(next);
      // load() owns only stateError: it must never clear an action's error,
      // or the reload that follows every action would wipe it.
      setStateError(next.success ? null : next.error ?? null);
    } catch (loadError) {
      setStateError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** After an action: the state in the line above the settings may have changed too. */
  const reload = useCallback(async () => {
    await Promise.all([load(), onChange?.()]);
  }, [load, onChange]);

  // Only a new action in a section clears that section's error.
  const runBusyFor = useCallback(
    (key: ActionKey): RunBusy =>
      async (fn) => {
        setBusy(true);
        setActionError(key, null);
        try {
          await fn();
        } catch (runError) {
          setActionError(key, runError instanceof Error ? runError.message : String(runError));
        } finally {
          setBusy(false);
        }
      },
    [setActionError],
  );

  const sectionProps = useMemo(() => {
    const keys: ActionKey[] = ['overview', 'pbx', 'webhook', 'extensions'];
    return Object.fromEntries(
      keys.map((key) => [
        key,
        { runBusy: runBusyFor(key), setError: (message: string | null) => setActionError(key, message) },
      ]),
    ) as Record<ActionKey, { runBusy: RunBusy; setError: (message: string | null) => void }>;
  }, [runBusyFor, setActionError]);
  const runBusy = sectionProps.overview.runBusy;
  const setError = sectionProps.overview.setError;

  // Availability is authoritative on the server. Do not briefly expose the
  // settings while that check is still in flight (or when it is denied).
  if (!state?.available) {
    return stateError ? <SectionError id="yeastar-state-error" error={stateError} /> : null;
  }

  const canManage = Boolean(state.canManage);
  const status = state.status ?? 'not_configured';
  const isActive = status === 'active';
  const pbxConnected = state.pbx.status === 'connected';

  const toggleEnabled = () =>
    runBusy(async () => {
      resultError(await setTelephonyProviderEnabled({ provider: 'yeastar', enabled: !isActive }), setError);
      await reload();
    });

  const toggleAutoTicket = (checked: boolean) =>
    runBusy(async () => {
      resultError(await setTelephonyAutoCreateTickets({ provider: 'yeastar', autoCreateTickets: checked }), setError);
      await reload();
    });

  const saveAutoTicketKinds = (directions: string[]) =>
    runBusy(async () => {
      resultError(await setTelephonyAutoTicketDirections({ provider: 'yeastar', directions }), setError);
      await reload();
    });

  return (
    <div className="space-y-block" id="yeastar-integration-settings">
      <SectionError id="yeastar-state-error" error={stateError} />
      <SettingsSection
        id="yeastar-overview-card"
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.telephony.providers.yeastar.description', {
          defaultValue:
            'Journal Yeastar P-Series calls as interactions, show the caller to the technician whose extension rings, and dial from AlgaPSA.',
        })}
      >
        <SectionError id="yeastar-overview-error" error={actionErrors.overview ?? null} />
        {!canManage && (
          <p id="yeastar-permission-message" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.yeastar.permission', {
              defaultValue: 'You need the system settings permission to manage the Yeastar integration.',
            })}
          </p>
        )}

        <SettingsSwitchField
          id="yeastar-auto-ticket-toggle"
          checked={Boolean(state.autoCreateTickets)}
          disabled={!canManage || busy || !isActive}
          onCheckedChange={(checked) => void toggleAutoTicket(checked)}
          label={t('integrations.telephony.autoTicket', { defaultValue: 'Create a ticket automatically for matched calls' })}
        />

        {Boolean(state.autoCreateTickets) && (
          <AutoTicketCallKinds
            idPrefix="yeastar"
            directions={state.autoTicketDirections ?? null}
            disabled={!canManage || busy || !isActive}
            onChange={(directions) => void saveAutoTicketKinds(directions)}
          />
        )}

        <SettingsRow>
          <Button
            id="yeastar-enable-toggle"
            variant={isActive ? 'outline' : 'default'}
            disabled={!canManage || busy}
            onClick={() => void toggleEnabled()}
          >
            {isActive
              ? t('integrations.telephony.actions.disable', { defaultValue: 'Disable' })
              : t('integrations.telephony.actions.enable', { defaultValue: 'Enable' })}
          </Button>
        </SettingsRow>
      </SettingsSection>

      {isActive && (
        <>
          <PbxSection
            state={state}
            t={t}
            busy={busy}
            canManage={canManage}
            runBusy={sectionProps.pbx.runBusy}
            error={actionErrors.pbx ?? null}
            setError={sectionProps.pbx.setError}
            reload={reload}
          />
          <WebhookSection
            state={state}
            t={t}
            busy={busy}
            canManage={canManage}
            runBusy={sectionProps.webhook.runBusy}
            error={actionErrors.webhook ?? null}
            setError={sectionProps.webhook.setError}
            reload={reload}
          />
          <ExtensionsSection
            state={state}
            t={t}
            busy={busy}
            canManage={canManage}
            pbxConnected={pbxConnected}
            runBusy={sectionProps.extensions.runBusy}
            error={actionErrors.extensions ?? null}
            setError={sectionProps.extensions.setError}
            reload={reload}
          />
        </>
      )}
    </div>
  );
}

export default YeastarIntegrationSettings;
