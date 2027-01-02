import { randomUUID } from 'node:crypto';
import {
  algapayAdjustmentTables, algapayTables, tenantDb,
  type AlgapayAdjustmentAttemptRow, type AlgapayAdjustmentEffectRow, type AlgapayAdjustmentLegRow,
  type AlgapayAdjustmentRow,
} from '@alga-psa/db';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { type AdjustmentRetryInput } from './adjustmentActionInput';
import { recordAdjustmentNotices } from './adjustmentNoticeIntents';
import {
  authorizeAlgaPayAdjustmentOperation, hasAlgaPayAdjustmentScope, isAlgaPayAdjustmentAdmissionEnabled,
  isAlgaPayAdjustmentStaff, readAlgaPayAdjustmentInvoice, readCurrentAlgaPayAdjustmentStaff,
  resolveAlgaPayAdjustmentPermissions,
} from './adjustmentAuthorization';
import { inspectAlgaPayRetryCapacity } from './adjustmentQuote';
import { minor, sumMinor } from './adjustmentQuoteCalculation';
import { cashEligibilityError, cashRefundPayload } from './adjustmentQuoteForInput';
import { algaPayPaymentDisplayReference } from './paymentDisplayReference';
import { ALGAPAY_OPERATION_REFUND_CREATE } from './refundHandlers';
import { pickRepaymentWait, readRepaymentWaits } from './repaymentWait';
import { createKnexAlgaPaySyncTx, lockAlgaPayConnectionSync } from './syncStore';

export type AdjustmentOutcome = 'pending' | 'partially_complete' | 'complete' | 'failed_action_required';

export function deriveAdjustmentOutcome(
  legs: readonly AlgapayAdjustmentLegRow[], effects: readonly AlgapayAdjustmentEffectRow[],
  adjustment: Pick<AlgapayAdjustmentRow, 'mode' | 'gross_minor'>,
): AdjustmentOutcome {
  const required = legs.filter(leg => leg.state !== 'replaced');
  const allEntitlements = sumMinor(required.map(leg => minor(leg.reserved_minor, 'entitlement', 1))) ===
    minor(adjustment.gross_minor, 'adjustment gross', 1);
  const fulfilled = required.filter(leg => {
    const hasEffect = (kind: AlgapayAdjustmentEffectRow['effect_kind']) => effects.some(effect =>
      effect.leg_id === leg.leg_id && effect.effect_kind === kind &&
      minor(effect.amount_minor, 'financial effect', 1) === minor(leg.reserved_minor, 'entitlement', 1));
    return leg.state === 'succeeded' && (leg.kind === 'credit' ? hasEffect('credit_issuance') :
      hasEffect('cash_reversal') && (adjustment.mode === 'repayment' || hasEffect('consumed_adjustment')));
  });
  if (fulfilled.length) return allEntitlements && fulfilled.length === required.length ? 'complete' : 'partially_complete';
  return allEntitlements && required.every(leg => leg.state === 'failed') ? 'failed_action_required' : 'pending';
}

function safeFailure(attempt: AlgapayAdjustmentAttemptRow) {
  if (attempt.state !== 'failed' || attempt.outcome_evidence?.status !== 'failed' || !attempt.resolved_at) return null;
  if (attempt.command_id && attempt.failure_code === 'refund_failed' && attempt.remote_ref &&
      attempt.outcome_evidence.refund_id === attempt.remote_ref && attempt.outcome_evidence.transaction_id) {
    return 'refund_failed' as const;
  }
  if (!attempt.command_id && attempt.failure_code === 'credit_issuance_failed' &&
      attempt.outcome_evidence.kind === 'local_rollback') return 'credit_issuance_failed' as const;
  return null;
}

function retryable(leg: AlgapayAdjustmentLegRow, attempt: AlgapayAdjustmentAttemptRow | undefined, effects: AlgapayAdjustmentEffectRow[]) {
  const expectedFailure = leg.kind === 'cash' ? 'refund_failed' : 'credit_issuance_failed';
  return leg.state === 'failed' && attempt && safeFailure(attempt) === expectedFailure &&
    !effects.some(effect => effect.leg_id === leg.leg_id);
}

