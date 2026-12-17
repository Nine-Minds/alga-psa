import connectionsJson from './fixtures/connections.json' with { type: 'json' };
import customersJson from './fixtures/customers.json' with { type: 'json' };
import authorizationsJson from './fixtures/authorizations.json' with { type: 'json' };
import paymentRequestsJson from './fixtures/payment-requests.json' with { type: 'json' };
import deliveriesJson from './fixtures/deliveries.json' with { type: 'json' };
import confirmationsJson from './fixtures/confirmations.json' with { type: 'json' };
import eventsJson from './fixtures/events.json' with { type: 'json' };
import snapshotJson from './fixtures/snapshot.json' with { type: 'json' };
import paymentsPayoutsRefundsJson from './fixtures/payments-payouts-refunds.json' with { type: 'json' };
import errorsJson from './fixtures/errors.json' with { type: 'json' };
import {
  AlgaPayErrorEnvelopeSchema,
  AlgaPayEventEnvelopeSchema,
  AlgaPayKnownEventEnvelopeSchema,
  AlgaPayUnknownVersionEventEnvelopeSchema,
  ConfirmationResponseSchema,
  ConnectionCredentialsSchema,
  ConnectionCurrentSchema,
  CreateConfirmationRequestSchema,
  CreateConnectionRequestSchema,
  CreateConnectionResponseSchema,
  CreateDeliveryRequestSchema,
  CreatePayerSessionRequestSchema,
  CreatePaymentRequestRequestSchema,
  CreateRefundRequestSchema,
  CustomerSchema,
  DeliveryRecordSchema,
  ExchangeConnectionRequestSchema,
  ExchangeConnectionResponseSchema,
  ListEventsResponseSchema,
  ListPaymentsResponseSchema,
  ListPayoutsResponseSchema,
  PatchPaymentRequestRequestSchema,
  PayerSessionResponseSchema,
  PaymentRequestSchema,
  PaymentSchema,
  PayoutSchema,
  ReauthorizeConnectionRequestSchema,
  RefreshCredentialsRequestSchema,
  RefundSchema,
  RenewPaymentRequestRequestSchema,
  RevokeAuthorizationRequestSchema,
  RevokeAuthorizationResponseSchema,
  RevokeConnectionRequestSchema,
  RevokeConnectionResponseSchema,
  SnapshotPageResponseSchema,
  UpdateDeliveryStatusRequestSchema,
  UpsertCustomerRequestSchema,
  WithdrawPaymentRequestRequestSchema,
} from './schemas';
import type {
  AlgaPayErrorEnvelope,
  AlgaPayKnownEventEnvelope,
  AlgaPayUnknownVersionEventEnvelope,
  ConfirmationResponse,
  ConnectionCredentials,
  ConnectionCurrent,
  CreateConfirmationRequest,
  CreateConnectionRequest,
  CreateConnectionResponse,
  CreateDeliveryRequest,
  CreatePayerSessionRequest,
  CreatePaymentRequestRequest,
  CreateRefundRequest,
  Customer,
  DeliveryRecord,
  ExchangeConnectionRequest,
  ExchangeConnectionResponse,
  ListEventsResponse,
  ListPaymentsResponse,
  ListPayoutsResponse,
  PatchPaymentRequestRequest,
  PayerSessionResponse,
  Payment,
  PaymentRequest,
  Payout,
  ReauthorizeConnectionRequest,
  RefreshCredentialsRequest,
  Refund,
  RenewPaymentRequestRequest,
  RevokeAuthorizationRequest,
  RevokeAuthorizationResponse,
  RevokeConnectionRequest,
  RevokeConnectionResponse,
  SnapshotPageResponse,
  UpdateDeliveryStatusRequest,
  UpsertCustomerRequest,
  WithdrawPaymentRequestRequest,
} from './schemas';

export interface AlgaPayErrorFixture {
  status: number;
  headers: Record<string, string>;
  body: AlgaPayErrorEnvelope;
}

