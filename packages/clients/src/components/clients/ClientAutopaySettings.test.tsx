/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ getClientAutopaySettings: vi.fn(), setClientAutopay: vi.fn(), startClientAutopaySetup: vi.fn(), labels: {} as Record<string, string> }));

vi.mock('../../actions/clientBillingProfileActions', () => mocks);
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options: any = {}) => (mocks.labels[key] ?? options.defaultValue ?? key)
      .replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) => String(options[name] ?? '')),
  }),
  useFormatters: () => ({ formatDate: (value: Date | string, options?: object) => new Intl.DateTimeFormat('de-DE', { ...options, timeZone: 'UTC' }).format(new Date(value)) }),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), custom: vi.fn() } }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <section>{children}</section>, CardContent: ({ children }: any) => <div>{children}</div>, CardHeader: ({ children }: any) => <div>{children}</div>, CardTitle: ({ children }: any) => <h2>{children}</h2> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: (props: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: ({ id, label, checked, onChange }: any) => <label>{label}<input id={id} type="checkbox" checked={checked} onChange={onChange} /></label> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, value, onValueChange, options }: any) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ children }: any) => <>{children}</>, DialogContent: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));

import { toast } from 'react-hot-toast';
import { ClientAutopaySettings } from './ClientAutopaySettings';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const de = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../../server/public/locales/de/msp/clients.json'), 'utf8'));

afterEach(() => { cleanup(); vi.clearAllMocks(); mocks.labels = {}; });

