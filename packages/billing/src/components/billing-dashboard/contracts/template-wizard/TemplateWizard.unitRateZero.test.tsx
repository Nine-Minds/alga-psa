/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const createTemplateMock = vi.hoisted(() => vi.fn());

// German resources, looked up in the namespace each component asks for: a key
// read from the wrong namespace falls back to English and fails the assertion.
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const resources: Record<string, any> = {
    'msp/contract-lines': JSON.parse(
      readFileSync(resolve(__dirname, '../../../../../../../server/public/locales/de/msp/contract-lines.json'), 'utf8'),
    ),
  };
  const translators = new Map<string, (key: string, options?: any) => string>();
  const translator = (namespace: string) => {
    if (!translators.has(namespace)) {
      translators.set(namespace, (key, options) => {
        const found = key.split('.').reduce<any>((node, part) => node?.[part], resources[namespace]);
        const text = typeof options === 'string' ? options : String(found ?? options?.defaultValue ?? key);
        return text.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options?.[name] ?? ''));
      });
    }
    return translators.get(namespace)!;
  };
  return {
    useOptionalI18n: () => null,
    useTranslation: (namespace: string) => ({ t: translator(namespace) }),
    useFormatters: () => ({ locale: 'en-US', formatNumber: (value: number) => String(value) }),
  };
});

vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({
  createContractTemplateFromWizard: async (...args: unknown[]) => createTemplateMock(...args),
  checkTemplateNameExists: async () => false,
}));
vi.mock('@alga-psa/billing/actions/billingCurrencyActions', () => ({
  getTenantDefaultCurrencyCode: async () => 'USD',
}));
vi.mock('./steps/TemplateContractBasicsStep', () => ({
  TemplateContractBasicsStep: ({ updateData }: any) => (
    <button type="button" onClick={() => updateData({ contract_name: 'Seats' })}>name it</button>
  ),
}));
vi.mock('./steps/TemplateProductsStep', () => ({ TemplateProductsStep: () => null }));
vi.mock('./steps/TemplateHourlyServicesStep', () => ({ TemplateHourlyServicesStep: () => null }));
vi.mock('./steps/TemplateUsageBasedServicesStep', () => ({ TemplateUsageBasedServicesStep: () => null }));
vi.mock('./steps/TemplateReviewContractStep', () => ({ TemplateReviewContractStep: () => <p>review</p> }));
vi.mock('./TemplateServicePreviewSection', () => ({ TemplateServicePreviewSection: () => null }));
vi.mock('../ServiceCatalogPicker', () => ({
  ServiceCatalogPicker: ({ onSelect }: any) => (
    <button type="button" onClick={() => onSelect({ service_id: 'svc-1', service_name: 'Managed User' })}>
      pick service
    </button>
  ),
}));

import { TemplateWizard } from './TemplateWizard';

const REFUSAL = 'Geben Sie für „Managed User“ einen Preis über null ein oder lassen Sie das Feld leer, um den Katalogpreis zu verwenden.';

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const click = async (id: string) => {
  await act(async () => {
    fireEvent.click(byId(id));
  });
};

/** Opens the wizard at Fixed fee blocks with one per-unit service and `price` typed into it. */
async function priceAPerUnitService(price: string) {
  render(<TemplateWizard open onOpenChange={() => undefined} />);
  // Continue refuses until the tenant's default currency has arrived.
  await act(async () => {});
  fireEvent.click(screen.getByText('name it'));
  await click('wizard-next');
  await waitFor(() => expect(byId('template-fixed-add-service')).toBeTruthy());
  await click('template-fixed-add-service');
  fireEvent.click(screen.getByText('pick service'));
  fireEvent.click(screen.getByLabelText(/Recurring seats\/units/));
  if (price) {
    const rate = byId('template-fixed-0-fixed-service-unit-rate');
    fireEvent.change(rate, { target: { value: price } });
    fireEvent.blur(rate);
  }
}

async function skipToReview(fromStep: number) {
  for (let step = fromStep; step < 5; step += 1) await click('wizard-skip');
  expect(screen.getByText('review')).toBeInTheDocument();
}

beforeEach(() => createTemplateMock.mockReset().mockResolvedValue({ contract_id: 'template-1' }));
afterEach(() => cleanup());

describe('TemplateWizard: $0 unit price', () => {
  it.each(['0', '0.001'])('stops Continue at Fixed fee blocks for %s', async (price) => {
    await priceAPerUnitService(price);
    await click('wizard-next');

    expect(screen.getByText(REFUSAL)).toBeInTheDocument();
    expect(byId('template-fixed-add-service')).toBeTruthy();
    expect(createTemplateMock).not.toHaveBeenCalled();
  });

  it('stops Publish at review when Fixed fee blocks was skipped, without calling the action', async () => {
    await priceAPerUnitService('0');
    await skipToReview(1);
    await click('wizard-finish');

    expect(screen.getByText(REFUSAL)).toBeInTheDocument();
    expect(createTemplateMock).not.toHaveBeenCalled();
  });

  it('lets a blank price through', async () => {
    await priceAPerUnitService('');
    await click('wizard-next');
    expect(byId('template-fixed-add-service')).toBeNull();
    await skipToReview(2);
    await click('wizard-finish');

    expect(createTemplateMock).toHaveBeenCalledTimes(1);
    const [submitted] = createTemplateMock.mock.calls[0][0].fixed_services;
    expect(submitted).toMatchObject({ service_id: 'svc-1', pricing_basis: 'unit' });
    expect(submitted.unit_rate ?? null).toBeNull();
  });
});
