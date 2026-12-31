'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Building2, HardDrive, MapPin, User, UserCog, Users, type LucideIcon } from 'lucide-react';
import {
  isLicensedUserType,
  type CheckoutHolderKind,
  type IClientLocation,
  type IContact,
} from '@alga-psa/types';
import { AsyncSearchableSelect } from '@alga-psa/ui/components/AsyncSearchableSelect';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import SearchableSelect, { type SelectOption as SearchableOption } from '@alga-psa/ui/components/SearchableSelect';
import { Button } from '@alga-psa/ui/components/Button';
import { Label } from '@alga-psa/ui/components/Label';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { listAssets } from '../../actions/assetActions';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import {
  getClientByIdForAssets,
  getClientContactsForAssets,
  getClientLocationsForAssets,
  getTenantOwnClientForAssets,
} from '../../actions/clientLookupActions';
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
const INTERNAL_KIND = 'internal' as const;

/** Holder selection value: kind plus holder ID (`id` is empty until a holder is picked). */
export interface HolderPickerValue {
  kind: CheckoutHolderKind;
  id: string;
}

export interface HolderPickerProps {
  /** Prefix for element IDs (the kind group is `${id}-kind-group`, pickers are `${id}-<kind>-picker`). */
  id: string;
  value: HolderPickerValue;
  onChange: (next: HolderPickerValue) => void;
  /** Owning client of the item being checked out. Empty while a form has no client yet. */
  clientId: string;
  clientName?: string | null;
  /** MSP-owned items unlock cross-client pickers for contact, location and client holders (F087). */
  ownership?: 'client' | 'msp';
  /** Asset ID excluded from the asset picker (the item itself). */
  excludeAssetId?: string | null;
  allowedHolderKinds?: readonly CheckoutHolderKind[];
  /** Heading above the kind control. */
  kindHeading: string;
  disabled?: boolean;
  /** Display label for an already-saved asset holder (shown until the user picks another). */
  valueLabel?: string | null;
  /** Owning client of an already-saved contact/location holder, so MSP-owned items re-open on it. */
  valueClientId?: string | null;
  /** Lookups only run, and internal state only resets, while active (e.g. a dialog being open). */
  active?: boolean;
  /**
   * S25 / F092: adds an "Internal" option to the kind control, one picker that lists MSP users and
   * contacts of the tenant's own company. The selection still resolves to holder kind `user` or
   * `contact`. Only meaningful for MSP-owned items; off by default so existing callers are unchanged.
   */
  showInternal?: boolean;
}

/**
 * Holder-kind segmented control with one picker per kind, shared by `CheckOutDialog` and the
 * asset form / quick-add holder field (S37). Controlled: the parent owns `{ kind, id }`.
 * Eligibility rules (A3/A4) stay in the checkout engine; this only scopes the pickers.
 */
