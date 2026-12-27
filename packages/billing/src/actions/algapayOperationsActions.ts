'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { featureFlags } from '@alga-psa/core/server';
import {
  algapayTables,
  auditLog,
  createTenantKnex,
  tenantDb,
  withTransaction,
  type AlgapayCommandOutboxRow,
  type AlgapayConnectionRow,
  type AlgapayDiscrepancyConflictKind,
  type AlgapayDiscrepancyHistoryEntry,
  type AlgapayDisputeRow,
  type AlgapayInvoiceDelegationRow,
  type AlgapayReconciliationDiscrepancyRow,
  type AlgapayTransactionIdentityRow,
} from '@alga-psa/db';
import { OpaqueReferenceSchema, PositiveMinorUnitAmountSchema } from '@alga-psa/shared/lib/algapay';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  ALGAPAY_FEATURE_FLAG,
  isAlgaPayConfigured,
  loadAlgaPayServerConfig,
} from '../services/algapay/connectionConfig';
import { createKnexAlgaPayConnectionStore } from '../services/algapay/connectionStore';
import { deriveAlgaPayInitiatorRef, parseMinorAmount } from '../services/algapay/delegationMutationGuard';
import {
  getAlgaPayInvoiceTimeline,
  getAlgaPayOperationsOverview,
  resolveStaffDisplayNames,
  upsertAlgaPayPayoutsFromRemote,
  type AlgaPayInvoiceTimelineView,
  type AlgaPayOperationsOverview,
  type AlgaPayReviewDiscrepancyView,
} from '../services/algapay/operationsReadModel';
import {
  createAlgaPaySecretStore,
  createServerAlgaPayOutboundSyncEngine,
} from '../services/algapay/outboundServerFactory';
import { AlgaPayPublishGate } from '../services/algapay/publishGate';
import {
  ALGAPAY_OPERATION_REFUND_CREATE,
  buildAlgaPayRefundIdempotencyKey,
  buildReconciledRefundIndex,
  isRefundCommandAwaitingIngestion,
} from '../services/algapay/refundHandlers';
import { sanitizeSyncDetail } from '../services/algapay/syncPolicy';
import { createKnexAlgaPaySyncTx } from '../services/algapay/syncStore';
import { isAlgaPayConnectionUsable } from '../services/algapay/types';

/**
 * Billing staff operational server actions for AlgaPay
 * (plan pl-9b55ce36, slice S14, feature F013).
 *
 * Shared CE + EE code with ZERO `ee/` imports.
 *
 * Every action enforces in strict order:
 *  1. `alga-pay` feature flag enabled
 *  2. Non-client MSP actor (see `isClientUserType` in `@alga-psa/types`)
 *  3. Explicit RBAC permission check
 *  4. Strict Zod input validation
 *  5. Tenant-scoped DB access + `createClientScopeContext` client-boundary enforcement
 */

export type AlgaPayOperationsActionError = ActionMessageError | ActionPermissionError;

export interface AlgaPayStaffPermissionsSummary {
  canManageConnection: boolean;
  canRefund: boolean;
  canWithdraw: boolean;
  canResolveDiscrepancy: boolean;
}

export interface AlgaPayOperationsOverviewResult {
  overview: AlgaPayOperationsOverview;
  permissions: AlgaPayStaffPermissionsSummary;
}

export interface AlgaPayInvoiceTimelineResult {
  timeline: AlgaPayInvoiceTimelineView;
  permissions: {
    canRefund: boolean;
    canRefundPermission: boolean;
    canWithdrawPermission: boolean;
    canResolveDiscrepancy: boolean;
  };
}

export interface AlgaPayRefundActionResult {
  commandId: string;
  idempotencyKey: string;
  invoiceId: string;
  paymentId: string;
  amountMinor: number;
  currencyCode: string;
  remainingRefundableMinor: number;
}

const KEY_PREFIX = 'msp/billing:payments.errors';
const REVERSAL_KINDS = new Set(['refund', 'payment_return', 'dispute_lost']);

const DISCREPANCY_CONFLICT_KINDS = [
  'currency',
  'identity',
  'balance',
  'overpayment',
  'non_payable_invoice',
  'reversal_mismatch',
  'payout_failed',
  'dispute_opened',
  'other',
] as const;

