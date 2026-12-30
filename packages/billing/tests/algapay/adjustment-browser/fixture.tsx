import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import en from '../../../../../server/public/locales/en/msp/billing.json';
import af from '../../../../../server/public/locales/af/msp/billing.json';
import de from '../../../../../server/public/locales/de/msp/billing.json';
import es from '../../../../../server/public/locales/es/msp/billing.json';
import fr from '../../../../../server/public/locales/fr/msp/billing.json';
import it from '../../../../../server/public/locales/it/msp/billing.json';
import nl from '../../../../../server/public/locales/nl/msp/billing.json';
import pl from '../../../../../server/public/locales/pl/msp/billing.json';
import pt from '../../../../../server/public/locales/pt/msp/billing.json';
import sv from '../../../../../server/public/locales/sv/msp/billing.json';
import { AlgaPayInvoiceTimelinePanel } from '../../../src/components/billing-dashboard/invoicing/AlgaPayInvoiceTimelinePanel';
import { AlgaPayCollectionsPanel } from '../../../src/components/billing-dashboard/payments/AlgaPayCollectionsPanel';
import type { AlgaPayCollectionItem, AlgaPayOperationsOverview } from '../../../src/services/algapay/operationsReadModel';

const params = new URLSearchParams(location.search);
const resources = {
  af: ['af-ZA', af], de: ['de-DE', de], en: ['en-US', en], es: ['es-ES', es], fr: ['fr-FR', fr],
  it: ['it-IT', it], nl: ['nl-NL', nl], pl: ['pl-PL', pl], pt: ['pt-BR', pt], sv: ['sv-SE', sv],
} as const;
const [locale, dict] = resources[params.get('locale') as keyof typeof resources] ?? resources.en;
document.documentElement.lang = locale;
const currency = params.get('currency') ?? 'USD';
const invoiceId = '11111111-1111-4111-8111-111111111111';
const invoiceNumber = 'INV-500';
const clientName = 'Northwind';
const transactionReference = 'txn-500';
const paymentReference = 'payment-500';
const paymentDisplayReferences = ['A2B4-C6D8-EC92', 'AC05-2346-E002', 'E923-AB72-ED36'];
const occurredAt = '2026-12-20T12:00:00Z';
const amountMinor = Number(params.get('paid') ?? 50000);
const canRefund = params.get('legacy') !== 'denied';
const trackPaymentRefresh = params.has('trackPaymentRefresh');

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

const refundablePayments = (params.has('matching') ? ['', '-other'] : ['']).map((suffix, index) => ({
  paymentId: suffix ? `payment${suffix}` : paymentReference,
  transactionId: suffix ? `txn${suffix}` : transactionReference,
  paymentDisplayReference: paymentDisplayReferences[index],
  method: 'card',
  currencyCode: currency, grossAmountMinor: amountMinor, remainingRefundableMinor: amountMinor,
  alreadyRefundedOrReversedMinor: 0, pendingRefundMinor: 0, settledAt: occurredAt,
  eligible: true, ineligibleReason: null,
}));

export async function getAlgaPayInvoiceTimelineAction() {
  const { refunded } = trackPaymentRefresh ? await bridge('payment-view') : { refunded: 0 };
  return {
    timeline: {
      invoiceId, invoiceNumber, clientName, currencyCode: currency,
      timeline: refundablePayments.map((payment) => ({
        eventKey: payment.transactionId, kind: 'payment_settled', occurredAt,
        title: 'Payment settled', status: 'settled', amountMinor, currencyCode: currency,
        reference: payment.paymentId, paymentDisplayReference: payment.paymentDisplayReference,
      })).concat(refunded > 0 ? [{
        eventKey: 'fixture-refund', kind: 'refund_succeeded', occurredAt,
        title: 'Refund succeeded', status: 'succeeded', amountMinor: refunded, currencyCode: currency,
        reference: paymentReference, paymentDisplayReference: paymentDisplayReferences[0],
      }] : []), fees: [], payouts: [], alerts: [], discrepancies: [], totalFeesMinor: 0,
      refundablePayments,
    },
    permissions: { canRefund },
  };
}

const collection: AlgaPayCollectionItem = {
  itemKey: transactionReference, status: 'settled', invoiceId, invoiceNumber, clientName,
  paymentDisplayReference: paymentDisplayReferences[0],
  delegationState: 'paid', paymentReference, transactionReference, method: 'card', amountMinor, feeAmountMinor: 0,
  currencyCode: currency, occurredAt, dueDate: null, scheduledAutopay: false, hasActiveReservation: false,
  achPendingSuppressesDunning: false, failureCode: null, failureDetail: null, recoveryStatus: null,
  disputeStatus: null, disputeReason: null, disputeEvidenceDueBy: null, refundedAmountMinor: 0,
  alreadyRefundedOrReversedMinor: 0, pendingRefundMinor: 0, remainingRefundableMinor: amountMinor,
  canRefund: true, canWithdraw: false,
};

const collections = params.has('multiple') ? [
  collection,
  ...(params.has('matching') ? ['other'] : ['other', 'unmasked']).map((suffix, index) => ({
    ...collection, paymentDisplayReference: paymentDisplayReferences[index + 1], itemKey: `txn-${suffix}`, transactionReference: `txn-${suffix}`, paymentReference: `payment-${suffix}`,
  })),
] : [collection];

const summaryCounts = {} as AlgaPayOperationsOverview['summaryCounts'];
function refreshed() {
  const { dataset } = document.documentElement;
  dataset.refreshed = 'true';
  if (trackPaymentRefresh) dataset.refreshCount = String(Number(dataset.refreshCount ?? 0) + 1);
}
function StaffSurface() {
  const [refresh, setRefresh] = useState({ revision: 0, collections });
  useEffect(() => {
    function refreshParent() {
      setRefresh(current => ({ revision: current.revision + 1, collections: [...current.collections] }));
    }
    window.addEventListener('fixture-parent-refresh', refreshParent);
    return () => window.removeEventListener('fixture-parent-refresh', refreshParent);
  }, []);
  async function refreshCollections() {
    refreshed();
    if (trackPaymentRefresh) {
      const { refunded } = await bridge('payment-view');
      setRefresh(current => ({
        ...current,
        collections: current.collections.map(item => item.transactionReference === transactionReference
          ? { ...item, refundedAmountMinor: refunded, remainingRefundableMinor: amountMinor - refunded }
          : item),
      }));
    }
  }
  return params.get('surface') === 'collections'
    ? <AlgaPayCollectionsPanel collections={refresh.collections} feeSummary={[]} summaryCounts={summaryCounts}
        canRefund={canRefund} canWithdraw={false} locale={locale} onActionCompleted={refreshCollections} />
    : <AlgaPayInvoiceTimelinePanel invoiceId={invoiceId} isFinalized readOnly={params.has('readOnly')}
        refreshKey={refresh.revision} onUpdated={refreshed} />;
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<StaffSurface />);
