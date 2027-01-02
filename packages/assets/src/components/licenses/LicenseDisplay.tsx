'use client';

import React from 'react';
import { getCurrentDateInUserTimeZone } from '@alga-psa/core';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  formatLicenseDate,
  formatSeatUsage,
  getLicenseExpiryState,
  seatUsagePercent,
} from './licenseUiUtils';

/** `18 / 25` with a small usage bar. */
export function LicenseSeatUsage({ id, used, total }: { id: string; used: number; total: number }) {
  const { t } = useTranslation('msp/assets');
  const percent = seatUsagePercent(used, total);
  const full = total > 0 && used >= total;
  return (
    <div
      id={id}
      className="flex min-w-[90px] flex-col gap-fact"
      title={t('licenses.seatsUsedTitle', {
        defaultValue: '{{used}} of {{total}} seats in use',
        used,
        total,
      })}
    >
      <span className="text-sm font-medium tabular-nums text-[rgb(var(--color-text-900))]">
        {formatSeatUsage(used, total)}
      </span>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[rgb(var(--color-border-200))]">
        <div
          className={`h-full rounded-full ${full ? 'bg-[rgb(var(--badge-warning-text))]' : 'bg-[rgb(var(--color-primary-500))]'}`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

/** Expiry date plus an "Expired" / "Expiring soon" badge (display only; the trigger belongs to S29). */
export function LicenseExpiry({ id, expirationDate }: { id: string; expirationDate: string | null }) {
  const { t } = useTranslation('msp/assets');
  const formatted = formatLicenseDate(expirationDate);
  if (!formatted) {
    return (
      <span id={id} className="text-sm text-[rgb(var(--color-text-500))]">
        {t('licenses.noExpiry', { defaultValue: 'No expiry' })}
      </span>
    );
  }
  const state = getLicenseExpiryState(expirationDate, getCurrentDateInUserTimeZone());
  return (
    <span id={id} className="inline-flex flex-wrap items-center gap-toolbar text-sm text-[rgb(var(--color-text-800))]">
      <span>{formatted}</span>
      {state === 'expired' ? (
        <Badge variant="error" size="sm">
          {t('licenses.expiry.expired', { defaultValue: 'Expired' })}
        </Badge>
      ) : null}
      {state === 'expiring_soon' ? (
        <Badge variant="warning" size="sm">
          {t('licenses.expiry.expiringSoon', { defaultValue: 'Expiring soon' })}
        </Badge>
      ) : null}
    </span>
  );
}