const overviewInputSchema = z
  .object({
    reviewStatus: z.enum(['open', 'resolved', 'all']).optional(),
    conflictKind: z.enum(['all', ...DISCREPANCY_CONFLICT_KINDS]).optional(),
    refreshPayouts: z.boolean().optional(),
  })
  .strict();

const invoiceIdSchema = z.string().uuid();

const resolveDiscrepancyInputSchema = z
  .object({
    discrepancyId: z.string().uuid(),
    resolutionNote: z.string().trim().min(1).max(500),
  })
  .strict();

const refundInputSchema = z
  .object({
    invoiceId: z.string().uuid(),
    paymentId: OpaqueReferenceSchema,
    amountMinor: PositiveMinorUnitAmountSchema,
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

async function gateFlagAndActor(
  user: { user_id: string; user_type?: string },
  tenant: string,
): Promise<AlgaPayOperationsActionError | null> {
  if (
    !(await featureFlags.isEnabled(ALGAPAY_FEATURE_FLAG, {
      userId: user.user_id,
      tenantId: tenant,
    }))
  ) {
    return actionError('AlgaPay is not enabled for this account.', `${KEY_PREFIX}.notEnabled`);
  }
  if (user.user_type === 'client') {
    return permissionError(
      'Permission denied: operation not available in client portal',
      'msp/billing:errors.permissions.clientPortalUnavailable',
    );
  }
  return null;
}

async function resolveStaffPermissions(
  user: Parameters<typeof hasPermission>[0],
): Promise<AlgaPayStaffPermissionsSummary & { canReadOperations: boolean }> {
  const [canManageConnection, canRefund, canWithdraw, canInvoiceRead, canBillingRead, canInvoiceUpdate, canBillingUpdate] =
    await Promise.all([
      hasPermission(user, 'algapay', 'manage_connection'),
      hasPermission(user, 'algapay', 'refund'),
      hasPermission(user, 'algapay', 'withdraw'),
      hasPermission(user, 'invoice', 'read'),
      hasPermission(user, 'billing', 'read'),
      hasPermission(user, 'invoice', 'update'),
      hasPermission(user, 'billing', 'update'),
    ]);

  const canReadOperations =
    canManageConnection || canRefund || canWithdraw || canInvoiceRead || canBillingRead;
  const canResolveDiscrepancy =
    canManageConnection || canWithdraw || canInvoiceUpdate || canBillingUpdate;

  return {
    canManageConnection,
    canRefund,
    canWithdraw,
    canResolveDiscrepancy,
    canReadOperations,
  };
}

async function bestEffortDispatch(tenant: string, connectionId: string): Promise<void> {
  if (!isAlgaPayConfigured()) return;
  try {
    const engine = await createServerAlgaPayOutboundSyncEngine({ tenant });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 5 });
  } catch {
    // Outbox remains durably queued for the background sync worker; never fail the action.
  }
}

async function bestEffortRefreshPayouts(
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant: string,
): Promise<void> {
  if (!isAlgaPayConfigured()) return;
  try {
    const connections = await algapayTables(knex, tenant).connections().select('*');
    const usableConns = connections.filter((c) => isAlgaPayConnectionUsable(c));
    if (usableConns.length === 0) return;

    const config = loadAlgaPayServerConfig();
    const secrets = await createAlgaPaySecretStore();
    const gate = new AlgaPayPublishGate({
      store: createKnexAlgaPayConnectionStore(knex),
      secrets,
      config,
    });

    for (const conn of usableConns) {
      const granted = conn.grants?.granted;
      if (Array.isArray(granted) && !granted.includes('payouts:read')) continue;
      try {
        await gate.execute(
          {
            tenant,
            connectionId: conn.connection_id,
            requiredGrant: 'payouts:read',
          },
          async ({ client }) => {
            const page = await client.listPayouts({ limit: 50 });
            if (page.data.length > 0) {
              await upsertAlgaPayPayoutsFromRemote(knex, tenant, conn.connection_id, page.data);
            }
          },
        );
      } catch {
        // Keep local persisted payouts if a single connection refresh fails.
      }
    }
  } catch {
    // Best-effort refresh must never block reading persisted operations state.
  }
}

