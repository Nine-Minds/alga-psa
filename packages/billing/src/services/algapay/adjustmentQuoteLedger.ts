import type { Knex } from 'knex';
import {
  algapayAdjustmentTables, algapayTables, tenantDb,
  type AlgapayAdjustmentAttemptRow, type AlgapayAdjustmentComponentRow, type AlgapayAdjustmentEffectRow,
} from '@alga-psa/db';
import { retainedCorrectionQuantity, type PriorAdjustmentLine } from '../../lib/invoiceAdjustmentAllocation';
import {
  minor, requireEvidence, sumMinor, type SettlementCommitment, type SettlementSource,
} from './adjustmentQuoteCalculation';

export interface PostedReversal {
  source: SettlementSource;
  paymentId: string;
  transactionId: string;
  allocationId: string;
  amount: number;
  kind: string;
}

export interface RefundCommandEntitlement {
  source: SettlementSource;
  amount: number;
  canAwaitIngestion: boolean;
  legId: string;
  postedReversal?: PostedReversal;
}

function readComponentMoney(component: Pick<AlgapayAdjustmentComponentRow,
  'gross_minor' | 'discounted_base_minor' | 'discount_minor' | 'tax_minor' | 'tax_components'>) {
  const taxes = component.tax_components.map(tax => {
    requireEvidence(tax && typeof tax === 'object', 'Resolve malformed tax on a prior correction.');
    const taxId = tax.taxId ?? tax.tax_id ?? tax.code;
    requireEvidence(typeof taxId === 'string' && taxId.trim(), 'Resolve unidentified tax on a prior correction.');
    return { taxId, amount: minor(tax.amount ?? tax.amount_minor, 'prior tax') };
  });
  requireEvidence(new Set(taxes.map(tax => tax.taxId)).size === taxes.length
    && sumMinor(taxes.map(tax => tax.amount)) === minor(component.tax_minor, 'prior tax'),
  'Reconcile the tax components of a prior adjustment.');
  return {
    gross: minor(component.gross_minor, 'prior line gross'),
    revenue: minor(component.discounted_base_minor, 'prior line base'),
    discount: minor(component.discount_minor, 'prior discount'),
    taxes,
  };
}

function contradictoryReversal(
  attempt: AlgapayAdjustmentAttemptRow, reversals: ReadonlyMap<string, PostedReversal>,
  source: SettlementSource, amount: number,
) {
  const evidence = attempt.outcome_evidence?.contradictory_success as Record<string, unknown> | undefined;
  if (!evidence) return undefined;
  const reversal = reversals.get(String(evidence.reversal_payment_id));
  requireEvidence(reversal && reversal.source === source && reversal.amount === amount &&
    reversal.kind === 'refund' && reversal.transactionId === evidence.transaction_id &&
    reversal.allocationId === evidence.allocation_id, 'Reconcile the contradictory refund with its cash movement.');
  return reversal;
}

/**
 * Whether an entitlement without a successful effect is still committed. A release
 * or a cash payout ends it, unless a successor may already have reached AlgaPay.
 */
export function isEntitlementOutstanding(state: { released: boolean; paid: boolean; cashUncertain: boolean }) {
  return !state.released && (!state.paid || state.cashUncertain);
}

