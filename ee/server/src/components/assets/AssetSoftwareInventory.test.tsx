/* @vitest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AssetSoftwareInventory } from './AssetSoftwareInventory';
import { AssetSoftwareInventory as CommunityInventory } from '../../../../../packages/ee/src/components/assets/AssetSoftwareInventory';

const getAssetSoftware = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/assets/actions/softwareActions', () => ({ getAssetSoftware }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, params?: { version?: string }) => params?.version ?? key }),
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
}));

const asset = {
  asset_id: 'example-asset', asset_type: 'workstation', rmm_provider: 'ninjaone', rmm_device_id: '7',
} as any;

describe('compact asset software inventory', () => {
  it('renders both current installations with their path when expanded', async () => {
    getAssetSoftware.mockResolvedValue({
      total: 2,
      software: [
        { software_id: 'example-title', install_id: 'first-installation', name: 'Compiler', version: '1', install_path: '/opt/one' },
        { software_id: 'example-title', install_id: 'second-installation', name: 'Compiler', version: '2', install_path: '/opt/two' },
      ],
    });
    render(<AssetSoftwareInventory asset={asset} />);
    await screen.findByText('Compiler · 1');
    expect(screen.getByText('Compiler · 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('/opt/one')).toBeTruthy();
    expect(screen.getByText('/opt/two')).toBeTruthy();
  });

  it('keeps the Community Edition inventory wrapper inert', () => {
    getAssetSoftware.mockClear();
    const { container } = render(<CommunityInventory asset={asset} />);
    expect(container).toBeEmptyDOMElement();
    expect(getAssetSoftware).not.toHaveBeenCalled();
  });
});
