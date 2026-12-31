'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { Check, LogIn, X } from 'lucide-react';
import type { AssetCheckoutRecord, AssetCheckoutViewer } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  approveAssetCheckout,
  rejectAssetCheckout,
  requestAssetCheckin,
} from '../../actions/assetCheckoutActions';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';
import { requestedCheckoutControl } from './checkoutUiUtils';

function errorMessageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export interface RequestedCheckoutControlsProps {
  /** Prefix for element IDs, so the holder row and the panel never share an ID. */
  idPrefix: string;
  assetId: string;
  checkout: AssetCheckoutRecord;
  viewer: AssetCheckoutViewer | null | undefined;
  /** Approve/Reject also need `asset:update` on the asset; hidden without it (the server enforces it anyway). */
  canUpdate: boolean;
}

/**
 * S25 / F093: controls for a checkout in `requested` state. The requester sees a pending
 * state, a different approver sees Approve and Reject (Reject asks for a note), everyone
 * else sees nothing beyond the Requested badge the parent renders.
 */
export function RequestedCheckoutControls({
  idPrefix,
  assetId,
  checkout,
  viewer,
  canUpdate,
}: RequestedCheckoutControlsProps) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState('');
  const [rejectError, setRejectError] = useState<string | null>(null);

  const control = requestedCheckoutControl(checkout, viewer);
  if (!control || control === 'badge_only') return null;

  if (control === 'pending') {
    return (
      <span id={`${idPrefix}-request-pending`} className="text-xs text-[rgb(var(--color-text-500))]">
        {t('assetCheckouts.requests.pendingApproval', { defaultValue: 'Requested, awaiting approval' })}
      </span>
    );
  }

  if (!canUpdate) return null;

  const refresh = () => void mutate(matchAssetCacheKeys([assetId]));

  const handleApprove = async () => {
    setBusy('approve');
    try {
      unwrapAssetActionResult(await approveAssetCheckout(checkout.checkout_id));
      toast.success(t('assetCheckouts.requests.approveSuccess', { defaultValue: 'Checkout approved' }));
      refresh();
    } catch (error) {
      toast.error(
        errorMessageOf(error, t('assetCheckouts.requests.approveFailed', { defaultValue: 'Failed to approve checkout.' }))
      );
    } finally {
      setBusy(null);
    }
  };

  const handleReject = async () => {
    if (busy !== null) return;
    const note = rejectNote.trim();
    if (!note) {
      setRejectError(t('assetCheckouts.requests.rejectNoteRequired', { defaultValue: 'Enter a reason for rejecting this request.' }));
      return;
    }
    setBusy('reject');
    setRejectError(null);
    try {
      unwrapAssetActionResult(await rejectAssetCheckout(checkout.checkout_id, { note }));
      toast.success(t('assetCheckouts.requests.rejectSuccess', { defaultValue: 'Request rejected' }));
      setRejectOpen(false);
      setRejectNote('');
      refresh();
    } catch (error) {
      const message = errorMessageOf(
        error,
        t('assetCheckouts.requests.rejectFailed', { defaultValue: 'Failed to reject request.' })
      );
      setRejectError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  };

  const closeReject = () => {
    if (busy) return;
    setRejectOpen(false);
    setRejectNote('');
    setRejectError(null);
  };

  return (
    <>
      <div className="flex items-center gap-1">
        <Button
          id={`${idPrefix}-approve-button`}
          type="button"
          variant="outline"
          size="sm"
          className="h-6 px-2 text-xs"
          disabled={busy !== null}
          onClick={() => void handleApprove()}
        >
          <Check className="h-3 w-3 mr-1" aria-hidden="true" />
          {t('assetCheckouts.requests.approve', { defaultValue: 'Approve' })}
        </Button>
        <Button
          id={`${idPrefix}-reject-button`}
          type="button"
          variant="outline"
          size="sm"
          className="h-6 px-2 text-xs"
          disabled={busy !== null}
          onClick={() => setRejectOpen(true)}
        >
          <X className="h-3 w-3 mr-1" aria-hidden="true" />
          {t('assetCheckouts.requests.reject', { defaultValue: 'Reject' })}
        </Button>
      </div>

      <Dialog width="small"
        id={`${idPrefix}-reject-dialog`}
        isOpen={rejectOpen}
        onClose={closeReject}
        title={t('assetCheckouts.requests.rejectTitle', { defaultValue: 'Reject checkout request' })}
        footer={
          <FormActions
            id="checkout-request-controls"
            form="checkout-request-controls-form"
            mode="create"
            cancelId={`${idPrefix}-reject-cancel`}
            saveId={`${idPrefix}-reject-confirm`}
            saveLabel={t('assetCheckouts.requests.rejectConfirm', { defaultValue: 'Reject request' })}
            onCancel={closeReject}
            isSaving={busy !== null}
          />
        }
      >
        <DialogContent>
          <Form id="checkout-request-controls-form" onSubmit={() => void handleReject()}>
            <FormField label={t('assetCheckouts.requests.rejectNoteLabel', { defaultValue: 'Reason for rejection' })}>
              <TextArea
              id={`${idPrefix}-reject-note`}
              value={rejectNote}
              onChange={(event) => {
                setRejectNote(event.target.value);
                setRejectError(null);
              }}
              disabled={busy !== null}
              rows={3}
            />
            </FormField>
            {rejectError ? (
              <div
                id={`${idPrefix}-reject-error`}
                role="alert"
                className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]"
              >
                {rejectError}
              </div>
            ) : null}
          </Form>
        </DialogContent>
      </Dialog>
    </>
  );
}

export interface RequestCheckinButtonProps {
  idPrefix: string;
  assetId: string;
  checkoutId: string;
}

/** S25 strict custody: the user holding an open checkout asks an approver to check it in. */
export function RequestCheckinButton({ idPrefix, assetId, checkoutId }: RequestCheckinButtonProps) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);

  const handleClick = async () => {
    setBusy(true);
    try {
      unwrapAssetActionResult(await requestAssetCheckin(checkoutId));
      toast.success(t('assetCheckouts.requests.checkinRequestSuccess', { defaultValue: 'Check-in requested' }));
      void mutate(matchAssetCacheKeys([assetId]));
    } catch (error) {
      toast.error(
        errorMessageOf(
          error,
          t('assetCheckouts.requests.checkinRequestFailed', { defaultValue: 'Failed to request check-in.' })
        )
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      id={`${idPrefix}-request-checkin-button`}
      type="button"
      variant="outline"
      size="sm"
      className="h-6 px-2 text-xs flex-shrink-0"
      disabled={busy}
      onClick={() => void handleClick()}
    >
      <LogIn className="h-3 w-3 mr-1" aria-hidden="true" />
      {t('assetCheckouts.requests.requestCheckin', { defaultValue: 'Request check-in' })}
    </Button>
  );
}
