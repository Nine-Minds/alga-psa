import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { readListAddress, writeListAddress } from '@alga-psa/ui/lib/listAddress';
import { ASSET_LIST_PARAMS, openAssetList } from './assetListAddress';
import { assetListHref, withReturnFilters } from './returnFilters';

// What the list stores: the query, encoded once (this is what `searchParams.get` returns).
const QUERY = 'search=50%25%20%26%20more&status=active&page=3';
const ONCE = encodeURIComponent(QUERY);

describe('returnFilters helpers', () => {
  it('keeps returnFilters double-encoded on the next link', () => {
    const href = withReturnFilters('/msp/assets/a1/edit', ONCE);
    expect(href).toBe(`/msp/assets/a1/edit?returnFilters=${encodeURIComponent(ONCE)}`);
    // Round trip: URL decode once (Next), then BackNav decodes once more.
    const fromUrl = new URL(href, 'http://x').searchParams.get('returnFilters');
    expect(fromUrl).toBe(ONCE);
    expect(decodeURIComponent(fromUrl!)).toBe(QUERY);
  });

  it('leaves the link alone without returnFilters, and joins with & after a query', () => {
    expect(withReturnFilters('/msp/assets/a1', null)).toBe('/msp/assets/a1');
    expect(withReturnFilters('/msp/assets/a1?tab=x', ONCE)).toContain('?tab=x&returnFilters=');
  });

  it('builds the list address from returnFilters', () => {
    expect(assetListHref(ONCE)).toBe(`/msp/assets?${QUERY}`);
    expect(assetListHref(undefined)).toBe('/msp/assets');
    expect(assetListHref('%E0%A4%A')).toBe('/msp/assets');
  });

  it('carries a search with % and & from the list through detail and edit and back unchanged', () => {
    const { state: baseline } = openAssetList(null);
    const state = { ...baseline, search: '50% & more', page: 3, values: { ...baseline.values, status: ['active'] } };
    const query = writeListAddress(new URLSearchParams(), ASSET_LIST_PARAMS, state, baseline).toString();
    // The list's recordHref: encoded twice.
    const toDetail = `/msp/assets/a1?returnFilters=${encodeURIComponent(encodeURIComponent(query))}`;
    // Detail page: searchParams.get decodes once; Edit and the edit page's Save/Back pass it on.
    const onDetail = new URL(toDetail, 'http://x').searchParams.get('returnFilters');
    const toEdit = withReturnFilters('/msp/assets/a1/edit', onDetail);
    const onEdit = new URL(toEdit, 'http://x').searchParams.get('returnFilters');
    const backToDetail = withReturnFilters('/msp/assets/a1', onEdit);
    const onDetailAgain = new URL(backToDetail, 'http://x').searchParams.get('returnFilters');
    // Back from the detail page: BackNav decodes once more and appends it to the list href.
    const list = new URL(`/msp/assets?${decodeURIComponent(onDetailAgain!)}`, 'http://x');
    expect(readListAddress(list.searchParams, ASSET_LIST_PARAMS, baseline)).toEqual(state);
    // Deleting goes to the same list.
    expect(assetListHref(onEdit)).toBe(`/msp/assets?${query}`);
  });

  it('sends every exit of the list and the record pages through the helpers', () => {
    const src = (file: string) => readFileSync(new URL(`../components/${file}`, import.meta.url), 'utf8');
    const dashboard = src('AssetDashboardClient.tsx');
    expect(dashboard).toContain("recordHref(`/msp/assets/${record.asset_id}/edit`)");
    expect(dashboard).toContain("const url = recordHref(`/msp/assets/${assetId}`)");
    expect(dashboard).toMatch(/<AssetDetailDrawerClient[\s\S]*?recordHref=\{recordHref\}/);
    expect(src('AssetDetailDrawerClient.tsx')).toContain('recordHref ? recordHref(`/msp/assets/${asset.asset_id}`)');
    expect(src('AssetDetails.tsx')).toContain('withReturnFilters(`/msp/assets/${asset.asset_id}/edit`, returnFilters)');
    expect(src('AssetDetails.tsx')).toContain('redirectTo={assetListHref(returnFilters)}');
  });
});
