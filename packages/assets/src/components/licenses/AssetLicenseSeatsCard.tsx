'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { KeyRound } from 'lucide-react';
import type { AssetHeldLicenseSeat } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { checkInLicenseSeat, listAssetLicenseSeats } from '../../actions/licenseActions';
import { LicenseSeatCheckInDialog } from './LicenseSeatCheckInDialog';
import {
  assetLicenseSeatsCacheKey,
  formatLicenseDate,
  licenseDetailHref,
  revalidateLicenseCaches,
} from './licenseUiUtils';

function formatInstant(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString();
}

/**
 * Compact "License seats" card for the asset detail page. Renders nothing unless
 * the asset holds at least one open seat (and the caller may read licenses), so
 * existing asset pages are unchanged. Deliberately independent of the
 * flag-gated `AssetCheckoutsPanel`.
 */
export function AssetLicenseSeatsCard({ assetId }: { assetId: string }) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const [checkInSeat, setCheckInSeat] = useState<AssetHeldLicenseSeat | null>(null);

  const { data } = useSWR(assetLicenseSeatsCacheKey(assetId), async () => {
    try {
      return unwrapAssetActionResult(await listAssetLicenseSeats(assetId));
    } catch {
      // No license:read or asset access: the card simply stays hidden.
      return null;
    }
  });

  if (!data || data.seats.length === 0) return null;

  const handleCheckIn = async (note: string | null) => {
    if (!checkInSeat) return;
    unwrapAssetActionResult(
      await checkInLicenseSeat(checkInSeat.license_id, checkInSeat.checkout_id, note ? { checkin_note: note } : undefined),
    );
    toast.success(t('licenses.toast.seatCheckedIn', { defaultValue: 'Seat checked in' }));
    revalidateLicenseCaches(mutate);
  };

  return (
    <div
      id="asset-license-seats-card"
      className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]"
    >
      <div className="flex items-center gap-toolbar border-b border-[rgb(var(--color-border-200))] px-tile-x py-tile-y">
        <KeyRound className="h-4 w-4 text-[rgb(var(--color-text-500))]" aria-hidden="true" />
        <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
          {t('licenses.assetCard.title', { defaultValue: 'License seats' })} ({data.seats.length})
        </h3>
      </div>
      <ul className="divide-y divide-[rgb(var(--color-border-100))]">
        {data.seats.map((seat) => (
          <li
            key={seat.checkout_id}
            id={`asset-license-seat-${seat.checkout_id}`}
            className="flex items-center justify-between gap-toolbar px-tile-x py-list-row text-sm"
          >
            <div className="min-w-0">
              <Link
                id={`asset-license-seat-link-${seat.checkout_id}`}
                href={licenseDetailHref(seat.license_id)}
                className="truncate font-medium text-[rgb(var(--color-primary-600))] hover:underline"
              >
                {seat.license_name}
              </Link>
              <div className="text-xs text-[rgb(var(--color-text-500))]">
                {t('licenses.assetCard.checkedOut', {
                  defaultValue: 'Checked out {{date}}',
                  date: formatInstant(seat.checked_out_at),
                })}
                {seat.expected_checkin_at
                  ? ` · ${t('licenses.assetCard.expectedCheckin', {
                      defaultValue: 'due {{date}}',
                      date: formatLicenseDate(seat.expected_checkin_at) ?? '—',
                    })}`
                  : ''}
              </div>
            </div>
            {data.can_check_in && seat.reassignable ? (
              <Button
                id={`asset-license-seat-checkin-${seat.checkout_id}`}
                variant="outline"
                size="sm"
                onClick={() => setCheckInSeat(seat)}
              >
                {t('licenses.actions.checkInSeat', { defaultValue: 'Check in' })}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <LicenseSeatCheckInDialog
        id="asset-license-seat-checkin-dialog"
        isOpen={checkInSeat !== null}
        onClose={() => setCheckInSeat(null)}
        licenseName={checkInSeat?.license_name ?? ''}
        onConfirm={handleCheckIn}
      />
    </div>
  );
}
