'use client';

import React from 'react';
import { Activity, AlertTriangle, Clock, RefreshCw, ShieldAlert } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  AlgaPayOperationalAlert,
  AlgaPayStaffSyncHealth,
} from '../../../services/algapay/operationsReadModel';
import { formatAlgaPayTimestamp, formatDurationAge } from './algaPayFormatting';

export interface AlgaPaySyncHealthBannerProps {
  syncHealth: AlgaPayStaffSyncHealth;
  alerts: AlgaPayOperationalAlert[];
  canManageConnection: boolean;
  locale?: string;
  refreshing?: boolean;
  onRefresh?: () => void;
  onNavigateTab?: (tab: 'collections' | 'payouts' | 'review-queue' | 'connection') => void;
}

function healthBadgeVariant(syncHealth: AlgaPayStaffSyncHealth): BadgeVariant {
  if (syncHealth.repairRequired || syncHealth.writerFenced || syncHealth.unknownFinancialSchemaBlocked) {
    return 'error';
  }
  if (syncHealth.staleSync || syncHealth.connectionStatus === 'offline' || syncHealth.connectionStatus === 'restricted') {
    return 'warning';
  }
  if (syncHealth.usable) {
    return 'success';
  }
  return 'default-muted';
}

export function AlgaPaySyncHealthBanner({
  syncHealth,
  alerts,
  canManageConnection,
  locale,
  refreshing = false,
  onRefresh,
  onNavigateTab,
}: AlgaPaySyncHealthBannerProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing');
  const lastSyncFormatted = formatAlgaPayTimestamp(syncHealth.lastSyncAt, locale);
  const lastPollFormatted = formatAlgaPayTimestamp(syncHealth.lastPolledAt, locale);
  const nearestExpiryFormatted = formatAlgaPayTimestamp(syncHealth.nearestAuthorityExpiresAt, locale);

  const visibleAlerts = alerts.filter(
    (alert) => alert.targetTab !== 'connection' || canManageConnection || alert.kind === 'stale_sync' || alert.kind === 'repair_required',
  );

  return (
    <div id="algapay-operations-health-section" className="space-y-block">
      {visibleAlerts.length > 0 ? (
        <div id="algapay-operational-alerts" className="space-y-board-card">
          {visibleAlerts.map((alert) => {
            const canJump =
              Boolean(onNavigateTab) &&
              (alert.targetTab !== 'connection' || canManageConnection);
            return (
              <Alert
                key={alert.id}
                id={`algapay-alert-${alert.kind}`}
                variant={
                  alert.severity === 'error'
                    ? 'destructive'
                    : alert.severity === 'warning'
                      ? 'warning'
                      : 'info'
                }
              >
                <div className="flex flex-wrap items-start justify-between gap-toolbar">
                  <div className="space-y-title">
                    <AlertTitle className="flex items-center gap-toolbar text-sm">
                      {alert.severity === 'error' ? (
                        <ShieldAlert className="h-4 w-4 shrink-0" />
                      ) : (
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                      )}
                      <span>{alert.title}</span>
                    </AlertTitle>
                    <AlertDescription className="text-xs">
                      {alert.detail}
                      {alert.invoiceNumber ? ` (${alert.invoiceNumber}${alert.clientName ? ` · ${alert.clientName}` : ''})` : ''}
                    </AlertDescription>
                  </div>
                  {canJump ? (
                    <Button
                      id={`algapay-alert-action-${alert.kind}`}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onNavigateTab?.(alert.targetTab)}
                    >
                      {alert.targetTab === 'review-queue'
                        ? t('payments.alerts.openReviewQueue', { defaultValue: 'Open review queue' })
                        : alert.targetTab === 'payouts'
                          ? t('payments.alerts.viewPayouts', { defaultValue: 'View payouts' })
                          : alert.targetTab === 'connection'
                            ? t('payments.alerts.viewConnection', { defaultValue: 'Inspect connection' })
                            : t('payments.alerts.viewCollections', { defaultValue: 'View collections' })}
                    </Button>
                  ) : null}
                </div>
              </Alert>
            );
          })}
        </div>
      ) : null}

      <Card id="algapay-sync-health-card">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-toolbar">
          <div className="flex flex-wrap items-center gap-toolbar">
            <Activity className="h-4 w-4 text-[rgb(var(--color-text-600))]" />
            <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('payments.syncHealth.title', { defaultValue: 'AlgaPay sync health' })}
            </CardTitle>
            {syncHealth.merchantDisplayName ? (
              <span className="text-xs text-[rgb(var(--color-text-500))]">
                · {syncHealth.merchantDisplayName}
              </span>
            ) : null}
            <Badge
              id="algapay-sync-health-status-badge"
              variant={healthBadgeVariant(syncHealth)}
              size="sm"
            >
              {syncHealth.repairRequired
                ? t('payments.syncHealth.repairRequired', { defaultValue: 'Repair required' })
                : syncHealth.staleSync
                  ? t('payments.syncHealth.stale', { defaultValue: 'Stale sync' })
                  : syncHealth.usable
                    ? t('payments.syncHealth.healthy', { defaultValue: 'Healthy' })
                    : syncHealth.connectionStatus ??
                      t('payments.syncHealth.notConnected', { defaultValue: 'Not connected' })}
            </Badge>
          </div>
          {onRefresh ? (
            <Button
              id="algapay-operations-refresh-button"
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing
                ? t('payments.syncHealth.refreshing', { defaultValue: 'Refreshing...' })
                : t('payments.syncHealth.refresh', { defaultValue: 'Refresh' })}
            </Button>
          ) : null}
        </CardHeader>
        <CardContent>
          <div className="grid gap-block sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset">
              <div className="text-[11px] font-medium text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.lastSync', { defaultValue: 'Last sync / poll' })}
              </div>
              <div id="algapay-sync-last-sync" className="mt-title text-xs font-semibold text-[rgb(var(--color-text-900))]">
                {lastSyncFormatted ?? t('payments.syncHealth.never', { defaultValue: 'Never' })}
              </div>
              <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.lastPoll', { defaultValue: 'Polled:' })}{' '}
                {lastPollFormatted ?? '—'} ·{' '}
                {t('payments.syncHealth.sequence', { sequence: syncHealth.lastSequence, defaultValue: 'Seq #{{sequence}}' })}
              </div>
            </div>

            <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset">
              <div className="flex items-center gap-toolbar text-[11px] font-medium text-[rgb(var(--color-text-500))]">
                <Clock className="h-3 w-3" />
                <span>{t('payments.syncHealth.outboxQueue', { defaultValue: 'Outbox queue' })}</span>
              </div>
              <div id="algapay-sync-outbox-metrics" className="mt-title text-xs font-semibold text-[rgb(var(--color-text-900))]">
                {syncHealth.pendingCommands + syncHealth.inFlightCommands}{' '}
                {t('payments.syncHealth.queued', { defaultValue: 'queued' })} ·{' '}
                {syncHealth.parkedForCorrectionCommands}{' '}
                {t('payments.syncHealth.parked', { defaultValue: 'parked' })}
              </div>
              <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.oldestPending', { defaultValue: 'Oldest pending:' })}{' '}
                {formatDurationAge(syncHealth.oldestPendingCommandAgeMs)}
              </div>
            </div>

            <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset">
              <div className="text-[11px] font-medium text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.authorityExpiry', { defaultValue: 'Collection authority' })}
              </div>
              <div id="algapay-sync-authority-metrics" className="mt-title text-xs font-semibold text-[rgb(var(--color-text-900))]">
                {syncHealth.expiredAuthorityCount}{' '}
                {t('payments.syncHealth.expired', { defaultValue: 'expired' })} ·{' '}
                {syncHealth.expiringSoonAuthorityCount}{' '}
                {t('payments.syncHealth.expiringSoon', { defaultValue: 'expiring soon' })}
              </div>
              <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.nearestExpiry', { defaultValue: 'Next expiry:' })}{' '}
                {nearestExpiryFormatted ?? '—'}
              </div>
            </div>

            <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset">
              <div className="text-[11px] font-medium text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.stuckConfirmations', { defaultValue: 'Stuck confirmations' })}
              </div>
              <div id="algapay-sync-stuck-confirmations" className="mt-title text-xs font-semibold text-[rgb(var(--color-text-900))]">
                {syncHealth.stuckConfirmationCount}
              </div>
              <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.oldestStuck', { defaultValue: 'Oldest age:' })}{' '}
                {formatDurationAge(syncHealth.oldestStuckConfirmationAgeMs)}
              </div>
            </div>

            <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset">
              <div className="text-[11px] font-medium text-[rgb(var(--color-text-500))]">
                {t('payments.syncHealth.discrepancies', { defaultValue: 'Discrepancies' })}
              </div>
              <div id="algapay-sync-discrepancies" className="mt-title text-xs font-semibold text-[rgb(var(--color-text-900))]">
                {syncHealth.openReviewDiscrepancies}{' '}
                {t('payments.syncHealth.openReview', { defaultValue: 'open in review' })}
              </div>
              <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                {syncHealth.quarantinedEvents}{' '}
                {t('payments.syncHealth.quarantinedEvents', { defaultValue: 'quarantined events' })}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export default AlgaPaySyncHealthBanner;
