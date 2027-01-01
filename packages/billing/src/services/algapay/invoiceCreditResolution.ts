import type { Knex } from 'knex';
import { algapayTables, runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { resolveCreditDrawdownPolicy } from '@alga-psa/shared/billingClients/billingSettings';
import { computeBalanceDue } from '../../lib/balanceDue';
import { getInvoiceAvailableCredit } from '../../lib/creditBalance';
import { hasSubmittedBankDebit } from '../directCollectionState';
import { listOutstandingInvoicePaymentLinks } from '../accountingSync/invoiceTerminalStatusHandlers';
import { loadEnterprisePaymentsModule } from '../enterprisePaymentsBridge';
import { getDirectCollectionPin } from '../invoiceCollectionOwner';
import { normalizeCoordinationState } from './delegationMutationGuard';
import { PaymentRequestPublishCommandPayloadSchema } from './publishHandlers';
import { ALGAPAY_DEFAULT_AUTHORITY_HOURS } from './publishPolicy';
import { createKnexAlgaPaySyncTx } from './syncStore';

type CreditResolutionIntent = {
  invoiceId: string;
  connectionId: string;
  commandId: string;
};

export async function resolveAlgaPayInvoiceCredit(
  knex: Knex,
  tenant: string,
  intent: CreditResolutionIntent,
  now = new Date(),
): Promise<void> {
  await runWithTenant(tenant, () => withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    const tables = algapayTables(trx, tenant);

    // Serialize with all invoice mutations before locking the delegation and
    // held command. The credit engine then locks credit rows in credit_id order.
    // Manual application takes the same invoice lock before any credit or
    // delegation lock, so its later delegation lookup cannot race this one.
    const invoice = await db.table('invoices')
      .where({ invoice_id: intent.invoiceId }).forUpdate().first();
    const delegation = await tables.invoiceDelegations()
      .where({ invoice_id: intent.invoiceId, connection_id: intent.connectionId }).forUpdate().first();
    if (!invoice || !delegation) return;

    const command = await tables.commandOutbox()
      .where({
        connection_id: intent.connectionId,
        delegation_id: delegation.delegation_id,
        command_id: intent.commandId,
        status: 'held_for_credit',
      })
      .forUpdate().first();
    if (!command) return;

    // Keep the hold while Stripe Checkout can collect or its payment awaits
    // posting, even when credit resolution would apply no credit.
    const { rows: [paymentTables] } = await trx.raw(
      "SELECT to_regclass('public.invoice_payment_links') IS NOT NULL AS has_links",
    );
    if (paymentTables.has_links &&
        await listOutstandingInvoicePaymentLinks(trx, tenant, intent.invoiceId)
          .where('link.provider_type', 'stripe').first('link.link_id')) {
      throw new Error('Wait for the Stripe Checkout session to close or its payment to post before resolving initial credit.');
    }

    // A submitted bank debit may already be at Stripe. Keep the hold until its
    // outcome is recorded, whether or not credit would be applied.
    if (await hasSubmittedBankDebit(trx, tenant, intent.invoiceId)) {
      throw new Error('Wait for the bank debit outcome to be recorded before resolving initial credit.');
    }

    const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
    const updateCommand = syncTx.updateCommand.bind(syncTx, tenant, intent.connectionId, intent.commandId);
    const updateDelegation = syncTx.updateDelegationReconciliation.bind(
      syncTx, tenant, intent.connectionId, delegation.delegation_id,
    );

    if (!invoice.finalized_at || ['draft', 'cancelled', 'void'].includes(invoice.status)) {
      await updateCommand({ status: 'cancelled', completed_at: now, last_error_code: 'invoice_not_collectible' });
      return;
    }
    const withdrawn = delegation.state === 'withdrawn';
    if (delegation.remote_request_id || (!withdrawn && (delegation.state !== 'pending'
        || normalizeCoordinationState(delegation.coordination_state).reconciliation_required))) {
      throw new Error('AlgaPay delegation needs reconciliation before resolving initial credit.');
    }

    const payment = await db.table('invoice_payments').where({ invoice_id: intent.invoiceId })
      .sum({ total: 'amount' }).first();
    const due = computeBalanceDue({
      totalAmount: Number(invoice.total_amount),
      creditApplied: Number(invoice.credit_applied ?? 0),
      totalPaid: Number(payment?.total ?? 0),
    });
    const {
      credit_actor_user_id: actorUserId, credit_finalized_at: finalizedAt, ...heldPayload
    } = command.payload;
    let appliedAmount = 0;
    if (due > 0) {
      const policy = await resolveCreditDrawdownPolicy(trx, tenant, invoice.client_id);
      if (policy.autoApplyEnabled) {
        const availableCredit = await getInvoiceAvailableCredit(trx, tenant, invoice.client_id, invoice);
        if (availableCredit > 0) {
          // The dashboard loads the sync factory without needing the credit engine.
          const { applyCreditToInvoiceInternal } = await import('../../actions/creditActions');
          ({ appliedAmount } = await applyCreditToInvoiceInternal(
            tenant, { user_id: actorUserId } as Parameters<typeof applyCreditToInvoiceInternal>[1],
            invoice.client_id, intent.invoiceId, Math.min(due, availableCredit),
            {
              systemPolicy: true,
              automaticResolution: { trx, policy },
              refundCreditFinalizedAt: typeof finalizedAt === 'string' ? finalizedAt : undefined,
            },
          ));
        }
      }
    }

    // Credit application may update coordination through the mutation guard.
    const latestDelegation = await tables.invoiceDelegations()
      .where({ delegation_id: delegation.delegation_id }).first('coordination_state');
    const coordination = {
      ...normalizeCoordinationState(latestDelegation?.coordination_state),
      initial_credit_resolved: true as const,
    };
    const remaining = due - appliedAmount;
    if (withdrawn || remaining <= 0) {
      await updateCommand({
        status: 'cancelled', completed_at: now,
        last_error_code: withdrawn ? 'withdrawn_before_publish' : 'balance_cleared_before_publish',
      });
      await updateDelegation({
        state: 'withdrawn', effective_amount_minor: 0, pending_amount_minor: null,
        coordination_state: coordination,
      });
      return;
    }

    const directPin = await getDirectCollectionPin(tenant, intent.invoiceId, trx);
    if (directPin) {
      // Direct collection has precedence at admission. Release the balance to
      // it atomically with the credit and cancel the unsent AlgaPay command.
      await updateCommand({
        status: 'cancelled', completed_at: now, last_error_code: 'direct_collection_before_publish',
      });
      await updateDelegation({
        state: 'withdrawn', effective_amount_minor: 0, pending_amount_minor: null,
        coordination_state: {
          ...coordination,
          initial_credit_released_to_direct: true,
          ...(directPin.enrollment ? { initial_credit_direct_enrollment: directPin.enrollment } : {}),
        },
      });
      return;
    }

    const payload = PaymentRequestPublishCommandPayloadSchema.parse({
      ...heldPayload,
      amount: remaining,
      authority_until: new Date(now.getTime() + ALGAPAY_DEFAULT_AUTHORITY_HOURS * 3_600_000).toISOString(),
    });

    const scheduledFor = payload.scheduled_for;
    if (payload.billing_profile_id && payload.authorization_reference && scheduledFor) {
      await tables.billingProfileAuthorizations()
        .where({
          connection_id: intent.connectionId,
          billing_profile_id: payload.billing_profile_id,
          authorization_reference: payload.authorization_reference,
          consent_status: 'active',
        })
        .where((query) => query.whereNull('next_attempt_at')
          .orWhere('next_attempt_at', '<', now)
          .orWhere('next_attempt_at', '>', scheduledFor))
        .update({ next_attempt_at: new Date(scheduledFor), updated_at: now });
    }

    await updateDelegation({ pending_amount_minor: remaining, coordination_state: coordination });
    await updateCommand({ status: 'pending', payload, next_attempt_at: now, last_error_code: null });
  }));
}

