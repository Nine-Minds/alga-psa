/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';

const actions = vi.hoisted(() => ({
  getPortalBillingProfiles: vi.fn(), getPaymentMethods: vi.fn(), getClientPortalAutopayProfile: vi.fn(),
  enrollClientPortalAutopay: vi.fn(), disableClientPortalAutopay: vi.fn(), removePaymentMethod: vi.fn(),
  setDefaultPaymentMethod: vi.fn(), startClientPortalCardSetup: vi.fn(),
}));

vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({ getPortalBillingProfiles: actions.getPortalBillingProfiles }));
vi.mock('../../actions', () => actions);
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options: any) => options?.defaultValue ?? _key }) }));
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
