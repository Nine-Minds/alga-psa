// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AssetRuleBuilder } from '../AssetRuleBuilder';
import type { RecurringAssetRule } from '../../../lib/recurring/definitionInput';

const mocks = vi.hoisted(() => ({
  translate: (key: string, fallback?: string | Record<string, unknown>) => {
    const template = typeof fallback === 'string' ? fallback : fallback?.defaultValue;
    return typeof template === 'string' ? template : key;
  },
  /** Stands in for the composition layer's registry-backed picker (assets are PSA-only). */
  crossFeature: { renderAssetTypePicker: undefined as unknown },
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: mocks.translate, i18n: { language: 'en' } }),
}));

vi.mock('../RecurringTicketsFeatureContext', () => ({
  useRecurringTicketsCrossFeature: () => mocks.crossFeature,
}));

/** The registry-backed picker the composition layer supplies: one checkbox per registered type. */
function assetTypePicker(
  { id, value, onChange }: { id: string; value: string[]; onChange: (types: string[]) => void },
) {
  return (
    <div id={id}>
      {['workstation', 'server'].map((slug) => (
        <input
          key={slug}
          type="checkbox"
          id={`${id}-${slug}`}
          checked={value.includes(slug)}
          onChange={(event) => onChange(event.target.checked
            ? [...value, slug]
            : value.filter((selected) => selected !== slug))}
        />
      ))}
    </div>
  );
}

const renderBuilder = (value: RecurringAssetRule | null, withAssetSeam = true) => {
  mocks.crossFeature.renderAssetTypePicker = withAssetSeam ? assetTypePicker : undefined;
  const onChange = vi.fn();
  render(
    <AssetRuleBuilder
      idPrefix="rule"
      value={value}
      onChange={onChange}
    />,
  );
  return onChange;
};

describe('AssetRuleBuilder', () => {
  afterEach(() => cleanup());

  it('offers every condition of the shared schema as its own row', () => {
    renderBuilder({});
    for (const condition of [
      'pending_patches_at_least',
      'not_seen_for_days',
      'last_reboot_older_than_days',
      'warranty_ends_within_days',
      'disk_utilization_at_least_percent',
      'has_failed_patches',
      'agent_status',
      'antivirus_status',
      'asset_types',
      'rmm_managed',
    ]) {
      expect(document.querySelector(`#rule-${condition}`), condition).not.toBeNull();
    }
  });

  it('shows a condition value only once that condition is turned on', async () => {
    const onChange = renderBuilder({});
    expect(document.querySelector('#rule-pending_patches_at_least-value')).toBeNull();

    await userEvent.click(document.querySelector('#rule-pending_patches_at_least') as HTMLElement);
    expect(onChange).toHaveBeenCalledWith({ pending_patches_at_least: 1 });
  });

  it('keeps the other conditions when one changes, so they AND together', async () => {
    const onChange = renderBuilder({ pending_patches_at_least: 5, has_failed_patches: true });
    await userEvent.click(document.querySelector('#rule-not_seen_for_days') as HTMLElement);
    expect(onChange).toHaveBeenCalledWith({
      pending_patches_at_least: 5,
      has_failed_patches: true,
      not_seen_for_days: 14,
    });
  });

  it('drops the key entirely when a condition is turned off, never leaving it as a neutral value', async () => {
    const onChange = renderBuilder({ pending_patches_at_least: 5, rmm_managed: true });
    await userEvent.click(document.querySelector('#rule-pending_patches_at_least') as HTMLElement);
    expect(onChange).toHaveBeenCalledWith({ rmm_managed: true });
  });

  it('hides the asset-type scope where there is no asset seam to name the types', () => {
    renderBuilder({}, false);
    expect(document.querySelector('#rule-asset_types')).toBeNull();
    expect(document.querySelector('#rule-rmm_managed')).not.toBeNull();
  });

  it('adds and removes one asset type at a time, through the seam the composition layer supplies', async () => {
    const onChange = renderBuilder({ asset_types: ['workstation'] });
    await userEvent.click(document.querySelector('#rule-asset-type-server') as HTMLElement);
    expect(onChange).toHaveBeenCalledWith({ asset_types: ['workstation', 'server'] });

    onChange.mockClear();
    await userEvent.click(document.querySelector('#rule-asset-type-workstation') as HTMLElement);
    expect(onChange).toHaveBeenCalledWith({ asset_types: [] });
  });
});
