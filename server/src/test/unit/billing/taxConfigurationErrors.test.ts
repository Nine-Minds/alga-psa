import { describe, expect, it, vi } from 'vitest';
import { InvalidDefaultTaxRateError } from '@alga-psa/shared/billingClients/defaultTaxRate';
import { ManualInvoiceError } from '@alga-psa/billing/errors/manualInvoiceErrors';
import { invoiceGenerationActionErrorFrom } from '@alga-psa/billing/actions/invoiceGenerationActionErrors';
import { recurringRunFailureFromThrown } from '@alga-psa/billing/actions/recurringBillingRunFailure';
import { translateManualInvoiceFailure } from '@alga-psa/billing/components/billing-dashboard/manualInvoiceErrorTranslation';
import enInvoicing from '../../../../public/locales/en/msp/invoicing.json';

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

  const rate = { rate: 'New York Tax 8.875% (US-NY)', rateDate: '2024-06-01' };
  it.each([
    ['INVALID_DEFAULT_TAX_RATE', 'ended', 'INVALID_DEFAULT_TAX_RATE_ENDED'],
    ['INVALID_DEFAULT_TAX_RATE', 'not_started', 'INVALID_DEFAULT_TAX_RATE_NOT_STARTED'],
    ['INVALID_DEFAULT_TAX_RATE', 'inactive', 'INVALID_DEFAULT_TAX_RATE_INACTIVE'],
    ['INVALID_DEFAULT_TAX_RATE', 'region_inactive', 'INVALID_DEFAULT_TAX_RATE_REGION_INACTIVE'],
    ['INVALID_DEFAULT_TAX_RATE', 'currency', 'INVALID_DEFAULT_TAX_RATE_CURRENCY'],
    ['INVALID_DEFAULT_TAX_RATE', 'location_only', 'INVALID_DEFAULT_TAX_RATE_LOCATION_ONLY'],
    ['NO_TAX_RATE', 'ended', 'NO_TAX_RATE_DEFAULT_ENDED'],
    ['NO_TAX_RATE', 'inactive', 'NO_TAX_RATE_DEFAULT_INACTIVE'],
    ['NO_TAX_RATE', 'currency', 'NO_TAX_RATE'],
  ] as const)('%s for a %s default picks %s and keeps its code', (code, rateProblem, key) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const params = { region: 'US-NY', date: '2027-01-01', ...rate, rateProblem };
    const error = new ManualInvoiceError(code, 'reason', params);
    const t = vi.fn(() => 'translated');

    translateManualInvoiceFailure(t, { code, params, message: 'reason' });

    expect(t).toHaveBeenCalledWith(`manualInvoices.errors.${key}`, { ...params, defaultValue: 'reason' });
    expect(invoiceGenerationActionErrorFrom(error)).toMatchObject({
      messageKey: `msp/invoicing:manualInvoices.errors.${key}`,
    });
    expect(recurringRunFailureFromThrown(error, run)).toMatchObject({ code, params });
    expect(enInvoicing.manualInvoices.errors[key]).toEqual(expect.any(String));
  });

  it('names the rate for an initializer error that reaches a recurring run', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = new InvalidDefaultTaxRateError('Bad default', {
      taxRateId: 'rate', label: rate.rate, regionCode: 'US-NY', problem: 'ended', date: rate.rateDate, source: 'tenant',
    });

    expect(recurringRunFailureFromThrown(error, run)).toMatchObject({
      code: 'INVALID_DEFAULT_TAX_RATE',
      errorMessage: expect.stringContaining(`${rate.rate} ended on ${rate.rateDate}`),
      params: { ...rate, rateProblem: 'ended' },
    });
  });
});
