import { z } from 'zod';
import { ALGAPAY_SCHEMA_VERSION } from './constants';

// ── Common Primitives ────────────────────────────────────────────────────────

export const AlgaPayEnvironmentSchema = z.enum(['sandbox', 'live']);
export type AlgaPayEnvironment = z.infer<typeof AlgaPayEnvironmentSchema>;

export const IsoDateTimeSchema = z.string().datetime({ offset: true });
export type IsoDateTime = z.infer<typeof IsoDateTimeSchema>;

export const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD calendar date');
export type IsoDate = z.infer<typeof IsoDateSchema>;

export const CurrencyCodeSchema = z.string().regex(/^[A-Z]{3}$/, 'Expected 3-letter uppercase ISO 4217 currency code');
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

export const MinorUnitAmountSchema = z.number().int().nonnegative();
export const PositiveMinorUnitAmountSchema = z.number().int().positive();

export const OpaqueReferenceSchema = z.string().trim().min(1).max(128);
export const RevisionSchema = z.number().int().positive();
export const WriterGenerationSchema = z.number().int().positive();

export const PaymentMethodTypeSchema = z.enum(['ach_debit', 'card']);
export type PaymentMethodType = z.infer<typeof PaymentMethodTypeSchema>;

export const CollectionModeSchema = z.enum(['manual', 'automatic']);
export type CollectionMode = z.infer<typeof CollectionModeSchema>;

export const CommunicationOwnerSchema = z.enum(['psa', 'algapay', 'none']);
export type CommunicationOwner = z.infer<typeof CommunicationOwnerSchema>;

export const CommunicationTypeSchema = z.enum(['original', 'revision', 'reminder', 'receipt']);
export type CommunicationType = z.infer<typeof CommunicationTypeSchema>;

export const AlgaPayGrantSchema = z.enum([
  'connections:read',
  'connections:write',
  'customers:write',
  'payment_requests:read',
  'payment_requests:write',
  'deliveries:read',
  'deliveries:write',
  'confirmations:write',
  'events:read',
  'snapshot:read',
  'payments:read',
  'payouts:read',
  'refunds:write',
]);
export type AlgaPayGrant = z.infer<typeof AlgaPayGrantSchema>;

// ── Connections & Onboarding ─────────────────────────────────────────────────

export const CreateConnectionRequestSchema = z.object({
  installation_reference: OpaqueReferenceSchema,
  tenant_reference: OpaqueReferenceSchema,
  exchange_challenge: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
export type CreateConnectionRequest = z.infer<typeof CreateConnectionRequestSchema>;

export const CreateConnectionResponseSchema = z.object({
  onboarding_id: OpaqueReferenceSchema,
  poll_handle: OpaqueReferenceSchema,
  approval_url: z.string().url(),
  expires_at: IsoDateTimeSchema,
  status: z.literal('pending_approval'),
  environment: AlgaPayEnvironmentSchema,
}).strict();
export type CreateConnectionResponse = z.infer<typeof CreateConnectionResponseSchema>;

export const ExchangeConnectionRequestSchema = z.object({
  poll_handle: OpaqueReferenceSchema,
  exchange_verifier: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
}).strict();
export type ExchangeConnectionRequest = z.infer<typeof ExchangeConnectionRequestSchema>;

export const RefreshCredentialsRequestSchema = z.object({
  refresh_token: z.string().min(1),
}).strict();
export type RefreshCredentialsRequest = z.infer<typeof RefreshCredentialsRequestSchema>;

export const ConnectionCredentialsSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_at: IsoDateTimeSchema,
}).strict();
export type ConnectionCredentials = z.infer<typeof ConnectionCredentialsSchema>;

export const MerchantSummarySchema = z.object({
  merchant_id: OpaqueReferenceSchema,
  display_name: z.string().min(1).max(200),
  country: z.string().regex(/^[A-Z]{2}$/, 'Expected 2-letter ISO 3166 country code'),
  supported_currencies: z.array(CurrencyCodeSchema).min(1),
}).strict();
export type MerchantSummary = z.infer<typeof MerchantSummarySchema>;

export const EnabledCapabilitiesSchema = z.object({
  ach_debit: z.boolean(),
  card: z.boolean(),
  autopay: z.boolean(),
  delegated_delivery: z.boolean(),
  pdf_transfer: z.boolean(),
  refunds: z.boolean(),
}).strict();
export type EnabledCapabilities = z.infer<typeof EnabledCapabilitiesSchema>;

export const ActiveTermsReferenceSchema = z.object({
  terms_id: OpaqueReferenceSchema,
  version: z.string().min(1).max(64),
  accepted_at: IsoDateTimeSchema,
}).strict();
export type ActiveTermsReference = z.infer<typeof ActiveTermsReferenceSchema>;

export const ConnectionHealthSchema = z.object({
  status: z.enum(['healthy', 'degraded', 'disconnected', 'revoked']),
  last_sync_at: IsoDateTimeSchema.nullable(),
  degraded_reason: z.string().min(1).nullable().optional(),
}).strict();
export type ConnectionHealth = z.infer<typeof ConnectionHealthSchema>;

