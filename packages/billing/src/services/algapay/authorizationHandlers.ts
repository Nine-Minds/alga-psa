import { z } from 'zod';
import {
  AlgaPayNotFoundError,
  AlgaPayValidationError,
  AuthorizationEventPayloadSchema,
  OpaqueReferenceSchema,
} from '@alga-psa/shared/lib/algapay';
import { sanitizeSyncDetail } from './syncPolicy';
import type {
  AlgaPayCommandHandler,
  AlgaPayEventHandler,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistry';

/**
 * S5 sync engine handlers for AlgaPay payer authorization lifecycle
 * (plan pl-9b55ce36, slice S13, feature F009):
 *  - Event `authorization.created`: projects hosted saved-method / autopay consent
 *    onto `algapay_billing_profile_authorizations` (refusing overlap with direct mandates).
 *  - Event `authorization.revoked`: marks local consent revoked and clears `next_attempt_at`.
 *  - Outbound command `authorization.revoke`: sends `POST /v1/authorizations/{ref}/revoke`
 *    with stable `Idempotency-Key`.
 *
 * Shared CE + EE code with zero `ee/` imports.
 */

export const ALGAPAY_OPERATION_AUTHORIZATION_REVOKE = 'authorization.revoke';

export const AuthorizationRevokeCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    billing_profile_id: z.string().min(1),
    authorization_reference: OpaqueReferenceSchema,
    reason: z.string().min(1).max(500),
    initiator_reference: OpaqueReferenceSchema.optional(),
  })
  .strict();
export type AuthorizationRevokeCommandPayload = z.infer<
  typeof AuthorizationRevokeCommandPayloadSchema
>;

export function buildAlgaPayAuthorizationRevokeIdempotencyKey(
  billingProfileId: string,
  authorizationReference: string,
): string {
  return `authz:revoke:${billingProfileId}:${authorizationReference}`;
}

export function createAlgaPayAuthorizationCreatedEventHandler(): AlgaPayEventHandler {
  return async (ctx) => {
    const { tenant, connectionId, event, tx } = ctx;
    const parsed = AuthorizationEventPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      return {
        status: 'quarantined',
        discrepancyCode: 'malformed_authorization_event',
        detail: 'authorization.created payload failed v1 schema validation.',
      };
    }
    const payload = parsed.data;
    if (
      !tx.findProfileAuthorizationByCustomerRef ||
      !tx.findProfileAuthorizationByReference ||
      !tx.updateProfileAuthorization
    ) {
      return { status: 'ignored' };
    }

    const existing =
      (await tx.findProfileAuthorizationByCustomerRef(
        tenant,
        connectionId,
        payload.customer_reference,
      )) ??
      (await tx.findProfileAuthorizationByReference(
        tenant,
        connectionId,
        payload.authorization_reference,
      ));

    if (!existing) {
      return {
        status: 'quarantined',
        discrepancyCode: 'unknown_authorization_customer',
        detail: 'authorization.created referenced an unknown local billing profile.',
      };
    }

    // Exclusive ownership (F012): never activate AlgaPay autopay on a profile with a direct mandate.
    if (
      tx.hasDirectAutopayMandateForProfile &&
      (await tx.hasDirectAutopayMandateForProfile(tenant, existing.billing_profile_id))
    ) {
      return {
        status: 'quarantined',
        discrepancyCode: 'direct_mandate_conflict',
        detail: 'authorization.created blocked because billing profile has an active direct autopay mandate.',
      };
    }

    // Never re-activate an authorization that was already revoked for the exact same reference,
    // even if a subsequent autopay_authorization session moved consent_status to 'pending' while
    // preserving revoked_at.
    if (
      (existing.consent_status === 'revoked' || existing.revoked_at !== null) &&
      existing.authorization_reference === payload.authorization_reference
    ) {
      return { status: 'ignored' };
    }

    // Never re-activate revoked consent unless a new autopay_authorization session has moved
    // the row back to 'pending'.
    if (existing.consent_status === 'revoked') {
      return { status: 'ignored' };
    }

    const occurredAt = new Date(event.occurred_at);
    const occurredAtMs = occurredAt.getTime();
    if (!Number.isFinite(occurredAtMs)) {
      return { status: 'ignored' };
    }

    // Reject late out-of-order authorization.created events whose occurred_at is at or before
    // the recorded revocation timestamp, even when authorization_reference differs.
    if (existing.revoked_at !== null && existing.revoked_at !== undefined) {
      const revokedAtMs =
        existing.revoked_at instanceof Date
          ? existing.revoked_at.getTime()
          : Date.parse(String(existing.revoked_at));
      if (!Number.isFinite(revokedAtMs) || occurredAtMs <= revokedAtMs) {
        return { status: 'ignored' };
      }
    }
    const nextMaxAmount =
      payload.max_amount !== undefined
        ? payload.max_amount
        : existing.max_amount_minor !== null && existing.max_amount_minor !== undefined
          ? Number(existing.max_amount_minor)
          : null;

    await tx.updateProfileAuthorization(tenant, connectionId, existing.billing_profile_id, {
      authorization_reference: payload.authorization_reference,
      method: payload.method,
      masked_label: payload.masked_label,
      consent_status: 'active',
      max_amount_minor: nextMaxAmount,
      currency_code: payload.currency.toUpperCase(),
      authorized_at: occurredAt,
      revoked_at: null,
      revoked_reason: null,
      revoked_by_user_id: null,
    });

    return { status: 'applied' };
  };
}

