import { DelayedEmailQueue } from '@alga-psa/email';
import { hasUnsettledPdfOperation } from '../pdfDeliveryJournal';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import {
  algapayTables,
  tenantDb,
  type AlgapayCommandOutboxRow,
  type AlgapayCommunicationKind,
  type AlgapayConnectionRow,
  type AlgapayDeliveryRecordRow,
  type AlgapayInvoiceDelegationRow,
  type AlgapayPreferencesJson,
  type InvoiceDeliveryAttachmentIdentity,
} from '@alga-psa/db';
import type { CreateDeliveryRequest, DeliveryRecord } from '@alga-psa/shared/lib/algapay';
import {
  isAlgaPayConfigured,
  loadAlgaPayServerConfig,
  type AlgaPayServerConfig,
} from './connectionConfig';
import {
  ALGAPAY_OPERATION_DELIVERY_CREATE,
  ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE,
  dispatchOrRecoverAlgaPayDelivery,
  type DeliveryCreateCommandPayload,
  type DeliveryStatusUpdateCommandPayload,
} from './deliveryHandlers';
import {
  ALGAPAY_DELIVERY_REQUIRED_GRANTS,
  buildAlgaPayCommunicationKey,
  buildAlgaPayDeliveryIdempotencyKey,
  buildAlgaPayDeliveryStatusIdempotencyKey,
  buildAlgaPaySendReference,
  evaluateAlgaPayDeliveryPolicy,
  type AlgaPayDeliveryIncompatibilityCode,
  type AlgaPayDeliveryOwner,
  type AlgaPayDeliveryRouteDecision,
} from './deliveryPolicy';
import { isAlgaPayFlagEnabled } from './hostedLinkResolver';
import { AlgaPayPublishGate, assertAlgaPayPublishAllowed } from './publishGate';
import {
  resolveAlgaPayPreferences,
  type AlgaPayDeliveryMode,
  type ResolvedAlgaPayPreferences,
} from './publishPolicy';
import { createServerAlgaPayPublishGate } from './serverFactory';
import { enqueueAlgaPayCommandInTx } from './syncEngine';
import { sanitizeSyncDetail } from './syncPolicy';
import {
  createKnexAlgaPaySyncStore,
  type AlgaPaySyncStore,
  type AlgaPaySyncTx,
} from './syncStore';
import { AlgaPayPublishGateError } from './types';

/**
 * Shared invoice-delivery routing, single-owner persistence, ambiguous-timeout
 * recovery, and bidirectional status-reporting orchestrator (plan pl-9b55ce36,
 * slice S8, feature F008).
 *
 * Used identically by:
 *  - Interactive sends (`packages/billing/src/actions/invoiceJobActions.ts` -> `sendInvoiceEmailAction`)
 *  - Scheduled / batch / automatic sends (`server/src/lib/jobs/handlers/invoiceEmailHandler.ts` -> `InvoiceEmailHandler`)
 *  - Local delivery feedback reporting (Resend webhook route + direct billing service seam)
 *
 * Shared CE + EE code with zero `ee/` imports.
 */

export interface InvoiceDeliveryOptions {
  /** Explicit per-send delivery mode override ('automatic' | 'local' | 'delegated' | 'nonpayment'). */
  deliveryMode?: AlgaPayDeliveryMode;
  /** Communication kind (defaults to 'original'). */
  communicationKind?: AlgapayCommunicationKind;
  /** Explicit communication key (defaults to 'original' or `<kind>:<qualifier>`). */
  communicationKey?: string;
  /** True when the operator intentionally initiates a resend (allocates fresh send_reference and increments resend_count). */
  isResend?: boolean;
  /** Optional explicit send_reference for retrying a specific send attempt. */
  sendReference?: string;
  /** Whether PDF attachment/sharing is required for this invoice send (default true). */
  requirePdfAttachment?: boolean;
}

export interface AlgaPayDeliveryRuntime {
  config?: AlgaPayServerConfig;
  publishGate?: AlgaPayPublishGate;
  clock?: () => Date;
  hasConfiguredLocalSender?: (knex: Knex, tenant: string, senderId?: string) => Promise<boolean>;
}

let testRuntimeOverride: AlgaPayDeliveryRuntime | null = null;

/**
 * Optional runtime hook allowing integration tests to inject an isolated S1 simulator
 * publish gate, config, or clock into `sendInvoiceEmailAction` and `InvoiceEmailHandler`
 * without altering production wiring.
 */
export function setAlgaPayDeliveryRuntimeOverride(runtime: AlgaPayDeliveryRuntime | null): void {
  testRuntimeOverride = runtime;
}

export function getAlgaPayDeliveryRuntimeOverride(): AlgaPayDeliveryRuntime | null {
  return testRuntimeOverride;
}

export class AlgaPayDeliveryOwnerConflictError extends Error {
  readonly code: AlgaPayDeliveryIncompatibilityCode = 'communication_owner_conflict';
  readonly existingOwner: AlgaPayDeliveryOwner;
  readonly requestedOwner: AlgaPayDeliveryOwner;

