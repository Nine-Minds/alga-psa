'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'react-hot-toast';
import type { CheckoutHolderKind, ColumnDefinition } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { ListCard } from '@alga-psa/ui/components/ListToolbar';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { CheckOutDialog, type CheckOutConfirmPayload } from '@alga-psa/assets/components/checkouts/CheckOutDialog';
import {
  approveClientStockProductCheckout,
  checkOutClientStockProduct,
  getClientStockPoolPendingRequests,
  getClientStockPools,
  rejectClientStockProductCheckout,
  type ClientStockPoolItem,
  type ClientStockPoolPendingRequest,
  type ClientStockPoolsResult,
  type StockPoolProductRole,
} from '../actions/clientStockPoolActions';

const ROLE_ORDER: readonly StockPoolProductRole[] = ['accessory', 'consumable', 'component'];

const ACCESSORY_CONSUMABLE_HOLDERS: readonly CheckoutHolderKind[] = [
  'contact',
  'user',
  'location',
  'client',
];

const COMPONENT_HOLDERS: readonly CheckoutHolderKind[] = ['asset'];

export interface ClientStockPoolsSectionProps {
  clientId: string;
}

export function ClientStockPoolsSection({ clientId }: ClientStockPoolsSectionProps) {
  const { t } = useTranslation('features/inventory');
  const [data, setData] = useState<ClientStockPoolsResult | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const assetCheckoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  // Loading and disabled both read as off, so gated UI never flickers in.
  const assetCheckoutEnabled = !assetCheckoutFlag.loading && assetCheckoutFlag.enabled;
  const [pendingRequests, setPendingRequests] = useState<ClientStockPoolPendingRequest[]>([]);
  const [busyCheckoutId, setBusyCheckoutId] = useState<string | null>(null);

  const [activeItem, setActiveItem] = useState<ClientStockPoolItem | null>(null);
  const [quantityInput, setQuantityInput] = useState('1');

  const loadPools = useCallback(async () => {
    try {
      setLoadError(null);
      const result = await getClientStockPools(clientId);
      if (isActionPermissionError(result)) {
        setPermissionDenied(true);
        setData(null);
        return;
      }
      if (isActionMessageError(result)) {
        setLoadError(getErrorMessage(result));
        return;
      }
      setPermissionDenied(false);
      setData(result);
    } catch (error) {
      setLoadError(
        error instanceof Error
          ? error.message
          : t('stockPools.loadError', 'Unable to load spare-stock pools right now.'),
      );
    }
  }, [clientId, t]);

  const loadPending = useCallback(async () => {
    if (!assetCheckoutEnabled) {
      setPendingRequests([]);
      return;
    }
    try {
      const result = await getClientStockPoolPendingRequests(clientId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setPendingRequests([]);
        return;
      }
      setPendingRequests(result);
    } catch {
      setPendingRequests([]);
    }
  }, [clientId, assetCheckoutEnabled]);

  useEffect(() => {
    void loadPools();
  }, [loadPools]);

  useEffect(() => {
    void loadPending();
  }, [loadPending]);

  const pendingCountByPool = useMemo(() => {
    const counts = new Map<string, number>();
    for (const request of pendingRequests) {
      const key = `${request.location_id}:${request.service_id}`;
      counts.set(key, (counts.get(key) ?? 0) + request.quantity);
    }
    return counts;
  }, [pendingRequests]);

  const decideRequest = async (request: ClientStockPoolPendingRequest, decision: 'approve' | 'reject') => {
    setBusyCheckoutId(request.checkout_id);
    try {
      const result =
        decision === 'approve'
          ? await approveClientStockProductCheckout(request.checkout_id)
          : await rejectClientStockProductCheckout(request.checkout_id);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
      } else {
        toast.success(
          decision === 'approve'
            ? t('stockPools.pending.approved', 'Request approved.')
            : t('stockPools.pending.rejected', 'Request rejected.'),
        );
      }
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t('stockPools.pending.failed', 'Unable to update this request right now.'),
      );
    } finally {
      setBusyCheckoutId(null);
      await Promise.all([loadPools(), loadPending()]);
    }
  };

  const groupedItems = useMemo(() => {
    const groups: Record<StockPoolProductRole, ClientStockPoolItem[]> = {
      accessory: [],
      consumable: [],
      component: [],
    };
    for (const item of data?.items ?? []) {
      groups[item.asset_role].push(item);
    }
    return groups;
  }, [data]);

  const openActionDialog = (item: ClientStockPoolItem) => {
    setActiveItem(item);
    setQuantityInput('1');
  };

  const parsedQuantity = Number(quantityInput);
  const isQuantityValid =
    activeItem !== null &&
    quantityInput.trim() !== '' &&
    Number.isInteger(parsedQuantity) &&
    parsedQuantity >= 1 &&
    parsedQuantity <= activeItem.available;

  const roleGroupHeading = (role: StockPoolProductRole): string => {
    switch (role) {
      case 'accessory':
        return t('stockPools.roles.accessories', 'Accessories');
      case 'consumable':
        return t('stockPools.roles.consumables', 'Consumables');
      case 'component':
        return t('stockPools.roles.components', 'Components');
    }
  };

  const roleActionLabel = (role: StockPoolProductRole): string => {
    switch (role) {
      case 'accessory':
        return t('stockPools.actions.checkOut', 'Check out');
      case 'consumable':
        return t('stockPools.actions.issue', 'Issue');
      case 'component':
        return t('stockPools.actions.install', 'Install');
    }
  };

  const roleSubmittingLabel = (role: StockPoolProductRole): string => {
    switch (role) {
      case 'accessory':
        return t('stockPools.actions.checkingOut', 'Checking out…');
      case 'consumable':
        return t('stockPools.actions.issuing', 'Issuing…');
      case 'component':
        return t('stockPools.actions.installing', 'Installing…');
    }
  };

  const roleDialogTitle = (role: StockPoolProductRole): string => {
    switch (role) {
      case 'accessory':
        return t('stockPools.dialog.checkOutTitle', 'Check out accessory');
      case 'consumable':
        return t('stockPools.dialog.issueTitle', 'Issue consumable');
      case 'component':
        return t('stockPools.dialog.installTitle', 'Install component');
    }
  };

  const roleSuccessMessage = (role: StockPoolProductRole): string => {
    switch (role) {
      case 'accessory':
        return t('stockPools.toast.checkedOut', 'Accessory checked out.');
      case 'consumable':
        return t('stockPools.toast.issued', 'Consumable issued.');
      case 'component':
        return t('stockPools.toast.installed', 'Component installed.');
    }
  };

  const handleConfirm = async ({ holder, expectedCheckinAt, note }: CheckOutConfirmPayload) => {
    if (!activeItem) return;
    const quantity = Number(quantityInput);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > activeItem.available) {
      throw new Error(
        t('stockPools.dialog.quantityInvalid', 'Enter a whole number between 1 and {{max}}.', {
          max: activeItem.available,
        }),
      );
    }

    const result = await checkOutClientStockProduct({
      clientId,
      serviceId: activeItem.service_id,
      stockLocationId: activeItem.location_id,
      quantity,
      holder,
      expectedCheckinAt: activeItem.asset_role === 'consumable' ? null : expectedCheckinAt,
      note,
    });

    if (isActionMessageError(result) || isActionPermissionError(result)) {
      throw new Error(getErrorMessage(result));
    }

    toast.success(roleSuccessMessage(activeItem.asset_role));
    await loadPools();
  };

  if (permissionDenied) {
    return null;
  }

  if (loadError) {
    return (
      <div
        id="client-stock-pools-error"
        className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile flex items-center justify-between gap-toolbar"
      >
        <p className="text-sm text-[rgb(var(--color-text-700))]">{loadError}</p>
        <Button id="client-stock-pools-retry" variant="outline" size="sm" onClick={() => void loadPools()}>
          {t('common.retry', 'Retry')}
        </Button>
      </div>
    );
  }

  if (!data) {
    return null;
  }

  if (data.locationCount === 0 && data.items.length === 0) {
    return null;
  }

  const visibleRoles = ROLE_ORDER.filter((role) => groupedItems[role].length > 0);

  const buildColumns = (role: StockPoolProductRole): ColumnDefinition<ClientStockPoolItem>[] => {
    const cols: ColumnDefinition<ClientStockPoolItem>[] = [
      {
        title: t('stockPools.columns.product', 'Product'),
        dataIndex: 'service_name',
        kind: 'name',
        render: (_: unknown, rec: ClientStockPoolItem) => (
          <div className="min-w-0">
            <div className="font-medium text-[rgb(var(--color-text-900))]">
              {rec.service_name || t('stock.unnamedProduct', 'Unnamed product')}
            </div>
            {rec.sku ? (
              <div className="text-xs text-[rgb(var(--color-text-500))]">{rec.sku}</div>
            ) : null}
            {assetCheckoutEnabled && pendingCountByPool.get(`${rec.location_id}:${rec.service_id}`) ? (
              <div
                id={`client-stock-pool-pending-${rec.location_id}-${rec.service_id}`}
                className="mt-fact"
              >
                <Badge variant="warning" size="sm">
                  {t('stockPools.pending.count', '{{count}} pending', {
                    count: pendingCountByPool.get(`${rec.location_id}:${rec.service_id}`),
                  })}
                </Badge>
              </div>
            ) : null}
          </div>
        ),
      },
      {
        title: t('stockPools.columns.location', 'Location'),
        dataIndex: 'location_name',
        kind: 'text',
        keep: 2,
        render: (value: string) => (
          <span className="text-sm text-[rgb(var(--color-text-700))]">{value}</span>
        ),
      },
      {
        title: t('stockPools.columns.onHand', 'On hand'),
        dataIndex: 'quantity_on_hand',
        kind: 'number',
        keep: 1,
        headerClassName: 'text-right',
        cellClassName: 'text-right tabular-nums',
        render: (_: unknown, rec: ClientStockPoolItem) => (
          <div className="text-right tabular-nums">
            <span className="font-medium text-[rgb(var(--color-text-900))]">
              {rec.quantity_on_hand.toLocaleString()}
            </span>
            {rec.available !== rec.quantity_on_hand ? (
              <div className="text-xs text-[rgb(var(--color-text-500))]">
                {t('stockPools.availableCount', '{{count}} available', { count: rec.available })}
              </div>
            ) : null}
          </div>
        ),
      },
      {
        title: t('stockPools.columns.checkedOut', 'Checked out'),
        dataIndex: 'checked_out',
        kind: 'number',
        keep: 3,
        headerClassName: 'text-right',
        cellClassName: 'text-right tabular-nums',
        render: (_: unknown, rec: ClientStockPoolItem) =>
          role === 'consumable' ? (
            <span className="text-[rgb(var(--color-text-500))]">{t('common.emptyValue', '—')}</span>
          ) : (
            <span className="text-[rgb(var(--color-text-700))]">{rec.checked_out.toLocaleString()}</span>
          ),
      },
    ];

    if (data.canManageStock) {
      cols.push({
        title: t('common.actions', 'Actions'),
        dataIndex: 'service_id',
        kind: 'actions',
        keep: 'always',
        headerClassName: 'text-right',
        render: (_: unknown, rec: ClientStockPoolItem) => (
          <div className="flex justify-end">
            <Button
              id={`client-stock-pool-action-${rec.location_id}-${rec.service_id}`}
              variant="outline"
              size="sm"
              disabled={rec.available <= 0}
              onClick={() => openActionDialog(rec)}
            >
              {roleActionLabel(role)}
            </Button>
          </div>
        ),
      });
    }

    return cols;
  };

  return (
    <ListCard
      id="client-stock-pools-section"
      className="overflow-hidden border border-[rgb(var(--color-border-200))] shadow-none"
    >
      <div className="flex items-center justify-between gap-toolbar px-tile-x py-list-row border-b border-[rgb(var(--color-border-200))]">
        <div>
          <h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
            {t('stockPools.title', 'Spare-stock pools')}
          </h2>
          <p className="text-xs text-[rgb(var(--color-text-500))] mt-title">
            {t(
              'stockPools.subtitle',
              'Accessories, consumables, and components held at this client’s stock locations.',
            )}
          </p>
        </div>
      </div>

      {visibleRoles.length === 0 ? (
        <div className="p-card">
          <EmptyState
            title={t('stockPools.emptyTitle', 'No spare stock yet')}
            description={t(
              'stockPools.emptyDescription',
              'Receive accessory, consumable, or component products into this client’s stock locations to check out, issue, or install them here.',
            )}
          />
        </div>
      ) : (
        <div className="divide-y divide-[rgb(var(--color-border-200))]">
          {visibleRoles.map((role) => {
            const rows = groupedItems[role];
            return (
              <div key={role} id={`client-stock-pool-group-${role}`}>
                <div className="flex items-center gap-toolbar px-tile-x py-tile-y bg-[rgb(var(--color-background))]">
                  <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                    {roleGroupHeading(role)}
                  </h3>
                  <Badge variant="secondary" size="sm">
                    {rows.length}
                  </Badge>
                </div>
                <DataTable
                  id={`client-stock-pool-table-${role}`}
                  data={rows}
                  columns={buildColumns(role)}
                  pagination={false}
                />
              </div>
            );
          })}
        </div>
      )}

      {assetCheckoutEnabled && pendingRequests.length > 0 ? (
        <div
          id="client-stock-pool-pending-requests"
          className="border-t border-[rgb(var(--color-border-200))]"
        >
          <div className="px-tile-x py-tile-y bg-[rgb(var(--color-background))]">
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('stockPools.pending.title', 'Pending requests')}
            </h3>
          </div>
          <ul className="divide-y divide-[rgb(var(--color-border-200))]">
            {pendingRequests.map((request) => {
              const pool = (data.items).find(
                (item) =>
                  item.service_id === request.service_id && item.location_id === request.location_id,
              );
              return (
                <li
                  key={request.checkout_id}
                  id={`client-stock-pool-request-${request.checkout_id}`}
                  className="flex items-center justify-between gap-toolbar px-card-x py-list-row"
                >
                  <div className="min-w-0 text-sm">
                    <div className="font-medium text-[rgb(var(--color-text-900))]">
                      {t('stockPools.pending.summary', '{{product}} × {{quantity}}', {
                        product: pool?.service_name || t('stock.unnamedProduct', 'Unnamed product'),
                        quantity: request.quantity,
                      })}
                    </div>
                    <div className="text-xs text-[rgb(var(--color-text-500))]">
                      {t('stockPools.pending.requestedBy', 'Requested by {{name}} on {{date}}', {
                        name: request.requester_name || t('common.emptyValue', '—'),
                        date: request.requested_at
                          ? new Date(request.requested_at).toLocaleDateString()
                          : t('common.emptyValue', '—'),
                      })}
                    </div>
                  </div>
                  {data.canManageStock ? (
                    <div className="flex gap-toolbar">
                      <Button
                        id={`client-stock-pool-approve-${request.checkout_id}`}
                        size="sm"
                        disabled={busyCheckoutId !== null}
                        onClick={() => void decideRequest(request, 'approve')}
                      >
                        {t('stockPools.pending.approve', 'Approve')}
                      </Button>
                      <Button
                        id={`client-stock-pool-reject-${request.checkout_id}`}
                        variant="outline"
                        size="sm"
                        disabled={busyCheckoutId !== null}
                        onClick={() => void decideRequest(request, 'reject')}
                      >
                        {t('stockPools.pending.reject', 'Reject')}
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {activeItem ? (
        <CheckOutDialog
          id="client-stock-pool-checkout-dialog"
          isOpen={true}
          onClose={() => setActiveItem(null)}
          clientId={clientId}
          clientName={data.clientName}
          allowedHolderKinds={
            activeItem.asset_role === 'component'
              ? COMPONENT_HOLDERS
              : ACCESSORY_CONSUMABLE_HOLDERS
          }
          defaultHolderKind={activeItem.asset_role === 'component' ? 'asset' : 'contact'}
          title={roleDialogTitle(activeItem.asset_role)}
          submitLabel={roleActionLabel(activeItem.asset_role)}
          submittingLabel={roleSubmittingLabel(activeItem.asset_role)}
          showExpectedCheckin={activeItem.asset_role !== 'consumable'}
          isSubmitDisabled={!isQuantityValid}
          itemSummary={t(
            'stockPools.dialog.itemSummary',
            '{{product}} — {{location}} ({{available}} available)',
            {
              product: activeItem.service_name || t('stock.unnamedProduct', 'Unnamed product'),
              location: activeItem.location_name,
              available: activeItem.available,
            },
          )}
          extraFields={
            <div className="space-y-fact">
              <NumericInput
                id="client-stock-pool-quantity"
                label={t('common.quantity', 'Quantity')}
                required
                maxDecimals={0}
                min={1}
                max={activeItem.available}
                value={textToNumber(quantityInput)}
                onChange={(value) => setQuantityInput(numberToText(value))}
              />
              {!isQuantityValid ? (
                <p
                  id="client-stock-pool-quantity-error"
                  className="text-xs text-[rgb(var(--badge-error-text))]"
                >
                  {t(
                    'stockPools.dialog.quantityInvalid',
                    'Enter a whole number between 1 and {{max}}.',
                    { max: activeItem.available },
                  )}
                </p>
              ) : null}
            </div>
          }
          onConfirm={handleConfirm}
        />
      ) : null}
    </ListCard>
  );
}
