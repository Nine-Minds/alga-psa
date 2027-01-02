import { createHash } from 'node:crypto';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  algapayAdjustmentTables, algapayTables, createTenantKnex, tenantDb,
  type AlgapayAdjustmentRow, type AlgapayAdjustmentLegRow, type AlgapayAdjustmentAttemptRow,
} from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { z } from 'zod';
import { adjustmentSubmissionInput, type AdjustmentSubmission } from './adjustmentActionInput';
import {
  isAlgaPayAdjustmentAdmissionEnabled, isAlgaPayAdjustmentStaff, readAlgaPayAdjustmentInvoice,
  resolveAlgaPayAdjustmentPermissions,
} from './adjustmentAuthorization';
import { recordAdjustmentNotices } from './adjustmentNoticeIntents';
import type { AdjustmentQuoteResult } from './adjustmentQuote';
import { minor, sumMinor } from './adjustmentQuoteCalculation';
import {
  cashRefundPayload, isPendingAlgaPayAdjustmentAch, quoteAlgaPayAdjustmentForInput, type CashEligibilityError,
} from './adjustmentQuoteForInput';
import { ALGAPAY_OPERATION_REFUND_CREATE } from './refundHandlers';
import { createKnexAlgaPaySyncTx, lockAlgaPayConnectionSync } from './syncStore';

type Quote = Extract<AdjustmentQuoteResult, { kind: 'quoted' }>['quote'];
type Rejection = 'permission_denied' | 'source_unavailable' | 'submission_conflict' | 'stale_quote'
  | 'invalid_input' | 'mapping_required' | 'open_dispute' | CashEligibilityError;

class SubmissionRejected extends Error {
  constructor(readonly code: Rejection) {
    super(code);
  }
}

function fingerprint(input: AdjustmentSubmission): string {
  const selection = input.mode === 'repayment' ? null : input.selection.kind === 'custom'
    ? ['custom']
    : ['lines', [...input.selection.lines].sort((a, b) => a.lineId.localeCompare(b.lineId)).map(line => {
      if (line.kind === 'quantity') {
        const [whole, fraction = ''] = line.quantity.split('.');
        return [line.lineId, line.kind, BigInt(whole).toString(), fraction.replace(/0+$/, '')];
      }
      return [line.lineId, line.kind, line.kind === 'gross' ? line.gross : null];
    })];
  const { invoiceId, connectionId, paymentId, allocationId } = input.source;
  // Version the field order. IDs and text whitespace are normalized at input
  // validation. Opaque provider IDs and internal text whitespace are significant.
  return 'v1:' + createHash('sha256').update(JSON.stringify([
    invoiceId, connectionId, paymentId, allocationId, input.mode, input.gross, input.cash, input.futureCredit,
    input.reason.normalize('NFC'), input.staffNotes?.normalize('NFC') ?? null, input.clientSafeText?.normalize('NFC') ?? null,
    input.expectedQuoteRevision, selection,
  ])).digest('hex');
}

async function submissionAccess(trx: Knex.Transaction, user: IUserWithRoles, tenant: string, input: AdjustmentSubmission) {
  const current = await tenantDb(trx, tenant).table('users').where({ user_id: user.user_id })
    .first<Pick<IUserWithRoles, 'user_type' | 'is_inactive' | 'contact_id'>>('user_type', 'is_inactive', 'contact_id');
  if (!current) throw new SubmissionRejected('permission_denied');
  // Client-scope resolution can use role IDs carried by the session. Clear
  // them so write authorization uses memberships from this transaction.
  const principal = { ...user, ...current, roles: [], role_ids: [] };
  const modes = await resolveAlgaPayAdjustmentPermissions(trx, principal, tenant);
  if (!modes.includes(input.mode)) throw new SubmissionRejected('permission_denied');
  const scope = await createClientScopeContext(trx, tenant, principal);
  const invoice = await readAlgaPayAdjustmentInvoice(trx, tenant, scope, input.source.invoiceId);
  if (!invoice) throw new SubmissionRejected('source_unavailable');
  return { invoice, modes, scope };
}

