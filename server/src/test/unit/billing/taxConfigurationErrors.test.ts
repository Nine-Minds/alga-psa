import { describe, expect, it, vi } from 'vitest';
import { InvalidDefaultTaxRateError } from '@alga-psa/shared/billingClients/defaultTaxRate';
import { ManualInvoiceError } from '@alga-psa/billing/errors/manualInvoiceErrors';
import { invoiceGenerationActionErrorFrom } from '@alga-psa/billing/actions/invoiceGenerationActionErrors';
import { recurringRunFailureFromThrown } from '@alga-psa/billing/actions/recurringBillingRunFailure';
import { translateManualInvoiceFailure } from '@alga-psa/billing/components/billing-dashboard/manualInvoiceErrorTranslation';

const run = {
  runId: 'run', tenantId: 'tenant', executionIdentityKey: 'window', executionWindowKind: 'client_cadence_window',
} as const;

describe('tax configuration errors reach the user', () => {
  it.each([
    ['NO_TAX_RATE', new ManualInvoiceError('NO_TAX_RATE', 'No rate', { region: 'US-NY', date: '2026-12-31' })],
    ['INVALID_DEFAULT_TAX_RATE', new ManualInvoiceError('INVALID_DEFAULT_TAX_RATE', 'Bad default')],
    ['INVALID_DEFAULT_TAX_RATE', new InvalidDefaultTaxRateError('Bad default')],
  ])('a recurring run reports %s as a coded failure', (code, error) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(recurringRunFailureFromThrown(error, run)).toMatchObject({ code, errorMessage: error.message });
  });

  it('keeps the English sentence for a period NO_TAX_RATE, which has no date to translate with', () => {
    const error = new ManualInvoiceError('NO_TAX_RATE', 'No rate in period', { startDate: 'a', endDate: 'b' });

    expect(invoiceGenerationActionErrorFrom(error)).toEqual({ actionError: 'No rate in period' });
  });

  it('leaves database errors unexpected and keeps their SQL out of the run', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = Object.assign(new Error('select * from "clients" - canceling statement due to lock timeout'), { code: '55P03' });

    const failure = recurringRunFailureFromThrown(error, run);

    expect(failure.code).toBe('UNEXPECTED');
    expect(failure.errorMessage).not.toContain('select');
  });

  it('translates INVALID_DEFAULT_TAX_RATE in the manual invoice screen', () => {
    const t = vi.fn(() => 'translated');

    expect(translateManualInvoiceFailure(t, { code: 'INVALID_DEFAULT_TAX_RATE', message: 'x' })).toBe('translated');
    expect(t).toHaveBeenCalledWith('manualInvoices.errors.INVALID_DEFAULT_TAX_RATE', { defaultValue: 'x' });
  });
});
