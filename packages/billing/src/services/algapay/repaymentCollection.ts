import type { Knex } from 'knex';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { algapayAdjustmentTables, algapayTables } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { z } from 'zod';
import { hasUnresolvedDirectCollection } from '../directCollectionState';
import { isAlgaPayAdjustmentAdmissionEnabled, readAlgaPayAdjustmentInvoice, resolveAlgaPayAdjustmentPermissions } from './adjustmentAuthorization';
import { hasUnresolvedOutsideSettlementMismatch, readPostedAlgaPayAmount } from './delegationMutationGuard';
import { hasOpenAlgaPayCollectionMutation } from './hostedLinkResolver';
import { isAlgaPayCollectibleInvoice } from './publishPolicy';
import { createKnexAlgaPaySyncTx, lockAlgaPayConnectionSync } from './syncStore';
import { isAlgaPayConnectionUsable } from './types';
import { ALGAPAY_REPAYMENT_RELEASE, repaymentReleaseKey } from './repaymentReleaseHandler';
import { hasConfirmedRefundFailure, hasUnresolvedRepaymentRefund } from './repaymentRefundState';

const releaseInput = z.object({
  adjustmentId: z.string().uuid(),
  expectedRevision: z.number().int().positive(),
}).strict();

export type RepaymentReleaseResult =
  | { status: 'queued' | 'released'; commandId: string }
  | { status: 'unavailable' | 'stale' | 'reconciliation_required' }
  | {
      status: 'unsupported';
      reason: 'fresh_manual_request_contract_required';
      amountMinor: number;
      currency: string;
      revision: number;
    };

