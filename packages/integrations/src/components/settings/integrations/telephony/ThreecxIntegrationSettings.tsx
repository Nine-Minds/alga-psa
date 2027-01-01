'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  clearThreecxPbxCredentials,
  completeThreecxPendingContact,
  dismissThreecxPendingContact,
  downloadThreecxTemplate,
  getThreecxCardState,
  listThreecxContactQueue,
  mapThreecxContactToClient,
  rotateThreecxApiKey,
  runThreecxPhonebookImport,
  runThreecxPhonebookPush,
  saveThreecxPbxCredentials,
  setTelephonyAutoCreateTickets,
  setTelephonyAutoTicketDirections,
  setTelephonyProviderEnabled,
  setThreecxCallHistoryImport,
  setThreecxExtensionUser,
  setThreecxPhonebookSync,
  syncThreecxExtensions,
  testThreecxPbxConnection,
} from '../../../../actions/integrations/telephonyActions';
import type {
  ThreecxCardState,
  ThreecxContactQueueItem,
} from '../../../../actions/integrations/telephonyActions';
import { AutoTicketCallKinds } from './AutoTicketCallKinds';

type TFn = ReturnType<typeof useTranslation>['t'];
type RunBusy = (fn: () => Promise<void>) => Promise<void>;

/** Each section owns one slot, so a failed action shows where the user clicked. */
type ActionKey = 'overview' | 'pbx' | 'extensions' | 'callHistory' | 'phonebook' | 'contactQueue';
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
  state: ThreecxCardState;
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

/** Capability reason when a role-gated probe failed; undefined (unknown) leaves the control enabled. */
function capabilityBlock(
  probe: { ok: boolean; reason: string | null } | undefined,
  t: TFn,
  fallbackKey: string,
  fallback: string,
): string | null {
  if (!probe || probe.ok !== false) return null;
  return probe.reason ?? t(fallbackKey, { defaultValue: fallback });
}

function NotConnectedHint({ t }: { t: TFn }) {
  return (
    <p className="text-sm text-muted-foreground" id="threecx-pbx-not-connected-hint">
      {t('integrations.telephony.providers.threecx.pbx.notConnectedHint', {
        defaultValue: 'Connect the PBX API above to use this feature.',
      })}
    </p>
  );
}