  constructor(existingOwner: AlgaPayDeliveryOwner, requestedOwner: AlgaPayDeliveryOwner) {
    super(
      `Communication is already owned by "${existingOwner}" and cannot switch to "${requestedOwner}".`,
    );
    this.name = 'AlgaPayDeliveryOwnerConflictError';
    this.existingOwner = existingOwner;
    this.requestedOwner = requestedOwner;
  }
}

/**
 * Detects whether the tenant has an explicitly configured local outbound email
 * provider/sender (distinct from an unconfigured local setup or silent system fallback).
 */
export async function hasConfiguredLocalEmailSender(
  knex: Knex | Knex.Transaction,
  tenant: string,
  senderId?: string,
): Promise<boolean> {
  if (testRuntimeOverride?.hasConfiguredLocalSender) {
    return testRuntimeOverride.hasConfiguredLocalSender(knex as Knex, tenant, senderId);
  }

  try {
    const db = tenantDb(knex, tenant);
    const settings = await db
      .table('tenant_email_settings')
      .first<{ email_provider?: string | null; provider_configs?: unknown }>(
        'email_provider',
        'provider_configs',
      );
    if (!settings) {
      return false;
    }

    let configs: unknown[] = [];
    if (Array.isArray(settings.provider_configs)) {
      configs = settings.provider_configs;
    } else if (
      typeof settings.provider_configs === 'string' &&
      settings.provider_configs.trim().length > 0
    ) {
      try {
        const parsed = JSON.parse(settings.provider_configs);
        if (Array.isArray(parsed)) configs = parsed;
      } catch {
        configs = [];
      }
    }

    const hasEnabledProviderConfig = configs.some(
      (entry) =>
        Boolean(entry && typeof entry === 'object' && (entry as { isEnabled?: unknown }).isEnabled === true),
    );

    if (senderId) {
      const explicitSender = await db
        .table('email_sender_addresses')
        .where({ sender_id: senderId })
        .first<{ sender_id: string; verification_status?: string; microsoft_provider_id?: string | null }>(
          'sender_id',
          'verification_status',
          'microsoft_provider_id',
        );
      if (!explicitSender) return false;
      if (hasEnabledProviderConfig) return true;
      const provider = typeof settings.email_provider === 'string' ? settings.email_provider.trim().toLowerCase() : '';
      if (provider === 'resend' && explicitSender.verification_status === 'verified') return true;
      if (provider === 'microsoft' && Boolean(explicitSender.microsoft_provider_id)) return true;
      return false;
    }

    if (hasEnabledProviderConfig) {
      return true;
    }

    const provider =
      typeof settings.email_provider === 'string' ? settings.email_provider.trim().toLowerCase() : '';

    if (provider === 'resend') {
      const verifiedDomain = await db
        .table('email_domains')
        .where({ status: 'verified' })
        .first('domain_name')
        .catch(() => undefined);
      if (verifiedDomain) return true;

      const verifiedSender = await db
        .table('email_sender_addresses')
        .where({ verification_status: 'verified' })
        .first('sender_id')
        .catch(() => undefined);
      if (verifiedSender) return true;
    }

    if (provider === 'microsoft') {
      const msSender = await db
        .table('email_sender_addresses')
        .whereNotNull('microsoft_provider_id')
        .first('sender_id')
        .catch(() => undefined);
      if (msSender) return true;
    }

    return false;
  } catch {
    return false;
  }
}

export interface ResolveInvoiceDeliveryPlanInput {
  knex: Knex;
  tenant: string;
  userId?: string | null;
  invoice: {
    invoice_id: string;
    invoice_number?: string | null;
    client_id: string;
    billing_profile_id?: string | null;
    status?: string | null;
    payment_method?: string | null;
    algapay_preferences?: AlgapayPreferencesJson | null;
  };
  senderId?: string;
  options?: InvoiceDeliveryOptions;
  /** Optional override for tests that already evaluated the `alga-pay` flag. */
  algaPayEnabled?: boolean;
  runtime?: AlgaPayDeliveryRuntime;
}

export type ResolvedInvoiceDeliveryPlan =
  | {
      /** False when `alga-pay` is OFF or tenant has no AlgaPay connection/delegation and no explicit delivery override. */
      active: false;
    }
  | {
      active: true;
      decision: AlgaPayDeliveryRouteDecision;
      delegation: AlgapayInvoiceDelegationRow | null;
      connection: AlgapayConnectionRow | null;
      existingRecord: AlgapayDeliveryRecordRow | null;
      communicationKind: AlgapayCommunicationKind;
      communicationKey: string;
      preferences: ResolvedAlgaPayPreferences;
      hasConfiguredLocalSender: boolean;
    };

function resolveEffectiveConfig(runtime?: AlgaPayDeliveryRuntime): AlgaPayServerConfig | null {
  const effective = runtime ?? testRuntimeOverride;
  if (effective?.config) return effective.config;
  if (!isAlgaPayConfigured()) return null;
  return loadAlgaPayServerConfig();
}

