import { z } from 'zod';
import {
  AlgaPayConflictError,
  AlgaPayNotFoundError,
  AlgaPayServerError,
  AlgaPayTransportError,
  AlgaPayValidationError,
  CommunicationTypeSchema,
  DeliveryEventPayloadSchema,
  DeliveryRecordSchema,
  IsoDateTimeSchema,
  OpaqueReferenceSchema,
  type AlgaPayClient,
  type CreateDeliveryRequest,
  type DeliveryRecord,
} from '@alga-psa/shared/lib/algapay';
import type { AlgapayDeliveryRecordRow, AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import {
  ALGAPAY_DELIVERY_REQUIRED_GRANTS,
  buildAlgaPayCommunicationKey,
  buildAlgaPayDeliveryIdempotencyKey,
  parseAlgaPayCommunicationKind,
} from './deliveryPolicy';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from './syncPolicy';
import type {
  AlgaPayCommandHandler,
  AlgaPayEventHandler,
  AlgaPaySnapshotReconciler,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistry';
import type { AlgaPaySyncTx } from './syncStore';
import { AlgaPayPublishGateError } from './types';

/**
 * Outbound command handlers, ambiguous-timeout recovery, inbound delivery event
 * handlers, and snapshot reconciler for Slice S8 (plan pl-9b55ce36, feature F008).
 *
 * Shared CE + EE code with zero `ee/` imports.
 */

export const ALGAPAY_OPERATION_DELIVERY_CREATE = 'delivery.create';
export const ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE = 'delivery.status_update';

export const ALGAPAY_DELIVERY_EVENT_TYPES = [
  'delivery.sent',
  'delivery.delivered',
  'delivery.bounced',
  'delivery.delayed',
] as const;

export const DeliveryCreateCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    delivery_id: z.string().min(1),
    delegation_id: z.string().min(1),
    communication_key: z.string().min(1).max(128),
    communication_type: CommunicationTypeSchema,
    owner: z.enum(['psa', 'algapay']),
    send_reference: OpaqueReferenceSchema,
    remote_request_id: OpaqueReferenceSchema.nullable().optional(),
    recipient_email: z.string().email().optional(),
    locale: z.string().min(2).max(32).optional(),
    occurred_at: IsoDateTimeSchema.optional(),
    note: z.string().min(1).max(500).optional(),
    initial_status: z.enum(['queued', 'sent', 'delivered', 'delayed', 'bounced', 'failed']).optional(),
    bounce_reason: z.string().min(1).max(500).nullable().optional(),
    delay_reason: z.string().min(1).max(500).nullable().optional(),
  })
  .strict();

export type DeliveryCreateCommandPayload = z.infer<typeof DeliveryCreateCommandPayloadSchema>;

export const DeliveryStatusUpdateCommandPayloadSchema = z
  .object({
    version: z.literal(1),
    invoice_id: z.string().min(1),
    delivery_id: z.string().min(1),
    delegation_id: z.string().min(1),
    send_reference: OpaqueReferenceSchema,
    status: z.enum(['sent', 'delivered', 'delayed', 'bounced', 'failed']),
    occurred_at: IsoDateTimeSchema.optional(),
    bounce_reason: z.string().min(1).max(500).nullable().optional(),
    delay_reason: z.string().min(1).max(500).nullable().optional(),
  })
  .strict();

export type DeliveryStatusUpdateCommandPayload = z.infer<
  typeof DeliveryStatusUpdateCommandPayloadSchema
>;

export interface AlgaPayDeliveryHandlersDeps {
  /**
   * Optional callback invoked when a delivery transitions to `sent` or `delivered`
   * to publish generated invoice documents to the client portal. Defaults to
   * `tx.publishInvoiceDocuments` when running inside a Knex sync transaction.
   */
  publishInvoiceDocuments?: (tenant: string, invoiceId: string) => Promise<number | void>;
  /**
   * Optional resolver mapping a local delegation row to its remote `external_reference`
   * (used during snapshot/event reconciliation when `remote_request_id` is not yet set).
   */
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
}

