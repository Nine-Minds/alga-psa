// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A manual invoice raised against a specific billing profile has to say so once
 * it is a draft, and — because the pick decides the bill-to identity and the
 * address the invoice is emailed to — it has to stay correctable while the
 * invoice is still a draft. Finalizing settles all three.
 *
 * The control obeys the same invisibility rule as every other profile surface:
 * a client with one profile had no choice to make, so it sees nothing.
 */

const mocks = vi.hoisted(() => ({
  updateDraftInvoiceProperties: vi.fn(),
  loadProfiles: vi.fn(),
  loadTerms: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({
  updateDraftInvoiceProperties: mocks.updateDraftInvoiceProperties,
}));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: mocks.loadProfiles,
  getInvoiceTermChoices: mocks.loadTerms,
}));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (value: number) => `$${(value / 100).toFixed(2)}` }),
}));
// The date pickers reach for the app's i18n provider; this card's subject is
// the profile row, not date entry.
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, value, onChange }: { id: string; value?: Date; onChange?: (d: Date | undefined) => void }) => {
    const formatted = value instanceof Date
      ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
      : '';
    return (
      <input
        id={id}
        type="date"
        value={formatted}
        onChange={(e) => onChange?.(e.target.value ? new Date(`${e.target.value}T00:00:00`) : undefined)}
      />
    );
  },
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options?.defaultValue as string) ?? key,
  }),
}));

const DraftInvoiceDetailsCard = (await import('./DraftInvoiceDetailsCard')).default;

const invoice = (overrides: Record<string, unknown> = {}) => ({
  invoice_id: 'invoice-1',
  invoice_number: 'INV001012',
  status: 'draft',
  total_amount: 10000,
  currencyCode: 'USD',
  client_id: 'client-1',
  client: { name: 'Northstar Dental Group', logo: '', address: '' },
  invoice_date: '2026-09-25',
  due_date: '2026-10-25',
  ...overrides,
}) as any;

const profile = (id: string, name: string, isDefault: boolean) => ({
  billing_profile_id: id,
  client_id: 'client-1',
  name,
  is_default: isDefault,
  is_active: true,
  is_system_managed_default: isDefault,
});

const segmented = [
  profile('profile-default', 'Northstar Dental Group', true),
  profile('profile-merged', '12345', false),
];

