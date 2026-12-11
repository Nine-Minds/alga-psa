/** @vitest-environment jsdom */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  PayloadFieldSelector,
  buildPayloadFieldsForSave,
  defaultPayloadFieldSelection,
} from './AdminWebhooksSetup';
import {
  WEBHOOK_ASSET_PAYLOAD_FIELDS,
  WEBHOOK_CHECKOUT_PAYLOAD_FIELDS,
  WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
} from '@/lib/webhooks/payloadFields';

const locales = path.resolve(__dirname, '../../../../public/locales');
const en = JSON.parse(
  readFileSync(path.join(locales, 'en/msp/profile.json'), 'utf8'),
);
const t = ((key: string, options?: { defaultValue?: string }) =>
  key.split('.').reduce((v, part) => v?.[part], en) ??
  options?.defaultValue ??
  key) as any;

describe('asset and checkout webhook payload field editor', () => {
  it('excludes opt-in commercial fields by default and returns null sentinel on save unless changed', () => {
    const defaults = defaultPayloadFieldSelection();
    for (const commercialField of WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS) {
      expect(defaults.asset).not.toContain(commercialField);
      expect(defaults.checkout).not.toContain(commercialField);
    }
    expect(defaults.asset).toContain('name');
    expect(defaults.asset).toContain('holder_name');
    expect(buildPayloadFieldsForSave(defaults)).toBeNull();

    const optedIn = {
      ...defaults,
      asset: [...defaults.asset, 'purchase_cost'],
    };
    const saved = buildPayloadFieldsForSave(optedIn);
    expect(saved).toEqual({ asset: optedIn.asset });
  });

  it('renders localized asset field labels with commercial fields unchecked by default', () => {
    const onChange = vi.fn();
    render(
      <PayloadFieldSelector
        selectedEventTypes={['asset.checked_out']}
        selection={{}}
        onChange={onChange}
        translate={t}
      />,
    );

    expect(screen.getByText('Asset')).toBeInTheDocument();
    const holderName = screen.getByLabelText('Holder name');
    expect(holderName).toBeChecked();

    const purchaseCost = screen.getByLabelText('Purchase cost');
    expect(purchaseCost).not.toBeChecked();

    fireEvent.click(purchaseCost);
    expect(onChange).toHaveBeenCalledWith({
      asset: expect.arrayContaining(['holder_name', 'purchase_cost']),
    });
  });

  it('provides every selectable asset and checkout field label in every locale, including pseudo-locales', () => {
    for (const locale of readdirSync(locales)) {
      const file = path.join(locales, locale, 'msp/profile.json');
      let data;
      try {
        data = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        continue;
      }

      const asset = data.security.webhooks.assetPayload;
      expect(asset.entity, `${locale}:asset`).toBeTruthy();
      expect(Object.keys(asset.fields).sort(), `${locale}:asset`).toEqual(
        [...WEBHOOK_ASSET_PAYLOAD_FIELDS].sort(),
      );
      for (const field of WEBHOOK_ASSET_PAYLOAD_FIELDS) {
        expect(asset.fields[field], `${locale}:asset.${field}`).toBeTruthy();
      }

      const checkout = data.security.webhooks.checkoutPayload;
      expect(checkout.entity, `${locale}:checkout`).toBeTruthy();
      expect(Object.keys(checkout.fields).sort(), `${locale}:checkout`).toEqual(
        [...WEBHOOK_CHECKOUT_PAYLOAD_FIELDS].sort(),
      );
      for (const field of WEBHOOK_CHECKOUT_PAYLOAD_FIELDS) {
        expect(checkout.fields[field], `${locale}:checkout.${field}`).toBeTruthy();
      }

      if (locale === 'xx' || locale === 'yy') {
        expect(asset.entity).not.toBe('Asset');
        expect(checkout.entity).not.toBe('Checkout');
      }
    }
  });
});
