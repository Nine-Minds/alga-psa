'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { Building2, HardDrive, MapPin, User, UserCog, type LucideIcon } from 'lucide-react';
import {
  isLicensedUserType,
  type CheckoutHolderKind,
  type IClientLocation,
  type IContact,
} from '@alga-psa/types';
import type { CheckOutResult, CheckoutHolderRef } from '@alga-psa/shared/models/assetCheckoutModel';
import { toCalendarDateString } from '@alga-psa/core';
import { AsyncSearchableSelect } from '@alga-psa/ui/components/AsyncSearchableSelect';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { listAssets } from '../../actions/assetActions';
import { checkOutAsset } from '../../actions/assetCheckoutActions';
import { getAssetCheckoutSettings } from '../../actions/assetCheckoutSettingsActions';
import { assetActionErrorMessage, isAssetActionError, unwrapAssetActionResult } from '../../actions/assetActionErrors';
import {
  getClientByIdForAssets,
  getClientContactsForAssets,
  getClientLocationsForAssets,
} from '../../actions/clientLookupActions';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';
import { useCustodyUsers } from '../custody/custodyClient';
import { DEFAULT_CHECKOUT_HOLDER_KINDS, holderKindLabel } from './checkoutUiUtils';

const KIND_ICONS: Record<CheckoutHolderKind, LucideIcon> = {
  contact: User,
  user: UserCog,
  location: MapPin,
  asset: HardDrive,
  client: Building2,
};