function reservationReceipt(adjustment: AlgapayAdjustmentRow, legs: AlgapayAdjustmentLegRow[], attempts: AlgapayAdjustmentAttemptRow[]) {
  return {
    kind: 'reserved' as const,
    adjustmentId: adjustment.adjustment_id,
    mode: adjustment.mode,
    currency: adjustment.currency_code,
    gross: minor(adjustment.gross_minor, 'adjustment gross', 1),
    legs: legs.filter(leg => leg.replaces_leg_id === null).sort((a, b) => a.kind.localeCompare(b.kind)).map(leg => {
      const work = attempts.find(attempt => attempt.leg_id === leg.leg_id && attempt.attempt_number === 1);
      if (!work) throw new SubmissionRejected('source_unavailable');
      return { legId: leg.leg_id, kind: leg.kind, amount: minor(leg.reserved_minor, 'reservation', 1), workId: work.attempt_id };
    }),
  };
}

async function persistReservation(
  trx: Knex.Transaction, tenant: string, userId: string, input: AdjustmentSubmission, digest: string, quote: Quote,
) {
  const ledger = algapayAdjustmentTables(trx, tenant);
  const { source, amounts, lines, mode, version } = quote;
  const [adjustment] = await ledger.adjustments().insert({
    connection_id: source.connectionId, source_invoice_id: source.invoiceId, source_payment_id: source.paymentId,
    source_transaction_id: source.transactionId, source_allocation_id: source.allocationId,
    client_id: source.clientId, billing_profile_id: source.billingProfileId, currency_code: source.currency,
    mode, actor_user_id: userId, reason: input.reason, staff_notes: input.staffNotes ?? null,
    client_safe_text: input.clientSafeText ?? null, submission_key: input.submissionKey, payload_fingerprint: digest,
    quote_version: version, gross_minor: amounts.gross, cash_minor: amounts.cash, credit_minor: amounts.futureCredit,
    discounted_base_minor: sumMinor(lines.map(line => line.revenue)),
    tax_minor: sumMinor(lines.flatMap(line => line.taxes.map(tax => tax.amount))),
    discount_minor: sumMinor(lines.map(line => line.discount)),
  });
  const adjustment_id = adjustment.adjustment_id;
  const route = { adjustment_id, connection_id: source.connectionId };
  const legs = await ledger.legs().insert(([
    ['cash', amounts.cash], ['credit', amounts.futureCredit],
  ] as const).filter(([, amount]) => amount > 0).map(([kind, amount]) => ({
    ...route, billing_profile_id: source.billingProfileId, kind, reserved_minor: amount, state: 'reserved',
  })));

  for (const line of lines) {
    const dimensions = {
      ...line.source.dimensions,
      serviceId: line.source.serviceId,
      revenueAccountId: line.mapping?.revenueAccountId ?? line.source.revenueAccountId,
      originalRevenueAccountId: line.source.revenueAccountId,
      adjustmentItemId: line.mapping?.adjustmentItemId,
      pricing: line.source.pricing,
      taxTreatment: line.source.taxTreatment,
    };
    const taxes = line.taxes.map(({ taxId, taxCode, amount }) => ({
      taxId, taxCode, amount, rate: line.source.taxes.find(tax => tax.taxId === taxId)?.rate,
    }));
    const [component] = await ledger.components().insert({
      adjustment_id, source_invoice_id: source.invoiceId, source_item_id: line.lineId, quantity: line.quantity,
      gross_minor: line.gross, discounted_base_minor: line.revenue, discount_minor: line.discount,
      tax_minor: sumMinor(taxes.map(tax => tax.amount)), tax_components: taxes, accounting_dimensions: dimensions,
    });
    for (const leg of legs) {
      const part = leg.kind === 'cash' ? line.cash : line.futureCredit;
      if (part.gross === 0 && part.discount === 0) continue;
      const legTaxes = taxes.map((tax, index) => ({
        ...tax, amount: leg.kind === 'cash' ? line.taxes[index].cash : line.taxes[index].futureCredit,
      }));
      await ledger.componentAllocations().insert({
        adjustment_id, component_id: component.component_id, leg_id: leg.leg_id,
        gross_minor: part.gross, discounted_base_minor: part.revenue, discount_minor: part.discount,
        tax_minor: sumMinor(legTaxes.map(tax => tax.amount)), tax_components: legTaxes, accounting_dimensions: dimensions,
      });
    }
  }

  const cashLeg = legs.find(leg => leg.kind === 'cash');
  let cashCommandId: string | null = null;
  if (cashLeg) {
    const { command, created } = await createKnexAlgaPaySyncTx(trx).insertCommand(tenant, {
      connectionId: source.connectionId,
      delegationId: source.delegationId,
      operation: ALGAPAY_OPERATION_REFUND_CREATE,
      idempotencyKey: cashLeg.leg_id,
      payload: { ...cashRefundPayload(quote, input.reason), initiator_reference: cashLeg.leg_id },
    });
    if (!created) throw new Error('Cash adjustment leg already has a processor command.');
    cashCommandId = command.command_id;
  }

  const attempts = await ledger.attempts().insert(legs.map(leg => ({
    ...route, leg_id: leg.leg_id, attempt_number: 1, state: 'reserved',
    command_id: leg.kind === 'cash' ? cashCommandId : null,
  })));
  await recordAdjustmentNotices(trx, tenant, attempts.filter(attempt => attempt.leg_id === cashLeg?.leg_id).map(attempt => ({
    adjustmentId: adjustment_id, kind: 'refund_pending' as const, subjectId: attempt.attempt_id,
    legId: attempt.leg_id, attemptId: attempt.attempt_id, amountMinor: amounts.cash,
  })));
  return reservationReceipt(adjustment, legs, attempts);
}

