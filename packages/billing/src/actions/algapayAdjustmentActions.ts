'use server';

import { withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import { createTenantKnex, type AlgapayAdjustmentMode } from '@alga-psa/db';
import { actionError, permissionError, type ActionMessageErrorShape } from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { z } from 'zod';
import { getInvoiceAdjustmentLineLimits } from '../lib/invoiceAdjustmentAllocation';
import {
  adjustmentConvertInput, adjustmentDetailInput, adjustmentRetryInput, adjustmentReleaseInput, adjustmentCollectionsInput, adjustmentInvoiceInput, adjustmentQuoteInput, adjustmentSourceInput, adjustmentSubmissionInput,
} from '../services/algapay/adjustmentActionInput';
import {
  isAlgaPayAdjustmentAdmissionEnabled, isAlgaPayAdjustmentStaff,
  readAlgaPayAdjustmentInvoice, resolveAlgaPayAdjustmentPermissions,
} from '../services/algapay/adjustmentAuthorization';
import {
  calculateSettlementCapacity, inspectAlgaPayAdjustmentSettlements,
} from '../services/algapay/adjustmentQuote';
import { quoteAlgaPayAdjustmentForInput, type CashEligibilityError } from '../services/algapay/adjustmentQuoteForInput';
import { convertAlgaPayAdjustmentLeg, readAlgaPayAdjustment, releaseAlgaPayAdjustmentLeg, retryAlgaPayAdjustmentLeg } from '../services/algapay/adjustmentRecovery';
import { submitAlgaPayAdjustment } from '../services/algapay/adjustmentSubmission';
import { AdjustmentQuoteError, sumMinor, type AdjustmentQuoteState } from '../services/algapay/adjustmentQuoteCalculation';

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
    modes: readonly AlgapayAdjustmentMode[],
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
        return read(trx, tenant, parsed.data, invoice, modes);
      }, { isolationLevel: 'repeatable read', readOnly: true });
    } catch {
      // Query/provider diagnostics can contain payment identifiers and untrusted text.
      return inaccessible();
    }
  });
}

async function discover(
  trx: Knex.Transaction, tenant: string, invoiceId: string, modes: readonly AlgapayAdjustmentMode[],
  transactionReference?: string,
) {
  const settlements = await inspectAlgaPayAdjustmentSettlements(trx, tenant, invoiceId, transactionReference);
  return settlements.map(({ state, method, settledAt, billingProfileName }) => {
    const { lines, priorCorrections, source } = state;
    const limits = getInvoiceAdjustmentLineLimits(lines, priorCorrections, source.currency);
    if (limits.kind !== 'limits') throw new AdjustmentQuoteError('unresolved_evidence', 'Invalid original line limits.');
    const lineCapacity = sumMinor(limits.lines.map(line => line.gross));
    return {
      source: publicSource(source),
      settledAt,
      method,
      billingProfileName,
      currencyFractionDigits: currencyFractionDigits(source.currency, 'en'),
      lineLimits: limits.lines,
      choices: modes.map(mode => {
        const capacity = calculateSettlementCapacity(state, mode);
        const maximumGross = mode === 'repayment' ? capacity.maximumGross : Math.min(capacity.maximumGross, lineCapacity);
        return {
          mode, capacity, maximumGross,
          unavailableMessageKey: maximumGross < (mode === 'split' ? 2 : 1) ? `${keys}.noCapacity` : null,
        };
      }),
    };
  });
}

export const discoverAlgaPayInvoiceAdjustmentsAction = withAdjustmentAdmission(
  adjustmentInvoiceInput,
  async (trx, tenant, { invoiceId }, invoice, modes) => ({
    kind: 'settlements' as const,
    invoiceNumber: invoice.invoice_number,
    clientName: invoice.client_name,
    settlements: await discover(trx, tenant, invoiceId, modes),
  }),
);

export const discoverAlgaPayCollectionsAdjustmentsAction = withAdjustmentAdmission(
  adjustmentCollectionsInput,
  async (trx, tenant, { invoiceId, transactionReference }, invoice, modes) => ({
    kind: 'settlements' as const,
    invoiceNumber: invoice.invoice_number,
    clientName: invoice.client_name,
    settlements: await discover(trx, tenant, invoiceId, modes, transactionReference),
  }),
);

export const quoteAlgaPayAdjustmentAction = withAdjustmentAdmission(
  adjustmentQuoteInput,
  async (trx, tenant, input, invoice) => {
    const result = await quoteAlgaPayAdjustmentForInput(trx, tenant, input, invoice.currency_code);
    if (result.kind === 'cash_unavailable') return cashUnavailable(result.code);
    if (result.kind === 'needs_resolution') {
      const error = actionError(
        'Resolve the adjustment item, revenue and tax mappings before quoting.', `${keys}.mappingRequired`,
      ) as ActionMessageErrorShape;
      return { ...error, resolutionIssues: result.issues };
    }
    if (result.kind === 'invalid') return invalid();
    if (result.kind === 'unavailable') {
      if (result.code === 'open_dispute') return openDispute();
      return result.code === 'capacity_exceeded'
        ? actionError('Reduce the adjustment to the remaining eligible amount.', `${keys}.capacityExceeded`)
        : inaccessible();
    }
    const { source, lines, ...quote } = result.quote;
    return { kind: 'quoted' as const, quote: {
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

export const readAlgaPayAdjustmentAction = withAuth(async (
  user: IUserWithRoles, { tenant }, input: z.input<typeof adjustmentDetailInput>,
) => {
  if (!isAlgaPayAdjustmentStaff(user, tenant)) return { kind: 'rejected', code: 'permission_denied' } as const;
  const parsed = adjustmentDetailInput.safeParse(input);
  if (!parsed.success) return { kind: 'rejected', code: 'invalid_input' } as const;
  try {
    const { knex, tenant: connectionTenant } = await createTenantKnex();
    if (connectionTenant !== tenant) return { kind: 'rejected', code: 'permission_denied' } as const;
    const admissionEnabled = await isAlgaPayAdjustmentAdmissionEnabled(user, tenant);
    return await readAlgaPayAdjustment(knex, tenant, user, parsed.data.adjustmentId, admissionEnabled)
      ?? { kind: 'rejected', code: 'permission_denied' } as const;
  } catch {
    return { kind: 'rejected', code: 'source_unavailable' } as const;
  }
});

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
