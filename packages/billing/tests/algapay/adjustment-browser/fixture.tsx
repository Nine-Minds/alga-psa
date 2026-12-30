import React from 'react';
import { createRoot } from 'react-dom/client';
import en from '../../../../../server/public/locales/en/msp/billing.json';
import fr from '../../../../../server/public/locales/fr/msp/billing.json';
import { AlgaPayInvoiceTimelinePanel } from '../../../src/components/billing-dashboard/invoicing/AlgaPayInvoiceTimelinePanel';
import { AlgaPayCollectionsPanel } from '../../../src/components/billing-dashboard/payments/AlgaPayCollectionsPanel';
import type { AlgaPayCollectionItem, AlgaPayOperationsOverview } from '../../../src/services/algapay/operationsReadModel';

const params = new URLSearchParams(location.search);
const locale = params.get('locale') === 'fr' ? 'fr-FR' : 'en-US';
const currency = 'USD';
const invoiceId = '11111111-1111-4111-8111-111111111111';
const invoiceNumber = 'INV-500';
const clientName = 'Northwind';
const transactionReference = 'txn-500';
const paymentReference = 'payment-500';
const occurredAt = '2026-12-20T12:00:00Z';
const amountMinor = Number(params.get('paid') ?? 50000);
const canRefund = params.get('legacy') !== 'denied';

export const usePathname = () => location.pathname;
export const useSearchParams = () => params;
export const useRouter = () => ({ replace() {}, push() {}, prefetch() {} });
export const useParams = () => ({});

export function useFeatureFlag() {
  return { enabled: params.get('flag') !== 'off', resolved: params.get('flag') !== 'unresolved', loading: false };
}

export function useTranslation(namespace: string | string[]) {
  return {
    t(key: string, options: Record<string, unknown> | string = {}) {
      const dict = locale === 'fr-FR' ? fr : en;
      const lookup = key.replace(/^msp\/billing:/, '').split('.');
      const template = lookup.reduce<unknown>((value, part) => (value as Record<string, unknown>)?.[part],
        key.startsWith('msp/billing:') || namespace === 'msp/billing' ? dict : undefined);
      const args = typeof options === 'string' ? { defaultValue: options } : options;
      return String(template ?? args.defaultValue ?? key)
        .replace(/{{(\w+)}}/g, (_, name) => String(args[name] ?? ''));
    },
    i18n: { language: locale, resolvedLanguage: locale },
  };
}

export const useOptionalI18n = () => ({ locale });
export const useFormatters = () => ({ locale });

const bridge = async (name: string, input?: unknown) => {
  const response = await fetch('/action/' + name, { method: 'POST', body: JSON.stringify(input) });
  if (!response.ok) throw new Error('Fixture transport failed');
  return response.json();
};
export const discoverAlgaPayInvoiceAdjustmentsAction = (input: unknown) => bridge('invoice', input);
export const discoverAlgaPayCollectionsAdjustmentsAction = (input: unknown) => bridge('collections', input);
export const quoteAlgaPayAdjustmentAction = (input: unknown) => bridge('quote', input);
export const submitAlgaPayAdjustmentAction = (input: unknown) => bridge('submit', input);
export const readAlgaPayAdjustmentAction = (input: unknown) => bridge('read', input);
export const refundAlgaPayPaymentAction = (input: unknown) => bridge('legacy', input);
export const withdrawAlgaPayInvoiceDelegationAction = () => bridge('withdraw');

export async function getAlgaPayInvoiceTimelineAction() {
  return {
    timeline: {
      invoiceId, invoiceNumber, clientName, currencyCode: currency,
      timeline: [], fees: [], payouts: [], alerts: [], discrepancies: [], totalFeesMinor: 0,
      refundablePayments: [{
        paymentId: paymentReference, transactionId: transactionReference, method: 'card',
        currencyCode: currency, grossAmountMinor: amountMinor, remainingRefundableMinor: amountMinor,
        alreadyRefundedOrReversedMinor: 0, pendingRefundMinor: 0, settledAt: occurredAt, eligible: true,
      }],
    },
    permissions: { canRefund },
  };
}

const collection: AlgaPayCollectionItem = {
  itemKey: transactionReference, status: 'settled', invoiceId, invoiceNumber, clientName,
  delegationState: 'paid', paymentReference, transactionReference, method: 'card', amountMinor, feeAmountMinor: 0,
  currencyCode: currency, occurredAt, dueDate: null, scheduledAutopay: false, hasActiveReservation: false,
  achPendingSuppressesDunning: false, failureCode: null, failureDetail: null, recoveryStatus: null,
  disputeStatus: null, disputeReason: null, disputeEvidenceDueBy: null, refundedAmountMinor: 0,
  alreadyRefundedOrReversedMinor: 0, pendingRefundMinor: 0, remainingRefundableMinor: amountMinor,
  canRefund: true, canWithdraw: false,
};

const collections = params.has('multiple') ? [
  collection,
  ...['other', 'unmasked'].map(suffix => ({
    ...collection, itemKey: `txn-${suffix}`, transactionReference: `txn-${suffix}`, paymentReference: `payment-${suffix}`,
  })),
] : [collection];

const summaryCounts = {} as AlgaPayOperationsOverview['summaryCounts'];
const refreshed = () => { document.documentElement.dataset.refreshed = 'true'; };
const root = document.getElementById('root');
if (root) {
  createRoot(root).render(params.get('surface') === 'collections'
    ? <AlgaPayCollectionsPanel collections={collections} feeSummary={[]} summaryCounts={summaryCounts}
        canRefund={canRefund} canWithdraw={false} locale={locale} onActionCompleted={refreshed} />
    : <AlgaPayInvoiceTimelinePanel invoiceId={invoiceId} isFinalized readOnly={params.has('readOnly')} onUpdated={refreshed} />);
}
