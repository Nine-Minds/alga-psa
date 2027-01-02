import { z } from 'zod';
import {
  AlgaPayValidationError,
  CollectionModeSchema,
  ConsentedContactSchema,
  ConsentedInvoiceSummarySchema,
  CreatePaymentRequestRequestSchema,
  CurrencyCodeSchema,
  IsoDateSchema,
  IsoDateTimeSchema,
  OpaqueReferenceSchema,
  PaymentMethodTypeSchema,
  PaymentRequestDeliveryOwnersSchema,
  PaymentRequestSchema,
  PdfTransferInputSchema,
  PositiveMinorUnitAmountSchema,
  RevisionSchema,
  UpsertCustomerRequestSchema,
  type ConsentedContact,
  type CreatePaymentRequestRequest,
  type PdfTransferInput,
  type UpsertCustomerRequest,
} from '@alga-psa/shared/lib/algapay';
import {
  ALGAPAY_PUBLISH_REQUIRED_GRANTS,
  buildAlgaPayCustomerIdempotencyKey,
  isValidAlgaPayHostedUrl,
} from './publishPolicy';
import { buildDelegationPatchFromRemoteRequest } from './delegationMutationGuard';
import { sanitizeSyncErrorCode } from './syncPolicy';
import { deferWhileExternalRefundHeld } from './externalRefundDeferral';
import type {
  AlgaPayCommandHandler,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistryCore';

/**
 * S5 outbound sync command handlers for Slice S7 invoice publication
 * (plan pl-9b55ce36, feature F006):
 *  - `customer.upsert` -> `POST /v1/customers`
 *  - `payment_request.publish` -> `POST /v1/customers` + `POST /v1/payment-requests`
 *
 * Shared CE + EE code with zero `ee/` imports.
 */

export const ALGAPAY_OPERATION_CUSTOMER_UPSERT = 'customer.upsert';
export const ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH = 'payment_request.publish';

export const CustomerUpsertCommandPayloadSchema = z
  .object({
    external_reference: OpaqueReferenceSchema,
    share_contact: z.boolean().default(false),
    display_name: z.string().min(1).max(200).optional(),
    contact: ConsentedContactSchema.optional(),
  })
  .strict();

export type CustomerUpsertCommandPayload = z.infer<typeof CustomerUpsertCommandPayloadSchema>;

export const PaymentRequestPublishCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    client_id: z.string().min(1),
    billing_profile_id: z.string().min(1).nullable().optional(),
    external_reference: OpaqueReferenceSchema,
    customer_reference: OpaqueReferenceSchema,
    display_reference: z.string().min(1).max(120),
    revision: RevisionSchema,
    amount: PositiveMinorUnitAmountSchema,
    currency: CurrencyCodeSchema,
    due_date: IsoDateSchema,
    time_zone: z.string().min(1).max(100),
    allowed_methods: z.array(PaymentMethodTypeSchema).min(1),
    authority_until: IsoDateTimeSchema,
    collection_mode: CollectionModeSchema.optional(),
    authorization_reference: OpaqueReferenceSchema.optional(),
    scheduled_for: IsoDateTimeSchema.optional(),
    delivery: PaymentRequestDeliveryOwnersSchema,
    consent: z
      .object({
        share_contact: z.boolean(),
        share_description: z.boolean(),
        share_pdf: z.boolean(),
      })
      .strict(),
    customer_display_name: z.string().min(1).max(200).optional(),
    summary: ConsentedInvoiceSummarySchema.optional(),
    contact: ConsentedContactSchema.optional(),
    pdf_transfer: PdfTransferInputSchema.optional(),
  })
  .strict();

export type PaymentRequestPublishCommandPayload = z.infer<
  typeof PaymentRequestPublishCommandPayloadSchema
>;

export interface AlgaPayPublishHandlersDeps {
  /**
   * Optional resolver invoked ONLY when `consent.share_pdf === true` AND
   * `connection.capabilities.enabled.pdf_transfer === true` AND the outbox payload does not
   * already carry `pdf_transfer`.
   */
  resolvePdfTransfer?: (input: {
    tenant: string;
    invoiceId: string;
    displayReference: string;
  }) => Promise<PdfTransferInput | null>;
}

