'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Switch } from '@alga-psa/ui/components/Switch';
import { DownloadCloud, RefreshCw } from 'lucide-react';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getHuduConnectionStatus } from '../../../../lib/actions/integrations/huduActions';
import type { HuduConnectionStatusData } from '../../../../lib/actions/integrations/huduActions';
import {
  importAllHuduClients,
  setHuduAutoSync,
  syncAllHuduClients,
} from '../../../../lib/actions/integrations/huduTenantSyncActions';
import type { HuduTenantSyncActionResult } from '../../../../lib/actions/integrations/huduTenantSyncActions';

const SYNCING_POLL_MS = 4000;

/** The run summary both the toast and the card report, and its phase counters. */
type HuduRunSummary = NonNullable<HuduConnectionStatusData['lastSync']>;
type HuduContactCounts = NonNullable<HuduRunSummary['contacts']>;
type HuduKbCounts = NonNullable<HuduRunSummary['kb']>;

// The EE tsconfig is non-strict, so `!result.success` alone does not narrow.
function isSyncFailure(
  result: HuduTenantSyncActionResult
): result is Extract<HuduTenantSyncActionResult, { success: false }> {
  return !result.success;
}

export default function HuduSyncAutomationManager() {
  const { t } = useTranslation('msp/integrations');
  const { toast } = useToast();

  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const [status, setStatus] = useState<HuduConnectionStatusData | null>(null);
  const [isImporting, startImport] = useTransition();
  const [isSyncing, startSync] = useTransition();
  const [isTogglingAuto, startToggle] = useTransition();
  const busy = isImporting || isSyncing || isTogglingAuto;

  const loadStatus = useCallback(async () => {
    const result = await getHuduConnectionStatus();
    if (result.success) {
      setStatus(result.data);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Poll while a tenant-wide run is in flight so the badge + last-run summary
  // converge without a manual refresh (RMM refreshes after; this also catches
  // background/auto runs that finish while the page is open).
  const runInFlight = status?.syncStatus === 'syncing';
  useEffect(() => {
    if (!runInFlight) return;
    const timer = setInterval(() => void loadStatus(), SYNCING_POLL_MS);
    return () => clearInterval(timer);
  }, [runInFlight, loadStatus]);

  const contactLine = useCallback(
    (contacts: HuduContactCounts) =>
      t('integrations.hudu.settings.sync.lastRunContacts', {
        defaultValue:
          'Contacts: {{created}} created · {{updated}} updated · {{pushed}} sent to Hudu · {{review}} to review · {{failed}} failed',
        created: contacts.created,
        updated: contacts.updated,
        pushed: contacts.pushedCreated + contacts.pushedUpdated,
        review: contacts.needsReview ?? 0,
        failed: contacts.failed,
      }),
    [t]
  );

  const kbLine = useCallback(
    (kb: HuduKbCounts) =>
      t('integrations.hudu.settings.sync.lastRunKb', {
        defaultValue:
          'Knowledge base: {{created}} imported · {{updated}} updated · {{pushed}} sent to Hudu · {{failed}} failed',
        created: kb.created,
        updated: kb.updated,
        pushed: kb.pushedCreated + kb.pushedUpdated,
        failed: kb.failed,
      }),
    [t]
  );

  /**
   * What the run did, phase by phase — the same sentences the card below
   * prints. "Sync all" runs the contact and KB phases too, so a toast carrying
   * only the asset counters claimed "0 created" over a run that had just
   * created 40 contacts, and disagreed with the card it sat on top of.
   *
   * A phase this run did NOT cover (a caller without `system_settings` update
   * gets an asset-scoped run) carries the previous run's counters forward for
   * the stored card, so `phases` decides what this toast may claim.
   */
  const summaryText = useCallback(
    (data: NonNullable<HuduTenantSyncActionResult & { success: true }>['data']) => {
      const lines = [
        t('integrations.hudu.settings.sync.summaryAssets', {
          defaultValue:
            'Assets: {{created}} created · {{updated}} updated · {{skipped}} skipped · {{failed}} failed',
          created: data.items_created,
          updated: data.items_updated,
          skipped: data.items_skipped,
          failed: data.items_failed,
        }),
      ];
      if (data.contacts && data.phases?.contacts !== false) lines.push(contactLine(data.contacts));
      if (data.kb && data.phases?.kb !== false) lines.push(kbLine(data.kb));
      return lines.join(' — ');
    },
    [t, contactLine, kbLine]
  );

  const handleImportAll = () => {
    startImport(async () => {
      const result = await importAllHuduClients();
      if (!mounted.current) return;
      if (isSyncFailure(result)) {
        toast({
          title: t('integrations.hudu.settings.sync.toastErrorTitle', { defaultValue: 'Hudu sync error' }),
          description: result.error,
          variant: 'destructive',
        });
      } else {
        toast({
          title: t('integrations.hudu.settings.sync.importDoneTitle', { defaultValue: 'Hudu import finished' }),
          description: summaryText(result.data),
        });
      }
      await loadStatus();
    });
  };

  const handleSyncAll = () => {
    startSync(async () => {
      const result = await syncAllHuduClients();
      if (!mounted.current) return;
      if (isSyncFailure(result)) {
        toast({
          title: t('integrations.hudu.settings.sync.toastErrorTitle', { defaultValue: 'Hudu sync error' }),
          description: result.error,
          variant: 'destructive',
        });
      } else {
        toast({
          title: t('integrations.hudu.settings.sync.syncDoneTitle', { defaultValue: 'Hudu sync finished' }),
          description: summaryText(result.data),
        });
      }
      await loadStatus();
    });
  };

  const handleToggleAutoSync = (enabled: boolean) => {
    startToggle(async () => {
      const result = await setHuduAutoSync({ enabled });
      if (!mounted.current) return;
      if (!result.success) {
        toast({
          title: t('integrations.hudu.settings.sync.toastErrorTitle', { defaultValue: 'Hudu sync error' }),
          // EE tsconfig doesn't narrow this discriminated union on `!success`.
          description: (result as { success: false; error: string }).error,
          variant: 'destructive',
        });
      }
      await loadStatus();
    });
  };

  const syncBadge = () => {
    switch (status?.syncStatus) {
      case 'syncing':
        return (
          <Badge id="hudu-sync-status-badge" variant="secondary">
            {t('integrations.hudu.settings.sync.status.syncing', { defaultValue: 'Running…' })}
          </Badge>
        );
      case 'completed':
        return (
          <Badge id="hudu-sync-status-badge" variant="success">
            {t('integrations.hudu.settings.sync.status.completed', { defaultValue: 'Completed' })}
          </Badge>
        );
      case 'error':
        return (
          <Badge id="hudu-sync-status-badge" variant="error">
            {t('integrations.hudu.settings.sync.status.error', { defaultValue: 'Error' })}
          </Badge>
        );
      default:
        return null;
    }
  };

  const lastRunText = (hasPhaseLines: boolean) => {
    const last = status?.lastSync;
    const at = status?.lastFullSyncAt;
    if (!last || !at) {
      // A contact/KB-only run leaves the asset phase (and last_full_sync_at)
      // untouched, so there is nothing to say about assets yet — the phase
      // lines below carry what did run. Claiming "no run yet" over them would
      // be false.
      return hasPhaseLines
        ? null
        : t('integrations.hudu.settings.sync.neverRun', { defaultValue: 'No tenant-wide run yet.' });
    }
    // These counters are the ASSET phase only. The contact and KB phases keep
    // their own counters (see lastPhaseText) so a run that created 40 contacts
    // is not reported as "0 created".
    return t('integrations.hudu.settings.sync.lastRunAssets', {
      defaultValue:
        'Last run {{at}} — assets: {{created}} created · {{updated}} updated · {{skipped}} skipped · {{failed}} failed',
      at: new Date(at).toLocaleString(),
      created: last.items_created,
      updated: last.items_updated,
      skipped: last.items_skipped,
      failed: last.items_failed,
    });
  };

  /** The Phase 3 phases, each present only when it actually ran. */
  const lastPhaseText = () => {
    const last = status?.lastSync;
    if (!last) return null;
    const lines: string[] = [];
    if (last.contacts) lines.push(contactLine(last.contacts));
    if (last.kb) lines.push(kbLine(last.kb));
    return lines.length > 0 ? lines : null;
  };

  const phaseLines = lastPhaseText();
  const assetLine = lastRunText(Boolean(phaseLines));

  return (
    <Card id="hudu-sync-automation">
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>
              {t('integrations.hudu.settings.sync.title', { defaultValue: 'Sync & automation' })}
            </CardTitle>
            <CardDescription>
              {/*
                These buttons run EVERY phase that is switched on, contacts and
                knowledge base included — and a phase whose direction sends to
                Hudu writes records there. Copy that promised an assets-only
                import had an admin pressing it without knowing that.
              */}
              {t('integrations.hudu.settings.sync.description', {
                defaultValue:
                  'Run every sync you have switched on — assets, plus the contact and knowledge-base syncs set up below — for all mapped clients at once, and keep them up to date automatically. Mapping a company or layout only configures the integration; assets appear only after an import. A sync whose direction sends to Hudu writes records in Hudu.',
              })}
            </CardDescription>
          </div>
          {syncBadge()}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {status?.syncStatus === 'error' && status.syncError && (
          <Alert id="hudu-sync-error" variant="destructive">
            <AlertDescription>{status.syncError}</AlertDescription>
          </Alert>
        )}

        {assetLine && (
          <p id="hudu-sync-last-run" className="text-sm text-muted-foreground">
            {assetLine}
          </p>
        )}
        {phaseLines?.map((line, index) => (
          <p
            key={line}
            id={`hudu-sync-last-run-phase-${index}`}
            className="text-sm text-muted-foreground"
          >
            {line}
          </p>
        ))}

        <div className="flex flex-wrap gap-2">
          <Button id="hudu-import-all-button" onClick={handleImportAll} disabled={busy || runInFlight}>
            <DownloadCloud className="mr-2 h-4 w-4" />
            {isImporting
              ? t('integrations.hudu.settings.sync.importing', { defaultValue: 'Importing…' })
              : t('integrations.hudu.settings.sync.importAll', { defaultValue: 'Import all mapped clients' })}
          </Button>
          <Button
            id="hudu-sync-all-button"
            variant="outline"
            onClick={handleSyncAll}
            disabled={busy || runInFlight}
          >
            <RefreshCw className="mr-2 h-4 w-4" />
            {isSyncing
              ? t('integrations.hudu.settings.sync.syncing2', { defaultValue: 'Syncing…' })
              : t('integrations.hudu.settings.sync.syncAll', { defaultValue: 'Sync all' })}
          </Button>
        </div>

        <div className="flex items-center justify-between rounded-md border p-3">
          <div>
            <p className="text-sm font-medium">
              {t('integrations.hudu.settings.sync.autoSyncLabel', { defaultValue: 'Daily auto-sync' })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('integrations.hudu.settings.sync.autoSyncHint', {
                defaultValue:
                  'Once a day, for every mapped client: import new assets, refresh existing ones, and run each sync you have switched on below — including the ones that write to Hudu.',
              })}
            </p>
          </div>
          <Switch
            id="hudu-auto-sync-toggle"
            checked={status?.autoSync.enabled === true}
            onCheckedChange={handleToggleAutoSync}
            disabled={isTogglingAuto}
          />
        </div>
      </CardContent>
    </Card>
  );
}
