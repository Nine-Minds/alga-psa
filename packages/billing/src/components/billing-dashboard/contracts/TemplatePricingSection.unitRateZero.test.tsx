/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const saveMock = vi.hoisted(() => vi.fn());

// German resources, looked up in the namespace the component asks for: a key
// read from the wrong namespace falls back to English and fails the assertion.
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const resources: Record<string, any> = {
    'msp/contract-lines': JSON.parse(
      readFileSync(resolve(__dirname, '../../../../../../server/public/locales/de/msp/contract-lines.json'), 'utf8'),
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
    useFormatters: () => ({
      locale: 'en-US',
      formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
        new Intl.NumberFormat('en-US', options).format(value),
    }),
  };
});

const slot = (slot_key: string, slot_kind: string, label: string, perUnit: boolean, service: string | null) => ({
  slot_key,
  slot_kind,
  label,
  per_unit_fixed_rate: perUnit,
  service_name: service,
  required: true,
  base_amount: 10000,
});

vi.mock('@alga-psa/billing/actions/contractTemplatePriceSetActions', () => ({
  getContractTemplatePricing: async () => ({
    template_id: 'template-1',
    base_currency: 'USD',
    can_edit: true,
    slots: [
      slot('base', 'line_base_rate', 'Core — base rate', false, null),
      slot('seat', 'member_rate', 'Core · Managed User — unit rate', true, 'Managed User'),
    ],
    sets: [{ currency_code: 'EUR', amounts: { base: 36000, seat: 9000 }, missing_slot_keys: [] }],
  }),
  saveContractTemplatePriceSet: async (...args: unknown[]) => saveMock(...args),
  deleteContractTemplatePriceSet: async () => ({ success: true }),
}));

import { TemplatePricingSection } from './TemplatePricingSection';

const REFUSAL = 'Geben Sie für „Managed User“ einen Preis über null ein oder lassen Sie das Feld leer, um den Katalogpreis zu verwenden.';

async function typeAndSave(slotKey: string, amount: string) {
  render(<TemplatePricingSection templateId="template-1" />);
  await waitFor(() => expect(document.getElementById(`template-pricing-EUR-${slotKey}`)).toBeTruthy());
  const input = document.getElementById(`template-pricing-EUR-${slotKey}`)!;
  fireEvent.change(input, { target: { value: amount } });
  fireEvent.blur(input);
  fireEvent.click(document.getElementById('template-pricing-save-EUR')!);
}

beforeEach(() => saveMock.mockReset().mockResolvedValue({ success: true }));
afterEach(() => cleanup());

describe('TemplatePricingSection: $0 unit price', () => {
  it('shows the message for $0 on a per-unit row and does not save', async () => {
    await typeAndSave('seat', '0');

    expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('saves $0 on a line base rate', async () => {
    await typeAndSave('base', '0');

    await waitFor(() => expect(saveMock).toHaveBeenCalledWith('template-1', 'EUR', { base: 0, seat: 9000 }));
    expect(screen.queryByText(REFUSAL)).not.toBeInTheDocument();
  });
});
