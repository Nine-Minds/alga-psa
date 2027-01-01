/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ flag: { enabled: false } as any }));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: (...a: unknown[]) => { void a; return h.flag; } }));
vi.mock('@alga-psa/ui/components/feature-flags/FeaturePlaceholder', () => ({ FeaturePlaceholder: () => <div data-testid="placeholder" /> }));
vi.mock('@alga-psa/assets/components/checkouts/CheckoutLedger', () => ({ CheckoutLedger: () => <div data-testid="ledger" /> }));
vi.mock('./MspAssetCrossFeatureProvider', () => ({ MspAssetCrossFeatureProvider: ({ children }: any) => <>{children}</> }));

import { MspCheckoutLedger } from './MspCheckoutLedger';

describe('MspCheckoutLedger flag gate (asset-checkout)', () => {
  afterEach(() => cleanup());

  it('does not render the ledger with the flag off', () => {
    h.flag = { enabled: false };
    render(<MspCheckoutLedger />);
    expect(screen.queryByTestId('ledger')).toBeNull();
    expect(screen.getByTestId('placeholder')).toBeInTheDocument();
  });

  it('renders the ledger with the flag on', () => {
    h.flag = { enabled: true };
    render(<MspCheckoutLedger />);
    expect(screen.getByTestId('ledger')).toBeInTheDocument();
  });
});
