/* @vitest-environment jsdom */

/**
 * Saving the billing form writes the invoice template through a separate action, setClientTemplateAsync,
 * which needs billing:update. The form must call it only when the template actually changed: an unset
 * template is '' in the form and null on the client, and treating those as different made every unchanged
 * billing save by a user without billing:update fail.
 *
 * Real BillingConfiguration; only the data layer and the unrelated billing-settings sections are replaced.
 */

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const getClientContractsMock = vi.hoisted(() => vi.fn());
const getDetailedClientContractMock = vi.hoisted(() => vi.fn());
const updateClientContractMock = vi.hoisted(() => vi.fn());
const setClientTemplateAsyncMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientContracts: (...args: unknown[]) => getClientContractsMock(...args),
  getDetailedClientContract: (...args: unknown[]) => getDetailedClientContractMock(...args),
  getClientById: vi.fn().mockResolvedValue({ client_name: 'Acme Corp' }),
  updateClientContract: (...args: unknown[]) => updateClientContractMock(...args),
  deactivateClientContract: vi.fn(),
  getClientTaxRates: vi.fn().mockResolvedValue([]),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));

vi.mock('../../actions/clientBillingProfileActions', () => ({
  getClientBillingProfiles: vi.fn().mockResolvedValue([]),
  assignBillingProfile: vi.fn(),
}));

vi.mock('../../lib/billingHelpers', () => ({
  getTaxRatesAsync: vi.fn().mockResolvedValue([]),
  setClientTemplateAsync: (...args: unknown[]) => setClientTemplateAsyncMock(...args),
}));

vi.mock('@alga-psa/clients/context/ClientCrossFeatureContext', () => ({
  useClientCrossFeature: () => ({ renderContractWizard: undefined, renderContractQuickAdd: undefined }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { formatDateValue } = await import('@alga-psa/ui/lib/i18n/formatDateValue');
  return {
    useTranslation: () => ({
      t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
    }),
    useFormatters: () => ({
      locale: 'en',
      formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
        formatDateValue(date, 'en', options),
    }),
  };
});

vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/components/BillingProfilePicker', () => ({ UNASSIGNED_BILLING_PROFILE_VALUE: '__unassigned__' }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id }: { id: string }) => <input id={id} readOnly />,
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({
    data,
    columns,
    onRowClick,
  }: {
    data: Array<Record<string, unknown>>;
    columns: Array<{ dataIndex: string; render?: (value: unknown, record: Record<string, unknown>) => React.ReactNode }>;
    onRowClick?: (record: Record<string, unknown>) => void;
  }) => (
    <table>
      <tbody>
        {data.map((row) => (
          <tr key={String(row.client_contract_id)} onClick={() => onRowClick?.(row)}>
            {columns.map((column, index) => (
              <td key={index}>
                {column.render ? column.render(row[column.dataIndex], row) : String(row[column.dataIndex] ?? '')}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, id, onClick }: { children: React.ReactNode; id?: string; onClick?: (e: React.MouseEvent) => void }) => (
    <button type="button" id={id} onClick={onClick}>{children}</button>
  ),
}));

// Unrelated billing-settings sections (their own data loading is not under test).
vi.mock('./BillingConfigForm', () => ({ default: () => <div data-testid="billing-config-form" /> }));
vi.mock('./ClientTaxRates', () => ({ default: () => null }));
vi.mock('./ClientZeroDollarInvoiceSettings', () => ({ default: () => null }));
vi.mock('./ClientDefaultTimeEntryServiceSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditExpirationSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditDrawdownSettings', () => ({ default: () => null }));
vi.mock('./ClientExternalCreditSettings', () => ({ default: () => null }));
vi.mock('./ClientPrepaidBalanceAlertSettings', () => ({ default: () => null }));
vi.mock('./ClientBillingProfiles', () => ({ default: () => null }));
vi.mock('./ClientBillingSchedule', () => ({ ClientBillingSchedule: () => null }));

import { InsideDialogContext } from '@alga-psa/ui/components/ModalityContext';
import BillingConfiguration from './BillingConfiguration';

const saveButton = () => document.getElementById('save-billing-config-btn') as HTMLButtonElement;

describe('BillingConfiguration > Save Billing Configuration > invoice template', () => {
  beforeEach(() => {
    getClientContractsMock.mockReset().mockResolvedValue([]);
    setClientTemplateAsyncMock.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ['unset (null)', null],
    ['unset (undefined)', undefined],
    ['set', 'template-1'],
  ])('does not write the template when it is unchanged: %s', async (_label, templateId) => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <InsideDialogContext.Provider value={false}>
        <BillingConfiguration
          client={{ client_id: 'client-1', client_name: 'Acme Corp', invoice_template_id: templateId } as any}
          onSave={onSave}
        />
      </InsideDialogContext.Provider>
    );

    await userEvent.click(saveButton());

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(setClientTemplateAsyncMock).not.toHaveBeenCalled();
  });
});