describe('ClientAutopaySettings auto-pay card selection', () => {
  const props = { clientId: 'client-1', billingProfileId: 'profile-1', profileName: 'Main' };
  const unavailable = { enabled: false, status: 'unavailable' } as const;

  it('hides a preloaded unavailable overview without making an action call', () => {
    const { container } = render(<React.StrictMode><ClientAutopaySettings {...props} initialOverview={unavailable} /></React.StrictMode>);

    expect(container).toBeEmptyDOMElement();
    expect(mocks.getClientAutopaySettings).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('hides a fetched unavailable overview without a toast', async () => {
    mocks.getClientAutopaySettings.mockResolvedValue(unavailable);
    const { container } = render(<ClientAutopaySettings {...props} />);
    await act(async () => {});

    expect(container).toBeEmptyDOMElement();
    expect(mocks.getClientAutopaySettings).toHaveBeenCalledExactlyOnceWith('client-1', 'profile-1');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('displays user-safe action errors', async () => {
    mocks.getClientAutopaySettings.mockResolvedValue({ actionError: 'That billing profile does not belong to this client.' });
    render(<ClientAutopaySettings {...props} />);

    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('That billing profile does not belong to this client.'));
  });

  it('uses the translated fallback for a rejected server action', async () => {
    mocks.labels = { 'clientAutopay.loadError': 'Translated load error' };
    mocks.getClientAutopaySettings.mockRejectedValue(new Error('Minified React error #441'));
    render(<ClientAutopaySettings {...props} />);

    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('Translated load error'));
  });

  it('preselects the only chargeable replacement card when enrollment references a removed card', async () => {
    mocks.getClientAutopaySettings.mockResolvedValue({
      enabled: true, consentText: 'Recurring charges are authorized.', consentTextVersion: 'v1',
      enrollment: { is_enabled: false, payment_method_id: 'removed-card', authorized_at: '', authorization_source: 'client', authorized_by_user_id: null },
      methods: [], chargeableMethods: [{ payment_method_id: 'card-b', brand: 'Visa', last4: '4242', exp_month: '12', exp_year: '2030', status: 'active' }], attempts: [],
    });

    render(<ClientAutopaySettings clientId="client-1" billingProfileId="profile-1" profileName="Main" />);

    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('card-b'));
    const enable = screen.getByRole('button', { name: 'Enable auto-pay' });
    expect(enable).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(enable).toBeEnabled();
    fireEvent.click(enable);
    await waitFor(() => expect(mocks.setClientAutopay).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodId: 'card-b', enabled: true })));
  });

  it('switches an enrolled profile to another chargeable card without disabling auto-pay', async () => {
    mocks.getClientAutopaySettings.mockResolvedValue({
      enabled: true, consentText: 'Recurring charges are authorized.', consentTextVersion: 'v1',
      enrollment: { is_enabled: true, payment_method_id: 'card-a', authorized_at: '2026-09-01T00:00:00Z', authorization_source: 'msp', authorized_by_user_id: null },
      methods: [{ payment_method_id: 'card-a', brand: 'Visa', last4: '0341' }],
      chargeableMethods: [
        { payment_method_id: 'card-a', brand: 'Visa', last4: '0341', exp_month: '12', exp_year: '2030', status: 'active' },
        { payment_method_id: 'card-b', brand: 'Visa', last4: '4242', exp_month: '12', exp_year: '2030', status: 'active' },
      ],
      attempts: [],
    });
    mocks.setClientAutopay.mockResolvedValue(true);

    render(<ClientAutopaySettings clientId="client-1" billingProfileId="profile-1" profileName="Main" />);

    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('card-a'));
    const change = screen.getByRole('button', { name: 'Use this card for auto-pay' });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(change).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'card-b' } });
    expect(change).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(change).toBeEnabled();
    fireEvent.click(change);
    await waitFor(() => expect(mocks.setClientAutopay).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodId: 'card-b', enabled: true, clientAuthorized: true })));
    expect(screen.getByRole('button', { name: 'Disable auto-pay' })).toBeInTheDocument();
  });

  it('shows dates, authorization source, attempt status and card status in the app language', async () => {
    const flatten = (value: object, prefix: string): Array<[string, string]> => Object.entries(value).flatMap(([key, child]) =>
      typeof child === 'string' ? [[`${prefix}.${key}`, child] as [string, string]] : flatten(child, `${prefix}.${key}`));
    mocks.labels = Object.fromEntries(flatten(de.clientAutopay, 'clientAutopay'));
    const cards = ['card-a', 'card-b'].map((payment_method_id) => ({ payment_method_id, brand: 'Visa', last4: '0341', exp_month: '12', exp_year: '2030', status: 'active' }));
    mocks.getClientAutopaySettings.mockResolvedValue({
      enabled: true, consentText: '', consentTextVersion: 'v1',
      enrollment: { is_enabled: true, payment_method_id: 'card-a', authorized_at: '2026-09-21T15:05:00Z', authorization_source: 'client_portal', authorized_by_user_id: 'user-1', authorized_by_display_name: 'Ada' },
      methods: cards, chargeableMethods: cards,
      attempts: [
        { attempt_id: 'attempt-1', attempt_number: 1, status: 'requires_action', scheduled_for: '2026-09-25T00:00:00Z' },
        { attempt_id: 'attempt-2', attempt_number: 2, status: 'a_new_status', scheduled_for: '2026-09-28T00:00:00Z' },
      ],
    });

    render(<ClientAutopaySettings clientId="client-1" billingProfileId="profile-1" profileName="Main" />);

    expect(await screen.findByText('Autorisiert von Ada am 21.09.2026, 15:05 (Kundenportal)')).toBeInTheDocument();
    expect(screen.getByText('25.9.2026 · Aktion erforderlich')).toBeInTheDocument();
    // A status this screen does not know yet is shown as stored.
    expect(screen.getByText('28.9.2026 · a_new_status')).toBeInTheDocument();
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('· Aktiv');
  });

  it('names an authorizer without a name or record in the reader language', async () => {
    mocks.labels = {
      'clientAutopay.authorization': de.clientAutopay.authorization,
      'clientAutopay.unknownUser': de.clientAutopay.unknownUser,
    };
    mocks.getClientAutopaySettings.mockResolvedValue({
      enabled: true, consentText: '', consentTextVersion: 'v1',
      enrollment: { is_enabled: true, payment_method_id: 'card-a', authorized_at: '2026-09-21T15:05:00Z', authorization_source: 'msp', authorized_by_user_id: 'user-1', authorized_by_display_name: null },
      methods: [], chargeableMethods: [], attempts: [],
    });

    render(<ClientAutopaySettings clientId="client-1" billingProfileId="profile-1" profileName="Main" />);

    expect(await screen.findByText(new RegExp(`Autorisiert von ${de.clientAutopay.unknownUser} am`))).toBeInTheDocument();
    expect(screen.queryByText(/Unknown user/)).not.toBeInTheDocument();
  });

  it('reports a missing setup link with the translated message', async () => {
    mocks.labels = { 'clientAutopay.setupLinkFailed': de.clientAutopay.setupLinkFailed };
    mocks.getClientAutopaySettings.mockResolvedValue({ enabled: true, consentText: '', consentTextVersion: 'v1', enrollment: null, methods: [], chargeableMethods: [], attempts: [] });
    mocks.startClientAutopaySetup.mockResolvedValue({ url: null });

    render(<ClientAutopaySettings clientId="client-1" billingProfileId="profile-1" profileName="Main" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy setup link' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Der Einrichtungslink konnte nicht erstellt werden'));
  });
  it('requires a new attestation before enabling a bank account after selecting a card', async () => {
    mocks.getClientAutopaySettings.mockResolvedValue({
      enabled: true, consentText: '', consentTextVersion: 'v1', enrollment: null, methods: [], attempts: [],
      chargeableMethods: [
        { payment_method_id: 'card-a', brand: 'Visa', last4: '4242', status: 'active' },
        { payment_method_id: 'bank-a', type: 'bank_account', bank_name: 'Test Bank', last4: '4321', status: 'active' },
      ],
    });
    render(<ClientAutopaySettings clientId="client-1" billingProfileId="profile-1" profileName="Main" />);
    const picker = await screen.findByRole('combobox');
    const enroll = screen.getByRole('button', { name: 'Enable auto-pay' });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(enroll).toBeEnabled();
    fireEvent.change(picker, { target: { value: 'bank-a' } });
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(enroll).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(enroll);
    await waitFor(() => expect(mocks.setClientAutopay).toHaveBeenCalledWith(expect.objectContaining({
      paymentMethodId: 'bank-a', clientAuthorized: true,
    })));
  });

});

