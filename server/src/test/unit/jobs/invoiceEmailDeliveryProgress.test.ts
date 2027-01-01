import { describe, expect, it } from 'vitest';
import type { InvoiceEmailDeliverySummary } from '@alga-psa/jobs';
import { mergeInvoiceDeliverySummary, summarizeInvoiceDelivery } from '@alga-psa/jobs/lib/invoiceEmailDeliveryProgress';

type Result = InvoiceEmailDeliverySummary['results'][number];
const invoiceId = 'invoice';
const merge = (recorded: Result, incoming: Result) =>
  mergeInvoiceDeliverySummary(summarizeInvoiceDelivery([recorded]), summarizeInvoiceDelivery([incoming]));

describe('scheduled invoice summary precedence', () => {
  it.each([
    { status: 'sent' },
    { status: 'sent', deliveryAttemptId: 'attempt', finalizationPending: true },
    { status: 'pending', deliveryAttemptId: 'attempt' },
    { status: 'uncertain', deliveryAttemptId: 'attempt', manualReconciliationReference: 'reference' },
  ] as const)('preserves $status across an attemptless failure', (outcome) => {
    const recorded = { invoiceId, invoiceNumber: 'INV-1', ...outcome };
    expect(merge(recorded, { invoiceId, status: 'failed', progressRecordingFailed: true }))
      .toEqual(summarizeInvoiceDelivery([{ ...recorded, progressRecordingFailed: true }]));
  });

  it.each(['sent', 'failed'] as const)('lets a matching %s verdict settle Pending and win over a stale write', (status) => {
    const pending = { invoiceId, status: 'pending', deliveryAttemptId: 'attempt' } as const;
    const verdict = { ...pending, status, settledByWorker: true } as const;
    expect(merge(pending, verdict)).toEqual(summarizeInvoiceDelivery([verdict]));
    expect(merge(verdict, pending)).toEqual(summarizeInvoiceDelivery([verdict]));
    expect(merge(verdict, { ...pending, deliveryAttemptId: 'unrelated' }))
      .toEqual(summarizeInvoiceDelivery([verdict]));
  });

  it('retains retry guidance for a genuine pre-dispatch failure after the evidence source recovers', () => {
    const failure = { invoiceId, status: 'failed', error: 'Filing unavailable' } as const;
    expect(merge({ invoiceId, status: 'uncertain', evidenceUnavailable: true }, failure))
      .toEqual(summarizeInvoiceDelivery([failure]));
  });
});
