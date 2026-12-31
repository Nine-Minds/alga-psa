'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import type { CheckoutHolderKind, IClientLocation } from '@alga-psa/types';
import type { CheckInResult } from '@alga-psa/shared/models/assetCheckoutModel';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { checkInAsset } from '../../actions/assetCheckoutActions';
import { getAssetCheckoutSettings } from '../../actions/assetCheckoutSettingsActions';
import { assetActionErrorMessage, isAssetActionError } from '../../actions/assetActionErrors';
import { getClientLocationsForAssets } from '../../actions/clientLookupActions';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';
import { buildAssetStatusOptions, useAssetStatusRegistry } from '../shared/useAssetStatusOptions';
import { resolveDefaultCheckInStatus } from './checkoutUiUtils';

const KEEP_CURRENT_LOCATION = '__keep_current_location__';

export interface CheckInDialogProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  assetId: string;
  clientId: string;
  checkoutId: string;
  currentStatus?: string | null;
  holderSummary?: React.ReactNode;
  /**
   * Kind of the current holder. The receipt checkbox shows for contact and user holders, and for
   * asset holders when the tenant notifies the effective holder (locations have no effective contact). Omit to hide it.
   */
  holderKind?: CheckoutHolderKind | null;
  onCheckedIn?: (result: CheckInResult) => void;
}

/**
 * Reusable Check In dialog (F020).
 *
 * Captures:
 * - Optional condition note
 * - Status (defaults to the tenant's first active `'deployable'` status)
 * - Optional return location ("Keep current location" omits `locationId` so the engine preserves it)
 */