function isConnectionLocallyUsableWithoutConfig(conn: AlgapayConnectionRow): boolean {
  if (conn.revoked_at || conn.status !== 'ready') return false;
  if (conn.capabilities?.remote_revoke_pending) return false;
  if (conn.capabilities?.writer_fenced) return false;
  if (conn.capabilities?.transfer) return false;
  return true;
}

/**
 * Resolves the unified S8 delivery plan before PDF generation or mail transport.
 *
 * When `alga-pay` is OFF (default), returns `{ active: false }` immediately with
 * zero extra DB calls so pre-S8 invoice email behavior is 100% unchanged.
 */
export async function resolveInvoiceDeliveryPlan(
  input: ResolveInvoiceDeliveryPlanInput,
): Promise<ResolvedInvoiceDeliveryPlan> {
  const flagEnabled =
    input.algaPayEnabled !== undefined
      ? input.algaPayEnabled
      : await isAlgaPayFlagEnabled({ tenantId: input.tenant, userId: input.userId }).catch(
          () => false,
        );

  if (!flagEnabled) {
    return { active: false };
  }

  const opts = input.options ?? {};
  const explicitMode = opts.deliveryMode ?? null;
  const store = createKnexAlgaPaySyncStore(input.knex);

  const [delegation, connections] = await Promise.all([
    store.findDelegationByInvoiceId(input.tenant, input.invoice.invoice_id),
    store.listConnections(input.tenant),
  ]);

  const hasExplicitNonAutoMode = explicitMode !== null && explicitMode !== 'automatic';

  // When the tenant has no AlgaPay connection and no delegation for this invoice,
  // and the caller did not explicitly request a non-automatic mode, preserve today's
  // exact send path unchanged.
  if (!delegation && connections.length === 0 && !hasExplicitNonAutoMode) {
    return { active: false };
  }

  const db = tenantDb(input.knex, input.tenant);
  const [mspSettings, clientRow, clientSettings, invoicePrefsRow] = await Promise.all([
    db
      .table('default_billing_settings')
      .first<{ algapay_preferences?: AlgapayPreferencesJson | null }>('algapay_preferences')
      .catch(() => undefined),
    db
      .table('clients')
      .where({ client_id: input.invoice.client_id })
      .first<{ preferred_payment_method?: string | null }>('preferred_payment_method')
      .catch(() => undefined),
    db
      .table('client_billing_settings')
      .where({ client_id: input.invoice.client_id })
      .first<{ algapay_preferences?: AlgapayPreferencesJson | null }>('algapay_preferences')
      .catch(() => undefined),
    input.invoice.algapay_preferences !== undefined
      ? Promise.resolve({ algapay_preferences: input.invoice.algapay_preferences })
      : db
          .table('invoices')
          .where({ invoice_id: input.invoice.invoice_id })
          .first<{ algapay_preferences?: AlgapayPreferencesJson | null }>('algapay_preferences')
          .catch(() => undefined),
  ]);

  let profileRow:
    | {
        preferred_payment_method?: string | null;
        algapay_preferences?: AlgapayPreferencesJson | null;
      }
    | undefined;
  if (input.invoice.billing_profile_id) {
    profileRow = await db
      .table('client_billing_profiles')
      .where({
        billing_profile_id: input.invoice.billing_profile_id,
        client_id: input.invoice.client_id,
      })
      .first('preferred_payment_method', 'algapay_preferences')
      .catch(() => undefined);
  } else {
    profileRow = await db
      .table('client_billing_profiles')
      .where({ client_id: input.invoice.client_id, is_default: true })
      .first('preferred_payment_method', 'algapay_preferences')
      .catch(() => undefined);
  }

  const preferences = resolveAlgaPayPreferences({
    msp: mspSettings?.algapay_preferences ?? null,
    client: clientSettings?.algapay_preferences ?? null,
    billingProfile: profileRow?.algapay_preferences ?? null,
    invoice: invoicePrefsRow?.algapay_preferences ?? null,
    clientPaymentMethod: clientRow?.preferred_payment_method ?? null,
    billingProfilePaymentMethod: profileRow?.preferred_payment_method ?? null,
    invoicePaymentMethod: input.invoice.payment_method ?? null,
  });

  const communicationKind: AlgapayCommunicationKind = opts.communicationKind ?? 'original';
  const communicationKey =
    opts.communicationKey?.trim() || buildAlgaPayCommunicationKey(communicationKind);

  const connection = delegation
    ? await store.findById(input.tenant, delegation.connection_id)
    : connections[0] ?? null;

  const existingRecord =
    delegation && connection
      ? await store.findDeliveryRecordByCommunication(
          input.tenant,
          connection.connection_id,
          delegation.delegation_id,
          communicationKey,
        )
      : null;

  const hasLocalSender = input.runtime?.hasConfiguredLocalSender
    ? await input.runtime.hasConfiguredLocalSender(input.knex, input.tenant, input.senderId)
    : await hasConfiguredLocalEmailSender(input.knex, input.tenant, input.senderId);

  // Check connection usability through the canonical local publish gate when config is present.
  let connectionUsable = false;
  if (connection) {
    const config = resolveEffectiveConfig(input.runtime);
    if (config && delegation) {
      try {
        await assertAlgaPayPublishAllowed(store, config, {
          tenant: input.tenant,
          delegationId: delegation.delegation_id,
        });
        connectionUsable = true;
      } catch (err) {
        if (err instanceof AlgaPayPublishGateError) {
          connectionUsable = false;
        } else {
          throw err;
        }
      }
    } else if (config) {
      try {
        await assertAlgaPayPublishAllowed(store, config, {
          tenant: input.tenant,
          connectionId: connection.connection_id,
        });
        connectionUsable = true;
      } catch (err) {
        if (err instanceof AlgaPayPublishGateError) {
          connectionUsable = false;
        } else {
          throw err;
        }
      }
    } else {
      connectionUsable = isConnectionLocallyUsableWithoutConfig(connection);
    }
  }

  const decision = evaluateAlgaPayDeliveryPolicy({
    requestedMode: explicitMode,
    preferencesDeliveryMode: preferences.deliveryMode,
    hasConfiguredLocalSender: hasLocalSender,
    hasDelegation: Boolean(delegation),
    delegationPublished: Boolean(delegation?.remote_request_id),
    connectionUsable,
    grants: connection?.grants?.granted ?? [],
    capabilities: connection?.capabilities?.enabled ?? {},
    sharingConsent: {
      shareContact: preferences.shareContact,
      shareDescription: preferences.shareDescription,
      sharePdf: preferences.sharePdf,
    },
    requirePdfAttachment: opts.requirePdfAttachment !== false,
    requireContactSharing: true,
    existingCommunicationOwner: existingRecord?.owner ?? null,
  });

  return {
    active: true,
    decision,
    delegation,
    connection,
    existingRecord,
    communicationKind,
    communicationKey,
    preferences,
    hasConfiguredLocalSender: hasLocalSender,
  };
}

