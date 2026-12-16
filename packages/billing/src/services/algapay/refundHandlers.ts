import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AlgaPayValidationError,
  CreateRefundRequestSchema,
  CurrencyCodeSchema,
  OpaqueReferenceSchema,
  PositiveMinorUnitAmountSchema,
  type CreateRefundRequest,
} from '@alga-psa/shared/lib/algapay';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from './syncPolicy';
import type {
  AlgaPayCommandHandler,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistryCore';

/**
 * Outbox command handler for Slice S14 permissioned staff refunds
 * (plan pl-9b55ce36, feature F013):
 *  - `refund.create` -> `POST /v1/refunds` (`Idempotency-Key`, `X-Writer-Generation`)
 *
 * Financial AR posting remains driven by S11 `refund.succeeded` / `refund.failed` events;
 * this handler never mutates original payment rows or AR balances directly.
 *
 * Shared CE + EE code with zero `ee/` imports.
 */

export const ALGAPAY_OPERATION_REFUND_CREATE = 'refund.create';

export const RefundCreateCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    payment_id: OpaqueReferenceSchema,
    original_transaction_id: OpaqueReferenceSchema,
    amount: PositiveMinorUnitAmountSchema,
    currency: CurrencyCodeSchema,
    reason: z.string().trim().min(1).max(500),
    initiator_reference: OpaqueReferenceSchema.optional(),
  })
  .strict();

export type RefundCreateCommandPayload = z.infer<typeof RefundCreateCommandPayloadSchema>;

/**
 * Builds a bounded opaque `Idempotency-Key` for a staff-initiated refund request.
 */
export function buildAlgaPayRefundIdempotencyKey(
  delegationId: string,
  paymentId: string,
  nonce: string,
): string {
  const digest = createHash('sha256')
    .update(`${delegationId}:${paymentId}:${nonce}`)
    .digest('hex')
    .slice(0, 32);
  return `ap_refund_${digest}`;
}

/**
 * `refund.create` — executes `POST /v1/refunds` with `Idempotency-Key` and `X-Writer-Generation`.
 * Does NOT require active collection authority (`requiresUsableAuthority: false`) because refunds
 * target already-settled payments whose delegation may be in terminal `paid` or expired state.
 */
export function createAlgaPayRefundCreateHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_REFUND_CREATE,
    category: 'mutation',
    requiredGrant: 'refunds:write',
    requiredCapability: 'refunds',
    requiresUsableAuthority: false,
    getRemoteRequestId: (_cmd, route) => route.delegation?.remote_request_id ?? null,
    execute: async (ctx) => {
      const parsed = RefundCreateCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'AlgaPay refund outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      const requestBody: CreateRefundRequest = CreateRefundRequestSchema.parse({
        payment_id: payload.payment_id,
        amount: payload.amount,
        currency: payload.currency.toUpperCase(),
        reason: sanitizeSyncDetail(payload.reason, 500),
        ...(payload.initiator_reference ? { initiator_reference: payload.initiator_reference } : {}),
      });

      await ctx.client.createRefund(requestBody, {
        idempotencyKey: ctx.command.idempotency_key,
        writerGeneration: ctx.route.writerGeneration,
      });

      return { outcome: 'succeeded' };
    },
    onConflict: async (_ctx, error) => {
      const code = sanitizeSyncErrorCode(error.code || 'refund_conflict');
      return {
        outcome: 'park',
        errorCode: code,
        detail: sanitizeSyncDetail(
          error.message || `Refund request rejected by AlgaPay (${code}).`,
          500,
        ),
      };
    },
  };
}

export function registerAlgaPayRefundHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  options?: RegisterHandlerOptions,
): AlgaPaySyncHandlerRegistry {
  registry.registerCommandHandler(createAlgaPayRefundCreateHandler(), options);
  return registry;
}
