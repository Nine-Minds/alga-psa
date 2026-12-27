/* @vitest-environment jsdom */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const getClientBillingSetupBundleMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientBillingSetupBundle: (...args: unknown[]) => getClientBillingSetupBundleMock(...args),
  getClientTaxRates: vi.fn().mockResolvedValue([]),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));

vi.mock('../../lib/billingHelpers', () => ({
  getTaxRatesAsync: vi.fn().mockResolvedValue([]),
  setClientTemplateAsync: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const enLocalePath = path.resolve(
    __dirname,
    '../../../../../server/public/locales/en/msp/clients.json'
  );
  const enLocale = JSON.parse(fs.readFileSync(enLocalePath, 'utf8')) as Record<string, unknown>;
  const lookup = (dotted: string): string | undefined => {
    let cur: unknown = enLocale;
    for (const part of dotted.split('.')) {
      if (cur && typeof cur === 'object' && part in cur) {
        cur = (cur as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof cur === 'string' ? cur : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string) => lookup(key) ?? `MISSING:${key}`,
    }),
  };
});

vi.mock('@alga-psa/ui/components/Tabs', () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => <button type="button">{children}</button>,
}));

vi.mock('./BillingConfigForm', () => ({ default: () => <div data-testid="billing-config-form" /> }));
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

import BillingConfiguration from './BillingConfiguration';

describe('BillingConfiguration loading state localization', () => {
  beforeEach(() => {
    getClientBillingSetupBundleMock.mockReset();
  });

  it('resolves the loading indicator from the msp/clients English locale and renders the form once ready', async () => {
    let resolveBundle!: (value: unknown) => void;
    getClientBillingSetupBundleMock.mockReturnValue(
      new Promise((resolve) => {
        resolveBundle = resolve;
      })
    );

    render(
      <BillingConfiguration
        client={{ client_id: 'client-1', client_name: 'Acme Corp' } as never}
        onSave={vi.fn()}
      />
    );

    const loadingNode = document.getElementById('billing-setup-loading');
    expect(loadingNode).not.toBeNull();
    expect(loadingNode?.textContent).toBe('Loading...');

    resolveBundle({
      taxRates: { ok: true, data: [] },
      clientTaxRates: { ok: true, data: [] },
    });

    await waitFor(() => {
      expect(screen.getByTestId('billing-config-form')).toBeDefined();
    });
    expect(document.getElementById('billing-setup-loading')).toBeNull();
  });
});
