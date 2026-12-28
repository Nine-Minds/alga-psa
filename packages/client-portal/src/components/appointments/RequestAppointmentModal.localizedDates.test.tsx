// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const { language } = vi.hoisted(() => ({ language: { current: 'en' } }));

vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ children, footer }: any) => <div>{children}{footer}</div>, DialogContent: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick, disabled }: any) => <button onClick={onClick} disabled={disabled}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertTitle: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Calendar', () => ({ Calendar: () => null }));
vi.mock('@alga-psa/ui/components/TextArea', () => ({ TextArea: () => null }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: () => null }));
vi.mock('@alga-psa/ui/components/onboarding/WizardProgress', () => ({ WizardProgress: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { formatDateValue } = await vi.importActual<any>('@alga-psa/ui/lib/i18n/formatDateValue');
  return {
    useTranslation: () => ({ t: (key: string) => key }),
    useFormatters: () => ({
      formatDate: (date: Date, options: Intl.DateTimeFormatOptions) => formatDateValue(date, language.current, options),
    }),
  };
});
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: String }) }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  getAvailableServicesAndTickets: async () => ({ success: true, data: {
    services: [{ service_id: 'svc', service_name: 'Onsite visit' }],
    default_service_id: 'svc', show_service_rates: false, tickets: [],
  } }),
  getAvailableDatesForService: async () => ({ success: true, data: ['2026-12-24'] }),
  getAvailableTimeSlotsForDate: async () => ({ success: true, data: {
    timeSlots: [{ time: '10:00', startTime: '2026-12-24T10:00:00Z', duration: 60, available: true }],
    technicians: [],
  } }),
}));
import { RequestAppointmentModal } from './RequestAppointmentModal';
afterEach(cleanup);

const clickNext = async () => {
  const next = await screen.findByRole('button', { name: 'common.next' });
  await vi.waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(next);
};

it.each([
  ['en', 'December 24, 2026', 'Thursday, December 24, 2026'],
  ['de', '24. Dezember 2026', 'Donnerstag, 24. Dezember 2026'],
])('prints the chosen date in the reader\'s language on every step (%s)', async (locale, long, full) => {
  language.current = locale;
  render(<RequestAppointmentModal open onOpenChange={() => {}} initialDate={new Date(2026, 11, 24)} />);

  await clickNext();
  expect(await screen.findByText(`step2.selectedDate: ${long}`)).toBeTruthy();

  await clickNext();
  expect(await screen.findByText(full)).toBeTruthy();

  fireEvent.click(await screen.findByRole('button', { name: /10:00/ }));
  await clickNext();
  expect(await screen.findByText(`${full} step4.at 10:00`)).toBeTruthy();
});