export interface AlgaPayV1FixtureManifest {
  connections: {
    createRequest: CreateConnectionRequest;
    createResponse: CreateConnectionResponse;
    exchangePendingRequest: ExchangeConnectionRequest;
    exchangePendingResponse: ExchangeConnectionResponse;
    exchangeApprovedRequest: ExchangeConnectionRequest;
    exchangeApprovedResponse: ExchangeConnectionResponse;
    refreshCredentialsRequest: RefreshCredentialsRequest;
    refreshCredentialsResponse: ConnectionCredentials;
    currentResponse: ConnectionCurrent;
    /** Additive: the same payload once a fee schedule is advertised. */
    currentWithFeeScheduleResponse: ConnectionCurrent;
    revokeRequest: RevokeConnectionRequest;
    /** 200 that confirms a revoke (status revoked, revoked_at set, same connection id and environment). */
    revokeResponse: RevokeConnectionResponse;
    /** Replay or repeat of an already-revoked connection: 200 carrying the ORIGINAL revoked_at. */
    revokeAlreadyRevokedResponse: RevokeConnectionResponse;
    /** Negative sample: a schema-valid 200 that is not a confirmation (status active). */
    revokeNotRevokedResponse: RevokeConnectionResponse;
    /** Negative sample: a schema-valid 200 for a different connection id. */
    revokeMismatchedConnectionResponse: RevokeConnectionResponse;
    reauthorizeRequest: ReauthorizeConnectionRequest;
    reauthorizeResponse: CreateConnectionResponse;
  };
  customers: {
    upsertMinimalRequest: UpsertCustomerRequest;
    upsertMinimalResponse: Customer;
    upsertConsentedContactRequest: UpsertCustomerRequest;
    upsertConsentedContactResponse: Customer;
  };
  authorizations: {
    createPayerSessionRequest: CreatePayerSessionRequest;
    createPayerSessionResponse: PayerSessionResponse;
    revokeAuthorizationRequest: RevokeAuthorizationRequest;
    revokeAuthorizationResponse: RevokeAuthorizationResponse;
    revokeAuthorizationAlreadyRevokedResponse: RevokeAuthorizationResponse;
  };
  paymentRequests: {
    createSandboxInvoiceRequest: CreatePaymentRequestRequest;
    createSandboxInvoiceResponse: PaymentRequest;
    createConsentedRichRequest: CreatePaymentRequestRequest;
    createConsentedRichResponse: PaymentRequest;
    createAutopayRequest: CreatePaymentRequestRequest;
    createAutopayResponse: PaymentRequest;
    getResponse: PaymentRequest;
    patchRequest: PatchPaymentRequestRequest;
    patchResponse: PaymentRequest;
    renewRequest: RenewPaymentRequestRequest;
    renewResponse: PaymentRequest;
    withdrawRequest: WithdrawPaymentRequestRequest;
    withdrawResponse: PaymentRequest;
  };
  deliveries: {
    createOriginalRequest: CreateDeliveryRequest;
    createOriginalResponse: DeliveryRecord;
    createRevisionRequest: CreateDeliveryRequest;
    createRevisionResponse: DeliveryRecord;
    createReminderRequest: CreateDeliveryRequest;
    createReminderResponse: DeliveryRecord;
    createReceiptRequest: CreateDeliveryRequest;
    createReceiptResponse: DeliveryRecord;
    getBySendReferenceResponse: DeliveryRecord;
    updateStatusDeliveredRequest: UpdateDeliveryStatusRequest;
    updateStatusDeliveredResponse: DeliveryRecord;
    updateStatusBouncedRequest: UpdateDeliveryStatusRequest;
    updateStatusBouncedResponse: DeliveryRecord;
    updateStatusDelayedRequest: UpdateDeliveryStatusRequest;
    updateStatusDelayedResponse: DeliveryRecord;
  };
  confirmations: {
    approveRequest: CreateConfirmationRequest;
    approveResponse: ConfirmationResponse;
    deferRequest: CreateConfirmationRequest;
    deferResponse: ConfirmationResponse;
  };
  events: {
    listResponse: ListEventsResponse;
    families: Record<string, AlgaPayKnownEventEnvelope>;
    unknownFinancialSchemaVersion: AlgaPayUnknownVersionEventEnvelope;
  };
  snapshot: {
    page1: SnapshotPageResponse;
    page2: SnapshotPageResponse;
  };
  paymentsPayoutsRefunds: {
    listPaymentsResponse: ListPaymentsResponse;
    getPaymentResponse: Payment;
    listPayoutsResponse: ListPayoutsResponse;
    getPayoutResponse: Payout;
    createRefundRequest: CreateRefundRequest;
    createRefundResponse: Refund;
  };
  errors: Record<keyof typeof errorsJson, AlgaPayErrorFixture>;
}

/**
 * Validates every frozen v1 JSON fixture against its strict Zod v4 schema and
 * returns a deeply cloned, typed manifest.
 */
