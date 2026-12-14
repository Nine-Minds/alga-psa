'use client';

import React, { useState } from 'react';
import useSWR from 'swr';
import { ArrowLeftRight, LogIn, LogOut, Pencil } from 'lucide-react';
import type { AssetCheckoutRecord } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getAssetCheckouts } from '../../actions/assetCheckoutActions';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { useAssetSurfaceControls } from '../../context/AssetSurfaceAccessContext';
import { CheckoutHolderChip } from './CheckoutHolderChip';
import { CheckInDialog } from './CheckInDialog';
import { CheckOutDialog } from './CheckOutDialog';
import { EditExpectedCheckinDialog } from './EditExpectedCheckinDialog';
import {
  acceptanceBadgeVariant,
  acceptanceStateLabel,
  assetCheckoutsCacheKey,
  formatExpectedCheckinDate,
} from './checkoutUiUtils';

export interface AssetHolderRowProps {
  assetId: string;
  clientId: string;
  clientName?: string | null;
  ownership?: 'client' | 'msp';
  assetName?: string | null;
  assetTag?: string | null;
  currentStatus?: string | null;
  /** Set when the asset is a shared-workspace member (FR-E4). */
  sharedWorkspace?: { group_id: string; name: string; user_count: number } | null;
  /** Optional override for controlled rendering/testing; when omitted, reads via SWR. */
  openCheckoutOverride?: AssetCheckoutRecord | null;
}

/**
 * Identity tile Held-by row rendered when the `asset-checkout` feature flag is on (F018).
 *
 * Kept separate from `AssetAssigneeRow.tsx` so flag-off behavior and existing
 * assignee contract tests remain untouched.
 */
