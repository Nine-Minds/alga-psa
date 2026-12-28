'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { TELEPHONY_CONNECTION_CHANGED } from '@alga-psa/ui/components/CallLink';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getZoomPhoneCardState, saveZoomPhoneCredentials, testZoomPhoneConnection,
  setTelephonyAutoCreateTickets, setTelephonyProviderEnabled, setZoomPhoneVoicemailPolicy,
} from '../../../../actions/integrations/telephonyActions';
import { TelephonyStatusBadge } from './TelephonyStatusBadge';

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
    <Card id="zoom-phone-settings">
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle>{label('heading')}</CardTitle>
          <TelephonyStatusBadge status={state.status} />
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          {fields.map(field => {
            const secret = field === 'clientSecret' || field === 'webhookSecret';
            const saved = field === 'clientSecret' ? state.hasClientSecret : state.hasWebhookSecret;
            return <Input key={field} id={`zoom-phone-${field}`} label={label(field)} disabled={busy}
              type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
              value={input[field]} placeholder={secret && active && saved ? '••••••••' : ''}
              onChange={e => { setInput({ ...input, [field]: e.target.value }); setMessage(''); }} />;
          })}
        </div>
        <div className="flex items-end gap-2">
          <Input id="zoom-phone-url" containerClassName="flex-1" label={label('eventUrl')} readOnly value={eventUrl} />
          <Button id="zoom-phone-copy" variant="outline" onClick={() => void run(async () => {
            await navigator.clipboard.writeText(eventUrl);
            return { success: true };
          }, 'copied')}>{label('copy')}</Button>
        </div>
        <div className="space-y-1 text-sm">
          <p className="font-medium">{label('scopes')}</p>
          <ul className="grid gap-1 font-mono text-xs text-muted-foreground sm:grid-cols-2">
            {scopes.map(scope => <li key={scope}>phone:read:{scope}:admin</li>)}
          </ul>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button id="zoom-phone-save" disabled={busy} onClick={() => void run(() => saveZoomPhoneCredentials(input), '', true)}>
            {active ? t('common:actions.saveChanges') : label('connect')}
          </Button>
          <Button id="zoom-phone-test" variant="outline" disabled={busy}
            onClick={() => void run(() => testZoomPhoneConnection(input), 'passed')}>{label('test')}</Button>
          {(active || state.hasClientSecret || state.hasWebhookSecret) && <Button id="zoom-phone-disconnect" variant="outline" disabled={busy}
            onClick={() => void run(() => setTelephonyProviderEnabled({ provider: 'zoom-phone', enabled: false }), '', true)}>
            {label('disconnect')}
          </Button>}
        </div>
        {message && <p role="status" id="zoom-phone-message">{label(message)}</p>}
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="zoom-phone-tickets">{t('integrations.telephony.autoTicket')}</label>
          <Switch id="zoom-phone-tickets" checked={state.autoCreateTickets} disabled={!active || busy}
            onCheckedChange={autoCreateTickets => void run(() => setTelephonyAutoCreateTickets({ provider: 'zoom-phone', autoCreateTickets }))} />
        </div>
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="zoom-phone-voicemail">{label('voicemail')}</label>
          <Switch id="zoom-phone-voicemail" checked={state.voicemailCreateTickets} disabled={!active || busy}
            onCheckedChange={enabled => void run(() => setZoomPhoneVoicemailPolicy(enabled))} />
        </div>
      </CardContent>
    </Card>
  );
}