export interface DispatchOrRecoverDeliveryInput {
  client: Pick<AlgaPayClient, 'createDelivery' | 'getDelivery'>;
  requestId: string;
  request: CreateDeliveryRequest;
  idempotencyKey: string;
  /**
   * When true (e.g., on a retry attempt), probe `GET /v1/deliveries/{send_reference}`
   * before issuing `POST /v1/payment-requests/{id}/deliveries`.
   */
  checkRemoteFirst?: boolean;
  /**
   * When true (default), if `POST` fails with an ambiguous transport/502/503/504 error
   * and `GET /v1/deliveries/{send_reference}` confirms `404 not_found`, perform one
   * replay of `POST` with the exact same `send_reference` and `Idempotency-Key`.
   */
  retryOnConfirmedNotFound?: boolean;
  /** Called immediately before each customer-facing POST, including retries. */
  verifyCollection?: () => Promise<unknown>;
}

export interface DispatchOrRecoverDeliveryResult {
  record: DeliveryRecord;
  /** True when the remote delivery was adopted from `GET /v1/deliveries/{send_reference}` or 409 current_state. */
  recovered: boolean;
  /** Number of `POST /deliveries` attempts made in this call. */
  postAttempts: number;
  /** Number of `GET /deliveries/{send_reference}` probes made in this call. */
  getProbes: number;
}

function isAmbiguousDeliveryFailure(error: unknown): boolean {
  if (error instanceof AlgaPayTransportError) return true;
  if (error instanceof AlgaPayServerError) {
    return error.status === 502 || error.status === 503 || error.status === 504;
  }
  return false;
}

function extractMatchingConflictDelivery(
  error: unknown,
  sendReference: string,
  owner: 'psa' | 'algapay',
): DeliveryRecord | null {
  if (!(error instanceof AlgaPayConflictError) || !error.currentState) return null;
  const parsed = DeliveryRecordSchema.safeParse(error.currentState);
  if (!parsed.success) return null;
  if (parsed.data.send_reference !== sendReference || parsed.data.owner !== owner) {
    return null;
  }
  return parsed.data;
}

/**
 * Dispatches `POST /v1/payment-requests/{id}/deliveries` with strict ambiguous-timeout
 * recovery (CONTRACT.md, Slice S8):
 *  - Never issues a second send after an ambiguous transport/gateway error without first
 *    querying `GET /v1/deliveries/{send_reference}`.
 *  - If `GET` returns the delivery record, adopts it immediately (zero duplicates).
 *  - Only retries `POST` (with the identical `send_reference` and `Idempotency-Key`) when
 *    `GET` explicitly confirms `404 not_found`.
 */
export async function dispatchOrRecoverAlgaPayDelivery(
  input: DispatchOrRecoverDeliveryInput,
): Promise<DispatchOrRecoverDeliveryResult> {
  let postAttempts = 0;
  let getProbes = 0;

  if (input.checkRemoteFirst) {
    getProbes += 1;
    try {
      const existing = await input.client.getDelivery(input.request.send_reference);
      return { record: existing, recovered: true, postAttempts, getProbes };
    } catch (probeError) {
      if (!(probeError instanceof AlgaPayNotFoundError)) {
        throw probeError;
      }
    }
  }

  await input.verifyCollection?.();
  try {
    postAttempts += 1;
    const created = await input.client.createDelivery(input.requestId, input.request, {
      idempotencyKey: input.idempotencyKey,
    });
    return { record: created, recovered: false, postAttempts, getProbes };
  } catch (error) {
    const conflictRecord = extractMatchingConflictDelivery(
      error,
      input.request.send_reference,
      input.request.owner,
    );
    if (conflictRecord) {
      return { record: conflictRecord, recovered: true, postAttempts, getProbes };
    }

    if (!isAmbiguousDeliveryFailure(error)) {
      throw error;
    }

    // Ambiguous failure: query GET /v1/deliveries/{send_reference} before any retry or fallback.
    getProbes += 1;
    try {
      const recovered = await input.client.getDelivery(input.request.send_reference);
      return { record: recovered, recovered: true, postAttempts, getProbes };
    } catch (probeError) {
      if (!(probeError instanceof AlgaPayNotFoundError)) {
        // Remote outcome remains unconfirmed — never duplicate send or fall back locally.
        throw error;
      }
    }

    // GET explicitly confirmed 404 not_found: safe to retry POST with identical send_reference + Idempotency-Key.
    if (input.retryOnConfirmedNotFound === false) {
      throw error;
    }

    await input.verifyCollection?.();
    postAttempts += 1;
    const retried = await input.client.createDelivery(input.requestId, input.request, {
      idempotencyKey: input.idempotencyKey,
    });
    return { record: retried, recovered: false, postAttempts, getProbes };
  }
}

