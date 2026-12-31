/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FeatureFlagPageWrapper from '@alga-psa/ui/components/feature-flags/FeatureFlagPageWrapper';

const flag = vi.hoisted(() => ({ enabled: false }));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => ({ enabled: flag.enabled, loading: false, error: null }) }));
vi.mock('@alga-psa/ui/components/feature-flags/FeaturePlaceholder', () => ({ FeaturePlaceholder: () => <div>placeholder</div> }));

// The route renders <FeatureFlagPageWrapper featureFlag="asset-checkout"><ClientEquipmentPage/></...> (S39).
describe('My equipment route gate', () => {
  afterEach(cleanup);

  it('does not render the page with asset-checkout off', () => {
    flag.enabled = false;
    render(<FeatureFlagPageWrapper featureFlag="asset-checkout"><div>equipment page</div></FeatureFlagPageWrapper>);
    expect(screen.queryByText('equipment page')).toBeNull();
    expect(screen.getByText('placeholder')).toBeTruthy();
  });

  it('renders the page with asset-checkout on', () => {
    flag.enabled = true;
    render(<FeatureFlagPageWrapper featureFlag="asset-checkout"><div>equipment page</div></FeatureFlagPageWrapper>);
    expect(screen.getByText('equipment page')).toBeTruthy();
  });
});

describe('My equipment route source', () => {
  it('wraps the page in the asset-checkout flag wrapper', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(path.resolve(__dirname, '../../../../../server/src/app/client-portal/equipment/page.tsx'), 'utf8');
    expect(source).toContain('<FeatureFlagPageWrapper featureFlag="asset-checkout">');
  });
});