function sanitizeContact(contact: ConsentedContact | undefined): ConsentedContact | undefined {
  if (!contact) return undefined;
  const cleaned: ConsentedContact = {};
  if (contact.name?.trim()) cleaned.name = contact.name.trim().slice(0, 200);
  if (contact.email?.trim()) cleaned.email = contact.email.trim();
  if (contact.phone?.trim()) cleaned.phone = contact.phone.trim().slice(0, 64);
  if (contact.locale?.trim()) cleaned.locale = contact.locale.trim().slice(0, 32);
  if (Object.keys(cleaned).length === 0) return undefined;
  const parsed = ConsentedContactSchema.safeParse(cleaned);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Builds a contract-valid `POST /v1/customers` body.
 * `contact` (and `display_name`) are omitted unless `shareContact` is explicitly consented.
 */
export function buildUpsertCustomerRequest(input: {
  externalReference: string;
  shareContact: boolean;
  displayName?: string;
  contact?: ConsentedContact;
}): UpsertCustomerRequest {
  const body: UpsertCustomerRequest = {
    external_reference: input.externalReference,
  };
  if (input.shareContact) {
    const trimmedName = input.displayName?.trim();
    if (trimmedName) {
      body.display_name = trimmedName.slice(0, 200);
    }
    const contact = sanitizeContact(input.contact);
    if (contact) {
      body.contact = contact;
    }
  }
  return UpsertCustomerRequestSchema.parse(body);
}

/**
 * Builds a contract-valid `POST /v1/payment-requests` body from a persisted outbox payload.
 * Never emits structured line items; optional `summary`, `contact`, and `pdf_transfer` are
 * strictly gated by the resolved sharing consent (and `pdf_transfer` capability).
 */
export function buildCreatePaymentRequestBody(
  payload: PaymentRequestPublishCommandPayload,
  options: {
    pdfTransferCapabilityEnabled: boolean;
    resolvedPdfTransfer?: PdfTransferInput | null;
  },
): CreatePaymentRequestRequest {
  const useAutomatic =
    payload.collection_mode === 'automatic' && Boolean(payload.authorization_reference);

  const body: CreatePaymentRequestRequest = {
    external_reference: payload.external_reference,
    revision: payload.revision,
    customer_reference: payload.customer_reference,
    display_reference: payload.display_reference,
    amount: payload.amount,
    currency: payload.currency,
    due_date: payload.due_date,
    time_zone: payload.time_zone,
    allowed_methods: [...payload.allowed_methods],
    collection: {
      mode: useAutomatic ? 'automatic' : 'manual',
      authority_until: payload.authority_until,
      ...(useAutomatic && payload.scheduled_for ? { scheduled_for: payload.scheduled_for } : {}),
    },
    ...(useAutomatic && payload.authorization_reference
      ? { authorization_reference: payload.authorization_reference }
      : {}),
    delivery: { ...payload.delivery },
  };

  if (payload.consent.share_description && payload.summary) {
    body.summary = payload.summary;
  }

  if (payload.consent.share_contact) {
    const contact = sanitizeContact(payload.contact);
    if (contact) {
      body.contact = contact;
    }
  }

  if (payload.consent.share_pdf && options.pdfTransferCapabilityEnabled) {
    const pdf = payload.pdf_transfer ?? options.resolvedPdfTransfer ?? null;
    if (pdf) {
      body.pdf_transfer = PdfTransferInputSchema.parse(pdf);
    }
  }

  return CreatePaymentRequestRequestSchema.parse(body);
}

export function createAlgaPayCustomerUpsertHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_CUSTOMER_UPSERT,
    category: 'mutation',
    requiredGrant: 'customers:write',
    execute: async (ctx) => {
      const parsed = CustomerUpsertCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Customer upsert outbox payload failed schema validation.',
        });
      }
      const data = parsed.data;
      const body = buildUpsertCustomerRequest({
        externalReference: data.external_reference,
        shareContact: data.share_contact,
        displayName: data.display_name,
        contact: data.contact,
      });
      await ctx.client.upsertCustomer(body, {
        idempotencyKey: ctx.command.idempotency_key,
      });
    },
  };
}