function isAcknowledgedDeliveryStatus(status: string): boolean {
  return status === 'sent' || status === 'delivered';
}

function sanitizeOptionalReason(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return sanitizeSyncDetail(raw, 240);
}

async function publishDocsIfAcknowledged(
  tx: AlgaPaySyncTx,
  tenant: string,
  invoiceId: string,
  status: string,
  deps: AlgaPayDeliveryHandlersDeps,
): Promise<void> {
  if (!isAcknowledgedDeliveryStatus(status)) return;
  if (deps.publishInvoiceDocuments) {
    await deps.publishInvoiceDocuments(tenant, invoiceId);
    return;
  }
  if (tx.publishInvoiceDocuments) {
    await tx.publishInvoiceDocuments(tenant, invoiceId);
  }
}

async function applyRemoteDeliveryRecordInTx(
  tx: AlgaPaySyncTx,
  tenant: string,
  connectionId: string,
  localDeliveryId: string,
  invoiceId: string,
  record: DeliveryRecord,
  deps: AlgaPayDeliveryHandlersDeps,
): Promise<void> {
  const existing = await tx.findDeliveryRecordBySendReference(
    tenant,
    connectionId,
    record.send_reference,
  );
  const ackAt =
    existing?.acknowledged_at ??
    (isAcknowledgedDeliveryStatus(record.status) ? new Date(record.occurred_at) : null);

  await tx.updateDeliveryRecord(tenant, connectionId, existing?.delivery_id ?? localDeliveryId, {
    remote_delivery_id: record.delivery_id,
    status: record.status,
    acknowledged_at: ackAt,
    bounce_reason: sanitizeOptionalReason(record.bounce_reason),
    delay_reason: sanitizeOptionalReason(record.delay_reason),
  });

  await publishDocsIfAcknowledged(tx, tenant, invoiceId, record.status, deps);
}

/**
 * Outbox handler for `delivery.create` (`POST /v1/payment-requests/{id}/deliveries`).
 */
class RepaymentDeliveryHeldError extends Error {}

