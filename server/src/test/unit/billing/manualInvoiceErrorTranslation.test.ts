import { describe, expect, it, vi } from 'vitest';
import { translateManualInvoiceFailure } from '../../../../../packages/billing/src/components/billing-dashboard/manualInvoiceErrorTranslation';

describe('manual invoice error translation', () => {
  it('renders the specific billing-email message instead of the generic generation error', () => {
    const t = vi.fn((key: string, options?: Record<string, unknown>) => {
      if (key === 'manualInvoices.errors.NO_BILLING_EMAIL') {
        return `${options?.clientName} has no billing email. Set a billing contact, a client billing email, or an email on the billing or default location, then try again.`;
      }
      return 'Error generating invoice';
    });

    const message = translateManualInvoiceFailure(t, {
      success: false,
      code: 'NO_BILLING_EMAIL',
      params: { clientName: 'Omni Energy Partners' },
      message: 'server fallback',
      error: 'server fallback',
    });

    expect(message).toContain('Omni Energy Partners has no billing email');
    expect(message).not.toBe('Error generating invoice');
  });

  it('renders approval remediation using a numeric plural count', () => {
    const t = vi.fn((key: string, options?: Record<string, unknown>) =>
      key === 'automaticInvoices.executionRows.blockedUntilApproval' && options?.count === 2
        ? 'Two entries still require approval' : 'Wrong translation');
    expect(translateManualInvoiceFailure(t, {
      code: 'TIME_APPROVAL_REQUIRED', params: { count: '2' }, message: 'server fallback',
    })).toBe('Two entries still require approval');
  });

  it('localizes a changed invoice source with refresh guidance', () => {
    const t = vi.fn((_key: string) => 'Localized refresh guidance');

    expect(translateManualInvoiceFailure(t, {
      code: 'SOURCE_CHANGED', message: 'A source changed.',
    })).toBe('Localized refresh guidance');
    expect(t).toHaveBeenCalledWith('manualInvoices.errors.SOURCE_CHANGED', {
      defaultValue: 'A source changed.',
    });
  });

  it('keeps the region in a tax coverage gap when the server names one', () => {
    const t = vi.fn((key: string) => key);
    const failure = { code: 'TAX_RATE_COVERAGE_GAP' as const, message: 'server fallback' };

    expect(translateManualInvoiceFailure(t, { ...failure, params: { region: 'US-NY' } }))
      .toBe('manualInvoices.errors.TAX_RATE_COVERAGE_GAP_REGION');
    expect(translateManualInvoiceFailure(t, { ...failure, params: { region: '' } }))
      .toBe('manualInvoices.errors.TAX_RATE_COVERAGE_GAP');
  });

  it('renders the support reference for unexpected failures', () => {
    const t = vi.fn((_key: string, options?: Record<string, unknown>) => (
      `Something went wrong generating the invoice. Quote reference ${options?.ref} when contacting support.`
    ));

    const message = translateManualInvoiceFailure(t, {
      success: false,
      code: 'UNEXPECTED',
      params: { ref: 'a1b2c3d4' },
      message: 'Unexpected error generating invoice',
      error: 'Unexpected error generating invoice',
      ref: 'a1b2c3d4',
    });

    expect(message).toContain('a1b2c3d4');
  });

  it('shows the server fallback verbatim for unknown codes', () => {
    const t = vi.fn(() => 'Error generating invoice');

    const message = translateManualInvoiceFailure(t, {
      success: false,
      code: 'FUTURE_CODE' as never,
      message: 'A newer server supplied this exact message',
      error: 'A newer server supplied this exact message',
    });

    expect(message).toBe('A newer server supplied this exact message');
    expect(t).not.toHaveBeenCalled();
  });
});