export function HolderPicker({
  id,
  value,
  onChange,
  clientId,
  clientName,
  ownership = 'client',
  excludeAssetId,
  allowedHolderKinds = DEFAULT_CHECKOUT_HOLDER_KINDS,
  kindHeading,
  valueLabel,
  valueClientId,
  disabled = false,
  active = true,
  showInternal = false,
}: HolderPickerProps) {
  const { t } = useTranslation('msp/assets');
  const isMspOwned = ownership === 'msp';
  const holderKind = value.kind;
  const holderId = value.id;
  const saving = disabled;
  const isOpen = active;
  const effectiveExcludedAssetId = excludeAssetId ?? null;

  const [targetClientId, setTargetClientId] = useState('');
  const [resolvedOwnClientName, setResolvedOwnClientName] = useState<string | null>(
    clientName?.trim() || null
  );
  const [selectedAssetLabel, setSelectedAssetLabel] = useState('');
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [locations, setLocations] = useState<IClientLocation[]>([]);
  const internalEnabled = showInternal && isMspOwned;
  const [internalMode, setInternalMode] = useState(false);
  const [ownContacts, setOwnContacts] = useState<IContact[]>([]);
  const rawInternalUsers = useCustodyUsers(isOpen && (allowedHolderKinds.includes('user') || internalEnabled));

  // Match validateAndResolveHolder: active licensed MSP users only.
  const eligibleUsers = useMemo(
    () => rawInternalUsers.filter((user) => user.is_inactive === false && isLicensedUserType(user.user_type)),
    [rawInternalUsers]
  );

  // Selection state that is local to the picker resets whenever it (re)activates.
  useEffect(() => {
    if (!isOpen) return;
    setTargetClientId('');
    setSelectedAssetLabel('');
    setInternalMode(false);
  }, [isOpen]);

  // The tenant's own company contacts (contractors, staff without a login) for the Internal group.
  useEffect(() => {
    if (!isOpen || !internalEnabled) {
      setOwnContacts([]);
      return;
    }
    let mounted = true;
    void (async () => {
      try {
        const ownClient = await getTenantOwnClientForAssets();
        const rows = ownClient?.client_id ? await getClientContactsForAssets(ownClient.client_id) : [];
        if (mounted) setOwnContacts(Array.isArray(rows) ? rows : []);
      } catch (err) {
        console.error('Error loading internal contacts for checkout:', err);
        if (mounted) setOwnContacts([]);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [isOpen, internalEnabled]);

  const internalOptions = useMemo<SearchableOption[]>(() => {
    const usersGroup = t('assetCheckouts.internal.usersGroup', { defaultValue: 'MSP users' });
    const contactsGroup = t('assetCheckouts.internal.contactsGroup', { defaultValue: 'Company contacts' });
    return [
      ...eligibleUsers.map((user) => ({
        value: `user:${user.user_id}`,
        label: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || '',
        secondaryLabel: user.email || undefined,
        group: usersGroup,
      })),
      ...ownContacts.map((contact) => ({
        value: `contact:${contact.contact_name_id}`,
        label: contact.full_name || contact.email || '',
        secondaryLabel: contact.email && contact.full_name ? contact.email : undefined,
        group: contactsGroup,
      })),
    ];
  }, [eligibleUsers, ownContacts, t]);

  useEffect(() => {
    if (valueClientId) setTargetClientId(valueClientId);
  }, [valueClientId]);

  // A cleared selection (e.g. the parent changed the client) drops the cached asset label.
  useEffect(() => {
    if (!holderId) setSelectedAssetLabel('');
  }, [holderId]);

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
      if (!clientId) return { options: [], total: 0 };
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

  const emit = (next: HolderPickerValue) => onChange(next);

  const handleInternalSelect = () => {
    if (internalMode) return;
    setInternalMode(true);
    setTargetClientId('');
    setSelectedAssetLabel('');
    if (holderId || (holderKind !== 'user' && holderKind !== 'contact')) {
      emit({ kind: 'user', id: '' });
    }
  };

  const handleInternalChange = (next: string) => {
    const separator = next.indexOf(':');
    const kind = next.slice(0, separator);
    if (separator < 0 || (kind !== 'user' && kind !== 'contact')) {
      emit({ kind: holderKind === 'contact' ? 'contact' : 'user', id: '' });
      return;
    }
    emit({ kind, id: next.slice(separator + 1) });
  };

  const handleKindChange = (nextKind: CheckoutHolderKind) => {
    if (nextKind === holderKind && !internalMode) return;
    setInternalMode(false);
    setTargetClientId('');
    setSelectedAssetLabel('');
    emit({ kind: nextKind, id: !isMspOwned && nextKind === 'client' ? clientId : '' });
  };

  const handleTargetClientChange = (nextClientId: string | null) => {
    const normalized = nextClientId ?? '';
    if (normalized === targetClientId) return;
    setTargetClientId(normalized);
    setContacts([]);
    setLocations([]);
    emit({ kind: holderKind, id: '' });
  };

  const setHolderId = (next: string) => emit({ kind: holderKind, id: next });

  return (
    <>
          <div className="space-y-label">
            <Label>{kindHeading}</Label>
            <div
              id={`${id}-kind-group`}
              role="tablist"
              aria-label={kindHeading}
              className="grid gap-toolbar"
              style={{ gridTemplateColumns: `repeat(${allowedHolderKinds.length + (internalEnabled ? 1 : 0)}, minmax(0, 1fr))` }}
            >
              {allowedHolderKinds.map((kind) => {
                const Icon = KIND_ICONS[kind] ?? User;
                const active = !internalMode && holderKind === kind;
                return (
                  <button
                    key={kind}
                    id={`${id}-kind-${kind}`}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    disabled={saving}
                    onClick={() => handleKindChange(kind)}
                    className={`flex items-center justify-center gap-toolbar rounded-md border px-inset-x py-list-row text-xs font-medium transition-colors ${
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
              {internalEnabled ? (
                <button
                  id={`${id}-kind-${INTERNAL_KIND}`}
                  type="button"
                  role="tab"
                  aria-selected={internalMode}
                  disabled={saving}
                  onClick={handleInternalSelect}
                  className={`flex items-center justify-center gap-toolbar rounded-md border px-inset-x py-list-row text-xs font-medium transition-colors ${
                    internalMode
                      ? 'border-[rgb(var(--color-primary-500))] bg-[rgb(var(--color-primary-50))] text-[rgb(var(--color-primary-900))]'
                      : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-background))]'
                  }`}
                >
                  <Users className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    {t('assetCheckouts.holderKinds.internal', { defaultValue: 'Internal' })}
                  </span>
                </button>
              ) : null}
            </div>
          </div>

          <div className="space-y-field">
            {internalEnabled && internalMode ? (
              <SearchableSelect
                id={`${id}-internal-picker`}
                label={t('assetCheckouts.holderKinds.internal', { defaultValue: 'Internal' })}
                options={internalOptions}
                value={holderId ? `${holderKind}:${holderId}` : ''}
                onChange={handleInternalChange}
                disabled={saving}
                dropdownMode="overlay"
                placeholder={t('assetCheckouts.internal.placeholder', {
                  defaultValue: 'Select an MSP user or company contact',
                })}
                searchPlaceholder={t('assetCheckouts.internal.search', { defaultValue: 'Search people...' })}
                emptyMessage={t('assetCheckouts.internal.empty', { defaultValue: 'No internal people found' })}
              />
            ) : null}

            {!(internalEnabled && internalMode) && isMspOwned && (holderKind === 'contact' || holderKind === 'location') ? (
              <div className="space-y-label">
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

            {!(internalEnabled && internalMode) && holderKind === 'contact' ? (
              <ContactPicker
                id={`${id}-contact-picker`}
                label={t('assetCheckouts.holderKinds.contact', { defaultValue: 'Contact' })}
                contacts={contacts}
                value={holderId}
                onValueChange={(value) => {
                  setHolderId(value);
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

            {!(internalEnabled && internalMode) && holderKind === 'user' ? (
              <UserPicker
                id={`${id}-user-picker`}
                label={t('assetCheckouts.holderKinds.user', { defaultValue: 'User' })}
                users={eligibleUsers}
                value={holderId}
                onValueChange={(value) => {
                  setHolderId(value);
                }}
                placeholder={t('assetCheckouts.checkOut.placeholders.selectUser', {
                  defaultValue: 'Select a user',
                })}
                disabled={saving}
                buttonWidth="full"
                userTypeFilter={null}
              />
            ) : null}

            {!(internalEnabled && internalMode) && holderKind === 'location' ? (
              <CustomSelect
                id={`${id}-location-picker`}
                label={t('assetCheckouts.holderKinds.location', { defaultValue: 'Location' })}
                options={locationOptions}
                value={holderId || null}
                onValueChange={(value) => {
                  setHolderId(value);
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

            {!(internalEnabled && internalMode) && holderKind === 'asset' ? (
              <AsyncSearchableSelect
                id={`${id}-asset-picker`}
                label={t('assetCheckouts.holderKinds.asset', { defaultValue: 'Asset' })}
                value={holderId}
                selectedLabel={selectedAssetLabel || valueLabel || undefined}
                onChange={(value, option) => {
                  setHolderId(value);
                  setSelectedAssetLabel(
                    option ? [option.label, option.secondaryLabel].filter(Boolean).join(' · ') : ''
                  );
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

            {!(internalEnabled && internalMode) && holderKind === 'client' ? (
              isMspOwned ? (
                <div className="space-y-label">
                  <Label htmlFor={`${id}-client-picker`}>
                    {t('assetCheckouts.holderKinds.client', { defaultValue: 'Client' })}
                  </Label>
                  <ClientPicker
                    id={`${id}-client-picker`}
                    selectedClientId={holderId || null}
                    onSelect={(selectedId) => {
                      setHolderId(selectedId ?? '');
                    }}
                    placeholder={t('assetCheckouts.checkOut.placeholders.selectClient', {
                      defaultValue: 'Select a client',
                    })}
                    disabled={saving}
                    modal
                  />
                </div>
              ) : (
                <div className="space-y-label">
                  <Label>{t('assetCheckouts.holderKinds.client', { defaultValue: 'Client' })}</Label>
                  {holderId ? (
                    <div
                      id={`${id}-locked-client`}
                      className="flex items-center gap-toolbar rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset text-sm text-[rgb(var(--color-text-800))]"
                    >
                      <Building2 className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-text-500))]" aria-hidden="true" />
                      <span className="truncate">
                        {resolvedOwnClientName || t('assetCheckouts.checkOut.thisClient', { defaultValue: 'This client' })}
                      </span>
                    </div>
                  ) : (
                    // The asset form can clear the holder; don't show the own client as if it still held the asset.
                    <Button
                      id={`${id}-locked-client-select`}
                      type="button"
                      variant="outline"
                      className="w-full justify-start"
                      disabled={saving || !clientId}
                      onClick={() => setHolderId(clientId)}
                    >
                      <Building2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                      <span className="truncate">
                        {t('assetCheckouts.checkOut.checkOutToOwnClient', {
                          defaultValue: 'Check out to {{client}}',
                          client:
                            resolvedOwnClientName ||
                            t('assetCheckouts.checkOut.thisClient', { defaultValue: 'This client' }),
                        })}
                      </span>
                    </Button>
                  )}
                  <p id={`${id}-locked-client-hint`} className="text-xs text-[rgb(var(--color-text-500))]">
                    {t('assetCheckouts.checkOut.clientOwnedClientHint', {
                      defaultValue: 'Client-owned assets can only be checked out to their own client.',
                    })}
                  </p>
                </div>
              )
            ) : null}
          </div>
    </>
  );
}