export interface PrepareDeliveryRecordInput {
  tenant: string;
  connectionId: string;
  delegationId: string;
  communicationKind: AlgapayCommunicationKind;
  communicationKey: string;
  owner: AlgaPayDeliveryOwner;
  isResend?: boolean;
  sendReference?: string;
}

type DeliveryResendIntent = Pick<PrepareDeliveryRecordInput, 'isResend' | 'sendReference'>;

function startsAlgaPayResend(record: AlgapayDeliveryRecordRow, intent: DeliveryResendIntent): boolean {
  return Boolean(intent.isResend && intent.sendReference?.trim() !== record.send_reference);
}

/**
 * Atomically reserves or updates the single-owner `algapay_delivery_records` row
 * for `(tenant, connection_id, delegation_id, communication_key)`:
 *  - Enforces one owner per communication (rejecting cross-owner switches).
 *  - Retry (`!isResend`): reuses the exact same `send_reference` and preserves `resend_count`.
 *  - Intentional resend (`isResend: true`): allocates a fresh `send_reference`,
 *    increments `resend_count`, keeps the pinned `owner`, and resets delivery state.
 */
export async function prepareAlgaPayDeliveryRecordInTx(
  tx: AlgaPaySyncTx,
  input: PrepareDeliveryRecordInput,
): Promise<{ record: AlgapayDeliveryRecordRow; created: boolean; resent: boolean; resendDeferred?: true }> {
  const existing = await tx.findDeliveryRecordByCommunication(
    input.tenant,
    input.connectionId,
    input.delegationId,
    input.communicationKey,
  );

  if (existing) {
    if (existing.owner !== input.owner) {
      throw new AlgaPayDeliveryOwnerConflictError(existing.owner, input.owner);
    }

    if (startsAlgaPayResend(existing, input)) {
      // This read runs under the same connection lock as any reference change
      // and after an immediate dispatcher has acquired its journal claim.
      const operationId = `algapay:${existing.send_reference}`;
      if (existing.owner === 'psa' && (await hasUnsettledPdfOperation(input.tenant, operationId) ??
        await DelayedEmailQueue.getInstance().hasUnsettledPdfOperation(input.tenant, operationId))) {
        return { record: existing, created: false, resent: false, resendDeferred: true };
      }
      const nextResendCount = existing.resend_count + 1;
      const freshRef =
        input.sendReference?.trim() ||
        buildAlgaPaySendReference(
          input.delegationId,
          input.communicationKey,
          nextResendCount,
          randomUUID().replaceAll('-', ''),
        );
      const updated = await tx.updateDeliveryRecord(
        input.tenant,
        input.connectionId,
        existing.delivery_id,
        {
          send_reference: freshRef,
          resend_count: nextResendCount,
          status: 'pending',
          acknowledged_at: null,
          remote_delivery_id: null,
          provider_message_id: null,
          bounce_reason: null,
          delay_reason: null,
          invoice_attachment: null,
        },
      );
      return { record: updated, created: false, resent: true };
    }

    // Retry of the same send intent: reuse exact same send_reference and unchanged resend_count.
    return { record: existing, created: false, resent: false };
  }

  const sendReference =
    input.sendReference?.trim() ||
    buildAlgaPaySendReference(
      input.delegationId,
      input.communicationKey,
      0,
      randomUUID().replaceAll('-', ''),
    );

  const inserted = await tx.insertDeliveryRecord(input.tenant, {
    connection_id: input.connectionId,
    delegation_id: input.delegationId,
    communication_key: input.communicationKey,
    communication_kind: input.communicationKind,
    owner: input.owner,
    send_reference: sendReference,
    resend_count: 0,
    status: 'pending',
    acknowledged_at: null,
  });

  return { record: inserted, created: true, resent: false };
}

