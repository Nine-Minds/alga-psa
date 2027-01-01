// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ children }: any) => <div>{children}</div>, DialogContent: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertTitle: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Calendar', () => ({ Calendar: () => null }));
vi.mock('@alga-psa/ui/components/TextArea', () => ({ TextArea: () => null }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: () => null }));
vi.mock('@alga-psa/ui/components/onboarding/WizardProgress', () => ({ WizardProgress: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, options, onValueChange, value }: any) => (
  <select aria-label={id} value={value} onChange={e => onValueChange(e.target.value)}>
    {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>
) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  useFormatters: () => ({ formatDate: String }),
}));
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: String }) }));
const setupError = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/client-portal/actions', () => ({
  getAvailableServicesAndTickets: async () => setupError() ?? ({ success: true, data: {
    services: [], default_service_id: null, show_service_rates: false,
    tickets: Array.from({ length: 6 }, (_, index) => ({
      ticket_id: `id-${index}`, ticket_number: `NEW-${index}`, title: `Imported ticket ${index}`,
      source_ticket_numbers: index < 2 ? ['OLD-42'] : [],
    })),
  } }),
}));
import { RequestAppointmentModal } from './RequestAppointmentModal';
afterEach(cleanup);

it('searches source numbers and keeps overlapping numbers as distinct selectable tickets', async () => {
  render(<RequestAppointmentModal open onOpenChange={() => {}} />);
  const input = await screen.findByPlaceholderText('step1.searchTickets');
  fireEvent.change(input, { target: { value: 'old-42' } });
  const select = screen.getByRole('combobox', { name: 'appointment-ticket-select' });
  expect(within(select).getAllByRole('option').map(option => option.textContent)).toEqual([
    'step1.noTicket', 'NEW-0 - Imported ticket 0', 'NEW-1 - Imported ticket 1',
  ]);
  fireEvent.change(select, { target: { value: 'id-1' } });
  expect((select as HTMLSelectElement).value).toBe('id-1');
  fireEvent.change(input, { target: { value: 'NEW-5' } });
  expect(within(select).getAllByRole('option')).toHaveLength(2);
  fireEvent.change(input, { target: { value: 'missing' } });
  expect(within(select).getAllByRole('option')).toHaveLength(1);
  expect(screen.getByText('step1.noTicketsFound')).toBeTruthy();
});

it('uses the specific translated appointment refusal in the form', async () => {
  setupError.mockReturnValueOnce({ success: false, error: 'Contact information not found', messageKey: 'errors.contactMissing' });
  render(<RequestAppointmentModal open onOpenChange={() => {}} />);
  expect(await screen.findByText('errors.contactMissing')).toBeTruthy();
  expect(screen.queryByText('Contact information not found')).toBeNull();
});
