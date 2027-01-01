import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildWorkflowPayload,
  paymentFailedEventPayloadSchema,
  paymentRefundedEventPayloadSchema,
} from '@alga-psa/event-schemas';
import {
  describePaymentSource,
  isAlgaPayPaymentRow,
  providerLabelForSource,
} from '../../src/lib/payments/paymentSources';
import {
  buildExternalPaymentFailedPayload,
  buildExternalPaymentRefundedPayload,
} from '../../src/lib/paymentRecordedEvent';
import { isAlgaPayPaymentPending } from '../../src/services/algapay/hostedLinkResolver';
import { createAlgaPaySyncHandlerRegistry, getAlgaPaySyncHandlerRegistry } from '../../src/services/algapay/syncRegistry';
import {
  ALGAPAY_MONEY_SNAPSHOT_RECONCILER_NAME,
  registerAlgaPayMoneyPostingHandlers,
} from '../../src/services/algapay/moneyPostingHandlers';
import { ALGAPAY_FINANCIAL_EVENT_TYPES } from '@alga-psa/shared/lib/algapay';

describe('AlgaPay S11 unit coverage — payment sources, pending ACH, workflow payloads & CE independence', () => {
  it('classifies AlgaPay payments as source: algapay even when pushed to QuickBooks or Xero', () => {
    const qboMapping = {
      mappingId: 'map-1',
      integrationType: 'quickbooks_online',
      externalEntityId: 'qbo-pay-1',
      externalRealmId: 'realm-1',
    };
    const xeroMapping = {
      mappingId: 'map-2',
      integrationType: 'xero',
      externalEntityId: 'xero-pay-1',
      externalRealmId: 'xero-conn-1',
    };

    const rowByMethod = {
      payment_id: 'pay-row-1',
      amount: 12500,
      payment_method: 'algapay',
      reference_number: 'txn_algapay_1',
      metadata: {
        origin: 'algapay',
        algapay_payment_id: 'pay_algapay_1',
        algapay_transaction_id: 'txn_algapay_1',
      },
    };
    expect(isAlgaPayPaymentRow(rowByMethod)).toBe(true);
    expect(describePaymentSource(rowByMethod, undefined)).toMatchObject({
      source: 'algapay',
      externalReference: 'pay_algapay_1',
    });
    // Must stay 'algapay' even with a live QBO or Xero mapping!
    expect(describePaymentSource(rowByMethod, qboMapping)).toMatchObject({
      source: 'algapay',
      externalReference: 'pay_algapay_1',
      mapping: qboMapping,
    });
    expect(describePaymentSource(rowByMethod, xeroMapping)).toMatchObject({
      source: 'algapay',
      externalReference: 'pay_algapay_1',
      mapping: xeroMapping,
    });
    expect(providerLabelForSource('algapay')).toBe('AlgaPay');

    // Genuine QBO payment still classifies as 'quickbooks'.
    const qboRow = {
      payment_id: 'pay-row-qbo',
      amount: 12500,
      payment_method: 'quickbooks',
      reference_number: 'qbo-ref-1',
    };
    expect(isAlgaPayPaymentRow(qboRow)).toBe(false);
    expect(describePaymentSource(qboRow, qboMapping).source).toBe('quickbooks');
  });

  it('evaluates isAlgaPayPaymentPending accurately from delegation state and coordination_state', () => {
    expect(isAlgaPayPaymentPending(null)).toBe(false);
    expect(isAlgaPayPaymentPending({ state: 'open', coordination_state: null })).toBe(false);
    expect(isAlgaPayPaymentPending({ state: 'collection_pending', coordination_state: null })).toBe(true);
    expect(
      isAlgaPayPaymentPending({
        state: 'open',
        coordination_state: {
          pending_payment: {
            payment_id: 'pay_1',
            transaction_id: 'txn_1',
            allocation_id: 'alloc_1',
            method: 'ach_debit',
            amount_minor: 5000,
            currency: 'USD',
            started_at: '2027-01-01T12:00:00Z',
          },
        },
      }),
    ).toBe(true);
    expect(
      isAlgaPayPaymentPending({
        state: 'open',
        coordination_state: { pending_payment: null },
      }),
    ).toBe(false);
  });

  it('registers all 10 financial event handlers and the snapshot reconciler on the default registry', () => {
    const custom = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(custom);
    for (const eventType of ALGAPAY_FINANCIAL_EVENT_TYPES) {
      expect(custom.resolveEventHandler(eventType), `custom handler for ${eventType}`).toBeTypeOf(
        'function',
      );
    }
    expect(custom.listSnapshotReconcilers().map((r) => r.name)).toContain(
      ALGAPAY_MONEY_SNAPSHOT_RECONCILER_NAME,
    );

    const defaultRegistry = getAlgaPaySyncHandlerRegistry();
    for (const eventType of ALGAPAY_FINANCIAL_EVENT_TYPES) {
      expect(
        defaultRegistry.resolveEventHandler(eventType),
        `default handler for ${eventType}`,
      ).toBeTypeOf('function');
    }
    expect(defaultRegistry.listSnapshotReconcilers().map((r) => r.name)).toContain(
      ALGAPAY_MONEY_SNAPSHOT_RECONCILER_NAME,
    );
  });

  it('builds schema-valid PAYMENT_FAILED and PAYMENT_REFUNDED workflow payloads without hardcoding currency', () => {
    const failed = buildExternalPaymentFailedPayload({
      invoiceId: '00000000-0000-4000-8000-000000000001',
      clientId: '00000000-0000-4000-8000-000000000002',
      failedAt: '2027-01-02T16:00:00.000Z',
      amount: 189500,
      currency: 'CAD',
      method: 'algapay',
      failureCode: 'card_declined',
      failureMessage: 'Issuer declined authorization',
      retryable: true,
    });
    const parsedFailed = paymentFailedEventPayloadSchema.safeParse(
      buildWorkflowPayload(failed as any, {
        tenantId: '00000000-0000-4000-8000-000000000099',
        occurredAt: '2027-01-02T16:00:00.000Z',
        actor: { actorType: 'SYSTEM' },
      }),
    );
    expect(parsedFailed.success).toBe(true);
    expect(failed.currency).toBe('CAD');

    const refunded = buildExternalPaymentRefundedPayload({
      paymentId: '00000000-0000-4000-8000-000000000003',
      refundedAt: '2027-01-04T11:00:00.000Z',
      amount: 45000,
      currency: 'GBP',
      reason: 'Partial SLA refund',
    });
    const parsedRefunded = paymentRefundedEventPayloadSchema.safeParse(
      buildWorkflowPayload(refunded as any, {
        tenantId: '00000000-0000-4000-8000-000000000099',
        occurredAt: '2027-01-04T11:00:00.000Z',
        actor: { actorType: 'SYSTEM' },
      }),
    );
    expect(parsedRefunded.success).toBe(true);
    expect(refunded.currency).toBe('GBP');
  });

  it('maintains CE independence: zero ee/ or @enterprise/ imports in S11 AlgaPay money posting modules', () => {
    const ceFiles = [
      path.resolve(__dirname, '../../src/services/algapay/moneyPostingHandlers.ts'),
      path.resolve(__dirname, '../../src/services/algapay/hostedLinkResolver.ts'),
      path.resolve(__dirname, '../../src/services/algapay/syncEngine.ts'),
      path.resolve(__dirname, '../../src/services/algapay/syncRegistry.ts'),
      path.resolve(__dirname, '../../src/services/algapay/syncStore.ts'),
      path.resolve(__dirname, '../../src/services/algapay/syncObservability.ts'),
      path.resolve(__dirname, '../../src/lib/payments/paymentSources.ts'),
      path.resolve(__dirname, '../../src/lib/paymentRecordedEvent.ts'),
    ];
    for (const filePath of ceFiles) {
      const content = readFileSync(filePath, 'utf-8');
      expect(content, `${path.basename(filePath)} must not import @enterprise/`).not.toMatch(
        /from\s+['"]@enterprise\//,
      );
      expect(content, `${path.basename(filePath)} must not import ee/`).not.toMatch(
        /from\s+['"][^'"]*\/ee\//,
      );
    }
  });
});