export function createAlgaPayAuthorizationRevokedEventHandler(): AlgaPayEventHandler {
  return async (ctx) => {
    const { tenant, connectionId, event, tx } = ctx;
    const parsed = AuthorizationEventPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      return {
        status: 'quarantined',
        discrepancyCode: 'malformed_authorization_event',
        detail: 'authorization.revoked payload failed v1 schema validation.',
      };
    }
    const payload = parsed.data;
    if (
      !tx.findProfileAuthorizationByReference ||
      !tx.findProfileAuthorizationByCustomerRef ||
      !tx.updateProfileAuthorization
    ) {
      return { status: 'ignored' };
    }

    const existing =
      (await tx.findProfileAuthorizationByReference(
        tenant,
        connectionId,
        payload.authorization_reference,
      )) ??
      (await tx.findProfileAuthorizationByCustomerRef(
        tenant,
        connectionId,
        payload.customer_reference,
      ));

    if (!existing) {
      return { status: 'ignored' };
    }

    // Ignore stale revocation events for an older superseded authorization reference.
    if (
      existing.authorization_reference &&
      existing.authorization_reference !== payload.authorization_reference
    ) {
      return { status: 'ignored' };
    }

    const occurredAt = new Date(event.occurred_at);
    await tx.updateProfileAuthorization(tenant, connectionId, existing.billing_profile_id, {
      consent_status: 'revoked',
      revoked_at: existing.revoked_at ?? occurredAt,
      revoked_reason:
        existing.revoked_reason ??
        (payload.revoked_reason ? sanitizeSyncDetail(payload.revoked_reason, 500) : 'Revoked in AlgaPay'),
      next_attempt_at: null,
    });

    return { status: 'applied' };
  };
}

export function createAlgaPayAuthorizationRevokeCommandHandler(): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_AUTHORIZATION_REVOKE,
    category: 'mutation',
    requiredGrant: 'customers:write',
    requiresUsableAuthority: false,
    requiresSyncedState: false,
    execute: async (ctx) => {
      const parsed = AuthorizationRevokeCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Authorization revoke outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;

      try {
        await ctx.client.revokeAuthorization(
          payload.authorization_reference,
          {
            reason: sanitizeSyncDetail(payload.reason, 500),
            ...(payload.initiator_reference
              ? { initiator_reference: payload.initiator_reference }
              : {}),
          },
          {
            idempotencyKey: ctx.command.idempotency_key,
          },
        );
      } catch (error) {
        // If remote already does not hold this authorization, local revocation stands.
        if (!(error instanceof AlgaPayNotFoundError)) {
          throw error;
        }
      }

      await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
        if (!tx.updateProfileAuthorization) return;
        const current = tx.findProfileAuthorizationByProfileId
          ? await tx.findProfileAuthorizationByProfileId(
              ctx.tenant,
              ctx.connectionId,
              payload.billing_profile_id,
            )
          : null;
        if (
          current &&
          (!current.authorization_reference ||
            current.authorization_reference === payload.authorization_reference)
        ) {
          await tx.updateProfileAuthorization(
            ctx.tenant,
            ctx.connectionId,
            payload.billing_profile_id,
            {
              consent_status: 'revoked',
              revoked_at: current.revoked_at ?? ctx.clock(),
              revoked_reason: current.revoked_reason ?? sanitizeSyncDetail(payload.reason, 500),
              next_attempt_at: null,
            },
          );
        }
      });

      return { outcome: 'succeeded' };
    },
  };
}

export function registerAlgaPayAuthorizationHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  options: RegisterHandlerOptions = {},
): AlgaPaySyncHandlerRegistry {
  registry.registerEventHandler(
    'authorization.created',
    createAlgaPayAuthorizationCreatedEventHandler(),
    options,
  );
  registry.registerEventHandler(
    'authorization.revoked',
    createAlgaPayAuthorizationRevokedEventHandler(),
    options,
  );
  registry.registerCommandHandler(createAlgaPayAuthorizationRevokeCommandHandler(), options);
  return registry;
}