function asMeta(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function normalizeHistory(raw: unknown): AlgapayDiscrepancyHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is AlgapayDiscrepancyHistoryEntry =>
      Boolean(entry && typeof entry === 'object' && typeof (entry as { action?: unknown }).action === 'string'),
  );
}

/**
 * Loads the Billing -> Payments staff operations overview: sync health, alerts,
 * collections, separate fee ledger, payouts, and manual review queue.
 */
export const getAlgaPayOperationsOverviewAction = withAuth(
  async (
    user,
    { tenant },
    input?: {
      reviewStatus?: 'open' | 'resolved' | 'all';
      conflictKind?: AlgapayDiscrepancyConflictKind | 'all';
      refreshPayouts?: boolean;
    },
  ): Promise<AlgaPayOperationsOverviewResult | AlgaPayOperationsActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    const perms = await resolveStaffPermissions(user);
    if (!perms.canReadOperations) {
      return permissionError(
        'Permission denied: billing or AlgaPay operational access is required.',
        `${KEY_PREFIX}.permissionDenied`,
      );
    }

    const parsed = overviewInputSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return actionError('Invalid operations query parameters.', `${KEY_PREFIX}.invalidQuery`);
    }

    const { knex } = await createTenantKnex();
    if (parsed.data.refreshPayouts) {
      await bestEffortRefreshPayouts(knex, tenant);
    }

    const clientScope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
    const overview = await getAlgaPayOperationsOverview(knex, tenant, clientScope, {
      reviewStatus: parsed.data.reviewStatus,
      conflictKind: parsed.data.conflictKind,
    });

    return {
      overview,
      permissions: {
        canManageConnection: perms.canManageConnection,
        canRefund: perms.canRefund,
        canWithdraw: perms.canWithdraw,
        canResolveDiscrepancy: perms.canResolveDiscrepancy,
      },
    };
  },
);

/**
 * Loads the chronological AlgaPay timeline, inline alerts, fees, payouts, discrepancies,
 * and refundable settled payments for a single invoice.
 */
export const getAlgaPayInvoiceTimelineAction = withAuth(
  async (
    user,
    { tenant },
    invoiceId: string,
  ): Promise<AlgaPayInvoiceTimelineResult | null | AlgaPayOperationsActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    const perms = await resolveStaffPermissions(user);
    if (!perms.canReadOperations) {
      return permissionError(
        'Permission denied: invoice or billing read access is required.',
        `${KEY_PREFIX}.readPermissionDenied`,
      );
    }

    const parsedId = invoiceIdSchema.safeParse(invoiceId);
    if (!parsedId.success) {
      return actionError('Invalid invoice identifier.', `${KEY_PREFIX}.invalidInvoice`);
    }

    const { knex } = await createTenantKnex();
    const invoice = await tenantDb(knex, tenant)
      .table('invoices')
      .where({ invoice_id: parsedId.data })
      .first<{ invoice_id: string; client_id: string }>('invoice_id', 'client_id');

    if (!invoice) {
      return null;
    }

    const clientScope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
    if (!(await clientScope.permits('client', invoice.client_id))) {
      return permissionError(
        'Permission denied: you do not have access to this client.',
        `${KEY_PREFIX}.clientScopeDenied`,
      );
    }

    const timeline = await getAlgaPayInvoiceTimeline(knex, tenant, parsedId.data, { clientScope });
    if (!timeline) {
      return null;
    }

    return {
      timeline,
      permissions: {
        canRefund: perms.canRefund && timeline.refundsCapabilityEnabled && timeline.connectionUsable,
        canRefundPermission: perms.canRefund,
        canWithdrawPermission: perms.canWithdraw,
        canResolveDiscrepancy: perms.canResolveDiscrepancy,
      },
    };
  },
);

/**
 * Resolves an open manual review queue discrepancy with an immutable append-only history entry
 * and an audit log record. Never mutates or deletes prior history or financial ledger rows.
 */
