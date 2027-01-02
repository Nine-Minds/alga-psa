import { randomUUID } from 'node:crypto';
import { algapayAdjustmentTables, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { recordAdjustmentNotices } from './adjustmentNoticeIntents';
import { creditWorkTime, issueRefundCredit, ownsCreditWork, RefundCreditClaimLost } from './issueRefundCredit';
import { isRefundCreditBlocked } from './adjustmentRefundConflict';

const LEASE_MS = 120_000;
const BATCH_SIZE = 20;

export async function claimAdjustmentCreditWork(knex: Knex, tenant: string) {
  const attempts = algapayAdjustmentTables(knex, tenant).attempts();
  // Scan beyond blocked or locked candidates so an older hold cannot hide
  // eligible work. This pass makes no writes until it finds a claim.
  for (let offset = 0; ; offset += BATCH_SIZE) {
    const candidates = await attempts.claimableCreditWork(BATCH_SIZE, offset);
    for (const candidate of candidates) {
      const claim = await knex.transaction(async trx => {
        const { adjustment_id, leg_id, attempt_id } = candidate;
        const ledger = algapayAdjustmentTables(trx, tenant);
        const ids = { adjustment_id, leg_id };
        const adjustment = await ledger.adjustments().findOne({ adjustment_id });
        if (!adjustment) return;
        // Share the invoice -> leg order with evidence posting and issuance.
        const invoice = await tenantDb(trx, tenant).table('invoices')
          .where({ invoice_id: adjustment.source_invoice_id }).forUpdate().skipLocked().first('invoice_id');
        if (!invoice) return;
        const leg = await ledger.legs().lockOne(ids, { skipLocked: true });
        if (leg?.kind !== 'credit' || !['reserved', 'processing'].includes(leg.state)) return;
        const attempt = await ledger.attempts().latest(adjustment_id, leg_id);
        const now = await creditWorkTime(trx);
        if (!attempt || attempt.attempt_id !== attempt_id || attempt.command_id || attempt.state !== leg.state ||
            (attempt.lease_expires_at && attempt.lease_expires_at > now)) return;

        if (await isRefundCreditBlocked(trx, tenant, adjustment, leg)) return;

        const lease = { lease_token: randomUUID(), lease_expires_at: new Date(now.getTime() + LEASE_MS) };
        const processing = { state: 'processing' as const, updated_at: now };
        await ledger.legs().update(ids, processing);
        await ledger.attempts().update({ ...ids, attempt_id }, { ...processing, ...lease });
        return { tenant, adjustmentId: adjustment_id, legId: leg_id, attemptId: attempt_id, leaseToken: lease.lease_token };
      });
      if (claim) return claim;
    }
    if (candidates.length < BATCH_SIZE) return;
  }
}

type CreditClaim = NonNullable<Awaited<ReturnType<typeof claimAdjustmentCreditWork>>>;

export async function fulfillAdjustmentCreditWork(knex: Knex, claim: CreditClaim) {
  if (knex.isTransaction) throw new Error('Credit fulfillment requires its own transaction');
  try {
    await issueRefundCredit(knex, claim);
    return 'succeeded';
  } catch (error) {
    if (error instanceof RefundCreditClaimLost) return 'unowned';
    // The issuance transaction has rolled back. If a replacement worker
    // reclaimed the lease (or issuance already committed), leave its state alone.
    return knex.transaction(async trx => {
      const ledger = algapayAdjustmentTables(trx, claim.tenant);
      const ids = { adjustment_id: claim.adjustmentId, leg_id: claim.legId };
      const leg = await ledger.legs().lockOne(ids);
      const attempt = await ledger.attempts().latest(claim.adjustmentId, claim.legId);
      const now = await creditWorkTime(trx);
      if (leg?.state !== 'processing' || !attempt || attempt.attempt_id !== claim.attemptId ||
          !ownsCreditWork(attempt, claim.leaseToken, now)) return 'unowned';
      const resolved = { state: 'failed' as const, updated_at: now, resolved_at: now };
      await ledger.attempts().update({ ...ids, attempt_id: claim.attemptId }, {
        ...resolved, lease_token: null, lease_expires_at: null,
        failure_code: 'credit_issuance_failed', outcome_evidence: { status: 'failed', kind: 'local_rollback' },
      });
      await ledger.legs().update(ids, resolved);
      await recordAdjustmentNotices(trx, claim.tenant, [{
        adjustmentId: claim.adjustmentId, kind: 'credit_failed', subjectId: claim.attemptId,
        legId: claim.legId, attemptId: claim.attemptId, amountMinor: Number(leg.reserved_minor),
      }]);
      return 'failed';
    });
  }
}

export async function runAdjustmentCreditWorker(knex: Knex, tenant: string) {
  for (let count = 0; count < BATCH_SIZE; count++) {
    const claim = await claimAdjustmentCreditWork(knex, tenant);
    if (!claim) return;
    await fulfillAdjustmentCreditWork(knex, claim);
  }
}