/**
 * Fee schedule advertised on the connection (contract v1, additive). Amounts are integer minor units of
 * `currency`; the card percentage is in basis points (290 = 2.9%). `version` identifies the schedule
 * revision and `reference` is an opaque handle for it. Absent (omitted or null) before approval completes.
 */
export const FeeScheduleSchema = z.object({
  version: z.string().min(1).max(64),
  reference: OpaqueReferenceSchema,
  currency: CurrencyCodeSchema,
  effective_at: IsoDateTimeSchema,
  card: z.object({
    percentage_basis_points: z.number().int().nonnegative().max(10_000),
    fixed_amount: MinorUnitAmountSchema,
  }).strict(),
  ach_debit: z.object({
    flat_amount: MinorUnitAmountSchema,
  }).strict(),
  return_fee: MinorUnitAmountSchema,
  dispute_fee: MinorUnitAmountSchema,
}).strict();
export type FeeSchedule = z.infer<typeof FeeScheduleSchema>;

export const ConnectionCurrentSchema = z.object({
  connection_id: OpaqueReferenceSchema,
  environment: AlgaPayEnvironmentSchema,
  installation_reference: OpaqueReferenceSchema,
  tenant_reference: OpaqueReferenceSchema,
  merchant: MerchantSummarySchema,
  status: z.enum(['active', 'pending_verification', 'restricted', 'revoked']),
  verification_state: z.enum(['unverified', 'pending', 'verified', 'restricted', 'rejected']),
  pending_requirements: z.array(z.string().min(1)),
  grants: z.array(AlgaPayGrantSchema),
  enabled_capabilities: EnabledCapabilitiesSchema,
  active_terms_reference: ActiveTermsReferenceSchema,
  health: ConnectionHealthSchema,
  writer_generation: WriterGenerationSchema,
  console_url: z.string().url(),
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
  revoked_at: IsoDateTimeSchema.nullable(),
  /** Optional so payloads that predate the fee schedule still parse. */
  fee_schedule: FeeScheduleSchema.nullable().optional(),
}).strict();
export type ConnectionCurrent = z.infer<typeof ConnectionCurrentSchema>;

export const ExchangeConnectionPendingResponseSchema = z.object({
  status: z.literal('pending_approval'),
  onboarding_id: OpaqueReferenceSchema,
  poll_handle: OpaqueReferenceSchema,
  expires_at: IsoDateTimeSchema,
  environment: AlgaPayEnvironmentSchema,
}).strict();

export const ExchangeConnectionApprovedResponseSchema = z.object({
  status: z.literal('approved'),
  connection: ConnectionCurrentSchema,
  credentials: ConnectionCredentialsSchema,
}).strict();

export const ExchangeConnectionResponseSchema = z.discriminatedUnion('status', [
  ExchangeConnectionPendingResponseSchema,
  ExchangeConnectionApprovedResponseSchema,
]);
export type ExchangeConnectionResponse = z.infer<typeof ExchangeConnectionResponseSchema>;

export const RevokeConnectionRequestSchema = z.object({
  reason: z.string().min(1).max(500),
  initiator_reference: OpaqueReferenceSchema.optional(),
}).strict();
export type RevokeConnectionRequest = z.infer<typeof RevokeConnectionRequestSchema>;

export const RevokeConnectionResponseSchema = z.object({
  connection: ConnectionCurrentSchema,
}).strict();
export type RevokeConnectionResponse = z.infer<typeof RevokeConnectionResponseSchema>;

export const ReauthorizeConnectionRequestSchema = z.object({
  installation_reference: OpaqueReferenceSchema,
  reason: z.enum(['transfer', 'writer_rotation', 'recovery']),
}).strict();
export type ReauthorizeConnectionRequest = z.infer<typeof ReauthorizeConnectionRequestSchema>;

// ── Customers ────────────────────────────────────────────────────────────────

export const ConsentedContactSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  email: z.string().email().optional(),
  phone: z.string().min(1).max(64).optional(),
  locale: z.string().min(2).max(32).optional(),
}).strict();
export type ConsentedContact = z.infer<typeof ConsentedContactSchema>;

export const UpsertCustomerRequestSchema = z.object({
  external_reference: OpaqueReferenceSchema,
  display_name: z.string().min(1).max(200).optional(),
  contact: ConsentedContactSchema.optional(),
}).strict();
export type UpsertCustomerRequest = z.infer<typeof UpsertCustomerRequestSchema>;

export const CustomerSchema = z.object({
  customer_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  display_name: z.string().min(1).max(200).nullable(),
  contact: ConsentedContactSchema.nullable(),
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
}).strict();
export type Customer = z.infer<typeof CustomerSchema>;

// ── Payer Sessions & Authorizations (S13, additive v1) ──────────────────────