export const resolveAlgaPayReviewDiscrepancyAction = withAuth(
  async (
    user,
    { tenant },
    input: { discrepancyId: string; resolutionNote: string },
  ): Promise<{ discrepancy: AlgaPayReviewDiscrepancyView } | AlgaPayOperationsActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    const perms = await resolveStaffPermissions(user);
    if (!perms.canResolveDiscrepancy) {
      return permissionError(
        'Permission denied: billing update or AlgaPay operational management permission is required to resolve discrepancies.',
        `${KEY_PREFIX}.resolvePermissionDenied`,
      );
    }

    const parsed = resolveDiscrepancyInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError(
        'Provide a resolution note before resolving this discrepancy.',
        `${KEY_PREFIX}.resolutionNoteRequired`,
      );
    }

    const { discrepancyId, resolutionNote } = parsed.data;
    const { knex } = await createTenantKnex();
    const now = new Date();
    const nowIso = now.toISOString();
    const sanitizedNote = sanitizeSyncDetail(resolutionNote, 500);

    let errorResult: AlgaPayOperationsActionError | null = null;
    let resolvedRow: AlgapayReconciliationDiscrepancyRow | null = null;
    let resolvedInvoiceMeta: { invoice_number: string | null; client_name: string | null } | null =
      null;

    await withTransaction(knex, async (trx) => {
      const existing = await algapayTables(trx, tenant)
        .reconciliationDiscrepancies()
        .where({ discrepancy_id: discrepancyId })
        .forUpdate()
        .first();

      if (!existing) {
        errorResult = actionError('Reconciliation discrepancy not found.', `${KEY_PREFIX}.discrepancyNotFound`);
        return;
      }

      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if (existing.invoice_id) {
        const db = tenantDb(trx, tenant);
        const invQuery = db.table('invoices as i');
        db.tenantJoin(invQuery, 'clients as c', 'c.client_id', 'i.client_id');
        const inv = await invQuery
          .where('i.invoice_id', existing.invoice_id)
          .first<{ invoice_id: string; client_id: string; invoice_number: string | null; client_name: string | null }>(
            'i.invoice_id',
            'i.client_id',
            'i.invoice_number',
            'c.client_name',
          );
        if (inv) {
          if (!(await clientScope.permits('client', inv.client_id))) {
            errorResult = permissionError(
              'Permission denied: you do not have access to this client.',
              `${KEY_PREFIX}.clientScopeDenied`,
            );
            return;
          }
          resolvedInvoiceMeta = {
            invoice_number: inv.invoice_number,
            client_name: inv.client_name,
          };
        } else {
          const narrowing = await clientScope.narrowing('client');
          if (narrowing.narrowed) {
            errorResult = permissionError(
              'Permission denied: you do not have access to this discrepancy.',
              `${KEY_PREFIX}.discrepancyAccessDenied`,
            );
            return;
          }
        }
      } else {
        const narrowing = await clientScope.narrowing('client');
        if (narrowing.narrowed) {
          errorResult = permissionError(
            'Permission denied: you do not have access to tenant-wide discrepancies.',
            `${KEY_PREFIX}.tenantDiscrepancyAccessDenied`,
          );
          return;
        }
      }

      if (existing.status === 'resolved') {
        errorResult = actionError(
          'This reconciliation discrepancy has already been resolved.',
          `${KEY_PREFIX}.alreadyResolved`,
        );
        return;
      }

      const prevHistory = normalizeHistory(existing.history);
      const nextHistory: AlgapayDiscrepancyHistoryEntry[] = [
        ...prevHistory,
        {
          action: 'staff_resolved',
          at: nowIso,
          actor_id: user.user_id,
          note: sanitizedNote,
        },
      ];

      const [updated] = await algapayTables(trx, tenant)
        .reconciliationDiscrepancies()
        .where({
          connection_id: existing.connection_id,
          discrepancy_id: existing.discrepancy_id,
        })
        .update({
          status: 'resolved',
          resolved_at: now,
          resolved_by: user.user_id,
          history: JSON.stringify(nextHistory),
          updated_at: now,
        } as never)
        .returning('*');

      resolvedRow = updated as AlgapayReconciliationDiscrepancyRow;

      await auditLog(trx, {
        tenant,
        userId: user.user_id,
        operation: 'UPDATE',
        tableName: 'algapay_reconciliation_discrepancies',
        recordId: existing.discrepancy_id,
        changedData: {
          status: 'resolved',
          resolved_at: nowIso,
          resolved_by: user.user_id,
        },
        details: {
          action: 'algapay.discrepancy_resolved',
          conflict_kind: existing.conflict_kind,
          invoice_id: existing.invoice_id,
          invoice_number: resolvedInvoiceMeta?.invoice_number ?? null,
          resolution_note: sanitizedNote,
        },
      });
    });

    if (errorResult) return errorResult;
    if (!resolvedRow) {
      return actionError('Failed to resolve reconciliation discrepancy.', `${KEY_PREFIX}.resolveFailed`);
    }

    const row = resolvedRow as AlgapayReconciliationDiscrepancyRow;
    const invoiceMeta = resolvedInvoiceMeta as {
      invoice_number: string | null;
      client_name: string | null;
    } | null;
    const historyEntries = normalizeHistory(row.history);
    const staffNames = await resolveStaffDisplayNames(knex, tenant, [
      row.resolved_by,
      ...historyEntries.map((h) => h.actor_id),
    ]);

    return {
      discrepancy: {
        discrepancyId: row.discrepancy_id,
        status: row.status,
        conflictKind: row.conflict_kind,
        invoiceId: row.invoice_id,
        invoiceNumber: invoiceMeta?.invoice_number ?? (row.invoice_id ? 'Invoice' : null),
        clientName: invoiceMeta?.client_name ?? null,
        transactionReference: row.transaction_id ?? row.original_transaction_id ?? null,
        expectedAmountMinor: parseMinorAmount(row.expected_amount_minor),
        actualAmountMinor: parseMinorAmount(row.actual_amount_minor),
        expectedCurrency: row.expected_currency ? row.expected_currency.toUpperCase() : null,
        actualCurrency: row.actual_currency ? row.actual_currency.toUpperCase() : null,
        detail: row.detail,
        createdAt: new Date(row.created_at).toISOString(),
        resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
        resolvedByName: row.resolved_by ? staffNames.get(row.resolved_by) ?? 'Staff member' : null,
        history: historyEntries.map((h) => ({
          action: h.action,
          at: h.at,
          actorName: h.actor_id ? staffNames.get(h.actor_id) ?? 'Staff member' : 'System',
          note: h.note,
        })),
      },
    };
  },
);

