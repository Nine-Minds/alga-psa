/**
 * @vitest-environment jsdom
 *
 * The per-service hourly panel read its two terms with `|| 15`, so a stored 0
 * ("no minimum" / "no rounding") opened as 15 and was saved back as 15 the
 * moment anything else on the panel changed.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom';

// `t` must be referentially stable: the panel's validation effect depends on it.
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
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (minor: number) => `$${(minor / 100).toFixed(2)}` }),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));

import { DEFAULT_HOURLY_MINUTES } from '../../../constants/billing';
import { HourlyServiceConfigPanel } from './HourlyServiceConfigPanel';

const field = (container: HTMLElement, id: string) =>
  container.querySelector(`#${id}`) as HTMLInputElement;

describe('HourlyServiceConfigPanel stored terms', () => {
  afterEach(() => cleanup());

  it('shows a stored 0 as a grey 0 instead of the default', () => {
    const { container } = render(
      <HourlyServiceConfigPanel
        configuration={{ minimum_billable_time: 0, round_up_to_nearest: 0 }}
        onConfigurationChange={vi.fn()}
      />,
    );

    for (const id of ['minimum-billable-time', 'round-up-to-nearest']) {
      expect(field(container, id).value).toBe('');
      expect(field(container, id).placeholder).toBe('0');
    }
  });

  it('starts an unset configuration on the shared default', () => {
    const { container } = render(
      <HourlyServiceConfigPanel configuration={{}} onConfigurationChange={vi.fn()} />,
    );

    expect(field(container, 'minimum-billable-time').value).toBe(String(DEFAULT_HOURLY_MINUTES));
    expect(field(container, 'round-up-to-nearest').value).toBe(String(DEFAULT_HOURLY_MINUTES));
  });

  it('reports whole minutes for a typed decimal', () => {
    const onConfigurationChange = vi.fn();
    const { container } = render(
      <HourlyServiceConfigPanel
        configuration={{ minimum_billable_time: 15, round_up_to_nearest: 15 }}
        onConfigurationChange={onConfigurationChange}
      />,
    );

    fireEvent.change(field(container, 'minimum-billable-time'), { target: { value: '7.5' } });

    expect(onConfigurationChange).toHaveBeenCalledWith({ minimum_billable_time: 7 });
  });
});
