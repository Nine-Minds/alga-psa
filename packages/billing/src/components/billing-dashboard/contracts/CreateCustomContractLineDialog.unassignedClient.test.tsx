/**
 * @vitest-environment jsdom
 *
 * "Create custom contract line" always creates lines that invoice on the
 * client's billing schedule, and keeps Save disabled until that cycle is known.
 * `ContractLines` passes `clientId` and defaults it to null, so on a contract
 * with no client assigned the cycle can never be read: Save stayed disabled
 * while the only sentence on the screen blamed billing read access and told the
 * reader to ask an administrator — a fix that cannot work, because there is no
 * client to be permitted to. The refusal stands; the reason it gives is now the
 * real one, and it names the choice that does save.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom';

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    symbol: () => '$',
    fractionDigits: () => 2,
    money: (minor: number) => `$${(minor / 100).toFixed(2)}`,
  }),
}));

const stableTranslation = {
  t: (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_m, k) => String(options?.[k] ?? '')),
  i18n: { language: 'en' },
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useOptionalI18n: () => null, useTranslation: () => stableTranslation }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: () => '',
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) =>
    isOpen ? (
      <div>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({ SwitchWithLabel: () => null }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant-1' }));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [],
}));
// The real hook: with no client id it never fetches, so it reports
// `isLoading: false` with no schedule — exactly the state under test.
vi.mock('./BucketOverlayFields', () => ({ BucketOverlayFields: () => null }));
vi.mock('../service-configurations/UsageServiceConfigPanel', () => ({ UsageServiceConfigPanel: () => null }));
vi.mock('../service-configurations/FixedServiceConfigPanel', () => ({ FixedServiceConfigPanel: () => null }));
vi.mock('./ServiceCatalogPicker', () => ({ ServiceCatalogPicker: () => null }));
vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({
  createCustomContractLine: vi.fn(async () => ({ contract_line_id: 'cl-1' })),
}));
vi.mock('@alga-psa/billing/actions/billingCycleAnchorActions', () => ({
  getClientBillingCycleAnchor: vi.fn(async () => ({ billingCycle: 'monthly', anchor: {} })),
}));

import { createCustomContractLine } from '@alga-psa/billing/actions/contractLinePresetActions';
import { CreateCustomContractLineDialog } from './CreateCustomContractLineDialog';

function renderDialog(clientId: string | null) {
  return render(
    <CreateCustomContractLineDialog
      isOpen
      onClose={vi.fn()}
      contractId="contract-1"
      clientId={clientId}
      currencyCode="USD"
      onCreated={vi.fn(async () => undefined)}
    />,
  );
}

describe('CreateCustomContractLineDialog with no client assigned', () => {
  afterEach(cleanup);

  it('says no client is assigned and names the frequency choice that saves', () => {
    const { container } = renderDialog(null);

    const notice = container.querySelector('[data-automation-id="custom-contract-line-client-unassigned"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("follows the client's billing schedule");
    expect(notice?.textContent).toContain('no client is assigned');
    // The pointer has to name the control that actually lets a frequency be set.
    expect(notice?.textContent).toContain('Contract anniversary');
  });

  it('keeps the save refusal, so an unschedulable line is never written', () => {
    const { container } = renderDialog(null);

    fireEvent.submit(container.querySelector('#custom-contract-line-form')!);
    expect(createCustomContractLine).not.toHaveBeenCalled();
  });

  it('does not blame billing read access when there is no client to permit', () => {
    const { container } = renderDialog(null);

    expect(container.querySelector('[data-automation-id="custom-contract-line-client-cycle-unavailable"]')).toBeNull();
    expect(container.textContent).not.toContain('ask an administrator');
  });
});
