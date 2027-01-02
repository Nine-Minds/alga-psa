'use client';

import React from 'react';
import Link from 'next/link';
import { useSWRConfig } from 'swr';
import { Building2, HardDrive, MapPin, User, UserCog, type LucideIcon } from 'lucide-react';
import type { CheckoutHolderKind } from '@alga-psa/types';
import { useClientDrawer, useContactDrawer } from '@alga-psa/ui';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';
import { holderKindLabel } from './checkoutUiUtils';

const HOLDER_KIND_ICON: Record<CheckoutHolderKind, LucideIcon> = {
  contact: User,
  user: UserCog,
  location: MapPin,
  asset: HardDrive,
  client: Building2,
};

export interface CheckoutHolderChipProps {
  id?: string;
  holderKind: CheckoutHolderKind;
  holderId: string;
  holderName: string | null | undefined;
  /** Owning client ID for location/contact/client holders (used for location links). */
  holderClientId?: string | null;
  /** When set, editing a contact in the contact drawer revalidates this asset's SWR keys. */
  revalidateAssetId?: string;
  className?: string;
}

/**
 * Reusable holder chip (F018) rendering a kind-specific icon and resolved display name
 * (never a raw UUID) with a verified route or drawer trigger for every linkable holder kind.
 *
 * Route verification:
 * - `contact`: opens `useContactDrawer()` when mounted, else `/msp/contacts/[id]`
 * - `asset`: `/msp/assets/[id]`
 * - `client`: opens `useClientDrawer()` when mounted, else `/msp/clients/[id]`
 * - `location`: `/msp/clients/[clientId]?panel=locations` when `holderClientId` is known, else plain text
 * - `user`: plain text (no `/msp/users/[id]` route exists)
 */
export function CheckoutHolderChip({
  id,
  holderKind,
  holderId,
  holderName,
  holderClientId,
  revalidateAssetId,
  className = '',
}: CheckoutHolderChipProps) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const contactDrawer = useContactDrawer();
  const clientDrawer = useClientDrawer();

  const Icon = HOLDER_KIND_ICON[holderKind] ?? User;
  const kindLabel = holderKindLabel(t, holderKind);
  const displayName = holderName?.trim() || kindLabel;

  const iconEl = (
    <Icon
      className="h-3.5 w-3.5 flex-shrink-0 text-[rgb(var(--color-text-500))]"
      aria-hidden="true"
    />
  );

  const linkClasses = `inline-flex items-center gap-toolbar font-medium text-[rgb(var(--color-primary-600))] hover:underline min-w-0 max-w-full ${className}`.trim();
  const staticClasses = `inline-flex items-center gap-toolbar font-medium text-[rgb(var(--color-text-800))] min-w-0 max-w-full ${className}`.trim();

  if (holderKind === 'contact') {
    if (contactDrawer) {
      return (
        <button
          id={id}
          type="button"
          data-holder-kind={holderKind}
          title={`${kindLabel}: ${displayName}`}
          onClick={() => contactDrawer.openContactDrawer(holderId, revalidateAssetId
            ? { onChangesSaved: () => void mutate(matchAssetCacheKeys([revalidateAssetId])) }
            : undefined)}
          className={linkClasses}
        >
          {iconEl}
          <span className="truncate">{displayName}</span>
        </button>
      );
    }
    return (
      <Link
        id={id}
        href={`/msp/contacts/${holderId}`}
        data-holder-kind={holderKind}
        title={`${kindLabel}: ${displayName}`}
        className={linkClasses}
      >
        {iconEl}
        <span className="truncate">{displayName}</span>
      </Link>
    );
  }

  if (holderKind === 'asset') {
    return (
      <Link
        id={id}
        href={`/msp/assets/${holderId}`}
        data-holder-kind={holderKind}
        title={`${kindLabel}: ${displayName}`}
        className={linkClasses}
      >
        {iconEl}
        <span className="truncate">{displayName}</span>
      </Link>
    );
  }

  if (holderKind === 'client') {
    if (clientDrawer) {
      return (
        <button
          id={id}
          type="button"
          data-holder-kind={holderKind}
          title={`${kindLabel}: ${displayName}`}
          onClick={() => void clientDrawer.openClientDrawer(holderId)}
          className={linkClasses}
        >
          {iconEl}
          <span className="truncate">{displayName}</span>
        </button>
      );
    }
    return (
      <Link
        id={id}
        href={`/msp/clients/${holderId}`}
        data-holder-kind={holderKind}
        title={`${kindLabel}: ${displayName}`}
        className={linkClasses}
      >
        {iconEl}
        <span className="truncate">{displayName}</span>
      </Link>
    );
  }

  if (holderKind === 'location' && holderClientId) {
    return (
      <Link
        id={id}
        href={`/msp/clients/${holderClientId}?panel=locations`}
        data-holder-kind={holderKind}
        title={`${kindLabel}: ${displayName}`}
        className={linkClasses}
      >
        {iconEl}
        <span className="truncate">{displayName}</span>
      </Link>
    );
  }

  return (
    <span
      id={id}
      data-holder-kind={holderKind}
      title={`${kindLabel}: ${displayName}`}
      className={staticClasses}
    >
      {iconEl}
      <span className="truncate">{displayName}</span>
    </span>
  );
}
