'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import type { CheckoutHolderKind } from '@alga-psa/types';
import type { CheckOutResult, CheckoutHolderRef } from '@alga-psa/shared/models/assetCheckoutModel';
import { toCalendarDateString } from '@alga-psa/core';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { checkOutAsset } from '../../actions/assetCheckoutActions';
import { getAssetCheckoutSettings } from '../../actions/assetCheckoutSettingsActions';
import { assetActionErrorMessage, isAssetActionError } from '../../actions/assetActionErrors';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';
import { DEFAULT_CHECKOUT_HOLDER_KINDS } from './checkoutUiUtils';
import { HolderPicker } from './HolderPicker';

export interface CheckOutConfirmPayload {
  holder: CheckoutHolderRef;
  expectedCheckinAt: string | null;
  note: string | null;
}

export interface CheckOutDialogProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  /** Asset ID to check out when using the default `checkOutAsset` action. */
  assetId?: string;
  clientId: string;
  /** Optional display name for `clientId` (avoids an extra lookup for client-owned `client` holder lock). */
  clientName?: string | null;
  /** Item ownership: MSP-owned items unlock cross-client pickers for contact, location, and client holders (F087). */
  ownership?: 'client' | 'msp';
  /** Asset ID excluded from the asset-holder picker (defaults to `assetId`). */
  excludeAssetId?: string;
  /** Allowed holder kinds in the segmented control. Defaults to contact, user, location, asset, client. */
  allowedHolderKinds?: readonly CheckoutHolderKind[];
  /** S25 / F092: offer the Internal holder group (MSP users + own-company contacts) for MSP-owned items. */
  showInternalHolders?: boolean;
  /** Initial holder kind when opening the dialog. */
  defaultHolderKind?: CheckoutHolderKind;
  /** Optional item summary displayed at the top of the dialog. */
  itemSummary?: string;
  /** Optional dialog title override. */
  title?: string;
  /** Optional submit button label override (e.g. "Issue" or "Install"). */
  submitLabel?: string;
  /** Optional submitting button label override (e.g. "Issuing..." or "Installing..."). */
  submittingLabel?: string;
  /** Whether to render the expected check-in date picker (default true; false for non-returnable consumables). */
  showExpectedCheckin?: boolean;
  /** Additional submit disable flag (e.g. when injected `extraFields` has invalid input). */
  isSubmitDisabled?: boolean;
  /** Pass true to atomically transfer an already-checked-out asset. */
  transfer?: boolean;
  /** Extension point for later slices (email toggles, etc.). */
  extraFields?: React.ReactNode;
  /** Custom confirm handler for reusable non-asset flows (licenses, accessories, etc.). */
  onConfirm?: (payload: CheckOutConfirmPayload) => Promise<void>;
  /** Called after default `checkOutAsset` succeeds. */
  onCheckedOut?: (result: CheckOutResult) => void;
}

/**
 * Reusable Check Out dialog (F019).
 *
 * In Slice S13 this renders only the base controls:
 * - Holder kind segmented control (Contact, User, Location, Asset by default)
 * - Holder picker per kind using standard UI components
 * - Optional expected check-in date (blank by default)
 * - Optional note
 *
 * Later slices plug additional holder kinds, defaults, or controls via props.
 */