export function isQueuedLocalInvoiceDelivery(record: AlgapayDeliveryRecordRow): boolean {
  return record.owner === 'psa' && record.status === 'delayed' &&
    record.delay_reason === 'local_rate_limited_queued' && !record.acknowledged_at;
}

/**
 * Returns true when `prepareAlgaPayDeliveryRecord` returned an existing, already-acknowledged
 * delivery record for a non-resend retry (`!created && !resent`, status `sent` or `delivered`
 * with `acknowledged_at`), so both local and delegated senders short-circuit without duplicating.
 */
export function isAlreadyAcknowledgedDeliveryRetry(
  prepared: { record: AlgapayDeliveryRecordRow; created: boolean; resent: boolean },
  intent?: DeliveryResendIntent,
): boolean {
  return (
    !prepared.created &&
    !prepared.resent &&
    (!intent || !startsAlgaPayResend(prepared.record, intent)) &&
    (prepared.record.status === 'sent' || prepared.record.status === 'delivered') &&
    Boolean(prepared.record.acknowledged_at)
  );
}

export async function prepareAlgaPayDeliveryRecord(
  store: AlgaPaySyncStore,
  input: PrepareDeliveryRecordInput,
): Promise<{ record: AlgapayDeliveryRecordRow; created: boolean; resent: boolean; resendDeferred?: true }> {
  return store.connectionTransaction(input.tenant, input.connectionId, (tx) =>
    prepareAlgaPayDeliveryRecordInTx(tx, input),
  );
}

/**
 * Records local delivery acknowledgement, delay (queued/rate-limited), or failure on
 * `algapay_delivery_records` and durably enqueues the corresponding AlgaPay outbox
 * report so dunning never precedes delivery.
 */