export function createAlgaPayDeliveryCreateHandler(
  deps: AlgaPayDeliveryHandlersDeps = {},
): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_DELIVERY_CREATE,
    category: 'mutation',
    requiredGrant: ALGAPAY_DELIVERY_REQUIRED_GRANTS,
    execute: async (ctx) => {
      const parsed = DeliveryCreateCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Delivery create outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;
      if (
        payload.owner === 'algapay' &&
        ctx.route.connection.capabilities?.enabled?.delegated_delivery !== true
      ) {
        throw new AlgaPayPublishGateError(
          'capability_disabled',
          'AlgaPay capability "delegated_delivery" is disabled on this connection.',
          {
            connectionId: ctx.connectionId,
            delegationId: payload.delegation_id,
          },
        );
      }
      const remoteRequestId =
        payload.remote_request_id ?? ctx.route.delegation?.remote_request_id ?? null;

      if (!remoteRequestId) {
        throw new AlgaPayServerError({
          status: 503,
          code: 'service_unavailable',
          message: 'Delegation remote_request_id is not yet published; deferring delivery report.',
        });
      }

      const request: CreateDeliveryRequest = {
        send_reference: payload.send_reference,
        communication_type: payload.communication_type,
        owner: payload.owner,
        ...(payload.recipient_email ? { recipient_email: payload.recipient_email } : {}),
        ...(payload.locale ? { locale: payload.locale } : {}),
        ...(payload.occurred_at ? { occurred_at: payload.occurred_at } : {}),
        ...(payload.note ? { note: payload.note } : {}),
        ...(payload.initial_status ? { status: payload.initial_status } : {}),
        ...(payload.bounce_reason ? { bounce_reason: payload.bounce_reason } : {}),
        ...(payload.delay_reason ? { delay_reason: payload.delay_reason } : {}),
      };

      const dispatched = await dispatchOrRecoverAlgaPayDelivery({
        client: ctx.client,
        requestId: remoteRequestId,
        request,
        idempotencyKey: ctx.command.idempotency_key,
        checkRemoteFirst: ctx.command.attempt_count > 0,
        retryOnConfirmedNotFound: true,
        verifyCollection: async () => {
          // PSA reports acknowledge a completed local delivery.
          if (payload.owner !== 'algapay' || payload.communication_type === 'receipt') return;
          const latest = await ctx.store.findDelegationById(ctx.tenant, payload.delegation_id);
          if (latest?.coordination_state?.repayment_hold_adjustment_id ||
              (latest?.coordination_state?.repayment_manual_request_revision &&
                payload.remote_request_id !== latest.remote_request_id)) throw new RepaymentDeliveryHeldError();
        },
      }).catch(error => {
        if (error instanceof RepaymentDeliveryHeldError) return null;
        throw error;
      });
      if (!dispatched) return { outcome: 'cancelled', errorCode: 'repayment_collection_held' };

      await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
        await applyRemoteDeliveryRecordInTx(
          tx,
          ctx.tenant,
          ctx.connectionId,
          payload.delivery_id,
          payload.invoice_id,
          dispatched.record,
          deps,
        );
      });
    },
    onConflict: async (ctx, error, currentState) => {
      const parsedPayload = DeliveryCreateCommandPayloadSchema.safeParse(ctx.command.payload);
      const parsedDelivery = DeliveryRecordSchema.safeParse(currentState);
      if (
        parsedPayload.success &&
        parsedDelivery.success &&
        parsedDelivery.data.send_reference === parsedPayload.data.send_reference &&
        parsedDelivery.data.owner === parsedPayload.data.owner
      ) {
        await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
          await applyRemoteDeliveryRecordInTx(
            tx,
            ctx.tenant,
            ctx.connectionId,
            parsedPayload.data.delivery_id,
            parsedPayload.data.invoice_id,
            parsedDelivery.data,
            deps,
          );
        });
        return { outcome: 'succeeded' };
      }

      return {
        outcome: 'park',
        errorCode: sanitizeSyncErrorCode(error.code || 'delivery_conflict'),
        detail: 'Delivery command conflicted with remote AlgaPay delivery state.',
      };
    },
  };
}

/**
 * Outbox handler for `delivery.status_update` (`PATCH /v1/deliveries/{send_reference}`).
 * Communicates local `delivered`, `bounced`, and `delayed` outcomes back to AlgaPay
 * so dunning never precedes delivery.
 */
