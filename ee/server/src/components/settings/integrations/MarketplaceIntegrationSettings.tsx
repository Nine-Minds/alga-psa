'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { TFunction } from 'i18next';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  Plus,
  RefreshCw,
  ShieldCheck,
  Store,
  XCircle,
} from 'lucide-react';
import type {
  MarketplaceConnectionHealthView,
  MarketplaceProviderCapabilities,
  MarketplaceSourceHealthView,
  MarketplaceSourceInspectionDetail,
  MarketplaceSyncHealthOverview,
} from '@enterprise/lib/integrations/marketplace';

interface SyncHealthApiResponse {
  success: boolean;
  data?: MarketplaceSyncHealthOverview & {
    permissions?: { canRead: boolean; canUpdate: boolean };
  };
  error?: string;
}

interface InspectionApiResponse {
  success: boolean;
  data?: MarketplaceSourceInspectionDetail & {
    permissions?: { canRead: boolean; canUpdate: boolean };
  };
  error?: string;
}

function formatDecimalAmount(
  amount: string | null,
  currencyCode: string | null,
  locale: string
): string {
  if (!amount) return '—';
  const numeric = Number(amount);
  if (!Number.isFinite(numeric)) return currencyCode ? `${amount} ${currencyCode}` : amount;
  if (currencyCode) {
    try {
      return new Intl.NumberFormat(locale || 'en', {
        style: 'currency',
        currency: currencyCode,
        maximumFractionDigits: 4,
      }).format(numeric);
    } catch {
      return `${numeric} ${currencyCode}`;
    }
  }
  return String(numeric);
}

function getCoverageBadgeVariant(
  coverage: MarketplaceSourceHealthView['coverageStatus']
): 'success' | 'warning' | 'default-muted' {
  if (coverage === 'complete') return 'success';
  if (coverage === 'partial') return 'warning';
  return 'default-muted';
}

function getRunStatusBadgeVariant(
  status: string | null | undefined
): 'success' | 'error' | 'warning' | 'info' | 'default-muted' {
  if (status === 'completed') return 'success';
  if (status === 'running') return 'info';
  if (
    status === 'failed_retryable' ||
    status === 'failed_auth' ||
    status === 'failed_validation' ||
    status === 'failed_conflict' ||
    status === 'interrupted'
  ) {
    return 'error';
  }
  return 'default-muted';
}

function getConnectionStatusBadgeVariant(
  status: MarketplaceConnectionHealthView['status']
): 'success' | 'error' | 'warning' | 'default-muted' {
  if (status === 'active') return 'success';
  if (status === 'error') return 'error';
  if (status === 'pending_setup') return 'warning';
  return 'default-muted';
}

// Stored codes stay untouched; an unknown code is shown as it is.
function connectionStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'active':
      return t('integrations.marketplace.connectionStatus.active', { defaultValue: 'Active' });
    case 'disabled':
      return t('integrations.marketplace.connectionStatus.disabled', { defaultValue: 'Disabled' });
    case 'error':
      return t('integrations.marketplace.connectionStatus.error', { defaultValue: 'Error' });
    case 'pending_setup':
      return t('integrations.marketplace.connectionStatus.pending_setup', {
        defaultValue: 'Pending setup',
      });
    default:
      return value;
  }
}

function runStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'running':
      return t('integrations.marketplace.runStatus.running', { defaultValue: 'Running' });
    case 'completed':
      return t('integrations.marketplace.runStatus.completed', { defaultValue: 'Completed' });
    case 'failed_retryable':
      return t('integrations.marketplace.runStatus.failed_retryable', {
        defaultValue: 'Failed (retryable)',
      });
    case 'failed_auth':
      return t('integrations.marketplace.runStatus.failed_auth', {
        defaultValue: 'Failed (authentication)',
      });
    case 'failed_validation':
      return t('integrations.marketplace.runStatus.failed_validation', {
        defaultValue: 'Failed (validation)',
      });
    case 'failed_conflict':
      return t('integrations.marketplace.runStatus.failed_conflict', {
        defaultValue: 'Failed (conflict)',
      });
    case 'interrupted':
      return t('integrations.marketplace.runStatus.interrupted', { defaultValue: 'Interrupted' });
    default:
      return value;
  }
}

function coverageStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'complete':
      return t('integrations.marketplace.coverageStatus.complete', { defaultValue: 'Complete' });
    case 'partial':
      return t('integrations.marketplace.coverageStatus.partial', { defaultValue: 'Partial' });
    case 'unknown':
      return t('integrations.marketplace.coverageStatus.unknown', { defaultValue: 'Unknown' });
    case 'none':
      return t('integrations.marketplace.coverageStatus.none', { defaultValue: 'None' });
    default:
      return value;
  }
}

function pageStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'staged':
      return t('integrations.marketplace.pageStatus.staged', { defaultValue: 'Staged' });
    case 'committed':
      return t('integrations.marketplace.pageStatus.committed', { defaultValue: 'Committed' });
    case 'aborted':
      return t('integrations.marketplace.pageStatus.aborted', { defaultValue: 'Aborted' });
    default:
      return value;
  }
}

function readerKindLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'procurement':
      return t('integrations.marketplace.readerKinds.procurement', { defaultValue: 'Procurement' });
    case 'consumption':
      return t('integrations.marketplace.readerKinds.consumption', { defaultValue: 'Consumption' });
    default:
      return value;
  }
}

function feedModeLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'snapshot':
      return t('integrations.marketplace.feedModes.snapshot', { defaultValue: 'Snapshot' });
    case 'delta':
      return t('integrations.marketplace.feedModes.delta', { defaultValue: 'Delta' });
    default:
      return value;
  }
}

function stalenessReasonLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'connection_inactive':
      return t('integrations.marketplace.stalenessReasons.connection_inactive', {
        defaultValue: 'Connection inactive',
      });
    case 'source_inactive':
      return t('integrations.marketplace.stalenessReasons.source_inactive', {
        defaultValue: 'Source inactive',
      });
    case 'never_completed_authoritatively':
      return t('integrations.marketplace.stalenessReasons.never_completed_authoritatively', {
        defaultValue: 'Never fully synced',
      });
    case 'stale_window_exceeded':
      return t('integrations.marketplace.stalenessReasons.stale_window_exceeded', {
        defaultValue: 'Not synced within the allowed time',
      });
    case 'explicit_stale_observation':
      return t('integrations.marketplace.stalenessReasons.explicit_stale_observation', {
        defaultValue: 'Marked as stale by the provider',
      });
    default:
      return value;
  }
}

function valueStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'present':
      return t('integrations.marketplace.valueStatus.present', { defaultValue: 'Present' });
    case 'explicit_zero':
      return t('integrations.marketplace.valueStatus.explicitZero', { defaultValue: 'Explicit zero' });
    case 'missing':
      return t('integrations.marketplace.valueStatus.missing', { defaultValue: 'Missing' });
    case 'unsupported':
      return t('integrations.marketplace.valueStatus.unsupported', { defaultValue: 'Unsupported' });
    case 'stale':
      return t('integrations.marketplace.valueStatus.stale', { defaultValue: 'Stale' });
    case 'removed':
      return t('integrations.marketplace.valueStatus.removed', { defaultValue: 'Removed' });
    default:
      return value;
  }
}

function entityFamilyLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'offer':
      return t('integrations.marketplace.entityFamilies.offer', { defaultValue: 'Offer' });
    case 'subscription_term':
      return t('integrations.marketplace.entityFamilies.subscription_term', {
        defaultValue: 'Subscription term',
      });
    case 'pool':
      return t('integrations.marketplace.entityFamilies.pool', { defaultValue: 'Pool' });
    case 'assignment':
      return t('integrations.marketplace.entityFamilies.assignment', { defaultValue: 'Assignment' });
    case 'statement':
      return t('integrations.marketplace.entityFamilies.statement', { defaultValue: 'Statement' });
    default:
      return value;
  }
}

function quantityAuthorityLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'cost_only':
      return t('integrations.marketplace.quantityAuthority.cost_only', { defaultValue: 'Cost only' });
    case 'contracted':
      return t('integrations.marketplace.quantityAuthority.contracted', { defaultValue: 'Contracted' });
    case 'procured':
      return t('integrations.marketplace.quantityAuthority.procured', { defaultValue: 'Procured' });
    case 'assigned':
      return t('integrations.marketplace.quantityAuthority.assigned', { defaultValue: 'Assigned' });
    default:
      return value;
  }
}

function dateBasisLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'source_effective':
      return t('integrations.marketplace.dateBasis.source_effective', {
        defaultValue: 'Effective date from source',
      });
    case 'first_observed':
      return t('integrations.marketplace.dateBasis.first_observed', { defaultValue: 'First observed' });
    default:
      return value;
  }
}