export const PayerSessionPurposeSchema = z.enum(['manage_methods', 'autopay_authorization']);
export type PayerSessionPurpose = z.infer<typeof PayerSessionPurposeSchema>;

export const CreatePayerSessionRequestSchema = z.object({
  customer_reference: OpaqueReferenceSchema,
  purpose: PayerSessionPurposeSchema.optional(),
  allowed_methods: z.array(PaymentMethodTypeSchema).min(1).optional(),
  currency: CurrencyCodeSchema.optional(),
  max_amount: PositiveMinorUnitAmountSchema.nullable().optional(),
}).strict();
export type CreatePayerSessionRequest = z.infer<typeof CreatePayerSessionRequestSchema>;

export const AuthorizationStatusSchema = z.enum(['active', 'revoked']);
export type AuthorizationStatus = z.infer<typeof AuthorizationStatusSchema>;

export const AuthorizationSummarySchema = z.object({
  authorization_reference: OpaqueReferenceSchema,
  customer_reference: OpaqueReferenceSchema,
  method: PaymentMethodTypeSchema,
  masked_label: z.string().min(1).max(120),
  max_amount: PositiveMinorUnitAmountSchema.nullable(),
  currency: CurrencyCodeSchema,
  status: AuthorizationStatusSchema,
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
  revoked_at: IsoDateTimeSchema.nullable(),
  revoked_reason: z.string().min(1).max(500).nullable(),
}).strict();
export type AuthorizationSummary = z.infer<typeof AuthorizationSummarySchema>;

export const RevokeAuthorizationRequestSchema = z.object({
  reason: z.string().min(1).max(500),
  initiator_reference: OpaqueReferenceSchema.optional(),
}).strict();
export type RevokeAuthorizationRequest = z.infer<typeof RevokeAuthorizationRequestSchema>;

export const RevokeAuthorizationResponseSchema = z.object({
  authorization: AuthorizationSummarySchema,
}).strict();
export type RevokeAuthorizationResponse = z.infer<typeof RevokeAuthorizationResponseSchema>;

// ── Payment Requests ─────────────────────────────────────────────────────────

export const PaymentRequestCollectionPolicySchema = z.object({
  mode: CollectionModeSchema,
  authority_until: IsoDateTimeSchema,
  /** Optional scheduled automatic debit timestamp (additive v1, S13). */
  scheduled_for: IsoDateTimeSchema.optional(),
}).strict();
export type PaymentRequestCollectionPolicy = z.infer<typeof PaymentRequestCollectionPolicySchema>;

export const PaymentRequestDeliveryOwnersSchema = z.object({
  original: CommunicationOwnerSchema,
  revision: CommunicationOwnerSchema.optional(),
  reminders: CommunicationOwnerSchema,
  receipts: CommunicationOwnerSchema,
}).strict();
export type PaymentRequestDeliveryOwners = z.infer<typeof PaymentRequestDeliveryOwnersSchema>;

export const ConsentedInvoiceSummarySchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(1000).optional(),
  memo: z.string().min(1).max(500).optional(),
}).strict();
export type ConsentedInvoiceSummary = z.infer<typeof ConsentedInvoiceSummarySchema>;

export const PdfTransferInputSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, 'Expected hex SHA-256 digest'),
  content_type: z.literal('application/pdf'),
  byte_length: z.number().int().positive(),
  filename: z.string().min(1).max(255),
  content_base64: z.string().min(1).optional(),
}).strict();
export type PdfTransferInput = z.infer<typeof PdfTransferInputSchema>;

export const PdfTransferMetadataSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  content_type: z.literal('application/pdf'),
  byte_length: z.number().int().positive(),
  filename: z.string().min(1).max(255),
}).strict();
export type PdfTransferMetadata = z.infer<typeof PdfTransferMetadataSchema>;

/**
 * Hosted URLs must resolve current state via a revocable access token and carry
 * neither credentials nor personal information in the URL.
 */
export const HostedUrlSchema = z.string().url().refine((raw) => {
  const parsed = new URL(raw);
  if (parsed.username !== '' || parsed.password !== '') return false;
  const forbiddenParams = ['email', 'name', 'phone', 'token_secret', 'api_key', 'password', 'secret'];
  for (const param of forbiddenParams) {
    if (parsed.searchParams.has(param)) return false;
  }
  return true;
}, 'Hosted URL must not include credentials or personal information');

export const PayerSessionResponseSchema = z.object({
  session_id: OpaqueReferenceSchema,
  customer_reference: OpaqueReferenceSchema,
  purpose: PayerSessionPurposeSchema,
  hosted_url: HostedUrlSchema,
  expires_at: IsoDateTimeSchema,
  created_at: IsoDateTimeSchema,
}).strict();
export type PayerSessionResponse = z.infer<typeof PayerSessionResponseSchema>;