export function createAlgaPayPaymentRequestPublishHandler(
  deps: AlgaPayPublishHandlersDeps = {},
): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
    category: 'mutation',
    requiredGrant: ALGAPAY_PUBLISH_REQUIRED_GRANTS,
    execute: async (ctx) => {
      const parsed = PaymentRequestPublishCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Payment request publish outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      const isHeld = async () => {
        const delegation = ctx.command.delegation_id && typeof ctx.store?.findDelegationById === 'function'
          ? await ctx.store.findDelegationById(ctx.tenant, ctx.command.delegation_id)
          : ctx.route.delegation;
        return Boolean(delegation?.coordination_state?.repayment_hold_adjustment_id ||
          delegation?.coordination_state?.repayment_manual_request_revision);
      };
      if (await isHeld()) return { outcome: 'cancelled', errorCode: 'repayment_collection_held' };

      const held = await deferWhileExternalRefundHeld(ctx, payload.invoice_id);
      if (held) return held;

      // 1. Upsert the opaque billing-profile/client customer first with a deterministic
      //    child idempotency key so retries replay both calls cleanly.
      const customerBody = buildUpsertCustomerRequest({
        externalReference: payload.customer_reference,
        shareContact: payload.consent.share_contact,
        displayName: payload.customer_display_name,
        contact: payload.contact,
      });
      await ctx.client.upsertCustomer(customerBody, {
        idempotencyKey: buildAlgaPayCustomerIdempotencyKey(ctx.command.idempotency_key),
      });

      // 2. Resolve optional PDF transfer ONLY when both explicitly consented AND supported.
      const pdfTransferCapabilityEnabled =
        ctx.route.connection.capabilities?.enabled?.pdf_transfer === true;
      let resolvedPdfTransfer: PdfTransferInput | null = null;
      if (payload.consent.share_pdf && pdfTransferCapabilityEnabled && !payload.pdf_transfer) {
        if (deps.resolvePdfTransfer) {
          resolvedPdfTransfer = await deps.resolvePdfTransfer({
            tenant: ctx.tenant,
            invoiceId: payload.invoice_id,
            displayReference: payload.display_reference,
          });
        }
      }

      if (await isHeld()) return { outcome: 'cancelled', errorCode: 'repayment_collection_held' };

      // 3. Publish payment request using the command's fixed Idempotency-Key.
      const requestBody = buildCreatePaymentRequestBody(payload, {
        pdfTransferCapabilityEnabled,
        resolvedPdfTransfer,
      });
      const created = await ctx.client.createPaymentRequest(requestBody, {
        idempotencyKey: ctx.command.idempotency_key,
      });

      if (!isValidAlgaPayHostedUrl(created.hosted_url)) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'AlgaPay returned an unsafe or invalid hosted_url.',
        });
      }

      const currentDelegation =
        ctx.command.delegation_id && typeof ctx.store?.findDelegationById === 'function'
          ? await ctx.store.findDelegationById(ctx.tenant, ctx.command.delegation_id)
          : (ctx.route.delegation ?? null);

      return {
        delegationPatch: buildDelegationPatchFromRemoteRequest(
          currentDelegation,
          created,
          ctx.clock().toISOString(),
          {
            writerGeneration: ctx.route.writerGeneration,
          },
        ),
      };
    },
    onConflict: async (ctx, error, currentState) => {
      const parsedPayload = PaymentRequestPublishCommandPayloadSchema.safeParse(ctx.command.payload);
      const parsedCanonical = PaymentRequestSchema.safeParse(currentState);
      if (
        parsedPayload.success &&
        parsedCanonical.success &&
        parsedCanonical.data.external_reference === parsedPayload.data.external_reference &&
        parsedCanonical.data.revision >= parsedPayload.data.revision &&
        isValidAlgaPayHostedUrl(parsedCanonical.data.hosted_url)
      ) {
        const canonical = parsedCanonical.data;
        const currentDelegation =
          ctx.command.delegation_id && typeof ctx.store?.findDelegationById === 'function'
            ? await ctx.store.findDelegationById(ctx.tenant, ctx.command.delegation_id)
            : (ctx.route.delegation ?? null);
        return {
          outcome: 'succeeded',
          delegationPatch: buildDelegationPatchFromRemoteRequest(
            currentDelegation,
            canonical,
            ctx.clock().toISOString(),
            {
              writerGeneration: ctx.route.writerGeneration,
            },
          ),
        };
      }

      return {
        outcome: 'park',
        errorCode: sanitizeSyncErrorCode(error.code || 'payment_request_conflict'),
        detail:
          'Payment request publication conflicted with remote state and requires reconciliation.',
      };
    },
  };
}

/**
 * Registers the S7 customer-upsert and payment-request-publish command handlers on an S5
 * `AlgaPaySyncHandlerRegistry`.
 */
export function registerAlgaPayPublishHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  deps: AlgaPayPublishHandlersDeps = {},
  options: RegisterHandlerOptions = {},
): AlgaPaySyncHandlerRegistry {
  registry.registerCommandHandler(createAlgaPayCustomerUpsertHandler(), options);
  registry.registerCommandHandler(createAlgaPayPaymentRequestPublishHandler(deps), options);
  return registry;
}
