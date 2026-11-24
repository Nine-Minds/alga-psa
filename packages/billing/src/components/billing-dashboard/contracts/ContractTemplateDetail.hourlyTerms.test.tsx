/**
 * @vitest-environment jsdom
 *
 * A template service with an explicit 0 minimum billed raw minutes but the
 * composition list printed "0 min", which reads like a misconfiguration rather
 * than "no minimum". Same wording as everywhere else now.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const getContractByIdMock = vi.hoisted(() => vi.fn());
const getContractSummaryMock = vi.hoisted(() => vi.fn());
const getDetailedContractLinesMock = vi.hoisted(() => vi.fn());
const getContractAssignmentsMock = vi.hoisted(() => vi.fn());
const getTemplateLineServicesMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams('contractId=template-1'),
}));

vi.mock('next/dynamic', () => ({ default: () => () => null }));

vi.mock('@alga-psa/billing/actions/contractActions', () => ({
  getContractById: async (...args: unknown[]) => getContractByIdMock(...args),
  getContractSummary: async (...args: unknown[]) => getContractSummaryMock(...args),
  getDetailedContractLines: async (...args: unknown[]) => getDetailedContractLinesMock(...args),
  getContractAssignments: async (...args: unknown[]) => getContractAssignmentsMock(...args),
  updateContract: vi.fn(),
  updateContractLineRate: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/contractLineServiceActions', () => ({
  getTemplateLineServicesWithConfigurations: async (...args: unknown[]) =>
    getTemplateLineServicesMock(...args),
  getContractLineServicesWithConfigurations: async () => [],
}));

vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: async () => ({ defaultCurrencyCode: 'USD' }),
}));

vi.mock('@alga-psa/billing/actions/contractSimulationActions', () => ({}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
}));

const stableT = vi.hoisted(() => (
  key: string,
  fallback?: string | ({ defaultValue?: string } & Record<string, unknown>),
) => {
  if (!fallback) return key;
  if (typeof fallback === 'string') return fallback;
  const base = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : key;
  return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
});

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: stableT }),
  useFormatters: () => ({
    locale: 'en-US',
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en-US', options).format(value),
  }),
}));

vi.mock('./TemplatePricingSection', () => ({ TemplatePricingSection: () => null }));
vi.mock('../contract-lines/GenericContractLineServicesList', () => ({ default: () => null }));
vi.mock('./ContractLineEditDialog', () => ({ ContractLineEditDialog: () => null }));

import { CurrencyFormatProvider } from '@alga-psa/ui/lib';
import ContractTemplateDetail from './ContractTemplateDetail';

const SERVICE_ID = 'service-hourly-1';

function primeTemplate(
  terms: { minimum: number; roundUp: number },
  lineTerms: { minimum: number | null; roundUp: number | null } = {
    minimum: null,
    roundUp: null,
  },
) {
  getContractByIdMock.mockResolvedValue({
    tenant: 'tenant-1',
    contract_id: 'template-1',
    contract_name: 'T&M Template',
    billing_frequency: 'monthly',
    currency_code: 'USD',
    is_active: true,
    status: 'published',
    is_template: true,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  });
  getContractSummaryMock.mockResolvedValue({
    contractLineCount: 1,
    totalClientAssignments: 0,
    activeClientCount: 0,
    poRequiredCount: 0,
  });
  getDetailedContractLinesMock.mockResolvedValue([
    {
      contract_line_id: 'line-1',
      contract_line_name: 'Support time',
      contract_line_type: 'Hourly',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      rate: null,
      minimum_billable_time: lineTerms.minimum,
      round_up_to_nearest: lineTerms.roundUp,
    },
  ]);
  getContractAssignmentsMock.mockResolvedValue([]);
  getTemplateLineServicesMock.mockResolvedValue([
    {
      service: { service_id: SERVICE_ID, service_name: 'Remote support', billing_method: 'per_unit' },
      configuration: { service_id: SERVICE_ID, configuration_type: 'Hourly', quantity: 1, custom_rate: null },
      typeConfig: {
        hourly_rate: 12000,
        minimum_billable_time: terms.minimum,
        round_up_to_nearest: terms.roundUp,
      },
      bucketConfig: null,
    },
  ]);
}

const renderDetail = () =>
  render(
    <CurrencyFormatProvider currencyCode="USD">
      <ContractTemplateDetail />
    </CurrencyFormatProvider>,
  );

describe('ContractTemplateDetail hourly terms wording', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it('states no minimum and no rounding for an explicit 0', async () => {
    primeTemplate({ minimum: 0, roundUp: 0 });

    renderDetail();

    expect(await screen.findByText('No minimum')).toBeInTheDocument();
    expect(screen.getByText('No rounding')).toBeInTheDocument();
    expect(screen.queryByText('0 min')).not.toBeInTheDocument();
  });

  it('states stored minutes unchanged', async () => {
    primeTemplate({ minimum: 30, roundUp: 10 });

    renderDetail();

    expect(await screen.findByText('30 min')).toBeInTheDocument();
    expect(screen.getByText('10 min')).toBeInTheDocument();
  });

  // The engine bills the template line's own value over the per-service copy
  // (resolveHourlyMinutes). Saving a contract as a template snapshots the live
  // line's own terms onto the template line (contractLineMappingActions), so a
  // template line really can carry a value its services disagree with. That
  // the rows this page receives carry those columns at all is covered by
  // tests/contractLineDetailedHourlyTermsProjection.test.ts — the action is
  // mocked here.
  it("prefers the template line's own terms over the per-service copy", async () => {
    primeTemplate({ minimum: 15, roundUp: 15 }, { minimum: 45, roundUp: 5 });

    renderDetail();

    expect(
      await screen.findByTestId(`template-composition-minimum-${SERVICE_ID}`),
    ).toHaveTextContent('45 min');
    expect(
      screen.getByTestId(`template-composition-round-up-${SERVICE_ID}`),
    ).toHaveTextContent('5 min');
    expect(screen.queryByText('15 min')).not.toBeInTheDocument();
  });

  it("reads a line's explicit 0 as none over per-service 15s", async () => {
    primeTemplate({ minimum: 15, roundUp: 15 }, { minimum: 0, roundUp: 0 });

    renderDetail();

    expect(
      await screen.findByTestId(`template-composition-minimum-${SERVICE_ID}`),
    ).toHaveTextContent('No minimum');
    expect(
      screen.getByTestId(`template-composition-round-up-${SERVICE_ID}`),
    ).toHaveTextContent('No rounding');
  });
});