export const CreatePaymentRequestRequestSchema = z.object({
  external_reference: OpaqueReferenceSchema,
  revision: RevisionSchema,
  customer_reference: OpaqueReferenceSchema,
  display_reference: z.string().min(1).max(120),
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  due_date: IsoDateSchema,
  time_zone: z.string().min(1).max(100),
  allowed_methods: z.array(PaymentMethodTypeSchema).min(1),
  collection: PaymentRequestCollectionPolicySchema,
  authorization_reference: OpaqueReferenceSchema.optional(),
  delivery: PaymentRequestDeliveryOwnersSchema,
  summary: ConsentedInvoiceSummarySchema.optional(),
  contact: ConsentedContactSchema.optional(),
  pdf_transfer: PdfTransferInputSchema.optional(),
}).strict();
export type CreatePaymentRequestRequest = z.infer<typeof CreatePaymentRequestRequestSchema>;

export const PatchPaymentRequestRequestSchema = z.object({
  display_reference: z.string().min(1).max(120).optional(),
  amount: PositiveMinorUnitAmountSchema.optional(),
  due_date: IsoDateSchema.optional(),
  time_zone: z.string().min(1).max(100).optional(),
  allowed_methods: z.array(PaymentMethodTypeSchema).min(1).optional(),
  collection: PaymentRequestCollectionPolicySchema.optional(),
  authorization_reference: OpaqueReferenceSchema.nullable().optional(),
  delivery: PaymentRequestDeliveryOwnersSchema.optional(),
  summary: ConsentedInvoiceSummarySchema.nullable().optional(),
  contact: ConsentedContactSchema.nullable().optional(),
  pdf_transfer: PdfTransferInputSchema.nullable().optional(),
  reason: z.string().min(1).max(500).optional(),
}).strict();
export type PatchPaymentRequestRequest = z.infer<typeof PatchPaymentRequestRequestSchema>;

export const RenewPaymentRequestRequestSchema = z.object({
  authority_until: IsoDateTimeSchema.optional(),
  reason: z.string().min(1).max(500).optional(),
}).strict();
export type RenewPaymentRequestRequest = z.infer<typeof RenewPaymentRequestRequestSchema>;

export const WithdrawPaymentRequestRequestSchema = z.object({
  reason: z.string().min(1).max(500),
  initiator_reference: OpaqueReferenceSchema.optional(),
}).strict();
export type WithdrawPaymentRequestRequest = z.infer<typeof WithdrawPaymentRequestRequestSchema>;

export const PaymentRequestStateSchema = z.enum([
  'open',
  'collection_pending',
  'partially_paid',
  'paid',
  'withdrawn',
  'expired',
]);
export type PaymentRequestState = z.infer<typeof PaymentRequestStateSchema>;

export const DeliveryStatusStateSchema = z.enum([
  'not_sent',
  'queued',
  'sent',
  'delivered',
  'delayed',
  'bounced',
  'failed',
]);
export type DeliveryStatusState = z.infer<typeof DeliveryStatusStateSchema>;

export const PaymentRequestDeliverySummarySchema = z.object({
  original: DeliveryStatusStateSchema,
  last_send_reference: OpaqueReferenceSchema.nullable(),
  last_sent_at: IsoDateTimeSchema.nullable(),
}).strict();
export type PaymentRequestDeliverySummary = z.infer<typeof PaymentRequestDeliverySummarySchema>;

export const PaymentRequestSchema = z.object({
  request_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  customer_reference: OpaqueReferenceSchema,
  display_reference: z.string().min(1).max(120),
  revision: RevisionSchema,
  state: PaymentRequestStateSchema,
  amount: PositiveMinorUnitAmountSchema,
  amount_paid: MinorUnitAmountSchema,
  amount_remaining: MinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  due_date: IsoDateSchema,
  time_zone: z.string().min(1).max(100),
  allowed_methods: z.array(PaymentMethodTypeSchema).min(1),
  collection: PaymentRequestCollectionPolicySchema,
  authorization_reference: OpaqueReferenceSchema.nullable(),
  delivery: PaymentRequestDeliveryOwnersSchema,
  delivery_status: PaymentRequestDeliverySummarySchema,
  hosted_url: HostedUrlSchema,
  active_attempt_id: OpaqueReferenceSchema.nullable(),
  summary: ConsentedInvoiceSummarySchema.nullable().optional(),
  contact: ConsentedContactSchema.nullable().optional(),
  pdf_transfer: PdfTransferMetadataSchema.nullable().optional(),
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
  withdrawn_at: IsoDateTimeSchema.nullable(),
}).strict();
export type PaymentRequest = z.infer<typeof PaymentRequestSchema>;

// ── Deliveries ───────────────────────────────────────────────────────────────

export const CreateDeliveryRequestSchema = z.object({
  send_reference: OpaqueReferenceSchema,
  communication_type: CommunicationTypeSchema,
  owner: z.enum(['psa', 'algapay']),
  recipient_email: z.string().email().optional(),
  locale: z.string().min(2).max(32).optional(),
  occurred_at: IsoDateTimeSchema.optional(),
  note: z.string().min(1).max(500).optional(),
  status: z.enum(['queued', 'sent', 'delivered', 'delayed', 'bounced', 'failed']).optional(),
  bounce_reason: z.string().min(1).max(500).nullable().optional(),
  delay_reason: z.string().min(1).max(500).nullable().optional(),
}).strict();
export type CreateDeliveryRequest = z.infer<typeof CreateDeliveryRequestSchema>;

