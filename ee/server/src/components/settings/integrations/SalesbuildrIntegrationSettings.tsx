'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Save, Unlink } from 'lucide-react';
import type { ColumnDefinition } from '@alga-psa/types';
import { SALESBUILDR_EVERY_RUN_PHASES, SALESBUILDR_PHASES, type SalesbuildrPhase } from '@alga-psa/ee-salesbuildr/lib/contracts';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  disconnectSalesbuildr,
  finishSalesbuildrSetup,
  getSalesbuildrStatus,
  retrySalesbuildrOpportunities,
  saveSalesbuildrConnectionAction,
  syncSalesbuildrNow,
  testSalesbuildrConnection,
  type SalesbuildrActionResult,
  type SalesbuildrStatus,
} from '../../../lib/actions/integrations/salesbuildrActions';
import { SalesbuildrMappingManager } from './salesbuildr/SalesbuildrMappingManager';
import { SalesbuildrOrdersTable } from './salesbuildr/SalesbuildrOrdersTable';
import { SalesbuildrSyncSettings } from './salesbuildr/SalesbuildrSyncSettings';
import { SalesbuildrWebhookCard } from './salesbuildr/SalesbuildrWebhookCard';

type PhaseRow = { phase: SalesbuildrPhase } & NonNullable<SalesbuildrStatus['results']['client']>;

/** While a run is going, or was just asked for, look again this often. */
const POLL_MS = 5000;
const AWAIT_RUN_MS = 90_000;

