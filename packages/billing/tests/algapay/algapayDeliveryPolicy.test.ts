import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALGAPAY_DELIVERY_REQUIRED_GRANTS,
  buildAlgaPayCommunicationKey,
  buildAlgaPayDeliveryIdempotencyKey,
  buildAlgaPayDeliveryStatusIdempotencyKey,
  buildAlgaPaySendReference,
  evaluateAlgaPayDeliveryPolicy,
  parseAlgaPayCommunicationKind,
  resolveAlgaPayPreferences,
  resolvePublishOriginalDeliveryOwner,
  type AlgaPayDeliveryPolicyInput,
} from '../../src/services/algapay';

const BASE_DELEGATED_INPUT: AlgaPayDeliveryPolicyInput = {
  requestedMode: null,
  preferencesDeliveryMode: 'automatic',
  hasConfiguredLocalSender: false,
  hasDelegation: true,
  delegationPublished: true,
  connectionUsable: true,
  grants: [...ALGAPAY_DELIVERY_REQUIRED_GRANTS],
  capabilities: {
    ach_debit: true,
    card: true,
    autopay: true,
    delegated_delivery: true,
    pdf_transfer: true,
    refunds: true,
  },
  sharingConsent: {
    shareContact: true,
    shareDescription: false,
    sharePdf: true,
  },
  requirePdfAttachment: true,
  requireContactSharing: true,
  existingCommunicationOwner: null,
};

