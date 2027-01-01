/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OnboardingWizard } from '../../../../../packages/onboarding/src/components/OnboardingWizard';
import type { StepProps, WizardData } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  setupBilling: vi.fn(),
  saveOnboardingStepPosition: vi.fn(() => Promise.resolve({ success: true })),
}));

vi.mock('../../../../../packages/onboarding/src/actions', () => ({
  saveClientInfo: vi.fn(() => Promise.resolve({ success: true })),
  addTeamMembers: vi.fn(() => Promise.resolve({ success: true })),
  createClient: vi.fn(() => Promise.resolve({ success: true })),
  addClientContact: vi.fn(() => Promise.resolve({ success: true })),
  setupBilling: mocks.setupBilling,
  configureTicketing: vi.fn(() => Promise.resolve({ success: true })),
  completeOnboarding: vi.fn(() => Promise.resolve({ success: true })),
  validateOnboardingDefaults: vi.fn(() => Promise.resolve({ success: true })),
  saveOnboardingStepPosition: mocks.saveOnboardingStepPosition,
}));

vi.mock('@alga-psa/tenancy/actions', () => ({ updateTenantDefaultLocaleAction: vi.fn() }));
vi.mock('@alga-psa/core/i18n/config', () => ({ isSupportedLocale: () => true }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
  }),
  useI18n: () => ({ locale: 'en', setLocale: vi.fn() }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/onboarding/WizardProgress', () => ({
  WizardProgress: ({ currentStep }: { currentStep: number }) => <span data-testid="current-step">{currentStep}</span>,
}));
vi.mock('@alga-psa/ui/components/onboarding/WizardNavigation', () => ({
  WizardNavigation: ({
    onNext,
    isNextDisabled,
  }: {
    onNext: () => void;
    isNextDisabled: boolean;
  }) => (
    <button data-testid="next-button" disabled={isNextDisabled} onClick={onNext}>
      Next
    </button>
  ),
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../../../../../packages/onboarding/src/components/steps/ClientInfoStep', () => ({
  ClientInfoStep: () => <div>ClientInfoStep</div>,
}));
vi.mock('../../../../../packages/onboarding/src/components/steps/TeamMembersStep', () => ({
  TeamMembersStep: () => <div>TeamMembersStep</div>,
}));
vi.mock('../../../../../packages/onboarding/src/components/steps/AddClientStep', () => ({
  AddClientStep: () => <div>AddClientStep</div>,
}));
vi.mock('../../../../../packages/onboarding/src/components/steps/ClientContactStep', () => ({
  ClientContactStep: () => <div>ClientContactStep</div>,
}));
vi.mock('../../../../../packages/onboarding/src/components/steps/BillingSetupStep', () => ({
  BillingSetupStep: ({ data, updateData }: StepProps) => (
    <div data-testid="billing-setup-step">
      <span data-testid="displayed-currency">{data.currencyCode}</span>
      <input
        aria-label="Service Name"
        value={data.serviceName}
        onChange={(e) => updateData({ serviceName: e.target.value })}
      />
      <button type="button" data-testid="select-gbp" onClick={() => updateData({ currencyCode: 'GBP' })}>
        Select GBP
      </button>
      <button type="button" data-testid="select-aud" onClick={() => updateData({ currencyCode: 'AUD' })}>
        Select AUD
      </button>
    </div>
  ),
}));
vi.mock('../../../../../packages/onboarding/src/components/steps/TicketingConfigStep', () => ({
  TicketingConfigStep: () => <div data-testid="ticketing-step">TicketingConfigStep</div>,
}));

afterEach(cleanup);
beforeEach(() => {
  mocks.setupBilling.mockReset().mockResolvedValue({ success: true, data: { serviceId: 'svc-1' } });
  mocks.saveOnboardingStepPosition.mockReset().mockResolvedValue({ success: true });
});

describe('OnboardingWizard billing currency behavior', () => {
  it('reopened wizard starts from saved AUD default and omits currencyCode when the user adds a service without touching currency', async () => {
    const initialData: Partial<WizardData> = {
      currentStep: 4,
      currencyCode: 'AUD',
      serviceTypeId: 'st-1',
      servicePrice: '150',
    };

    render(<OnboardingWizard fullPage isRevisit initialData={initialData} onComplete={vi.fn()} />);

    expect(screen.getByTestId('displayed-currency')).toHaveTextContent('AUD');

    await userEvent.type(screen.getByLabelText('Service Name'), 'Managed Support');
    await userEvent.click(screen.getByTestId('next-button'));

    await waitFor(() => expect(mocks.setupBilling).toHaveBeenCalledTimes(1));
    const payload = mocks.setupBilling.mock.calls[0][0];
    expect(payload.serviceName).toBe('Managed Support');
    expect(payload.currencyCode).toBeUndefined();
    expect('currencyCode' in payload).toBe(false);
  });

  it('sends currencyCode to setupBilling when the user explicitly selects a currency on the Billing step', async () => {
    const initialData: Partial<WizardData> = {
      currentStep: 4,
      currencyCode: 'AUD',
      serviceTypeId: 'st-1',
      servicePrice: '175',
    };

    render(<OnboardingWizard fullPage isRevisit initialData={initialData} onComplete={vi.fn()} />);

    await userEvent.click(screen.getByTestId('select-gbp'));
    expect(screen.getByTestId('displayed-currency')).toHaveTextContent('GBP');

    await userEvent.type(screen.getByLabelText('Service Name'), 'UK Retainer');
    await userEvent.click(screen.getByTestId('next-button'));

    await waitFor(() => expect(mocks.setupBilling).toHaveBeenCalledTimes(1));
    expect(mocks.setupBilling.mock.calls[0][0]).toMatchObject({
      serviceName: 'UK Retainer',
      currencyCode: 'GBP',
    });
  });

  it('first-time onboarding with no saved currency displays USD, omits currencyCode if untouched, and sends it if explicitly chosen', async () => {
    const initialData: Partial<WizardData> = {
      currentStep: 4,
      serviceTypeId: 'st-1',
      servicePrice: '120',
    };

    const { unmount } = render(<OnboardingWizard fullPage initialData={initialData} onComplete={vi.fn()} />);

    expect(screen.getByTestId('displayed-currency')).toHaveTextContent('USD');

    await userEvent.type(screen.getByLabelText('Service Name'), 'Default Service');
    await userEvent.click(screen.getByTestId('next-button'));

    await waitFor(() => expect(mocks.setupBilling).toHaveBeenCalledTimes(1));
    expect(mocks.setupBilling.mock.calls[0][0].currencyCode).toBeUndefined();

    unmount();
    mocks.setupBilling.mockClear();

    render(<OnboardingWizard fullPage initialData={initialData} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByTestId('select-aud'));
    await userEvent.type(screen.getByLabelText('Service Name'), 'AU Service');
    await userEvent.click(screen.getByTestId('next-button'));

    await waitFor(() => expect(mocks.setupBilling).toHaveBeenCalledTimes(1));
    expect(mocks.setupBilling.mock.calls[0][0]).toMatchObject({
      serviceName: 'AU Service',
      currencyCode: 'AUD',
    });
  });
});