export const UpdateDeliveryStatusRequestSchema = z.object({
  status: z.enum(['sent', 'delivered', 'delayed', 'bounced', 'failed']),
  occurred_at: IsoDateTimeSchema.optional(),
  bounce_reason: z.string().min(1).max(500).nullable().optional(),
  delay_reason: z.string().min(1).max(500).nullable().optional(),
}).strict();
export type UpdateDeliveryStatusRequest = z.infer<typeof UpdateDeliveryStatusRequestSchema>;

export const DeliveryRecordSchema = z.object({
  delivery_id: OpaqueReferenceSchema,
  send_reference: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  revision: RevisionSchema,
  communication_type: CommunicationTypeSchema,
  owner: z.enum(['psa', 'algapay']),
  status: z.enum(['queued', 'sent', 'delivered', 'delayed', 'bounced', 'failed']),
  occurred_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
  bounce_reason: z.string().min(1).nullable(),
  delay_reason: z.string().min(1).nullable(),
}).strict();
export type DeliveryRecord = z.infer<typeof DeliveryRecordSchema>;

// ── Confirmations ────────────────────────────────────────────────────────────

export const ConfirmationDecisionSchema = z.enum(['approve', 'defer']);
export type ConfirmationDecision = z.infer<typeof ConfirmationDecisionSchema>;

export const CreateConfirmationRequestSchema = z.object({
  attempt_id: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  revision: RevisionSchema,
  decision: ConfirmationDecisionSchema,
  reason: z.string().min(1).max(500).optional(),
}).strict();
export type CreateConfirmationRequest = z.infer<typeof CreateConfirmationRequestSchema>;

export const ConfirmationResponseSchema = z.object({
  confirmation_id: OpaqueReferenceSchema,
  attempt_id: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  revision: RevisionSchema,
  decision: ConfirmationDecisionSchema,
  reason: z.string().min(1).max(500).nullable(),
  status: z.enum(['accepted', 'deferred']),
  decided_at: IsoDateTimeSchema,
}).strict();
export type ConfirmationResponse = z.infer<typeof ConfirmationResponseSchema>;

// ── Payments, Payouts, Refunds ───────────────────────────────────────────────

export const PaymentStatusSchema = z.enum([
  'processing',
  'succeeded',
  'failed',
  'returned',
  'disputed',
  'refunded',
  'partially_refunded',
]);
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>;

export const PaymentSchema = z.object({
  payment_id: OpaqueReferenceSchema,
  transaction_id: OpaqueReferenceSchema,
  allocation_id: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  customer_reference: OpaqueReferenceSchema,
  revision: RevisionSchema,
  status: PaymentStatusSchema,
  method: PaymentMethodTypeSchema,
  amount: PositiveMinorUnitAmountSchema,
  fee_amount: MinorUnitAmountSchema,
  net_amount: z.number().int(),
  currency: CurrencyCodeSchema,
  attempt_id: OpaqueReferenceSchema.nullable(),
  original_transaction_id: OpaqueReferenceSchema.nullable(),
  failure_code: z.string().min(1).nullable(),
  failure_message: z.string().min(1).nullable(),
  return_code: z.string().min(1).nullable(),
  return_reason: z.string().min(1).nullable(),
  created_at: IsoDateTimeSchema,
  settled_at: IsoDateTimeSchema.nullable(),
  updated_at: IsoDateTimeSchema,
}).strict();
export type Payment = z.infer<typeof PaymentSchema>;

export const ListPaymentsResponseSchema = z.object({
  data: z.array(PaymentSchema),
  next_page_token: z.string().min(1).nullable(),
  has_more: z.boolean(),
}).strict();
export type ListPaymentsResponse = z.infer<typeof ListPaymentsResponseSchema>;

export const PayoutStatusSchema = z.enum(['pending', 'in_transit', 'paid', 'failed', 'canceled']);
export type PayoutStatus = z.infer<typeof PayoutStatusSchema>;

export const PayoutSchema = z.object({
  payout_id: OpaqueReferenceSchema,
  status: PayoutStatusSchema,
  currency: CurrencyCodeSchema,
  gross_amount: MinorUnitAmountSchema,
  fee_amount: MinorUnitAmountSchema,
  net_amount: z.number().int(),
  payment_ids: z.array(OpaqueReferenceSchema),
  transaction_ids: z.array(OpaqueReferenceSchema),
  arrival_date: IsoDateSchema,
  created_at: IsoDateTimeSchema,
  paid_at: IsoDateTimeSchema.nullable(),
}).strict();
export type Payout = z.infer<typeof PayoutSchema>;