describe('AlgaPay Slice S8 pure delivery policy', () => {
  it('automatic mode prefers a configured local sender over remote AlgaPay delivery', () => {
    const decision = evaluateAlgaPayDeliveryPolicy({
      ...BASE_DELEGATED_INPUT,
      hasConfiguredLocalSender: true,
    });
    expect(decision).toEqual({
      ok: true,
      mode: 'automatic',
      owner: 'psa',
      suppressPaymentLink: false,
      reportToAlgaPay: true,
      sharePdfWithAlgaPay: false,
      shareContactWithAlgaPay: false,
    });
  });

  it('automatic mode falls back to authorized AlgaPay delegated delivery when no local sender is configured', () => {
    const decision = evaluateAlgaPayDeliveryPolicy({
      ...BASE_DELEGATED_INPUT,
      hasConfiguredLocalSender: false,
    });
    expect(decision).toEqual({
      ok: true,
      mode: 'automatic',
      owner: 'algapay',
      suppressPaymentLink: false,
      reportToAlgaPay: true,
      sharePdfWithAlgaPay: true,
      shareContactWithAlgaPay: true,
    });
  });

  it('explicit local mode requires a configured local sender and fails cleanly when absent', () => {
    const okDecision = evaluateAlgaPayDeliveryPolicy({
      ...BASE_DELEGATED_INPUT,
      requestedMode: 'local',
      hasConfiguredLocalSender: true,
    });
    expect(okDecision).toMatchObject({
      ok: true,
      mode: 'local',
      owner: 'psa',
      suppressPaymentLink: false,
    });

    const failDecision = evaluateAlgaPayDeliveryPolicy({
      ...BASE_DELEGATED_INPUT,
      requestedMode: 'local',
      hasConfiguredLocalSender: false,
    });
    expect(failDecision).toMatchObject({
      ok: false,
      mode: 'local',
      code: 'local_sender_unavailable',
    });
  });

  it('explicit nonpayment mode sends locally, suppresses payment link, and works even when delegation is pending', () => {
    const decision = evaluateAlgaPayDeliveryPolicy({
      ...BASE_DELEGATED_INPUT,
      requestedMode: 'nonpayment',
      hasConfiguredLocalSender: true,
      delegationPublished: false,
      connectionUsable: false,
    });
    expect(decision).toEqual({
      ok: true,
      mode: 'nonpayment',
      owner: 'psa',
      suppressPaymentLink: true,
      reportToAlgaPay: false,
      sharePdfWithAlgaPay: false,
      shareContactWithAlgaPay: false,
    });
  });

  it('surfaces structured incompatibilities before dispatch when delegated preconditions fail', () => {
    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        hasDelegation: false,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_not_found' });

    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        connectionUsable: false,
      }),
    ).toMatchObject({ ok: false, code: 'connection_unusable' });

    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        grants: ['deliveries:read'],
      }),
    ).toMatchObject({ ok: false, code: 'missing_delivery_grants' });

    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        capabilities: { ...BASE_DELEGATED_INPUT.capabilities, delegated_delivery: false },
      }),
    ).toMatchObject({ ok: false, code: 'delegated_delivery_unsupported' });

    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        delegationPublished: false,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_not_published' });

    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        sharingConsent: { shareContact: false, shareDescription: false, sharePdf: true },
      }),
    ).toMatchObject({ ok: false, code: 'contact_sharing_prohibited' });

    // PDF sharing consent off -> pdf_transfer_prohibited
    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        sharingConsent: { shareContact: true, shareDescription: false, sharePdf: false },
      }),
    ).toMatchObject({ ok: false, code: 'pdf_transfer_prohibited' });

    // pdf_transfer capability off -> pdf_transfer_prohibited
    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        capabilities: { ...BASE_DELEGATED_INPUT.capabilities, pdf_transfer: false },
      }),
    ).toMatchObject({ ok: false, code: 'pdf_transfer_prohibited' });

    // Automatic fallback with no local sender also surfaces pdf_transfer_prohibited cleanly
    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: null,
        hasConfiguredLocalSender: false,
        sharingConsent: { shareContact: true, shareDescription: false, sharePdf: false },
      }),
    ).toMatchObject({ ok: false, code: 'pdf_transfer_prohibited' });
  });

  it('enforces one owner per communication and rejects silent cross-owner switches', () => {
    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'delegated',
        existingCommunicationOwner: 'psa',
      }),
    ).toMatchObject({ ok: false, code: 'communication_owner_conflict' });

    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'local',
        hasConfiguredLocalSender: true,
        existingCommunicationOwner: 'algapay',
      }),
    ).toMatchObject({ ok: false, code: 'communication_owner_conflict' });

    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'nonpayment',
        hasConfiguredLocalSender: true,
        existingCommunicationOwner: 'algapay',
      }),
    ).toMatchObject({ ok: false, code: 'communication_owner_conflict' });

    // Automatic mode stays pinned to existing owner even if local sender becomes available later
    expect(
      evaluateAlgaPayDeliveryPolicy({
        ...BASE_DELEGATED_INPUT,
        requestedMode: 'automatic',
        hasConfiguredLocalSender: true,
        existingCommunicationOwner: 'algapay',
      }),
    ).toMatchObject({ ok: true, owner: 'algapay' });
  });

  it('evaluates delivery_mode across the 4-level MSP -> client -> billing profile -> invoice preference chain', () => {
    const resolved = resolveAlgaPayPreferences({
      msp: { delivery_mode: 'local' },
      client: { delivery_mode: 'delegated' },
      billingProfile: { delivery_mode: null },
      invoice: { delivery_mode: 'nonpayment' },
    });
    expect(resolved.deliveryMode).toBe('nonpayment');

    const inherited = resolveAlgaPayPreferences({
      msp: { delivery_mode: 'delegated' },
      client: {},
      billingProfile: { delivery_mode: null },
      invoice: null,
    });
    expect(inherited.deliveryMode).toBe('delegated');

    const defaulted = resolveAlgaPayPreferences({});
    expect(defaulted.deliveryMode).toBe('automatic');
  });

  it('aligns publish original delivery owner with resolved delivery capability and consent', () => {
    // Default with no sharing consent stays 'psa' (preserves S7 defaults)
    expect(
      resolvePublishOriginalDeliveryOwner({
        deliveryMode: 'automatic',
        hasConfiguredLocalSender: false,
        grants: [...ALGAPAY_DELIVERY_REQUIRED_GRANTS],
        connectionCapabilities: { enabled: { delegated_delivery: true, pdf_transfer: true } },
        sharingConsent: { shareContact: false, sharePdf: false },
      }),
    ).toBe('psa');

    // Explicit delegated with full consent + capability -> 'algapay'
    expect(
      resolvePublishOriginalDeliveryOwner({
        deliveryMode: 'delegated',
        hasConfiguredLocalSender: true,
        grants: [...ALGAPAY_DELIVERY_REQUIRED_GRANTS],
        connectionCapabilities: { enabled: { delegated_delivery: true, pdf_transfer: true } },
        sharingConsent: { shareContact: true, sharePdf: true },
      }),
    ).toBe('algapay');

    // Automatic with no local sender and full consent + capability -> 'algapay'
    expect(
      resolvePublishOriginalDeliveryOwner({
        deliveryMode: 'automatic',
        hasConfiguredLocalSender: false,
        grants: [...ALGAPAY_DELIVERY_REQUIRED_GRANTS],
        connectionCapabilities: { enabled: { delegated_delivery: true, pdf_transfer: true } },
        sharingConsent: { shareContact: true, sharePdf: true },
      }),
    ).toBe('algapay');

    // Automatic with configured local sender prefers 'psa'
    expect(
      resolvePublishOriginalDeliveryOwner({
        deliveryMode: 'automatic',
        hasConfiguredLocalSender: true,
        grants: [...ALGAPAY_DELIVERY_REQUIRED_GRANTS],
        connectionCapabilities: { enabled: { delegated_delivery: true, pdf_transfer: true } },
        sharingConsent: { shareContact: true, sharePdf: true },
      }),
    ).toBe('psa');
  });

  it('formats canonical communication keys, send references, and idempotency keys', () => {
    expect(buildAlgaPayCommunicationKey('original')).toBe('original');
    expect(buildAlgaPayCommunicationKey('revision', 2)).toBe('revision:2');
    expect(buildAlgaPayCommunicationKey('reminder', 1)).toBe('reminder:1');
    expect(buildAlgaPayCommunicationKey('receipt', 'txn_123')).toBe('receipt:txn_123');

    expect(parseAlgaPayCommunicationKind('original')).toBe('original');
    expect(parseAlgaPayCommunicationKind('revision:3')).toBe('revision');
    expect(parseAlgaPayCommunicationKind('reminder:2')).toBe('reminder');
    expect(parseAlgaPayCommunicationKind('receipt:txn_1')).toBe('receipt');

    const ref = buildAlgaPaySendReference('del-1234', 'original', 0, 'abcdef123456');
    expect(ref).toBe('send_del1234_original_r0_abcdef123456');
    expect(buildAlgaPayDeliveryIdempotencyKey(ref)).toBe(`delivery:create:${ref}`);
    expect(buildAlgaPayDeliveryStatusIdempotencyKey(ref, 'bounced', 'svix_1')).toBe(
      `delivery:status:${ref}:bounced:svix_1`,
    );
  });

  it('contains zero EE imports across S8 delivery modules', () => {
    const dir = path.resolve(__dirname, '../../src/services/algapay');
    const forbidden = /(?:from|import)\s+['"](?:@enterprise|@ee|.*\/ee\/|ee\/)/;
    for (const file of ['deliveryPolicy.ts', 'deliveryHandlers.ts', 'invoiceDeliveryService.ts']) {
      const source = readFileSync(path.join(dir, file), 'utf8');
      expect(source, `Unexpected EE import in ${file}`).not.toMatch(forbidden);
    }
  });
});