export function createAlgaPayDeliveryStatusUpdateHandler(
  deps: AlgaPayDeliveryHandlersDeps = {},
): AlgaPayCommandHandler {
  return {
    operation: ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE,
    category: 'mutation',
    requiredGrant: ALGAPAY_DELIVERY_REQUIRED_GRANTS,
    execute: async (ctx) => {
      const parsed = DeliveryStatusUpdateCommandPayloadSchema.safeParse(ctx.command.payload);
      if (!parsed.success) {
        throw new AlgaPayValidationError({
          status: 422,
          code: 'validation_error',
          message: 'Delivery status update outbox payload failed schema validation.',
        });
      }
      const payload = parsed.data;

      let updated: DeliveryRecord;
      try {
        updated = await ctx.client.updateDeliveryStatus(
          payload.send_reference,
          {
            status: payload.status,
            ...(payload.occurred_at ? { occurred_at: payload.occurred_at } : {}),
            ...(payload.bounce_reason !== undefined ? { bounce_reason: payload.bounce_reason } : {}),
            ...(payload.delay_reason !== undefined ? { delay_reason: payload.delay_reason } : {}),
          },
          { idempotencyKey: ctx.command.idempotency_key },
        );
      } catch (error) {
        if (!(error instanceof AlgaPayNotFoundError)) {
          throw error;
        }
        // The initial delivery.create may not have been dispatched yet. If the delegation
        // is already published, create the delivery record first and then apply status.
        const remoteRequestId = ctx.route.delegation?.remote_request_id ?? null;
        if (!remoteRequestId) {
          throw new AlgaPayServerError({
            status: 503,
            code: 'service_unavailable',
            message:
              'Delegation remote_request_id is not yet published; deferring delivery status update.',
          });
        }
        const localRecord = await ctx.store.findDeliveryRecordBySendReference(
          ctx.tenant,
          ctx.connectionId,
          payload.send_reference,
        );
        if (!localRecord) {
          throw error;
        }
        const created = await dispatchOrRecoverAlgaPayDelivery({
          client: ctx.client,
          requestId: remoteRequestId,
          request: {
            send_reference: localRecord.send_reference,
            communication_type: localRecord.communication_kind,
            owner: localRecord.owner,
            ...(payload.occurred_at ? { occurred_at: payload.occurred_at } : {}),
            status: payload.status,
            ...(payload.bounce_reason ? { bounce_reason: payload.bounce_reason } : {}),
            ...(payload.delay_reason ? { delay_reason: payload.delay_reason } : {}),
          },
          idempotencyKey: buildAlgaPayDeliveryIdempotencyKey(localRecord.send_reference),
          checkRemoteFirst: false,
          retryOnConfirmedNotFound: true,
        });
        if (created.record.status === payload.status) {
          updated = created.record;
        } else {
          updated = await ctx.client.updateDeliveryStatus(
            payload.send_reference,
            {
              status: payload.status,
              ...(payload.occurred_at ? { occurred_at: payload.occurred_at } : {}),
              ...(payload.bounce_reason !== undefined ? { bounce_reason: payload.bounce_reason } : {}),
              ...(payload.delay_reason !== undefined ? { delay_reason: payload.delay_reason } : {}),
            },
            { idempotencyKey: ctx.command.idempotency_key },
          );
        }
      }

      await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async (tx) => {
        await applyRemoteDeliveryRecordInTx(
          tx,
          ctx.tenant,
          ctx.connectionId,
          payload.delivery_id,
          payload.invoice_id,
          updated,
          deps,
        );
      });
    },
  };
}

async function matchDelegationForEvent(
  tx: AlgaPaySyncTx,
  tenant: string,
  connectionId: string,
  requestId: string | null,
  externalReference: string | null,
  deps: AlgaPayDeliveryHandlersDeps,
): Promise<AlgapayInvoiceDelegationRow | null> {
  const delegations = await tx.listDelegationsByConnection(tenant, connectionId);
  if (requestId) {
    const byRequest = delegations.find((d) => d.remote_request_id === requestId);
    if (byRequest) return byRequest;
  }
  if (externalReference) {
    const byRef = delegations.find((d) => {
      const refs = deps.externalReferenceResolver
        ? [deps.externalReferenceResolver(d)]
        : [d.invoice_id, d.delegation_id];
      return refs.includes(externalReference);
    });
    if (byRef) return byRef;
  }
  return null;
}

/**
 * Inbound event handler for `delivery.sent`, `delivery.delivered`, `delivery.bounced`,
 * and `delivery.delayed`. Reconciles `algapay_delivery_records` inside the sync
 * transaction and triggers document publication on `sent` / `delivered`.
 */
