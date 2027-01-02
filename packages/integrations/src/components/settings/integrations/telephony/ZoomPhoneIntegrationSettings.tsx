'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { TELEPHONY_CONNECTION_CHANGED } from '@alga-psa/ui/components/CallLink';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getZoomPhoneCardState, saveZoomPhoneCredentials, testZoomPhoneConnection,
  setTelephonyAutoCreateTickets, setTelephonyProviderEnabled, setZoomPhoneVoicemailPolicy,
} from '../../../../actions/integrations/telephonyActions';

const fields = ['accountId', 'clientId', 'clientSecret', 'webhookSecret'] as const;
const scopes = ['list_users', 'list_call_logs', 'call_log', 'call', 'voicemail', 'call_recording', 'recording_transcript'];
const empty = { accountId: '', clientId: '', clientSecret: '', webhookSecret: '' };

export function ZoomPhoneIntegrationSettings({ canManage, onChange }: { canManage: boolean; onChange: () => Promise<void> }) {
  const { t } = useTranslation('msp/integrations');
  const label = (key: string) => t(`integrations.telephony.providers.zoomPhone.${key}`);
  const [state, setState] = useState<Awaited<ReturnType<typeof getZoomPhoneCardState>>>(null);
  const [input, setInput] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    const next = await getZoomPhoneCardState();
    if (!next) return setMessage('permission');
    setState(next);
    setInput({ ...empty, accountId: next.accountId, clientId: next.clientId });
  }, []);
  useEffect(() => {
    if (canManage) void load().catch(() => setMessage('requestFailed'));
  }, [load, canManage]);

  async function run(action: () => Promise<{ success: boolean; error?: string }>, notice = '', connectionChange = false) {
    setBusy(true);
    setMessage('');
    try {
      const result = await action();
      if (!result.success) {
        setMessage(['badCredentials', 'missingScopes', 'permission'].includes(result.error ?? '') ? result.error! : 'requestFailed');
        // A secret cleanup failure can occur after the status change commits.
        if (connectionChange && result.error === 'requestFailed') await Promise.all([load(), onChange()]);
      } else if (notice) {
        setMessage(notice);
      } else {
        await Promise.all([load(), onChange()]);
      }
    } catch {
      setMessage('requestFailed');
    } finally {
      if (connectionChange) window.dispatchEvent(new Event(TELEPHONY_CONNECTION_CHANGED));
      setBusy(false);
    }
  }

  if (!canManage) return <p>{label('permission')}</p>;
  if (!state) return message ? <p role="alert">{label(message)}</p> : null;
  const active = state.status === 'active';
  const eventUrl = new URL(state.eventUrl, window.location.origin).href;
  return (
    <SettingsSection
      id="zoom-phone-settings"
      title={t('integrations.setup.connection', { defaultValue: 'Connection' })}
      description={label('connectionDescription')}
    >
      {fields.map(field => {
        const secret = field === 'clientSecret' || field === 'webhookSecret';
        const saved = field === 'clientSecret' ? state.hasClientSecret : state.hasWebhookSecret;
        return (
          <SettingsField key={field} label={label(field)} htmlFor={`zoom-phone-${field}`}>
            <Input id={`zoom-phone-${field}`} disabled={busy}
              type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
              value={input[field]} placeholder={secret && active && saved ? '••••••••' : ''}
              onChange={e => { setInput({ ...input, [field]: e.target.value }); setMessage(''); }} />
          </SettingsField>
        );
      })}
      <SettingsField label={label('eventUrl')} htmlFor="zoom-phone-url">
        <div className="flex items-center gap-toolbar">
          <Input id="zoom-phone-url" containerClassName="flex-1" readOnly value={eventUrl} />
          <Button id="zoom-phone-copy" variant="outline" onClick={() => void run(async () => {
            await navigator.clipboard.writeText(eventUrl);
            return { success: true };
          }, 'copied')}>{label('copy')}</Button>
        </div>
      </SettingsField>
      <SettingsField label={label('scopes')}>
        <ul className="grid grid-cols-1 gap-fact font-identifier text-xs text-muted-foreground sm:grid-cols-2">
          {scopes.map(scope => <li key={scope}>phone:read:{scope}:admin</li>)}
        </ul>
      </SettingsField>
      <SettingsRow>
        <Button id="zoom-phone-save" disabled={busy} onClick={() => void run(() => saveZoomPhoneCredentials(input), '', true)}>
          {active ? t('common:actions.saveChanges') : label('connect')}
        </Button>
        <Button id="zoom-phone-test" variant="outline" disabled={busy}
          onClick={() => void run(() => testZoomPhoneConnection(input), 'passed')}>{label('test')}</Button>
        {(active || state.hasClientSecret || state.hasWebhookSecret) && <Button id="zoom-phone-disconnect" variant="outline" disabled={busy}
          onClick={() => void run(() => setTelephonyProviderEnabled({ provider: 'zoom-phone', enabled: false }), '', true)}>
          {label('disconnect')}
        </Button>}
      </SettingsRow>
      {message && <p role="status" id="zoom-phone-message" className="text-sm">{label(message)}</p>}
      <SettingsSwitchField id="zoom-phone-tickets" checked={state.autoCreateTickets}
        label={t('integrations.telephony.autoTicket')} disabled={!active || busy}
        onCheckedChange={autoCreateTickets => void run(() => setTelephonyAutoCreateTickets({ provider: 'zoom-phone', autoCreateTickets }))} />
      <SettingsSwitchField id="zoom-phone-voicemail" checked={state.voicemailCreateTickets}
        label={label('voicemail')} disabled={!active || busy}
        onCheckedChange={enabled => void run(() => setZoomPhoneVoicemailPolicy(enabled))} />
    </SettingsSection>
  );
}
