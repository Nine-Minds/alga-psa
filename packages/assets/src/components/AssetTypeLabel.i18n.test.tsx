/* @vitest-environment jsdom */

/** The asset page, its print header and its group drawer name a type the same way, in the reader's language. */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  translation: { t: (key: string) => key as unknown },
  asset: {} as Record<string, unknown>,
  getAssetTypes: vi.fn(),
  getAssetGroup: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => h.translation }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('next/link', () => ({ default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: vi.fn() }) }));
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@alga-psa/assets/hooks/useAssetDetail', () => ({ useAssetDetail: () => ({ asset: h.asset, isLoading: false }) }));
vi.mock('../actions/assetTypeRegistryActions', () => ({ getAssetTypes: h.getAssetTypes }));
vi.mock('../actions/assetGroupActions', () => ({ getAssetGroup: h.getAssetGroup }));
vi.mock('../actions/assetActions', () => ({ getAsset: vi.fn() }));
vi.mock('../actions/clientLookupActions', () => ({
  getClientContactsForAssets: vi.fn(async () => []),
  getClientLocationsForAssets: vi.fn(async () => []),
}));
vi.mock('./shared/useAssetStatusOptions', () => ({ useAssetStatusRegistry: () => ({ statuses: [] }) }));
vi.mock('./ClientAssetMultiSelect', () => ({ ClientAssetMultiSelect: () => null }));
vi.mock('./AssetDetailHeader', () => ({ AssetDetailHeader: () => null }));
vi.mock('./AssetBentoLayout', () => ({ AssetBentoLayout: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));

import { AssetDetailView } from './AssetDetailView';
import { AssetGroupDrawer } from './groups/AssetGroupDrawer';
import { useAssetTypeLabel } from './shared/useAssetTypeOptions';

const texts = (locale: string) =>
  JSON.parse(readFileSync(resolve(__dirname, `../../../../server/public/locales/${locale}/msp/assets.json`), 'utf8'));

describe('asset type labels', () => {
  beforeAll(async () => {
    await i18next.init({
      lng: 'de',
      ns: ['msp/assets'],
      defaultNS: 'msp/assets',
      resources: { de: { 'msp/assets': texts('de') } },
      interpolation: { escapeValue: false },
    });
    h.translation = { t: i18next.getFixedT('de', 'msp/assets') as any };
  });
  beforeEach(() => {
    h.getAssetTypes.mockReset().mockResolvedValue([{ slug: 'door_access', name: 'Zutrittskontrolle Tür', is_builtin: false }]);
  });
  afterEach(cleanup);

  const printed = (assetType: string) => {
    h.asset = { asset_id: 'a1', name: 'SW-1', status: 'active', asset_type: assetType, client: { client_name: 'Acme' } };
    return render(<AssetDetailView assetId="a1" />).container;
  };

  it('prints a built-in type translated, as subtitle and as field', () => {
    const container = printed('network_device');
    expect(screen.getByText('Netzwerkgerät — Acme')).toBeTruthy();
    expect(screen.getByText('Netzwerkgerät')).toBeTruthy();
    expect(container.textContent).not.toContain('network_device');
    expect(h.getAssetTypes).not.toHaveBeenCalled();
  });

  it('prints a custom type by its registered name', async () => {
    const container = printed('door_access');
    expect(await screen.findByText('Zutrittskontrolle Tür — Acme')).toBeTruthy();
    expect(screen.getByText('Zutrittskontrolle Tür')).toBeTruthy();
    expect(container.textContent).not.toContain('door_access');
  });

  it('labels the members of a group', async () => {
    h.getAssetGroup.mockResolvedValue({
      group_id: 'g1', name: 'Büro', kind: 'bundle', contacts: [],
      members: [
        { asset_id: 'a1', asset_name: 'SW-1', asset_type: 'network_device' },
        { asset_id: 'a2', asset_name: 'Tür 1', asset_type: 'door_access' },
      ],
    });
    render(<AssetGroupDrawer groupId="g1" />);
    expect(await screen.findByText('Netzwerkgerät')).toBeTruthy();
    expect(await screen.findByText('Zutrittskontrolle Tür')).toBeTruthy();
  });

  it('still loads the custom names when the list empties while they are on their way', async () => {
    let answer!: (types: unknown) => void;
    h.getAssetTypes.mockReturnValueOnce(new Promise((resolveTypes) => { answer = resolveTypes; }));
    const { result, rerender } = renderHook(({ slugs }) => useAssetTypeLabel(slugs), { initialProps: { slugs: ['door_access'] } });
    rerender({ slugs: [] });
    answer([]);
    rerender({ slugs: ['door_access'] });
    await waitFor(() => expect(result.current('door_access')).toBe('Zutrittskontrolle Tür'));
  });
});