export const ListPayoutsResponseSchema = z.object({
  data: z.array(PayoutSchema),
  next_page_token: z.string().min(1).nullable(),
  has_more: z.boolean(),
}).strict();
export type ListPayoutsResponse = z.infer<typeof ListPayoutsResponseSchema>;

export const CreateRefundRequestSchema = z.object({
  payment_id: OpaqueReferenceSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  reason: z.string().min(1).max(500),
  initiator_reference: OpaqueReferenceSchema.optional(),
}).strict();
export type CreateRefundRequest = z.infer<typeof CreateRefundRequestSchema>;

export const RefundStatusSchema = z.enum(['pending', 'succeeded', 'failed']);
export type RefundStatus = z.infer<typeof RefundStatusSchema>;

export const RefundSchema = z.object({
  refund_id: OpaqueReferenceSchema,
  transaction_id: OpaqueReferenceSchema,
  allocation_id: OpaqueReferenceSchema,
  payment_id: OpaqueReferenceSchema,
  original_transaction_id: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  reason: z.string().min(1).max(500),
  status: RefundStatusSchema,
  created_at: IsoDateTimeSchema,
  settled_at: IsoDateTimeSchema.nullable(),
}).strict();
export type Refund = z.infer<typeof RefundSchema>;

// ── Events ───────────────────────────────────────────────────────────────────

const BaseEventEnvelopeFields = {
  event_id: OpaqueReferenceSchema,
  sequence: z.number().int().positive(),
  schema_version: z.string().min(1),
  occurred_at: IsoDateTimeSchema,
  external_reference: OpaqueReferenceSchema.nullable(),
  request_id: OpaqueReferenceSchema.nullable(),
  revision: RevisionSchema.nullable(),
};

// 1. Connection & capability events
export const ConnectionUpdatedPayloadSchema = z.object({
  connection_id: OpaqueReferenceSchema,
  status: z.enum(['active', 'pending_verification', 'restricted', 'revoked']),
  verification_state: z.enum(['unverified', 'pending', 'verified', 'restricted', 'rejected']),
  pending_requirements: z.array(z.string().min(1)),
  writer_generation: WriterGenerationSchema,
}).strict();

export const ConnectionCapabilityChangedPayloadSchema = z.object({
  connection_id: OpaqueReferenceSchema,
  enabled_capabilities: EnabledCapabilitiesSchema,
  grants: z.array(AlgaPayGrantSchema),
}).strict();

export const ConnectionRevokedPayloadSchema = z.object({
  connection_id: OpaqueReferenceSchema,
  reason: z.string().min(1),
  revoked_at: IsoDateTimeSchema,
}).strict();

export const ConnectionWriterRotatedPayloadSchema = z.object({
  connection_id: OpaqueReferenceSchema,
  previous_writer_generation: WriterGenerationSchema,
  writer_generation: WriterGenerationSchema,
  installation_reference: OpaqueReferenceSchema,
}).strict();

// 2. Payment request & authority events
export const PaymentRequestLifecyclePayloadSchema = z.object({
  request_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  revision: RevisionSchema,
  state: PaymentRequestStateSchema,
  amount: PositiveMinorUnitAmountSchema,
  amount_remaining: MinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  authority_until: IsoDateTimeSchema,
  reason: z.string().min(1).nullable().optional(),
}).strict();

// 3. Confirmation events
export const CollectionConfirmationRequestedPayloadSchema = z.object({
  attempt_id: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  revision: RevisionSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  deadline: IsoDateTimeSchema,
  authorization_reference: OpaqueReferenceSchema,
}).strict();
export type CollectionConfirmationRequestedPayload = z.infer<
  typeof CollectionConfirmationRequestedPayloadSchema
>;

export const CollectionConfirmationResolvedPayloadSchema = z.object({
  confirmation_id: OpaqueReferenceSchema,
  attempt_id: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  revision: RevisionSchema,
  decision: ConfirmationDecisionSchema,
  reason: z.string().min(1).nullable(),
  resolved_at: IsoDateTimeSchema,
}).strict();

// 4. Delivery events
export const DeliveryEventPayloadSchema = z.object({
  delivery_id: OpaqueReferenceSchema,
  send_reference: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  communication_type: CommunicationTypeSchema,
  owner: z.enum(['psa', 'algapay']),
  status: z.enum(['sent', 'delivered', 'delayed', 'bounced', 'failed']),
  bounce_reason: z.string().min(1).nullable().optional(),
  delay_reason: z.string().min(1).nullable().optional(),
}).strict();

// 5. Authorization events
export const AuthorizationEventPayloadSchema = z.object({
  authorization_reference: OpaqueReferenceSchema,
  customer_reference: OpaqueReferenceSchema,
  method: PaymentMethodTypeSchema,
  masked_label: z.string().min(1).max(120),
  max_amount: PositiveMinorUnitAmountSchema.nullable().optional(),
  currency: CurrencyCodeSchema,
  status: z.enum(['active', 'revoked']),
  revoked_reason: z.string().min(1).nullable().optional(),
}).strict();