export async function finalizeLocalInvoiceDeliveryOutcome(input: {
  knex: Knex;
  tenant: string;
  invoiceId: string;
  record: AlgapayDeliveryRecordRow;
  delegation: AlgapayInvoiceDelegationRow;
  reportToAlgaPay: boolean;
  outcome: 'acknowledged' | 'delayed' | 'failed';
  providerMessageId?: string | null;
  invoiceAttachment?: AlgapayDeliveryRecordRow['invoice_attachment'];
  locale?: string;
  reason?: string | null;
  now?: Date;
}): Promise<{ record: AlgapayDeliveryRecordRow; command: AlgapayCommandOutboxRow | null }> {
  const clock = input.now
    ? () => input.now!
    : testRuntimeOverride?.clock ?? (() => new Date());
  const now = clock();
  const store = createKnexAlgaPaySyncStore(input.knex, clock);

  return store.connectionTransaction(input.tenant, input.record.connection_id, async (tx) => {
    const current = await tx.findDeliveryRecordBySendReference(input.tenant, input.record.connection_id, input.record.send_reference);
    if (!current) throw new Error('The local invoice delivery reference changed.');
    if (current.acknowledged_at) return { record: current, command: null };
    const safeReason =
      input.reason && input.reason.trim() ? sanitizeSyncDetail(input.reason, 240) : null;

    if (input.outcome === 'failed') {
      const updated = await tx.updateDeliveryRecord(
        input.tenant,
        input.record.connection_id,
        input.record.delivery_id,
        {
          status: 'failed',
          ...(input.providerMessageId ? { provider_message_id: input.providerMessageId } : {}),
        },
      );
      return { record: updated, command: null };
    }

    if (input.outcome === 'delayed') {
      const delayReason = safeReason ?? 'local_rate_limited_queued';
      const updated = await tx.updateDeliveryRecord(
        input.tenant,
        input.record.connection_id,
        input.record.delivery_id,
        {
          status: 'delayed',
          delay_reason: delayReason,
          ...(input.invoiceAttachment ? { invoice_attachment: input.invoiceAttachment } : {}),
          ...(input.providerMessageId ? { provider_message_id: input.providerMessageId } : {}),
        },
      );

      let command: AlgapayCommandOutboxRow | null = null;
      if (input.reportToAlgaPay) {
        const payload: DeliveryCreateCommandPayload = {
          version: 1,
          invoice_id: input.invoiceId,
          delivery_id: updated.delivery_id,
          delegation_id: input.delegation.delegation_id,
          communication_key: updated.communication_key,
          communication_type: updated.communication_kind,
          owner: 'psa',
          send_reference: updated.send_reference,
          remote_request_id: input.delegation.remote_request_id,
          ...(input.locale ? { locale: input.locale } : {}),
          occurred_at: now.toISOString(),
          note: 'Local invoice email delivery delayed',
          initial_status: 'delayed',
          delay_reason: delayReason,
        };
        const enqueued = await enqueueAlgaPayCommandInTx(tx, {
          tenant: input.tenant,
          connectionId: updated.connection_id,
          delegationId: input.delegation.delegation_id,
          operation: ALGAPAY_OPERATION_DELIVERY_CREATE,
          idempotencyKey: buildAlgaPayDeliveryIdempotencyKey(updated.send_reference),
          payload: payload as unknown as Record<string, unknown>,
          nextAttemptAt: now,
        });
        command = enqueued.command;
      }

      return { record: updated, command };
    }

    // outcome === 'acknowledged'
    const updated = await tx.updateDeliveryRecord(
      input.tenant,
      input.record.connection_id,
      input.record.delivery_id,
      {
        status: 'sent',
        acknowledged_at: input.record.acknowledged_at ?? now,
        provider_message_id: input.providerMessageId ?? input.record.provider_message_id ?? null,
        ...(input.invoiceAttachment ? { invoice_attachment: input.invoiceAttachment } : {}),
        bounce_reason: null,
        delay_reason: null,
      },
    );

    let command: AlgapayCommandOutboxRow | null = null;
    if (input.reportToAlgaPay) {
      const payload: DeliveryCreateCommandPayload = {
        version: 1,
        invoice_id: input.invoiceId,
        delivery_id: updated.delivery_id,
        delegation_id: input.delegation.delegation_id,
        communication_key: updated.communication_key,
        communication_type: updated.communication_kind,
        owner: 'psa',
        send_reference: updated.send_reference,
        remote_request_id: input.delegation.remote_request_id,
        ...(input.locale ? { locale: input.locale } : {}),
        occurred_at: now.toISOString(),
        note: 'Dispatched by configured local sender',
      };
      const enqueued = await enqueueAlgaPayCommandInTx(tx, {
        tenant: input.tenant,
        connectionId: updated.connection_id,
        delegationId: input.delegation.delegation_id,
        operation: ALGAPAY_OPERATION_DELIVERY_CREATE,
        idempotencyKey: buildAlgaPayDeliveryIdempotencyKey(updated.send_reference),
        payload: payload as unknown as Record<string, unknown>,
        nextAttemptAt: now,
      });
      command = enqueued.command;
    }

    return { record: updated, command };
  });
}

/** A delayed mail already has a create intent, so report its terminal status separately. */
export async function settleDelayedLocalInvoiceDelivery(
  knex: Knex,
  identity: InvoiceDeliveryAttachmentIdentity,
  queuedRecord: AlgapayDeliveryRecordRow,
  reportToAlgaPay: boolean,
  status: 'sent' | 'failed',
  providerMessageId?: string,
): Promise<void> {
  const { tenant, invoiceId } = identity;
  const store = createKnexAlgaPaySyncStore(knex);
  await store.connectionTransaction(tenant, queuedRecord.connection_id, async (tx) => {
    const record = await tx.findDeliveryRecordBySendReference(tenant, queuedRecord.connection_id, queuedRecord.send_reference);
    if (!record || record.owner !== 'psa' || record.acknowledged_at) return;
    const now = new Date();
    await tx.updateDeliveryRecord(tenant, record.connection_id, record.delivery_id, {
      status,
      ...(status === 'sent' ? {
        acknowledged_at: now,
        invoice_attachment: identity,
        provider_message_id: providerMessageId ?? record.provider_message_id ?? null,
        delay_reason: null,
        bounce_reason: null,
      } : {}),
    });
    if (reportToAlgaPay) {
      const payload: DeliveryStatusUpdateCommandPayload = {
        version: 1,
        invoice_id: invoiceId,
        delegation_id: record.delegation_id,
        delivery_id: record.delivery_id,
        send_reference: record.send_reference,
        status,
        occurred_at: now.toISOString(),
      };
      await enqueueAlgaPayCommandInTx(tx, {
        tenant,
        connectionId: record.connection_id,
        delegationId: record.delegation_id,
        operation: ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE,
        idempotencyKey: buildAlgaPayDeliveryStatusIdempotencyKey(record.send_reference, status, 'queue'),
        payload: payload as unknown as Record<string, unknown>,
        nextAttemptAt: now,
      });
    }
  });
}

