/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const accountManagementMock = vi.hoisted(() => vi.fn());

vi.mock('@/empty/components/settings/account/AccountManagement', () => ({
  default: (props: { selectedAddOn?: string }) => {
    accountManagementMock(props);
    return null;
  },
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: vi.fn().mockResolvedValue({
    t: (key: string) => (key === 'addOns.title' ? 'Add-ons' : key),
  }),
}));

import AddOnsPage from '@/app/msp/add-ons/page';

afterEach(() => {
  cleanup();
  accountManagementMock.mockClear();
});

describe('/msp/add-ons', () => {
  it('selects a supported add-on from the canonical query parameter', async () => {
    render(await AddOnsPage({ searchParams: Promise.resolve({ addon: 'enterprise' }) }));

    expect(accountManagementMock).toHaveBeenCalledWith({
      selectedAddOn: 'enterprise',
    });
  });

  it('has the frame of a settings screen, with a title and a sentence', async () => {
    render(await AddOnsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByRole('heading', { level: 1, name: 'Add-ons' })).toBeInTheDocument();
    expect(screen.getByText('pages.descriptions.accountManagement')).toBeInTheDocument();
  });

  it.each([
    ['an unknown key', 'not-an-addon'],
    ['a repeated query parameter', ['enterprise', 'ai_assistant']],
  ])('falls back to the normal account view for %s', async (_label, addon) => {
    render(await AddOnsPage({ searchParams: Promise.resolve({ addon }) }));

    expect(accountManagementMock).toHaveBeenCalledWith({
      selectedAddOn: undefined,
    });
  });
});
