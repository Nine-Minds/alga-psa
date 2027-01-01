// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IContact } from '@alga-psa/types';
import type { LoanerOutRow } from '../actions';
import { LoanersManager } from './LoanersManager';

const mocks = vi.hoisted(() => ({
  getUnitDetail: vi.fn(),
  listLoanerClientContacts: vi.fn(),
  listStockLocations: vi.fn(),
  loanOut: vi.fn(),
  loanReturn: vi.fn(),
  loanersOutReport: vi.fn(),
  searchInStockUnits: vi.fn(),
  updateLoanDueDate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../actions', () => ({
  getUnitDetail: (...args: unknown[]) => mocks.getUnitDetail(...args),
  listLoanerClientContacts: (...args: unknown[]) => mocks.listLoanerClientContacts(...args),
  listStockLocations: (...args: unknown[]) => mocks.listStockLocations(...args),
  loanOut: (...args: unknown[]) => mocks.loanOut(...args),
  loanReturn: (...args: unknown[]) => mocks.loanReturn(...args),
  loanersOutReport: (...args: unknown[]) => mocks.loanersOutReport(...args),
  searchInStockUnits: (...args: unknown[]) => mocks.searchInStockUnits(...args),
  updateLoanDueDate: (...args: unknown[]) => mocks.updateLoanDueDate(...args),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, fallback?: string | { defaultValue?: string }, values?: Record<string, unknown>) =>
    ((typeof fallback === 'object' ? fallback.defaultValue : fallback) ?? _key).replace(/{{(\w+)}}/g, (_match, name) => String(values?.[name] ?? ''));
  return {
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useTranslation: () => ({ t }), useOptionalI18n: () => null };
});

vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageCreateShortcut: () => undefined,
  useDialogSubmitShortcut: () => undefined,
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}>
      <thead>
        <tr>
          {columns.map((col: any, idx: number) => (
            <th key={idx}>{col.title}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.map((row: any) => (
          <tr key={row.unit_id} data-unit-id={row.unit_id}>
            {columns.map((col: any, idx: number) => (
              <td key={idx}>
                {col.render ? col.render(row[col.dataIndex], row) : row[col.dataIndex]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement>>(
    ({ children, ...props }, ref) => <button ref={ref} {...props}>{children}</button>,
  ),
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => (
    <label {...props}>{children}</label>
  ),
}));

vi.mock('@alga-psa/ui/components/SearchInput', () => ({
  SearchInput: ({ id, value, onChange, onClear, placeholder }: any) => (
    <div>
      <input id={id} value={value} onChange={onChange} placeholder={placeholder} />
      {value ? <button type="button" onClick={onClear}>Clear</button> : null}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, value, options, onValueChange }: any) => (
    <label>
      {label && <span>{label}</span>}
      <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
        {options.map((o: any) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ id, isOpen, title, children, footer }: any) =>
    isOpen ? <section id={id}><h2>{title}</h2>{children}{footer}</section> : null,
}));

vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({
  ClientNameCell: ({ clientName }: any) => <span>{clientName ?? '—'}</span>,
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, selectedClientId, onSelect }: any) => (
    <select
      id={id}
      value={selectedClientId ?? ''}
      onChange={(e) => onSelect(e.target.value || null)}
    >
      <option value="">Select client</option>
      <option value="client-a">Acme Corp</option>
      <option value="client-b">Beta LLC</option>
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, contacts, value, onValueChange, disabled, placeholder }: any) => (
    <select
      id={id}
      value={value}
      disabled={disabled}
      aria-label={placeholder}
      onChange={(e) => onValueChange(e.target.value)}
    >
      <option value="">{placeholder}</option>
      {contacts.map((c: IContact) => (
        <option key={c.contact_name_id} value={c.contact_name_id}>
          {c.full_name}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, onChange }: any) => (
    <input
      id={id}
      type="date"
      onChange={(e) => onChange(e.target.value ? new Date(`${e.target.value}T00:00:00.000Z`) : null)}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/EmptyState', () => ({
  EmptyState: ({ title, description, action }: any) => (
    <div data-testid="empty-state">
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', () => ({
  AsyncSearchableSelect: ({ id, value, onChange }: any) => (
    <select
      id={id}
      value={value}
      onChange={(e) => {
        const label = e.target.value === 'unit-1' ? 'SN-LOAN-001 — ThinkPad T14 · Main Warehouse' : '';
        onChange(e.target.value, { value: e.target.value, label });
      }}
    >
      <option value="">Select unit</option>
      <option value="unit-1">SN-LOAN-001 — ThinkPad T14 · Main Warehouse</option>
    </select>
  ),
}));

vi.mock('./UnitHistoryDialog', () => ({
  UnitHistoryDialog: () => null,
}));

const CONTACT_JANE = {
  contact_name_id: 'contact-jane',
  client_id: 'client-a',
  full_name: 'Jane Acme',
  email: 'jane@acme.example',
} as IContact;

const CONTACT_BOB = {
  contact_name_id: 'contact-bob',
  client_id: 'client-b',
  full_name: 'Bob Beta',
  email: 'bob@beta.example',
} as IContact;

const pastDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
const futureDate = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10) + 'T00:00:00.000Z';

const sampleLoaners: LoanerOutRow[] = [
  {
    unit_id: 'u-overdue',
    checkout_id: 'ck-overdue',
    service_id: 'svc-1',
    service_name: 'Loaner ThinkPad',
    sku: 'TP-14',
    serial_number: 'SN-OVERDUE-1',
    mac_address: null,
    holder_kind: 'contact',
    holder_id: 'contact-jane',
    client_id: 'client-a',
    client_name: 'Acme Corp',
    contact_name_id: 'contact-jane',
    contact_name: 'Jane Acme',
    loaned_at: pastDate,
    loan_due_at: pastDate,
  },
  {
    unit_id: 'u-client-only',
    checkout_id: 'ck-client-only',
    service_id: 'svc-1',
    service_name: 'Loaner Dock',
    sku: 'DK-1',
    serial_number: 'SN-CLIENT-2',
    mac_address: null,
    holder_kind: 'client',
    holder_id: 'client-b',
    client_id: 'client-b',
    client_name: 'Beta LLC',
    contact_name_id: null,
    contact_name: null,
    loaned_at: futureDate,
    loan_due_at: futureDate,
  },
];

beforeEach(() => {
  mocks.listStockLocations.mockResolvedValue([{ location_id: 'loc-1', name: 'Main Warehouse' }]);
  mocks.loanersOutReport.mockResolvedValue(sampleLoaners);
  mocks.loanOut.mockResolvedValue({ movement_id: 'mv-1' });
  mocks.listLoanerClientContacts.mockImplementation(async (clientId: string) => {
    if (clientId === 'client-a') return [CONTACT_JANE];
    if (clientId === 'client-b') return [CONTACT_BOB];
    return [];
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('LoanersManager — optional contact support and ledger-backed views', () => {
  it('renders contact name in the table (never raw UUIDs), searches by contact name, and filters overdue rows', () => {
    const { container } = render(<LoanersManager initialLoaners={sampleLoaners} />);

    // Renders both rows; contact name appears and raw contact/checkout IDs do not
    expect(container.textContent).toContain('Jane Acme');
    expect(container.textContent).toContain('Acme Corp');
    expect(container.textContent).toContain('Beta LLC');
    expect(container.textContent).not.toContain('contact-jane');
    expect(container.textContent).not.toContain('ck-overdue');
    // Summary shows 2 out · 1 overdue
    expect(container.textContent).toContain('2 out');
    expect(container.textContent).toContain('1 overdue');

    // Search by contact name narrows to Jane Acme's row
    const searchInput = container.querySelector<HTMLInputElement>('#loaners-search')!;
    fireEvent.change(searchInput, { target: { value: 'Jane Acme' } });
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelector('tbody tr')?.getAttribute('data-unit-id')).toBe('u-overdue');

    // Clear search, then toggle overdue filter
    fireEvent.change(searchInput, { target: { value: '' } });
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);

    const overdueFilter = container.querySelector('#loaners-filter-overdue')!;
    fireEvent.click(overdueFilter);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelector('tbody tr')?.getAttribute('data-unit-id')).toBe('u-overdue');
  });

  it('links the missing client and keeps the loan action guarded', async () => {
    const { container } = render(<LoanersManager initialLoaners={[]} />);
    fireEvent.click(container.querySelector('#loaners-add-button')!);
    fireEvent.change(container.querySelector('#loaner-loan-unit')!, { target: { value: 'unit-1' } });
    fireEvent.click(container.querySelector('#loaner-loan-save')!);
    await waitFor(() => expect(container.querySelector('[data-field-link]')?.textContent).toContain('Client'));
    expect(mocks.loanOut).not.toHaveBeenCalled();
  });

  it('loads contacts for the selected client, submits contact_name_id, and supports clearing back to client-level loan', async () => {
    const { container } = render(<LoanersManager initialLoaners={[]} />);

    fireEvent.click(container.querySelector('#loaners-add-button')!);

    // Contact picker starts disabled until a client is selected
    const contactSelect = container.querySelector<HTMLSelectElement>('#loaner-loan-contact')!;
    expect(contactSelect.disabled).toBe(true);

    // Select unit and client A
    fireEvent.change(container.querySelector('#loaner-loan-unit')!, { target: { value: 'unit-1' } });
    fireEvent.change(container.querySelector('#loaner-loan-client')!, { target: { value: 'client-a' } });

    await waitFor(() => {
      expect(mocks.listLoanerClientContacts).toHaveBeenCalledWith('client-a');
      expect(contactSelect.disabled).toBe(false);
    });

    // Pick Jane Acme and submit
    fireEvent.change(contactSelect, { target: { value: 'contact-jane' } });
    expect(container.querySelector('#loaner-loan-contact-clear')).not.toBeNull();

    fireEvent.click(container.querySelector('#loaner-loan-save')!);
    await waitFor(() => {
      expect(mocks.loanOut).toHaveBeenCalledWith('unit-1', {
        client_id: 'client-a',
        contact_name_id: 'contact-jane',
        loan_due_at: null,
      });
    });

    // Reopen dialog, pick client A -> pick Jane -> clear via clear button -> submit client-level loan
    fireEvent.click(container.querySelector('#loaners-add-button')!);
    fireEvent.change(container.querySelector('#loaner-loan-unit')!, { target: { value: 'unit-1' } });
    fireEvent.change(container.querySelector('#loaner-loan-client')!, { target: { value: 'client-a' } });

    await waitFor(() => {
      expect(container.querySelector<HTMLSelectElement>('#loaner-loan-contact')!.disabled).toBe(false);
    });

    fireEvent.change(container.querySelector('#loaner-loan-contact')!, { target: { value: 'contact-jane' } });
    fireEvent.click(container.querySelector('#loaner-loan-contact-clear')!);
    expect(container.querySelector<HTMLSelectElement>('#loaner-loan-contact')!.value).toBe('');

    fireEvent.click(container.querySelector('#loaner-loan-save')!);
    await waitFor(() => {
      expect(mocks.loanOut).toHaveBeenLastCalledWith('unit-1', {
        client_id: 'client-a',
        contact_name_id: null,
        loan_due_at: null,
      });
    });
  });

  it('clears the selected contact immediately when switching clients and ignores stale async contact responses', async () => {
    let resolveClientA!: (contacts: IContact[]) => void;
    const clientAPromise = new Promise<IContact[]>((resolve) => {
      resolveClientA = resolve;
    });

    mocks.listLoanerClientContacts.mockImplementation((clientId: string) => {
      if (clientId === 'client-a') return clientAPromise;
      if (clientId === 'client-b') return Promise.resolve([CONTACT_BOB]);
      return Promise.resolve([]);
    });

    const { container } = render(<LoanersManager initialLoaners={[]} />);
    fireEvent.click(container.querySelector('#loaners-add-button')!);

    // Trigger slow client-a load, then immediately switch to client-b
    fireEvent.change(container.querySelector('#loaner-loan-client')!, { target: { value: 'client-a' } });
    fireEvent.change(container.querySelector('#loaner-loan-client')!, { target: { value: 'client-b' } });

    await waitFor(() => {
      const options = Array.from(container.querySelectorAll('#loaner-loan-contact option')).map((o) => o.textContent);
      expect(options).toContain('Bob Beta');
    });

    // Select Bob Beta
    const contactSelect = container.querySelector<HTMLSelectElement>('#loaner-loan-contact')!;
    fireEvent.change(contactSelect, { target: { value: 'contact-bob' } });
    expect(contactSelect.value).toBe('contact-bob');

    // Now resolve the stale client-a request — it must NOT overwrite client-b's contacts!
    resolveClientA([CONTACT_JANE]);
    await waitFor(() => {
      const options = Array.from(container.querySelectorAll('#loaner-loan-contact option')).map((o) => o.textContent);
      expect(options).toContain('Bob Beta');
      expect(options).not.toContain('Jane Acme');
    });

    // Switching client back to client-a resets loanContactId to '' immediately
    mocks.listLoanerClientContacts.mockResolvedValueOnce([CONTACT_JANE]);
    fireEvent.change(container.querySelector('#loaner-loan-client')!, { target: { value: 'client-a' } });
    expect(contactSelect.value).toBe('');
    await waitFor(() => {
      expect(screen.getByText('Jane Acme')).toBeTruthy();
    });
  });
});
