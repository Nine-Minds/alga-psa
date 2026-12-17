/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { getRemainingBucketUnits } from '@alga-psa/reporting/actions';
import ClientContractLineDashboard from './ClientContractLineDashboard';
import { ClientCrossFeatureProvider } from '../../context/ClientCrossFeatureContext';

vi.mock('@alga-psa/reporting/actions', () => ({
  getRecentClientInvoices: vi.fn().mockResolvedValue([]),
  getHoursByServiceType: vi.fn().mockResolvedValue([]),
  getRemainingBucketUnits: vi.fn().mockResolvedValue([]),
  getUsageDataMetrics: vi.fn().mockResolvedValue([]),
}));

vi.mock('@alga-psa/ui/components', () => ({
  BucketUsageChart: () => null,
}));

vi.mock('next/dynamic', () => ({
  __esModule: true,
  default: () => () => null,
}));

const renderDashboard = () => render(
  <ClientCrossFeatureProvider value={{} as any}>
    <ClientContractLineDashboard clientId="client-1" />
  </ClientCrossFeatureProvider>,
);

// getRemainingBucketUnits refuses a role without billing:read. That refusal is an
// answer, not a failed load, so the tab must not offer a Retry that can never succeed.
describe('ClientContractLineDashboard bucket section without billing:read', () => {
  afterEach(cleanup);

  it('explains the refusal instead of offering a retry', async () => {
    vi.mocked(getRemainingBucketUnits).mockResolvedValueOnce({
      permissionError: 'Permission denied: Cannot read client balances',
    } as any);

    renderDashboard();

    expect(await screen.findByText(
      'Bucket usage is only visible to users who can read billing data.',
    )).toBeInTheDocument();
    expect(screen.queryByText('Permission denied: Cannot read client balances')).toBeNull();
    expect(document.getElementById('client-dashboard-buckets-retry')).toBeNull();
  });

  it('still offers a retry for a genuine load failure', async () => {
    vi.mocked(getRemainingBucketUnits).mockResolvedValueOnce({
      actionError: 'Bucket usage could not be loaded',
    } as any);

    renderDashboard();

    expect(await screen.findByText('Bucket usage could not be loaded')).toBeInTheDocument();
    expect(screen.queryByText(
      'Bucket usage is only visible to users who can read billing data.',
    )).toBeNull();
  });
});