const MarketplaceIntegrationSettings: React.FC = () => {
  const { t } = useTranslation('msp/settings');
  const { locale, formatDate, formatCalendarDate } = useFormatters();

  const formatDateTime = (value: string | null | undefined, fallback: string): string => {
    if (!value) return fallback;
    return Number.isNaN(Date.parse(value))
      ? value
      : formatDate(value, { dateStyle: 'medium', timeStyle: 'short' });
  };
  // Window bounds are stored as midnight UTC and name a day, so they must not shift with the viewer.
  const formatWindowRange = (start: string | null, end: string | null, fallback: string): string => {
    if (!start && !end) return fallback;
    const formatDay = (iso: string | null) => {
      if (!iso) return '—';
      return Number.isNaN(Date.parse(iso)) ? iso : formatCalendarDate(iso);
    };
    return `${formatDay(start)} – ${formatDay(end)}`;
  };
  const searchParams = useSearchParams();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [overview, setOverview] = useState<MarketplaceSyncHealthOverview | null>(null);
  const [canUpdate, setCanUpdate] = useState(false);

  // Connection setup dialog
  const [setupOpen, setSetupOpen] = useState(false);
  const [selectedProviderKey, setSelectedProviderKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [secretRefs, setSecretRefs] = useState<Record<string, string>>({});
  const [initialAccountScope, setInitialAccountScope] = useState('');
  const [initialNamespace, setInitialNamespace] = useState('');
  const [initialStreamKey, setInitialStreamKey] = useState('');
  const [submittingSetup, setSubmittingSetup] = useState(false);

  // Add source dialog
  const [addSourceConnection, setAddSourceConnection] =
    useState<MarketplaceConnectionHealthView | null>(null);
  const [newSourceAccountScope, setNewSourceAccountScope] = useState('');
  const [newSourceNamespace, setNewSourceNamespace] = useState('');
  const [newSourceStreamKey, setNewSourceStreamKey] = useState('');
  const [submittingSource, setSubmittingSource] = useState(false);

  // Source inspection drill-down
  const [inspectedTarget, setInspectedTarget] = useState<{
    connectionId: string;
    sourceId: string;
    runId?: string | null;
  } | null>(null);
  const [inspectionLoading, setInspectionLoading] = useState(false);
  const [inspectionDetail, setInspectionDetail] =
    useState<MarketplaceSourceInspectionDetail | null>(null);

  // Busy states
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/integrations/marketplace/health', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const payload = (await response.json().catch(() => null)) as SyncHealthApiResponse | null;
      if (!response.ok || !payload?.success || !payload.data) {
        setError(
          payload?.error ||
            t('integrations.marketplace.errors.loadFailed', {
              defaultValue: 'Failed to load marketplace sync health.',
            })
        );
        setOverview(null);
        return;
      }
      setOverview(payload.data);
      setCanUpdate(Boolean(payload.data.permissions?.canUpdate));
    } catch (loadErr) {
      setError(
        loadErr instanceof Error
          ? loadErr.message
          : t('integrations.marketplace.errors.loadFailed', {
              defaultValue: 'Failed to load marketplace sync health.',
            })
      );
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const loadInspection = useCallback(
    async (connectionId: string, sourceId: string, runId?: string | null) => {
      setInspectedTarget({ connectionId, sourceId, runId: runId ?? null });
      setInspectionLoading(true);
      setError(null);
      try {
        const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
        const response = await fetch(
          `/api/integrations/marketplace/connections/${encodeURIComponent(connectionId)}/sources/${encodeURIComponent(sourceId)}${query}`,
          {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
          }
        );
        const payload = (await response.json().catch(() => null)) as InspectionApiResponse | null;
        if (!response.ok || !payload?.success || !payload.data) {
          setError(
            payload?.error ||
              t('integrations.marketplace.errors.inspectFailed', {
                defaultValue: 'Failed to inspect marketplace source details.',
              })
          );
          setInspectionDetail(null);
          return;
        }
        setInspectionDetail(payload.data);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : t('integrations.marketplace.errors.inspectFailed', {
              defaultValue: 'Failed to inspect marketplace source details.',
            })
        );
      } finally {
        setInspectionLoading(false);
      }
    },
    [t]
  );

  // Support deep links from Billing Issue Queue (?category=marketplace&connectionId=...&sourceId=...&runId=...)
  // Also handle connectionId-only deep links (e.g. from mapping reviews) by auto-opening the
  // first failing/stale (or first available) source once overview loads.
  const autoOpenedDeepLinkRef = useRef<string | null>(null);
  useEffect(() => {
    const deepConnId = searchParams?.get('connectionId');
    const deepSourceId = searchParams?.get('sourceId');
    const deepRunId = searchParams?.get('runId');
    if (!deepConnId) return;

    const deepLinkKey = `${deepConnId}::${deepSourceId ?? ''}::${deepRunId ?? ''}`;
    if (autoOpenedDeepLinkRef.current === deepLinkKey) return;

    if (deepSourceId) {
      autoOpenedDeepLinkRef.current = deepLinkKey;
      void loadInspection(deepConnId, deepSourceId, deepRunId);
      return;
    }

    if (!overview) return;
    const matchedConnection = overview.connections.find(
      (c) => c.connectionId === deepConnId
    );
    if (!matchedConnection || matchedConnection.sources.length === 0) return;

    const preferredSource =
      matchedConnection.sources.find(
        (s) =>
          s.failedPageCount > 0 ||
          s.rowRejectionCount > 0 ||
          s.status === 'error' ||
          (s.latestRun &&
            s.latestRun.status !== 'completed' &&
            s.latestRun.status !== 'running')
      ) ??
      matchedConnection.sources.find((s) => s.isStale) ??
      matchedConnection.sources[0];

    if (preferredSource) {
      autoOpenedDeepLinkRef.current = deepLinkKey;
      void loadInspection(
        deepConnId,
        preferredSource.sourceId,
        deepRunId ?? preferredSource.latestRun?.runId ?? null
      );
    }
  }, [searchParams, overview, loadInspection]);

  const providersByKey = useMemo(() => {
    const map = new Map<string, MarketplaceProviderCapabilities>();
    for (const p of overview?.providers ?? []) {
      map.set(p.providerKey, p);
    }
    return map;
  }, [overview?.providers]);

  const selectedProvider = selectedProviderKey
    ? providersByKey.get(selectedProviderKey) ?? null
    : null;

  const openSetupDialog = () => {
    const firstProvider = overview?.providers[0] ?? null;
    setSelectedProviderKey(firstProvider?.providerKey ?? '');
    setDisplayName('');
    setSecretRefs({});
    setInitialAccountScope('');
    setInitialNamespace('');
    setInitialStreamKey(firstProvider?.streams[0]?.streamKey ?? '');
    setSetupOpen(true);
  };

  const handleCreateConnection = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedProvider) return;
    setSubmittingSetup(true);
    setError(null);
    setActionNotice(null);
    try {
      const stream = selectedProvider.streams.find((s) => s.streamKey === initialStreamKey);
      const sources =
        stream && initialAccountScope.trim() && initialNamespace.trim()
          ? [
              {
                accountScope: initialAccountScope.trim(),
                providerNamespace: initialNamespace.trim(),
                readerKind: stream.readerKind,
                streamKey: stream.streamKey,
                feedMode: stream.feedModes[0],
                removalSemantics: stream.removalSemantics,
              },
            ]
          : [];

      const response = await fetch('/api/integrations/marketplace/connections', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerKey: selectedProvider.providerKey,
          displayName: displayName.trim(),
          credentialSecretRefs: secretRefs,
          sources,
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !payload?.success) {
        setError(payload?.error || t('integrations.marketplace.errors.createConnectionFailed', {
          defaultValue: 'Failed to create marketplace connection.',
        }));
        return;
      }
      setSetupOpen(false);
      setActionNotice(
        t('integrations.marketplace.notices.connectionCreated', {
          defaultValue: 'Marketplace connection created.',
        })
      );
      await loadOverview();
    } finally {
      setSubmittingSetup(false);
    }
  };

  const handleToggleConnection = async (connection: MarketplaceConnectionHealthView) => {
    const nextStatus = connection.status === 'disabled' ? 'active' : 'disabled';
    setBusyKey(`toggle:${connection.connectionId}`);
    setError(null);
    setActionNotice(null);
    try {
      const response = await fetch(
        `/api/integrations/marketplace/connections/${encodeURIComponent(connection.connectionId)}`,
        {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !payload?.success) {
        setError(payload?.error || t('integrations.marketplace.errors.updateStatusFailed', {
          defaultValue: 'Failed to update connection status.',
        }));
        return;
      }
      setActionNotice(
        nextStatus === 'disabled'
          ? t('integrations.marketplace.notices.connectionDisabled', {
              defaultValue: 'Connection disabled. Retained evidence and history are preserved.',
            })
          : t('integrations.marketplace.notices.connectionEnabled', {
              defaultValue: 'Connection enabled.',
            })
      );
      await loadOverview();
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddSource = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!addSourceConnection) return;
    const provider = providersByKey.get(addSourceConnection.providerKey);
    const stream = provider?.streams.find((s) => s.streamKey === newSourceStreamKey);
    if (!stream) return;

    setSubmittingSource(true);
    setError(null);
    setActionNotice(null);
    try {
      const response = await fetch(
        `/api/integrations/marketplace/connections/${encodeURIComponent(addSourceConnection.connectionId)}/sources`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountScope: newSourceAccountScope.trim(),
            providerNamespace: newSourceNamespace.trim(),
            readerKind: stream.readerKind,
            streamKey: stream.streamKey,
            feedMode: stream.feedModes[0],
            removalSemantics: stream.removalSemantics,
          }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !payload?.success) {
        setError(payload?.error || t('integrations.marketplace.errors.addSourceFailed', {
          defaultValue: 'Failed to add source stream.',
        }));
        return;
      }
      setAddSourceConnection(null);
      setActionNotice(
        t('integrations.marketplace.notices.sourceCreated', {
          defaultValue: 'Source stream added to connection.',
        })
      );
      await loadOverview();
    } finally {
      setSubmittingSource(false);
    }
  };

  const handleRetrySource = async (
    connectionId: string,
    sourceId: string,
    stagedPageId?: string | null
  ) => {
    const key = stagedPageId ? `retry-page:${stagedPageId}` : `retry:${sourceId}`;
    setBusyKey(key);
    setError(null);
    setActionNotice(null);
    try {
      const response = await fetch(
        `/api/integrations/marketplace/connections/${encodeURIComponent(connectionId)}/sources/${encodeURIComponent(sourceId)}/retry`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(stagedPageId ? { stagedPageId } : {}),
          }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        data?: {
          runResult?: { status: string; recordsAccepted: number };
          inspection?: MarketplaceSourceInspectionDetail;
        };
        error?: string;
      } | null;
      if (!response.ok || !payload?.success) {
        setError(payload?.error || t('integrations.marketplace.errors.retryFailed', {
          defaultValue: 'Retry failed.',
        }));
        return;
      }

      setActionNotice(
        t('integrations.marketplace.notices.retryCompleted', {
          defaultValue: 'Retry finished with status "{{status}}" ({{accepted}} records accepted).',
          status: runStatusLabel(t, payload.data?.runResult?.status ?? 'completed'),
          accepted: payload.data?.runResult?.recordsAccepted ?? 0,
        })
      );
      if (payload.data?.inspection && inspectedTarget?.sourceId === sourceId) {
        setInspectionDetail(payload.data.inspection);
      }
      await loadOverview();
    } finally {
      setBusyKey(null);
    }
  };

  if (loading && !overview) {
    return (
      <Card id="marketplace-sync-health-loading">
        <CardContent className="py-8">
          <div className="flex flex-col items-center justify-center gap-2">
            <Spinner size="md" />
            <span className="text-sm text-muted-foreground">
              {t('integrations.marketplace.loading', {
                defaultValue: 'Loading marketplace source sync health...',
              })}
            </span>
          </div>
        </CardContent>
      </Card>
    );
  }

  const providers = overview?.providers ?? [];
  const connections = overview?.connections ?? [];
  const summary = overview?.summary;
  const neverText = t('integrations.marketplace.never', { defaultValue: 'Never' });

  return (
    <div className="space-y-6" id="marketplace-sync-health-panel">
      {/* Header & Actions */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Store className="h-5 w-5 text-primary" />
              {t('integrations.marketplace.title', {
                defaultValue: 'Marketplace source sync health',
              })}
            </CardTitle>
            <CardDescription>
              {t('integrations.marketplace.description', {
                defaultValue:
                  'Configure distributor and consumption readers with tenant-scoped secret references, monitor coverage and staleness, retry failed pages, and inspect scoped observations.',
              })}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              id="marketplace-refresh-health-button"
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void loadOverview()}
              disabled={loading}
            >
              <RefreshCw className="mr-1.5 h-4 w-4" />
              {t('integrations.marketplace.actions.refresh', { defaultValue: 'Refresh' })}
            </Button>
            {canUpdate && providers.length > 0 && (
              <Button
                id="marketplace-add-connection-button"
                type="button"
                size="sm"
                onClick={openSetupDialog}
              >
                <Plus className="mr-1.5 h-4 w-4" />
                {t('integrations.marketplace.actions.addConnection', {
                  defaultValue: 'Add connection',
                })}
              </Button>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {!canUpdate && (
            <Alert id="marketplace-readonly-notice">
              <AlertDescription>
                {t('integrations.marketplace.readOnlyNotice', {
                  defaultValue:
                    'You have read-only access to marketplace sync health. Contact an administrator with settings update permissions to configure connections or retry runs.',
                })}
              </AlertDescription>
            </Alert>
          )}

          {error && (
            <Alert variant="destructive" id="marketplace-sync-health-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {actionNotice && (
            <Alert id="marketplace-sync-health-notice">
              <AlertDescription>{actionNotice}</AlertDescription>
            </Alert>
          )}

          {/* Summary KPI strip */}
          {summary && (
            <div
              className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
              id="marketplace-sync-health-summary"
            >
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('integrations.marketplace.summary.providers', {
                    defaultValue: 'Registered providers',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.registeredProviders}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('integrations.marketplace.summary.activeConnections', {
                    defaultValue: 'Active connections',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">
                  {summary.activeConnections} / {summary.totalConnections}
                </p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('integrations.marketplace.summary.staleSources', {
                    defaultValue: 'Stale sources',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.staleSources}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('integrations.marketplace.summary.failingSources', {
                    defaultValue: 'Failing sources',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.failingSources}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('integrations.marketplace.summary.affectedBindings', {
                    defaultValue: 'Affected bindings',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.totalAffectedBindings}</p>
              </div>
              <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
                <p className="text-xs text-muted-foreground">
                  {t('integrations.marketplace.summary.openIssues', {
                    defaultValue: 'Open billing issues',
                  })}
                </p>
                <p className="mt-1 text-xl font-semibold">{summary.openIssues}</p>
              </div>
            </div>
          )}

          {/* Zero registered providers clean state */}
          {providers.length === 0 && (
            <div
              className="rounded-lg border border-dashed border-[rgb(var(--color-border-200))] bg-muted/30 p-5 text-sm"
              id="marketplace-zero-providers-notice"
            >
              <div className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
                <div className="space-y-1">
                  <p className="font-medium">
                    {t('integrations.marketplace.noProviders.title', {
                      defaultValue: 'No marketplace provider adapters are registered yet',
                    })}
                  </p>
                  <p className="text-muted-foreground">
                    {t('integrations.marketplace.noProviders.description', {
                      defaultValue:
                        'New connections can be created once a procurement or consumption provider adapter is registered in the Enterprise provider registry. Any existing connections and historical sync evidence remain inspectable below.',
                    })}
                  </p>
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Connections & Sources */}
      {connections.length === 0 ? (
        <Card id="marketplace-empty-connections">
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            {t('integrations.marketplace.emptyConnections', {
              defaultValue: 'No marketplace connections configured for this workspace.',
            })}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4" id="marketplace-connections-list">
          {connections.map((conn) => {
            const provider = providersByKey.get(conn.providerKey);
            return (
              <Card key={conn.connectionId} id={`marketplace-connection-${conn.connectionId}`}>
                <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-lg">{conn.displayName}</CardTitle>
                      <Badge variant={getConnectionStatusBadgeVariant(conn.status)}>
                        {connectionStatusLabel(t, conn.status)}
                      </Badge>
                      <Badge variant="outline">{conn.providerDisplayName}</Badge>
                      {!conn.providerRegistered && (
                        <Badge variant="warning">
                          {t('integrations.marketplace.providerUnregistered', {
                            defaultValue: 'Adapter not loaded',
                          })}
                        </Badge>
                      )}
                    </div>
                    <CardDescription className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                      <span>
                        {t('integrations.marketplace.lastSync', {
                          defaultValue: 'Last successful sync: {{time}}',
                          time: formatDateTime(conn.lastSuccessfulSyncAt, neverText),
                        })}
                      </span>
                      <span>
                        {t('integrations.marketplace.affectedBindingsLabel', {
                          count: conn.affectedBindingsCount,
                          defaultValue: '{{count}} affected bindings',
                          defaultValue_one: '{{count}} affected binding',
                        })}
                      </span>
                      <span>
                        {t('integrations.marketplace.openIssuesLabel', {
                          count: conn.openIssueCount,
                          defaultValue: '{{count}} open issues',
                          defaultValue_one: '{{count}} open issue',
                        })}
                      </span>
                      {conn.credentialSecretRefSlots.length > 0 && (
                        <span>
                          {t('integrations.marketplace.secretRefsLabel', {
                            defaultValue: 'Secret refs: {{slots}}',
                            slots: conn.credentialSecretRefSlots
                              .map((slot) => `${slot.key} (${slot.refName})`)
                              .join(', '),
                          })}
                        </span>
                      )}
                    </CardDescription>
                  </div>

                  {canUpdate && (
                    <div className="flex flex-wrap items-center gap-2">
                      {provider && provider.streams.length > 0 && (
                        <Button
                          id={`marketplace-add-source-${conn.connectionId}`}
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setAddSourceConnection(conn);
                            setNewSourceAccountScope('');
                            setNewSourceNamespace('');
                            setNewSourceStreamKey(provider.streams[0]?.streamKey ?? '');
                          }}
                        >
                          <Plus className="mr-1 h-3.5 w-3.5" />
                          {t('integrations.marketplace.actions.addSource', {
                            defaultValue: 'Add source',
                          })}
                        </Button>
                      )}
                      <Button
                        id={`marketplace-toggle-connection-${conn.connectionId}`}
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busyKey === `toggle:${conn.connectionId}`}
                        onClick={() => void handleToggleConnection(conn)}
                      >
                        {conn.status === 'disabled'
                          ? t('integrations.marketplace.actions.enable', { defaultValue: 'Enable' })
                          : t('integrations.marketplace.actions.disable', {
                              defaultValue: 'Disable',
                            })}
                      </Button>
                    </div>
                  )}
                </CardHeader>

                <CardContent>
                  {conn.sources.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('integrations.marketplace.noSources', {
                        defaultValue: 'No ingestion sources configured on this connection.',
                      })}
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-sm">
                        <thead className="border-b border-[rgb(var(--color-border-200))] text-xs uppercase text-muted-foreground">
                          <tr>
                            <th className="py-2 pr-4">
                              {t('integrations.marketplace.table.source', {
                                defaultValue: 'Source / stream',
                              })}
                            </th>
                            <th className="py-2 pr-4">
                              {t('integrations.marketplace.table.lastSync', {
                                defaultValue: 'Last successful sync',
                              })}
                            </th>
                            <th className="py-2 pr-4">
                              {t('integrations.marketplace.table.coverage', {
                                defaultValue: 'Coverage & period',
                              })}
                            </th>
                            <th className="py-2 pr-4">
                              {t('integrations.marketplace.table.health', {
                                defaultValue: 'Health & failures',
                              })}
                            </th>
                            <th className="py-2 pr-4">
                              {t('integrations.marketplace.table.affected', {
                                defaultValue: 'Affected items',
                              })}
                            </th>
                            <th className="py-2 text-right">
                              {t('integrations.marketplace.table.actions', {
                                defaultValue: 'Actions',
                              })}
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                          {conn.sources.map((src) => {
                            const hasFailure =
                              src.failedPageCount > 0 ||
                              src.rowRejectionCount > 0 ||
                              (src.latestRun && src.latestRun.status !== 'completed' && src.latestRun.status !== 'running');
                            const canRetry =
                              canUpdate &&
                              conn.status !== 'disabled' &&
                              src.status !== 'disabled' &&
                              conn.providerRegistered;

                            return (
                              <tr
                                key={src.sourceId}
                                id={`marketplace-source-row-${src.sourceId}`}
                              >
                                <td className="py-3 pr-4">
                                  <div className="font-medium">{src.streamDisplayName}</div>
                                  <div className="text-xs text-muted-foreground">
                                    {src.accountScope} · {readerKindLabel(t, src.readerKind)} ·{' '}
                                    {feedModeLabel(t, src.feedMode)}
                                  </div>
                                </td>

                                <td className="py-3 pr-4">
                                  <div>{formatDateTime(src.lastSuccessfulSyncAt, neverText)}</div>
                                  {src.latestRun && (
                                    <div className="mt-1">
                                      <Badge
                                        variant={getRunStatusBadgeVariant(src.latestRun.status)}
                                        size="sm"
                                      >
                                        {runStatusLabel(t, src.latestRun.status)}
                                      </Badge>
                                    </div>
                                  )}
                                </td>

                                <td className="py-3 pr-4">
                                  <div className="flex items-center gap-1.5">
                                    <Badge
                                      variant={getCoverageBadgeVariant(src.coverageStatus)}
                                      size="sm"
                                    >
                                      {coverageStatusLabel(t, src.coverageStatus)}
                                    </Badge>
                                  </div>
                                  <div className="mt-1 text-xs text-muted-foreground">
                                    {formatWindowRange(
                                      src.periodCoveredStart,
                                      src.periodCoveredEnd,
                                      t('integrations.marketplace.noPeriodCovered', {
                                        defaultValue: 'No period covered yet',
                                      })
                                    )}
                                  </div>
                                </td>

                                <td className="py-3 pr-4">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {src.isStale ? (
                                      <Badge variant="warning" size="sm">
                                        <Clock className="mr-1 h-3 w-3" />
                                        {t('integrations.marketplace.badges.stale', {
                                          defaultValue: 'Stale',
                                        })}
                                      </Badge>
                                    ) : (
                                      <Badge variant="success" size="sm">
                                        <CheckCircle2 className="mr-1 h-3 w-3" />
                                        {t('integrations.marketplace.badges.fresh', {
                                          defaultValue: 'Fresh',
                                        })}
                                      </Badge>
                                    )}
                                    {hasFailure && (
                                      <Badge variant="error" size="sm">
                                        <XCircle className="mr-1 h-3 w-3" />
                                        {src.latestRun?.failureCode ||
                                          t('integrations.marketplace.badges.failure', {
                                            defaultValue: 'Failure',
                                          })}
                                      </Badge>
                                    )}
                                  </div>
                                  {src.stalenessReasons.length > 0 && (
                                    <p className="mt-1 text-xs text-muted-foreground">
                                      {src.stalenessReasons
                                        .map((reason) => stalenessReasonLabel(t, reason))
                                        .join(', ')}
                                    </p>
                                  )}
                                  {(src.failedPageCount > 0 || src.rowRejectionCount > 0) && (
                                    <p className="mt-0.5 text-xs text-destructive">
                                      {src.failedPageCount > 0
                                        ? t('integrations.marketplace.failedPages', {
                                          count: src.failedPageCount,
                                          defaultValue: '{{count}} failed/aborted pages',
                                          defaultValue_one: '{{count}} failed/aborted page',
                                        })
                                        : ''}
                                      {src.failedPageCount > 0 && src.rowRejectionCount > 0
                                        ? ' · '
                                        : ''}
                                      {src.rowRejectionCount > 0
                                        ? t('integrations.marketplace.rejectedRows', {
                                          count: src.rowRejectionCount,
                                          defaultValue: '{{count}} rejected rows',
                                          defaultValue_one: '{{count}} rejected row',
                                        })
                                        : ''}
                                    </p>
                                  )}
                                </td>

                                <td className="py-3 pr-4">
                                  <div>
                                    {t('integrations.marketplace.bindingCount', {
                                      count: src.affectedBindingsCount,
                                      defaultValue: '{{count}} bindings',
                                      defaultValue_one: '{{count}} binding',
                                    })}
                                  </div>
                                  {src.openIssueCount > 0 && (
                                    <div className="text-xs text-[rgb(var(--color-text-900))]">
                                      {t('integrations.marketplace.openIssuesLabel', {
                                        count: src.openIssueCount,
                                        defaultValue: '{{count}} open issues',
                                        defaultValue_one: '{{count}} open issue',
                                      })}
                                    </div>
                                  )}
                                </td>

                                <td className="py-3 text-right">
                                  <div className="flex justify-end gap-2">
                                    <Button
                                      id={`marketplace-inspect-source-${src.sourceId}`}
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      onClick={() =>
                                        void loadInspection(
                                          conn.connectionId,
                                          src.sourceId,
                                          src.latestRun?.runId ?? null
                                        )
                                      }
                                    >
                                      <Eye className="mr-1 h-3.5 w-3.5" />
                                      {t('integrations.marketplace.actions.inspect', {
                                        defaultValue: 'Inspect',
                                      })}
                                    </Button>
                                    {canUpdate && (
                                      <Button
                                        id={`marketplace-retry-source-${src.sourceId}`}
                                        type="button"
                                        size="sm"
                                        variant="secondary"
                                        disabled={!canRetry || busyKey === `retry:${src.sourceId}`}
                                        onClick={() =>
                                          void handleRetrySource(conn.connectionId, src.sourceId)
                                        }
                                      >
                                        <RefreshCw className="mr-1 h-3.5 w-3.5" />
                                        {t('integrations.marketplace.actions.retry', {
                                          defaultValue: 'Retry',
                                        })}
                                      </Button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Authenticated Source & Run Inspection Panel */}
      {inspectedTarget && (
        <Card id="marketplace-source-inspection-panel">
          <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>
                {inspectionDetail
                  ? `${inspectionDetail.connection.displayName} — ${inspectionDetail.source.streamDisplayName}`
                  : t('integrations.marketplace.inspection.title', {
                      defaultValue: 'Source run inspection',
                    })}
              </CardTitle>
              {inspectionDetail && (
                <CardDescription>
                  {inspectionDetail.source.accountScope} ·{' '}
                  {readerKindLabel(t, inspectionDetail.source.readerKind)} ·{' '}
                  {feedModeLabel(t, inspectionDetail.source.feedMode)} ·{' '}
                  {inspectionDetail.health.isStale
                    ? t('integrations.marketplace.badges.stale', { defaultValue: 'Stale' })
                    : t('integrations.marketplace.badges.fresh', { defaultValue: 'Fresh' })}
                </CardDescription>
              )}
            </div>
            <Button
              id="marketplace-close-inspection-button"
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setInspectedTarget(null);
                setInspectionDetail(null);
              }}
            >
              {t('integrations.marketplace.actions.close', { defaultValue: 'Close' })}
            </Button>
          </CardHeader>

          <CardContent className="space-y-6">
            {inspectionLoading ? (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Spinner size="sm" />
                <span>
                  {t('integrations.marketplace.inspection.loading', {
                    defaultValue: 'Loading run history, staged pages, and observations...',
                  })}
                </span>
              </div>
            ) : inspectionDetail ? (
              <>
                {/* Run history selector */}
                <div className="space-y-2">
                  <h4 className="text-sm font-semibold">
                    {t('integrations.marketplace.inspection.runHistory', {
                      defaultValue: 'Ingestion run history',
                    })}
                  </h4>
                  {inspectionDetail.runs.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('integrations.marketplace.inspection.noRuns', {
                        defaultValue: 'No ingestion runs recorded for this source yet.',
                      })}
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {inspectionDetail.runs.map((run) => {
                        const selected = run.runId === inspectionDetail.selectedRunId;
                        return (
                          <Button
                            key={run.runId}
                            variant="outline"
                            aria-pressed={selected}
                            id={`marketplace-select-run-${run.runId}`}
                            type="button"
                            onClick={() =>
                              void loadInspection(
                                inspectionDetail.connection.connectionId,
                                inspectionDetail.source.sourceId,
                                run.runId
                              )
                            }
                            className={`block h-auto px-3 py-2 text-left text-xs ${
                              selected
                                ? 'border-primary bg-[rgb(var(--color-primary-50))] text-[rgb(var(--color-primary-900))] dark:bg-primary/20 dark:text-foreground'
                                : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] hover:bg-muted'
                            }`}
                          >
                            <div className="flex items-center gap-1.5 font-medium">
                              <Badge variant={getRunStatusBadgeVariant(run.status)} size="sm">
                                {runStatusLabel(t, run.status)}
                              </Badge>
                              <span>{formatDateTime(run.startedAt, '—')}</span>
                            </div>
                            <div className="mt-1 text-muted-foreground">
                              {t('integrations.marketplace.inspection.runSummary', {
                                count: run.pagesProcessed,
                                defaultValue: '{{count}} pages · {{accepted}} accepted · {{rejected}} rejected',
                                defaultValue_one: '{{count}} page · {{accepted}} accepted · {{rejected}} rejected',
                                accepted: run.recordsAccepted,
                                rejected: run.recordsRejected,
                              })}
                            </div>
                            {run.failureMessage && (
                              <div className="mt-1 text-destructive">
                                {run.failureCode ? `${run.failureCode}: ` : ''}
                                {run.failureMessage}
                              </div>
                            )}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Staged Pages */}
                <div className="space-y-2" id="marketplace-inspection-staged-pages">
                  <h4 className="text-sm font-semibold">
                    {t('integrations.marketplace.inspection.stagedPages', {
                      defaultValue: 'Staged pages',
                    })}
                  </h4>
                  {inspectionDetail.stagedPages.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('integrations.marketplace.inspection.noStagedPages', {
                        defaultValue: 'No staged pages recorded for the selected run.',
                      })}
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-[rgb(var(--color-border-200))] uppercase text-muted-foreground">
                          <tr>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.pages.page', {
                                defaultValue: 'Page',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.pages.status', {
                                defaultValue: 'Status',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.pages.completeness', {
                                defaultValue: 'Completeness',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.pages.window', {
                                defaultValue: 'Window',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.pages.records', {
                                defaultValue: 'Records',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.pages.abortReason', {
                                defaultValue: 'Abort / failure reason',
                              })}
                            </th>
                            <th className="py-2 text-right">
                              {t('integrations.marketplace.inspection.pages.action', {
                                defaultValue: 'Action',
                              })}
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                          {inspectionDetail.stagedPages.map((page) => (
                            <tr key={page.stagedPageId} id={`marketplace-staged-page-${page.stagedPageId}`}>
                              <td className="py-2 pr-3 font-medium">#{page.pageSequence}</td>
                              <td className="py-2 pr-3">
                                <Badge
                                  variant={
                                    page.status === 'committed'
                                      ? 'success'
                                      : page.status === 'aborted'
                                        ? 'error'
                                        : 'warning'
                                  }
                                  size="sm"
                                >
                                  {pageStatusLabel(t, page.status)}
                                </Badge>
                              </td>
                              <td className="py-2 pr-3">
                                <Badge
                                  variant={getCoverageBadgeVariant(page.completeness)}
                                  size="sm"
                                >
                                  {coverageStatusLabel(t, page.completeness)}
                                </Badge>
                              </td>
                              <td className="py-2 pr-3 text-muted-foreground">
                                {formatWindowRange(page.windowStart, page.windowEnd, '—')}
                              </td>
                              <td className="py-2 pr-3">
                                {t('integrations.marketplace.inspection.pages.counts', {
                                  defaultValue: '{{accepted}} accepted / {{deduplicated}} deduped / {{rejected}} rejected',
                                  accepted: page.acceptedCount,
                                  deduplicated: page.deduplicatedCount,
                                  rejected: page.rejectedCount,
                                })}
                              </td>
                              <td className="py-2 pr-3 text-destructive">
                                {page.abortReason || '—'}
                              </td>
                              <td className="py-2 text-right">
                                {canUpdate && page.status !== 'committed' && (
                                  <Button
                                    id={`marketplace-retry-page-${page.stagedPageId}`}
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    disabled={
                                      !inspectionDetail.connection.providerRegistered ||
                                      inspectionDetail.connection.status === 'disabled' ||
                                      busyKey === `retry-page:${page.stagedPageId}`
                                    }
                                    onClick={() =>
                                      void handleRetrySource(
                                        inspectionDetail.connection.connectionId,
                                        inspectionDetail.source.sourceId,
                                        page.stagedPageId
                                      )
                                    }
                                  >
                                    <RefreshCw className="mr-1 h-3 w-3" />
                                    {t('integrations.marketplace.inspection.pages.retry', {
                                      defaultValue: 'Retry page',
                                    })}
                                  </Button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Row Rejections */}
                {inspectionDetail.rowRejections.length > 0 && (
                  <div className="space-y-2" id="marketplace-inspection-row-rejections">
                    <h4 className="flex items-center gap-1.5 text-sm font-semibold">
                      <AlertTriangle className="h-4 w-4 text-[rgb(var(--color-accent-700))]" />
                      {t('integrations.marketplace.inspection.rowRejections', {
                        defaultValue: 'Row-level rejections',
                      })}
                    </h4>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-[rgb(var(--color-border-200))] uppercase text-muted-foreground">
                          <tr>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.rejections.evidence', {
                                defaultValue: 'Evidence reference',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.rejections.family', {
                                defaultValue: 'Family',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.rejections.field', {
                                defaultValue: 'Field',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.rejections.reason', {
                                defaultValue: 'Reason',
                              })}
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                          {inspectionDetail.rowRejections.map((rej) => (
                            <tr key={rej.rejectionId}>
                              <td className="py-2 pr-3 font-medium">{rej.sourceEvidenceRef}</td>
                              <td className="py-2 pr-3">
                                {rej.entityFamily ? entityFamilyLabel(t, rej.entityFamily) : '—'}
                              </td>
                              <td className="py-2 pr-3">{rej.field || '—'}</td>
                              <td className="py-2 pr-3 text-destructive">
                                {rej.reason}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Scoped Observations */}
                <div className="space-y-2" id="marketplace-inspection-observations">
                  <h4 className="text-sm font-semibold">
                    {t('integrations.marketplace.inspection.observations', {
                      defaultValue: 'Scoped observations',
                    })}
                  </h4>
                  {inspectionDetail.recentObservations.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('integrations.marketplace.inspection.noObservations', {
                        defaultValue: 'No observations stored for this source yet.',
                      })}
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-[rgb(var(--color-border-200))] uppercase text-muted-foreground">
                          <tr>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.observationColumns.subject', {
                                defaultValue: 'Subject',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.observationColumns.measure', {
                                defaultValue: 'Measure',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.observationColumns.quantity', {
                                defaultValue: 'Quantity / unit',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.observationColumns.unitAmount', {
                                defaultValue: 'Unit amount',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.observationColumns.status', {
                                defaultValue: 'Status',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.observationColumns.effective', {
                                defaultValue: 'Effective / observed',
                              })}
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                          {inspectionDetail.recentObservations.map((obs) => (
                            <tr key={obs.observationId}>
                              <td className="py-2 pr-3 font-medium">{obs.subjectDisplayName}</td>
                              <td className="py-2 pr-3">{obs.measure}</td>
                              <td className="py-2 pr-3">
                                {obs.quantityValue !== null ? `${obs.quantityValue} ${obs.unit}` : '—'}
                              </td>
                              <td className="py-2 pr-3">
                                {formatDecimalAmount(obs.unitAmount, obs.currencyCode, locale)}
                              </td>
                              <td className="py-2 pr-3">
                                <Badge variant="outline" size="sm">
                                  {valueStatusLabel(t, obs.valueStatus)}
                                </Badge>
                              </td>
                              <td className="py-2 pr-3 text-muted-foreground">
                                <div>
                                  {obs.effectiveAt
                                    ? formatDateTime(obs.effectiveAt, '—')
                                    : formatWindowRange(obs.effectiveStart, obs.effectiveEnd, '—')}{' '}
                                  ({dateBasisLabel(t, obs.effectiveDateBasis)})
                                </div>
                                <div>
                                  {t('integrations.marketplace.inspection.observedAt', {
                                    defaultValue: 'Observed: {{time}}',
                                    time: formatDateTime(obs.observedAt, '—'),
                                  })}
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Affected Contract Bindings */}
                {inspectionDetail.affectedBindings.length > 0 && (
                  <div className="space-y-2" id="marketplace-inspection-bindings">
                    <h4 className="text-sm font-semibold">
                      {t('integrations.marketplace.inspection.affectedBindings', {
                        defaultValue: 'Affected contract bindings',
                      })}
                    </h4>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-[rgb(var(--color-border-200))] uppercase text-muted-foreground">
                          <tr>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.bindingColumns.client', {
                                defaultValue: 'Client',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.bindingColumns.contract', {
                                defaultValue: 'Contract',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.bindingColumns.product', {
                                defaultValue: 'Product',
                              })}
                            </th>
                            <th className="py-2 pr-3">
                              {t('integrations.marketplace.inspection.bindingColumns.authority', {
                                defaultValue: 'Authority',
                              })}
                            </th>
                            <th className="py-2 text-right">
                              {t('integrations.marketplace.inspection.bindingColumns.link', {
                                defaultValue: 'Link',
                              })}
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                          {inspectionDetail.affectedBindings.map((b) => (
                            <tr key={b.bindingId}>
                              <td className="py-2 pr-3 font-medium">{b.clientName}</td>
                              <td className="py-2 pr-3">{b.contractName}</td>
                              <td className="py-2 pr-3">{b.serviceName}</td>
                              <td className="py-2 pr-3">
                                {quantityAuthorityLabel(t, b.quantityAuthority)}
                              </td>
                              <td className="py-2 text-right">
                                <a
                                  id={`marketplace-binding-contract-link-${b.bindingId}`}
                                  href={b.contractHref}
                                  className="text-primary underline"
                                >
                                  {t('integrations.marketplace.inspection.openContract', {
                                    defaultValue: 'Open contract',
                                  })}
                                </a>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </>
            ) : null}
          </CardContent>
        </Card>
      )}

      {/* Add Connection Dialog (sticky footer pattern) */}
      <Dialog
        isOpen={setupOpen}
        onClose={() => setSetupOpen(false)}
        title={t('integrations.marketplace.setupDialog.title', {
          defaultValue: 'Add marketplace connection',
        })}
        className="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              id="marketplace-setup-cancel-button"
              type="button"
              variant="ghost"
              onClick={() => setSetupOpen(false)}
            >
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="marketplace-setup-submit-button"
              type="button"
              disabled={submittingSetup || !selectedProvider}
              onClick={() =>
                (
                  document.getElementById('marketplace-setup-form') as HTMLFormElement | null
                )?.requestSubmit()
              }
            >
              {submittingSetup
                ? t('common:actions.saving')
                : t('integrations.marketplace.setupDialog.create', {
                  defaultValue: 'Create connection',
                })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="marketplace-setup-form" onSubmit={handleCreateConnection} className="mt-2 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="marketplace-provider-select">
                {t('integrations.marketplace.setupDialog.provider', { defaultValue: 'Provider' })}
              </Label>
              <select
                id="marketplace-provider-select"
                value={selectedProviderKey}
                onChange={(e) => {
                  const key = e.target.value;
                  setSelectedProviderKey(key);
                  setSecretRefs({});
                  const p = providersByKey.get(key);
                  setInitialStreamKey(p?.streams[0]?.streamKey ?? '');
                }}
                className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
                required
              >
                {providers.map((p) => (
                  <option key={p.providerKey} value={p.providerKey}>
                    {p.displayName} ({p.readerKinds.map((kind) => readerKindLabel(t, kind)).join(', ')})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="marketplace-connection-name-input">
                {t('integrations.marketplace.setupDialog.connectionName', {
                  defaultValue: 'Connection name',
                })}
              </Label>
              <Input
                id="marketplace-connection-name-input"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t('integrations.marketplace.setupDialog.connectionNamePlaceholder', {
                  defaultValue: 'e.g. Primary distributor feed',
                })}
                required
              />
            </div>

            {selectedProvider && selectedProvider.credentialRequirements.length > 0 && (
              <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] p-3">
                <p className="text-xs font-medium text-muted-foreground">
                  {t('integrations.marketplace.setupDialog.secretRefsNotice', {
                    defaultValue: 'Tenant-scoped secret reference names only — never paste raw API keys or passwords.',
                  })}
                </p>
                {selectedProvider.credentialRequirements.map((req) => (
                  <div key={req.key} className="space-y-1">
                    <Label htmlFor={`marketplace-secret-ref-${req.key}`}>
                      {req.required
                        ? `${req.label} *`
                        : t('integrations.marketplace.setupDialog.optionalField', {
                          defaultValue: '{{label}} (optional)',
                          label: req.label,
                        })}
                    </Label>
                    <Input
                      id={`marketplace-secret-ref-${req.key}`}
                      value={secretRefs[req.key] ?? ''}
                      onChange={(e) =>
                        setSecretRefs((prev) => ({ ...prev, [req.key]: e.target.value }))
                      }
                      placeholder={`secret-ref:${req.key}`}
                      required={req.required}
                    />
                    <p className="text-xs text-muted-foreground">{req.description}</p>
                  </div>
                ))}
              </div>
            )}

            {selectedProvider && selectedProvider.streams.length > 0 && (
              <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] p-3">
                <p className="text-xs font-medium">
                  {t('integrations.marketplace.setupDialog.initialStream', {
                    defaultValue: 'Optional initial source stream',
                  })}
                </p>
                <div className="space-y-1">
                  <Label htmlFor="marketplace-initial-stream-select">
                    {t('integrations.marketplace.sourceFields.stream', { defaultValue: 'Stream' })}
                  </Label>
                  <select
                    id="marketplace-initial-stream-select"
                    value={initialStreamKey}
                    onChange={(e) => setInitialStreamKey(e.target.value)}
                    className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
                  >
                    {selectedProvider.streams.map((s) => (
                      <option key={s.streamKey} value={s.streamKey}>
                        {s.displayName} ({readerKindLabel(t, s.readerKind)})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="marketplace-initial-account-scope">
                      {t('integrations.marketplace.sourceFields.accountScope', {
                        defaultValue: 'Account scope',
                      })}
                    </Label>
                    <Input
                      id="marketplace-initial-account-scope"
                      value={initialAccountScope}
                      onChange={(e) => setInitialAccountScope(e.target.value)}
                      placeholder={t('integrations.marketplace.examplePlaceholder', {
                        defaultValue: 'e.g. {{example}}',
                        example: 'acct-primary',
                      })}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="marketplace-initial-namespace">
                      {t('integrations.marketplace.sourceFields.providerNamespace', {
                        defaultValue: 'Provider namespace',
                      })}
                    </Label>
                    <Input
                      id="marketplace-initial-namespace"
                      value={initialNamespace}
                      onChange={(e) => setInitialNamespace(e.target.value)}
                      placeholder={t('integrations.marketplace.examplePlaceholder', {
                        defaultValue: 'e.g. {{example}}',
                        example: 'prod-us',
                      })}
                    />
                  </div>
                </div>
              </div>
            )}
          </form>
        </DialogContent>
      </Dialog>

      {/* Add Source Dialog */}
      <Dialog
        isOpen={Boolean(addSourceConnection)}
        onClose={() => setAddSourceConnection(null)}
        title={
          addSourceConnection
            ? t('integrations.marketplace.addSourceDialog.titleFor', {
              defaultValue: 'Add source — {{connection}}',
              connection: addSourceConnection.displayName,
            })
            : t('integrations.marketplace.actions.addSource', { defaultValue: 'Add source' })
        }
        className="max-w-md"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              id="marketplace-add-source-cancel"
              type="button"
              variant="ghost"
              onClick={() => setAddSourceConnection(null)}
            >
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="marketplace-add-source-submit"
              type="button"
              disabled={submittingSource}
              onClick={() =>
                (
                  document.getElementById('marketplace-add-source-form') as HTMLFormElement | null
                )?.requestSubmit()
              }
            >
              {submittingSource
                ? t('integrations.marketplace.addSourceDialog.adding', { defaultValue: 'Adding...' })
                : t('integrations.marketplace.actions.addSource', { defaultValue: 'Add source' })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="marketplace-add-source-form" onSubmit={handleAddSource} className="mt-2 space-y-3">
            <div className="space-y-1">
              <Label htmlFor="marketplace-source-stream-select">
                {t('integrations.marketplace.sourceFields.stream', { defaultValue: 'Stream' })}
              </Label>
              <select
                id="marketplace-source-stream-select"
                value={newSourceStreamKey}
                onChange={(e) => setNewSourceStreamKey(e.target.value)}
                className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
                required
              >
                {(
                  (addSourceConnection
                    ? providersByKey.get(addSourceConnection.providerKey)?.streams
                    : []) ?? []
                ).map((s) => (
                  <option key={s.streamKey} value={s.streamKey}>
                    {s.displayName} ({readerKindLabel(t, s.readerKind)})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="marketplace-source-account-scope">
                {t('integrations.marketplace.sourceFields.accountScope', {
                  defaultValue: 'Account scope',
                })}
              </Label>
              <Input
                id="marketplace-source-account-scope"
                value={newSourceAccountScope}
                onChange={(e) => setNewSourceAccountScope(e.target.value)}
                placeholder={t('integrations.marketplace.examplePlaceholder', {
                  defaultValue: 'e.g. {{example}}',
                  example: 'reseller-north',
                })}
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="marketplace-source-namespace">
                {t('integrations.marketplace.sourceFields.providerNamespace', {
                  defaultValue: 'Provider namespace',
                })}
              </Label>
              <Input
                id="marketplace-source-namespace"
                value={newSourceNamespace}
                onChange={(e) => setNewSourceNamespace(e.target.value)}
                placeholder={t('integrations.marketplace.examplePlaceholder', {
                  defaultValue: 'e.g. {{example}}',
                  example: 'default',
                })}
                required
              />
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default MarketplaceIntegrationSettings;