export async function readAlgaPayAdjustment(
  knex: Knex, tenant: string, user: IUserWithRoles,
  locator: string | { invoiceId: string; submissionKey: string; transactionReference?: string }, admissionEnabled: boolean,
) {
  return knex.transaction(async trx => {
    const ledger = algapayAdjustmentTables(trx, tenant);
    const principal = await readCurrentAlgaPayAdjustmentStaff(trx, user, tenant);
    if (!principal) return null;
    const modes = await resolveAlgaPayAdjustmentPermissions(trx, principal, tenant);
    if (!modes.length) return null;
    const adjustment = await ledger.adjustments().findOne(typeof locator === 'string'
      ? { adjustment_id: locator }
      : {
          source_invoice_id: locator.invoiceId,
          submission_key: locator.submissionKey,
          actor_user_id: principal.user_id,
          ...(locator.transactionReference ? { source_transaction_id: locator.transactionReference } : {}),
        });
    if (!adjustment || !await hasAlgaPayAdjustmentScope(trx, principal, tenant, adjustment)) return null;
    const adjustmentId = adjustment.adjustment_id;
    const ids = { adjustment_id: adjustmentId };
    const [legs, attempts, effects] = await Promise.all([
      ledger.legs().findMany(ids, { column: 'kind' }),
      ledger.attempts().findMany(ids, { column: 'attempt_number' }),
      ledger.effects().findMany(ids, { column: 'posted_at' }),
    ]);

    if (!legs.some(leg => modes.includes(leg.kind === 'cash' ? 'refund' : 'credit'))) return null;

    const applicationIds = effects.flatMap(effect =>
      effect.effect_kind === 'credit_application' && effect.credit_allocation_id ? [effect.credit_allocation_id] : []);
    const applicationInvoices = new Map<string, string>();
    if (applicationIds.length) {
      const scope = await createClientScopeContext(trx, tenant, principal);
      const allocations = await tenantDb(trx, tenant).table('credit_allocations')
        .whereIn('allocation_id', applicationIds).select('allocation_id', 'invoice_id');
      for (const { allocation_id, invoice_id } of allocations) {
        const target = await readAlgaPayAdjustmentInvoice(trx, tenant, scope, invoice_id);
        if (target?.client_id === adjustment.client_id && target.billing_profile_id === adjustment.billing_profile_id
          && target.currency_code === adjustment.currency_code) {
          applicationInvoices.set(allocation_id, invoice_id);
        }
      }
    }

    const delegation = adjustment.mode === 'repayment'
      ? await algapayTables(trx, tenant).invoiceDelegations().where({
        invoice_id: adjustment.source_invoice_id, connection_id: adjustment.connection_id,
      }).first()
      : undefined;
    const repaymentWait = pickRepaymentWait(delegation
      ? (await readRepaymentWaits(trx, tenant, delegation, adjustment.client_id))
        .filter(wait => wait.adjustmentId === adjustmentId)
      : []);

    return {
      kind: 'adjustment' as const,
      adjustmentId,
      mode: adjustment.mode,
      createdAt: adjustment.created_at.toISOString(),
      paymentDisplayReference: algaPayPaymentDisplayReference(adjustment.connection_id, adjustment.source_transaction_id),
      source: {
        invoiceId: adjustment.source_invoice_id,
        paymentId: adjustment.source_payment_id,
        allocationId: adjustment.source_allocation_id,
        transactionId: adjustment.source_transaction_id,
        connectionId: adjustment.connection_id,
        clientId: adjustment.client_id,
        billingProfileId: adjustment.billing_profile_id,
      },
      currency: adjustment.currency_code,
      gross: minor(adjustment.gross_minor, 'gross'),
      cash: minor(adjustment.cash_minor, 'cash'),
      futureCredit: minor(adjustment.credit_minor, 'future credit'),
      outcome: deriveAdjustmentOutcome(legs, effects, adjustment),
      legs: legs.map(leg => {
        const history = attempts.filter(attempt => attempt.leg_id === leg.leg_id);
        const latest = history.at(-1);
        const canRetry = admissionEnabled && modes.includes(leg.kind === 'cash' ? 'refund' : 'credit') &&
          retryable(leg, latest, effects);
        return {
          legId: leg.leg_id, replacesLegId: leg.replaces_leg_id, kind: leg.kind, state: leg.state, amount: minor(leg.reserved_minor, 'entitlement', 1),
          retry: canRetry && latest ? { failedAttemptId: latest.attempt_id } : null,
          repaymentWait: leg.kind === 'cash' ? repaymentWait : null,
          attempts: history.map(attempt => ({
            attemptId: attempt.attempt_id, attemptNumber: attempt.attempt_number,
            supersedesAttemptNumber: attempt.supersedes_attempt_number, state: attempt.state, failureCode: safeFailure(attempt),
            createdAt: attempt.created_at.toISOString(), updatedAt: attempt.updated_at.toISOString(),
            resolvedAt: attempt.resolved_at?.toISOString() ?? null,
          })),
          effects: effects.filter(effect => effect.leg_id === leg.leg_id).map(effect => ({
            effectId: effect.effect_id, kind: effect.effect_kind, attemptId: effect.attempt_id,
            transactionId: effect.transaction_id, reversalPaymentId: effect.reversal_payment_id,
            creditNoteInvoiceId: effect.credit_note_invoice_id, creditTrackingId: effect.credit_tracking_id,
            creditAllocationId: effect.credit_allocation_id,
            applicationInvoiceId: effect.credit_allocation_id ? applicationInvoices.get(effect.credit_allocation_id) ?? null : null,
            amount: minor(effect.amount_minor, 'effect amount', 1),
            postedAt: effect.posted_at.toISOString(),
          })),
        };
      }),
    };
  }, { isolationLevel: 'repeatable read', readOnly: true });
}

