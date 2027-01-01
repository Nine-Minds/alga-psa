/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const toastSuccessMock = vi.hoisted(() => vi.fn());
const toastErrorMock = vi.hoisted(() => vi.fn());
const toastCustomMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
    custom: (...args: unknown[]) => toastCustomMock(...args),
  },
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientBillingSetupBundle: vi.fn().mockResolvedValue({
    taxRates: { ok: true, data: [] },
    clientTaxRates: { ok: true, data: [] },
  }),
  getClientTaxRates: vi.fn().mockResolvedValue([]),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));

vi.mock('../../lib/billingHelpers', () => ({
  getTaxRatesAsync: vi.fn().mockResolvedValue([]),
  setClientTemplateAsync: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

vi.mock('@alga-psa/ui/components/Tabs', () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => <button type="button">{children}</button>,
}));

vi.mock('./BillingConfigForm', () => ({
  default: ({ handleSelectChange }: { handleSelectChange: (name: string) => (value: string) => void }) => (
    <button type="button" data-testid="choose-template" onClick={() => handleSelectChange('invoice_template_id')('template-2')}>
      Choose template
    </button>
  ),
}));
vi.mock('./ClientTaxRates', () => ({ default: () => null }));
vi.mock('./ClientZeroDollarInvoiceSettings', () => ({ default: () => null }));
vi.mock('./ClientDefaultTimeEntryServiceSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditExpirationSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditDrawdownSettings', () => ({ default: () => null }));
vi.mock('./ClientExternalCreditSettings', () => ({ default: () => null }));
vi.mock('./ClientPrepaidBalanceAlertSettings', () => ({ default: () => null }));
vi.mock('./ClientContractAssignment', () => ({ default: () => null }));
vi.mock('./ClientBillingProfiles', () => ({ default: () => null }));
vi.mock('./ClientBillingSchedule', () => ({ ClientBillingSchedule: () => null }));

import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import BillingConfiguration from './BillingConfiguration';
import { setClientTemplateAsync } from '../../lib/billingHelpers';

const CONFLICT_MESSAGE =
  'Cannot update the system-managed default contract currency from USD to AUD because non-voided invoices reference it.';
const PERMISSION_MESSAGE = 'Permission denied: You do not have permission to update clients';
const FALLBACK_MESSAGE = 'Failed to save billing configuration';

describe('BillingConfiguration save error surfacing', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('surfaces the exact actionError conflict message in the error dialog and toast', async () => {
    const onSave = vi.fn().mockRejectedValue(actionError(CONFLICT_MESSAGE));

    render(
      <BillingConfiguration
        client={{ client_id: 'client-1', client_name: 'Legacy USD Co', default_currency_code: 'USD' } as never}
        onSave={onSave}
      />
    );

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(saveButton);

    await waitFor(() => {
      const dialog = document.getElementById('billing-config-error-dialog');
      expect(dialog).not.toBeNull();
      expect(within(dialog as HTMLElement).getByText(CONFLICT_MESSAGE)).toBeInTheDocument();
    });

    expect(document.getElementById('billing-config-error-dialog')?.textContent).not.toContain(FALLBACK_MESSAGE);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(CONFLICT_MESSAGE);
    expect(toastCustomMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it('surfaces permissionError in the error dialog and routes to the permission toast', async () => {
    const onSave = vi.fn().mockRejectedValue(permissionError(PERMISSION_MESSAGE));

    render(
      <BillingConfiguration
        client={{ client_id: 'client-1', client_name: 'Legacy USD Co', default_currency_code: 'USD' } as never}
        onSave={onSave}
      />
    );

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(saveButton);

    await waitFor(() => {
      const dialog = document.getElementById('billing-config-error-dialog');
      expect(dialog).not.toBeNull();
      expect(within(dialog as HTMLElement).getByText(PERMISSION_MESSAGE)).toBeInTheDocument();
    });

    expect(toastCustomMock).toHaveBeenCalledTimes(1);
    const customRenderer = toastCustomMock.mock.calls[0][0] as (t: { visible: boolean }) => React.ReactElement;
    const { container } = render(customRenderer({ visible: true }));
    expect(container.textContent).toContain(PERMISSION_MESSAGE);
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it('masks unexpected thrown errors behind the generic fallback in both dialog and toast', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('internal db detail'));

    render(
      <BillingConfiguration
        client={{ client_id: 'client-1', client_name: 'Legacy USD Co', default_currency_code: 'USD' } as never}
        onSave={onSave}
      />
    );

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(saveButton);

    await waitFor(() => {
      const dialog = document.getElementById('billing-config-error-dialog');
      expect(dialog).not.toBeNull();
      expect(within(dialog as HTMLElement).getByText(FALLBACK_MESSAGE)).toBeInTheDocument();
    });

    expect(document.getElementById('billing-config-error-dialog')?.textContent).not.toContain('internal db detail');
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(FALLBACK_MESSAGE);
    expect(toastCustomMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it.each([undefined, null])('leaves an untouched template alone when the client has %s', async (templateId) => {
    const onSave = vi.fn();

    render(
      <BillingConfiguration
        client={{ client_id: 'client-1', client_name: 'Legacy USD Co', invoice_template_id: templateId } as never}
        onSave={onSave}
      />
    );

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(saveButton);

    await waitFor(() => {
      expect(toastSuccessMock).toHaveBeenCalledWith('Billing configuration saved successfully');
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(setClientTemplateAsync).not.toHaveBeenCalled();
    expect(document.getElementById('billing-config-error-dialog')).toBeNull();
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(toastCustomMock).not.toHaveBeenCalled();
  });

  it('surfaces a permission error returned by the template save, without reporting success', async () => {
    const message = 'Permission denied: billing update required';
    vi.mocked(setClientTemplateAsync).mockResolvedValueOnce(permissionError(message));

    render(
      <BillingConfiguration
        client={{ client_id: 'client-1', client_name: 'Legacy USD Co', default_currency_code: 'USD' } as never}
        onSave={vi.fn()}
      />
    );

    const saveButton = await waitFor(() => {
      const btn = document.getElementById('save-billing-config-btn');
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    await userEvent.click(screen.getByTestId('choose-template'));
    await userEvent.click(saveButton);

    await waitFor(() => {
      const dialog = document.getElementById('billing-config-error-dialog');
      expect(dialog).not.toBeNull();
      expect(within(dialog as HTMLElement).getByText(message)).toBeInTheDocument();
    });

    expect(setClientTemplateAsync).toHaveBeenCalledWith('client-1', 'template-2');
    expect(toastCustomMock).toHaveBeenCalledTimes(1);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });
});
