/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, cleanup, within } from '@testing-library/react';

const actions = vi.hoisted(() => ({
  getPortalBillingProfiles: vi.fn(), getPaymentMethods: vi.fn(), getClientPortalAutopayProfile: vi.fn(),
  enrollClientPortalAutopay: vi.fn(), disableClientPortalAutopay: vi.fn(), removePaymentMethod: vi.fn(),
  setDefaultPaymentMethod: vi.fn(), startClientPortalCardSetup: vi.fn(),
}));

vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({ getPortalBillingProfiles: actions.getPortalBillingProfiles }));
vi.mock('../../actions', () => actions);
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options: any) => (options?.defaultValue ?? _key)
  .replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) => String(options[name] ?? '')) }) }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null, resolved: true }),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: (props: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <section>{children}</section> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: ({ id, label, checked, onChange }: any) => <label>{label}<input id={id} type="checkbox" checked={checked} onChange={onChange} /></label> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, value, onValueChange, options }: any) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));

import PaymentMethodsTab from './PaymentMethodsTab';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('PaymentMethodsTab auto-pay card selection', () => {
  it('handles an unavailable Stripe overview without showing a billing error', async () => {
    actions.getPortalBillingProfiles.mockResolvedValue([{ billingProfileId: 'profile-1', name: 'Main', isDefault: true }]);
    actions.getPaymentMethods.mockResolvedValue([]);
    actions.getClientPortalAutopayProfile.mockResolvedValue({ enabled: false, status: 'unavailable' });

    render(<PaymentMethodsTab />);

    expect(await screen.findByText('Payment method and auto-pay settings are unavailable for this billing profile.')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add payment method' })).not.toBeInTheDocument();
  });

  it('preselects the only chargeable replacement card and enrolls with it after consent', async () => {
    actions.getPortalBillingProfiles.mockResolvedValue([{ billingProfileId: 'profile-1', name: 'Main', isDefault: true }]);
    actions.getPaymentMethods.mockResolvedValue([]);
    actions.getClientPortalAutopayProfile.mockResolvedValue({
      enabled: true, consentText: 'Recurring charges are authorized.', consentTextVersion: 'v1',
      enrollment: { is_enabled: false, payment_method_id: 'removed-card', authorized_at: '' }, methods: [],
      chargeableMethods: [{ payment_method_id: 'card-b', brand: 'Visa', last4: '4242', exp_month: '12', exp_year: '2030', status: 'active' }],
    });
    actions.enrollClientPortalAutopay.mockResolvedValue({ success: true });

    render(<PaymentMethodsTab />);

    const cardPicker = await screen.findByLabelText(/Visa/).catch(() => screen.getByRole('combobox'));
    expect(cardPicker).toHaveValue('card-b');
    const enable = screen.getByRole('button', { name: 'Enable auto-pay' });
    expect(enable).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(enable).toBeEnabled();
    fireEvent.click(enable);
    await waitFor(() => expect(actions.enrollClientPortalAutopay).toHaveBeenCalledWith('profile-1', 'card-b', 'v1'));
  });
  it('requires fresh consent after switching from a card to a bank account', async () => {
    actions.getPortalBillingProfiles.mockResolvedValue([{ billingProfileId: 'profile-1', name: 'Main' }]);
    actions.getPaymentMethods.mockResolvedValue([]);
    actions.getClientPortalAutopayProfile.mockResolvedValue({
      enabled: true, consentText: '', consentTextVersion: 'v1', enrollment: null, methods: [],
      chargeableMethods: [
        { payment_method_id: 'card-a', brand: 'Visa', last4: '4242' },
        { payment_method_id: 'bank-a', type: 'bank_account', bank_name: 'Test Bank', last4: '4321' },
      ],
    });
    actions.enrollClientPortalAutopay.mockResolvedValue({ success: true });
    render(<PaymentMethodsTab />);

    const picker = await screen.findByRole('combobox');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'Enable auto-pay' })).toBeEnabled();
    fireEvent.change(picker, { target: { value: 'bank-a' } });
    expect(screen.getByRole('checkbox', { name: /recurring bank debits/ })).not.toBeChecked();
    const enroll = screen.getByRole('button', { name: 'Enable auto-pay' });
    expect(enroll).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(enroll);
    await waitFor(() => expect(actions.enrollClientPortalAutopay).toHaveBeenCalledWith('profile-1', 'bank-a', 'v1'));
  });

});

