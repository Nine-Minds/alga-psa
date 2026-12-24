// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key }),
}));

import { InvoiceSyncColumnHeader } from './InvoiceSyncColumnHeader';

afterEach(cleanup);

describe('InvoiceSyncColumnHeader', () => {
  it.each(['draftsTab', 'finalizedTab'] as const)('names Xero for a Xero-connected tenant in the %s list', (tab) => {
    render(<InvoiceSyncColumnHeader tab={tab} statuses={{ 'inv-1': { provider: 'xero' } }} />);
    expect(screen.getByText('Xero')).toBeTruthy();
    expect(screen.queryByText('QuickBooks')).toBeNull();
  });

  it('names QuickBooks for a QuickBooks-connected tenant', () => {
    render(<InvoiceSyncColumnHeader tab="draftsTab" statuses={{ 'inv-1': { provider: 'qbo' } }} />);
    expect(screen.getByText('QuickBooks')).toBeTruthy();
  });
});
