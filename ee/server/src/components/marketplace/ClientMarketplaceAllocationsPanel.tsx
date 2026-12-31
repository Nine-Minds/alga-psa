'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, AlertTriangle } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  getClientMarketplaceAllocationsAction,
  type ClientAttributedPoolAllocationItem,
  type ClientAttributedSubscriptionItem,
  type ClientMarketplaceAllocationsPayload,
} from '../../lib/actions/marketplace/marketplaceClientAndContractActions';
import { formatIsoDateShort, formatQuantityDecimal } from './marketplaceFormatting';

export interface ClientMarketplaceAllocationsPanelProps {
  clientId: string;
}

const isReturnedError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * Client-scoped view of attributed subscriptions and shared-pool allocations
 * (plan pl-1c2265e9, slice S17, feature F034).
 *
 * Strictly scoped to `clientId` via S5's `readClientPoolAllocationsAsOf`:
 * never renders other clients' IDs or shares, and never attributes pool residual.
 */
export default function ClientMarketplaceAllocationsPanel({
  clientId,
}: ClientMarketplaceAllocationsPanelProps): React.JSX.Element {
  const { t } = useTranslation('msp/clients');
  const [data, setData] = useState<ClientMarketplaceAllocationsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getClientMarketplaceAllocationsAction(clientId);
      if (isReturnedError(res)) {
        setError(getErrorMessage(res));
        setData(null);
        return;
      }
      setData(res);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [clientId]);

  useEffect(() => {
    void load();
  }, [load]);

  const poolColumns: ColumnDefinition<ClientAttributedPoolAllocationItem>[] = useMemo(
    () => [
      {
        title: t('marketplaceAllocations.columns.product', { defaultValue: 'Product' }),
        dataIndex: 'productName' as const,
        kind: 'name' as const,
        render: (_: unknown, row) => row.productName,
      },
      {
        title: t('marketplaceAllocations.columns.pool', { defaultValue: 'Shared pool' }),
        dataIndex: 'poolLabel' as const,
        kind: 'text' as const,
        keep: 3,
        render: (_: unknown, row) => row.poolLabel,
      },
      {
        title: t('marketplaceAllocations.columns.quantity', { defaultValue: 'Attributed quantity' }),
        dataIndex: 'allocatedQuantity',
        kind: 'number',
        keep: 1,
        render: (_: unknown, row) => (
          <span className="font-medium tabular-nums">
            {formatQuantityDecimal(row.allocatedQuantity)} {row.unit}
          </span>
        ),
      },
      {
        title: t('marketplaceAllocations.columns.window', { defaultValue: 'Effective window' }),
        dataIndex: 'effectiveStart',
        kind: 'text',
        keep: 4,
        render: (_: unknown, row) =>
          `${formatIsoDateShort(row.effectiveStart)} – ${row.effectiveEnd ? formatIsoDateShort(row.effectiveEnd) : t('marketplaceAllocations.ongoing', { defaultValue: 'Ongoing' })}`,
      },
      {
        title: t('marketplaceAllocations.columns.source', { defaultValue: 'Attribution source' }),
        dataIndex: 'sourceLabel',
        kind: 'text',
        keep: 5,
        render: (_: unknown, row) => (
          <div className="flex flex-wrap items-center gap-toolbar">
            <span>{row.sourceLabel || '—'}</span>
            {row.confidenceLabel && <Badge variant="secondary">{row.confidenceLabel}</Badge>}
          </div>
        ),
      },
      {
        title: t('marketplaceAllocations.columns.status', { defaultValue: 'Status' }),
        dataIndex: 'hasHeldConflictsForClient',
        kind: 'status',
        keep: 2,
        render: (_: unknown, row) =>
          row.hasHeldConflictsForClient ? (
            <Badge variant="warning">
              {t('marketplaceAllocations.heldConflictsBadge', {
                defaultValue: '{{count}} held conflict(s) ({{qty}} {{unit}})',
                count: row.heldConflictCountForClient,
                qty: formatQuantityDecimal(row.heldConflictQuantityForClient),
                unit: row.unit,
              })}
            </Badge>
          ) : (
            <Badge variant="success">
              {t('marketplaceAllocations.attributed', { defaultValue: 'Attributed' })}
            </Badge>
          ),
      },
    ],
    [t]
  );

  const subscriptionColumns: ColumnDefinition<ClientAttributedSubscriptionItem>[] = useMemo(
    () => [
      {
        title: t('marketplaceAllocations.columns.product', { defaultValue: 'Product' }),
        dataIndex: 'productName' as const,
        kind: 'name' as const,
        render: (_: unknown, row) => row.productName,
      },
      {
        title: t('marketplaceAllocations.columns.subscription', { defaultValue: 'Subscription' }),
        dataIndex: 'subscriptionLabel' as const,
        kind: 'text' as const,
        keep: 2,
        render: (_: unknown, row) => row.subscriptionLabel,
      },
      {
        title: t('marketplaceAllocations.columns.provider', { defaultValue: 'Provider' }),
        dataIndex: 'providerLabel' as const,
        kind: 'text' as const,
        keep: 4,
        render: (_: unknown, row) => row.providerLabel,
      },
      {
        title: t('marketplaceAllocations.columns.term', { defaultValue: 'Term' }),
        dataIndex: 'commitmentTerm',
        kind: 'text',
        keep: 5,
        render: (_: unknown, row) =>
          [row.commitmentTerm, row.billingTerm].filter(Boolean).join(' / ') || '—',
      },
      {
        title: t('marketplaceAllocations.columns.quantity', { defaultValue: 'Attributed quantity' }),
        dataIndex: 'quantity',
        kind: 'number',
        keep: 1,
        render: (_: unknown, row) =>
          row.quantity !== null
            ? `${formatQuantityDecimal(row.quantity)}${row.unit ? ` ${row.unit}` : ''}`
            : '—',
      },
      {
        title: t('marketplaceAllocations.columns.status', { defaultValue: 'Status' }),
        dataIndex: 'status',
        kind: 'status',
        keep: 3,
        render: (val: string) => <Badge variant="info">{val}</Badge>,
      },
    ],
    [t]
  );

  return (
    <Card id="client-marketplace-allocations-panel">
      <CardHeader className="flex flex-row items-start justify-between gap-block">
        <div>
          <CardTitle>
            {t('marketplaceAllocations.title', {
              defaultValue: 'Subscriptions & shared-pool allocations',
            })}
          </CardTitle>
          <CardDescription>
            {t('marketplaceAllocations.description', {
              defaultValue:
                'Client-scoped licence attributions and direct subscriptions. Unallocated pool residuals remain at pool level and are never attributed to a client.',
            })}
          </CardDescription>
        </div>
        <Button
          id="client-marketplace-allocations-refresh"
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void load()}
          disabled={loading}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t('common:actions.refresh', { defaultValue: 'Refresh' })}
        </Button>
      </CardHeader>
      <CardContent className="space-y-block">
        {error && (
          <Alert id="client-marketplace-allocations-error" variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {loading ? (
          <LoadingIndicator
            layout="stacked"
            className="py-empty"
            text={t('marketplaceAllocations.loading', {
              defaultValue: 'Loading client subscriptions and allocations...',
            })}
            spinnerProps={{ size: 'sm' }}
          />
        ) : data ? (
          <>
            {data.hasAnyHeldConflicts && (
              <Alert id="client-marketplace-held-conflicts-alert" variant="warning">
                <AlertDescription className="flex items-center gap-toolbar">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>
                    {t('marketplaceAllocations.heldConflictsNotice', {
                      defaultValue:
                        '{{count}} assignment conflict(s) involving this client are currently held pending identity resolution and are excluded from automatic attribution.',
                      count: data.totalHeldConflictCount,
                    })}
                  </span>
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-head">
              <h4 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('marketplaceAllocations.sharedPoolsHeading', {
                  defaultValue: 'Shared-pool allocations',
                })}
              </h4>
              {data.poolAllocations.length === 0 ? (
                <p className="text-sm text-[rgb(var(--color-text-500))]">
                  {t('marketplaceAllocations.noPoolAllocations', {
                    defaultValue: 'No shared-pool allocations are attributed to this client.',
                  })}
                </p>
              ) : (
                <DataTable
                  id="client-marketplace-pool-allocations-table"
                  data={data.poolAllocations}
                  columns={poolColumns}
                  pagination={false}
                />
              )}
            </div>

            <div className="space-y-head border-t border-[rgb(var(--color-border-200))] pt-block">
              <h4 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('marketplaceAllocations.subscriptionsHeading', {
                  defaultValue: 'Attributed subscriptions',
                })}
              </h4>
              {data.attributedSubscriptions.length === 0 ? (
                <p className="text-sm text-[rgb(var(--color-text-500))]">
                  {t('marketplaceAllocations.noSubscriptions', {
                    defaultValue: 'No direct supplier subscriptions are mapped to this client.',
                  })}
                </p>
              ) : (
                <DataTable
                  id="client-marketplace-subscriptions-table"
                  data={data.attributedSubscriptions}
                  columns={subscriptionColumns}
                  pagination={false}
                />
              )}
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