// 6. Payment events
export const PaymentMoneyEventPayloadSchema = z.object({
  payment_id: OpaqueReferenceSchema,
  transaction_id: OpaqueReferenceSchema,
  allocation_id: OpaqueReferenceSchema,
  attempt_id: OpaqueReferenceSchema.nullable(),
  method: PaymentMethodTypeSchema,
  amount: PositiveMinorUnitAmountSchema,
  fee_amount: MinorUnitAmountSchema,
  net_amount: z.number().int(),
  currency: CurrencyCodeSchema,
  original_transaction_id: OpaqueReferenceSchema.nullable(),
  failure_code: z.string().min(1).nullable().optional(),
  failure_message: z.string().min(1).nullable().optional(),
  return_code: z.string().min(1).nullable().optional(),
  return_reason: z.string().min(1).nullable().optional(),
}).strict();

export const PaymentReturnedEventPayloadSchema = PaymentMoneyEventPayloadSchema.extend({
  original_transaction_id: OpaqueReferenceSchema,
  return_code: z.string().min(1),
  return_reason: z.string().min(1),
}).strict();

// 7. Refund events
export const RefundEventPayloadSchema = z.object({
  refund_id: OpaqueReferenceSchema,
  payment_id: OpaqueReferenceSchema,
  transaction_id: OpaqueReferenceSchema,
  allocation_id: OpaqueReferenceSchema,
  original_transaction_id: OpaqueReferenceSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  reason: z.string().min(1),
  status: RefundStatusSchema,
  failure_reason: z.string().min(1).nullable().optional(),
}).strict();

// 8. Dispute events
export const DisputeEventPayloadSchema = z.object({
  dispute_id: OpaqueReferenceSchema,
  payment_id: OpaqueReferenceSchema,
  transaction_id: OpaqueReferenceSchema,
  allocation_id: OpaqueReferenceSchema,
  original_transaction_id: OpaqueReferenceSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  reason: z.string().min(1),
  status: z.enum(['opened', 'won', 'lost']),
  evidence_due_by: IsoDateTimeSchema.nullable().optional(),
}).strict();

// 9. Payout events
export const PayoutEventPayloadSchema = z.object({
  payout_id: OpaqueReferenceSchema,
  status: PayoutStatusSchema,
  currency: CurrencyCodeSchema,
  gross_amount: MinorUnitAmountSchema,
  fee_amount: MinorUnitAmountSchema,
  net_amount: z.number().int(),
  payment_ids: z.array(OpaqueReferenceSchema),
  transaction_ids: z.array(OpaqueReferenceSchema),
  arrival_date: IsoDateSchema,
  failure_reason: z.string().min(1).nullable().optional(),
}).strict();

export const AlgaPayKnownEventEnvelopeSchema = z.discriminatedUnion('type', [
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('connection.updated'),
    payload: ConnectionUpdatedPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('connection.capability_changed'),
    payload: ConnectionCapabilityChangedPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('connection.revoked'),
    payload: ConnectionRevokedPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('connection.writer_rotated'),
    payload: ConnectionWriterRotatedPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment_request.created'),
    payload: PaymentRequestLifecyclePayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment_request.amended'),
    payload: PaymentRequestLifecyclePayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment_request.authority_renewed'),
    payload: PaymentRequestLifecyclePayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment_request.authority_expired'),
    payload: PaymentRequestLifecyclePayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment_request.withdrawn'),
    payload: PaymentRequestLifecyclePayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('collection.confirmation_requested'),
    payload: CollectionConfirmationRequestedPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('collection.confirmation_resolved'),
    payload: CollectionConfirmationResolvedPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('delivery.sent'),
    payload: DeliveryEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('delivery.delivered'),
    payload: DeliveryEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('delivery.bounced'),
    payload: DeliveryEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('delivery.delayed'),
    payload: DeliveryEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('authorization.created'),
    payload: AuthorizationEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('authorization.revoked'),
    payload: AuthorizationEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment.processing'),
    payload: PaymentMoneyEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment.succeeded'),
    payload: PaymentMoneyEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment.failed'),
    payload: PaymentMoneyEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payment.returned'),
    payload: PaymentReturnedEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('refund.succeeded'),
    payload: RefundEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('refund.failed'),
    payload: RefundEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('dispute.opened'),
    payload: DisputeEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('dispute.resolved'),
    payload: DisputeEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payout.paid'),
    payload: PayoutEventPayloadSchema,
  }).strict(),
  z.object({
    ...BaseEventEnvelopeFields,
    schema_version: z.literal(ALGAPAY_SCHEMA_VERSION),
    type: z.literal('payout.failed'),
    payload: PayoutEventPayloadSchema,
  }).strict(),
]);
export type AlgaPayKnownEventEnvelope = z.infer<typeof AlgaPayKnownEventEnvelopeSchema>;