describe('draft invoice details — the profile it bills', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    mocks.loadProfiles.mockResolvedValue(segmented);
    mocks.loadTerms.mockResolvedValue(null);
    mocks.updateDraftInvoiceProperties.mockResolvedValue({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV001012',
      invoiceDate: '2026-09-25',
      dueDate: '2026-10-25',
      billingProfileId: 'profile-merged',
      billingProfileName: '12345',
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('reports unavailable choices for an inaccessible client or profile', async () => {
    render(<DraftInvoiceDetailsCard invoice={invoice()} />);
    expect(await screen.findByText('namedTerms.loadFailed')).toBeTruthy();
    expect(screen.queryByText('namedTerms.invalid')).toBeNull();
  });

  it('previews a stored calendar rule and offers to restore it after a manual date', async () => {
    const term = { id: 'net_30', name: 'Net 30', rule: { kind: 'days', days: 30 }, active: true };
    mocks.loadTerms.mockResolvedValue({ catalog: [term], inherited: term, date: '2026-09-25' });
    render(<DraftInvoiceDetailsCard invoice={invoice({
      payment_term_id: '211e04f6-d409-4ec8-92af-b88cc7f5af49', payment_term_source: 'invoice',
      payment_term_rule: { kind: 'next_month_day', days: 1 }, payment_term_name: 'First day', due_date_overridden: true,
    })} />);
    expect(await screen.findByText('namedTerms.calculated 2026-10-01')).toBeTruthy();
    fireEvent.click(screen.getByText('namedTerms.restore'));
    expect(screen.queryByText('namedTerms.restore')).toBeNull();
  });

  it('names the profile the draft was raised against', async () => {
    render(
      <DraftInvoiceDetailsCard
        invoice={invoice({
          billing_profile_id: 'profile-merged',
          billing_profile_name: '12345',
          client_has_multiple_billing_profiles: true,
        })}
      />,
    );

    expect(await screen.findByText('Billing Profile')).toBeTruthy();
    const trigger = await screen.findByRole('combobox');
    await waitFor(() => expect(trigger.textContent).toContain('12345'));
  });

  it('falls back to naming the client default when the draft carries no profile', async () => {
    render(
      <DraftInvoiceDetailsCard
        invoice={invoice({
          billing_profile_id: null,
          billing_profile_name: null,
          client_has_multiple_billing_profiles: true,
        })}
      />,
    );

    const trigger = await screen.findByRole('combobox');
    await waitFor(() => expect(trigger.textContent).toContain("The client's default profile"));
  });

  it('re-points the draft at the profile the operator switches to, omitting untouched dueDate and updating displayed due date from response', async () => {
    const onSaved = vi.fn();
    mocks.updateDraftInvoiceProperties.mockResolvedValueOnce({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV001012',
      invoiceDate: '2026-09-25',
      dueDate: '2026-10-10',
      paymentMethod: 'credit_card',
      billingProfileId: 'profile-merged',
      billingProfileName: '12345',
    });

    render(
      <DraftInvoiceDetailsCard
        invoice={invoice({
          billing_profile_id: 'profile-default',
          billing_profile_name: 'Northstar Dental Group',
          client_has_multiple_billing_profiles: true,
        })}
        onSaved={onSaved}
      />,
    );

    const trigger = await screen.findByRole('combobox');
    await waitFor(() => expect(trigger.textContent).toContain('Northstar Dental Group'));
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: '12345' }));
    await waitFor(() => expect(trigger.textContent).toContain('12345'));

    fireEvent.click(screen.getByText('common:actions.saveChanges'));

    await waitFor(() => expect(mocks.updateDraftInvoiceProperties).toHaveBeenCalled());
    const payload = mocks.updateDraftInvoiceProperties.mock.calls[0][1];
    expect(payload).toMatchObject({
      invoiceNumber: 'INV001012',
      billingProfileId: 'profile-merged',
    });
    expect(payload).not.toHaveProperty('dueDate');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect((document.getElementById('draft-due-date-input') as HTMLInputElement).value).toBe('2026-10-10');
  });

  it('sends dueDate explicitly when operator edits or clears it alongside a billing profile change', async () => {
    mocks.updateDraftInvoiceProperties.mockResolvedValueOnce({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV001012',
      invoiceDate: '2026-09-25',
      dueDate: '2026-11-30',
      billingProfileId: 'profile-merged',
      billingProfileName: '12345',
    });

    render(
      <DraftInvoiceDetailsCard
        invoice={invoice({
          billing_profile_id: 'profile-default',
          billing_profile_name: 'Northstar Dental Group',
          client_has_multiple_billing_profiles: true,
        })}
      />,
    );

    const trigger = await screen.findByRole('combobox');
    await waitFor(() => expect(trigger.textContent).toContain('Northstar Dental Group'));
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: '12345' }));
    fireEvent.change(document.getElementById('draft-due-date-input')!, { target: { value: '2026-11-30' } });

    fireEvent.click(screen.getByText('common:actions.saveChanges'));

    await waitFor(() => expect(mocks.updateDraftInvoiceProperties).toHaveBeenCalledTimes(1));
    expect(mocks.updateDraftInvoiceProperties.mock.calls[0][1]).toMatchObject({
      invoiceNumber: 'INV001012',
      dueDate: '2026-11-30',
      billingProfileId: 'profile-merged',
    });

    // Clearing due date explicitly while changing profile sends dueDate: null.
    mocks.updateDraftInvoiceProperties.mockResolvedValueOnce({
      invoiceId: 'invoice-1',
      invoiceNumber: 'INV001012',
      invoiceDate: '2026-09-25',
      dueDate: null,
      billingProfileId: 'profile-default',
      billingProfileName: 'Northstar Dental Group',
    });

    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: /Northstar Dental Group/ }));
    fireEvent.change(document.getElementById('draft-due-date-input')!, { target: { value: '' } });

    fireEvent.click(screen.getByText('common:actions.saveChanges'));

    await waitFor(() => expect(mocks.updateDraftInvoiceProperties).toHaveBeenCalledTimes(2));
    expect(mocks.updateDraftInvoiceProperties.mock.calls[1][1]).toMatchObject({
      dueDate: null,
      billingProfileId: 'profile-default',
    });
  });

  it('shows no profile control for a client that holds a single profile', async () => {
    mocks.loadProfiles.mockResolvedValue([profile('profile-default', 'Northstar Dental Group', true)]);

    render(
      <DraftInvoiceDetailsCard
        invoice={invoice({
          billing_profile_id: null,
          billing_profile_name: 'Northstar Dental Group',
          client_has_multiple_billing_profiles: false,
        })}
      />,
    );

    expect(screen.queryByText('Billing Profile')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();

    // An unsegmented draft must save exactly what it saved before profiles
    // existed: the key is absent, so nothing re-points.
    fireEvent.change(screen.getByDisplayValue('INV001012'), { target: { value: 'INV001013' } });
    fireEvent.click(screen.getByText('common:actions.saveChanges'));
    await waitFor(() => expect(mocks.updateDraftInvoiceProperties).toHaveBeenCalled());
    expect(mocks.updateDraftInvoiceProperties.mock.calls[0][1]).not.toHaveProperty('billingProfileId');
  });

  it('offers sign-in and explicit retry when invoice profile details lose authentication', async () => {
    mocks.loadProfiles.mockResolvedValueOnce({ success: false, code: 'UNAUTHENTICATED', params: {}, message: 'Authentication required', error: 'Authentication required' });
    render(<DraftInvoiceDetailsCard invoice={invoice({ client_has_multiple_billing_profiles: true })} />);

    expect(await screen.findByText(/session expired while loading invoice details/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('target')).toBe('_blank');
    mocks.loadProfiles.mockResolvedValueOnce(segmented);
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    await waitFor(() => expect(mocks.loadProfiles).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('combobox')).toBeTruthy();
  });

  it('ignores a late authentication failure from the previous invoice selection', async () => {
    let rejectFirst!: (error: unknown) => void;
    mocks.loadProfiles.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }));
    const { rerender } = render(<DraftInvoiceDetailsCard invoice={invoice({ client_has_multiple_billing_profiles: true })} />);
    await waitFor(() => expect(mocks.loadProfiles).toHaveBeenCalledTimes(1));
    rerender(<DraftInvoiceDetailsCard invoice={invoice({ invoice_id: 'invoice-2', client_id: 'client-2', client_has_multiple_billing_profiles: true })} />);
    rejectFirst(Object.assign(new Error('User not authenticated'), { name: 'AuthenticationError' }));
    await waitFor(() => expect(mocks.loadProfiles).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/session expired while loading invoice details/i)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
  });
});