describe('PaymentMethodsTab with an enrolled method that needs new authorization', () => {
  const parked = { payment_method_id: 'bank-a', type: 'bank_account', bank_name: 'Test Bank', last4: '4321', status: 'requires_update' };
  const renewed = { payment_method_id: 'bank-b', type: 'bank_account', bank_name: 'Test Bank', last4: '9876', status: 'active' };
  const notCollecting = 'Auto-pay is not collecting: Test Bank •••• 4321 needs new authorization. Add it again, then choose it for auto-pay.';
  const overview = (enrolledId: string, methods: Array<typeof parked>) => ({
    enabled: true, consentText: '', consentTextVersion: 'v1',
    enrollment: { is_enabled: true, payment_method_id: enrolledId },
    methods, chargeableMethods: methods.filter(method => method.status === 'active'),
  });
  const renderTab = () => {
    actions.getPortalBillingProfiles.mockResolvedValue([{ billingProfileId: 'profile-1', name: 'Main', isDefault: true }]);
    actions.getPaymentMethods.mockResolvedValue([]);
    render(<PaymentMethodsTab />);
  };

  it('says auto-pay is not collecting instead of enabled', async () => {
    actions.getClientPortalAutopayProfile.mockResolvedValue(overview('bank-a', [parked]));
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(notCollecting);
    expect(screen.queryByText('Auto-pay is enabled.')).not.toBeInTheDocument();
    expect(screen.queryByText(/can't be charged/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn off auto-pay' })).toBeInTheDocument();
  });

  it('asks to add a parked card again or use another, and says enabled once the enrolled card is active', async () => {
    const parkedCard = { payment_method_id: 'card-a', type: 'credit_card', brand: 'Visa', last4: '0341', status: 'requires_update' };
    const activeCard = { payment_method_id: 'card-b', type: 'credit_card', brand: 'Visa', last4: '4242', status: 'active' };
    const cards = (enrolledId: string) => ({ ...overview(enrolledId, []), methods: [parkedCard, activeCard], chargeableMethods: [activeCard] });
    actions.getClientPortalAutopayProfile
      .mockResolvedValueOnce(cards('card-a'))
      .mockResolvedValue(cards('card-b'));
    actions.enrollClientPortalAutopay.mockResolvedValue({ success: true });
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Auto-pay is not collecting: Visa •••• 0341 can't be charged. Add this card again or use another one, then choose it for auto-pay.",
    );
    expect(screen.queryByText(/needs new authorization/)).not.toBeInTheDocument();
    expect(screen.queryByText('Auto-pay is enabled.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Use this card for auto-pay' }));

    expect(await screen.findByText('Auto-pay is enabled.')).toBeInTheDocument();
    expect(screen.queryByText(/not collecting/)).not.toBeInTheDocument();
  });

  it('says enabled once the enrolled method is active, even with another method parked', async () => {
    actions.getClientPortalAutopayProfile.mockResolvedValue(overview('bank-b', [parked, renewed]));
    renderTab();

    expect(await screen.findByText('Auto-pay is enabled.')).toBeInTheDocument();
    expect(screen.queryByText(/not collecting/)).not.toBeInTheDocument();
  });

  it('keeps saying not collecting until auto-pay is switched to the renewed account', async () => {
    actions.getClientPortalAutopayProfile
      .mockResolvedValueOnce(overview('bank-a', [parked, renewed]))
      .mockResolvedValue(overview('bank-b', [parked, renewed]));
    actions.enrollClientPortalAutopay.mockResolvedValue({ success: true });
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(notCollecting);
    expect(screen.queryByText('Auto-pay is enabled.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Use this bank account for auto-pay' }));

    expect(await screen.findByText('Auto-pay is enabled.')).toBeInTheDocument();
    expect(screen.queryByText(/not collecting/)).not.toBeInTheDocument();
    expect(actions.enrollClientPortalAutopay).toHaveBeenCalledWith('profile-1', 'bank-b', 'v1');
  });
});

