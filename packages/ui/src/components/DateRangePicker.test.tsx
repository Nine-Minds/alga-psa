/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DateRangePicker, StringDateRangePicker } from './DateRangePicker';

vi.mock('../lib/i18n/client', () => ({
  useOptionalI18n: () => ({ locale: 'en' }),
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key,
  }),
}));

vi.mock('../ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }),
}));

const from = () => screen.getByRole('combobox', { name: 'From date' }) as HTMLInputElement;
const to = () => screen.getByRole('combobox', { name: 'To date' }) as HTMLInputElement;

afterEach(cleanup);

describe('DateRangePicker', () => {
  it('empties one end and keeps the other', () => {
    const onChange = vi.fn();
    const range = { from: new Date(2026, 11, 1), to: new Date(2026, 11, 24) };
    render(<DateRangePicker value={range} onChange={onChange} />);

    const [clearFrom, clearTo] = screen.getAllByRole('button', { name: 'Clear' });
    fireEvent.click(clearFrom);
    expect(onChange).toHaveBeenLastCalledWith({ from: undefined, to: range.to });
    fireEvent.click(clearTo);
    expect(onChange).toHaveBeenLastCalledWith({ from: range.from, to: undefined });
  });

  it('names its ends inside the fields only while nothing stands above them', () => {
    const empty = { from: undefined, to: undefined };
    render(<DateRangePicker value={empty} onChange={() => {}} />);
    expect([from().placeholder, to().placeholder]).toEqual(['From date', 'To date']);
    cleanup();

    render(<DateRangePicker label="Period" value={empty} onChange={() => {}} />);
    expect([from().placeholder, to().placeholder]).toEqual(['mm/dd/yyyy', 'mm/dd/yyyy']);
  });
});

describe('StringDateRangePicker', () => {
  it('gives days as yyyy-MM-dd and an open end as empty text', () => {
    const onChange = vi.fn();
    render(<StringDateRangePicker value={{ from: '2026-12-01', to: '' }} onChange={onChange} />);
    expect([from().value, to().value]).toEqual(['12/01/2026', '']);

    fireEvent.change(to(), { target: { value: '12/24/2026' } });
    fireEvent.blur(to());
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-12-01', to: '2026-12-24' });

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenLastCalledWith({ from: '', to: '' });
  });
});