/** Internal staff boundary. The outbox verifies the terminal request before publishing its replacement. */
export async function releaseAlgaPayRepayment(
  conn: Knex, user: IUserWithRoles, tenant: string, input: z.input<typeof releaseInput>,
): Promise<RepaymentReleaseResult> {
  const requested = releaseInput.safeParse(input);
  if (!requested.success || !await isAlgaPayAdjustmentAdmissionEnabled(user, tenant)) {
    return { status: 'unavailable' };
  }

  return conn.transaction(async trx => {
    const { adjustmentId, expectedRevision } = requested.data;
    const ledger = algapayAdjustmentTables(trx, tenant);
    const adjustment = await ledger.adjustments().findOne({ adjustment_id: adjustmentId });
    if (adjustment?.mode !== 'repayment') return { status: 'unavailable' };

    // Same order as refund submission and inbound posting: sync lock,
    // invoice, delegation, then reservations.
    await lockAlgaPayConnectionSync(trx, tenant, adjustment.connection_id);
    const tx = createKnexAlgaPaySyncTx(trx);
    const invoice = await tx.getLiveInvoiceState(tenant, adjustment.source_invoice_id);
    if (!invoice) return { status: 'unavailable' };
    if (!(await resolveAlgaPayAdjustmentPermissions(trx, user, tenant)).includes('repayment')) {
      return { status: 'unavailable' };
    }
    const scope = await createClientScopeContext(trx, tenant, user);
    const scopedInvoice = await readAlgaPayAdjustmentInvoice(trx, tenant, scope, invoice.invoice_id);
    if (!scopedInvoice || scopedInvoice.client_id !== adjustment.client_id ||
        scopedInvoice.billing_profile_id !== adjustment.billing_profile_id ||
        scopedInvoice.currency_code !== adjustment.currency_code) {
      return { status: 'unavailable' };
    }
    const delegation = await algapayTables(trx, tenant).invoiceDelegations()
      .where({ invoice_id: invoice.invoice_id, connection_id: adjustment.connection_id }).forUpdate().first();
    const coord = delegation?.coordination_state;
    if (!delegation) return { status: 'unavailable' };
    const tables = algapayTables(trx, tenant);
    const releases = await tables.commandOutbox().where({
      connection_id: delegation.connection_id, delegation_id: delegation.delegation_id,
      operation: ALGAPAY_REPAYMENT_RELEASE,
    });
    const priorIds = new Set(releases.map(row => row.payload?.previous_command_id));
    const latest = releases.find(row => row.payload?.adjustment_id === adjustmentId && !priorIds.has(row.command_id));
    const attached = releases.find(row => row.command_id === coord?.repayment_release_command_id);
    if (!coord?.repayment_hold_adjustment_id && attached?.payload?.adjustment_id === adjustmentId &&
        attached.payload.revision === expectedRevision) {
      return { status: 'released', commandId: attached.command_id };
    }
    const unresolved = releases.find(row => row.status === 'pending' || row.status === 'in_flight' ||
      ((row.status === 'failed' || row.status === 'cancelled') && row.payload?.body && !row.payload.issuance_resolution));
    if (unresolved) {
      if (unresolved.payload?.adjustment_id !== adjustmentId ||
          (unresolved.payload.revision !== expectedRevision && delegation.revision !== expectedRevision)) {
        return { status: 'reconciliation_required' };
      }
      if (unresolved.status === 'failed' || unresolved.status === 'cancelled') {
        // Resume cleanup or replay under the original key and frozen body.
        const resumed = await tx.updateCommand(tenant, delegation.connection_id, unresolved.command_id, {
          status: 'pending', next_attempt_at: new Date(), last_error_code: null,
        });
        return resumed?.status === 'pending'
          ? { status: 'queued', commandId: unresolved.command_id } : { status: 'reconciliation_required' };
      }
      return { status: 'queued', commandId: unresolved.command_id };
    }
    if (!coord?.repayment_hold_adjustment_id || !isAlgaPayCollectibleInvoice(invoice)) return { status: 'unavailable' };
    if (coord.repayment_hold_adjustment_id !== adjustmentId || delegation.revision !== expectedRevision) {
      return { status: 'stale' };
    }

    const cash = await ledger.effects().findOne({ adjustment_id: adjustmentId, effect_kind: 'cash_reversal' });
    const amountMinor = invoice.balance_due;
    if (await hasUnresolvedRepaymentRefund(trx, tenant, invoice.invoice_id)) {
      return { status: 'reconciliation_required' };
    }

    // Either the refund posted in full, or AlgaPay confirmed that it failed.
    const resolved = cash ? Number(cash.amount_minor) === Number(adjustment.cash_minor)
      : await hasConfirmedRefundFailure(trx, tenant, adjustmentId);
    if (!resolved || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      return { status: 'unavailable' };
    }

    const key = { connection_id: delegation.connection_id, delegation_id: delegation.delegation_id };
    const reservations = await tables.attemptReservations().where(key)
      .whereIn('status', ['reserved', 'confirmed']).forUpdate();
    const processing = await tables.transactionIdentities().where({
      ...key, transaction_kind: 'payment_processing',
    }).first('transaction_id');
    const posted = coord.repayment_manual_request_revision
      ? await readPostedAlgaPayAmount(trx, tenant, invoice.invoice_id)
      : Number((await tables.transactionIdentities().where({ ...key, transaction_kind: 'payment' })
        .whereNotNull('applied_at').sum<{ total: string | null }[]>('amount_minor as total').first())?.total ?? 0);
    const remote = coord.repayment_remote_status;
    const connection = await tx.findById(tenant, delegation.connection_id);
    const discrepancy = await tables.reconciliationDiscrepancies().where({
      ...key, status: 'open',
    }).first('discrepancy_id');
    if (!isAlgaPayConnectionUsable(connection) || connection?.capabilities?.sync?.repair_required ||
        discrepancy || reservations.length || processing || coord.pending_payment || coord.active_dispute ||
        coord.reconciliation_required || hasUnresolvedOutsideSettlementMismatch(coord) ||
        !delegation.remote_request_id || !remote || remote.adjustment_id !== adjustmentId ||
        remote.revision !== delegation.revision || remote.state !== delegation.state ||
        remote.currency !== adjustment.currency_code || remote.active_attempt_id ||
        !['paid', 'withdrawn'].includes(remote.state) || remote.amount_remaining !== 0 ||
        remote.amount_paid !== posted ||
        await hasUnresolvedDirectCollection(trx, tenant, invoice.invoice_id, { includeReplaced: true }) ||
        await hasOpenAlgaPayCollectionMutation(trx, tenant, delegation)) {
      return { status: 'reconciliation_required' };
    }

    if (!['payment_requests:read', 'payment_requests:write'].every(grant =>
      connection?.grants?.granted?.includes(grant))) {
      return { status: 'unsupported', reason: 'fresh_manual_request_contract_required',
        amountMinor, currency: adjustment.currency_code, revision: delegation.revision };
    }
    if (latest?.last_error_code === 'repayment_replacement_unsupported' &&
        latest.payload?.revision === expectedRevision && latest.payload.amount === amountMinor &&
        latest.payload.reconciled_at === (coord.last_reconciled_at ?? null)) {
      return { status: 'unsupported', reason: 'fresh_manual_request_contract_required',
        amountMinor, currency: adjustment.currency_code, revision: delegation.revision };
    }

    const { command } = await tx.insertCommand(tenant, {
      connectionId: delegation.connection_id,
      delegationId: delegation.delegation_id,
      operation: ALGAPAY_REPAYMENT_RELEASE,
      idempotencyKey: repaymentReleaseKey(adjustmentId, latest?.command_id),
      payload: {
        adjustment_id: adjustmentId, invoice_id: invoice.invoice_id, actor_user_id: user.user_id,
        request_id: delegation.remote_request_id, revision: delegation.revision,
        amount: amountMinor, currency: adjustment.currency_code,
        state: remote.state, amount_paid: remote.amount_paid,
        ...(latest ? { previous_command_id: latest.command_id } : {}),
        reconciled_at: coord.last_reconciled_at ?? null,
      },
    });
    return command.status === 'pending' || command.status === 'in_flight'
      ? { status: 'queued', commandId: command.command_id } : { status: 'reconciliation_required' };
  });
}
