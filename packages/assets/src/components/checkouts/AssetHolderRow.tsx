'use client';

import React, { useState } from 'react';
import useSWR from 'swr';
import { ArrowLeftRight, LogIn, LogOut, Pencil } from 'lucide-react';
import type { AssetCheckoutRecord, AssetCheckoutViewer } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import { useSWRConfig } from 'swr';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getAssetCheckouts, resendAssetCheckoutAcceptance } from '../../actions/assetCheckoutActions';
import { assetActionErrorMessage, isAssetActionError, unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { useAssetSurfaceControls } from '../../context/AssetSurfaceAccessContext';
import { CheckoutHolderChip } from './CheckoutHolderChip';
import { CheckInDialog } from './CheckInDialog';
import { CheckOutDialog } from './CheckOutDialog';
import { MarkAcceptedDialog } from './MarkAcceptedDialog';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';
import { EditExpectedCheckinDialog } from './EditExpectedCheckinDialog';
import { RequestCheckinButton, RequestedCheckoutControls } from './CheckoutRequestControls';
import {
  acceptanceBadgeVariant,
  acceptanceStateLabel,
  assetCheckoutsCacheKey,
  formatExpectedCheckinDate,
  strictCustodyControl,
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
  /** Optional overrides for controlled rendering/testing (S25); used with `openCheckoutOverride`. */
  pendingCheckoutOverride?: AssetCheckoutRecord | null;
  viewerOverride?: AssetCheckoutViewer | null;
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
  pendingCheckoutOverride,
  viewerOverride,
}: AssetHolderRowProps) {
  const { t } = useTranslation('msp/assets');
  const { canUpdate } = useAssetSurfaceControls();
  const [checkOutOpen, setCheckOutOpen] = useState(false);
  const [checkOutTransfer, setCheckOutTransfer] = useState(false);
  const [checkInOpen, setCheckInOpen] = useState(false);
  const [editDueOpen, setEditDueOpen] = useState(false);
  const [markAcceptedOpen, setMarkAcceptedOpen] = useState(false);
  const [resending, setResending] = useState(false);
  const { mutate } = useSWRConfig();
  const assetCheckoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutEnabled = !assetCheckoutFlag.loading && assetCheckoutFlag.enabled;

  const shouldFetch = Boolean(assetId) && !sharedWorkspace && openCheckoutOverride === undefined;
  const { data } = useSWR(
    shouldFetch ? assetCheckoutsCacheKey(assetId) : null,
    async ([, aid]) => unwrapAssetActionResult(await getAssetCheckouts(aid))
  );

  if (sharedWorkspace) {
    return (
      <div id="asset-shared-workspace-row" className="flex justify-between gap-block min-w-0">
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
  // S25: a checkout waiting for approval (`state='requested'`) is shown as the holder until it is approved or rejected.
  const pendingCheckout =
    pendingCheckoutOverride !== undefined
      ? pendingCheckoutOverride
      : (data?.checkouts.find((entry) => entry.state === 'requested' && !entry.checked_in_at) ?? null);
  const viewer = viewerOverride !== undefined ? viewerOverride : (data?.viewer ?? null);
  const shownCheckout = openCheckout ?? pendingCheckout;
  const custody = openCheckout ? strictCustodyControl(openCheckout, viewer) : 'none';
  // Under strict custody the holder can never close their own checkout, and a pending check-in
  // request can only be closed by an approver (the engine enforces both).
  const canCloseOpenCheckout = custody === 'none' || custody === 'approver_checkin';
  const formattedDueDate = openCheckout ? formatExpectedCheckinDate(openCheckout.expected_checkin_at) : null;
  const acceptanceVariant = openCheckout ? acceptanceBadgeVariant(openCheckout.acceptance_state) : null;
  // S31: Resend / Mark accepted need `asset_checkout:approve` (the actions' gate), so they show to approvers only.
  const acceptanceActionable =
    assetCheckoutEnabled
    && canUpdate
    && viewer?.can_approve === true
    && openCheckout != null
    && (openCheckout.acceptance_state === 'pending' || openCheckout.acceptance_state === 'declined');

  const handleResend = async () => {
    if (!openCheckout || resending) return;
    setResending(true);
    try {
      const result = await resendAssetCheckoutAcceptance(openCheckout.checkout_id);
      if (isAssetActionError(result)) {
        toast.error(assetActionErrorMessage(result));
        return;
      }
      toast.success(
        result.emailed
          ? t('assetCheckouts.acceptanceControls.resendEmailed', { defaultValue: 'New acceptance link emailed to the holder' })
          : t('assetCheckouts.acceptanceControls.resendIssuedOnly', { defaultValue: 'New acceptance link issued, but not emailed' })
      );
      void mutate(matchAssetCacheKeys([assetId]));
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t('assetCheckouts.acceptanceControls.resendFailed', { defaultValue: 'Failed to resend the acceptance request.' })
      );
    } finally {
      setResending(false);
    }
  };
  const itemSummary = [assetName, assetTag].filter(Boolean).join(' · ') || undefined;

  return (
    <>
      <div id="asset-holder-row" className="space-y-fact min-w-0">
        <div className="flex items-start justify-between gap-toolbar min-w-0">
          <span className="text-[rgb(var(--color-text-500))] flex-shrink-0 pt-0.5">
            {t('assetCheckouts.holderRow.heldBy', { defaultValue: 'Held by' })}
          </span>
          <div className="flex flex-col items-end gap-fact min-w-0">
            <div className="flex items-center gap-1.5 min-w-0 max-w-full">
              {shownCheckout ? (
                <CheckoutHolderChip
                  id="asset-holder-chip"
                  holderKind={shownCheckout.holder_kind}
                  holderId={shownCheckout.holder_id}
                  holderName={shownCheckout.holder_name}
                  holderClientId={shownCheckout.holder_client_id}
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
                    {canCloseOpenCheckout ? (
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
                    ) : null}
                    {custody === 'none' ? (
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
                    ) : null}
                  </div>
                ) : pendingCheckout ? null : (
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

            {pendingCheckout && !openCheckout ? (
              <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs">
                <Badge id="asset-holder-requested-badge" variant="warning" size="sm">
                  {t('assetCheckouts.badges.requested', { defaultValue: 'Requested' })}
                </Badge>
                {pendingCheckout.requested_by_name ? (
                  <span id="asset-holder-requested-by" className="text-[rgb(var(--color-text-500))]">
                    {t('assetCheckouts.requests.requestedBy', {
                      defaultValue: 'Requested by {{name}}',
                      name: pendingCheckout.requested_by_name,
                    })}
                  </span>
                ) : null}
                <RequestedCheckoutControls
                  idPrefix="asset-holder"
                  assetId={assetId}
                  checkout={pendingCheckout}
                  viewer={viewer}
                  canUpdate={canUpdate}
                />
              </div>
            ) : null}

            {openCheckout && custody === 'request_checkin' ? (
              <div className="flex items-center justify-end">
                <RequestCheckinButton
                  idPrefix="asset-holder"
                  assetId={assetId}
                  checkoutId={openCheckout.checkout_id}
                />
              </div>
            ) : null}

            {openCheckout && custody === 'checkin_pending' ? (
              <span id="asset-holder-checkin-pending" className="text-xs text-[rgb(var(--color-text-500))]">
                {t('assetCheckouts.requests.checkinPending', {
                  defaultValue: 'Check-in requested, awaiting an approver',
                })}
              </span>
            ) : null}

            {openCheckout && custody === 'blocked' ? (
              <span id="asset-holder-checkin-requested" className="text-xs text-[rgb(var(--color-text-500))]">
                {t('assetCheckouts.requests.checkinRequestedBy', {
                  defaultValue: 'Check-in requested by {{name}}',
                  name: openCheckout.checkin_requested_by_name ?? '',
                })}
              </span>
            ) : null}

            {openCheckout && custody === 'approver_checkin' ? (
              <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs">
                <span id="asset-holder-checkin-requested" className="text-[rgb(var(--color-text-700))]">
                  {t('assetCheckouts.requests.checkinRequestedBy', {
                    defaultValue: 'Check-in requested by {{name}}',
                    name: openCheckout.checkin_requested_by_name ?? '',
                  })}
                </span>
                {canUpdate ? (
                  <Button
                    id="asset-holder-checkin-requested-checkin-button"
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-xs flex-shrink-0"
                    onClick={() => setCheckInOpen(true)}
                  >
                    <LogIn className="h-3 w-3 mr-1" aria-hidden="true" />
                    {t('assetCheckouts.actions.checkIn', { defaultValue: 'Check in' })}
                  </Button>
                ) : null}
              </div>
            ) : null}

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

                {acceptanceActionable ? (
                  <>
                    <Button
                      id="asset-holder-acceptance-resend-button"
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-5 px-1.5 text-xs"
                      disabled={resending}
                      onClick={() => void handleResend()}
                    >
                      {t('assetCheckouts.acceptanceControls.resend', { defaultValue: 'Resend' })}
                    </Button>
                    <Button
                      id="asset-holder-acceptance-mark-button"
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-5 px-1.5 text-xs"
                      onClick={() => setMarkAcceptedOpen(true)}
                    >
                      {t('assetCheckouts.acceptanceControls.markAccepted', { defaultValue: 'Mark accepted' })}
                    </Button>
                  </>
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
          showInternalHolders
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

      {acceptanceActionable && openCheckout ? (
        <MarkAcceptedDialog
          id="asset-mark-accepted-dialog"
          isOpen={markAcceptedOpen}
          onClose={() => setMarkAcceptedOpen(false)}
          assetId={assetId}
          checkoutId={openCheckout.checkout_id}
          holderName={openCheckout.holder_name}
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