export function CheckOutDialog({
  id = 'asset-checkout-dialog',
  isOpen,
  onClose,
  assetId,
  clientId,
  clientName,
  ownership = 'client',
  excludeAssetId,
  allowedHolderKinds = DEFAULT_CHECKOUT_HOLDER_KINDS,
  showInternalHolders = false,
  defaultHolderKind,
  itemSummary,
  title,
  submitLabel,
  submittingLabel,
  showExpectedCheckin = true,
  isSubmitDisabled = false,
  transfer = false,
  extraFields,
  onConfirm,
  onCheckedOut,
}: CheckOutDialogProps) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const assetCheckoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutEnabled = !assetCheckoutFlag.loading && assetCheckoutFlag.enabled;

  const isMspOwned = ownership === 'msp';
  const effectiveExcludedAssetId = excludeAssetId ?? assetId ?? null;
  const initialKind = useMemo<CheckoutHolderKind>(() => {
    if (defaultHolderKind && allowedHolderKinds.includes(defaultHolderKind)) {
      return defaultHolderKind;
    }
    return allowedHolderKinds[0] ?? 'contact';
  }, [allowedHolderKinds, defaultHolderKind]);

  const [holderKind, setHolderKind] = useState<CheckoutHolderKind>(initialKind);
  const [holderId, setHolderId] = useState('');
  const [expectedCheckinDate, setExpectedCheckinDate] = useState<Date | undefined>(undefined);
  const expectedCheckinTouchedRef = useRef(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Tenant receipt settings (loaded with the checkout settings) and the technician's explicit choice.
  const [emailOnCheckout, setEmailOnCheckout] = useState(false);
  const [notifyEffectiveHolder, setNotifyEffectiveHolder] = useState(false);
  const [notifyHolderChoice, setNotifyHolderChoice] = useState<boolean | null>(null);
  // S31: tenant default for "Requires acceptance" and the technician's explicit choice (null = follow the default).
  const [defaultRequiresAcceptance, setDefaultRequiresAcceptance] = useState(false);
  const [requiresAcceptanceChoice, setRequiresAcceptanceChoice] = useState<boolean | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    expectedCheckinTouchedRef.current = false;
    setHolderKind(initialKind);
    setHolderId(!isMspOwned && initialKind === 'client' ? clientId : '');
    setExpectedCheckinDate(undefined);
    setNote('');
    setNotifyHolderChoice(null);
    setRequiresAcceptanceChoice(null);
    setErrorMessage(null);
  }, [isOpen, initialKind, clientId, isMspOwned]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;

    void getAssetCheckoutSettings()
      .then((result) => {
        if (!active) return;
        if (!result || isAssetActionError(result)) return;
        setDefaultRequiresAcceptance(result.default_requires_acceptance === true);
        if (expectedCheckinTouchedRef.current) return;
        setEmailOnCheckout(result.email_holders_on_checkout === true);
        setNotifyEffectiveHolder(result.notify_effective_holder === true);
        const defaultDays = result.default_checkout_period_days;
        if (typeof defaultDays === 'number' && Number.isInteger(defaultDays) && defaultDays >= 1) {
          const today = new Date();
          setExpectedCheckinDate(
            new Date(today.getFullYear(), today.getMonth(), today.getDate() + defaultDays),
          );
        }
      })
      .catch((err) => {
        console.error('Error loading asset checkout settings:', err);
      });

    return () => {
      active = false;
    };
  }, [isOpen]);

  const handleClose = () => {
    if (saving) return;
    onClose();
  };

  const formId = `${id}-form`;

  // Only the default asset flow sends receipts. A contact or user holder can receive mail directly;
  // an asset holder only through its effective contact (A5), when the tenant allows that.
  // A location has no effective contact, so the subscriber never mails it: no checkbox.
  const canEmailHolder =
    !onConfirm
    && emailOnCheckout
    && (holderKind === 'contact'
      || holderKind === 'user'
      || (holderKind === 'asset' && notifyEffectiveHolder));
  // PRD: default on for contact holders only; every other eligible holder is opt-in.
  const notifyHolder = canEmailHolder && (notifyHolderChoice ?? holderKind === 'contact');

  // S31: acceptance applies to person holders only (contact or user), only on the default asset flow, and only
  // behind the `asset-checkout` flag. With the flag off nothing here renders or is sent.
  const canRequireAcceptance =
    assetCheckoutEnabled && !onConfirm && (holderKind === 'contact' || holderKind === 'user');
  const requiresAcceptance = canRequireAcceptance && (requiresAcceptanceChoice ?? defaultRequiresAcceptance);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedHolderId = holderId.trim();
    if (!trimmedHolderId) {
      setErrorMessage(
        t('assetCheckouts.checkOut.errors.holderRequired', {
          defaultValue: 'Select a holder before checking out.',
        })
      );
      return;
    }

    setSaving(true);
    setErrorMessage(null);

    // Serialize local calendar date safely without UTC off-by-one-day drift.
    const expectedCheckinAt = showExpectedCheckin && expectedCheckinDate
      ? (toCalendarDateString(expectedCheckinDate) ?? null)
      : null;
    const trimmedNote = note.trim() || null;
    const holder: CheckoutHolderRef = { kind: holderKind, id: trimmedHolderId };

    try {
      if (onConfirm) {
        await onConfirm({ holder, expectedCheckinAt, note: trimmedNote });
        onClose();
        return;
      }

      if (!assetId) {
        throw new Error('Asset ID is required to check out an asset');
      }

      const result = await checkOutAsset(assetId, holder, {
        expectedCheckinAt,
        note: trimmedNote,
        source: 'manual',
        transfer,
        ...(notifyHolder ? { notifyHolder: true } : {}),
        ...(requiresAcceptance ? { requiresAcceptance: true } : {}),
      });

      if (isAssetActionError(result)) {
        const message = assetActionErrorMessage(result);
        setErrorMessage(message);
        toast.error(message);
        return;
      }

      if (result.checkout.state === 'requested') {
        toast.success(
          t('assetCheckouts.checkOut.requested', {
            defaultValue: 'Checkout requested — awaiting approval',
          })
        );
      } else {
        toast.success(
          transfer
            ? t('assetCheckouts.checkOut.transferSuccess', {
                defaultValue: 'Asset transferred',
              })
            : t('assetCheckouts.checkOut.success', {
                defaultValue: 'Asset checked out',
              })
        );
      }
      void mutate(matchAssetCacheKeys([assetId]));
      onCheckedOut?.(result);
      onClose();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : t('assetCheckouts.checkOut.errors.failed', {
              defaultValue: 'Failed to check out asset.',
            });
      setErrorMessage(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const dialogTitle =
    title ??
    (transfer
      ? t('assetCheckouts.checkOut.transferTitle', {
          defaultValue: 'Transfer asset',
        })
      : t('assetCheckouts.checkOut.title', {
          defaultValue: 'Check out asset',
        }));

  const holderKindHeading = transfer
    ? t('assetCheckouts.checkOut.transferToLabel', { defaultValue: 'Transfer to' })
    : t('assetCheckouts.checkOut.holderKindLabel', { defaultValue: 'Check out to' });

  const footer = (
    <div className="flex justify-end gap-toolbar">
      <Button
        id={`${id}-cancel`}
        type="button"
        variant="ghost"
        disabled={saving}
        onClick={handleClose}
      >
        {t('common.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        id={`${id}-submit`}
        type="button"
        disabled={saving || !holderId.trim() || isSubmitDisabled}
        onClick={() => (document.getElementById(formId) as HTMLFormElement | null)?.requestSubmit()}
      >
        {saving
          ? transfer
            ? t('assetCheckouts.checkOut.transferring', { defaultValue: 'Transferring...' })
            : (submittingLabel ?? t('assetCheckouts.checkOut.submitting', { defaultValue: 'Checking out...' }))
          : transfer
            ? t('assetCheckouts.checkOut.transferSubmit', { defaultValue: 'Transfer' })
            : (submitLabel ?? t('assetCheckouts.checkOut.submit', { defaultValue: 'Check out' }))}
      </Button>
    </div>
  );

  return (
    <Dialog
      id={id}
      isOpen={isOpen}
      onClose={handleClose}
      title={dialogTitle}
      className="max-w-lg"
      allowOverflow
      footer={footer}
    >
      <DialogContent className="max-h-[65vh] overflow-y-auto">
        <form id={formId} onSubmit={handleSubmit} className="mt-2 space-y-field">
          {itemSummary ? (
            <div
              id={`${id}-item-summary`}
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-3 py-2 text-sm text-[rgb(var(--color-text-700))]"
            >
              {itemSummary}
            </div>
          ) : null}

          {errorMessage ? (
            <div
              id={`${id}-error`}
              role="alert"
              className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]"
            >
              {errorMessage}
            </div>
          ) : null}

          <HolderPicker
            id={id}
            value={{ kind: holderKind, id: holderId }}
            onChange={(next) => {
              // The tech's receipt choice belongs to a holder kind; picking a holder keeps it.
              if (next.kind !== holderKind) setNotifyHolderChoice(null);
              setHolderKind(next.kind);
              setHolderId(next.id);
              setErrorMessage(null);
            }}
            clientId={clientId}
            clientName={clientName}
            ownership={ownership}
            excludeAssetId={effectiveExcludedAssetId}
            allowedHolderKinds={allowedHolderKinds}
            showInternal={showInternalHolders}
            kindHeading={holderKindHeading}
            disabled={saving}
            active={isOpen}
          />

          {showExpectedCheckin ? (
            <div className="space-y-label">
              <Label htmlFor={`${id}-expected-checkin`}>
                {t('assetCheckouts.checkOut.expectedCheckinLabel', {
                  defaultValue: 'Expected check-in date',
                })}
              </Label>
              <DatePicker
                id={`${id}-expected-checkin`}
                label={t('assetCheckouts.checkOut.expectedCheckinLabel', {
                  defaultValue: 'Expected check-in date',
                })}
                value={expectedCheckinDate}
                onChange={(nextDate) => {
                  expectedCheckinTouchedRef.current = true;
                  setExpectedCheckinDate(nextDate);
                }}
                clearable={true}
                disabled={saving}
                placeholder={t('assetCheckouts.checkOut.placeholders.expectedCheckin', {
                  defaultValue: 'Optional return date',
                })}
              />
            </div>
          ) : null}

          <div className="space-y-fact">
            <TextArea
              id={`${id}-note`}
              label={t('assetCheckouts.checkOut.noteLabel', { defaultValue: 'Note' })}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t('assetCheckouts.checkOut.placeholders.note', {
                defaultValue: 'Optional checkout note',
              })}
              disabled={saving}
              rows={3}
            />
          </div>

          {canEmailHolder ? (
            <Checkbox
              id={`${id}-email-holder`}
              label={t('assetCheckouts.checkOut.emailHolderLabel', { defaultValue: 'Email the holder' })}
              checked={notifyHolder}
              onChange={(event) => setNotifyHolderChoice(event.target.checked)}
              disabled={saving}
            />
          ) : null}

          {canRequireAcceptance ? (
            <div className="space-y-fact">
              <Switch
                id={`${id}-requires-acceptance`}
                className=""
                label={t('assetCheckouts.acceptanceControls.requiresAcceptanceLabel', {
                  defaultValue: 'Requires acceptance',
                })}
                checked={requiresAcceptance}
                onCheckedChange={(checked) => setRequiresAcceptanceChoice(checked)}
                disabled={saving}
              />
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('assetCheckouts.acceptanceControls.requiresAcceptanceHint', {
                  defaultValue: 'The holder is asked to accept the checkout agreement.',
                })}
              </p>
            </div>
          ) : null}

          {extraFields}
        </form>
      </DialogContent>
    </Dialog>
  );
}