export interface ExecuteDelegatedInvoiceDeliveryResult {
  record: AlgapayDeliveryRecordRow;
  remoteRecord: DeliveryRecord | null;
  acknowledged: boolean;
  recovered: boolean;
}

/**
 * Executes an authorized AlgaPay delegated delivery (`owner: 'algapay'`) through
 * `AlgaPayPublishGate` with ambiguous-timeout `GET /v1/deliveries/{send_reference}`
 * recovery (zero duplicates, zero silent local fallback).
 */
export async function executeDelegatedInvoiceDelivery(input: {
  knex: Knex;
  tenant: string;
  delegation: AlgapayInvoiceDelegationRow;
  communicationKind: AlgapayCommunicationKind;
  communicationKey: string;
  recipientEmail: string;
  shareContactWithAlgaPay: boolean;
  locale?: string;
  note?: string;
  isResend?: boolean;
  sendReference?: string;
  runtime?: AlgaPayDeliveryRuntime;
}): Promise<ExecuteDelegatedInvoiceDeliveryResult> {
  const effectiveRuntime = input.runtime ?? testRuntimeOverride ?? undefined;
  const clock = effectiveRuntime?.clock ?? (() => new Date());
  const store = createKnexAlgaPaySyncStore(input.knex, clock);

  if (!input.delegation.remote_request_id) {
    throw new Error(
      'Delegation is not yet published in AlgaPay (missing remote_request_id); cannot dispatch delegated delivery.',
    );
  }

  const prepared = await prepareAlgaPayDeliveryRecord(store, {
    tenant: input.tenant,
    connectionId: input.delegation.connection_id,
    delegationId: input.delegation.delegation_id,
    communicationKind: input.communicationKind,
    communicationKey: input.communicationKey,
    owner: 'algapay',
    isResend: input.isResend,
    sendReference: input.sendReference,
  });

  // Idempotent retry of an already-acknowledged send: never dispatch a duplicate.
  if (isAlreadyAcknowledgedDeliveryRetry(prepared)) {
    return {
      record: prepared.record,
      remoteRecord: null,
      acknowledged: true,
      recovered: true,
    };
  }

  const gate =
    effectiveRuntime?.publishGate ??
    (await createServerAlgaPayPublishGate({ tenant: input.tenant, singleAttempt: true }));
  const now = clock();

  const request: CreateDeliveryRequest = {
    send_reference: prepared.record.send_reference,
    communication_type: input.communicationKind,
    owner: 'algapay',
    ...(input.shareContactWithAlgaPay && input.recipientEmail
      ? { recipient_email: input.recipientEmail }
      : {}),
    ...(input.locale ? { locale: input.locale } : {}),
    occurred_at: now.toISOString(),
    ...(input.note ? { note: input.note.slice(0, 500) } : {}),
  };

  const idempotencyKey = buildAlgaPayDeliveryIdempotencyKey(prepared.record.send_reference);

  const dispatched = await gate.execute(
    {
      tenant: input.tenant,
      connectionId: input.delegation.connection_id,
      delegationId: input.delegation.delegation_id,
      requiredGrant: ALGAPAY_DELIVERY_REQUIRED_GRANTS,
      requiredCapability: 'delegated_delivery',
    },
    ({ client }) =>
      dispatchOrRecoverAlgaPayDelivery({
        client,
        requestId: input.delegation.remote_request_id!,
        request,
        idempotencyKey,
        // On a retry of an existing pending record, probe GET first before issuing POST.
        checkRemoteFirst: !prepared.created && !prepared.resent,
        retryOnConfirmedNotFound: true,
      }),
  );

  const remote = dispatched.record;
  const acknowledged = remote.status === 'sent' || remote.status === 'delivered';

  const updated = await store.connectionTransaction(
    input.tenant,
    input.delegation.connection_id,
    (tx) =>
      tx.updateDeliveryRecord(
        input.tenant,
        input.delegation.connection_id,
        prepared.record.delivery_id,
        {
          remote_delivery_id: remote.delivery_id,
          status: remote.status,
          acknowledged_at:
            prepared.record.acknowledged_at ?? (acknowledged ? new Date(remote.occurred_at) : null),
          bounce_reason: remote.bounce_reason ? sanitizeSyncDetail(remote.bounce_reason, 240) : null,
          delay_reason: remote.delay_reason ? sanitizeSyncDetail(remote.delay_reason, 240) : null,
        },
      ),
  );

  return {
    record: updated,
    remoteRecord: remote,
    acknowledged,
    recovered: dispatched.recovered,
  };
}

export interface ReportLocalInvoiceDeliveryStatusInput {
  knex: Knex;
  tenant: string;
  status: 'delivered' | 'bounced' | 'delayed';
  /** Match local delivery record by send_reference, providerMessageId, or invoiceId. */
  sendReference?: string;
  providerMessageId?: string;
  invoiceId?: string;
  communicationKey?: string;
  reason?: string | null;
  occurredAt?: Date;
  /** Deduplication token for the outbox status-update command (e.g. webhook svix-id). */
  eventRef?: string;
  /** Skip checking `alga-pay` flag when caller already checked it. */
  skipFlagCheck?: boolean;
}