export function AssetHolderRow({
  assetId,
  clientId,
  clientName,
  ownership = 'client',
  assetName,
  assetTag,
  currentStatus,
  sharedWorkspace,
  openCheckoutOverride,
}: AssetHolderRowProps) {
  const { t } = useTranslation('msp/assets');
  const { canUpdate } = useAssetSurfaceControls();
  const [checkOutOpen, setCheckOutOpen] = useState(false);
  const [checkOutTransfer, setCheckOutTransfer] = useState(false);
  const [checkInOpen, setCheckInOpen] = useState(false);
  const [editDueOpen, setEditDueOpen] = useState(false);

  const shouldFetch = Boolean(assetId) && !sharedWorkspace && openCheckoutOverride === undefined;
  const { data } = useSWR(
    shouldFetch ? assetCheckoutsCacheKey(assetId) : null,
    async ([, aid]) => unwrapAssetActionResult(await getAssetCheckouts(aid))
  );

  if (sharedWorkspace) {
    return (
      <div id="asset-shared-workspace-row" className="flex justify-between gap-3 min-w-0">
        <span className="text-[rgb(var(--color-text-500))] flex-shrink-0">
          {t('assetBento.sharedWorkspace', { defaultValue: 'Shared workspace' })}
        </span>
        <span className="font-medium text-[rgb(var(--color-text-800))] truncate text-right">
          {t('assetBento.sharedWorkspaceValue', {
            defaultValue: '{{name}} · {{count}} people',
            name: sharedWorkspace.name,
            count: sharedWorkspace.user_count,
          })}
        </span>
      </div>
    );
  }

  const openCheckout =
    openCheckoutOverride !== undefined ? openCheckoutOverride : (data?.open_checkout ?? null);
  const formattedDueDate = openCheckout ? formatExpectedCheckinDate(openCheckout.expected_checkin_at) : null;
  const acceptanceVariant = openCheckout ? acceptanceBadgeVariant(openCheckout.acceptance_state) : null;
  const itemSummary = [assetName, assetTag].filter(Boolean).join(' · ') || undefined;

  return (
    <>
      <div id="asset-holder-row" className="space-y-1.5 min-w-0">
        <div className="flex items-start justify-between gap-2 min-w-0">
          <span className="text-[rgb(var(--color-text-500))] flex-shrink-0 pt-0.5">
            {t('assetCheckouts.holderRow.heldBy', { defaultValue: 'Held by' })}
          </span>
          <div className="flex flex-col items-end gap-1 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0 max-w-full">
              {openCheckout ? (
                <CheckoutHolderChip
                  id="asset-holder-chip"
                  holderKind={openCheckout.holder_kind}
                  holderId={openCheckout.holder_id}
                  holderName={openCheckout.holder_name}
                  holderClientId={openCheckout.holder_client_id}
                  revalidateAssetId={assetId}
                />
              ) : (
                <span
                  id="asset-holder-unassigned"
                  className="font-medium text-[rgb(var(--color-text-500))] truncate text-right"
                >
                  {t('assetCheckouts.holderRow.available', { defaultValue: 'Available' })}
                </span>
              )}

              {canUpdate ? (
                openCheckout ? (
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <Button
                      id="asset-transfer-button"
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-xs flex-shrink-0"
                      onClick={() => {
                        setCheckOutTransfer(true);
                        setCheckOutOpen(true);
                      }}
                    >
                      <ArrowLeftRight className="h-3 w-3 mr-1" aria-hidden="true" />
                      {t('assetCheckouts.actions.transfer', { defaultValue: 'Transfer' })}
                    </Button>
                    <Button
                      id="asset-checkin-button"
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-xs flex-shrink-0"
                      onClick={() => setCheckInOpen(true)}
                    >
                      <LogIn className="h-3 w-3 mr-1" aria-hidden="true" />
                      {t('assetCheckouts.actions.checkIn', { defaultValue: 'Check in' })}
                    </Button>
                  </div>
                ) : (
                  <Button
                    id="asset-checkout-button"
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-xs flex-shrink-0"
                    onClick={() => {
                      setCheckOutTransfer(false);
                      setCheckOutOpen(true);
                    }}
                  >
                    <LogOut className="h-3 w-3 mr-1" aria-hidden="true" />
                    {t('assetCheckouts.actions.checkOut', { defaultValue: 'Check out' })}
                  </Button>
                )
              ) : null}
            </div>

            {openCheckout && (formattedDueDate || openCheckout.is_overdue || acceptanceVariant || canUpdate) ? (
              <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs">
                {formattedDueDate ? (
                  <span
                    id="asset-holder-expected-checkin"
                    className={
                      openCheckout.is_overdue
                        ? 'text-[rgb(var(--badge-error-text))] font-medium'
                        : 'text-[rgb(var(--color-text-500))]'
                    }
                  >
                    {t('assetCheckouts.holderRow.dueDate', {
                      defaultValue: 'Due {{date}}',
                      date: formattedDueDate,
                    })}
                  </span>
                ) : null}

                {canUpdate ? (
                  <Button
                    id="asset-edit-expected-checkin-button"
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-5 px-1.5 text-xs"
                    aria-label={t('assetCheckouts.holderRow.editDueDate', { defaultValue: 'Edit expected check-in date' })}
                    onClick={() => setEditDueOpen(true)}
                  >
                    <Pencil className="h-3 w-3 mr-1" aria-hidden="true" />
                    {formattedDueDate
                      ? t('assetCheckouts.holderRow.editDueDateShort', { defaultValue: 'Edit' })
                      : t('assetCheckouts.holderRow.setDueDate', { defaultValue: 'Set due date' })}
                  </Button>
                ) : null}

                {openCheckout.is_overdue ? (
                  <Badge id="asset-holder-overdue-badge" variant="error" size="sm">
                    {t('assetCheckouts.badges.overdue', { defaultValue: 'Overdue' })}
                  </Badge>
                ) : null}

                {acceptanceVariant ? (
                  <Badge id="asset-holder-acceptance-badge" variant={acceptanceVariant} size="sm">
                    {acceptanceStateLabel(t, openCheckout.acceptance_state)}
                  </Badge>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {canUpdate ? (
        <CheckOutDialog
          id="asset-checkout-dialog"
          isOpen={checkOutOpen}
          onClose={() => setCheckOutOpen(false)}
          assetId={assetId}
          clientId={clientId}
          clientName={clientName}
          ownership={ownership}
          transfer={checkOutTransfer}
          itemSummary={itemSummary}
        />
      ) : null}

      {canUpdate && openCheckout ? (
        <EditExpectedCheckinDialog
          id="asset-edit-expected-checkin-dialog"
          isOpen={editDueOpen}
          onClose={() => setEditDueOpen(false)}
          assetId={assetId}
          checkoutId={openCheckout.checkout_id}
          currentExpectedCheckinAt={openCheckout.expected_checkin_at}
          holderSummary={
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[rgb(var(--color-text-500))]">
                {t('assetCheckouts.editExpectedCheckin.heldBy', { defaultValue: 'Held by:' })}
              </span>
              <CheckoutHolderChip
                id="asset-edit-expected-checkin-holder-chip"
                holderKind={openCheckout.holder_kind}
                holderId={openCheckout.holder_id}
                holderName={openCheckout.holder_name}
                holderClientId={openCheckout.holder_client_id}
              />
            </div>
          }
        />
      ) : null}

      {canUpdate && openCheckout ? (
        <CheckInDialog
          id="asset-checkin-dialog"
          isOpen={checkInOpen}
          onClose={() => setCheckInOpen(false)}
          assetId={assetId}
          clientId={clientId}
          checkoutId={openCheckout.checkout_id}
          currentStatus={currentStatus}
          holderKind={openCheckout.holder_kind}
          holderSummary={
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[rgb(var(--color-text-500))]">
                {t('assetCheckouts.checkIn.checkingInFrom', { defaultValue: 'Checking in from:' })}
              </span>
              <CheckoutHolderChip
                id="asset-checkin-dialog-holder-chip"
                holderKind={openCheckout.holder_kind}
                holderId={openCheckout.holder_id}
                holderName={openCheckout.holder_name}
                holderClientId={openCheckout.holder_client_id}
              />
            </div>
          }
        />
      ) : null}
    </>
  );
}