async function reserveAlgaPayAdjustment(
  knex: Knex, tenant: string, user: IUserWithRoles, input: AdjustmentSubmission,
) {
  if (knex.isTransaction) throw new Error('Adjustment submission must own its read-committed transaction.');
  const digest = fingerprint(input);
  try {
    // A waiter acquires the invoice lock in one statement and reads the
    // ledger in a later statement with a new snapshot after the winner commits.
    return await knex.transaction(async trx => {
      const { source, submissionKey } = input;
      const db = tenantDb(trx, tenant);
      const ledger = algapayAdjustmentTables(trx, tenant);

      // Key -> connection sync -> invoice -> payment -> allocation -> cash route -> new ledger rows.
      // Sync can acquire posting locks before the invoice. Both cash admission
      // paths take the connection lock first. The invoice lock then guards the
      // sale and its lines even when there are no prior reservations.
      // S3 permits only one original allocation per payment/transaction. Both
      // source rows are tied to this invoice and are held stable below.
      await trx.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
        JSON.stringify(['algapay-adjustment-submission', tenant, submissionKey]),
      ]);
      await lockAlgaPayConnectionSync(trx, tenant, source.connectionId);
      const locked = await db.table('invoices').where({ invoice_id: source.invoiceId }).forUpdate().first('invoice_id');
      if (!locked) throw new SubmissionRejected('source_unavailable');

      const { invoice, modes, scope } = await submissionAccess(trx, user, tenant, input);
      const existing = await ledger.adjustments().findOne({ submission_key: submissionKey });
      if (existing) {
        // Check original access even on a changed request. A caller authorized
        // only for the replacement source or mode cannot probe another receipt.
        const original = existing.source_invoice_id === invoice.invoice_id ? invoice
          : await readAlgaPayAdjustmentInvoice(trx, tenant, scope, existing.source_invoice_id);
        if (!modes.includes(existing.mode) || !original || original.client_id !== existing.client_id
          || original.billing_profile_id !== existing.billing_profile_id || original.currency_code !== existing.currency_code) {
          throw new SubmissionRejected('source_unavailable');
        }
        if (existing.payload_fingerprint !== digest) throw new SubmissionRejected('submission_conflict');
        const match = { adjustment_id: existing.adjustment_id };
        return reservationReceipt(existing, await ledger.legs().findMany(match), await ledger.attempts().findMany(match));
      }

      const payment = await db.table('invoice_payments').where({
        invoice_id: source.invoiceId, payment_id: source.paymentId,
      }).forShare().first('payment_id');
      const allocation = await algapayTables(trx, tenant).allocationIdentities().where({
        invoice_id: source.invoiceId, alga_payment_id: source.paymentId,
        connection_id: source.connectionId, allocation_id: source.allocationId,
      }).forShare().first('transaction_id');

      if (!payment || !allocation) {
        if (input.cash > 0 && await isPendingAlgaPayAdjustmentAch(trx, tenant, source)) {
          throw new SubmissionRejected('pending_ach');
        }
        throw new SubmissionRejected('source_unavailable');
      }

      const result = await quoteAlgaPayAdjustmentForInput(trx, tenant, input, invoice.currency_code, true);
      if (result.kind === 'needs_resolution') throw new SubmissionRejected('mapping_required');
      if (result.kind === 'cash_unavailable') throw new SubmissionRejected(result.code);
      if (result.kind === 'invalid') {
        // A previously valid selection may no longer fit its original lines.
        throw new SubmissionRejected(result.code === 'selection' || result.code === 'totals' ? 'stale_quote' : 'invalid_input');
      }
      if (result.kind === 'unavailable') {
        if (result.code === 'open_dispute') throw new SubmissionRejected('open_dispute');
        throw new SubmissionRejected(result.code === 'capacity_exceeded' ? 'stale_quote' : 'source_unavailable');
      }
      const { quote } = result;
      if (quote.version !== input.expectedQuoteRevision) throw new SubmissionRejected('stale_quote');
      const receipt = await persistReservation(trx, tenant, user.user_id, input, digest, quote);

      // Use a fresh scope and permissions read at the end of the transaction;
      // any rejection here rolls back the intent and all reserved work.
      await submissionAccess(trx, user, tenant, input);
      return receipt;
    }, { isolationLevel: 'read committed', readOnly: false });
  } catch (error) {
    if (error instanceof SubmissionRejected) return { kind: 'rejected', code: error.code } as const;
    throw error;
  }
}