type RecoveryRejection = 'permission_denied' | 'stale_attempt' | 'ineligible' | 'over_limit' | 'source_unavailable';
class RecoveryRejected extends Error {
  constructor(readonly code: RecoveryRejection) {
    super(code);
  }
}

type RejectedRecovery = { kind: 'rejected'; code: RecoveryRejection | 'disabled' };
type AcceptedRetry = {
  kind: 'retry_accepted'; adjustmentId: string; legId: string; attemptId: string; attemptNumber: number;
};
type AcceptedConversion = {
  kind: 'conversion_accepted'; adjustmentId: string; legId: string; failedAttemptId: string;
  replacementLegId: string; attemptId: string;
};

function recoverAlgaPayAdjustmentLeg(
  knex: Knex, tenant: string, user: IUserWithRoles, input: AdjustmentRetryInput, operation: 'retry',
): Promise<RejectedRecovery | AcceptedRetry>;
function recoverAlgaPayAdjustmentLeg(
  knex: Knex, tenant: string, user: IUserWithRoles, input: AdjustmentRetryInput, operation: 'convert',
): Promise<RejectedRecovery | AcceptedConversion>;

// Resolve admission before taking database locks. Recheck database authorization at commit.
async function recoverAlgaPayAdjustmentLeg(
  knex: Knex, tenant: string, user: IUserWithRoles, input: AdjustmentRetryInput, operation: 'retry' | 'convert',
): Promise<RejectedRecovery | AcceptedRetry | AcceptedConversion> {
  if (knex.isTransaction) return { kind: 'rejected', code: 'source_unavailable' };
  if (!isAlgaPayAdjustmentStaff(user, tenant)) return { kind: 'rejected', code: 'permission_denied' } as const;
  if (!await isAlgaPayAdjustmentAdmissionEnabled(user, tenant)) return { kind: 'rejected', code: 'disabled' } as const;
  const { adjustmentId, legId, failedAttemptId } = input;
  try {
    return await knex.transaction(async trx => {
      const ledger = algapayAdjustmentTables(trx, tenant);
      const ids = { adjustment_id: adjustmentId, leg_id: legId };
      const adjustment = await ledger.adjustments().findOne({ adjustment_id: adjustmentId });
      const authorized = async () => {
        const principal = await readCurrentAlgaPayAdjustmentStaff(trx, user, tenant);
        return principal && await authorizeAlgaPayAdjustmentOperation(trx, principal, tenant, {
          kind: operation, adjustmentId, legId,
        });
      };
      if (!adjustment || !await authorized()) throw new RecoveryRejected('permission_denied');

      // Retry and conversion share connection -> invoice -> payment -> allocation
      // -> leg -> latest attempt. Read committed lets the waiter see the winner's
      // decision after acquiring these locks. Credit issuance shares the invoice
      // -> leg -> attempt suffix and never waits for a connection lock.
      await lockAlgaPayConnectionSync(trx, tenant, adjustment.connection_id);
      const invoice = await tenantDb(trx, tenant).table('invoices')
        .where({ invoice_id: adjustment.source_invoice_id }).forUpdate().first('invoice_id');
      if (!invoice) throw new RecoveryRejected('source_unavailable');
      const payment = await tenantDb(trx, tenant).table('invoice_payments').where({
        invoice_id: adjustment.source_invoice_id, payment_id: adjustment.source_payment_id,
      }).forShare().first('payment_id');
      const allocation = await algapayTables(trx, tenant).allocationIdentities().where({
        connection_id: adjustment.connection_id, invoice_id: adjustment.source_invoice_id,
        allocation_id: adjustment.source_allocation_id, alga_payment_id: adjustment.source_payment_id,
        transaction_id: adjustment.source_transaction_id,
      }).forShare().first('allocation_id');
      if (!payment || !allocation) throw new RecoveryRejected('source_unavailable');
      const leg = await ledger.legs().lockOne(ids);
      const latest = await ledger.attempts().latest(adjustmentId, legId);
      if (!leg || !latest) throw new RecoveryRejected('ineligible');
      const attempt = await ledger.attempts().lockOne({ ...ids, attempt_id: latest.attempt_id });
      if (!attempt) throw new RecoveryRejected('ineligible');

      const converted = (replacementLegId: string, attemptId: string): AcceptedConversion => ({
        kind: 'conversion_accepted' as const, adjustmentId, legId, failedAttemptId, replacementLegId, attemptId,
      });
      if (leg.state === 'replaced') {
        if (operation === 'retry') throw new RecoveryRejected('ineligible');
        if (attempt.attempt_id !== failedAttemptId) throw new RecoveryRejected('stale_attempt');
        if (safeFailure(attempt) !== 'refund_failed') throw new RecoveryRejected('ineligible');
        const replacement = await ledger.legs().findOne({ adjustment_id: adjustmentId, replaces_leg_id: legId, kind: 'credit' });
        const initial = replacement && await ledger.attempts().findOne({
          adjustment_id: adjustmentId, leg_id: replacement.leg_id, attempt_number: 1,
        });
        if (!replacement || !initial) throw new RecoveryRejected('ineligible');
        if (!await authorized()) throw new RecoveryRejected('permission_denied');
        return converted(replacement.leg_id, initial.attempt_id);
      }

      const receipt = (attemptId: string, attemptNumber: number): AcceptedRetry =>
        ({ kind: 'retry_accepted' as const, adjustmentId, legId, attemptId, attemptNumber });
      if (attempt.attempt_id !== failedAttemptId) {
        if (operation === 'convert') throw new RecoveryRejected('stale_attempt');
        const previous = await ledger.attempts().findOne({ ...ids, attempt_id: failedAttemptId });
        if (previous && attempt.supersedes_attempt_number === previous.attempt_number && safeFailure(previous)) {
          if (!await authorized()) throw new RecoveryRejected('permission_denied');
          return receipt(attempt.attempt_id, attempt.attempt_number);
        }
        throw new RecoveryRejected('stale_attempt');
      }

      const effects = await ledger.effects().findMany(ids);
      if (!retryable(leg, attempt, effects)) throw new RecoveryRejected('ineligible');
      const amount = minor(leg.reserved_minor, 'entitlement', 1);
      const source = await inspectAlgaPayRetryCapacity(trx, tenant, {
        invoiceId: adjustment.source_invoice_id,
        paymentId: adjustment.source_payment_id,
        allocationId: adjustment.source_allocation_id,
        connectionId: adjustment.connection_id,
      }, legId, amount, adjustment.mode);
      if (!source) throw new RecoveryRejected('over_limit');

      if (operation === 'convert') {
        const now = new Date();
        await ledger.legs().update(ids, { state: 'replaced', updated_at: now, resolved_at: now });
        const [replacement] = await ledger.legs().insert({
          adjustment_id: adjustmentId, connection_id: adjustment.connection_id,
          billing_profile_id: adjustment.billing_profile_id, kind: 'credit',
          reserved_minor: amount, replaces_leg_id: legId, state: 'reserved',
        });
        const allocations = await ledger.componentAllocations().findMany(ids);
        await ledger.componentAllocations().insert(allocations.map(allocation => ({
          ...allocation, leg_id: replacement.leg_id,
        })));
        // A reserved commandless attempt is the durable work consumed by the credit worker.
        const [creditAttempt] = await ledger.attempts().insert({
          adjustment_id: adjustmentId, leg_id: replacement.leg_id, connection_id: adjustment.connection_id,
          attempt_number: 1, command_id: null, state: 'reserved',
        });
        if (!await authorized()) throw new RecoveryRejected('permission_denied');
        return converted(replacement.leg_id, creditAttempt.attempt_id);
      }

      const attemptId = randomUUID();
      const attemptNumber = attempt.attempt_number + 1;
      let commandId: string | null = null;
      if (leg.kind === 'cash') {
        const route = { source, amounts: { cash: amount } };
        if (await cashEligibilityError(trx, tenant, route, adjustment.reason, true, adjustment.mode)) {
          throw new RecoveryRejected('source_unavailable');
        }
        const { command, created } = await createKnexAlgaPaySyncTx(trx).insertCommand(tenant, {
          connectionId: adjustment.connection_id, delegationId: source.delegationId,
          operation: ALGAPAY_OPERATION_REFUND_CREATE, idempotencyKey: attemptId,
          payload: { ...cashRefundPayload(route, adjustment.reason), initiator_reference: attemptId },
        });
        if (!created) throw new RecoveryRejected('stale_attempt');
        commandId = command.command_id;
      }
      await ledger.attempts().insert({
        ...ids, connection_id: adjustment.connection_id, attempt_id: attemptId,
        attempt_number: attemptNumber, supersedes_attempt_number: attempt.attempt_number,
        command_id: commandId, state: 'reserved',
      });
      await ledger.legs().update(ids, { state: 'reserved', updated_at: new Date(), resolved_at: null });
      // A credit retry issues within a minute, so only its result is announced.
      if (leg.kind === 'cash') {
        await recordAdjustmentNotices(trx, tenant, [{
          adjustmentId, kind: 'refund_pending', subjectId: attemptId, legId, attemptId, amountMinor: amount,
        }]);
      }
      if (!await authorized()) throw new RecoveryRejected('permission_denied');
      return receipt(attemptId, attemptNumber);
    }, { isolationLevel: 'read committed', readOnly: false });
  } catch (error) {
    return { kind: 'rejected' as const, code: error instanceof RecoveryRejected ? error.code : 'source_unavailable' as const };
  }
}

export function retryAlgaPayAdjustmentLeg(
  knex: Knex, tenant: string, user: IUserWithRoles, input: AdjustmentRetryInput,
) {
  return recoverAlgaPayAdjustmentLeg(knex, tenant, user, input, 'retry');
}

export function convertAlgaPayAdjustmentLeg(
  knex: Knex, tenant: string, user: IUserWithRoles, input: AdjustmentRetryInput,
) {
  return recoverAlgaPayAdjustmentLeg(knex, tenant, user, input, 'convert');
}