describe('PaymentMethodsTab rows for methods that cannot be charged', () => {
  const stoppedWarning = "Can't be charged. Add this card again or use another one.";
  const stoppedCard = { payment_method_id: 'card-a', type: 'credit_card', brand: 'Visa', last4: '0341', status: 'requires_update' };
  const workingCard = { payment_method_id: 'card-b', type: 'credit_card', brand: 'Visa', last4: '4242', status: 'active' };
  const stoppedBank = { payment_method_id: 'bank-a', type: 'bank_account', bank_name: 'Test Bank', last4: '4321', status: 'requires_update' };
  const savedCard = (id: string, last4: string, isDefault: boolean) =>
    ({ id, billingProfileId: 'profile-1', type: 'credit_card', last4, expMonth: '12', expYear: '2030', isDefault });

  const renderRows = async (saved: Array<{ id: string }>, methods: Array<{ status: string }>) => {
    actions.getPortalBillingProfiles.mockResolvedValue([{ billingProfileId: 'profile-1', name: 'Main', isDefault: true }]);
    actions.getPaymentMethods.mockResolvedValue(saved);
    actions.getClientPortalAutopayProfile.mockResolvedValue({
      enabled: true, consentText: '', consentTextVersion: 'v1', enrollment: null, bankSetupAvailable: true,
      methods, chargeableMethods: methods.filter(method => method.status === 'active'),
    });
    render(<PaymentMethodsTab />);
    await screen.findByRole('button', { name: 'Add payment method' });
    return saved.map(({ id }) => {
      const row = document.getElementById(`portal-remove-card-${id}`)!.parentElement!.parentElement!;
      return within(row);
    });
  };
  const expectNothingChanged = () => {
    expect(actions.setDefaultPaymentMethod).not.toHaveBeenCalled();
    expect(actions.enrollClientPortalAutopay).not.toHaveBeenCalled();
    expect(actions.disableClientPortalAutopay).not.toHaveBeenCalled();
    expect(actions.removePaymentMethod).not.toHaveBeenCalled();
  };

  it('warns on a stopped default card and does not present it as the default', async () => {
    const [row] = await renderRows([savedCard('card-a', '0341', true)], [stoppedCard]);

    expect(row.getByText(stoppedWarning)).toBeInTheDocument();
    expect(row.queryByText(/\(Default\)/)).not.toBeInTheDocument();
    expect(row.queryByRole('button', { name: 'Set default' })).not.toBeInTheDocument();
    expect(row.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
    expectNothingChanged();
  });

  it('warns and offers no default on a stopped card beside a working one', async () => {
    const [stopped, working] = await renderRows(
      [savedCard('card-a', '0341', false), savedCard('card-b', '4242', false)],
      [stoppedCard, workingCard],
    );

    expect(stopped.getByText(stoppedWarning)).toBeInTheDocument();
    expect(stopped.queryByRole('button', { name: 'Set default' })).not.toBeInTheDocument();
    expect(working.queryByText(stoppedWarning)).not.toBeInTheDocument();
    expect(working.getByRole('button', { name: 'Set default' })).toBeInTheDocument();
    expectNothingChanged();
  });

  it('keeps a working default card as it was', async () => {
    const [row] = await renderRows([savedCard('card-b', '4242', true)], [workingCard]);

    expect(row.getByText('4242 (12/2030) · (Default)')).toBeInTheDocument();
    expect(row.queryByText(stoppedWarning)).not.toBeInTheDocument();
    expectNothingChanged();
  });

  it('keeps the bank wording for a bank account needing permission and never calls it the default', async () => {
    const [row] = await renderRows(
      [{ id: 'bank-a', billingProfileId: 'profile-1', type: 'bank_account', last4: '4321', isDefault: true } as { id: string }],
      [stoppedBank],
    );

    expect(row.getByText('Test Bank •••• 4321 · Update or renew authorization')).toBeInTheDocument();
    expect(row.queryByText(/can't be charged/i)).not.toBeInTheDocument();
    expect(row.queryByText(/\(Default\)/)).not.toBeInTheDocument();
    expectNothingChanged();
  });
});
