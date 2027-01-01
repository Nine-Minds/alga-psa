/* @vitest-environment jsdom */

/** The next due date in the dialog is a calendar day and must not move with the viewer's timezone. */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { interpolateFallback } from '@alga-psa/ui/lib/i18n/interpolateFallback';

const language = vi.hoisted(() => ({ current: 'en' }));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { formatCalendarDateValue, formatDateValue } = await vi.importActual<any>('@alga-psa/ui/lib/i18n/formatDateValue');
  const { countryDateFormat } = await vi.importActual<any>('@alga-psa/core/i18n/countryDateFormat');
  const country = () => countryDateFormat(language.current === 'de' ? 'DE' : 'US');
  return {
    useOptionalI18n: () => ({ locale: language.current }),
    useTranslation: () => ({
      t: (key: string, options?: any) => (typeof options === 'string' ? options : interpolateFallback(options?.defaultValue ?? key, options)),
    }),
    useFormatters: () => ({
      formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) => formatDateValue(date, language.current, options, country()),
      formatCalendarDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
        formatCalendarDateValue(date, language.current, options, country()),
    }),
  };
});
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, onChange }: { id: string; onChange: (date: Date | undefined) => void }) => (
    <input id={id} type="date" onChange={event => onChange(event.target.value ? new Date(event.target.value + 'T00:00:00') : undefined)} />
  ),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer }: any) => <div>{children}{footer}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

import { MaintenanceCompletionDialog } from './MaintenanceCompletionDialog';

const occurrence = {
  occurrence_id: '00000000-0000-4000-8000-000000000001',
  frequency: 'monthly',
  frequency_interval: 1,
} as any;

const originalTz = process.env.TZ;
afterEach(() => {
  cleanup();
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe('next due date in the completion dialog', () => {
  it('links a missing performed date and stops completion', () => {
    const onComplete = vi.fn();
    const { container } = render(
      <MaintenanceCompletionDialog occurrence={occurrence} isOpen onClose={vi.fn()} onComplete={onComplete} idPrefix="test" />,
    );
    const date = container.querySelector('#test-maintenance-performed-date')!;
    fireEvent.change(date, { target: { value: '2026-12-24' } });
    fireEvent.change(date, { target: { value: '' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onComplete).not.toHaveBeenCalled();
    expect(container.querySelector('[data-field-link]')?.textContent).toBe('Performed date');
  });

  it.each([
    ['America/New_York', 'en', 'Jan 24, 2027'],
    ['UTC', 'en', 'Jan 24, 2027'],
    ['Pacific/Auckland', 'en', 'Jan 24, 2027'],
    ['America/New_York', 'de', '24.01.2027'],
  ])('shows the same day in %s (%s)', (timeZone, locale, expected) => {
    process.env.TZ = timeZone;
    language.current = locale;
    const { container } = render(
      <MaintenanceCompletionDialog occurrence={occurrence} isOpen onClose={vi.fn()} onComplete={vi.fn()} idPrefix="test" />,
    );
    const performed = container.querySelector('#test-maintenance-performed-date')!;
    fireEvent.change(performed, { target: { value: '12/24/2026' } });
    fireEvent.blur(performed);
    expect(container.querySelector('strong')?.textContent).toBe(expected);
  });
});

describe('performed date', () => {
  it('hands over the typed day as yyyy-MM-dd and refuses an empty one', async () => {
    language.current = 'en';
    const onComplete = vi.fn().mockResolvedValue(undefined);
    render(<MaintenanceCompletionDialog occurrence={occurrence} isOpen onClose={vi.fn()} onComplete={onComplete} idPrefix="test" />);
    const performed = screen.getByLabelText('Performed date');
    const complete = screen.getByRole('button', { name: 'Complete' });

    fireEvent.change(performed, { target: { value: '' } });
    fireEvent.blur(performed);
    fireEvent.click(complete);
    expect(screen.getByText('A performed date is required.')).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();

    fireEvent.change(performed, { target: { value: '12/24/2026' } });
    fireEvent.blur(performed);
    fireEvent.click(complete);
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ performedDate: '2026-12-24' })));
  });
});
