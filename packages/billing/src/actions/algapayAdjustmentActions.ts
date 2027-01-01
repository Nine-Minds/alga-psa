'use server';

import { AuthenticationError, withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import { createTenantKnex, tenantDb, type AlgapayAdjustmentMode } from '@alga-psa/db';
import { actionError, permissionError, type ActionMessageErrorShape } from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { z } from 'zod';
import { deriveSelectedLineGross, getInvoiceAdjustmentLineLimits } from '../lib/invoiceAdjustmentAllocation';
import {
  adjustmentCollectionsInput, adjustmentConvertInput, adjustmentInvoiceInput, adjustmentPreviewInput,
  adjustmentReceiptInput, adjustmentReleaseInput, adjustmentRetryInput, adjustmentSourceInput, adjustmentSubmissionInput,
} from '../services/algapay/adjustmentActionInput';
import {
  isAlgaPayAdjustmentAdmissionEnabled, isAlgaPayAdjustmentAdmissionOpen, isAlgaPayAdjustmentReceiptEnabled, isAlgaPayAdjustmentStaff,
  readAlgaPayAdjustmentInvoice, resolveAlgaPayAdjustmentPermissions,
} from '../services/algapay/adjustmentAuthorization';
import {
  calculateSettlementCapacity, inspectAlgaPayAdjustmentSettlements,
} from '../services/algapay/adjustmentQuote';
import { cashEligibilityError, quoteAlgaPayAdjustmentForInput, type CashEligibilityError } from '../services/algapay/adjustmentQuoteForInput';
import { convertAlgaPayAdjustmentLeg, readAlgaPayAdjustment, releaseAlgaPayAdjustmentLeg, retryAlgaPayAdjustmentLeg } from '../services/algapay/adjustmentRecovery';
import { algaPayPaymentDisplayReference } from '../services/algapay/paymentDisplayReference';
import { submitAlgaPayAdjustment } from '../services/algapay/adjustmentSubmission';
import { AdjustmentQuoteError, maximumSettlementGross, sumMinor, type AdjustmentQuoteState } from '../services/algapay/adjustmentQuoteCalculation';

const keys = 'msp/billing:payments.adjustments';
const denied = () => permissionError('You do not have permission for this AlgaPay adjustment.', `${keys}.permissionDenied`);
const inaccessible = () => actionError('This AlgaPay settlement is unavailable or needs review.', `${keys}.sourceUnavailable`);
const disabled = () => actionError('AlgaPay adjustments are disabled for this account.', `${keys}.disabled`);
const openDispute = () => actionError('Resolve the open AlgaPay dispute before making an adjustment.', `${keys}.openDispute`);
const cashErrors = {
  pending_ach: ['pendingAch', 'Wait for the ACH payment to settle before reviewing adjustment options.'],
  ach_service_confirmation: ['achServiceConfirmation', 'Refunding ACH payments requires confirmation of support from AlgaPay.'],
  unsupported_cash_method: ['unsupportedCashMethod', 'Verify the original payment method. Cash refunds require a settled card payment.'],
  refund_connection_unavailable: ['refundConnectionUnavailable', 'Restore the AlgaPay merchant connection before requesting a refund.'],
  refunds_disabled: ['refundsDisabled', 'Enable refunds on the AlgaPay merchant connection before requesting a refund.'],
  missing_refund_grant: ['missingRefundGrant', 'Reauthorize the AlgaPay connection with refund permission before requesting a refund.'],
  missing_request_grant: ['missingRequestGrant', 'Reauthorize the AlgaPay connection with payment request permissions before requesting a repayment refund.'],
  refund_writer_unavailable: ['refundWriterUnavailable', 'Reconcile the AlgaPay connection and invoice delegation with the active writer before requesting a refund.'],
  invalid_refund_payload: ['invalidRefundPayload', 'Review the original payment reference and refund details before trying again.'],
} satisfies Record<CashEligibilityError, [string, string]>;

function cashUnavailable(code: CashEligibilityError) {
  const [messageKey, message] = cashErrors[code];
  return actionError(message, `${keys}.${messageKey}`);
}
const invalid = () => actionError('Check the adjustment details and provide a valid reason when requesting a quote.', `${keys}.invalidInput`);

function publicSource(source: AdjustmentQuoteState['source']) {
  const { invoiceId, paymentId, allocationId, connectionId, clientId, billingProfileId,
    billingProfileActive, currency, settled, allocated } = source;
  const ids = adjustmentSourceInput.parse({ invoiceId, paymentId, allocationId, connectionId });
  return { ...ids, clientId, billingProfileId, billingProfileActive, currency, settled, allocated };
}

type ScopedInput = { invoiceId: string } | { source: { invoiceId: string }; mode: AlgapayAdjustmentMode };

function withAdjustmentAdmission<Input extends ScopedInput, RawInput, Result>(
  schema: z.ZodType<Input, RawInput>,
  read: (
    trx: Knex.Transaction, tenant: string, input: Input,
    invoice: NonNullable<Awaited<ReturnType<typeof readAlgaPayAdjustmentInvoice>>>,
    modes: readonly AlgapayAdjustmentMode[], actorId: string,
  ) => Promise<Result>,
) {
  return withAuth(async (user: IUserWithRoles, { tenant }, input: RawInput) => {
    if (!isAlgaPayAdjustmentStaff(user, tenant)) return denied();
    if (!await isAlgaPayAdjustmentAdmissionEnabled(user, tenant)) {
      return disabled();
    }
    const parsed = schema.safeParse(input);
    if (!parsed.success) return invalid();

    try {
      const { knex, tenant: connectionTenant } = await createTenantKnex();
      if (connectionTenant !== tenant) return denied();

      return await knex.transaction(async trx => {
        const modes = await resolveAlgaPayAdjustmentPermissions(trx, user, tenant);
        if (!modes.length || ('mode' in parsed.data && !modes.includes(parsed.data.mode))) return denied();

        const clientScope = await createClientScopeContext(trx, tenant, user);
        const invoiceId = 'source' in parsed.data ? parsed.data.source.invoiceId : parsed.data.invoiceId;
        const invoice = await readAlgaPayAdjustmentInvoice(trx, tenant, clientScope, invoiceId);
        if (!invoice) return inaccessible();
        return read(trx, tenant, parsed.data, invoice, modes, user.user_id);
      }, { isolationLevel: 'repeatable read', readOnly: true });
    } catch {
      // Query/provider diagnostics can contain payment identifiers and untrusted text.
      return inaccessible();
    }
  });
}

async function adjustmentChoices(
  trx: Knex.Transaction, tenant: string, modes: readonly AlgapayAdjustmentMode[],
  source: AdjustmentQuoteState['source'], capacity: ReturnType<typeof calculateSettlementCapacity>,
  lineLimits: readonly { gross: number }[],
) {
  const lineCapacity = sumMinor(lineLimits.map(line => line.gross));
  const checkCash = (mode: AlgapayAdjustmentMode) =>
    cashEligibilityError(trx, tenant, { source, amounts: { cash: 1 } }, 'Adjustment', false, mode);
  const cashError = modes.includes('refund') ? await checkCash('refund') : null;
  const repaymentCashError = modes.includes('repayment') ? await checkCash('repayment') : null;
  return modes.map(mode => {
    const modeCapacity = maximumSettlementGross(capacity, mode);
    const maximumGross = mode === 'repayment' ? modeCapacity : Math.min(modeCapacity, lineCapacity);
    const minimumReason = maximumGross === 0 ? 'noCapacity'
      : mode === 'split' && maximumGross === 1 ? 'splitMinimum' : undefined;
    const modeCashError = mode === 'repayment' ? repaymentCashError : cashError;
    const cashReason = mode !== 'credit' && modeCashError ? cashErrors[modeCashError][0] : undefined;
    const reason = mode === 'split' ? minimumReason ?? cashReason : cashReason ?? minimumReason;
    const unavailableMessageKey = reason ? `${keys}.${reason}` : null;
    return { mode, capacity: { ...capacity, maximumGross: modeCapacity }, maximumGross, unavailableMessageKey };
  });
}

async function discover(
  trx: Knex.Transaction, tenant: string, invoiceId: string, modes: readonly AlgapayAdjustmentMode[],
  transactionReference?: string,
) {
  const settlements = await inspectAlgaPayAdjustmentSettlements(trx, tenant, invoiceId, transactionReference);
  if (!settlements.length) return [];
  const charges = await tenantDb(trx, tenant).table('invoice_charges')
    .where({ invoice_id: invoiceId }).select('item_id', 'description');
  const descriptions = new Map(charges.map(row => [row.item_id, row.description as string | null]));
  return Promise.all(settlements.map(async ({ state, method, settledAt, billingProfileName }) => {
    const { lines, priorCorrections, source } = state;
    const limits = getInvoiceAdjustmentLineLimits(lines, priorCorrections, source.currency);
    if (limits.kind !== 'limits') throw new AdjustmentQuoteError('unresolved_evidence', 'Invalid original line limits.');
    return {
      source: publicSource(source),
      settledAt,
      method,
      paymentDisplayReference: algaPayPaymentDisplayReference(source.connectionId, source.transactionId),
      // The v1 payment snapshots and money events carry a method type only.
      // A payer authorization's masked label does not identify this settlement.
      maskedMethodLabel: null as string | null,
      billingProfileName,
      currencyFractionDigits: currencyFractionDigits(source.currency, 'en'),
      lineLimits: limits.lines.map(line => ({ ...line, description: descriptions.get(line.lineId) ?? null })),
      choices: await adjustmentChoices(trx, tenant, modes, source, calculateSettlementCapacity(state, 'refund'), limits.lines),
    };
  }));
}

export const discoverAlgaPayInvoiceAdjustmentsAction = withAdjustmentAdmission(
  adjustmentInvoiceInput,
  async (trx, tenant, { invoiceId }, invoice, modes, actorId) => ({
    kind: 'settlements' as const,
    actorId,
    invoiceNumber: invoice.invoice_number,
    clientName: invoice.client_name,
    settlements: await discover(trx, tenant, invoiceId, modes),
  }),
);

export const discoverAlgaPayCollectionsAdjustmentsAction = withAdjustmentAdmission(
  adjustmentCollectionsInput,
  async (trx, tenant, { invoiceId, transactionReference }, invoice, modes, actorId) => ({
    kind: 'settlements' as const,
    actorId,
    invoiceNumber: invoice.invoice_number,
    clientName: invoice.client_name,
    settlements: await discover(trx, tenant, invoiceId, modes, transactionReference),
  }),
);

export const quoteAlgaPayAdjustmentAction = withAdjustmentAdmission(
  adjustmentPreviewInput,
  async (trx, tenant, preview, invoice, modes) => {
    let input;
    if ('gross' in preview) {
      input = preview;
    } else {
      const { source, selection, mode } = preview;
      const settlements = await inspectAlgaPayAdjustmentSettlements(trx, tenant, source.invoiceId);
      const settlement = settlements.find(({ state }) => state.source.connectionId === source.connectionId
        && state.source.paymentId === source.paymentId && state.source.allocationId === source.allocationId);
      if (!settlement) return inaccessible();
      const { lines, priorCorrections } = settlement.state;
      const gross = deriveSelectedLineGross(lines, priorCorrections, invoice.currency_code, selection.lines);
      if (gross === null) return actionError('Check the remaining quantities, gross amounts and original tax details.', `${keys}.lineSelectionInvalid`);
      const cash = mode === 'credit' ? 0 : mode === 'refund' ? gross : preview.cash!;
      if (mode === 'split' && cash >= gross) {
        return actionError('Enter a cash amount greater than zero and less than the selected lines total.', `${keys}.splitAmountsInvalid`);
      }
      input = { ...preview, gross, cash, futureCredit: gross - cash };
    }
    const result = await quoteAlgaPayAdjustmentForInput(trx, tenant, input, invoice.currency_code);
    if (result.kind === 'cash_unavailable') return cashUnavailable(result.code);
    if (result.kind === 'needs_resolution') {
      const error = actionError(
        'Resolve the adjustment item, revenue and tax mappings before quoting.', `${keys}.mappingRequired`,
      ) as ActionMessageErrorShape;
      return { ...error, resolutionIssues: result.issues };
    }
    if (result.kind === 'invalid') return actionError('Check the original line amounts, quantities and tax details before previewing again.', `${keys}.lineSelectionInvalid`);
    if (result.kind === 'unavailable') {
      if (result.code === 'open_dispute') return openDispute();
      return result.code === 'capacity_exceeded'
        ? actionError('Reduce the adjustment to the remaining eligible amount.', `${keys}.capacityExceeded`)
        : inaccessible();
    }
    const { source, lines, ...quote } = result.quote;
    // Resolve every authorized mode against the same read snapshot as the quote.
    const choices = await adjustmentChoices(trx, tenant, modes, source, quote.capacity, quote.lineLimits);
    return { kind: 'quoted' as const, choices, quote: {
      ...quote,
      source: publicSource(source),
      lines: lines.map(({ lineId, quantity, currency, gross, revenue, discount, taxes, cash, futureCredit }) => ({
        lineId, quantity, currency, gross, revenue, discount,
        taxes: taxes.map(({ taxId, amount, cash, futureCredit }) => ({ taxId, amount, cash, futureCredit })),
        cash, futureCredit,
      })),
    } };
  },
);

const invalidSubmission = () => actionError('Check the adjustment details and provide a valid reason.', `${keys}.invalidSubmission`);

export const submitAlgaPayAdjustmentAction = withAuth(async (
  user: IUserWithRoles, { tenant }, input: z.input<typeof adjustmentSubmissionInput>,
) => {
  try {
    const result = await submitAlgaPayAdjustment(user, tenant, input);
    if (result.kind === 'reserved') return result;
    switch (result.code) {
      case 'permission_denied': return denied();
      case 'disabled': return disabled();
      case 'source_unavailable': return inaccessible();
      case 'invalid_input': return invalidSubmission();
      case 'open_dispute': return openDispute();
      case 'mapping_required':
        return actionError('Resolve the adjustment item, revenue and tax mappings before quoting.', `${keys}.mappingRequired`);
      case 'stale_quote':
        return actionError('The adjustment quote has changed. Refresh it and review the updated amounts.', `${keys}.staleQuote`);
      case 'submission_conflict':
        return actionError('This submission key was already used for a different adjustment.', `${keys}.submissionConflict`);
      default: return cashUnavailable(result.code);
    }
  } catch {
    // Database diagnostics can include payment identifiers and untrusted text.
    return actionError('The adjustment could not be reserved. Try again with the same submission key.', `${keys}.submissionFailed`);
  }
});

const readAdjustment = withAuth(async (
  user: IUserWithRoles, { tenant }, input: z.input<typeof adjustmentReceiptInput>,
) => {
  if (!isAlgaPayAdjustmentStaff(user, tenant)) return { kind: 'rejected', code: 'permission_denied' } as const;
  const parsed = adjustmentReceiptInput.safeParse(input);
  if (!parsed.success) return { kind: 'rejected', code: 'invalid_input' } as const;
  const locator = 'adjustmentId' in parsed.data ? parsed.data.adjustmentId : parsed.data;
  const savedReceipt = typeof locator !== 'string';
  if (savedReceipt && !await isAlgaPayAdjustmentReceiptEnabled(user, tenant)) {
    return { kind: 'rejected', code: 'permission_denied' } as const;
  }
  try {
    const { knex, tenant: connectionTenant } = await createTenantKnex();
    if (connectionTenant !== tenant) return { kind: 'rejected', code: 'permission_denied' } as const;
    const canOfferRetry = await (savedReceipt
      ? isAlgaPayAdjustmentAdmissionOpen(user, tenant)
      : isAlgaPayAdjustmentAdmissionEnabled(user, tenant));
    return await readAlgaPayAdjustment(knex, tenant, user, locator, canOfferRetry)
      ?? { kind: 'rejected', code: 'permission_denied' } as const;
  } catch {
    return { kind: 'rejected', code: 'source_unavailable' } as const;
  }
});

export async function readAlgaPayAdjustmentAction(input: z.input<typeof adjustmentReceiptInput>) {
  try {
    return await readAdjustment(input);
  } catch (error) {
    // Next.js can redact thrown action errors in production. Return access loss
    // explicitly so the client can discard previously authorized data.
    if (error instanceof AuthenticationError) return { kind: 'rejected', code: 'permission_denied' } as const;
    throw error;
  }
}

function withAdjustmentRecovery<Input, RawInput, Result>(
  schema: z.ZodType<Input, RawInput>,
  recover: (knex: Knex, tenant: string, user: IUserWithRoles, input: Input) => Promise<Result>,
) {
  return withAuth(async (
    user: IUserWithRoles, { tenant }, input: RawInput,
  ) => {
    if (!isAlgaPayAdjustmentStaff(user, tenant)) return { kind: 'rejected', code: 'permission_denied' } as const;
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { kind: 'rejected', code: 'invalid_input' } as const;
    try {
      const { knex, tenant: connectionTenant } = await createTenantKnex();
      if (connectionTenant !== tenant) return { kind: 'rejected', code: 'permission_denied' } as const;
      return await recover(knex, tenant, user, parsed.data);
    } catch {
      return { kind: 'rejected', code: 'source_unavailable' } as const;
    }
  });
}

export const retryAlgaPayAdjustmentLegAction = withAdjustmentRecovery(adjustmentRetryInput, retryAlgaPayAdjustmentLeg);
export const convertAlgaPayAdjustmentLegAction = withAdjustmentRecovery(adjustmentConvertInput, convertAlgaPayAdjustmentLeg);

export const releaseAlgaPayAdjustmentLegAction = withAdjustmentRecovery(adjustmentReleaseInput, releaseAlgaPayAdjustmentLeg);