export async function readAdjustmentCommitments(
  trx: Knex.Transaction, tenant: string, invoiceId: string, clientId: string, profileId: string,
  currency: string, sources: readonly SettlementSource[], reversals: ReadonlyMap<string, PostedReversal>,
) {
  const ledger = algapayAdjustmentTables(trx, tenant);
  const db = tenantDb(trx, tenant);
  const commitments: SettlementCommitment[] = [];
  const corrections: PriorAdjustmentLine[] = [];
  const commands = new Map<string, RefundCommandEntitlement>();
  const linkedReversals = new Set<string>();
  const cashTransactions = new Map<string, PostedReversal>();
  const repaymentRefunds = new Set<string>();
  const contradictoryRefunds = new Map<string, PostedReversal>();
  const contradictoryPaymentIds = new Set<string>();
  let availableFutureCredit = 0;
  let consumedCredit = 0;
  const adjustments = await ledger.adjustments().findMany({ source_invoice_id: invoiceId }, { column: 'adjustment_id' });
  for (const adjustment of adjustments) {
    const { adjustment_id, mode } = adjustment;
    const source = sources.find(row => row.connectionId === adjustment.connection_id
      && row.transactionId === adjustment.source_transaction_id && row.paymentId === adjustment.source_payment_id
      && row.allocationId === adjustment.source_allocation_id);
    requireEvidence(source && adjustment.client_id === clientId && adjustment.billing_profile_id === profileId
      && adjustment.currency_code === currency, 'Reconcile an adjustment with inconsistent source ownership.');

    const [legs, effects, attempts, components, allocations] = await Promise.all([
      ledger.legs().findMany({ adjustment_id }), ledger.effects().findMany({ adjustment_id }),
      ledger.attempts().findMany({ adjustment_id }), ledger.components().findMany({ adjustment_id }),
      ledger.componentAllocations().findMany({ adjustment_id }),
    ]);
    const amountOf = (effect: AlgapayAdjustmentEffectRow) => minor(effect.amount_minor, 'financial effect', 1);
    const gross = minor(adjustment.gross_minor, 'adjustment gross', 1);
    const roots = legs.filter(leg => !leg.replaces_leg_id);
    for (const [kind, amount] of [['cash', adjustment.cash_minor], ['credit', adjustment.credit_minor]] as const) {
      const reserved = sumMinor(roots.filter(leg => leg.kind === kind).map(leg => minor(leg.reserved_minor, 'reservation', 1)));
      requireEvidence(reserved === minor(amount, 'original entitlement'), 'Reconcile missing or inconsistent original reservations.');
    }

    const visited = new Set<string>();
    const inactiveRoots = new Set<string>();
    for (const root of roots) {
      const amount = minor(root.reserved_minor, 'reservation', 1);
      let leg = root;
      const chain = new Set<string>();
      while (true) {
        requireEvidence(!visited.has(leg.leg_id), 'Reconcile cyclic adjustment replacements.');
        visited.add(leg.leg_id);
        chain.add(leg.leg_id);
        const replacement = legs.find(row => row.replaces_leg_id === leg.leg_id);
        if (!replacement) break;
        requireEvidence(leg.state === 'replaced' && !effects.some(row => row.leg_id === leg.leg_id && row.effect_kind !== 'consumed_adjustment')
          && minor(replacement.reserved_minor, 'replacement reservation', 1) === amount
          && mode !== 'repayment',
        'Reconcile conflicting financial evidence on a replaced leg.');
        leg = replacement;
      }
      requireEvidence(leg.state !== 'replaced', 'Reconcile a reservation whose replacement is missing.');
      const legEffects = effects.filter(row => row.leg_id === leg.leg_id);
      const cash = legEffects.find(row => row.effect_kind === 'cash_reversal');
      const offsets = effects.filter(row => chain.has(row.leg_id) && row.effect_kind === 'consumed_adjustment');
      requireEvidence(offsets.length <= 1, 'Reconcile duplicate consumed corrections on an entitlement.');
      const [offset] = offsets;
      const chainAttempts = attempts.filter(row => chain.has(row.leg_id));
      const movements = new Map<string, PostedReversal>();
      for (const attempt of chainAttempts) {
        const movement = contradictoryReversal(attempt, reversals, source, amount);
        if (!movement) continue;
        requireEvidence(!contradictoryPaymentIds.has(movement.paymentId),
          'Reconcile duplicate claims on a contradictory refund.');
        movements.set(attempt.attempt_id, movement);
        contradictoryRefunds.set(attempt.attempt_id, movement);
        contradictoryPaymentIds.add(movement.paymentId);
        if (mode === 'repayment') repaymentRefunds.add(movement.paymentId);
      }
      const correctedMovement = offset && movements.get(offset.attempt_id);
      const issuance = legEffects.find(row => row.effect_kind === 'credit_issuance');
      const success = cash ?? issuance;
      requireEvidence(!legEffects.some(row => row.effect_kind === 'credit_application') || issuance,
        'Reconcile a credit application without its original issuance.');
      requireEvidence(!(cash && issuance)
        && (!success || (leg.state !== 'failed' && amountOf(success) === amount))
        && (leg.state !== 'succeeded' || success)
        && (!cash || leg.kind === 'cash') && (!issuance || leg.kind === 'credit'),
      'Reconcile a leg with incomplete or inconsistent financial effects.');

      if (cash) {
        const reversal = reversals.get(cash.reversal_payment_id ?? '');
        requireEvidence(reversal && reversal.source === source && reversal.amount === amount && reversal.kind === 'refund'
          && !linkedReversals.has(reversal.paymentId),
        'Reconcile a posted cash effect with its original settlement and reversal.');
        requireEvidence(cash.transaction_id && !cashTransactions.has(cash.transaction_id),
          'Reconcile the billing transaction linked to the cash effect.');
        linkedReversals.add(reversal.paymentId);
        cashTransactions.set(cash.transaction_id, reversal);
      }
      requireEvidence(mode === 'repayment' ? !offset
        : cash ? offset && (offset.attempt_id === cash.attempt_id || correctedMovement) && amountOf(offset) === amount
          : !offset || (correctedMovement && !issuance && amountOf(offset) === amount),
      'Reconcile a cash reversal with its immediate price correction.');
      if (offset) {
        const [applied, transaction] = await Promise.all([
          db.table('credit_allocations').where({
            allocation_id: offset.credit_allocation_id, transaction_id: offset.transaction_id, invoice_id: invoiceId,
          }).first(),
          db.table('transactions').where({ transaction_id: offset.transaction_id }).first(),
        ]);
        requireEvidence(applied && applied.billing_profile_id === profileId
          && minor(applied.amount, 'consumed correction', 1) === amount
          && transaction?.invoice_id === invoiceId && transaction.client_id === clientId
          && transaction.currency_code === currency && transaction.status === 'completed'
          && minor(transaction.amount, 'consumed correction transaction', -amount) === -amount,
        'Reconcile the consumed price correction with its invoice allocation.');
        consumedCredit = sumMinor([consumedCredit, amount]);
      }
      if (issuance) {
        const [tracking, note, transaction] = await Promise.all([
          db.table('credit_tracking').where({ credit_id: issuance.credit_tracking_id }).first(),
          db.table('invoices').where({ invoice_id: issuance.credit_note_invoice_id }).first(),
          db.table('transactions').where({ transaction_id: issuance.transaction_id }).first(),
        ]);
        requireEvidence(tracking?.transaction_id === issuance.transaction_id && tracking.client_id === clientId
          && tracking.billing_profile_id === profileId && tracking.currency_code === currency
          && tracking.refund_origin_leg_id === leg.leg_id && minor(tracking.amount, 'issued credit', 1) === amount
          && note?.client_id === clientId && note.billing_profile_id === profileId && note.currency_code === currency
          && note.refund_origin_leg_id === leg.leg_id && note.invoice_type === 'credit_note' && note.finalized_at
          && note.status !== 'void' && note.status !== 'cancelled'
          && minor(note.total_amount, 'credit note', -amount) === -amount
          && transaction?.invoice_id === note.invoice_id && transaction.client_id === clientId
          && transaction.currency_code === currency && transaction.billing_profile_id === profileId
          && transaction.refund_origin_leg_id === leg.leg_id && transaction.status === 'completed'
          && minor(transaction.amount, 'credit transaction', 1) === amount,
        'Reconcile the issued credit with its original note and tracking balance.');
        const remaining = minor(tracking.remaining_amount, 'available credit');
        requireEvidence(remaining <= amount && !tracking.is_expired, 'Reconcile the remaining refund-derived credit.');
        availableFutureCredit = sumMinor([availableFutureCredit, remaining]);
      }
      const legAttempts = chainAttempts.filter(row => row.leg_id === leg.leg_id);
      const latestNumber = Math.max(0, ...legAttempts.map(row => row.attempt_number));
      const latest = legAttempts.find(row => row.attempt_number === latestNumber);
      const released = Boolean(latest?.outcome_evidence?.release);
      const paid = movements.size > 0;
      // A possibly transmitted successor remains exposure in addition to the
      // cash already returned. Credit leases carry no external cash exposure.
      const cashUncertain = leg.kind === 'cash' && (latest?.state === 'unknown' || latest?.state === 'processing');
      if (!success && released && !paid) inactiveRoots.add(root.leg_id);
      for (const attempt of chainAttempts) {
        if (!attempt.command_id) continue;
        requireEvidence(legs.some(row => row.leg_id === attempt.leg_id && row.kind === 'cash'),
          'Reconcile a refund command attached to a credit leg.');
        commands.set(attempt.command_id, {
          source, amount, legId: attempt.leg_id,
          canAwaitIngestion: !success && attempt === latest && attempt.state !== 'failed',
          postedReversal: cash?.attempt_id === attempt.attempt_id
            ? reversals.get(cash.reversal_payment_id ?? '') : movements.get(attempt.attempt_id),
        });
      }
      if (success || isEntitlementOutstanding({ released, paid, cashUncertain })) commitments.push({
        id: success?.effect_id ?? leg.leg_id, source, amount, restoresReceivable: mode === 'repayment',
        kind: cash ? 'reversal' : issuance ? 'issued_credit' : 'reservation',
      });
    }
    requireEvidence(visited.size === legs.length, 'Reconcile orphaned adjustment reservations.');
    requireEvidence(attempts.every(attempt => visited.has(attempt.leg_id)), 'Reconcile an unowned refund attempt.');

    const rootIds = new Set(roots.map(root => root.leg_id));
    const prior: PriorAdjustmentLine[] = components.map(component => {
      const money = readComponentMoney(component);
      const parts = allocations.filter(row => row.component_id === component.component_id && rootIds.has(row.leg_id))
        .map(readComponentMoney);
      requireEvidence(sumMinor(parts.map(row => row.gross)) === money.gross
        && sumMinor(parts.map(row => row.revenue)) === money.revenue
        && sumMinor(parts.map(row => row.discount)) === money.discount,
      'Reconcile prior per-leg amounts with their original adjustment component.');
      const partTaxes = parts.flatMap(row => row.taxes);
      requireEvidence(partTaxes.every(tax => money.taxes.some(componentTax => componentTax.taxId === tax.taxId))
        && money.taxes.every(tax => sumMinor(partTaxes.filter(part => part.taxId === tax.taxId)
          .map(part => part.amount)) === tax.amount),
      'Reconcile prior per-leg tax with its original adjustment component.');
      return { lineId: component.source_item_id, currency, quantity: String(component.quantity), ...money };
    });
    requireEvidence(sumMinor(prior.map(line => line.gross)) === (mode === 'repayment' ? 0 : gross)
      && sumMinor(prior.map(line => line.revenue)) === minor(adjustment.discounted_base_minor, 'prior base')
      && sumMinor(prior.map(line => line.discount)) === minor(adjustment.discount_minor, 'prior discount')
      && sumMinor(prior.flatMap(line => line.taxes.map(tax => tax.amount))) === minor(adjustment.tax_minor, 'prior tax'),
    'Resolve missing or inconsistent original line components on a prior adjustment.');
    requireEvidence(mode === 'repayment' ? !allocations.length : roots.every(root =>
      sumMinor(allocations.filter(row => row.leg_id === root.leg_id).map(row => minor(row.gross_minor, 'prior leg gross')))
        === minor(root.reserved_minor, 'reservation', 1)),
    'Reconcile incomplete original component allocations.');
    for (const [index, line] of prior.entries()) {
      if (!inactiveRoots.size) {
        corrections.push(line);
        continue;
      }
      const parts = allocations.filter(row => row.component_id === components[index].component_id &&
        rootIds.has(row.leg_id) && !inactiveRoots.has(row.leg_id)).map(readComponentMoney);
      const remainingGross = sumMinor(parts.map(part => part.gross));
      const remainingDiscount = sumMinor(parts.map(part => part.discount));
      if (!remainingGross && !remainingDiscount) {
        // A zero-value quantity selection has no per-leg allocation row.
        if (!line.gross && !line.discount && inactiveRoots.size < roots.length) corrections.push(line);
        continue;
      }
      corrections.push({
        ...line,
        quantity: retainedCorrectionQuantity(line, remainingGross, remainingDiscount),
        gross: remainingGross,
        revenue: sumMinor(parts.map(part => part.revenue)),
        discount: remainingDiscount,
        taxes: line.taxes.map(tax => ({
          ...tax, amount: sumMinor(parts.flatMap(part => part.taxes.filter(row => row.taxId === tax.taxId).map(row => row.amount))),
        })),
      });
    }
  }
  for (const reversal of reversals.values()) {
    if (!linkedReversals.has(reversal.paymentId)) {
      // An unlinked refund uses invoice compensation capacity even when its
      // historical posting only reverses the payment.
      commitments.push({
        id: reversal.paymentId, source: reversal.source, amount: reversal.amount, kind: 'reversal',
        restoresReceivable: reversal.kind === 'payment_return' || reversal.kind === 'dispute_lost' || repaymentRefunds.has(reversal.paymentId),
      });
    }
  }
  return {
    commitments, corrections, commands, linkedReversals, cashTransactions,
    consumedCredit, availableFutureCredit, contradictoryRefunds,
  };
}

/** Read under the invoice lock. Posted cash effects are the source of the protected principal. */
export async function readOutstandingRepaymentAmount(trx: Knex.Transaction, tenant: string, invoiceId: string): Promise<number> {
  const delegation = await algapayTables(trx, tenant).invoiceDelegations()
    .where({ invoice_id: invoiceId }).first('coordination_state');
  const outstanding = delegation?.coordination_state?.repayment_outstanding_minor;
  if (outstanding !== undefined) return outstanding;
  // A hold posted before this field was introduced has only reversal effects.
  const db = tenantDb(trx, tenant);
  const effects = db.table('algapay_adjustment_effects as effect');
  db.tenantJoin(effects, 'algapay_adjustments as adjustment', 'adjustment.adjustment_id', 'effect.adjustment_id');
  const sum = await effects
    .where('adjustment.source_invoice_id', invoiceId)
    .where('adjustment.mode', 'repayment')
    .where('effect.effect_kind', 'cash_reversal')
    .sum('effect.amount_minor as total')
    .first();
  return Number(sum?.total ?? 0);
}
