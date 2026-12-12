'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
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
import { TelephonyStatusBadge } from './TelephonyStatusBadge';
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

function SectionTitle({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h4 id={id} className="text-base font-semibold text-foreground">
      {children}
    </h4>
  );
}

/** Each PBX area gets its own full-width card on the settings page. */
function SectionCard({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <Card id={id}>
      <CardContent className="space-y-2 pt-6 text-sm text-muted-foreground">{children}</CardContent>
    </Card>
  );
}

function NotConnectedHint({ t }: { t: TFn }) {
  return (
    <p className="italic" id="yeastar-pbx-not-connected-hint">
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
    <div className="space-y-2" id="yeastar-pbx-section">
      <div className="flex items-center justify-between">
        <SectionTitle id="yeastar-pbx-title">
          {t('integrations.telephony.providers.yeastar.pbx.title', { defaultValue: 'PBX API' })}
        </SectionTitle>
        {pbxStatusBadge()}
      </div>
      <SectionError id="yeastar-pbx-error" error={error} />
      <p>
        {t('integrations.telephony.providers.yeastar.pbx.help', {
          defaultValue:
            'Create an API application in the PBX under Integrations → API, then paste its Client ID and Client Secret here. Recordings, the extension map and click-to-call need AlgaPSA to reach the PBX address.',
        })}
      </p>
      <Input
        id="yeastar-pbx-base-url"
        label={t('integrations.telephony.providers.yeastar.pbx.baseUrl', { defaultValue: 'PBX address' })}
        placeholder="https://pbx.example.ras.yeastar.com"
        value={baseUrl}
        disabled={!canManage || busy}
        onChange={(event) => setBaseUrl(event.target.value)}
      />
      <Input
        id="yeastar-pbx-client-id"
        label={t('integrations.telephony.providers.yeastar.pbx.clientId', { defaultValue: 'Client ID' })}
        value={clientId}
        disabled={!canManage || busy}
        onChange={(event) => setClientId(event.target.value)}
      />
      {replacingSecret ? (
        <Input
          id="yeastar-pbx-client-secret"
          type="password"
          autoComplete="new-password"
          label={t('integrations.telephony.providers.yeastar.pbx.clientSecret', { defaultValue: 'Client Secret' })}
          value={clientSecret}
          disabled={!canManage || busy}
          onChange={(event) => setClientSecret(event.target.value)}
        />
      ) : (
        <div className="flex items-center gap-2">
          <span className="font-medium text-foreground/80">
            {t('integrations.telephony.providers.yeastar.pbx.clientSecret', { defaultValue: 'Client Secret' })}
          </span>
          <code id="yeastar-pbx-client-secret-masked" className="rounded bg-muted px-2 py-1">••••••••</code>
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
      )}
      <div className="flex flex-wrap items-center gap-2">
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
        <span id="yeastar-pbx-last-checked">
          {t('integrations.telephony.providers.yeastar.pbx.lastChecked', { defaultValue: 'Last checked' })}:{' '}
          {formatWhen(state.pbx.lastCheckedAt)}
        </span>
      </div>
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
            <span className="mt-1 block">{state.pbx.lastError}</span>
          </AlertDescription>
        </Alert>
      )}
    </div>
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
    <div className="space-y-2" id="yeastar-webhook-section">
      <div className="flex items-center justify-between">
        <SectionTitle id="yeastar-webhook-title">
          {t('integrations.telephony.providers.yeastar.webhook.title', { defaultValue: 'Webhook Event Push' })}
        </SectionTitle>
        {state.webhookVerifiedAt ? (
          <Badge id="yeastar-webhook-status" variant="success">
            {t('integrations.telephony.providers.yeastar.webhook.verified', { defaultValue: 'Verified' })}
          </Badge>
        ) : (
          <Badge id="yeastar-webhook-status" variant="secondary">
            {t('integrations.telephony.providers.yeastar.webhook.notVerified', { defaultValue: 'Not verified yet' })}
          </Badge>
        )}
      </div>
      <SectionError id="yeastar-webhook-error" error={error} />
      <p>
        {t('integrations.telephony.providers.yeastar.webhook.help', {
          defaultValue:
            'In the PBX, add a Webhook Event Push under Integrations → API with this URL and the POST method, select the Call Status Changed and Call End Details events, then paste the signing secret the PBX generated below and press Test in the PBX.',
        })}
      </p>
      <div className="space-y-1">
        <span className="font-medium text-foreground/80">
          {t('integrations.telephony.providers.yeastar.webhook.url', { defaultValue: 'Webhook URL' })}
        </span>
        <div className="flex items-center gap-2">
          <code id="yeastar-webhook-url" className="truncate rounded bg-muted px-2 py-1">{state.webhookUrl}</code>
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
      </div>
      <Input
        id="yeastar-webhook-secret"
        type="password"
        autoComplete="new-password"
        label={t('integrations.telephony.providers.yeastar.webhook.secret', { defaultValue: 'Signing secret from the PBX' })}
        value={secret}
        disabled={!canManage || busy}
        onChange={(event) => setSecret(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button id="yeastar-webhook-save" size="sm" disabled={!canManage || busy || !secret} onClick={() => void save()}>
          {t('integrations.telephony.providers.yeastar.webhook.save', { defaultValue: 'Save signing secret' })}
        </Button>
        {state.hasWebhookSecret && !state.webhookVerifiedAt && (
          <span id="yeastar-webhook-awaiting" className="italic">
            {t('integrations.telephony.providers.yeastar.webhook.awaiting', {
              defaultValue: 'Waiting for the first signed event from the PBX.',
            })}
          </span>
        )}
        {state.webhookVerifiedAt && (
          <span id="yeastar-webhook-verified-at">
            {t('integrations.telephony.providers.yeastar.webhook.verifiedAt', { defaultValue: 'Verified' })}:{' '}
            {formatWhen(state.webhookVerifiedAt)}
          </span>
        )}
      </div>
      <Alert id="yeastar-webhook-monitor-note" variant="info">
        <AlertDescription>
          {t('integrations.telephony.providers.yeastar.webhook.callStatusMonitor', {
            defaultValue:
              'Ring-time cards need "Call Status Monitor" enabled on the PBX trunks. Without it, calls still journal when they end, but nobody sees the incoming-call card.',
          })}
        </AlertDescription>
      </Alert>
    </div>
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
    <div className="space-y-2" id="yeastar-extensions-section">
      <SectionTitle id="yeastar-extensions-title">
        {t('integrations.telephony.providers.yeastar.extensions.title', { defaultValue: 'Extensions' })}
      </SectionTitle>
      <SectionError id="yeastar-extensions-error" error={error} />
      {!pbxConnected ? (
        <NotConnectedHint t={t} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              id="yeastar-extensions-sync"
              variant="outline"
              size="sm"
              disabled={!canManage || busy}
              onClick={() => void sync()}
            >
              {t('integrations.telephony.providers.yeastar.extensions.sync', { defaultValue: 'Sync from PBX' })}
            </Button>
            <span id="yeastar-extensions-synced-at">
              {t('integrations.telephony.providers.yeastar.extensions.lastSync', { defaultValue: 'Last sync' })}:{' '}
              {formatWhen(state.extensionsSyncedAt)}
            </span>
          </div>
          {state.extensions.length === 0 ? (
            state.extensionsSyncedAt ? (
              <p id="yeastar-extensions-empty-synced">
                {t('integrations.telephony.providers.yeastar.extensions.emptyAfterSync', {
                  defaultValue: "The PBX returned no extensions; check the API application's permissions.",
                })}
              </p>
            ) : (
              <p id="yeastar-extensions-empty">
                {t('integrations.telephony.providers.yeastar.extensions.empty', { defaultValue: 'No extensions synced yet.' })}
              </p>
            )
          ) : (
            <table className="w-full text-left" id="yeastar-extensions-table">
              <thead>
                <tr className="text-foreground/80">
                  <th className="py-1 pr-2">
                    {t('integrations.telephony.providers.yeastar.extensions.extension', { defaultValue: 'Extension' })}
                  </th>
                  <th className="py-1 pr-2">
                    {t('integrations.telephony.providers.yeastar.extensions.pbxUser', { defaultValue: 'PBX user' })}
                  </th>
                  <th className="py-1">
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
                    <td className="py-1 pr-2 font-medium text-foreground/80">{row.extension}</td>
                    <td className="py-1 pr-2">
                      {row.pbxDisplayName || '—'}
                      {row.pbxEmail ? <span className="block">{row.pbxEmail}</span> : null}
                    </td>
                    <td className="py-1">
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
          )}
        </>
      )}
    </div>
  );
}

