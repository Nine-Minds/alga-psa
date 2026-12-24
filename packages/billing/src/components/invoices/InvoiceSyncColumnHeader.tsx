'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { InvoiceSyncStatus } from '../../actions/accountingSyncActions';

export interface InvoiceSyncColumnHeaderProps {
  /** Per-invoice sync statuses already loaded for the list. */
  statuses: Record<string, Pick<InvoiceSyncStatus, 'provider'>>;
  /** Which list the header belongs to; selects the translation keys. */
  tab: 'draftsTab' | 'finalizedTab';
}

/**
 * Sync column header for the invoice lists. Names the connected accounting
 * provider (Xero or QuickBooks) instead of always saying QuickBooks.
 */
export function InvoiceSyncColumnHeader({ statuses, tab }: InvoiceSyncColumnHeaderProps) {
  const { t } = useTranslation('msp/invoicing');
  const isXero = Object.values(statuses).some((status) => status?.provider === 'xero');
  return isXero
    ? <>{t(`${tab}.columns.xero`, { defaultValue: 'Xero' })}</>
    : <>{t(`${tab}.columns.quickbooks`, { defaultValue: 'QuickBooks' })}</>;
}