export function loadAlgaPayV1Fixtures(): AlgaPayV1FixtureManifest {
  const validatedErrors = Object.fromEntries(
    Object.entries(errorsJson).map(([name, fixture]) => [
      name,
      {
        status: fixture.status,
        headers: { ...fixture.headers },
        body: AlgaPayErrorEnvelopeSchema.parse(fixture.body),
      },
    ]),
  ) as Record<keyof typeof errorsJson, AlgaPayErrorFixture>;

  const validatedFamilies = Object.fromEntries(
    Object.entries(eventsJson.families).map(([name, evt]) => [
      name,
      AlgaPayKnownEventEnvelopeSchema.parse(evt),
    ]),
  );

  // Also ensure every known family event passes the wire union schema.
  for (const evt of Object.values(validatedFamilies)) {
    AlgaPayEventEnvelopeSchema.parse(evt);
  }
  const unknownVersion = AlgaPayUnknownVersionEventEnvelopeSchema.parse(
    eventsJson.unknownFinancialSchemaVersion,
  );
  AlgaPayEventEnvelopeSchema.parse(unknownVersion);

  return structuredClone({
    connections: {
      createRequest: CreateConnectionRequestSchema.parse(connectionsJson.createRequest),
      createResponse: CreateConnectionResponseSchema.parse(connectionsJson.createResponse),
      exchangePendingRequest: ExchangeConnectionRequestSchema.parse(connectionsJson.exchangePendingRequest),
      exchangePendingResponse: ExchangeConnectionResponseSchema.parse(connectionsJson.exchangePendingResponse),
      exchangeApprovedRequest: ExchangeConnectionRequestSchema.parse(connectionsJson.exchangeApprovedRequest),
      exchangeApprovedResponse: ExchangeConnectionResponseSchema.parse(connectionsJson.exchangeApprovedResponse),
      refreshCredentialsRequest: RefreshCredentialsRequestSchema.parse(connectionsJson.refreshCredentialsRequest),
      refreshCredentialsResponse: ConnectionCredentialsSchema.parse(connectionsJson.refreshCredentialsResponse),
      currentResponse: ConnectionCurrentSchema.parse(connectionsJson.currentResponse),
      currentWithFeeScheduleResponse: ConnectionCurrentSchema.parse(connectionsJson.currentWithFeeScheduleResponse),
      revokeRequest: RevokeConnectionRequestSchema.parse(connectionsJson.revokeRequest),
      revokeResponse: RevokeConnectionResponseSchema.parse(connectionsJson.revokeResponse),
      revokeAlreadyRevokedResponse: RevokeConnectionResponseSchema.parse(connectionsJson.revokeAlreadyRevokedResponse),
      revokeNotRevokedResponse: RevokeConnectionResponseSchema.parse(connectionsJson.revokeNotRevokedResponse),
      revokeMismatchedConnectionResponse: RevokeConnectionResponseSchema.parse(
        connectionsJson.revokeMismatchedConnectionResponse,
      ),
      reauthorizeRequest: ReauthorizeConnectionRequestSchema.parse(connectionsJson.reauthorizeRequest),
      reauthorizeResponse: CreateConnectionResponseSchema.parse(connectionsJson.reauthorizeResponse),
    },
    customers: {
      upsertMinimalRequest: UpsertCustomerRequestSchema.parse(customersJson.upsertMinimalRequest),
      upsertMinimalResponse: CustomerSchema.parse(customersJson.upsertMinimalResponse),
      upsertConsentedContactRequest: UpsertCustomerRequestSchema.parse(customersJson.upsertConsentedContactRequest),
      upsertConsentedContactResponse: CustomerSchema.parse(customersJson.upsertConsentedContactResponse),
    },
    authorizations: {
      createPayerSessionRequest: CreatePayerSessionRequestSchema.parse(
        authorizationsJson.createPayerSessionRequest,
      ),
      createPayerSessionResponse: PayerSessionResponseSchema.parse(
        authorizationsJson.createPayerSessionResponse,
      ),
      revokeAuthorizationRequest: RevokeAuthorizationRequestSchema.parse(
        authorizationsJson.revokeAuthorizationRequest,
      ),
      revokeAuthorizationResponse: RevokeAuthorizationResponseSchema.parse(
        authorizationsJson.revokeAuthorizationResponse,
      ),
      revokeAuthorizationAlreadyRevokedResponse: RevokeAuthorizationResponseSchema.parse(
        authorizationsJson.revokeAuthorizationAlreadyRevokedResponse,
      ),
    },
    paymentRequests: {
      createSandboxInvoiceRequest: CreatePaymentRequestRequestSchema.parse(
        paymentRequestsJson.createSandboxInvoiceRequest,
      ),
      createSandboxInvoiceResponse: PaymentRequestSchema.parse(
        paymentRequestsJson.createSandboxInvoiceResponse,
      ),
      createConsentedRichRequest: CreatePaymentRequestRequestSchema.parse(
        paymentRequestsJson.createConsentedRichRequest,
      ),
      createConsentedRichResponse: PaymentRequestSchema.parse(
        paymentRequestsJson.createConsentedRichResponse,
      ),
      createAutopayRequest: CreatePaymentRequestRequestSchema.parse(
        paymentRequestsJson.createAutopayRequest,
      ),
      createAutopayResponse: PaymentRequestSchema.parse(
        paymentRequestsJson.createAutopayResponse,
      ),
      getResponse: PaymentRequestSchema.parse(paymentRequestsJson.getResponse),
      patchRequest: PatchPaymentRequestRequestSchema.parse(paymentRequestsJson.patchRequest),
      patchResponse: PaymentRequestSchema.parse(paymentRequestsJson.patchResponse),
      renewRequest: RenewPaymentRequestRequestSchema.parse(paymentRequestsJson.renewRequest),
      renewResponse: PaymentRequestSchema.parse(paymentRequestsJson.renewResponse),
      withdrawRequest: WithdrawPaymentRequestRequestSchema.parse(paymentRequestsJson.withdrawRequest),
      withdrawResponse: PaymentRequestSchema.parse(paymentRequestsJson.withdrawResponse),
    },
    deliveries: {
      createOriginalRequest: CreateDeliveryRequestSchema.parse(deliveriesJson.createOriginalRequest),
      createOriginalResponse: DeliveryRecordSchema.parse(deliveriesJson.createOriginalResponse),
      createRevisionRequest: CreateDeliveryRequestSchema.parse(deliveriesJson.createRevisionRequest),
      createRevisionResponse: DeliveryRecordSchema.parse(deliveriesJson.createRevisionResponse),
      createReminderRequest: CreateDeliveryRequestSchema.parse(deliveriesJson.createReminderRequest),
      createReminderResponse: DeliveryRecordSchema.parse(deliveriesJson.createReminderResponse),
      createReceiptRequest: CreateDeliveryRequestSchema.parse(deliveriesJson.createReceiptRequest),
      createReceiptResponse: DeliveryRecordSchema.parse(deliveriesJson.createReceiptResponse),
      getBySendReferenceResponse: DeliveryRecordSchema.parse(deliveriesJson.getBySendReferenceResponse),
      updateStatusDeliveredRequest: UpdateDeliveryStatusRequestSchema.parse(
        deliveriesJson.updateStatusDeliveredRequest,
      ),
      updateStatusDeliveredResponse: DeliveryRecordSchema.parse(
        deliveriesJson.updateStatusDeliveredResponse,
      ),
      updateStatusBouncedRequest: UpdateDeliveryStatusRequestSchema.parse(
        deliveriesJson.updateStatusBouncedRequest,
      ),
      updateStatusBouncedResponse: DeliveryRecordSchema.parse(
        deliveriesJson.updateStatusBouncedResponse,
      ),
      updateStatusDelayedRequest: UpdateDeliveryStatusRequestSchema.parse(
        deliveriesJson.updateStatusDelayedRequest,
      ),
      updateStatusDelayedResponse: DeliveryRecordSchema.parse(
        deliveriesJson.updateStatusDelayedResponse,
      ),
    },
    confirmations: {
      approveRequest: CreateConfirmationRequestSchema.parse(confirmationsJson.approveRequest),
      approveResponse: ConfirmationResponseSchema.parse(confirmationsJson.approveResponse),
      deferRequest: CreateConfirmationRequestSchema.parse(confirmationsJson.deferRequest),
      deferResponse: ConfirmationResponseSchema.parse(confirmationsJson.deferResponse),
    },
    events: {
      listResponse: ListEventsResponseSchema.parse(eventsJson.listResponse),
      families: validatedFamilies,
      unknownFinancialSchemaVersion: unknownVersion,
    },
    snapshot: {
      page1: SnapshotPageResponseSchema.parse(snapshotJson.page1),
      page2: SnapshotPageResponseSchema.parse(snapshotJson.page2),
    },
    paymentsPayoutsRefunds: {
      listPaymentsResponse: ListPaymentsResponseSchema.parse(paymentsPayoutsRefundsJson.listPaymentsResponse),
      getPaymentResponse: PaymentSchema.parse(paymentsPayoutsRefundsJson.getPaymentResponse),
      listPayoutsResponse: ListPayoutsResponseSchema.parse(paymentsPayoutsRefundsJson.listPayoutsResponse),
      getPayoutResponse: PayoutSchema.parse(paymentsPayoutsRefundsJson.getPayoutResponse),
      createRefundRequest: CreateRefundRequestSchema.parse(paymentsPayoutsRefundsJson.createRefundRequest),
      createRefundResponse: RefundSchema.parse(paymentsPayoutsRefundsJson.createRefundResponse),
    },
    errors: validatedErrors,
  });
}

export const ALGAPAY_V1_FIXTURES: Readonly<AlgaPayV1FixtureManifest> = Object.freeze(
  loadAlgaPayV1Fixtures(),
);