export function YeastarIntegrationSettings() {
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
      await load();
    });

  const toggleAutoTicket = (checked: boolean) =>
    runBusy(async () => {
      resultError(await setTelephonyAutoCreateTickets({ provider: 'yeastar', autoCreateTickets: checked }), setError);
      await load();
    });

  const saveAutoTicketKinds = (directions: string[]) =>
    runBusy(async () => {
      resultError(await setTelephonyAutoTicketDirections({ provider: 'yeastar', directions }), setError);
      await load();
    });

  return (
    <div className="space-y-6" id="yeastar-integration-settings">
      <SectionError id="yeastar-state-error" error={stateError} />
      <Card id="yeastar-overview-card">
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle>{t('integrations.telephony.providers.yeastar.label', { defaultValue: 'Yeastar' })}</CardTitle>
              <CardDescription>
                {t('integrations.telephony.providers.yeastar.description', {
                  defaultValue:
                    'Journal Yeastar P-Series calls as interactions, show the caller to the technician whose extension rings, and dial from AlgaPSA.',
                })}
              </CardDescription>
            </div>
            <TelephonyStatusBadge status={status} />
          </div>
        </CardHeader>

        <CardContent className="space-y-4 text-sm text-muted-foreground">
          <SectionError id="yeastar-overview-error" error={actionErrors.overview ?? null} />
          {!canManage && (
            <p id="yeastar-permission-message">
              {t('integrations.telephony.providers.yeastar.permission', {
                defaultValue: 'You need the system settings permission to manage the Yeastar integration.',
              })}
            </p>
          )}

          <div className="flex items-center justify-between gap-2 pt-2">
            <span className="font-medium text-foreground/80">
              {t('integrations.telephony.autoTicket', { defaultValue: 'Create a ticket automatically for matched calls' })}
            </span>
            <Switch
              id="yeastar-auto-ticket-toggle"
              checked={Boolean(state.autoCreateTickets)}
              disabled={!canManage || busy || !isActive}
              onCheckedChange={(checked) => void toggleAutoTicket(checked)}
            />
          </div>

          {Boolean(state.autoCreateTickets) && (
            <AutoTicketCallKinds
              idPrefix="yeastar"
              directions={state.autoTicketDirections ?? null}
              disabled={!canManage || busy || !isActive}
              onChange={(directions) => void saveAutoTicketKinds(directions)}
            />
          )}
        </CardContent>

        <CardFooter>
          <Button
            id="yeastar-enable-toggle"
            className="w-full"
            variant={isActive ? 'outline' : 'default'}
            disabled={!canManage || busy}
            onClick={() => void toggleEnabled()}
          >
            {isActive
              ? t('integrations.telephony.actions.disable', { defaultValue: 'Disable' })
              : t('integrations.telephony.actions.enable', { defaultValue: 'Enable' })}
          </Button>
        </CardFooter>
      </Card>

      {isActive && (
        <>
          <SectionCard id="yeastar-pbx-card">
            <PbxSection
              state={state}
              t={t}
              busy={busy}
              canManage={canManage}
              runBusy={sectionProps.pbx.runBusy}
              error={actionErrors.pbx ?? null}
              setError={sectionProps.pbx.setError}
              reload={load}
            />
          </SectionCard>
          <SectionCard id="yeastar-webhook-card">
            <WebhookSection
              state={state}
              t={t}
              busy={busy}
              canManage={canManage}
              runBusy={sectionProps.webhook.runBusy}
              error={actionErrors.webhook ?? null}
              setError={sectionProps.webhook.setError}
              reload={load}
            />
          </SectionCard>
          <SectionCard id="yeastar-extensions-card">
            <ExtensionsSection
              state={state}
              t={t}
              busy={busy}
              canManage={canManage}
              pbxConnected={pbxConnected}
              runBusy={sectionProps.extensions.runBusy}
              error={actionErrors.extensions ?? null}
              setError={sectionProps.extensions.setError}
              reload={load}
            />
          </SectionCard>
        </>
      )}
    </div>
  );
}

export default YeastarIntegrationSettings;