export function createAlgaPayDeliveryEventHandler(
  deps: AlgaPayDeliveryHandlersDeps = {},
): AlgaPayEventHandler {
  return async (ctx) => {
    const parsed = DeliveryEventPayloadSchema.safeParse(ctx.event.payload);
    if (!parsed.success) {
      return {
        status: 'quarantined',
        discrepancyCode: 'invalid_delivery_event_payload',
        detail: 'Inbound AlgaPay delivery event payload failed schema validation.',
      };
    }

    const payload = parsed.data;
    const occurredAt = new Date(ctx.event.occurred_at);
    const bounceReason = sanitizeOptionalReason(payload.bounce_reason);
    const delayReason = sanitizeOptionalReason(payload.delay_reason);

    let existing: AlgapayDeliveryRecordRow | null =
      await ctx.tx.findDeliveryRecordBySendReference(
        ctx.tenant,
        ctx.connectionId,
        payload.send_reference,
      );

    let delegation: AlgapayInvoiceDelegationRow | null = null;
    if (existing) {
      delegation = await ctx.tx.findDelegationById(ctx.tenant, existing.delegation_id);
    } else {
      delegation = await matchDelegationForEvent(
        ctx.tx,
        ctx.tenant,
        ctx.connectionId,
        payload.request_id,
        ctx.event.external_reference,
        deps,
      );
      if (delegation) {
        const commKey = buildAlgaPayCommunicationKey(
          payload.communication_type,
          payload.communication_type === 'revision' ? (ctx.event.revision ?? delegation.revision) : undefined,
        );
        existing = await ctx.tx.findDeliveryRecordByCommunication(
          ctx.tenant,
          ctx.connectionId,
          delegation.delegation_id,
          commKey,
        );
      }
    }

    if (existing) {
      if (existing.owner !== payload.owner) {
        return {
          status: 'quarantined',
          discrepancyCode: 'delivery_owner_conflict',
          detail: `Inbound delivery event owner "${payload.owner}" conflicts with local pinned owner "${existing.owner}".`,
        };
      }

      const nextAckAt =
        existing.acknowledged_at ??
        (isAcknowledgedDeliveryStatus(payload.status) ? occurredAt : null);

      await ctx.tx.updateDeliveryRecord(ctx.tenant, ctx.connectionId, existing.delivery_id, {
        remote_delivery_id: payload.delivery_id,
        status: payload.status,
        acknowledged_at: nextAckAt,
        ...(bounceReason !== null
          ? { bounce_reason: bounceReason }
          : payload.status === 'delivered' || payload.status === 'sent'
            ? { bounce_reason: null }
            : {}),
        ...(delayReason !== null
          ? { delay_reason: delayReason }
          : payload.status === 'delivered' || payload.status === 'sent'
            ? { delay_reason: null }
            : {}),
      });

      if (delegation) {
        await publishDocsIfAcknowledged(
          ctx.tx,
          ctx.tenant,
          delegation.invoice_id,
          payload.status,
          deps,
        );
      }
      return { status: 'applied' };
    }

    if (!delegation) {
      return { status: 'ignored' };
    }

    const commKey = buildAlgaPayCommunicationKey(
      payload.communication_type,
      payload.communication_type === 'revision' ? (ctx.event.revision ?? delegation.revision) : undefined,
    );

    await ctx.tx.insertDeliveryRecord(ctx.tenant, {
      connection_id: ctx.connectionId,
      delegation_id: delegation.delegation_id,
      communication_key: commKey,
      communication_kind: parseAlgaPayCommunicationKind(commKey),
      owner: payload.owner,
      send_reference: payload.send_reference,
      resend_count: 0,
      status: payload.status,
      acknowledged_at: isAcknowledgedDeliveryStatus(payload.status) ? occurredAt : null,
      remote_delivery_id: payload.delivery_id,
      bounce_reason: bounceReason,
      delay_reason: delayReason,
    });

    await publishDocsIfAcknowledged(
      ctx.tx,
      ctx.tenant,
      delegation.invoice_id,
      payload.status,
      deps,
    );
    return { status: 'applied' };
  };
}

/**
 * Snapshot reconciler for `delivery_status` on `open_payment_requests`.
 */