const ASSET_PICKER_PAGE_SIZE = 15;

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
  /** Extension point for later slices (acceptance, email toggles, etc.). */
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
  const [targetClientId, setTargetClientId] = useState('');
  const [resolvedOwnClientName, setResolvedOwnClientName] = useState<string | null>(
    clientName?.trim() || null
  );
  const [selectedAssetLabel, setSelectedAssetLabel] = useState('');
  const [expectedCheckinDate, setExpectedCheckinDate] = useState<Date | undefined>(undefined);
  const expectedCheckinTouchedRef = useRef(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Tenant receipt settings (loaded with the checkout settings) and the technician's explicit choice.
  const [emailOnCheckout, setEmailOnCheckout] = useState(false);
  const [notifyEffectiveHolder, setNotifyEffectiveHolder] = useState(false);
  const [notifyHolderChoice, setNotifyHolderChoice] = useState<boolean | null>(null);

  const [contacts, setContacts] = useState<IContact[]>([]);
  const [locations, setLocations] = useState<IClientLocation[]>([]);
  const rawInternalUsers = useCustodyUsers(isOpen && allowedHolderKinds.includes('user'));

  // Match validateAndResolveHolder: active licensed MSP users only.
  const eligibleUsers = useMemo(
    () => rawInternalUsers.filter((user) => user.is_inactive === false && isLicensedUserType(user.user_type)),
    [rawInternalUsers]
  );

  useEffect(() => {
    if (!isOpen) return;
    expectedCheckinTouchedRef.current = false;
    setHolderKind(initialKind);
    setHolderId(!isMspOwned && initialKind === 'client' ? clientId : '');
    setTargetClientId('');
    setSelectedAssetLabel('');
    setExpectedCheckinDate(undefined);
    setNote('');
    setNotifyHolderChoice(null);
    setErrorMessage(null);
  }, [isOpen, initialKind, clientId, isMspOwned]);

  // Resolve client display name for locked client-owned `client` holder display (never render raw UUID).
  useEffect(() => {
    const trimmed = clientName?.trim() || null;
    if (trimmed) {
      setResolvedOwnClientName(trimmed);
      return;
    }
    if (!isOpen || isMspOwned || !clientId || !allowedHolderKinds.includes('client')) {
      setResolvedOwnClientName(null);
      return;
    }
    let mounted = true;
    void getClientByIdForAssets(clientId)
      .then((client) => {
        if (mounted) setResolvedOwnClientName(client?.client_name?.trim() || null);
      })
      .catch((err) => {
        console.error('Error loading client name for checkout:', err);
        if (mounted) setResolvedOwnClientName(null);
      });
    return () => {
      mounted = false;
    };
  }, [isOpen, isMspOwned, clientId, clientName, allowedHolderKinds]);

  // For MSP-owned items, contacts/locations are scoped to the user-selected target client.
  // For client-owned items, contacts/locations are always scoped to the asset's owning client.
  const lookupClientId = isMspOwned ? targetClientId : clientId;

  useEffect(() => {
    if (!isOpen) return;
    let active = true;

    void getAssetCheckoutSettings()
      .then((result) => {
        if (!active || expectedCheckinTouchedRef.current) return;
        if (!result || isAssetActionError(result)) return;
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

  useEffect(() => {
    if (!isOpen || !lookupClientId) {
      setContacts([]);
      setLocations([]);
      return;
    }
    let mounted = true;

    if (allowedHolderKinds.includes('contact')) {
      void getClientContactsForAssets(lookupClientId)
        .then((rows) => {
          if (mounted) setContacts(Array.isArray(rows) ? rows : []);
        })
        .catch((err) => {
          console.error('Error loading client contacts for checkout:', err);
          if (mounted) setContacts([]);
        });
    }

    if (allowedHolderKinds.includes('location')) {
      void getClientLocationsForAssets(lookupClientId)
        .then((rows) => {
          if (mounted) setLocations(Array.isArray(rows) ? rows : []);
        })
        .catch((err) => {
          console.error('Error loading client locations for checkout:', err);
          if (mounted) setLocations([]);
        });
    }

    return () => {
      mounted = false;
    };
  }, [isOpen, lookupClientId, allowedHolderKinds]);

  const locationOptions = useMemo<SelectOption[]>(
    () =>
      locations.map((loc) => ({
        value: loc.location_id,
        label: loc.location_name?.trim() || t('assetCheckouts.holderKinds.location', { defaultValue: 'Location' }),
      })),
    [locations, t]
  );

  const loadAssetOptions = useCallback(
    async ({ search, page, limit }: { search: string; page: number; limit: number }) => {
      const response = unwrapAssetActionResult(
        await listAssets({
          client_id: clientId,
          search: search || undefined,
          page,
          limit,
        })
      );
      const filtered = effectiveExcludedAssetId
        ? response.assets.filter((item) => item.asset_id !== effectiveExcludedAssetId)
        : response.assets;
      const excludedCount = response.assets.length - filtered.length;
      return {
        options: filtered.map((item) => ({
          value: item.asset_id,
          label: item.name,
          secondaryLabel: item.asset_tag || undefined,
        })),
        total: Math.max(0, response.total - excludedCount),
      };
    },
    [clientId, effectiveExcludedAssetId]
  );

  const handleKindChange = (nextKind: CheckoutHolderKind) => {
    if (nextKind === holderKind) return;
    setHolderKind(nextKind);
    setHolderId(!isMspOwned && nextKind === 'client' ? clientId : '');
    setTargetClientId('');
    setSelectedAssetLabel('');
    setNotifyHolderChoice(null);
    setErrorMessage(null);
  };

  const handleTargetClientChange = (nextClientId: string | null) => {
    const normalized = nextClientId ?? '';
    if (normalized === targetClientId) return;
    setTargetClientId(normalized);
    setHolderId('');
    setContacts([]);
    setLocations([]);
    setErrorMessage(null);
  };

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
      });

      if (isAssetActionError(result)) {
        const message = assetActionErrorMessage(result);
        setErrorMessage(message);
        toast.error(message);
        return;
      }

      toast.success(
        transfer
          ? t('assetCheckouts.checkOut.transferSuccess', {
              defaultValue: 'Asset transferred',
            })
          : t('assetCheckouts.checkOut.success', {
              defaultValue: 'Asset checked out',
            })
      );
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
    <div className="flex justify-end gap-2">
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
        <form id={formId} onSubmit={handleSubmit} className="mt-2 space-y-4">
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

          <div className="space-y-1.5">
            <Label>{holderKindHeading}</Label>
            <div
              id={`${id}-kind-group`}
              role="tablist"
              aria-label={holderKindHeading}
              className="grid gap-1.5"
              style={{ gridTemplateColumns: `repeat(${allowedHolderKinds.length}, minmax(0, 1fr))` }}
            >
              {allowedHolderKinds.map((kind) => {
                const Icon = KIND_ICONS[kind] ?? User;
                const active = holderKind === kind;
                return (
                  <button
                    key={kind}
                    id={`${id}-kind-${kind}`}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    disabled={saving}
                    onClick={() => handleKindChange(kind)}
                    className={`flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-2 text-xs font-medium transition-colors ${
                      active
                        ? 'border-[rgb(var(--color-primary-500))] bg-[rgb(var(--color-primary-50))] text-[rgb(var(--color-primary-900))]'
                        : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-background))]'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                    <span className="truncate">{holderKindLabel(t, kind)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3">
            {isMspOwned && (holderKind === 'contact' || holderKind === 'location') ? (
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-target-client-picker`}>
                  {t('assetCheckouts.holderKinds.client', { defaultValue: 'Client' })}
                </Label>
                <ClientPicker
                  id={`${id}-target-client-picker`}
                  selectedClientId={targetClientId || null}
                  onSelect={handleTargetClientChange}
                  placeholder={t('assetCheckouts.checkOut.placeholders.selectClient', {
                    defaultValue: 'Select a client',
                  })}
                  disabled={saving}
                  modal
                />
              </div>
            ) : null}

            {holderKind === 'contact' ? (
              <ContactPicker
                id={`${id}-contact-picker`}
                label={t('assetCheckouts.holderKinds.contact', { defaultValue: 'Contact' })}
                contacts={contacts}
                value={holderId}
                onValueChange={(value) => {
                  setHolderId(value);
                  setErrorMessage(null);
                }}
                clientId={lookupClientId || undefined}
                placeholder={
                  isMspOwned && !targetClientId
                    ? t('assetForm.placeholders.selectClientFirst', { defaultValue: 'Select a client first' })
                    : t('assetForm.placeholders.selectContact', { defaultValue: 'Select a contact' })
                }
                disabled={saving || (isMspOwned && !targetClientId)}
                buttonWidth="full"
              />
            ) : null}

            {holderKind === 'user' ? (
              <UserPicker
                id={`${id}-user-picker`}
                label={t('assetCheckouts.holderKinds.user', { defaultValue: 'User' })}
                users={eligibleUsers}
                value={holderId}
                onValueChange={(value) => {
                  setHolderId(value);
                  setErrorMessage(null);
                }}
                placeholder={t('assetCheckouts.checkOut.placeholders.selectUser', {
                  defaultValue: 'Select a user',
                })}
                disabled={saving}
                buttonWidth="full"
                userTypeFilter={null}
              />
            ) : null}

            {holderKind === 'location' ? (
              <CustomSelect
                id={`${id}-location-picker`}
                label={t('assetCheckouts.holderKinds.location', { defaultValue: 'Location' })}
                options={locationOptions}
                value={holderId || null}
                onValueChange={(value) => {
                  setHolderId(value);
                  setErrorMessage(null);
                }}
                placeholder={
                  isMspOwned && !targetClientId
                    ? t('assetForm.placeholders.selectClientFirst', { defaultValue: 'Select a client first' })
                    : t('assetCheckouts.checkOut.placeholders.selectLocation', {
                        defaultValue: 'Select a location',
                      })
                }
                disabled={saving || (isMspOwned && !targetClientId)}
              />
            ) : null}

            {holderKind === 'asset' ? (
              <AsyncSearchableSelect
                id={`${id}-asset-picker`}
                label={t('assetCheckouts.holderKinds.asset', { defaultValue: 'Asset' })}
                value={holderId}
                selectedLabel={selectedAssetLabel || undefined}
                onChange={(value, option) => {
                  setHolderId(value);
                  setSelectedAssetLabel(
                    option ? [option.label, option.secondaryLabel].filter(Boolean).join(' · ') : ''
                  );
                  setErrorMessage(null);
                }}
                loadOptions={loadAssetOptions}
                limit={ASSET_PICKER_PAGE_SIZE}
                disabled={saving}
                placeholder={t('assetCheckouts.checkOut.placeholders.selectAsset', {
                  defaultValue: 'Select an asset',
                })}
                searchPlaceholder={t('assetCheckouts.checkOut.placeholders.searchAssets', {
                  defaultValue: 'Search client assets...',
                })}
                emptyMessage={t('assetCheckouts.checkOut.emptyAssets', {
                  defaultValue: 'No other assets available for this client',
                })}
              />
            ) : null}

            {holderKind === 'client' ? (
              isMspOwned ? (
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-client-picker`}>
                    {t('assetCheckouts.holderKinds.client', { defaultValue: 'Client' })}
                  </Label>
                  <ClientPicker
                    id={`${id}-client-picker`}
                    selectedClientId={holderId || null}
                    onSelect={(selectedId) => {
                      setHolderId(selectedId ?? '');
                      setErrorMessage(null);
                    }}
                    placeholder={t('assetCheckouts.checkOut.placeholders.selectClient', {
                      defaultValue: 'Select a client',
                    })}
                    disabled={saving}
                    modal
                  />
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label>{t('assetCheckouts.holderKinds.client', { defaultValue: 'Client' })}</Label>
                  <div
                    id={`${id}-locked-client`}
                    className="flex items-center gap-2 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-3 py-2 text-sm text-[rgb(var(--color-text-800))]"
                  >
                    <Building2 className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-text-500))]" aria-hidden="true" />
                    <span className="truncate">
                      {resolvedOwnClientName || t('assetCheckouts.checkOut.thisClient', { defaultValue: 'This client' })}
                    </span>
                  </div>
                  <p id={`${id}-locked-client-hint`} className="text-xs text-[rgb(var(--color-text-500))]">
                    {t('assetCheckouts.checkOut.clientOwnedClientHint', {
                      defaultValue: 'Client-owned assets can only be checked out to their own client.',
                    })}
                  </p>
                </div>
              )
            ) : null}
          </div>

          {showExpectedCheckin ? (
            <div className="space-y-1.5">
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

          <div className="space-y-1.5">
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

          {extraFields}
        </form>
      </DialogContent>
    </Dialog>
  );
}
