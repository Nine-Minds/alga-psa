'use server';

import { withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { currencyFractionDigits, isSupportedCurrency } from '@alga-psa/core/formatters';
import { createTenantKnex, type AlgapayAdjustmentMode } from '@alga-psa/db';
import { actionError, permissionError, type ActionMessageErrorShape } from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { z } from 'zod';
import { getInvoiceAdjustmentLineLimits } from '../lib/invoiceAdjustmentAllocation';
import {
  adjustmentCollectionsInput, adjustmentInvoiceInput, adjustmentQuoteInput, adjustmentSourceInput,
} from '../services/algapay/adjustmentActionInput';
import {
  isAlgaPayAdjustmentAdmissionEnabled, isAlgaPayAdjustmentStaff,
  readAlgaPayAdjustmentInvoice, resolveAlgaPayAdjustmentPermissions,
} from '../services/algapay/adjustmentAuthorization';
import {
  calculateSettlementCapacity, inspectAlgaPayAdjustmentSettlements, quoteAlgaPayAdjustment,
} from '../services/algapay/adjustmentQuote';
import { readAlgaPayAdjustmentQuoteMapping } from '../services/algapay/adjustmentQuoteMapping';
import { AdjustmentQuoteError, sumMinor, type AdjustmentQuoteState } from '../services/algapay/adjustmentQuoteCalculation';

const keys = 'msp/billing:payments.adjustments';
const denied = () => permissionError('You do not have permission for this AlgaPay adjustment.', `${keys}.permissionDenied`);
const inaccessible = () => actionError('This AlgaPay settlement is unavailable or needs review.', `${keys}.sourceUnavailable`);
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
      return actionError('AlgaPay adjustments are disabled for this account.', `${keys}.disabled`);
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
    const currency = invoice.currency_code;
    if (!isSupportedCurrency(currency)) return inaccessible();
    const { gross, cash, futureCredit } = input;
    const amounts = { currency, fractionDigits: currencyFractionDigits(currency, 'en'), gross, cash, futureCredit };
    const result = await quoteAlgaPayAdjustment(trx, tenant, input.source, input.mode === 'repayment'
      ? { ...amounts, mode: input.mode }
      : {
        ...amounts,
        mode: input.mode,
        selection: input.selection.kind === 'custom'
          ? { ...input.selection, mapping: await readAlgaPayAdjustmentQuoteMapping(trx, tenant, invoice.invoice_id) }
          : input.selection,
      });
    if (result.kind === 'needs_resolution') {
      const error = actionError(
        'Resolve the adjustment item, revenue and tax mappings before quoting.', `${keys}.mappingRequired`,
      ) as ActionMessageErrorShape;
      return { ...error, resolutionIssues: result.issues };
    }
    if (result.kind === 'invalid') return invalid();
    if (result.kind === 'unavailable') {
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