export default function SalesbuildrIntegrationSettings(): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const { formatDate } = useFormatters();
  const [status, setStatus] = useState<SalesbuildrStatus | null>(null);
  const [host, setHost] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'disconnect' | 'finish' | null>(null);
  const [awaitingRun, setAwaitingRun] = useState<{ since: string | null; until: number; follow: boolean } | null>(null);
  const [followed, setFollowed] = useState(0);
  const hostTouched = useRef(false);

  const describe = useCallback((result: { error: string; detail?: string }) => {
    const text = t(`integrations.salesbuildr.errors.${result.error}`);
    return result.detail ? `${text} (${result.detail})` : text;
  }, [t]);

  const load = useCallback(async () => {
    const result = await getSalesbuildrStatus();
    if (result.success === false) {
      setError(describe(result));
      return;
    }
    setStatus(result.data);
    if (!hostTouched.current) setHost(result.data.host ?? '');
  }, [describe]);

  useEffect(() => { void load().catch(() => setError(t('integrations.salesbuildr.errors.internal'))); }, [load, t]);

  const waiting = awaitingRun !== null && awaitingRun.since === (status?.lastSyncAt ?? null);
  const polling = Boolean(status?.running) || waiting;
  // The web app applies orders and decisions a moment after the run itself has ended.
  const following = awaitingRun !== null && (awaitingRun.follow || (status?.orders?.waiting ?? 0) > 0);
  useEffect(() => {
    if (!polling && !following) return undefined;
    const timer = setTimeout(() => {
      if (awaitingRun && Date.now() > awaitingRun.until) setAwaitingRun(null);
      // A missed poll is not worth an error; the next one answers.
      void load().then(() => { if (following) setFollowed((value) => value + 1); }).catch(() => undefined);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [polling, following, status, awaitingRun, load]);

  const followRun = useCallback(async () => {
    setAwaitingRun({ since: status?.lastSyncAt ?? null, until: Date.now() + AWAIT_RUN_MS, follow: true });
    await load();
  }, [status?.lastSyncAt, load]);

  async function perform<R>(work: () => Promise<SalesbuildrActionResult<R>>, success: string | ((data: R) => string), startsRun = false): Promise<boolean> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await work();
      if (result.success === false) {
        setError(describe(result));
        return false;
      }
      setMessage(typeof success === 'function' ? success(result.data) : success);
      if (startsRun) setAwaitingRun({ since: status?.lastSyncAt ?? null, until: Date.now() + AWAIT_RUN_MS, follow: false });
      await load();
      return true;
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveConnection() {
    const saved = await perform(
      () => saveSalesbuildrConnectionAction({ host, apiKey: apiKey || undefined }),
      ({ turnedOff }) => t(turnedOff ? 'integrations.salesbuildr.connection.savedMoved' : 'integrations.salesbuildr.connection.saved'),
    );
    if (saved) {
      setApiKey('');
      hostTouched.current = false;
    }
  }

  const when = (value: string) => formatDate(value, { dateStyle: 'medium', timeStyle: 'short', timeZone: status?.timeZone });

  if (!status) {
    return error
      ? <Alert variant="destructive" id="salesbuildr-load-error"><AlertDescription>{error}</AlertDescription></Alert>
      : <p className="py-6 text-center text-sm text-muted-foreground">{t('integrations.salesbuildr.loading')}</p>;
  }

  const phaseRows: PhaseRow[] = SALESBUILDR_PHASES.flatMap((phase) => {
    const result = status.results[phase];
    // Skipped on every run means the feature behind it is off.
    return result && !(result.outcome === 'skipped' && SALESBUILDR_EVERY_RUN_PHASES.includes(phase)) ? [{ phase, ...result }] : [];
  });
  const refreshKey = `${status.lastSyncAt ?? ''}:${followed}`;
  const undecided = status.settings?.opportunities.enabled ? status.counts?.opportunity.review ?? 0 : 0;
  const phaseColumns: ColumnDefinition<PhaseRow>[] = [
    {
      title: t('integrations.salesbuildr.status.columns.type'), dataIndex: 'phase', sortable: false,
      render: (_value, row) => t(`integrations.salesbuildr.phases.${row.phase}`),
    },
    {
      title: t('integrations.salesbuildr.status.columns.result'), dataIndex: 'outcome', keep: 1, sortable: false,
      render: (_value, row) => (
        <Badge variant={row.outcome === 'failed' ? 'error' : row.outcome === 'ok' ? 'success' : 'secondary'}>
          {t(`integrations.salesbuildr.status.outcomes.${row.outcome}`)}
        </Badge>
      ),
    },
    { title: t('integrations.salesbuildr.status.columns.checked'), dataIndex: 'checked', keep: 5, sortable: false },
    { title: t('integrations.salesbuildr.status.columns.sent'), dataIndex: 'pushed', keep: 3, sortable: false },
    {
      title: t('integrations.salesbuildr.status.columns.attention'), dataIndex: 'failed', keep: 2, sortable: false,
      render: (_value, row) => row.failed + row.issues,
    },
    { title: t('integrations.salesbuildr.status.columns.conflicts'), dataIndex: 'conflicts', keep: 4, sortable: false, render: (_value, row) => row.conflicts ?? 0 },
    { title: t('integrations.salesbuildr.status.columns.finished'), dataIndex: 'at', keep: 6, sortable: false, render: (_value, row) => when(row.at) },
  ];

  return (
    <div className="space-y-6" id="salesbuildr-integration">
      <Card id="salesbuildr-connection-card">
        <CardHeader>
          <div className="flex items-center justify-between gap-4">
            <div>
              <CardTitle>{t('integrations.salesbuildr.title')}</CardTitle>
              <CardDescription>{t('integrations.salesbuildr.description')}</CardDescription>
            </div>
            <Badge id="salesbuildr-connection-state" variant={status.isActive ? 'success' : 'secondary'}>
              {t(`integrations.salesbuildr.connection.${status.isActive ? 'active' : 'inactive'}`)}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && <Alert variant="destructive" id="salesbuildr-error"><AlertDescription>{error}</AlertDescription></Alert>}
          {message && <Alert variant="success" id="salesbuildr-message"><AlertDescription>{message}</AlertDescription></Alert>}
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="salesbuildr-host">{t('integrations.salesbuildr.connection.host')}</Label>
              <Input
                id="salesbuildr-host"
                value={host}
                placeholder="https://yourcompany.salesbuildr.com"
                onChange={(event) => { hostTouched.current = true; setHost(event.target.value); }}
              />
              <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.connection.hostHelp')}</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="salesbuildr-api-key">{t('integrations.salesbuildr.connection.apiKey')}</Label>
              <Input
                id="salesbuildr-api-key"
                type="password"
                autoComplete="off"
                value={apiKey}
                placeholder={status.hasApiKey ? t('integrations.salesbuildr.connection.apiKeyStored') : ''}
                onChange={(event) => setApiKey(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.connection.apiKeyHelp')}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button id="salesbuildr-save-connection" onClick={() => void saveConnection()} disabled={busy || !host.trim()}>
              <Save className="mr-2 h-4 w-4" />{t('common:actions.save', { defaultValue: 'Save' })}
            </Button>
            <Button
              id="salesbuildr-test-connection"
              variant="outline"
              disabled={busy || !status.configured || !status.hasApiKey}
              onClick={() => void perform(() => testSalesbuildrConnection(), t('integrations.salesbuildr.connection.tested'), true)}
            >
              {t('integrations.salesbuildr.connection.test')}
            </Button>
            {status.configured && (status.isActive || status.hasApiKey) && (
              <Button id="salesbuildr-disconnect" variant="outline" disabled={busy} onClick={() => setConfirm('disconnect')}>
                <Unlink className="mr-2 h-4 w-4" />{t('integrations.salesbuildr.connection.disconnect')}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {status.isActive && (
        <Card id="salesbuildr-status-card">
          <CardHeader>
            <div className="flex items-center justify-between gap-4">
              <div>
                <CardTitle>{t('integrations.salesbuildr.status.title')}</CardTitle>
                <CardDescription id="salesbuildr-last-run">
                  {polling
                    ? t('integrations.salesbuildr.status.running')
                    : status.lastSyncAt
                      ? t('integrations.salesbuildr.status.lastRun', {
                        time: when(status.lastSyncAt),
                        result: t(`integrations.salesbuildr.status.states.${status.syncStatus}`),
                      })
                      : t('integrations.salesbuildr.status.never')}
                </CardDescription>
              </div>
              <Button
                id="salesbuildr-sync-now"
                variant="outline"
                disabled={busy || polling}
                onClick={() => void perform(() => syncSalesbuildrNow(), t('integrations.salesbuildr.status.queued'), true)}
              >
                <RefreshCw className={`mr-2 h-4 w-4 ${polling ? 'animate-spin' : ''}`} />{t('integrations.salesbuildr.status.syncNow')}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {status.syncError && status.syncStatus === 'failed' && (
              <Alert variant="destructive" id="salesbuildr-sync-error">
                <AlertDescription>{t(`integrations.salesbuildr.errors.${status.syncError}`)}</AlertDescription>
              </Alert>
            )}
            {status.syncStatus === 'partial' && !polling && (
              <Alert variant="info" id="salesbuildr-sync-partial"><AlertDescription>{t('integrations.salesbuildr.status.partialHelp')}</AlertDescription></Alert>
            )}
            {!status.setupCompleted && (
              <Alert variant="warning" id="salesbuildr-setup-notice">
                <AlertDescription>
                  <div className="space-y-3">
                    <p>{t('integrations.salesbuildr.setup.help')}</p>
                    <Button
                      id="salesbuildr-finish-setup"
                      disabled={busy || polling || status.results.client?.outcome !== 'ok'}
                      onClick={() => setConfirm('finish')}
                    >
                      {t('integrations.salesbuildr.setup.finish')}
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}
            {undecided > 0 && (
              <Alert variant="warning" id="salesbuildr-review-notice">
                <AlertDescription>{t('integrations.salesbuildr.status.opportunitiesToReview', { opportunities: undecided })}</AlertDescription>
              </Alert>
            )}
            {status.stuckOpportunities.total > 0 && (
              <Alert variant="warning" id="salesbuildr-stuck-opportunities">
                <AlertDescription>
                  <div className="space-y-3">
                    <p>{t('integrations.salesbuildr.status.opportunitiesStuck', { opportunities: status.stuckOpportunities.total })}</p>
                    {status.stuckOpportunities.names.length > 0 && <p>{status.stuckOpportunities.names.join(' · ')}</p>}
                    <Button
                      id="salesbuildr-retry-opportunities"
                      variant="outline"
                      size="sm"
                      disabled={busy || polling}
                      onClick={() => void perform(() => retrySalesbuildrOpportunities(), t('integrations.salesbuildr.status.queued'), true)}
                    >
                      {t('integrations.salesbuildr.records.actions.retry')}
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}
            {phaseRows.length > 0 && <DataTable id="salesbuildr-phase-results" data={phaseRows} columns={phaseColumns} pagination={false} />}
          </CardContent>
        </Card>
      )}

      {status.isActive && status.settings && (
        <SalesbuildrSyncSettings status={status} describeError={describe} onSaved={load} />
      )}
      {status.isActive && <SalesbuildrWebhookCard webhook={status.webhook} describeError={describe} formatTime={when} onChanged={load} />}
      {status.isActive && status.orders && (status.settings?.intake.enabled || status.orders.imported + status.orders.attention + status.orders.waiting > 0) && (
        <SalesbuildrOrdersTable
          summary={status.orders} refreshKey={refreshKey} describeError={describe} formatTime={when} onChanged={load} onRunRequested={followRun}
        />
      )}
      {status.isActive && (
        <SalesbuildrMappingManager
          counts={status.counts}
          showOpportunities={status.canSeeOpportunities && (status.settings?.opportunities.enabled ?? false)}
          refreshKey={refreshKey}
          describeError={describe}
          formatTime={when}
          onChanged={load}
          onRunRequested={followRun}
        />
      )}

      <ConfirmationDialog
        id="salesbuildr-disconnect-dialog"
        isOpen={confirm === 'disconnect'}
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          setConfirm(null);
          await perform(() => disconnectSalesbuildr(), t('integrations.salesbuildr.connection.disconnected'));
        }}
        title={t('integrations.salesbuildr.connection.disconnectTitle')}
        message={t('integrations.salesbuildr.connection.disconnectMessage')}
        confirmLabel={t('integrations.salesbuildr.connection.disconnect')}
        cancelLabel={t('common:actions.cancel', { defaultValue: 'Cancel' })}
      />
      <ConfirmationDialog
        id="salesbuildr-finish-dialog"
        isOpen={confirm === 'finish'}
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          setConfirm(null);
          await perform(() => finishSalesbuildrSetup(), t('integrations.salesbuildr.setup.finished'), true);
        }}
        title={t('integrations.salesbuildr.setup.finishTitle')}
        message={t('integrations.salesbuildr.setup.finishMessage', {
          create: (status.counts?.client.pending ?? 0) + (status.counts?.service.pending ?? 0),
          review: (status.counts?.client.review ?? 0) + (status.counts?.service.review ?? 0),
        })}
        confirmLabel={t('integrations.salesbuildr.setup.finish')}
        cancelLabel={t('common:actions.cancel', { defaultValue: 'Cancel' })}
      />
    </div>
  );
}