/**
 * Wire-level event envelope. For schema_version === "1.0" with a known type,
 * validates the full typed payload; for future/unknown schema versions, still
 * validates envelope invariants so the consumer's stream evaluator can detect
 * unknown financial schema_versions and stop for snapshot repair.
 */
export const AlgaPayUnknownVersionEventEnvelopeSchema = z.object({
  ...BaseEventEnvelopeFields,
  schema_version: z.string().min(1).refine((v) => v !== ALGAPAY_SCHEMA_VERSION, {
    message: 'Use AlgaPayKnownEventEnvelopeSchema for schema_version 1.0 events',
  }),
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
}).strict();
export type AlgaPayUnknownVersionEventEnvelope = z.infer<
  typeof AlgaPayUnknownVersionEventEnvelopeSchema
>;

export const AlgaPayEventEnvelopeSchema = z.union([
  AlgaPayKnownEventEnvelopeSchema,
  AlgaPayUnknownVersionEventEnvelopeSchema,
]);
export type AlgaPayEventEnvelope = z.infer<typeof AlgaPayEventEnvelopeSchema>;

export const ListEventsResponseSchema = z.object({
  data: z.array(AlgaPayEventEnvelopeSchema),
  next_cursor: z.string().min(1),
  has_more: z.boolean(),
}).strict();
export type ListEventsResponse = z.infer<typeof ListEventsResponseSchema>;

// ── Snapshot ─────────────────────────────────────────────────────────────────

const SnapshotReversalFieldsSchema = z.object({
  reversal_id: OpaqueReferenceSchema,
  transaction_id: OpaqueReferenceSchema,
  allocation_id: OpaqueReferenceSchema,
  original_transaction_id: OpaqueReferenceSchema,
  payment_id: OpaqueReferenceSchema,
  request_id: OpaqueReferenceSchema,
  external_reference: OpaqueReferenceSchema,
  amount: PositiveMinorUnitAmountSchema,
  currency: CurrencyCodeSchema,
  reason: z.string().min(1),
  status: z.string().min(1),
  occurred_at: IsoDateTimeSchema,
}).strict();
// Refund snapshots may arrive before the payment request route is known.
const OptionalRefundSnapshotReferenceSchema = OpaqueReferenceSchema.nullish().transform(value => value ?? null);
export const SnapshotReversalSchema = z.discriminatedUnion('kind', [
  SnapshotReversalFieldsSchema.extend({
    kind: z.literal('refund'),
    request_id: OptionalRefundSnapshotReferenceSchema,
    external_reference: OptionalRefundSnapshotReferenceSchema,
  }),
  SnapshotReversalFieldsSchema.extend({ kind: z.enum(['return', 'dispute']) }),
]);
export type SnapshotReversal = z.infer<typeof SnapshotReversalSchema>;

export const SnapshotPageResponseSchema = z.object({
  snapshot_id: OpaqueReferenceSchema,
  generated_at: IsoDateTimeSchema,
  high_water_cursor: z.string().min(1),
  high_water_sequence: z.number().int().nonnegative(),
  open_payment_requests: z.array(PaymentRequestSchema),
  transactions: z.array(PaymentSchema),
  reversals: z.array(SnapshotReversalSchema),
  next_page_token: z.string().min(1).nullable(),
  has_more: z.boolean(),
}).strict();
export type SnapshotPageResponse = z.infer<typeof SnapshotPageResponseSchema>;

// ── Error Envelope ───────────────────────────────────────────────────────────

export const AlgaPayErrorCodeSchema = z.enum([
  'validation_error',
  'invalid_credentials',
  'token_expired',
  'missing_grant',
  'capability_disabled',
  'connection_revoked',
  'stale_writer_generation',
  'not_found',
  'revision_conflict',
  'idempotency_conflict',
  'active_collection_attempt',
  'authority_expired',
  'confirmation_conflict',
  'onboarding_abandoned',
  'approval_already_exchanged',
  'conflict',
  'cursor_expired',
  'onboarding_expired',
  'rate_limited',
  'internal_error',
  'bad_gateway',
  'service_unavailable',
  'gateway_timeout',
]);
export type AlgaPayErrorCode = z.infer<typeof AlgaPayErrorCodeSchema>;

export const AlgaPayErrorDetailSchema = z.object({
  field: z.string().min(1).optional(),
  issue: z.string().min(1),
  code: z.string().min(1).optional(),
}).strict();
export type AlgaPayErrorDetail = z.infer<typeof AlgaPayErrorDetailSchema>;

export const AlgaPayErrorEnvelopeSchema = z.object({
  error: z.object({
    code: AlgaPayErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
    request_id: OpaqueReferenceSchema.optional(),
    details: z.array(AlgaPayErrorDetailSchema).optional(),
    current_state: z.record(z.string(), z.unknown()).optional(),
    retry_after_seconds: z.number().int().nonnegative().optional(),
  }).strict(),
}).strict();
export type AlgaPayErrorEnvelope = z.infer<typeof AlgaPayErrorEnvelopeSchema>;