/**
 * Initiates a permissioned AlgaPay refund (`POST /v1/refunds`) via the durable command outbox.
 *
 * Strictly enforces:
 *  1. `alga-pay` feature flag
 *  2. Non-client MSP actor
 *  3. `algapay:refund` RBAC permission
 *  4. Zod input validation
 *  5. Tenant-scoped transaction locking `invoices` (`FOR UPDATE`) -> `algapay_invoice_delegations` (`FOR UPDATE`)
 *  6. `createClientScopeContext` client-boundary check
 *  7. Connection usability, `refunds` capability + `refunds:write` grant, settled payment match,
 *     currency match, no open dispute, and `amountMinor <= remainingRefundableMinor`
 *  8. Idempotent outbox enqueue + `auditLog` with initiator & reason, followed by best-effort dispatch.
 *
 * Original payment rows and AR ledger entries are never mutated directly; financial posting occurs
 * exclusively when S11 ingests `refund.succeeded` / `refund.failed`.
 */
export const refundAlgaPayPaymentAction = withAuth(
  async (
    user,
    { tenant },
    input: { invoiceId: string; paymentId: string; amountMinor: number; reason: string },
  ): Promise<AlgaPayRefundActionResult | AlgaPayOperationsActionError> => {
    const denied = await gateFlagAndActor(user, tenant);
    if (denied) return denied;

    if (!(await hasPermission(user, 'algapay', 'refund'))) {
      return permissionError(
        'Permission denied: algapay:refund is required to issue AlgaPay refunds.',
        `${KEY_PREFIX}.refundPermissionDenied`,
      );
    }

    const parsed = refundInputSchema.safeParse(input);
    if (!parsed.success) {
      return actionError(
        'Provide a valid positive refund amount and reason.',
        `${KEY_PREFIX}.invalidRefundInput`,
      );
    }

    const { invoiceId, paymentId, amountMinor, reason } = parsed.data;
    const { knex } = await createTenantKnex();
    const now = new Date();
    const sanitizedReason = sanitizeSyncDetail(reason, 500);
    const initiatorRef = deriveAlgaPayInitiatorRef(user.user_id);

    let connectionIdToDispatch: string | null = null;
    let errorResult: AlgaPayOperationsActionError | null = null;
    let refundResult: AlgaPayRefundActionResult | null = null;

    await withTransaction(knex, async (trx) => {
      // Lock invoices -> algapay_invoice_delegations in canonical lock order.
      const invoice = await tenantDb(trx, tenant)
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first<{
          invoice_id: string;
          client_id: string;
          invoice_number: string | null;
          currency_code: string | null;
        }>('invoice_id', 'client_id', 'invoice_number', 'currency_code');

      if (!invoice) {
        errorResult = actionError('Invoice not found.', `${KEY_PREFIX}.invoiceNotFound`);
        return;
      }

      const delegation = await algapayTables(trx, tenant)
        .invoiceDelegations()
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first();

      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if (!(await clientScope.permits('client', invoice.client_id))) {
        errorResult = permissionError(
          'Permission denied: you do not have access to this client.',
          `${KEY_PREFIX}.clientScopeDenied`,
        );
        return;
      }

      if (!delegation) {
        errorResult = actionError(
          'This invoice is not delegated to AlgaPay.',
          `${KEY_PREFIX}.notDelegated`,
        );
        return;
      }

      const connection = await algapayTables(trx, tenant)
        .connections()
        .where({ connection_id: delegation.connection_id })
        .first();

      if (
        !connection ||
        !isAlgaPayConnectionUsable(connection) ||
        connection.capabilities?.remote_revoke_pending ||
        connection.capabilities?.writer_fenced
      ) {
        errorResult = actionError(
          'The AlgaPay connection is unavailable for refunds right now.',
          `${KEY_PREFIX}.connectionUnavailable`,
        );
        return;
      }

      if (connection.capabilities?.enabled?.refunds !== true) {
        errorResult = actionError(
          'Refunds are not enabled for this AlgaPay merchant connection.',
          `${KEY_PREFIX}.refundsDisabled`,
        );
        return;
      }

      const granted = connection.grants?.granted;
      if (Array.isArray(granted) && !granted.includes('refunds:write')) {
        errorResult = actionError(
          'The AlgaPay connection does not hold the refunds:write grant.',
          `${KEY_PREFIX}.missingRefundGrant`,
        );
        return;
      }

      const delegationTxns = await algapayTables(trx, tenant)
        .transactionIdentities()
        .where({
          connection_id: delegation.connection_id,
          delegation_id: delegation.delegation_id,
        })
        .select('*');

      const targetPayment = delegationTxns.find((t) => {
        if (t.transaction_kind !== 'payment' || !t.applied_at) return false;
        const meta = asMeta(t.metadata);
        return meta.payment_id === paymentId;
      });

      if (!targetPayment) {
        errorResult = actionError(
          'No settled AlgaPay payment matching that reference was found on this invoice.',
          `${KEY_PREFIX}.paymentNotFound`,
        );
        return;
      }

      const paymentCurrency = (targetPayment.currency_code || '').trim().toUpperCase();
      const invoiceCurrency = (invoice.currency_code || paymentCurrency).trim().toUpperCase();
      if (!paymentCurrency || paymentCurrency !== invoiceCurrency) {
        errorResult = actionError(
          'Payment currency does not match the invoice currency and requires manual review.',
          `${KEY_PREFIX}.currencyMismatch`,
        );
        return;
      }

      const openDispute = await algapayTables(trx, tenant)
        .disputes()
        .where({
          connection_id: delegation.connection_id,
          payment_id: paymentId,
          status: 'opened',
        })
        .first();

      if (openDispute) {
        errorResult = actionError(
          'Cannot refund a payment while an open dispute is active.',
          `${KEY_PREFIX}.openDisputeBlocksRefund`,
        );
        return;
      }

      // Compute remaining refundable balance from settled reversals + pending/in-flight/unreconciled-succeeded refund commands.
      const grossMinor = parseMinorAmount(targetPayment.amount_minor) ?? 0;
      const alreadyReversedMinor = delegationTxns
        .filter(
          (t) =>
            t.original_transaction_id === targetPayment.transaction_id &&
            Boolean(t.applied_at) &&
            REVERSAL_KINDS.has(t.transaction_kind),
        )
        .reduce((acc, t) => acc + (parseMinorAmount(t.amount_minor) ?? 0), 0);

      const reconciledRefunds = buildReconciledRefundIndex(delegationTxns);
      const activeRefundCommands = await algapayTables(trx, tenant)
        .commandOutbox()
        .where({
          connection_id: delegation.connection_id,
          delegation_id: delegation.delegation_id,
          operation: ALGAPAY_OPERATION_REFUND_CREATE,
        })
        .whereIn('status', ['pending', 'in_flight', 'succeeded'])
        .forUpdate();

      const pendingRefundMinor = activeRefundCommands
        .filter((cmd) => {
          if (!isRefundCommandAwaitingIngestion(cmd, reconciledRefunds)) return false;
          const p = asMeta(cmd.payload);
          return (
            p.payment_id === paymentId ||
            p.original_transaction_id === targetPayment.transaction_id
          );
        })
        .reduce((acc, cmd) => acc + (parseMinorAmount(asMeta(cmd.payload).amount as number | string | null) ?? 0), 0);

      const remainingBefore = Math.max(0, grossMinor - alreadyReversedMinor - pendingRefundMinor);
      if (amountMinor > remainingBefore) {
        errorResult = actionError(
          'Refund amount exceeds the remaining refundable balance for this payment.',
          `${KEY_PREFIX}.refundExceedsRemaining`,
        );
        return;
      }

      const idempotencyKey = buildAlgaPayRefundIdempotencyKey(
        delegation.delegation_id,
        paymentId,
        randomUUID(),
      );

      const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
      const { command } = await syncTx.insertCommand(tenant, {
        connectionId: delegation.connection_id,
        delegationId: delegation.delegation_id,
        operation: ALGAPAY_OPERATION_REFUND_CREATE,
        idempotencyKey,
        payload: {
          version: 1,
          invoice_id: invoiceId,
          payment_id: paymentId,
          original_transaction_id: targetPayment.transaction_id,
          amount: amountMinor,
          currency: paymentCurrency,
          reason: sanitizedReason,
          ...(initiatorRef ? { initiator_reference: initiatorRef } : {}),
        },
        nextAttemptAt: now,
      });

      await auditLog(trx, {
        tenant,
        userId: user.user_id,
        operation: 'CREATE',
        tableName: 'algapay_command_outbox',
        recordId: command.command_id,
        changedData: {
          operation: ALGAPAY_OPERATION_REFUND_CREATE,
          amount_minor: amountMinor,
          currency: paymentCurrency,
          payment_id: paymentId,
        },
        details: {
          action: 'algapay.refund_requested',
          invoice_id: invoiceId,
          invoice_number: invoice.invoice_number ?? null,
          payment_id: paymentId,
          original_transaction_id: targetPayment.transaction_id,
          amount_minor: amountMinor,
          currency: paymentCurrency,
          reason: sanitizedReason,
          idempotency_key: idempotencyKey,
          initiator_reference: initiatorRef ?? null,
        },
      });

      connectionIdToDispatch = delegation.connection_id;
      refundResult = {
        commandId: command.command_id,
        idempotencyKey,
        invoiceId,
        paymentId,
        amountMinor,
        currencyCode: paymentCurrency,
        remainingRefundableMinor: Math.max(0, remainingBefore - amountMinor),
      };
    });

    if (errorResult) return errorResult;
    if (!refundResult) {
      return actionError('Refund could not be queued.', `${KEY_PREFIX}.refundFailed`);
    }

    if (connectionIdToDispatch) {
      await bestEffortDispatch(tenant, connectionIdToDispatch);
    }

    return refundResult;
  },
);