describe('ClientAutopaySettings with an enrolled method that needs new authorization', () => {
  const props = { clientId: 'client-1', billingProfileId: 'profile-1', profileName: 'Main' };
  const parked = { payment_method_id: 'bank-a', type: 'bank_account', bank_name: 'Test Bank', last4: '4321', status: 'requires_update' };
  const renewed = { payment_method_id: 'bank-b', type: 'bank_account', bank_name: 'Test Bank', last4: '9876', status: 'active' };
  const notCollecting = 'Auto-pay is not collecting: Test Bank •••• 4321 needs new authorization. The client must add it again in the client portal and choose it for auto-pay.';
  const overview = (enrolledId: string, methods: Array<typeof parked>) => ({
    enabled: true, consentText: '', consentTextVersion: 'v1',
    enrollment: { is_enabled: true, payment_method_id: enrolledId, authorized_at: '2026-09-01T00:00:00Z', authorization_source: 'msp', authorized_by_user_id: null },
    methods, chargeableMethods: methods.filter((method) => method.status === 'active'), attempts: [],
  });

  it('says auto-pay is not collecting instead of enabled', async () => {
    mocks.getClientAutopaySettings.mockResolvedValue(overview('bank-a', [parked]));
    render(<ClientAutopaySettings {...props} />);

    expect(await screen.findByRole('alert')).toHaveTextContent(notCollecting);
    expect(screen.queryByText(/^Enabled/)).not.toBeInTheDocument();
    expect(screen.queryByText(/can't be charged/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disable auto-pay' })).toBeInTheDocument();
  });

  it('asks the client to add a parked card again or use another, and says enabled once the enrolled card is active', async () => {
    const parkedCard = { payment_method_id: 'card-a', type: 'credit_card', brand: 'Visa', last4: '0341', status: 'requires_update' };
    const activeCard = { payment_method_id: 'card-b', type: 'credit_card', brand: 'Visa', last4: '4242', status: 'active' };
    const cards = (enrolledId: string) => ({ ...overview(enrolledId, []), methods: [parkedCard, activeCard], chargeableMethods: [activeCard] });
    mocks.getClientAutopaySettings
      .mockResolvedValueOnce(cards('card-a'))
      .mockResolvedValue(cards('card-b'));
    mocks.setClientAutopay.mockResolvedValue(true);
    render(<ClientAutopaySettings {...props} />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Auto-pay is not collecting: Visa •••• 0341 can't be charged. The client must add this card again or use another one in the client portal, then choose it for auto-pay.",
    );
    expect(screen.queryByText(/needs new authorization/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Enabled/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Use this card for auto-pay' }));

    expect(await screen.findByText('Enabled: Visa •••• 4242')).toBeInTheDocument();
    expect(screen.queryByText(/not collecting/)).not.toBeInTheDocument();
  });

  it('says enabled once the enrolled method is active, even with another method parked', async () => {
    mocks.getClientAutopaySettings.mockResolvedValue(overview('bank-b', [parked, renewed]));
    render(<ClientAutopaySettings {...props} />);

    expect(await screen.findByText('Enabled: Test Bank •••• 9876')).toBeInTheDocument();
    expect(screen.queryByText(/not collecting/)).not.toBeInTheDocument();
  });

  it('keeps saying not collecting until auto-pay is switched to the renewed account', async () => {
    mocks.getClientAutopaySettings
      .mockResolvedValueOnce(overview('bank-a', [parked, renewed]))
      .mockResolvedValue(overview('bank-b', [parked, renewed]));
    mocks.setClientAutopay.mockResolvedValue(true);
    render(<ClientAutopaySettings {...props} />);

    expect(await screen.findByRole('alert')).toHaveTextContent(notCollecting);
    expect(screen.queryByText(/^Enabled/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Use this bank account for auto-pay' }));

    expect(await screen.findByText('Enabled: Test Bank •••• 9876')).toBeInTheDocument();
    expect(screen.queryByText(/not collecting/)).not.toBeInTheDocument();
    expect(mocks.setClientAutopay).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodId: 'bank-b', enabled: true }));
  });
});