/** Recover accepted local work before the scheduled sync dispatches remote commands. */
export async function recoverAlgaPayInvoiceCredit(
  knex: Knex,
  tenant: string,
  now = new Date(),
): Promise<void> {
  const held = await algapayTables(knex, tenant).commandOutbox()
    .where({ status: 'held_for_credit' })
    .where('next_attempt_at', '<=', now)
    .orderBy('next_attempt_at')
    .orderBy('command_id')
    .limit(100)
    .select('connection_id', 'command_id', 'payload');

  for (const command of held) {
    try {
      const invoiceId = String(command.payload.invoice_id);
      // Provider work must finish before taking the invoice, delegation and
      // command locks. Credit resolution rechecks outstanding links in its transaction.
      await runWithTenant(tenant, async () => {
        const payments = await loadEnterprisePaymentsModule();
        if (payments) {
          const service = await payments.PaymentService.create(tenant);
          await service.reconcileCheckoutBeforeCreditRecovery(invoiceId);
        }
      });
      await resolveAlgaPayInvoiceCredit(knex, tenant, {
        connectionId: command.connection_id,
        commandId: command.command_id,
        invoiceId,
      }, now);
    } catch (error) {
      // Defer individual failures so a repeatedly failing invoice cannot
      // starve other held invoices. Never promote or expire a failed hold.
      await algapayTables(knex, tenant).commandOutbox()
        .where({
          connection_id: command.connection_id,
          command_id: command.command_id,
          status: 'held_for_credit',
        })
        .where('next_attempt_at', '<=', now)
        .update({
          next_attempt_at: new Date(now.getTime() + 60_000),
          last_error_code: 'automatic_credit_resolution_failed',
          updated_at: now,
        });
      logger.warn('AlgaPay invoice credit resolution will retry', {
        tenant, commandId: command.command_id, error,
      });
    }
  }
}
