/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ flag: { enabled: false } as any }));
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => h.flag }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }) }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => (isOpen ? <div>{children}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@/lib/actions/searchActions', () => ({ searchAppTypeaheadAction: vi.fn() }));

import { CommandPalette } from '@/components/search/CommandPalette';

function search(term: string) {
  fireEvent.change(document.getElementById('command-palette-input')!, { target: { value: term } });
}

describe('CommandPalette asset-checkout gating', () => {
  afterEach(cleanup);

  it('omits the Checkouts nav result with the flag off but keeps other Assets entries', () => {
    h.flag = { enabled: false };
    render(<CommandPalette open onClose={() => undefined} />);
    search('assets/');
    expect(screen.queryByText('/msp/assets/licenses')).not.toBeNull();
    expect(screen.queryByText('/msp/assets/checkouts')).toBeNull();
  });

  it('offers it with the flag on (boolean or object flag value)', () => {
    h.flag = { enabled: true };
    render(<CommandPalette open onClose={() => undefined} />);
    search('assets/');
    expect(screen.queryByText('/msp/assets/checkouts')).not.toBeNull();
    cleanup();
    h.flag = true;
    render(<CommandPalette open onClose={() => undefined} />);
    search('assets/');
    search('assets/');
    expect(screen.queryByText('/msp/assets/checkouts')).not.toBeNull();
  });
});