function CapabilityChip({ id, label, granted, t }: { id: string; label: string; granted: boolean; t: TFn }) {
  return (
    <Badge id={id} variant={granted ? 'success' : 'secondary'}>
      {label}
      {': '}
      {granted
        ? t('integrations.telephony.providers.threecx.pbx.granted', { defaultValue: 'granted' })
        : t('integrations.telephony.providers.threecx.pbx.notGranted', { defaultValue: 'not granted' })}
    </Badge>
  );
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
      return <Badge id="threecx-pbx-status" variant="success">{t('integrations.telephony.providers.threecx.pbx.connected', { defaultValue: 'Connected' })}</Badge>;
    }
    if (state.pbx.status === 'error') {
      return <Badge id="threecx-pbx-status" variant="error">{t('integrations.telephony.status.error', { defaultValue: 'Error' })}</Badge>;
    }
    return <Badge id="threecx-pbx-status" variant="secondary">{t('integrations.telephony.status.notConfigured', { defaultValue: 'Not configured' })}</Badge>;
  };

  const save = () =>
    runBusy(async () => {
      const result = await saveThreecxPbxCredentials({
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
      resultError(await testThreecxPbxConnection(), setError);
      await reload();
    });

  const clear = () =>
    runBusy(async () => {
      resultError(await clearThreecxPbxCredentials(), setError);
      await reload();
    });

  return (
    <SettingsSection
      id="threecx-pbx-section"
      title={t('integrations.telephony.providers.threecx.pbx.title', { defaultValue: 'PBX API (3CX Enterprise/AI)' })}
      badges={pbxStatusBadge()}
      description={t('integrations.telephony.providers.threecx.pbx.description', {
        defaultValue:
          'Connects AlgaPSA to the 3CX Call Control and Configuration APIs. Screen pop, click-to-call, call history import and phonebook sync need this connection.',
      })}
    >
      <SectionError id="threecx-pbx-error" error={error} />
      <p className="text-sm text-muted-foreground">
        {t('integrations.telephony.providers.threecx.pbx.help', {
          defaultValue:
            'Screen pop, click-to-call, call-history import and phonebook sync use the 3CX Call Control and Configuration APIs, which need a 3CX Enterprise or AI license (8SC+). Create an API app in the 3CX Admin Console under Integrations → API, tick both API accesses, and list every extension you want to monitor.',
        })}
      </p>
      <SettingsField
        label={t('integrations.telephony.providers.threecx.pbx.baseUrl', { defaultValue: 'PBX address' })}
        htmlFor="threecx-pbx-base-url"
      >
        <Input
          id="threecx-pbx-base-url"
          placeholder="https://pbx.example.com"
          value={baseUrl}
          disabled={!canManage || busy}
          onChange={(event) => setBaseUrl(event.target.value)}
        />
      </SettingsField>
      <SettingsField
        label={t('integrations.telephony.providers.threecx.pbx.clientId', { defaultValue: 'Client id (API app extension)' })}
        htmlFor="threecx-pbx-client-id"
      >
        <Input
          id="threecx-pbx-client-id"
          value={clientId}
          disabled={!canManage || busy}
          onChange={(event) => setClientId(event.target.value)}
        />
      </SettingsField>
      {replacingSecret ? (
        <SettingsField
          label={t('integrations.telephony.providers.threecx.pbx.clientSecret', { defaultValue: 'Client secret' })}
          htmlFor="threecx-pbx-client-secret"
        >
          <Input
            id="threecx-pbx-client-secret"
            type="password"
            autoComplete="new-password"
            value={clientSecret}
            disabled={!canManage || busy}
            onChange={(event) => setClientSecret(event.target.value)}
          />
        </SettingsField>
      ) : (
        <SettingsField
          label={t('integrations.telephony.providers.threecx.pbx.clientSecret', { defaultValue: 'Client secret' })}
        >
          <div className="flex items-center gap-2">
            <code id="threecx-pbx-client-secret-masked" className="rounded bg-muted px-2 py-1 text-sm">••••••••</code>
            <Button id="threecx-pbx-replace-secret" variant="outline" size="sm" disabled={!canManage || busy} onClick={() => setReplacingSecret(true)}>
              {t('integrations.telephony.providers.threecx.pbx.replaceSecret', { defaultValue: 'Replace' })}
            </Button>
          </div>
        </SettingsField>
      )}
      <SettingsRow>
        <Button id="threecx-pbx-save" size="sm" disabled={!canManage || busy || !baseUrl || !clientId} onClick={() => void save()}>
          {t('integrations.telephony.providers.threecx.pbx.save', { defaultValue: 'Save credentials' })}
        </Button>
        <Button id="threecx-pbx-test" variant="outline" size="sm" disabled={!canManage || busy || !state.pbx.hasClientSecret} onClick={() => void test()}>
          {t('integrations.telephony.providers.threecx.pbx.test', { defaultValue: 'Test connection' })}
        </Button>
        <Button id="threecx-pbx-clear" variant="ghost" size="sm" disabled={!canManage || busy || !state.pbx.baseUrl} onClick={() => void clear()}>
          {t('integrations.telephony.providers.threecx.pbx.clear', { defaultValue: 'Remove' })}
        </Button>
      </SettingsRow>
      <div className="flex flex-wrap items-center gap-2">
        <CapabilityChip id="threecx-pbx-capability-callcontrol" label={t('integrations.telephony.providers.threecx.pbx.callControl', { defaultValue: 'Call control' })} granted={state.pbx.capabilities.callControl} t={t} />
        <CapabilityChip id="threecx-pbx-capability-xapi" label={t('integrations.telephony.providers.threecx.pbx.xapi', { defaultValue: 'Configuration API' })} granted={state.pbx.capabilities.xapi} t={t} />
        <span id="threecx-pbx-last-checked">
          {t('integrations.telephony.providers.threecx.pbx.lastChecked', { defaultValue: 'Last checked' })}: {formatWhen(state.pbx.lastCheckedAt)}
        </span>
      </div>
      {(['users', 'contacts'] as const).map((capability) => {
        const probe = state.pbx.capabilities[capability];
        if (!probe || probe.ok !== false) return null;
        return (
          <Alert key={capability} id={`threecx-pbx-capability-${capability}-problem`} variant="warning">
            <AlertDescription>
              {probe.reason ??
                t(`integrations.telephony.providers.threecx.pbx.${capability}Blocked`, {
                  defaultValue:
                    capability === 'users'
                      ? "The 3CX API app's role cannot read users."
                      : "The 3CX API app's role cannot manage contacts.",
                })}
            </AlertDescription>
          </Alert>
        );
      })}
      {state.pbx.lastError && (
        <p id="threecx-pbx-last-error" className="text-sm text-[rgb(var(--color-accent-600))]">{state.pbx.lastError}</p>
      )}
    </SettingsSection>
  );
}

function ExtensionsSection({ state, t, busy, canManage, pbxConnected, runBusy, error, setError, reload }: SectionProps & { pbxConnected: boolean }) {
  const userOptions = useMemo(
    () => [
      { value: '', label: t('integrations.telephony.providers.threecx.extensions.unmapped', { defaultValue: 'Not mapped' }) },
      ...state.users.map((user) => ({ value: user.userId, label: `${user.name} (${user.email})` })),
    ],
    [state.users, t],
  );

  const usersBlock = capabilityBlock(
    state.pbx.capabilities.users,
    t,
    'integrations.telephony.providers.threecx.pbx.usersBlocked',
    "The 3CX API app's role cannot read users.",
  );

  const sync = () =>
    runBusy(async () => {
      resultError(await syncThreecxExtensions(), setError);
      await reload();
    });

  const setUser = (dn: string, userId: string) =>
    runBusy(async () => {
      resultError(await setThreecxExtensionUser({ dn, userId: userId || null }), setError);
      await reload();
    });

  return (
    <SettingsSection
      id="threecx-extensions-section"
      title={t('integrations.telephony.providers.threecx.extensions.title', { defaultValue: 'Extensions' })}
      description={t('integrations.telephony.providers.threecx.extensions.description', {
        defaultValue:
          'Match each 3CX extension to an AlgaPSA user, so that a call on that extension is shown to and recorded for that user. Extensions are matched by email where they can be.',
      })}
    >
      <SectionError id="threecx-extensions-error" error={error} />
      {!pbxConnected ? (
        <NotConnectedHint t={t} />
      ) : (
        <>
          <SettingsRow>
            <Button id="threecx-extensions-sync" variant="outline" size="sm" disabled={!canManage || busy || !state.pbx.capabilities.xapi || Boolean(usersBlock)} tooltipText={usersBlock ?? undefined} onClick={() => void sync()}>
              {t('integrations.telephony.providers.threecx.extensions.sync', { defaultValue: 'Sync from PBX' })}
            </Button>
          </SettingsRow>
          {usersBlock && (
            <p id="threecx-extensions-sync-disabled-reason" className="text-sm text-[rgb(var(--color-accent-600))]">{usersBlock}</p>
          )}
          <p id="threecx-extensions-synced-at" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.threecx.extensions.lastSync', { defaultValue: 'Last sync' })}: {formatWhen(state.extensionsSyncedAt)}
          </p>
          {state.extensions.length === 0 ? (
            state.extensionsSyncedAt ? (
              <p id="threecx-extensions-empty-synced" className="text-sm text-muted-foreground">
                {t('integrations.telephony.providers.threecx.extensions.emptyAfterSync', {
                  defaultValue: "3CX returned no enabled users; check the API app's permissions",
                })}
              </p>
            ) : (
              <p id="threecx-extensions-empty" className="text-sm text-muted-foreground">
                {t('integrations.telephony.providers.threecx.extensions.empty', { defaultValue: 'No extensions synced yet.' })}
              </p>
            )
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm" id="threecx-extensions-table">
                <thead>
                  <tr className="text-foreground/80">
                    <th className="py-1 pr-2">{t('integrations.telephony.providers.threecx.extensions.dn', { defaultValue: 'Extension' })}</th>
                    <th className="py-1 pr-2">{t('integrations.telephony.providers.threecx.extensions.pbxUser', { defaultValue: 'PBX user' })}</th>
                    <th className="py-1">{t('integrations.telephony.providers.threecx.extensions.algaUser', { defaultValue: 'AlgaPSA user' })}</th>
                  </tr>
                </thead>
                <tbody>
                  {state.extensions.map((row) => (
                    <tr
                      key={row.dn}
                      id={`threecx-extension-row-${row.dn}`}
                      className={row.userId ? '' : 'bg-[rgb(var(--badge-warning-bg))]'}
                    >
                      <td className="py-1 pr-2 font-medium text-foreground/80">{row.dn}</td>
                      <td className="py-1 pr-2">
                        {row.pbxDisplayName || '—'}
                        {row.pbxEmail ? <span className="block">{row.pbxEmail}</span> : null}
                      </td>
                      <td className="py-1">
                        <CustomSelect
                          id={`threecx-extension-user-${row.dn}`}
                          options={userOptions}
                          value={row.userId ?? ''}
                          disabled={!canManage || busy}
                          onValueChange={(value) => void setUser(row.dn, value)}
                        />
                        {row.mappedBy === 'auto' && (
                          <span className="block">{t('integrations.telephony.providers.threecx.extensions.auto', { defaultValue: 'matched by email' })}</span>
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

function CallHistorySection({ state, t, busy, canManage, pbxConnected, runBusy, error, setError, reload }: SectionProps & { pbxConnected: boolean }) {
  const [lookback, setLookback] = useState(String(state.cdr.lookbackDays));
  useEffect(() => setLookback(String(state.cdr.lookbackDays)), [state.cdr.lookbackDays]);

  const toggle = (enabled: boolean) =>
    runBusy(async () => {
      const days = Number(lookback);
      resultError(await setThreecxCallHistoryImport({ enabled, lookbackDays: Number.isFinite(days) ? days : undefined }), setError);
      await reload();
    });

  return (
    <SettingsSection
      id="threecx-cdr-section"
      title={t('integrations.telephony.providers.threecx.cdr.title', { defaultValue: 'Call history import' })}
      description={t('integrations.telephony.providers.threecx.cdr.help', {
        defaultValue:
          'Reads the PBX call log every hour and journals external calls that are not in the ledger yet.',
      })}
    >
      <SectionError id="threecx-cdr-error" error={error} />
      <SettingsSwitchField
        id="threecx-cdr-toggle"
        checked={state.cdr.enabled}
        disabled={!canManage || busy || !pbxConnected || !state.pbx.capabilities.xapi}
        onCheckedChange={(checked) => void toggle(checked)}
        label={t('integrations.telephony.providers.threecx.cdr.title', { defaultValue: 'Call history import' })}
      />
      {!pbxConnected ? (
        <NotConnectedHint t={t} />
      ) : (
        <>
          <SettingsField
            label={t('integrations.telephony.providers.threecx.cdr.lookback', { defaultValue: 'Days of history on the first run' })}
            htmlFor="threecx-cdr-lookback"
          >
            <NumericInput
              id="threecx-cdr-lookback"
              disabled={!canManage || busy || state.cdr.enabled}
              maxDecimals={0}
              min={1}
              max={365}
              value={textToNumber(lookback)}
              onChange={(value) => setLookback(numberToText(value))}
            />
          </SettingsField>
          <p id="threecx-cdr-last-run" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.threecx.cdr.lastRun', { defaultValue: 'Last run' })}: {formatWhen(state.cdr.lastRunAt)}
            {' · '}
            {t('integrations.telephony.providers.threecx.cdr.added', { defaultValue: 'Records added' })}: {state.cdr.lastRunAdded}
          </p>
        </>
      )}
    </SettingsSection>
  );
}

function PhonebookSection({ state, t, busy, canManage, pbxConnected, runBusy, error, setError, reload }: SectionProps & { pbxConnected: boolean }) {
  const scheduleOptions = [
    { value: 'daily', label: t('integrations.telephony.providers.threecx.phonebook.daily', { defaultValue: 'Daily' }) },
    { value: 'hourly', label: t('integrations.telephony.providers.threecx.phonebook.hourly', { defaultValue: 'Hourly' }) },
  ];

  const contactsBlock = capabilityBlock(
    state.pbx.capabilities.contacts,
    t,
    'integrations.telephony.providers.threecx.pbx.contactsBlocked',
    "The 3CX API app's role cannot manage contacts.",
  );

  const update = (enabled: boolean, schedule: 'daily' | 'hourly') =>
    runBusy(async () => {
      resultError(await setThreecxPhonebookSync({ enabled, schedule }), setError);
      await reload();
    });

  const push = () =>
    runBusy(async () => {
      resultError(await runThreecxPhonebookPush(), setError);
      await reload();
    });

  const importNow = () =>
    runBusy(async () => {
      resultError(await runThreecxPhonebookImport(), setError);
      await reload();
    });

  const counts = (value: ThreecxCardState['phonebook']['lastPushCounts']) =>
    value ? `${value.created}/${value.updated}/${value.deleted}/${value.imported}/${value.skipped}` : '—';

  return (
    <SettingsSection
      id="threecx-phonebook-section"
      title={t('integrations.telephony.providers.threecx.phonebook.title', { defaultValue: 'Phonebook sync' })}
      description={t('integrations.telephony.providers.threecx.phonebook.help', {
        defaultValue:
          'Pushes contacts with phone numbers to the 3CX company phonebook and adds numbers found only in the PBX to matching contacts.',
      })}
    >
      <SectionError id="threecx-phonebook-error" error={error} />
      <SettingsSwitchField
        id="threecx-phonebook-toggle"
        checked={state.phonebook.enabled}
        disabled={!canManage || busy || !pbxConnected || !state.pbx.capabilities.xapi}
        onCheckedChange={(checked) => void update(checked, state.phonebook.schedule)}
        label={t('integrations.telephony.providers.threecx.phonebook.title', { defaultValue: 'Phonebook sync' })}
      />
      {!pbxConnected ? (
        <NotConnectedHint t={t} />
      ) : (
        <>
          <SettingsField
            label={t('integrations.telephony.providers.threecx.phonebook.schedule', { defaultValue: 'Reconcile schedule' })}
            htmlFor="threecx-phonebook-schedule"
          >
            <CustomSelect
              id="threecx-phonebook-schedule"
              options={scheduleOptions}
              value={state.phonebook.schedule}
              disabled={!canManage || busy}
              onValueChange={(value) => void update(state.phonebook.enabled, value === 'hourly' ? 'hourly' : 'daily')}
            />
          </SettingsField>
          <SettingsRow>
            <Button id="threecx-phonebook-push" variant="outline" size="sm" disabled={!canManage || busy || !state.pbx.capabilities.xapi || Boolean(contactsBlock)} tooltipText={contactsBlock ?? undefined} onClick={() => void push()}>
              {t('integrations.telephony.providers.threecx.phonebook.pushNow', { defaultValue: 'Push now' })}
            </Button>
            <Button id="threecx-phonebook-import" variant="outline" size="sm" disabled={!canManage || busy || !state.pbx.capabilities.xapi || Boolean(contactsBlock)} tooltipText={contactsBlock ?? undefined} onClick={() => void importNow()}>
              {t('integrations.telephony.providers.threecx.phonebook.importNow', { defaultValue: 'Import now' })}
            </Button>
          </SettingsRow>
          {contactsBlock && (
            <p id="threecx-phonebook-push-disabled-reason" className="text-sm text-[rgb(var(--color-accent-600))]">{contactsBlock}</p>
          )}
          <p id="threecx-phonebook-last-push" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.threecx.phonebook.lastPush', { defaultValue: 'Last push' })}: {formatWhen(state.phonebook.lastPushAt)} ({counts(state.phonebook.lastPushCounts)})
          </p>
          <p id="threecx-phonebook-last-import" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.threecx.phonebook.lastImport', { defaultValue: 'Last import' })}: {formatWhen(state.phonebook.lastImportAt)} ({counts(state.phonebook.lastImportCounts)})
          </p>
          <p className="text-sm text-muted-foreground">{t('integrations.telephony.providers.threecx.phonebook.countsLegend', { defaultValue: 'Counts: created/updated/deleted/imported/skipped' })}</p>
          {state.phonebook.lastError && (
            <p id="threecx-phonebook-last-error" className="text-sm text-[rgb(var(--color-accent-600))]">{state.phonebook.lastError}</p>
          )}
        </>
      )}
    </SettingsSection>
  );
}

interface ContactQueueSectionProps {
  t: TFn;
  busy: boolean;
  canManage: boolean;
  runBusy: RunBusy;
  error: string | null;
  setError: (error: string | null) => void;
  initialPendingId: string | null;
}

type PendingItem = Extract<ThreecxContactQueueItem, { kind: 'pending' }>;
type UnmappedItem = Extract<ThreecxContactQueueItem, { kind: 'unmapped' }>;

function ContactQueueSection({ t, busy, canManage, runBusy, error, setError, initialPendingId }: ContactQueueSectionProps) {
  const [items, setItems] = useState<ThreecxContactQueueItem[]>([]);
  const [selection, setSelection] = useState<Record<string, string | null>>({});
  const [completing, setCompleting] = useState<PendingItem | null>(null);
  const [autoOpened, setAutoOpened] = useState(false);

  const loadQueue = useCallback(async () => {
    const queue = await listThreecxContactQueue();
    if (!queue.success) {
      setError(queue.error ?? null);
    }
    setItems(queue.items);
    setSelection((current) => {
      const next = { ...current };
      for (const item of queue.items) {
        const key = item.kind === 'pending' ? item.pendingId : item.contactId;
        if (!(key in next)) next[key] = item.suggestedClientId ?? null;
      }
      return next;
    });
  }, [setError]);

  useEffect(() => {
    if (canManage) void loadQueue();
  }, [canManage, loadQueue]);

  useEffect(() => {
    if (autoOpened || !initialPendingId) return;
    const match = items.find((item): item is PendingItem => item.kind === 'pending' && item.pendingId === initialPendingId);
    if (match) {
      setCompleting(match);
      setAutoOpened(true);
    }
  }, [autoOpened, initialPendingId, items]);

  const apply = (item: UnmappedItem, clientId: string | null) =>
    runBusy(async () => {
      resultError(await mapThreecxContactToClient({ contactId: item.contactId, clientId }), setError);
      await loadQueue();
    });

  const dismiss = (item: PendingItem) =>
    runBusy(async () => {
      resultError(await dismissThreecxPendingContact({ pendingId: item.pendingId }), setError);
      await loadQueue();
    });

  if (!canManage) return null;

  return (
    <SettingsSection
      id="threecx-contact-queue-section"
      title={t('integrations.telephony.providers.threecx.queue.title', { defaultValue: 'Contacts created from 3CX' })}
      description={t('integrations.telephony.providers.threecx.queue.description', {
        defaultValue:
          'Contacts added from the 3CX client that have no client or no email yet. Choose a client, complete the contact or dismiss it.',
      })}
    >
      <SectionError id="threecx-contact-queue-error" error={error} />
      {items.length === 0 ? (
        <p id="threecx-contact-queue-empty" className="text-sm text-muted-foreground">
          {t('integrations.telephony.providers.threecx.queue.empty', { defaultValue: 'Nothing waiting. Contacts created from the 3CX client without a matching client show up here.' })}
        </p>
      ) : (
        <ul className="divide-y text-sm" id="threecx-contact-queue-list">
          {items.map((item) => {
            const key = item.kind === 'pending' ? item.pendingId : item.contactId;
            return (
              <li key={key} id={`threecx-contact-queue-row-${key}`} className="space-y-2 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground/80">
                    {item.kind === 'pending' ? `${item.firstName} ${item.lastName}`.trim() || item.number : item.fullName}
                  </span>
                  {item.kind === 'pending' ? (
                    <Badge variant="warning">{t('integrations.telephony.providers.threecx.queue.pendingBadge', { defaultValue: 'needs email' })}</Badge>
                  ) : (
                    <Badge variant="secondary">{t('integrations.telephony.providers.threecx.queue.unmappedBadge', { defaultValue: 'no client' })}</Badge>
                  )}
                  <span>{item.kind === 'pending' ? item.number : item.email}</span>
                  {item.companyName && (
                    <span>
                      {t('integrations.telephony.providers.threecx.queue.company', { defaultValue: 'Company' })}: {item.companyName}
                    </span>
                  )}
                </div>
                {item.kind === 'unmapped' ? (
                  <SettingsRow>
                    <div>
                      <ClientPicker
                        id={`threecx-contact-queue-client-${key}`}
                        selectedClientId={selection[key] ?? null}
                        onSelect={(clientId) => setSelection((current) => ({ ...current, [key]: clientId }))}
                        placeholder={t('integrations.telephony.providers.threecx.queue.chooseClient', { defaultValue: 'Choose a client…' })}
                        disabled={busy}
                      />
                    </div>
                    <Button id={`threecx-contact-queue-apply-${key}`} size="sm" disabled={busy || !selection[key]} onClick={() => void apply(item, selection[key] ?? null)}>
                      {t('integrations.telephony.providers.threecx.queue.apply', { defaultValue: 'Apply' })}
                    </Button>
                    <Button id={`threecx-contact-queue-skip-${key}`} variant="ghost" size="sm" disabled={busy} onClick={() => void apply(item, null)}>
                      {t('integrations.telephony.providers.threecx.queue.leaveWithoutClient', { defaultValue: 'Leave without client' })}
                    </Button>
                  </SettingsRow>
                ) : (
                  <SettingsRow>
                    <Button id={`threecx-contact-queue-complete-${key}`} size="sm" disabled={busy} onClick={() => setCompleting(item)}>
                      {t('integrations.telephony.providers.threecx.queue.complete', { defaultValue: 'Complete' })}
                    </Button>
                    <Button id={`threecx-contact-queue-dismiss-${key}`} variant="ghost" size="sm" disabled={busy} onClick={() => void dismiss(item)}>
                      {t('integrations.telephony.providers.threecx.queue.dismiss', { defaultValue: 'Dismiss' })}
                    </Button>
                  </SettingsRow>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {completing && (
        <CompletePendingContactDialog
          item={completing}
          t={t}
          busy={busy}
          onClose={() => setCompleting(null)}
          onSubmit={(input) =>
            runBusy(async () => {
              const result = await completeThreecxPendingContact({ pendingId: completing.pendingId, ...input });
              if (!resultError(result, setError)) {
                setCompleting(null);
              }
              await loadQueue();
            })
          }
        />
      )}
    </SettingsSection>
  );
}

function CompletePendingContactDialog({
  item,
  t,
  busy,
  onClose,
  onSubmit,
}: {
  item: PendingItem;
  t: TFn;
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: { firstName: string; lastName: string; email: string; number: string; clientId: string | null }) => void;
}) {
  const [firstName, setFirstName] = useState(item.firstName);
  const [lastName, setLastName] = useState(item.lastName);
  const [email, setEmail] = useState('');
  const [number, setNumber] = useState(item.number);
  const [clientId, setClientId] = useState<string | null>(item.suggestedClientId ?? null);
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

  return (
    <Dialog
      id="threecx-complete-contact"
      isOpen
      onClose={onClose}
      title={t('integrations.telephony.providers.threecx.queue.completeTitle', { defaultValue: 'Complete contact from 3CX' })}
      footer={
        <FormActions
          id="threecx-integration-settings"
          form="threecx-integration-settings-form"
          mode="create"
          cancelId="threecx-complete-cancel"
          saveId="threecx-complete-save"
          onCancel={onClose}
          isSaving={busy}
        />
      }
    >
      <Form id="threecx-integration-settings-form" onSubmit={() => {
        if (busy) return;
        onSubmit({ firstName, lastName, email: email.trim(), number, clientId });
      }}>
      <DialogContent className="space-y-field">
        <FormField label={t('integrations.telephony.providers.threecx.queue.firstName', { defaultValue: 'First name' })}>
          <Input
          id="threecx-complete-first-name"
          value={firstName}
          onChange={(event) => setFirstName(event.target.value)}
        />
        </FormField>
        <FormField label={t('integrations.telephony.providers.threecx.queue.lastName', { defaultValue: 'Last name' })}>
          <Input
          id="threecx-complete-last-name"
          value={lastName}
          onChange={(event) => setLastName(event.target.value)}
        />
        </FormField>
        <FormField label={t('integrations.telephony.providers.threecx.queue.email', { defaultValue: 'Email' })} required error={emailValid ? null : t('common:messages.invalidEmail')}>
          <Input
          id="threecx-complete-email"
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        </FormField>
        <FormField label={t('integrations.telephony.providers.threecx.queue.number', { defaultValue: 'Phone number' })}>
          <Input
          id="threecx-complete-number"
          value={number}
          onChange={(event) => setNumber(event.target.value)}
        />
        </FormField>
        <FormField label={t('common:form.label.client', 'Client')}>
          <ClientPicker
            id="threecx-complete-client"
            selectedClientId={clientId}
            onSelect={setClientId}
            placeholder={t('integrations.telephony.providers.threecx.queue.chooseClient', { defaultValue: 'Choose a client…' })}
            disabled={busy}
          />
        </FormField>
      </DialogContent>
      </Form>
    </Dialog>
  );
}

/**
 * The 3CX settings page. Hidden unless the server reports the provider
 * available (edition + Pro tier). Beyond the CRM
 * template basics it hosts the PBX API sections: credentials, extension map,
 * call-history import, phonebook sync and the contact queue.
 */
export function ThreecxIntegrationSettings({ onChange }: { onChange?: () => Promise<void> }) {
  const { t } = useTranslation('msp/integrations');
  const searchParams = useSearchParams();
  const [state, setState] = useState<ThreecxCardState | null>(null);
  const [fullKey, setFullKey] = useState<string | null>(null);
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
      const next = await getThreecxCardState();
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
    const keys: ActionKey[] = ['overview', 'pbx', 'extensions', 'callHistory', 'phonebook', 'contactQueue'];
    return Object.fromEntries(
      keys.map((key) => [key, { runBusy: runBusyFor(key), setError: (message: string | null) => setActionError(key, message) }]),
    ) as Record<ActionKey, { runBusy: RunBusy; setError: (message: string | null) => void }>;
  }, [runBusyFor, setActionError]);
  const runBusy = sectionProps.overview.runBusy;
  const setError = sectionProps.overview.setError;

  // Availability is authoritative on the server. Do not briefly expose the
  // settings while that check is still in flight (or when it is denied).
  if (!state?.available) {
    return stateError ? <SectionError id="threecx-state-error" error={stateError} /> : null;
  }

  const canManage = Boolean(state?.canManage);
  const status = state?.status ?? 'not_configured';
  const isActive = status === 'active';
  const hasKey = Boolean(state?.keyLastFour);
  const templateStale = Boolean(state && state.templateVersion > 0 && state.templateVersion < state.currentTemplateVersion);
  const pbxConnected = state?.pbx.status === 'connected';

  const toggleEnabled = () =>
    runBusy(async () => {
      const result = await setTelephonyProviderEnabled({ provider: '3cx', enabled: !isActive });
      if (!resultError(result, setError) && result.apiKey) {
        setFullKey(result.apiKey);
      }
      await reload();
    });

  const toggleAutoTicket = (checked: boolean) =>
    runBusy(async () => {
      await setTelephonyAutoCreateTickets({ provider: '3cx', autoCreateTickets: checked });
      await reload();
    });

  const saveAutoTicketKinds = (directions: string[]) =>
    runBusy(async () => {
      resultError(await setTelephonyAutoTicketDirections({ provider: '3cx', directions }), setError);
      await reload();
    });

  const rotate = () =>
    runBusy(async () => {
      const result = await rotateThreecxApiKey();
      if (!resultError(result, setError) && result.apiKey) {
        setFullKey(result.apiKey);
      }
      await reload();
    });

  const download = () =>
    runBusy(async () => {
      const result = await downloadThreecxTemplate();
      if (!result.success || !result.xml) {
        setError(result.error ?? null);
        return;
      }
      if (typeof window !== 'undefined') {
        const blob = new Blob([result.xml], { type: result.contentType ?? 'application/xml' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = result.filename ?? 'algapsa-3cx.xml';
        anchor.click();
        URL.revokeObjectURL(url);
      }
      await reload();
    });

  const copy = (value: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
  };

  return (
    <div className="space-y-block" id="threecx-integration-settings">
      <SectionError id="threecx-state-error" error={stateError} />
      <SettingsSection
        id="threecx-overview-card"
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.telephony.providers.threecx.description', {
          defaultValue: 'Journal 3CX calls as interactions and recognise callers in the 3CX client through the CRM template.',
        })}
      >
        <SectionError id="threecx-overview-error" error={actionErrors.overview ?? null} />
        {!canManage && (
          <p id="threecx-permission-message" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.threecx.permission', {
              defaultValue: 'You need the system settings permission to manage the 3CX integration.',
            })}
          </p>
        )}

        <SettingsField
          label={t('integrations.telephony.providers.threecx.endpoint', { defaultValue: 'Endpoint base URL' })}
        >
          <div className="flex items-center gap-2">
            <code id="threecx-endpoint-url" className="truncate rounded bg-muted px-2 py-1 text-sm">
              {state?.endpointBaseUrl ?? ''}
            </code>
            <Button
              id="threecx-copy-endpoint"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => copy(state?.endpointBaseUrl ?? '')}
            >
              {t('integrations.telephony.providers.threecx.copy', { defaultValue: 'Copy' })}
            </Button>
          </div>
        </SettingsField>

        {hasKey && (
          <SettingsField label={t('integrations.telephony.providers.threecx.apiKey', { defaultValue: 'API key' })}>
            <div className="flex items-center gap-2">
              <code id="threecx-api-key-masked" className="rounded bg-muted px-2 py-1 text-sm">
                {`••••${state?.keyLastFour ?? ''}`}
              </code>
              <Button
                id="threecx-rotate-key"
                variant="outline"
                size="sm"
                disabled={!canManage || busy}
                onClick={() => void rotate()}
              >
                {t('integrations.telephony.providers.threecx.rotate', { defaultValue: 'Rotate' })}
              </Button>
            </div>
          </SettingsField>
        )}

        {fullKey && (
          <div className="space-y-1 rounded border border-[rgb(var(--color-primary-300))] p-2" id="threecx-full-key">
            <p className="text-sm font-medium">
              {t('integrations.telephony.providers.threecx.fullKeyWarning', {
                defaultValue: 'Copy this key now — it will not be shown again.',
              })}
            </p>
            <div className="flex items-center gap-2">
              <code id="threecx-full-key-value" className="truncate rounded bg-muted px-2 py-1 text-sm">{fullKey}</code>
              <Button id="threecx-copy-key" variant="outline" size="sm" onClick={() => copy(fullKey)}>
                {t('integrations.telephony.providers.threecx.copy', { defaultValue: 'Copy' })}
              </Button>
            </div>
          </div>
        )}

        <SettingsSwitchField
          id="threecx-auto-ticket-toggle"
          checked={Boolean(state?.autoCreateTickets)}
          disabled={!canManage || busy || !isActive}
          onCheckedChange={(checked) => void toggleAutoTicket(checked)}
          label={t('integrations.telephony.autoTicket', { defaultValue: 'Create a ticket automatically for matched calls' })}
        />

        {Boolean(state?.autoCreateTickets) && (
          <AutoTicketCallKinds
            idPrefix="threecx"
            directions={state?.autoTicketDirections ?? null}
            disabled={!canManage || busy || !isActive}
            onChange={(directions) => void saveAutoTicketKinds(directions)}
          />
        )}

        <SettingsRow>
          <Button
            id="threecx-download-template"
            variant="outline"
            size="sm"
            disabled={!canManage || busy}
            onClick={() => void download()}
          >
            {t('integrations.telephony.providers.threecx.download', { defaultValue: 'Download template' })}
          </Button>
        </SettingsRow>
        {templateStale && (
          <p id="threecx-template-stale" className="text-sm text-[rgb(var(--color-accent-600))]">
            {t('integrations.telephony.providers.threecx.templateStale', {
              defaultValue: 'A newer template is available. Download and re-upload it in the 3CX console.',
            })}
          </p>
        )}

        <SettingsRow>
          <Button
            id="threecx-enable-toggle"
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

      {isActive && state && (
        <>
          <PbxSection state={state} t={t} busy={busy} canManage={canManage} runBusy={sectionProps.pbx.runBusy} error={actionErrors.pbx ?? null} setError={sectionProps.pbx.setError} reload={reload} />
          <ExtensionsSection state={state} t={t} busy={busy} canManage={canManage} pbxConnected={pbxConnected} runBusy={sectionProps.extensions.runBusy} error={actionErrors.extensions ?? null} setError={sectionProps.extensions.setError} reload={reload} />
          <CallHistorySection state={state} t={t} busy={busy} canManage={canManage} pbxConnected={pbxConnected} runBusy={sectionProps.callHistory.runBusy} error={actionErrors.callHistory ?? null} setError={sectionProps.callHistory.setError} reload={reload} />
          <PhonebookSection state={state} t={t} busy={busy} canManage={canManage} pbxConnected={pbxConnected} runBusy={sectionProps.phonebook.runBusy} error={actionErrors.phonebook ?? null} setError={sectionProps.phonebook.setError} reload={reload} />
          {canManage && (
            <ContactQueueSection
              t={t}
              busy={busy}
              canManage={canManage}
              runBusy={sectionProps.contactQueue.runBusy}
              error={actionErrors.contactQueue ?? null}
              setError={sectionProps.contactQueue.setError}
              initialPendingId={searchParams?.get('threecxPending') ?? null}
            />
          )}
        </>
      )}

    </div>
  );
}

export default ThreecxIntegrationSettings;