export interface ReportLocalInvoiceDeliveryStatusResult {
  updated: boolean;
  deliveryRecord?: AlgapayDeliveryRecordRow;
  command?: AlgapayCommandOutboxRow | null;
}

/**
 * Bidirectional status reporting seam (PSA -> AlgaPay):
 * Updates the local `algapay_delivery_records` row on `delivered`, `bounced`, or `delayed`
 * feedback (e.g. Resend webhooks or direct provider feedback) and durably enqueues
 * `delivery.status_update` (`PATCH /v1/deliveries/{send_reference}`) so AlgaPay never
 * starts dunning before delivery or after a bounce/delay.
 */
export async function reportLocalInvoiceDeliveryStatus(
  input: ReportLocalInvoiceDeliveryStatusInput,
): Promise<ReportLocalInvoiceDeliveryStatusResult> {
  if (!input.skipFlagCheck) {
    const enabled = await isAlgaPayFlagEnabled({ tenantId: input.tenant }).catch(() => false);
    if (!enabled) {
      return { updated: false };
    }
  }

  const clock = input.occurredAt
    ? () => input.occurredAt!
    : testRuntimeOverride?.clock ?? (() => new Date());
  const now = clock();
  const store = createKnexAlgaPaySyncStore(input.knex, clock);

  let record: AlgapayDeliveryRecordRow | null = null;
  let delegation: AlgapayInvoiceDelegationRow | null = null;

  if (input.providerMessageId) {
    record = await store.findDeliveryRecordByProviderMessageId(
      input.tenant,
      input.providerMessageId,
    );
    if (record) {
      delegation = await store.findDelegationById(input.tenant, record.delegation_id);
    }
  }

  if (!record && input.invoiceId) {
    delegation = await store.findDelegationByInvoiceId(input.tenant, input.invoiceId);
    if (delegation) {
      const commKey = input.communicationKey?.trim() || 'original';
      record = await store.findDeliveryRecordByCommunication(
        input.tenant,
        delegation.connection_id,
        delegation.delegation_id,
        commKey,
      );
    }
  }

  if (!record && input.sendReference) {
    const row = await algapayTables(input.knex, input.tenant)
      .deliveryRecords()
      .where({ send_reference: input.sendReference })
      .first();
    if (row) {
      record = row as AlgapayDeliveryRecordRow;
      delegation = await store.findDelegationById(input.tenant, record.delegation_id);
    }
  }

  if (!record || !delegation) {
    return { updated: false };
  }

  const safeReason =
    input.reason && input.reason.trim() ? sanitizeSyncDetail(input.reason, 240) : null;

  return store.connectionTransaction(input.tenant, record.connection_id, async (tx) => {
    const current = await tx.findDeliveryRecordByCommunication(
      input.tenant,
      record!.connection_id,
      record!.delegation_id,
      record!.communication_key,
    );
    if (!current) {
      return { updated: false };
    }

    const patch: Parameters<AlgaPaySyncTx['updateDeliveryRecord']>[3] = {
      status: input.status,
      ...(input.status === 'delivered'
        ? {
            acknowledged_at: current.acknowledged_at ?? now,
            bounce_reason: null,
            delay_reason: null,
          }
        : {}),
      ...(input.status === 'bounced' ? { bounce_reason: safeReason ?? 'Delivery bounced' } : {}),
      ...(input.status === 'delayed' ? { delay_reason: safeReason ?? 'Delivery delayed' } : {}),
    };

    const updated = await tx.updateDeliveryRecord(
      input.tenant,
      current.connection_id,
      current.delivery_id,
      patch,
    );

    const eventRef = input.eventRef?.trim() || now.toISOString();
    const payload: DeliveryStatusUpdateCommandPayload = {
      version: 1,
      invoice_id: delegation!.invoice_id,
      delivery_id: updated.delivery_id,
      delegation_id: delegation!.delegation_id,
      send_reference: updated.send_reference,
      status: input.status,
      occurred_at: now.toISOString(),
      ...(input.status === 'bounced' ? { bounce_reason: updated.bounce_reason ?? null } : {}),
      ...(input.status === 'delayed' ? { delay_reason: updated.delay_reason ?? null } : {}),
    };

    const enqueued = await enqueueAlgaPayCommandInTx(tx, {
      tenant: input.tenant,
      connectionId: updated.connection_id,
      delegationId: delegation!.delegation_id,
      operation: ALGAPAY_OPERATION_DELIVERY_STATUS_UPDATE,
      idempotencyKey: buildAlgaPayDeliveryStatusIdempotencyKey(
        updated.send_reference,
        input.status,
        eventRef,
      ),
      payload: payload as unknown as Record<string, unknown>,
      nextAttemptAt: now,
    });

    return {
      updated: true,
      deliveryRecord: updated,
      command: enqueued.command,
    };
  });
}
