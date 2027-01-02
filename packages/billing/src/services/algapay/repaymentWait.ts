import { algapayAdjustmentTables, algapayTables, type AlgapayConnectionRow, type AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import type { Knex } from 'knex';
import { hasConfirmedRefundFailure } from './repaymentRefundState';
import {
  REPAYMENT_CLOSE_NOT_PERMITTED, REPAYMENT_CLOSING_REQUEST, REPAYMENT_LEGACY_WITHDRAWAL_REQUIRED,
  REPAYMENT_RELEASE_UNRESOLVED, REPAYMENT_REQUEST_MISMATCH, REPAYMENT_WAITING_ACTIVE_PAYMENT,
} from './repaymentRequestClosure';
import { isAlgaPayConnectionUsable } from './types';

/**
 * Why a repayment refund has not been sent, derived from the outbox command,
 * attempt and adjustment. Only these fixed reasons reach staff; stored codes and
 * provider text never do.
 */
export type AlgaPayRepaymentWaitReason =
  | 'queued' | 'closing_request' | 'active_payment' | 'request_mismatch' | 'close_not_permitted'
  | 'connection_unavailable' | 'refund_failed' | 'needs_review';

export interface AlgaPayRepaymentWait {
  amountMinor: number;
  reason: AlgaPayRepaymentWaitReason;
  waitingSince: string;
  nextCheckAt: string | null;
  needsAttention: boolean;
}

const REASON_BY_CODE: Record<string, AlgaPayRepaymentWaitReason> = {
  [REPAYMENT_CLOSING_REQUEST]: 'closing_request',
  [REPAYMENT_LEGACY_WITHDRAWAL_REQUIRED]: 'closing_request',
  [REPAYMENT_WAITING_ACTIVE_PAYMENT]: 'active_payment',
  [REPAYMENT_REQUEST_MISMATCH]: 'request_mismatch',
  [REPAYMENT_CLOSE_NOT_PERMITTED]: 'close_not_permitted',
  [REPAYMENT_RELEASE_UNRESOLVED]: 'needs_review',
  missing_grant: 'close_not_permitted',
};

/** Failures that clear when AlgaPay can be reached again. */
const TRANSIENT_CODES = new Set([
  'transport_error', 'transport_timeout', 'internal_error', 'service_unavailable', 'rate_limited', 'offline',
]);
/** The connection itself has to be fixed by staff. */
const CONNECTION_CODES = new Set([
  'capability_disabled', 'connection_unusable', 'connection_revoked', 'remote_revoke_pending',
  'stale_writer_generation', 'transfer_reconciliation_pending', 'credentials_rejected',
]);

const ATTENTION_REASONS = new Set<AlgaPayRepaymentWaitReason>([
  'request_mismatch', 'close_not_permitted', 'refund_failed', 'needs_review',
]);

export function mapRepaymentWaitReason(
  command: { status: string; last_error_code: string | null },
  connection: Pick<AlgapayConnectionRow, 'status' | 'capabilities' | 'revoked_at'> | null | undefined,
): Pick<AlgaPayRepaymentWait, 'reason' | 'needsAttention'> {
  // A parked or cancelled command will not run again without staff.
  if (command.status !== 'pending' && command.status !== 'in_flight') {
    return { reason: 'needs_review', needsAttention: true };
  }
  if (!connection || !isAlgaPayConnectionUsable(connection as AlgapayConnectionRow)) {
    return { reason: 'connection_unavailable', needsAttention: connection?.status !== 'offline' };
  }
  const code = command.last_error_code ?? '';
  if (TRANSIENT_CODES.has(code)) return { reason: 'connection_unavailable', needsAttention: false };
  if (CONNECTION_CODES.has(code)) return { reason: 'connection_unavailable', needsAttention: true };
  const reason = Object.hasOwn(REASON_BY_CODE, code) ? REASON_BY_CODE[code] : 'queued';
  return { reason, needsAttention: ATTENTION_REASONS.has(reason) };
}

/** Waits for one delegated invoice, oldest first. The caller has already authorized the client. */
export async function readRepaymentWaits(
  conn: Knex | Knex.Transaction,
  tenant: string,
  delegation: Pick<AlgapayInvoiceDelegationRow,
    'connection_id' | 'delegation_id' | 'invoice_id' | 'coordination_state'>,
  clientId: string,
): Promise<Array<AlgaPayRepaymentWait & { adjustmentId: string }>> {
  const ledger = algapayAdjustmentTables(conn, tenant);
  const tables = algapayTables(conn, tenant);
  const adjustments = await ledger.adjustments().findMany({
    source_invoice_id: delegation.invoice_id, connection_id: delegation.connection_id,
    client_id: clientId, mode: 'repayment',
  }, { column: 'created_at' });
  if (!adjustments.length) return [];

  const connection = await tables.connections().where({ connection_id: delegation.connection_id }).first();
  const waits: Array<AlgaPayRepaymentWait & { adjustmentId: string }> = [];
  for (const [index, { adjustment_id: adjustmentId }] of adjustments.entries()) {
    const leg = await ledger.legs().findOne({ adjustment_id: adjustmentId, kind: 'cash' });
    const attempt = leg && await ledger.attempts().latest(adjustmentId, leg.leg_id);
    if (!leg || !attempt?.command_id) continue;
    const base = { adjustmentId, amountMinor: Number(leg.reserved_minor) };

    if (leg.state === 'failed') {
      // A failure matters while the invoice is still held and no later refund replaced it.
      // One that AlgaPay later reported as paid is no longer a failure to show.
      if (index === adjustments.length - 1 && delegation.coordination_state?.repayment_hold_adjustment_id &&
          !attempt.outcome_evidence?.contradictory_success &&
          await hasConfirmedRefundFailure(conn, tenant, adjustmentId)) {
        waits.push({
          ...base, reason: 'refund_failed', needsAttention: true,
          waitingSince: new Date(attempt.resolved_at!).toISOString(), nextCheckAt: null,
        });
      }
      continue;
    }
    if (leg.state === 'succeeded' || leg.state === 'replaced') continue;

    const command = await tables.commandOutbox().where({
      command_id: attempt.command_id, connection_id: delegation.connection_id,
      delegation_id: delegation.delegation_id,
    }).first();
    // A stored acknowledgment means the refund was sent.
    if (!command || command.payload?.remote_transaction_id) continue;
    waits.push({
      ...base,
      ...mapRepaymentWaitReason(command, connection),
      waitingSince: new Date(command.created_at).toISOString(),
      nextCheckAt: command.status === 'pending' && command.next_attempt_at
        ? new Date(command.next_attempt_at).toISOString() : null,
    });
  }
  return waits;
}

/** The wait shown on the invoice: one that needs staff first, otherwise the oldest. */
export function pickRepaymentWait(
  waits: ReadonlyArray<AlgaPayRepaymentWait & { adjustmentId: string }>,
): AlgaPayRepaymentWait | null {
  const chosen = waits.find(wait => wait.needsAttention) ?? waits[0];
  if (!chosen) return null;
  const { adjustmentId: _adjustmentId, ...wait } = chosen;
  return wait;
}