export async function submitAlgaPayAdjustment(
  user: IUserWithRoles, tenant: string, input: z.input<typeof adjustmentSubmissionInput>,
) {
  if (!isAlgaPayAdjustmentStaff(user, tenant)) return { kind: 'rejected', code: 'permission_denied' } as const;
  // Flag evaluation can involve network I/O. Check admission before opening
  // a transaction, and keep the transaction on local evidence only.
  if (!await isAlgaPayAdjustmentAdmissionEnabled(user, tenant)) return { kind: 'rejected', code: 'disabled' } as const;
  const parsed = adjustmentSubmissionInput.safeParse(input);
  if (!parsed.success) return { kind: 'rejected', code: 'invalid_input' } as const;
  const { knex, tenant: connectionTenant } = await createTenantKnex();
  if (connectionTenant !== tenant) return { kind: 'rejected', code: 'permission_denied' } as const;
  try {
    return await reserveAlgaPayAdjustment(knex, tenant, user, parsed.data);
  } catch (error) {
    // The unique constraint is the final arbiter if a writer used another
    // coordinator. After rollback, use the usual authorized replay path.
    if (!(error instanceof Error) || !('code' in error) || error.code !== '23505'
      || !('constraint' in error) || typeof error.constraint !== 'string'
      || !/^algapay_adjustment_submission_ux(?:_\d+)?$/.test(error.constraint)) throw error;
    return reserveAlgaPayAdjustment(knex, tenant, user, parsed.data);
  }
}
