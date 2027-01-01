/* @vitest-environment jsdom */

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const addTaxRateAsync = vi.hoisted(() => vi.fn());

vi.mock('../../lib/billingHelpers', () => ({
  addTaxRateAsync,
  getActiveTaxRegionsAsync: vi.fn(async () => [{ region_code: 'R1', region_name: 'Region one' }]),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ onValueChange }: { onValueChange: (value: string) => void }) => (
    <button type="button" onClick={() => onValueChange('R1')}>Pick region</button>
  ),
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));

vi.mock('@alga-psa/ui/components/NumericInput', () => ({
  NumericInput: ({ onChange }: { onChange: (value: number) => void }) => (
    <input aria-label="Percentage" onChange={(event) => onChange(Number(event.target.value))} />
  ),
}));

import TaxRateCreateForm from './TaxRateCreateForm';

const onSuccess = vi.fn(async () => {});
const onError = vi.fn();

const submit = () => {
  const { container } = render(<TaxRateCreateForm canCreate onSuccess={onSuccess} onError={onError} onCancel={vi.fn()} />);
  fireEvent.click(screen.getByText('Pick region'));
  fireEvent.change(screen.getByLabelText('Percentage'), { target: { value: '10' } });
  fireEvent.submit(container.querySelector('form') as HTMLFormElement);
};

describe('TaxRateCreateForm returned errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports a returned permission error through onError, not onSuccess', async () => {
    addTaxRateAsync.mockResolvedValueOnce({ permissionError: 'Permission denied: Cannot create tax rates' });

    submit();

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0][0].message).toBe('Permission denied: Cannot create tax rates');
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('calls onSuccess when the rate is created', async () => {
    addTaxRateAsync.mockResolvedValueOnce({ tax_rate_id: 'rate-1' });

    submit();

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(onError).not.toHaveBeenCalled();
  });
});
