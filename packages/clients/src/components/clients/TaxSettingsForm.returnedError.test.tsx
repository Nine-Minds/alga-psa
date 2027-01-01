/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const actions = vi.hoisted(() => ({
  createDefaultTaxSettingsAsync: vi.fn(),
  getClientTaxExemptStatusAsync: vi.fn(),
  getClientTaxSettingsAsync: vi.fn(),
  updateClientTaxExemptStatusAsync: vi.fn(),
  updateClientTaxSettingsAsync: vi.fn(),
  canClientOverrideTaxSourceAsync: vi.fn(),
  getEffectiveTaxSourceForClientAsync: vi.fn(),
}));

vi.mock('../../lib/billingHelpers', () => actions);
vi.mock('./useClientBillingWritePermissions', () => ({
  useClientBillingWritePermissions: () => ({ canUpdateClient: true, canUpdateBilling: true }),
}));

// The form's effect depends on `t`, so it has to keep its identity.
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ checked, disabled, onCheckedChange }: { checked: boolean; disabled?: boolean; onCheckedChange: (value: boolean) => void }) => (
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onCheckedChange(event.target.checked)} />
  ),
}));

import TaxSettingsForm from './TaxSettingsForm';

const DENIED = 'Permission denied: billing update required';
const CREATED = 'Default tax settings created successfully';

const switches = () => screen.getAllByRole('checkbox') as HTMLInputElement[];
const saveButton = () => document.getElementById('client-tax-save-settings') as HTMLButtonElement;

describe('TaxSettingsForm returned errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.getClientTaxSettingsAsync.mockResolvedValue({ client_id: 'client-1', is_reverse_charge_applicable: false });
    actions.getClientTaxExemptStatusAsync.mockResolvedValue({ is_tax_exempt: false });
    actions.canClientOverrideTaxSourceAsync.mockResolvedValue(false);
    actions.getEffectiveTaxSourceForClientAsync.mockResolvedValue({ taxSource: 'internal' });
  });

  it('keeps load read-only and shows why explicit initialization failed', async () => {
    actions.getClientTaxSettingsAsync.mockResolvedValue(null);
    actions.createDefaultTaxSettingsAsync.mockResolvedValue({ permissionError: DENIED });

    render(<TaxSettingsForm clientId="client-1" />);

    const create = await screen.findByRole('button', { name: 'Create default tax settings' });
    expect(actions.createDefaultTaxSettingsAsync).not.toHaveBeenCalled();
    await userEvent.click(create);

    await screen.findByText(DENIED);
    expect(actions.createDefaultTaxSettingsAsync).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(CREATED)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create default tax settings' })).toBeEnabled();
  });

  it('keeps a saved exempt status and reverts only the refused settings', async () => {
    actions.updateClientTaxExemptStatusAsync.mockResolvedValue({
      is_tax_exempt: true,
      tax_exemption_certificate: 'CERT-1',
    });
    actions.updateClientTaxSettingsAsync.mockResolvedValue({ permissionError: DENIED });

    render(<TaxSettingsForm clientId="client-1" />);
    await waitFor(() => expect(switches()).toHaveLength(2));
    await userEvent.click(switches()[0]);
    await userEvent.click(switches()[1]);
    await userEvent.click(saveButton());

    await screen.findByText(DENIED);
    const [exempt, reverseCharge] = switches();
    expect(exempt).toBeChecked();
    expect(screen.getByDisplayValue('CERT-1')).toBeInTheDocument();
    expect(reverseCharge).not.toBeChecked();
    expect(screen.queryByText('Tax settings updated successfully')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('reverts both and skips the settings write when the exempt status is refused', async () => {
    const message = 'Permission denied: Cannot update clients';
    actions.updateClientTaxExemptStatusAsync.mockResolvedValue({ permissionError: message });

    render(<TaxSettingsForm clientId="client-1" />);
    await waitFor(() => expect(switches()).toHaveLength(2));
    await userEvent.click(switches()[0]);
    await userEvent.click(switches()[1]);
    await userEvent.click(saveButton());

    await screen.findByText(message);
    const [exempt, reverseCharge] = switches();
    expect(exempt).not.toBeChecked();
    expect(reverseCharge).not.toBeChecked();
    expect(actions.updateClientTaxSettingsAsync).not.toHaveBeenCalled();
  });
});