export function createAlgaPayDeliverySnapshotReconciler(
  deps: AlgaPayDeliveryHandlersDeps = {},
): AlgaPaySnapshotReconciler {
  return async (ctx) => {
    const delegations = await ctx.tx.listDelegationsByConnection(ctx.tenant, ctx.connectionId);
    const byRequestId = new Map<string, AlgapayInvoiceDelegationRow>();
    const byExternalRef = new Map<string, AlgapayInvoiceDelegationRow>();
    for (const d of delegations) {
      if (d.remote_request_id) byRequestId.set(d.remote_request_id, d);
      const refs = deps.externalReferenceResolver
        ? [deps.externalReferenceResolver(d)]
        : [d.invoice_id, d.delegation_id];
      for (const ref of refs) {
        byExternalRef.set(ref, d);
      }
    }

    for (const req of ctx.snapshot.open_payment_requests) {
      const deliveryStatus = req.delivery_status;
      if (!deliveryStatus || deliveryStatus.original === 'not_sent') continue;
      const sendRef = deliveryStatus.last_send_reference;
      if (!sendRef) continue;

      const delegation = byRequestId.get(req.request_id) ?? byExternalRef.get(req.external_reference);
      if (!delegation) continue;

      const existing = await ctx.tx.findDeliveryRecordByCommunication(
        ctx.tenant,
        ctx.connectionId,
        delegation.delegation_id,
        'original',
      );
      const ackAt =
        deliveryStatus.last_sent_at && isAcknowledgedDeliveryStatus(deliveryStatus.original)
          ? new Date(deliveryStatus.last_sent_at)
          : null;

      if (existing) {
        if (
          existing.send_reference !== sendRef &&
          req.delivery.original !== 'none' &&
          existing.owner !== req.delivery.original
        ) {
          ctx.recordDiscrepancy({
            code: 'delivery_owner_mismatch',
            entityType: 'delegation',
            entityRef: delegation.delegation_id,
            detail: `Snapshot original delivery owner "${req.delivery.original}" conflicts with local pinned owner "${existing.owner}".`,
          });
          continue;
        }
        await ctx.tx.updateDeliveryRecord(ctx.tenant, ctx.connectionId, existing.delivery_id, {
          status: deliveryStatus.original,
          acknowledged_at: existing.acknowledged_at ?? ackAt,
        });
        await publishDocsIfAcknowledged(
          ctx.tx,
          ctx.tenant,
          delegation.invoice_id,
          deliveryStatus.original,
          deps,
        );
        continue;
      }

      if (req.delivery.original === 'none') continue;

      await ctx.tx.insertDeliveryRecord(ctx.tenant, {
        connection_id: ctx.connectionId,
        delegation_id: delegation.delegation_id,
        communication_key: 'original',
        communication_kind: 'original',
        owner: req.delivery.original,
        send_reference: sendRef,
        resend_count: 0,
        status: deliveryStatus.original,
        acknowledged_at: ackAt,
      });
      await publishDocsIfAcknowledged(
        ctx.tx,
        ctx.tenant,
        delegation.invoice_id,
        deliveryStatus.original,
        deps,
      );
    }
  };
}

/**
 * Registers the S8 delivery command handlers, inbound delivery event handlers
 * (`delivery.sent`, `delivery.delivered`, `delivery.bounced`, `delivery.delayed`),
 * and `delivery_status` snapshot reconciler on an S5 `AlgaPaySyncHandlerRegistry`.
 */
export function registerAlgaPayDeliveryHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  deps: AlgaPayDeliveryHandlersDeps = {},
  options: RegisterHandlerOptions = {},
): AlgaPaySyncHandlerRegistry {
  registry.registerCommandHandler(createAlgaPayDeliveryCreateHandler(deps), options);
  registry.registerCommandHandler(createAlgaPayDeliveryStatusUpdateHandler(deps), options);

  const eventHandler = createAlgaPayDeliveryEventHandler(deps);
  for (const eventType of ALGAPAY_DELIVERY_EVENT_TYPES) {
    registry.registerEventHandler(eventType, eventHandler, options);
  }

  registry.registerSnapshotReconciler(
    'delivery_status',
    createAlgaPayDeliverySnapshotReconciler(deps),
    options,
  );
  return registry;
}
