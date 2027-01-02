'use client';

import React, { useEffect, useState } from 'react';
import { getInvoiceHistory } from '@alga-psa/billing/actions/invoiceHistoryActions';
import type { InvoiceHistoryEntry } from '@alga-psa/db';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isActionMessageError, isActionPermissionError, getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

const OPERATION_FALLBACK_LABELS: Record<string, string> = {
  invoice_tax_refreshed_external: 'Tax updated',
  invoice_auto_finalize_refused: 'Not finalized automatically',
};

/** Provider display name for a tax-change record (product names, not translated). */
const ACCOUNTING_PROVIDER_NAMES: Record<string, string> = {
  xero: 'Xero',
  xero_csv: 'Xero',
  quickbooks_online: 'QuickBooks',
  quickbooks_desktop: 'QuickBooks',
  quickbooks_csv: 'QuickBooks',
};

interface InvoiceHistorySectionProps {
  invoiceId: string;
  /** Bump to reload after an action that changes the invoice lifecycle. */
  refreshKey?: number;
}

/** Minimal lifecycle history: who, what, when and the status change. */
const InvoiceHistorySection: React.FC<InvoiceHistorySectionProps> = ({ invoiceId, refreshKey = 0 }) => {
  const { t } = useTranslation('msp/invoicing');
  const { formatDate } = useFormatters();
  const { money } = useCurrencyFormat();
  const [entries, setEntries] = useState<InvoiceHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    setEntries(null);
    setError(null);
    (async () => {
      try {
        const result = await getInvoiceHistory(invoiceId);
        if (!isMounted) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        setEntries(result);
      } catch (loadError) {
        console.error('Failed to load invoice history', loadError);
        if (isMounted) {
          setError(t('invoicePreview.history.loadFailed', { defaultValue: 'Failed to load invoice history.' }));
        }
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [invoiceId, refreshKey, t]);

  if (error) {
    return <p id="invoice-history-error" className="text-xs text-[rgb(var(--color-text-500))]">{error}</p>;
  }
  if (entries === null) {
    return null;
  }

  const none = t('invoicePreview.history.none', { defaultValue: 'none' });
  return (
    <section id="invoice-history" className="mb-block" aria-label={t('invoicePreview.history.title', { defaultValue: 'History' })}>
      <h3 className="mb-head text-sm font-semibold text-[rgb(var(--color-text-800))]">
        {t('invoicePreview.history.title', { defaultValue: 'History' })}
      </h3>
      {entries.length === 0 ? (
        <p className="text-xs text-[rgb(var(--color-text-500))]">
          {t('invoicePreview.history.empty', { defaultValue: 'No lifecycle history recorded.' })}
        </p>
      ) : (
        <ul className="space-y-fact text-xs text-[rgb(var(--color-text-700))]">
          {entries.map((entry) => (
            <li key={entry.audit_id} id={`invoice-history-${entry.audit_id}`}>
              <span className="font-medium">
                {t(`invoicePreview.history.ops.${entry.operation}`, { defaultValue: OPERATION_FALLBACK_LABELS[entry.operation] ?? entry.operation })}
              </span>
              {' · '}
              {entry.actor_name ?? t('invoicePreview.history.system', { defaultValue: 'System' })}
              {' · '}
              {formatDate(new Date(entry.timestamp), { dateStyle: 'medium', timeStyle: 'short' })}
              {' · '}
              {entry.reason ? (
                entry.reason
              ) : entry.tax_change ? (
                <span id={`invoice-history-tax-change-${entry.audit_id}`}>
                  {t('invoicePreview.history.taxUpdated', {
                    provider: ACCOUNTING_PROVIDER_NAMES[entry.tax_change.adapterType]
                      ?? t('invoicePreview.history.accountingSystem', { defaultValue: 'accounting system' }),
                    from: money(entry.tax_change.fromTax, entry.tax_change.currencyCode ?? undefined),
                    to: money(entry.tax_change.toTax, entry.tax_change.currencyCode ?? undefined),
                    defaultValue: 'Tax updated from {{provider}}: {{from}} → {{to}}',
                  })}
                </span>
              ) : (
                t('invoicePreview.history.change', {
                  from: entry.before?.status ?? none,
                  to: entry.after?.status ?? none,
                  defaultValue: '{{from}} → {{to}}',
                })
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

export default InvoiceHistorySection;