export function CheckInDialog({
  id = 'asset-checkin-dialog',
  isOpen,
  onClose,
  assetId,
  clientId,
  checkoutId,
  currentStatus,
  holderSummary,
  holderKind,
  onCheckedIn,
}: CheckInDialogProps) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const { statuses } = useAssetStatusRegistry(isOpen);

  const [note, setNote] = useState('');
  const [status, setStatus] = useState<string>(() => resolveDefaultCheckInStatus(statuses, currentStatus));
  const [locationChoice, setLocationChoice] = useState<string>(KEEP_CURRENT_LOCATION);
  const [locations, setLocations] = useState<IClientLocation[]>([]);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const userTouchedStatusRef = useRef(false);
  const [emailOnCheckin, setEmailOnCheckin] = useState(false);
  const [notifyEffectiveHolder, setNotifyEffectiveHolder] = useState(false);
  const [notifyHolderChoice, setNotifyHolderChoice] = useState<boolean | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    userTouchedStatusRef.current = false;
    setNote('');
    setLocationChoice(KEEP_CURRENT_LOCATION);
    setNotifyHolderChoice(null);
    setErrorMessage(null);
    setStatus(resolveDefaultCheckInStatus(statuses, currentStatus));
  }, [isOpen, currentStatus]);

  // Once the tenant status registry resolves, update the default status unless the user already changed it.
  useEffect(() => {
    if (!isOpen || userTouchedStatusRef.current || statuses === null) return;
    setStatus(resolveDefaultCheckInStatus(statuses, currentStatus));
  }, [isOpen, statuses, currentStatus]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void getAssetCheckoutSettings()
      .then((result) => {
        if (!active || !result || isAssetActionError(result)) return;
        setEmailOnCheckin(result.email_holders_on_checkin === true);
        setNotifyEffectiveHolder(result.notify_effective_holder === true);
      })
      .catch((error) => {
        console.error('Error loading asset checkout settings:', error);
      });
    return () => {
      active = false;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !clientId) return;
    let mounted = true;
    void getClientLocationsForAssets(clientId)
      .then((rows) => {
        if (mounted) setLocations(Array.isArray(rows) ? rows : []);
      })
      .catch((error) => {
        console.error('Error loading client locations for check-in:', error);
        if (mounted) setLocations([]);
      });
    return () => {
      mounted = false;
    };
  }, [isOpen, clientId]);

  const statusOptions = useMemo(
    () => buildAssetStatusOptions(statuses, t, currentStatus),
    [statuses, t, currentStatus]
  );

  const locationOptions = useMemo<SelectOption[]>(
    () => [
      {
        value: KEEP_CURRENT_LOCATION,
        label: t('assetCheckouts.checkIn.keepCurrentLocation', {
          defaultValue: 'Keep current location',
        }),
      },
      ...locations.map((loc) => ({
        value: loc.location_id,
        label: loc.location_name?.trim() || t('assetCheckouts.holderKinds.location', { defaultValue: 'Location' }),
      })),
    ],
    [locations, t]
  );

  const handleClose = () => {
    if (saving) return;
    onClose();
  };

  const formId = `${id}-form`;

  const canEmailHolder =
    emailOnCheckin
    && (holderKind === 'contact'
      || holderKind === 'user'
      || (holderKind === 'asset' && notifyEffectiveHolder));
  // Same default as check-out: on for contact holders, opt-in for the rest.
  const notifyHolder = canEmailHolder && (notifyHolderChoice ?? holderKind === 'contact');

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    setErrorMessage(null);

    const trimmedNote = note.trim() || null;
    const locationId =
      locationChoice && locationChoice !== KEEP_CURRENT_LOCATION ? locationChoice : undefined;

    try {
      const result = await checkInAsset(checkoutId, {
        note: trimmedNote,
        status: status || undefined,
        ...(locationId ? { locationId } : {}),
        ...(notifyHolder ? { notifyHolder: true } : {}),
      });

      if (isAssetActionError(result)) {
        const message = assetActionErrorMessage(result);
        setErrorMessage(message);
        toast.error(message);
        return;
      }

      toast.success(
        t('assetCheckouts.checkIn.success', {
          defaultValue: 'Asset checked in',
        })
      );
      void mutate(matchAssetCacheKeys([assetId]));
      onCheckedIn?.(result);
      onClose();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : t('assetCheckouts.checkIn.errors.failed', {
              defaultValue: 'Failed to check in asset.',
            });
      setErrorMessage(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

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
        disabled={saving}
        onClick={() => (document.getElementById(formId) as HTMLFormElement | null)?.requestSubmit()}
      >
        {saving
          ? t('assetCheckouts.checkIn.submitting', { defaultValue: 'Checking in...' })
          : t('assetCheckouts.checkIn.submit', { defaultValue: 'Check in' })}
      </Button>
    </div>
  );

  return (
    <Dialog
      id={id}
      isOpen={isOpen}
      onClose={handleClose}
      title={t('assetCheckouts.checkIn.title', { defaultValue: 'Check in asset' })}
      className="max-w-md"
      allowOverflow
      footer={footer}
    >
      <DialogContent>
        <form id={formId} onSubmit={handleSubmit} className="mt-2 space-y-field">
          {holderSummary ? (
            <div
              id={`${id}-holder-summary`}
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-3 py-2 text-sm text-[rgb(var(--color-text-700))]"
            >
              {holderSummary}
            </div>
          ) : null}

          <div className="space-y-fact">
            <CustomSelect
              id={`${id}-status`}
              label={t('assetCheckouts.checkIn.statusLabel', { defaultValue: 'Status after check-in' })}
              options={statusOptions}
              value={status}
              onValueChange={(value) => {
                userTouchedStatusRef.current = true;
                setStatus(value);
                setErrorMessage(null);
              }}
              disabled={saving}
            />
          </div>

          <div className="space-y-fact">
            <CustomSelect
              id={`${id}-location`}
              label={t('assetCheckouts.checkIn.locationLabel', {
                defaultValue: 'Return location (optional)',
              })}
              options={locationOptions}
              value={locationChoice}
              onValueChange={(value) => {
                setLocationChoice(value || KEEP_CURRENT_LOCATION);
                setErrorMessage(null);
              }}
              disabled={saving}
            />
          </div>

          <div className="space-y-fact">
            <TextArea
              id={`${id}-note`}
              label={t('assetCheckouts.checkIn.noteLabel', { defaultValue: 'Condition note' })}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t('assetCheckouts.checkIn.placeholders.note', {
                defaultValue: 'Optional condition or return note',
              })}
              disabled={saving}
              rows={3}
            />
          </div>

          {canEmailHolder ? (
            <Checkbox
              id={`${id}-email-holder`}
              label={t('assetCheckouts.checkIn.emailHolderLabel', { defaultValue: 'Email the holder' })}
              checked={notifyHolder}
              onChange={(event) => setNotifyHolderChoice(event.target.checked)}
              disabled={saving}
            />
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
        </form>
      </DialogContent>
    </Dialog>
  );
}
